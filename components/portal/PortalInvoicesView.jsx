import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import DateInput from "../DateInput";
import DeferredSearchInput from "../DeferredSearchInput";
import { PortalTableSkeleton } from "../Skeleton";
import PulseNoteTrigger from "./PulseNoteTrigger";
import PortalInvoiceDetailModal from "./PortalInvoiceDetailModal";
import UnassignedItemsModal, { UnassignedAssignButton } from "../inbox/UnassignedItemsModal";
import OptionAJobAssignModal from "../inbox/OptionAJobAssignModal";
import InvoicesNewJobModal from "../InvoicesNewJobModal";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { PushedDateText } from "../PushedDateIndicator";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";
import { formatMoney as formatDeepMoney } from "../../services/deepDiveHelper";
import { downloadCsv, getStatusPill, sanitizeSpreadsheetTerms } from "../../utils/helpers";
import {
  comparePortalInvoices,
  computePortalInvoicesKpis,
  filterAndSortPortalInvoices,
  findAllTimeMonthStartAnchorIndex,
  formatInvoiceDateDdMmmYy,
  formatJobDateRangeLabel,
  isAllDatesActionFilter,
  matchesPortalInvoiceFilter,
  normalizeInvRefKey,
  resolveDateWindowBounds,
  summarizeOutsideFilterReasons,
} from "../../utils/portalInvoicesHelpers";
import {
  buildInvoiceNoteKey,
  buildInvoiceNoteLabel,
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
import { PortalMobileDrawer, PortalHeaderMobileOverflow } from "./PortalMobileDrawer";
import { formatPaymentDateSourceShortLabel } from "../../utils/invoicePaymentDateEngine";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

const ALLOWED_FILTERS = [
  "all",
  "none",
  "draft",
  "sent",
  "partPaid",
  "paid",
  "overdue",
  "overdueToSend",
  "unassigned",
  "awaiting",
  "attention",
];

const ALLOWED_PERIODS = [
  "all",
  "thisMonth",
  "nextMonth",
  "lastMonth",
  "last3Months",
  "fy",
  "custom",
];

const ALLOWED_SORTS = [
  "invoiceNoAsc", "invoiceNoDesc",
  "clientAsc", "clientDesc",
  "descriptionAsc", "descriptionDesc",
  "jobNameAsc", "jobNameDesc",
  "amountAsc", "amountDesc",
  "statusAsc", "statusDesc",
  "sendDateAsc", "sendDateDesc",
  "daysToPayAsc", "daysToPayDesc",
  "paymentDateAsc", "paymentDateDesc",
];

const PERIOD_OPTIONS = [
  { id: "all", label: "All time" },
  { id: "thisMonth", label: "This month" },
  { id: "nextMonth", label: "Next month" },
  { id: "lastMonth", label: "Last month" },
  { id: "last3Months", label: "Last 3 months" },
  { id: "fy", label: "Current financial year" },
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

export default function PortalInvoicesView({
  clientName,
  clientId,
  data,
  currencySymbol: propCurrencySymbol = undefined,
  thousandsSeparator: propThousandsSeparator = undefined,
  isLoading,
  error,
  onRefresh,
  onNavigateToJob,
  isReadOnly = false,
  user = null,
  isAdmin = false,
  canSelfManageAccounting = false,
  embedded = false,
  isModalOverlay = false,
  syncUrl = true,
  useViewportTop = false,
  viewInJobsLabel = "View in jobs →",
  showKpis = true,
  initialFilter = "",
  initialFilterSeq = 0,
  onFilterChange = null,
  hasCash = true,
  pmaHeaderActionsEl = null,
}) {
  const isSysAdmin = Boolean(!isReadOnly && (user?.isAdmin || user?.role === "Admin" || isAdmin));
  const isSeniorUser = Boolean(
    user?.isSenior ||
      user?.role === "Senior (Restricted)" ||
      String(user?.role || "").toLowerCase().includes("senior")
  );
  const canAssignInvoices = Boolean(
    !isReadOnly && !isSeniorUser && (isSysAdmin || user?.role === "ClientManager" || canSelfManageAccounting)
  );
  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const { openNotes, openAllNotes, getEntitySummary } = usePulseNotes();

  const [filterType, setFilterType] = useState(() => {
    if (!syncUrl && initialFilter) {
      return matchCaseInsensitiveOption(initialFilter, ALLOWED_FILTERS) || "all";
    }
    return "all";
  });
  const lastExternalSeqRef = useRef(initialFilterSeq);
  const onFilterChangeRef = useRef(onFilterChange);
  onFilterChangeRef.current = onFilterChange;
  const updateFilterType = useCallback(
    (nextOrUpdater) => {
      const next = typeof nextOrUpdater === "function" ? nextOrUpdater(filterType) : nextOrUpdater;
      setFilterType(next);
      if (!syncUrl && typeof onFilterChangeRef.current === "function") {
        onFilterChangeRef.current(next);
      }
    },
    [filterType, syncUrl]
  );

  useEffect(() => {
    if (syncUrl) return;
    if (!(initialFilterSeq > 0) || lastExternalSeqRef.current === initialFilterSeq) return;
    lastExternalSeqRef.current = initialFilterSeq;
    if (!initialFilter) {
      setFilterType("all");
      setCurrentPage(1);
      return;
    }
    const matched = matchCaseInsensitiveOption(initialFilter, ALLOWED_FILTERS);
    if (matched) {
      if (matched === "unassigned") {
        if (canAssignInvoices) setUnassignedModalOpen(true);
        setFilterType("all");
        setCurrentPage(1);
        return;
      }
      if (matched === "paid") setShowPaidInvoices(true);
      setFilterType(matched);
      setCurrentPage(1);
    } else {
      setFilterType("all");
      setCurrentPage(1);
    }
  }, [syncUrl, initialFilter, initialFilterSeq, canAssignInvoices]);
  const [periodPreset, setPeriodPreset] = useState("all");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [sortBy, setSortBy] = useState("sendDateAsc");
  const [showPrePulse, setShowPrePulse] = useState(false);
  const [showPaidInvoices, setShowPaidInvoices] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);

  const [selectedModalRef, setSelectedModalRef] = useState(null); // { id, invoiceNo }
  const [unassignedModalOpen, setUnassignedModalOpen] = useState(() => Boolean(isModalOverlay || (initialFilter === "unassigned" && canAssignInvoices)));
  const [unassignedModalTab, setUnassignedModalTab] = useState("unassigned");
  const [assignModalCtx, setAssignModalCtx] = useState(null); // { items, preselectedJob }
  const [newJobModalInv, setNewJobModalInv] = useState(null);
  const tableScrollRef = useRef(null);
  const pendingPreserveAnchorRef = useRef(null);
  const prevClientIdRef = useRef(clientId);

  useEffect(() => {
    if (prevClientIdRef.current !== clientId) {
      prevClientIdRef.current = clientId;
      setUnassignedModalOpen(false);
      setAssignModalCtx(null);
      setNewJobModalInv(null);
      if (showPaidInvoices || filterType === "paid") {
        pendingPreserveAnchorRef.current = { key: null };
      }
    }
  }, [clientId, showPaidInvoices, filterType]);

  // Hydrate state from URL query on mount and browser Back/Forward without SSR divergence
  useEffect(() => {
    if (!syncUrl) return;
    if (urlHydratedKey === hydrateKey) return;
    const p = readPortalSearchParams();
    const nextPeriod = matchCaseInsensitiveOption(p.get("period"), ALLOWED_PERIODS) || "all";
    let nextFilter = matchCaseInsensitiveOption(p.get("filter"), ALLOWED_FILTERS) || "all";
    if (!canAssignInvoices && nextFilter === "unassigned") {
      nextFilter = "all";
    }
    const nextShowPaid = parseBoolParam(p.get("paid")) || nextFilter === "paid";
    if (nextShowPaid) {
      pendingPreserveAnchorRef.current = { key: null };
    }
    setFilterType(nextFilter);
    setPeriodPreset(nextPeriod);
    setCustomFrom(p.get("from") || "");
    setCustomTo(p.get("to") || "");
    setSearchTerm(p.get("q") || "");
    setSortBy(matchCaseInsensitiveOption(p.get("sort"), ALLOWED_SORTS) || "sendDateAsc");
    setShowPrePulse(parseBoolParam(p.get("prePulse")));
    setShowPaidInvoices(nextShowPaid);
    const n = parseInt(p.get("page") || "1", 10);
    setCurrentPage(Number.isFinite(n) && n >= 1 ? n : 1);
    setUrlHydratedKey(hydrateKey);
  }, [syncUrl, urlHydratedKey, hydrateKey, canAssignInvoices]);

  // Keep URL parameters synced cleanly after initial hydration
  useEffect(() => {
    if (!syncUrl || urlHydratedKey !== hydrateKey) return;
    syncPortalViewParams("invoices", {
      filter: filterType === "all" ? "" : filterType,
      period: periodPreset === "all" ? "" : periodPreset,
      from: periodPreset === "custom" ? customFrom : "",
      to: periodPreset === "custom" ? customTo : "",
      q: searchTerm,
      sort: sortBy === "sendDateAsc" ? "" : sortBy,
      prePulse: showPrePulse ? "1" : "",
      paid: showPaidInvoices ? "1" : "",
      page: currentPage > 1 ? String(currentPage) : "",
    });
  }, [syncUrl, urlHydratedKey, hydrateKey, filterType, periodPreset, customFrom, customTo, searchTerm, sortBy, showPrePulse, showPaidInvoices, currentPage]);

  const currencySymbol = data?.currencySymbol || propCurrencySymbol || "£";
  const thousandsSeparator = data?.thousandsSeparator || propThousandsSeparator || ",";
  const hasAccountingIntegration = Boolean(data?.hasAccountingIntegration);
  const pulseStartYmd = data?.pulseStartYmd || "";
  const fyStartYmd = data?.fyStartYmd || "";
  const fyEndYmd = data?.fyEndYmd || "";
  const todayYmd = data?.todayYmd || "";

  const allInvoices = useMemo(() => {
    const raw = Array.isArray(data?.invoices) ? data.invoices : [];
    return canAssignInvoices ? raw : raw.filter((inv) => !inv?.isUnassigned);
  }, [data?.invoices, canAssignInvoices]);
  const assignedTableInvoices = useMemo(
    () => allInvoices.filter((inv) => !inv?.isUnassigned),
    [allInvoices]
  );
  const unassignedInboxItems = useMemo(
    () => (canAssignInvoices ? allInvoices.filter((inv) => Boolean((inv?.isUnassigned || inv?.hasUnallocatedRemainder) && !inv?.isPrePulse)) : []),
    [canAssignInvoices, allInvoices]
  );
  const unassignedInboxNetTotal = useMemo(
    () => unassignedInboxItems.reduce((sum, inv) => {
      const amt = inv?.hasUnallocatedRemainder && !inv?.isUnassigned
        ? (Number(inv.unallocatedNetAmount) || 0)
        : (Number(inv.netAmount ?? inv.amount) || 0);
      return sum + amt;
    }, 0),
    [unassignedInboxItems]
  );
  const ignoredInvoices = useMemo(
    () => (canAssignInvoices && Array.isArray(data?.ignoredItems) ? data.ignoredItems : []),
    [canAssignInvoices, data?.ignoredItems]
  );
  const hasPrePulseInvoices = useMemo(
    () => Boolean(data?.hasPrePulseInvoices || allInvoices.some((inv) => Boolean(inv?.isPrePulse))),
    [data?.hasPrePulseInvoices, allInvoices]
  );
  const jobsById = useMemo(() => data?.jobsById || {}, [data?.jobsById]);

  const allInvoicesById = useMemo(() => {
    const map = new Map();
    for (const inv of allInvoices) {
      if (inv?.id) map.set(inv.id, inv);
    }
    return map;
  }, [allInvoices]);

  // Keep the currently open detail modal hydrated after refreshes / mutations
  const selectedInvoice = useMemo(() => {
    if (!selectedModalRef) return null;
    if (selectedModalRef.id && allInvoicesById.has(selectedModalRef.id)) {
      return allInvoicesById.get(selectedModalRef.id);
    }
    if (selectedModalRef.invoiceNo) {
      const targetKey = normalizeInvRefKey(selectedModalRef.invoiceNo);
      return (
        allInvoices.find(
          (inv) =>
            normalizeInvRefKey(inv.invoiceNo) === targetKey ||
            (inv.canonicalInvoiceNo && normalizeInvRefKey(inv.canonicalInvoiceNo) === targetKey) ||
            (inv.rawAccountingInvoiceNo && normalizeInvRefKey(inv.rawAccountingInvoiceNo) === targetKey)
        ) || null
      );
    }
    return null;
  }, [selectedModalRef, allInvoicesById, allInvoices]);

  const toggleSort = (colBase, defaultDir = "asc") => {
    const ascKey = `${colBase}Asc`;
    const descKey = `${colBase}Desc`;
    setSortBy((prev) =>
      prev === ascKey ? descKey : prev === descKey ? ascKey : defaultDir === "desc" ? descKey : ascKey
    );
    setCurrentPage(1);
  };

  // Option A KPI cards
  const kpis = useMemo(
    () =>
      computePortalInvoicesKpis(allInvoices, {
        period: periodPreset,
        from: customFrom,
        to: customTo,
        fyStartYmd,
        fyEndYmd,
        todayYmd,
        includePrePulse: showPrePulse,
      }),
    [allInvoices, periodPreset, customFrom, customTo, fyStartYmd, fyEndYmd, todayYmd, showPrePulse]
  );

  // Filter pill badge counts:
  // - Status counts respect the selected period + search query
  // - All-dates action filters (Overdue, Overdue to send, Unassigned) count across all dates (respecting search query)
  const filterCounts = useMemo(() => {
    const parsedSearch = compileSearchQuery(searchTerm);
    const searchFiltered = assignedTableInvoices.filter((inv) => {
      if (!showPrePulse && inv?.isPrePulse) return false;
      if (!parsedSearch.isEmpty && !matchesCompiledSearchQuery(inv._searchText || "", parsedSearch)) return false;
      return true;
    });

    const inPeriodAll = filterAndSortPortalInvoices(searchFiltered, {
      filter: "all",
      period: periodPreset,
      from: customFrom,
      to: customTo,
      q: "",
      sort: "sendDateAsc",
      fyStartYmd,
      fyEndYmd,
      todayYmd,
      includePrePulse: showPrePulse,
      includePaid: true,
    });

    const counts = {
      all: showPaidInvoices ? inPeriodAll.length : inPeriodAll.filter((inv) => inv.status !== "Paid").length,
      none: 0,
      draft: 0,
      sent: 0,
      partPaid: 0,
      paid: 0,
      overdue: 0,
      overdueToSend: 0,
      unassigned: 0,
    };

    for (const inv of inPeriodAll) {
      if (inv.status === "None") counts.none++;
      else if (inv.status === "Draft") counts.draft++;
      else if (inv.status === "Sent") counts.sent++;
      else if (inv.status === "Part-paid") counts.partPaid++;
      else if (inv.status === "Paid") counts.paid++;
    }

    for (const inv of searchFiltered) {
      if (inv.isOverdue) counts.overdue++;
      if (inv.isOverdueToSend) counts.overdueToSend++;
      if ((inv.isUnassigned || inv.hasUnallocatedRemainder) && !inv.isPrePulse) counts.unassigned++;
    }

    return counts;
  }, [assignedTableInvoices, searchTerm, periodPreset, customFrom, customTo, fyStartYmd, fyEndYmd, todayYmd, showPrePulse, showPaidInvoices]);

  const { filteredInvoices, outsideFilterInvoices, outsideFilterSummaryText } = useMemo(() => {
    const parsedSearch = compileSearchQuery(searchTerm);
    if (parsedSearch.isEmpty) {
      return {
        filteredInvoices: filterAndSortPortalInvoices(assignedTableInvoices, {
          filter: filterType,
          period: periodPreset,
          from: customFrom,
          to: customTo,
          q: "",
          sort: sortBy,
          fyStartYmd,
          fyEndYmd,
          todayYmd,
          includePrePulse: showPrePulse,
          includePaid: showPaidInvoices,
        }),
        outsideFilterInvoices: [],
        outsideFilterSummaryText: "",
      };
    }

    const allDates = isAllDatesActionFilter(filterType);
    const bounds = allDates
      ? { fromYmd: "", toYmd: "", label: "All time", isBounded: false }
      : resolveDateWindowBounds({
          period: periodPreset,
          from: customFrom,
          to: customTo,
          fyStartYmd,
          fyEndYmd,
          todayYmd,
        });

    const getStatusMismatchReason = (inv) => {
      switch (filterType) {
        case "paid":
          return "unpaid invoices";
        case "overdue":
          return "not overdue";
        case "overdueToSend":
          return "not overdue to send";
        case "unassigned":
          return "assigned invoices";
        case "awaiting":
          return "not awaiting payment";
        default:
          return inv.status === "None"
            ? "blank status"
            : `${String(inv.status || "").toLowerCase()} status`;
      }
    };

    const inMatches = [];
    const outsideMatches = [];

    for (const inv of assignedTableInvoices) {
      if (!inv) continue;
      if (!matchesCompiledSearchQuery(inv._searchText || "", parsedSearch)) continue;
      const reasons = [];
      if (!showPrePulse && inv.isPrePulse) reasons.push("pre-Pulse invoices");
      if (!showPaidInvoices && filterType !== "paid" && filterType !== "unassigned" && inv.status === "Paid") {
        reasons.push("paid invoices");
      }
      if (filterType !== "all" && !matchesPortalInvoiceFilter(inv, filterType)) {
        reasons.push(getStatusMismatchReason(inv));
      }
      if (!allDates && bounds.isBounded) {
        const d = inv.sendDate || "";
        const inWin = Boolean(
          d &&
            (!bounds.fromYmd || d >= bounds.fromYmd) &&
            (!bounds.toYmd || d <= bounds.toYmd)
        );
        if (!inWin) reasons.push(`outside ${bounds.label.toLowerCase()}`);
      }
      if (reasons.length === 0) {
        inMatches.push(inv);
      } else {
        outsideMatches.push({ inv, reasons });
      }
    }

    inMatches.sort((a, b) => comparePortalInvoices(a, b, sortBy));
    outsideMatches.sort((a, b) => comparePortalInvoices(a.inv, b.inv, sortBy));

    return {
      filteredInvoices: inMatches,
      outsideFilterInvoices: outsideMatches,
      outsideFilterSummaryText: summarizeOutsideFilterReasons(outsideMatches),
    };
  }, [
    assignedTableInvoices,
    filterType,
    periodPreset,
    customFrom,
    customTo,
    searchTerm,
    sortBy,
    fyStartYmd,
    fyEndYmd,
    todayYmd,
    showPrePulse,
    showPaidInvoices,
  ]);

  const combinedRenderItems = useMemo(() => {
    const items = filteredInvoices.map((inv, idx) => ({
      kind: "invoice",
      inv,
      isOutsideFilter: false,
      outsideReasons: [],
      inFilterIdx: idx,
      zebraIdx: idx,
    }));
    if (outsideFilterInvoices.length > 0) {
      items.push({ kind: "divider", outsideCount: outsideFilterInvoices.length });
      outsideFilterInvoices.forEach((entry, idx) => {
        items.push({
          kind: "invoice",
          inv: entry.inv,
          isOutsideFilter: true,
          outsideReasons: entry.reasons,
          inFilterIdx: -1,
          zebraIdx: idx,
        });
      });
    }
    return items;
  }, [filteredInvoices, outsideFilterInvoices]);

  const totalPages = 1;
  const safePage = 1;
  const exportInvoices = useMemo(
    () =>
      outsideFilterInvoices.length > 0
        ? [...filteredInvoices, ...outsideFilterInvoices.map((e) => e.inv)]
        : filteredInvoices,
    [filteredInvoices, outsideFilterInvoices]
  );

  const isTableScrollEnabled = Boolean(showPaidInvoices || filterType === "paid");
  const monthStartAnchorIdx = useMemo(() => {
    if (!isTableScrollEnabled || filteredInvoices.length === 0) return -1;
    return findAllTimeMonthStartAnchorIndex(filteredInvoices, { sort: sortBy, todayYmd });
  }, [isTableScrollEnabled, filteredInvoices, sortBy, todayYmd]);

  const captureTopVisibleInvoiceAnchor = useCallback(() => {
    const containerEl = tableScrollRef.current;
    if (!containerEl) {
      pendingPreserveAnchorRef.current = { key: null };
      return;
    }
    const theadEl = containerEl.querySelector("thead");
    const theadBottom =
      theadEl && theadEl.offsetParent !== null
        ? theadEl.getBoundingClientRect().bottom
        : containerEl.getBoundingClientRect().top;
    const rows = containerEl.querySelectorAll("tbody tr[data-scroll-anchor-key]");
    let pickedKey = null;
    for (const tr of rows) {
      if (tr.offsetParent === null) continue;
      const rect = tr.getBoundingClientRect();
      if (rect.bottom > theadBottom + 4 && rect.bottom > 4) {
        pickedKey = tr.getAttribute("data-scroll-anchor-key");
        break;
      }
    }
    if (!pickedKey) {
      for (const tr of rows) {
        if (tr.offsetParent !== null) {
          pickedKey = tr.getAttribute("data-scroll-anchor-key");
          break;
        }
      }
    }
    pendingPreserveAnchorRef.current = { key: pickedKey };
  }, []);

  const { maxHeightStyle: tableMaxHeightStyle, measureAndApplyMaxHeight, outsideScrollbarWidth } =
    usePortalTableViewportMaxHeight();

  useIsomorphicLayoutEffect(() => {
    measureAndApplyMaxHeight();
    const containerEl = tableScrollRef.current;
    if (!containerEl) return;
    if (!isTableScrollEnabled) {
      pendingPreserveAnchorRef.current = null;
      containerEl.scrollTop = 0;
      return;
    }
    const pending = pendingPreserveAnchorRef.current;
    if (!pending) return;
    if (filteredInvoices.length === 0 && outsideFilterInvoices.length === 0) return;
    pendingPreserveAnchorRef.current = null;

    const allAnchors = Array.from(containerEl.querySelectorAll("tbody tr[data-scroll-anchor-key]"));
    let targetEl = null;
    if (pending.key) {
      targetEl =
        allAnchors.find(
          (el) => el.getAttribute("data-scroll-anchor-key") === pending.key && el.offsetParent !== null
        ) ||
        allAnchors.find((el) => el.getAttribute("data-scroll-anchor-key") === pending.key) ||
        null;
    }
    if (!targetEl) {
      targetEl =
        Array.from(containerEl.querySelectorAll('[data-month-start-anchor="true"]')).find(
          (el) => el.offsetParent !== null
        ) || containerEl.querySelector('[data-month-start-anchor="true"]');
    }
    if (!targetEl) {
      containerEl.scrollTop = 0;
      return;
    }
    const theadEl = containerEl.querySelector("thead");
    const theadHeight =
      theadEl && theadEl.offsetParent !== null ? theadEl.getBoundingClientRect().height : 0;
    const containerRect = containerEl.getBoundingClientRect();
    const rowRect = targetEl.getBoundingClientRect();
    containerEl.scrollTop = Math.max(
      0,
      Math.round(containerEl.scrollTop + (rowRect.top - containerRect.top) - theadHeight)
    );
  }, [
    measureAndApplyMaxHeight,
    isTableScrollEnabled,
    filteredInvoices,
    outsideFilterInvoices,
    monthStartAnchorIdx,
  ]);

  const handleDownloadCsv = () => {
    if (exportInvoices.length === 0) return;
    const dateStr = new Date().toISOString().split("T")[0];
    const header = [
      "Invoice no.",
      "Client",
      "Description / reference",
      "Job name",
      "Amount (excl. VAT)",
      "VAT",
      "Total (incl. VAT)",
      "Balance due (excl. VAT)",
      "Status",
      "Overdue status",
      "Send date",
      "Days to pay",
      "Payment date",
      "Payment date type",
    ];
    const rows = exportInvoices.map((inv) => {
      const jobCol = inv.isUnassigned
        ? (inv.isPrePulse ? "Pre-Pulse" : "Unassigned")
        : inv.attachedJobs
            .map((aj) => {
              const range = aj.dateRangeLabel || formatJobDateRangeLabel({ startDate: aj.startDate, endDate: aj.endDate, noEndDate: aj.noEndDate });
              return range ? `${aj.displayJobName} (${range})` : aj.displayJobName;
            })
            .join("; ");
      const overdueLabel = inv.isOverdue
        ? `${inv.overdueDays}d overdue`
        : inv.isOverdueToSend
          ? `${inv.overdueToSendDays}d overdue to send`
          : "";
      return [
        inv.isPlaceholder ? inv.displayRef : inv.invoiceNo,
        inv.client || "",
        inv.displayDescription || inv.reference || "",
        jobCol,
        inv.netAmount.toFixed(2),
        inv.vatAmount.toFixed(2),
        inv.grossAmount.toFixed(2),
        inv.balanceNetAmount.toFixed(2),
        inv.status,
        overdueLabel,
        inv.sendDate ? formatInvoiceDateDdMmmYy(inv.sendDate) : "",
        inv.sendDate ? String(inv.daysToPay) : "",
        inv.paymentDate ? formatInvoiceDateDdMmmYy(inv.paymentDate) : "",
        inv.paymentDateKind === "actual" ? "Paid date" : inv.paymentDateKind === "due" ? "Expected payment date" : "",
      ];
    });
    downloadCsv(`Pulse_Invoices_${dateStr}.csv`, [header, ...rows]);
  };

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
        <h4 style={{ margin: "0 0 6px 0", fontWeight: 700 }}>Unable to load invoices data</h4>
        <p style={{ margin: "0 0 12px 0", fontSize: "var(--pma-text-md, 14px)" }}>{sanitizeSpreadsheetTerms(error)}</p>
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
      </div>
    );
  }

  if (!data) {
    return <PortalTableSkeleton title="Invoices" columns={8} embedded={embedded} />;
  }

  const allDatesActive = isAllDatesActionFilter(filterType);
  const windowBounds = resolveDateWindowBounds({
    period: periodPreset,
    from: customFrom,
    to: customTo,
    fyStartYmd,
    fyEndYmd,
    todayYmd,
  });

  const showUnassignedPill = Boolean(
    canAssignInvoices && (hasAccountingIntegration || filterCounts.unassigned > 0 || filterType === "unassigned")
  );
  const showPrePulseToggle =
    hasPrePulseInvoices &&
    (periodPreset === "all" ||
      allDatesActive ||
      Boolean(pulseStartYmd && windowBounds.fromYmd && windowBounds.fromYmd < pulseStartYmd));

  const toolbarUtilityControls = (
    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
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

      <span className={!isModalOverlay ? "portal-desktop-header-utility" : undefined} style={{ display: "inline-flex" }}>
        <button
          type="button"
          onClick={handleDownloadCsv}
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
      {!isModalOverlay && (
        <PortalHeaderMobileOverflow onDownloadCsv={handleDownloadCsv} csvDisabled={exportInvoices.length === 0} />
      )}

      <PulseNoteTrigger
        variant="toolbar"
        title="Invoice notes"
        onClick={() => openAllNotes({ entityType: "invoice" })}
      />
    </div>
  );

  const activeMobileFilterCount =
    (!allDatesActive && periodPreset !== "all" ? 1 : 0) +
    (showPrePulse ? 1 : 0) +
    (showPaidInvoices ? 1 : 0) +
    (sortBy !== "sendDateAsc" ? 1 : 0);

  const enableMobileLayout = !isModalOverlay;

  return (
    <div
      className={enableMobileLayout ? "is-portal-invoices" : undefined}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "1rem",
        width: "100%",
        fontFamily: "var(--font-pulse-sans)",
      }}
    >
      {!isModalOverlay && pmaHeaderActionsEl ? createPortal(toolbarUtilityControls, pmaHeaderActionsEl) : null}
      {/* Action Bar */}
      {!embedded && !isModalOverlay && !pmaHeaderActionsEl && (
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
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <h2 style={{ margin: 0, fontSize: "1.45rem", fontWeight: 700, color: "#0047AB" }}>
              Invoices
            </h2>
          </div>

          {toolbarUtilityControls}
        </div>
      )}

      {/* Option A: 4 Bounded Actionable Summary Cards */}
      {showKpis && (
      <div
        className="portal-kpi-grid"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          gap: "12px",
        }}
      >
        {/* Card 1: Invoiced this month / period */}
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
              {kpis.invoicedPeriod.title}
            </span>
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
              {kpis.invoicedPeriod.subtitle}
            </span>
          </div>
          <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0047AB", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {fmtMoney(kpis.invoicedPeriod.netAmount, currencySymbol, thousandsSeparator, 0)}
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
              excl. VAT
            </span>
          </div>
          <div
            title={
              kpis.invoicedPeriod.scheduledCount > 0
                ? `+ ${fmtMoney(kpis.invoicedPeriod.scheduledNet, currencySymbol, thousandsSeparator, 0)} placeholder / draft (${kpis.invoicedPeriod.scheduledCount})`
                : undefined
            }
            style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
          >
            {kpis.invoicedPeriod.count} {kpis.invoicedPeriod.count === 1 ? "invoice" : "invoices"} ·{" "}
            {fmtMoney(kpis.invoicedPeriod.grossAmount, currencySymbol, thousandsSeparator, 0)} incl. VAT
            {kpis.invoicedPeriod.scheduledCount > 0 ? ` (+${kpis.invoicedPeriod.scheduledCount} draft)` : ""}
          </div>
        </div>

        {/* Card 2: Awaiting payment */}
        <button
          type="button"
          className="portal-kpi-card"
          onClick={() => {
            updateFilterType((prev) => (prev === "awaiting" ? "all" : "awaiting"));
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
            {kpis.awaitingPayment.count} unpaid {kpis.awaitingPayment.count === 1 ? "invoice" : "invoices"} ·{" "}
            {fmtMoney(kpis.awaitingPayment.grossAmount, currencySymbol, thousandsSeparator, 0)} incl. VAT
          </div>
        </button>

        {/* Card 3: Overdue */}
        <button
          type="button"
          className="portal-kpi-card"
          onClick={() => {
            updateFilterType((prev) => (prev === "overdue" ? "all" : "overdue"));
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
              ? "No overdue invoices"
              : `${kpis.overdue.count} overdue · ${fmtMoney(kpis.overdue.grossAmount, currencySymbol, thousandsSeparator, 0)} incl. VAT`}
          </div>
        </button>

        {/* Card 4: Needs attention */}
        <button
          type="button"
          className="portal-kpi-card"
          onClick={() => {
            updateFilterType((prev) => (prev === "overdueToSend" ? "all" : "overdueToSend"));
            setCurrentPage(1);
          }}
          style={{
            textAlign: "left",
            background: filterType === "overdueToSend" ? "#fef3c7" : "#ffffff",
            border: filterType === "overdueToSend"
              ? "1px solid #d97706"
              : kpis.needsAttention.overdueToSendCount > 0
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
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: kpis.needsAttention.overdueToSendCount > 0 ? "#92400e" : "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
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
              color: kpis.needsAttention.overdueToSendCount > 0 ? "#92400e" : "#0f172a",
              lineHeight: 1.15,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {fmtMoney(kpis.needsAttention.overdueToSendNet, currencySymbol, thousandsSeparator, 0)}
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
              excl. VAT
            </span>
          </div>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {kpis.needsAttention.overdueToSendCount > 0
              ? `${kpis.needsAttention.overdueToSendCount} overdue to send`
              : "No overdue placeholders"}
          </div>
        </button>
      </div>
      )}

      {/* Unassigned Invoices Modal (Admin & ClientManager only) */}
      {canAssignInvoices && (
        <UnassignedItemsModal
          isOpen={unassignedModalOpen}
          domain="invoices"
          items={unassignedInboxItems}
          ignoredItems={ignoredInvoices}
          initialTab={unassignedModalTab}
          jobsById={jobsById}
          allItemsById={allInvoicesById}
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
          onOpenItemDetails={(invItem) => setSelectedModalRef({ id: invItem.id, invoiceNo: invItem.invoiceNo })}
          onCreateNewJob={(invItem) => setNewJobModalInv(invItem)}
          onMutated={onRefresh}
        />
      )}

      {/* Prominent Send Date Selector Bar (left-aligned directly beneath first KPI card) */}
      <div className="portal-invoices-top-controls-bar" style={{ display: "flex", alignItems: "center", justifyContent: embedded ? "space-between" : "flex-start", flexWrap: "wrap", gap: "10px" }}>
        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
          <div
            className="portal-invoices-send-date-bar"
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
              htmlFor="portal-invoices-period"
              style={{ fontSize: "14.5px", fontWeight: 700, color: "#0f172a" }}
            >
              Time period:
            </label>
            <select
              id="portal-invoices-period"
              value={periodPreset}
              disabled={allDatesActive}
              onChange={(e) => {
                const nextVal = e.target.value;
                if (nextVal === "all" && isTableScrollEnabled) {
                  pendingPreserveAnchorRef.current = { key: null };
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
                  ? `Include historical invoices sent before ${formatInvoiceDateDdMmmYy(pulseStartYmd)}`
                  : "Include historical invoices sent prior to Pulse"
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
              <span>Show pre-Pulse invoices</span>
            </label>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginLeft: "auto" }}>
          {canAssignInvoices && unassignedInboxItems.length > 0 && (
            <UnassignedAssignButton
              domain="invoices"
              count={unassignedInboxItems.length}
              netTotal={unassignedInboxNetTotal}
              currencySymbol={currencySymbol}
              thousandsSeparator={thousandsSeparator}
              onClick={() => {
                setUnassignedModalTab("unassigned");
                setUnassignedModalOpen(true);
              }}
            />
          )}
          {canAssignInvoices && unassignedInboxItems.length === 0 && ignoredInvoices.length > 0 && (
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
              {`Ignored (${ignoredInvoices.length})`}
            </button>
          )}
          {embedded && !pmaHeaderActionsEl && (
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <button
                type="button"
                onClick={handleDownloadCsv}
                disabled={exportInvoices.length === 0}
              title="Download CSV"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                padding: "6px 11px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: exportInvoices.length === 0 ? "#94a3b8" : "#0047AB",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                cursor: exportInvoices.length === 0 ? "not-allowed" : "pointer",
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
              <span>Download CSV</span>
            </button>

              <PulseNoteTrigger
                variant="toolbar"
                title="Invoice notes"
                onClick={() => openAllNotes({ entityType: "invoice" })}
              />
            </div>
          )}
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
        {/* Status & Action Filter Pills */}
        <div className="portal-filter-pills" style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
          {[
            { id: "all", label: showPaidInvoices ? `All (${filterCounts.all})` : `All unpaid (${filterCounts.all})` },
            { id: "none", label: `Blank status (${filterCounts.none})` },
            { id: "draft", label: `Draft (${filterCounts.draft})` },
            { id: "sent", label: `Sent (${filterCounts.sent})` },
            { id: "partPaid", label: `Part-paid (${filterCounts.partPaid})` },
            { id: "paid", label: `Paid (${filterCounts.paid})` },
          ].map((tab) => {
            const active = filterType === tab.id;
            const isHiddenPaidPill = tab.id === "paid" && !showPaidInvoices && !active;
            return (
              <button
                key={tab.id}
                type="button"
                title={isHiddenPaidPill ? "Paid invoices are hidden — click to show paid invoices" : undefined}
                onClick={() => {
                  if (tab.id === "paid") {
                    if (!isTableScrollEnabled) {
                      captureTopVisibleInvoiceAnchor();
                    }
                    setShowPaidInvoices(true);
                    updateFilterType("paid");
                  } else {
                    updateFilterType(tab.id);
                  }
                  setCurrentPage(1);
                }}
                style={{
                  padding: "3px 10px",
                  borderRadius: "14px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  border: active ? "1px solid #0047AB" : (isHiddenPaidPill ? "1px dashed #cbd5e1" : "1px solid #e2e8f0"),
                  background: active ? "#0047AB" : "#f8fafc",
                  color: active ? "#ffffff" : "#475569",
                  opacity: isHiddenPaidPill ? 0.85 : 1,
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
              updateFilterType((prev) => (prev === "overdue" ? "all" : "overdue"));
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
              updateFilterType((prev) => (prev === "overdueToSend" ? "all" : "overdueToSend"));
              setCurrentPage(1);
            }}
            style={{
              padding: "3px 10px",
              borderRadius: "14px",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 700,
              cursor: "pointer",
              border: filterType === "overdueToSend" ? "1px solid #d97706" : "1px solid #fde68a",
              background: filterType === "overdueToSend" ? "#d97706" : "#fffbeb",
              color: filterType === "overdueToSend" ? "#ffffff" : "#92400e",
            }}
          >
            Overdue to send ({filterCounts.overdueToSend})
          </button>
        </div>
      </div>

      {/* Main Invoices Table Card */}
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
        {/* Search Bar + Filtered Rows Inline Summary */}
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
          <div className="portal-inv-search-input-wrap" style={{ display: "flex", alignItems: "center", gap: "8px", flex: "1 1 280px", minWidth: 0 }}>
            <DeferredSearchInput
              type="text"
              placeholder="Search invoice no., client, description or job..."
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
              <div className="portal-inv-mobile-bar-btns">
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
                {canAssignInvoices && unassignedInboxItems.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setUnassignedModalTab("unassigned");
                      setUnassignedModalOpen(true);
                    }}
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
                    {`Unassigned (${unassignedInboxItems.length})`}
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="portal-mobile-sort-row">
            <label
              htmlFor="portal-invoices-mobile-sort"
              style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap" }}
            >
              Sort by
            </label>
            <select
              id="portal-invoices-mobile-sort"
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
              <option value="sendDateAsc">Send date (oldest first)</option>
              <option value="sendDateDesc">Send date (newest first)</option>
              <option value="amountDesc">Amount (highest first)</option>
              <option value="amountAsc">Amount (lowest first)</option>
              <option value="clientAsc">Client (A–Z)</option>
              <option value="clientDesc">Client (Z–A)</option>
              <option value="invoiceNoAsc">Invoice no. (A–Z)</option>
              <option value="invoiceNoDesc">Invoice no. (Z–A)</option>
              <option value="statusAsc">Status</option>
              <option value="daysToPayDesc">Days to pay (highest first)</option>
              <option value="paymentDateAsc">Payment date (oldest first)</option>
              <option value="paymentDateDesc">Payment date (newest first)</option>
            </select>
          </div>

          <div className="portal-invoices-paid-toggle-wrap" style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: showPaidInvoices ? 600 : 500,
                color: showPaidInvoices ? "#0047AB" : "#475569",
                cursor: "pointer",
                userSelect: "none",
                whiteSpace: "nowrap",
                padding: "4px 8px",
                borderRadius: "6px",
                background: showPaidInvoices ? "#eff6ff" : "#ffffff",
                border: `1px solid ${showPaidInvoices ? "#93c5fd" : "#cbd5e1"}`,
              }}
              title="Include paid invoices in the list and enable scrolling into earlier paid invoices"
            >
              <input
                type="checkbox"
                checked={showPaidInvoices}
                onChange={(e) => {
                  const checked = e.target.checked;
                  if (checked) {
                    captureTopVisibleInvoiceAnchor();
                    setShowPaidInvoices(true);
                  } else {
                    pendingPreserveAnchorRef.current = null;
                    setShowPaidInvoices(false);
                    if (filterType === "paid") updateFilterType("all");
                  }
                  setCurrentPage(1);
                }}
                style={{
                  cursor: "pointer",
                  accentColor: "#0047AB",
                  width: "13px",
                  height: "13px",
                  flexShrink: 0,
                  margin: 0,
                }}
              />
              <span>Show paid invoices</span>
            </label>
          </div>
        </div>

        {/* Table */}
        <div
          ref={tableScrollRef}
          className={`portal-invoices-table-scroll pulse-outside-table-scroll${isTableScrollEnabled ? " is-scroll-enabled" : ""}`}
          style={{
            overflowX: "auto",
            overflowY: isTableScrollEnabled ? "auto" : undefined,
            maxHeight: isTableScrollEnabled ? tableMaxHeightStyle : undefined,
            width:
              isTableScrollEnabled && outsideScrollbarWidth > 0
                ? `calc(100% + ${outsideScrollbarWidth}px)`
                : "100%",
            marginRight:
              isTableScrollEnabled && outsideScrollbarWidth > 0
                ? `-${outsideScrollbarWidth}px`
                : undefined,
            background: "transparent",
            borderBottomLeftRadius: "7px",
            borderBottomRightRadius: isTableScrollEnabled ? 0 : "7px",
            WebkitOverflowScrolling: "touch",
          }}
        >
          <table
            className="portal-data-table portal-desktop-table"
            style={{
              width: "100%",
              minWidth: "1100px",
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
                  { base: "invoiceNo", label: "Invoice no.", width: "9.5%", align: "left", defaultDir: "asc", pad: "10px 10px" },
                  { base: "client", label: "Client", width: "12%", align: "left", defaultDir: "asc", pad: "10px 10px" },
                  { base: "description", label: "Description / reference", width: "15%", align: "left", defaultDir: "asc", pad: "10px 10px", wrapHeader: true },
                  { base: "jobName", label: "Job name", width: "21%", align: "left", defaultDir: "asc", pad: "10px 10px" },
                  { base: "amount", label: "Amount", width: "11.5%", align: "right", defaultDir: "desc", pad: "10px 10px" },
                  { base: "status", label: "Status", width: "9.5%", align: "left", defaultDir: "asc", pad: "10px 8px" },
                  { base: "sendDate", label: "Send date", width: "7.5%", align: "center", defaultDir: "asc", pad: "10px 6px" },
                  { base: "daysToPay", label: "Days to pay", width: "6.5%", align: "center", defaultDir: "asc", pad: "10px 6px", wrapHeader: true },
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
              {filteredInvoices.length === 0 && outsideFilterInvoices.length === 0 ? (
                <tr>
                  <td colSpan={9} style={{ padding: "3rem", textAlign: "center", color: "#64748b", fontSize: "14px" }}>
                    <div>No invoices match your search or filter criteria.</div>
                    {((!showPaidInvoices && filterCounts.paid > 0) || (!allDatesActive && periodPreset !== "all")) && (
                      <div style={{ marginTop: "8px", display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap", justifyContent: "center" }}>
                        {!showPaidInvoices && filterCounts.paid > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              pendingPreserveAnchorRef.current = { key: null };
                              setShowPaidInvoices(true);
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
                            Show paid invoices ({filterCounts.paid})
                          </button>
                        )}
                        {!allDatesActive && periodPreset !== "all" && (
                          <button
                            type="button"
                            onClick={() => {
                              if (isTableScrollEnabled) {
                                pendingPreserveAnchorRef.current = { key: null };
                              }
                              setPeriodPreset("all");
                              updateFilterType("all");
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
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              ) : (
                combinedRenderItems.map((item) => {
                  if (item.kind === "divider") {
                    const dividerText =
                      filteredInvoices.length > 0
                        ? `Outside current filters (${item.outsideCount})${outsideFilterSummaryText ? ` · ${outsideFilterSummaryText}` : ""}`
                        : `No matches in current filters — showing ${item.outsideCount} ${item.outsideCount === 1 ? "match" : "matches"} outside current filters${outsideFilterSummaryText ? ` (${outsideFilterSummaryText})` : ""}`;
                    return (
                      <tr
                        key="search-outside-divider"
                        data-search-outside-divider="true"
                        style={{
                          background: "#f1f5f9",
                          borderTop: filteredInvoices.length > 0 ? "2px solid #cbd5e1" : "none",
                          borderBottom: "1px solid #cbd5e1",
                        }}
                      >
                        <td
                          colSpan={9}
                          style={{
                            padding: "6px 12px",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            fontWeight: 600,
                            color: "#475569",
                          }}
                        >
                          {dividerText}
                        </td>
                      </tr>
                    );
                  }

                  const { inv, isOutsideFilter, outsideReasons, inFilterIdx, zebraIdx: idx } = item;
                  const statusPill = getStatusPill(inv.status === "None" ? "" : inv.status);
                  const nativeSym = getCurrencySymbolFromCode(inv.currencyCode, currencySymbol);
                  const primaryAttJob = inv.attachedJobs?.[0] || null;
                  const primaryRawJob = primaryAttJob ? jobsById?.[primaryAttJob.jobId] : null;
                  const noteKey = primaryRawJob
                    ? buildInvoiceNoteKey(primaryRawJob, { ref: inv.invoiceNo || primaryAttJob.slots?.[0]?.ref || "" }, (primaryAttJob.slots?.[0]?.slotIndex ?? 0) + 1)
                    : `invoice:ref:${normalizeInvRefKey(inv.invoiceNo || inv.id)}`;
                  const noteSum = getEntitySummary(noteKey);
                  const hasActiveRowNotes = Boolean(
                    (noteSum?.count || 0) > 0 ||
                    (noteSum?.openNotifyCount || 0) > 0 ||
                    (noteSum?.unreadReplyCount || 0) > 0
                  );
                  const extraReasons = isOutsideFilter
                    ? outsideReasons.filter(
                        (r) =>
                          r !== "paid invoices" &&
                          r !== "pre-Pulse invoices" &&
                          r !== "blank status" &&
                          !r.endsWith(" status")
                      )
                    : [];
                  const baseRowBg = isOutsideFilter ? "#f8fafc" : idx % 2 === 0 ? "#ffffff" : "#fbfcfe";
                  const expectedDatePastDue = Boolean(inv.isOverdue);
                  const paymentSourceLabel =
                    inv.paymentDate && inv.paymentDateKind === "due"
                      ? formatPaymentDateSourceShortLabel(inv.paymentDateSource)
                      : "";
                  const paymentTooltipLines = [];
                  if (inv.paymentDate) {
                    if (inv.paymentDateKind === "actual") {
                      paymentTooltipLines.push(`Paid: ${formatInvoiceDateDdMmmYy(inv.paymentDate)}`);
                    } else {
                      paymentTooltipLines.push(
                        `Expected payment: ${formatInvoiceDateDdMmmYy(inv.paymentDate)}${paymentSourceLabel ? ` (${paymentSourceLabel})` : ""}`
                      );
                      if (inv.overridePaymentDate) {
                        paymentTooltipLines.push(
                          `Custom date: ${formatInvoiceDateDdMmmYy(inv.overridePaymentDate)}${inv.hasLapsedOverride ? " (missed)" : ""}${inv.overrideNote ? ` — ${inv.overrideNote}` : ""}`
                        );
                      }
                      if (inv.predictedPaymentDate && inv.customerPaymentSampleCount >= 3) {
                        paymentTooltipLines.push(
                          `Client typical: ${formatInvoiceDateDdMmmYy(inv.predictedPaymentDate)} (${inv.predictedDaysToPay}d · ${inv.customerPaymentSampleCount} paid invoices)`
                        );
                      }
                      if (inv.termsDueDate || inv.accountingDueDate) {
                        paymentTooltipLines.push(
                          `Invoice terms: ${formatInvoiceDateDdMmmYy(inv.termsDueDate || inv.accountingDueDate)} (${inv.termsDaysToPay ?? inv.termsDays ?? 30}d)`
                        );
                      }
                    }
                  }
                  const paymentTooltipText = paymentTooltipLines.join("\n") || undefined;

                  return (
                    <tr
                      key={inv.id}
                      data-scroll-anchor-key={inv.id}
                      data-month-start-anchor={!isOutsideFilter && isTableScrollEnabled && inFilterIdx === monthStartAnchorIdx ? "true" : undefined}
                      className={isOutsideFilter ? "pulse-note-row search-outside-filter-row" : "pulse-note-row"}
                      onClick={() => setSelectedModalRef({ id: inv.id, invoiceNo: inv.invoiceNo })}
                      style={{
                        borderBottom: "1px solid #f1f5f9",
                        cursor: "pointer",
                        background: baseRowBg,
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.backgroundColor = "rgba(0, 71, 171, 0.04)";
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.backgroundColor = baseRowBg;
                      }}
                    >
                      {/* 1. Invoice no. */}
                      <td style={{ padding: "10px 10px", verticalAlign: "middle", wordBreak: "normal", overflowWrap: "break-word" }}>
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "4px" }}>
                          {inv.isPlaceholder ? (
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
                            <span
                              style={{
                                fontWeight: 700,
                                fontSize: "var(--pma-text-base, 13px)",
                                color: "#0047AB",
                              }}
                              title={
                                inv.canonicalInvoiceNo &&
                                inv.canonicalInvoiceNo !== String(inv.displayRef || "").replace(/^#/, "")
                                  ? `Full reference: ${inv.canonicalInvoiceNo}`
                                  : undefined
                              }
                            >
                              {String(inv.displayRef || "").replace(/^#/, "")}
                            </span>
                          )}
                          {inv.isCreditNote && (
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
                          {inv.isMultiJobSplit && (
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
                              Split ({inv.attachedJobs.length} jobs)
                            </span>
                          )}
                        </div>
                      </td>

                      {/* 2. Client */}
                      <td style={{ padding: "10px 10px", verticalAlign: "middle", wordBreak: "normal", overflowWrap: "break-word" }}>
                        <div style={{ fontWeight: 700, color: "#0f172a", fontSize: "var(--pma-text-base, 13px)", lineHeight: 1.35 }}>
                          {formatClientNameDisplay(inv.client)}
                        </div>
                      </td>

                      {/* 3. Description / reference */}
                      <td style={{ padding: "10px 10px", verticalAlign: "middle", wordBreak: "normal", overflowWrap: "break-word" }}>
                        {inv.displayDescription ? (
                          <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", fontWeight: 500, lineHeight: 1.35 }}>
                              {inv.displayDescription}
                            </div>
                            {inv.secondaryDescription && (
                              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", lineHeight: 1.3 }}>
                                {inv.secondaryDescription}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span style={{ color: "#94a3b8", fontSize: "var(--pma-text-sm, 12.5px)" }}>—</span>
                        )}
                      </td>

                      {/* 4. Job name */}
                      <td style={{ padding: "10px 10px", verticalAlign: "middle", position: "relative", wordBreak: "normal", overflowWrap: "break-word" }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", width: "100%" }}>
                          {inv.isUnassigned ? (
                            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                              <span
                                style={{
                                  padding: "2px 8px",
                                  borderRadius: "10px",
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  fontWeight: 700,
                                  background: inv.isPrePulse ? "#f1f5f9" : "#fff7ed",
                                  color: inv.isPrePulse ? "#475569" : "#c2410c",
                                  border: inv.isPrePulse ? "1px solid #cbd5e1" : "1px solid #fed7aa",
                                }}
                                title={
                                  inv.isPrePulse
                                    ? "Sent before Pulse started (historical accounting record)"
                                    : undefined
                                }
                              >
                                {inv.isPrePulse ? "Pre-Pulse" : "Unassigned"}
                              </span>
                              {canAssignInvoices && !inv.isPrePulse && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setAssignModalCtx({ items: [inv], preselectedJob: null });
                                  }}
                                  style={{
                                    padding: "2px 8px",
                                    borderRadius: "6px",
                                    border: "1px solid #bfdbfe",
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
                              {inv.attachedJobs.map((aj) => {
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
                                      {aj.displayJobName || aj.jobName}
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
                                entityType: "invoice",
                                entityKey: noteKey,
                                ...(primaryRawJob ? { parentEntityKey: buildJobNoteKey(primaryRawJob) } : {}),
                                entityLabel: primaryRawJob
                                  ? buildInvoiceNoteLabel(
                                      primaryRawJob,
                                      { ref: inv.invoiceNo, amount: inv.netAmount, sendDate: inv.sendDate },
                                      1,
                                      currencySymbol
                                    )
                                  : `${formatClientNameDisplay(inv.client)} — ${inv.displayRef}`,
                                drawerTitle: "Invoice notes",
                                contextMeta: {
                                  ref: inv.invoiceNo || "",
                                  amount: normalizeAmountFingerprint(inv.netAmount),
                                  sendDate: normalizeDateFingerprint(inv.sendDate),
                                },
                              })
                            }
                          />
                        </div>
                      </td>

                      {/* 5. Amount (Excl. VAT primary + Incl. VAT & details sublines) */}
                      <td style={{ padding: "10px 10px", textAlign: "right", verticalAlign: "middle" }}>
                        <div style={{ fontWeight: 700, color: inv.isCreditNote ? "#7e22ce" : "#0047AB", fontSize: "var(--pma-text-base, 13.5px)" }}>
                          {fmtMoney(inv.netAmount, currencySymbol, thousandsSeparator)}
                        </div>
                        <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "2px" }}>
                          {fmtMoney(inv.grossAmount, currencySymbol, thousandsSeparator)} incl. VAT
                        </div>
                        {inv.status === "Part-paid" && inv.balanceNetAmount > 0.01 && (
                          <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#b45309", marginTop: "1px" }}>
                            {fmtMoney(inv.balanceNetAmount, currencySymbol, thousandsSeparator)} due
                          </div>
                        )}
                        {inv.rechargedAmount > 0 && (
                          <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#1d4ed8", marginTop: "1px" }}>
                            + {fmtMoney(inv.rechargedAmount, currencySymbol, thousandsSeparator)} rechgd
                          </div>
                        )}
                        {inv.isForeignCurrency && (
                          <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#4338ca", marginTop: "1px" }}>
                            {fmtMoney(inv.nativeNetAmount, nativeSym, thousandsSeparator)} {inv.currencyCode}
                          </div>
                        )}
                      </td>

                      {/* 6. Status */}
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
                            {inv.status}
                          </span>
                          {inv.isOverdue && (
                            <span
                              title={
                                inv.termsDueDate || inv.accountingDueDate
                                  ? `Invoice due date: ${formatInvoiceDateDdMmmYy(inv.termsDueDate || inv.accountingDueDate)}`
                                  : undefined
                              }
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
                              {inv.overdueDays}d overdue
                            </span>
                          )}
                          {inv.hasLapsedOverride && inv.overridePaymentDate && (
                            <span
                              title={
                                `Missed promised payment date: ${formatInvoiceDateDdMmmYy(inv.overridePaymentDate)}${inv.overrideNote ? ` — ${inv.overrideNote}` : ""}`
                              }
                              style={{
                                padding: "1px 6px",
                                borderRadius: "8px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 700,
                                background: "#fef3c7",
                                color: "#92400e",
                                border: "1px solid #fcd34d",
                                whiteSpace: "nowrap",
                              }}
                            >
                              Missed {formatInvoiceDateDdMmmYy(inv.overridePaymentDate).slice(0, 6)}
                            </span>
                          )}
                          {inv.isOverdueToSend && (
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
                              {inv.overdueToSendDays}d to send
                            </span>
                          )}
                          {extraReasons.map((reason) => (
                            <span
                              key={reason}
                              style={{
                                padding: "1px 6px",
                                borderRadius: "8px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 600,
                                background: "#f1f5f9",
                                color: "#475569",
                                border: "1px solid #cbd5e1",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {reason}
                            </span>
                          ))}
                        </div>
                      </td>

                      {/* 7. Send date */}
                      <td style={{ padding: "10px 6px", textAlign: "center", color: "#475569", fontSize: "var(--pma-text-sm, 12.5px)", whiteSpace: "nowrap" }}>
                        {formatInvoiceDateDdMmmYy(inv.sendDate)}
                      </td>

                      {/* 8. Days to pay */}
                      <td style={{ padding: "10px 6px", textAlign: "center", color: "#475569", fontSize: "var(--pma-text-sm, 12.5px)", whiteSpace: "nowrap" }}>
                        {inv.sendDate ? `${inv.daysToPay}d` : "—"}
                      </td>

                      {/* 9. Payment date (single winning date + quiet provenance caption) */}
                      <td
                        title={paymentTooltipText}
                        style={{ padding: "10px 6px", textAlign: "center", whiteSpace: "nowrap" }}
                      >
                        <div
                          style={{
                            fontSize: "var(--pma-text-sm, 12.5px)",
                            fontWeight: inv.paymentDateKind === "actual" || inv.hasActiveOverride || inv.hasLapsedOverride ? 700 : 500,
                            color:
                              inv.paymentDateKind === "actual"
                                ? "#15803d"
                                : inv.hasLapsedOverride
                                  ? "#b45309"
                                  : inv.hasActiveOverride
                                    ? "#0047AB"
                                    : expectedDatePastDue && inv.paymentDateSource === "rolled"
                                      ? "#b91c1c"
                                      : "#475569",
                          }}
                        >
                          {formatInvoiceDateDdMmmYy(inv.paymentDate)}
                        </div>
                        {paymentSourceLabel && (
                          <div
                            style={{
                              fontSize: "var(--pma-text-2xs, 10px)",
                              fontWeight: inv.hasActiveOverride || inv.hasLapsedOverride ? 600 : 400,
                              color: inv.hasLapsedOverride
                                ? "#b45309"
                                : inv.hasActiveOverride
                                  ? "#0047AB"
                                  : "#64748b",
                            }}
                          >
                            {paymentSourceLabel}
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
            {filteredInvoices.length === 0 && outsideFilterInvoices.length === 0 ? (
              <div style={{ padding: "2.25rem 1rem", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13.5px)" }}>
                <div>No invoices match your search or filter criteria.</div>
                {((!showPaidInvoices && filterCounts.paid > 0) || (!allDatesActive && periodPreset !== "all")) && (
                  <div style={{ marginTop: "8px", display: "flex", flexWrap: "wrap", gap: "8px", justifyContent: "center" }}>
                    {!showPaidInvoices && filterCounts.paid > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          pendingPreserveAnchorRef.current = { key: null };
                          setShowPaidInvoices(true);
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
                        Show paid invoices ({filterCounts.paid})
                      </button>
                    )}
                    {!allDatesActive && periodPreset !== "all" && (
                      <button
                        type="button"
                        onClick={() => {
                          if (isTableScrollEnabled) {
                            pendingPreserveAnchorRef.current = { key: null };
                          }
                          setPeriodPreset("all");
                          updateFilterType("all");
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
                    )}
                  </div>
                )}
              </div>
            ) : (
              combinedRenderItems.map((item, renderIdx) => {
                if (item.kind === "divider") {
                  const dividerText =
                    filteredInvoices.length > 0
                      ? `Outside current filters (${item.outsideCount})${outsideFilterSummaryText ? ` · ${outsideFilterSummaryText}` : ""}`
                      : `No matches in current filters — showing ${item.outsideCount} ${item.outsideCount === 1 ? "match" : "matches"} outside current filters${outsideFilterSummaryText ? ` (${outsideFilterSummaryText})` : ""}`;
                  return (
                    <div
                      key="m-search-outside-divider"
                      data-search-outside-divider="true"
                      style={{
                        padding: "8px 14px",
                        background: "#f1f5f9",
                        borderTop: filteredInvoices.length > 0 ? "2px solid #cbd5e1" : "none",
                        borderBottom: "1px solid #cbd5e1",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        fontWeight: 600,
                        color: "#475569",
                      }}
                    >
                      {dividerText}
                    </div>
                  );
                }

                const { inv, isOutsideFilter, outsideReasons, inFilterIdx, zebraIdx: idx } = item;
                const statusPill = getStatusPill(inv.status === "None" ? "" : inv.status);
                const nativeSym = getCurrencySymbolFromCode(inv.currencyCode, currencySymbol);
                const primaryAttJob = inv.attachedJobs?.[0] || null;
                const primaryRawJob = primaryAttJob ? jobsById?.[primaryAttJob.jobId] : null;
                const noteKey = primaryRawJob
                  ? buildInvoiceNoteKey(primaryRawJob, { ref: inv.invoiceNo || primaryAttJob.slots?.[0]?.ref || "" }, (primaryAttJob.slots?.[0]?.slotIndex ?? 0) + 1)
                  : `invoice:ref:${normalizeInvRefKey(inv.invoiceNo || inv.id)}`;
                const noteSum = getEntitySummary(noteKey);
                const extraReasons = isOutsideFilter
                  ? outsideReasons.filter(
                      (r) =>
                        r !== "paid invoices" &&
                        r !== "pre-Pulse invoices" &&
                        r !== "blank status" &&
                        !r.endsWith(" status")
                    )
                  : [];
                const showSeparateOverdueDue = Boolean(
                  inv.isOverdue && inv.accountingDueDate && inv.accountingDueDate !== inv.paymentDate
                );
                const expectedDatePastDue = Boolean(inv.isOverdue && !showSeparateOverdueDue);
                const hasActiveMobileNotes = Boolean(
                  (noteSum?.count || 0) > 0 ||
                  (noteSum?.openNotifyCount || 0) > 0 ||
                  (noteSum?.unreadReplyCount || 0) > 0
                );

                return (
                  <div
                    key={`m-${inv.id}`}
                    data-month-start-anchor={!isOutsideFilter && isTableScrollEnabled && inFilterIdx === monthStartAnchorIdx ? "true" : undefined}
                    className={isOutsideFilter ? "search-outside-filter-row" : undefined}
                    onClick={() => setSelectedModalRef({ id: inv.id, invoiceNo: inv.invoiceNo })}
                    style={{
                      padding: "10px 12px",
                      borderBottom: renderIdx === combinedRenderItems.length - 1 ? "none" : "1px solid #e2e8f0",
                      background: isOutsideFilter ? "#f8fafc" : idx % 2 === 0 ? "#ffffff" : "#fbfcfe",
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px",
                      cursor: "pointer",
                    }}
                  >
                    {/* Row 1: Client | Net amount */}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "10px" }}>
                      <div style={{ fontWeight: 700, color: "#0f172a", fontSize: "var(--pma-text-base, 13.5px)", lineHeight: 1.25, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {formatClientNameDisplay(inv.client)}
                      </div>
                      <div style={{ fontWeight: 700, color: inv.isCreditNote ? "#7e22ce" : "#0047AB", fontSize: "var(--pma-text-md, 14px)", fontVariantNumeric: "tabular-nums", flexShrink: 0 }}>
                        {fmtMoney(inv.netAmount, currencySymbol, thousandsSeparator)}
                      </div>
                    </div>

                    {/* Row 2: Ref & Job | Incl. VAT / balance */}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "8px", fontSize: "var(--pma-text-sm, 12px)" }}>
                      <div style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "#475569" }}>
                        {inv.isPlaceholder ? (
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
                              marginRight: "5px",
                            }}
                          >
                            Placeholder
                          </span>
                        ) : (
                          <span
                            style={{ fontWeight: 600, color: "#0047AB" }}
                            title={
                              inv.canonicalInvoiceNo &&
                              inv.canonicalInvoiceNo !== String(inv.displayRef || "").replace(/^#/, "")
                                ? `Full reference: ${inv.canonicalInvoiceNo}`
                                : undefined
                            }
                          >
                            {String(inv.displayRef || "").replace(/^#/, "")}
                          </span>
                        )}
                        {inv.isCreditNote && (
                          <span style={{ marginLeft: "4px", padding: "0 5px", borderRadius: "8px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, background: "#f3e8ff", color: "#7e22ce" }}>
                            Credit note
                          </span>
                        )}
                        {inv.isMultiJobSplit && (
                          <span style={{ marginLeft: "4px", padding: "0 5px", borderRadius: "8px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, background: "#eff6ff", color: "#1d4ed8" }}>
                            Split ({inv.attachedJobs.length})
                          </span>
                        )}
                        {!inv.isUnassigned && primaryAttJob ? (
                          <span> · {primaryAttJob.displayJobName || primaryAttJob.jobName}</span>
                        ) : inv.displayDescription ? (
                          <span> · {inv.displayDescription}</span>
                        ) : null}
                      </div>
                      <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: inv.status === "Part-paid" && inv.balanceNetAmount > 0.01 ? "#b45309" : "#64748b", fontWeight: inv.status === "Part-paid" && inv.balanceNetAmount > 0.01 ? 600 : 400, whiteSpace: "nowrap", flexShrink: 0 }}>
                        {inv.status === "Part-paid" && inv.balanceNetAmount > 0.01
                          ? `${fmtMoney(inv.balanceNetAmount, currencySymbol, thousandsSeparator)} due`
                          : inv.isForeignCurrency
                            ? `${fmtMoney(inv.nativeNetAmount, nativeSym, thousandsSeparator)} ${inv.currencyCode}`
                            : `${fmtMoney(inv.grossAmount, currencySymbol, thousandsSeparator)} incl. VAT`}
                      </div>
                    </div>

                    {inv.isUnassigned && (
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", paddingTop: "1px" }}>
                        <span
                          style={{
                            display: "inline-block",
                            padding: "1px 7px",
                            borderRadius: "10px",
                            fontSize: "var(--pma-text-2xs, 10.5px)",
                            fontWeight: 700,
                            background: inv.isPrePulse ? "#f1f5f9" : "#fff7ed",
                            color: inv.isPrePulse ? "#475569" : "#c2410c",
                            border: inv.isPrePulse ? "1px solid #cbd5e1" : "1px solid #fed7aa",
                          }}
                        >
                          {inv.isPrePulse ? "Pre-Pulse" : "Unassigned"}
                        </span>
                        {canAssignInvoices && !inv.isPrePulse && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setAssignModalCtx({ items: [inv], preselectedJob: null });
                            }}
                            style={{
                              padding: "1px 8px",
                              borderRadius: "6px",
                              border: "1px solid #bfdbfe",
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
                          {inv.status}
                        </span>
                        {inv.isOverdue && (
                          <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, color: "#b91c1c", whiteSpace: "nowrap" }}>
                            {inv.overdueDays}d overdue
                          </span>
                        )}
                        {inv.hasLapsedOverride && inv.overridePaymentDate && (
                          <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, color: "#b45309", whiteSpace: "nowrap" }}>
                            Missed {formatInvoiceDateDdMmmYy(inv.overridePaymentDate).slice(0, 6)}
                          </span>
                        )}
                        {inv.isOverdueToSend && (
                          <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, color: "#b45309", whiteSpace: "nowrap" }}>
                            {inv.overdueToSendDays}d to send
                          </span>
                        )}
                        {extraReasons.map((reason) => (
                          <span key={reason} style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, color: "#475569", whiteSpace: "nowrap" }}>
                            {reason}
                          </span>
                        ))}
                        <span>Sent {formatInvoiceDateDdMmmYy(inv.sendDate)}</span>
                        <span>·</span>
                        <span
                          style={{
                            fontWeight: inv.paymentDateKind === "actual" || inv.hasActiveOverride || inv.hasLapsedOverride ? 600 : 400,
                            color:
                              inv.paymentDateKind === "actual"
                                ? "#15803d"
                                : inv.hasLapsedOverride
                                  ? "#b45309"
                                  : inv.hasActiveOverride
                                    ? "#0047AB"
                                    : expectedDatePastDue
                                      ? "#b91c1c"
                                      : "#64748b",
                          }}
                        >
                          Pay {formatInvoiceDateDdMmmYy(inv.paymentDate)}{inv.hasActiveOverride ? " · Custom" : ""}
                        </span>
                      </div>

                      <span className={hasActiveMobileNotes ? undefined : "inv-mobile-note-empty"}>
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
                              entityType: "invoice",
                              entityKey: noteKey,
                              ...(primaryRawJob ? { parentEntityKey: buildJobNoteKey(primaryRawJob) } : {}),
                              entityLabel: primaryRawJob
                                ? buildInvoiceNoteLabel(
                                    primaryRawJob,
                                    { ref: inv.invoiceNo, amount: inv.netAmount, sendDate: inv.sendDate },
                                    1,
                                    currencySymbol
                                  )
                                : `${formatClientNameDisplay(inv.client)} — ${inv.displayRef}`,
                              drawerTitle: "Invoice notes",
                              contextMeta: {
                                ref: inv.invoiceNo || "",
                                amount: normalizeAmountFingerprint(inv.netAmount),
                                sendDate: normalizeDateFingerprint(inv.sendDate),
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
              flexWrap: "wrap",
              gap: "8px",
            }}
          >
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>
              Page <strong>{safePage}</strong> of <strong>{totalPages}</strong> ({filteredInvoices.length} total)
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
      {selectedInvoice && (
        <PortalInvoiceDetailModal
          isOpen={Boolean(selectedInvoice)}
          invoice={selectedInvoice}
          allInvoicesById={allInvoicesById}
          jobsById={jobsById}
          clientId={clientId}
          clientName={clientName}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          hasAccountingIntegration={hasAccountingIntegration}
          expectedPaymentDateMode={data?.expectedPaymentDateMode || "predicted"}
          isReadOnly={isReadOnly}
          canAssign={canAssignInvoices}
          isSysAdmin={isSysAdmin}
          hasCash={hasCash}
          onClose={() => setSelectedModalRef(null)}
          onSelectInvoice={(sib) => setSelectedModalRef({ id: sib.id, invoiceNo: sib.invoiceNo })}
          viewInJobsLabel={viewInJobsLabel}
          onViewInJobs={
            onNavigateToJob
              ? (attJob) => {
                  setSelectedModalRef(null);
                  onNavigateToJob(attJob.displayJobName || attJob.jobName || attJob.client || "", attJob);
                }
              : undefined
          }
          onMutated={onRefresh}
        />
      )}

      {assignModalCtx && (
        <OptionAJobAssignModal
          isOpen={true}
          itemType="invoice"
          items={assignModalCtx.items}
          preselectedJob={assignModalCtx.preselectedJob}
          jobsById={jobsById}
          allItemsById={allInvoicesById}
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
          onClose={() => setAssignModalCtx(null)}
          onCreateNewJob={(invItem) => {
            setAssignModalCtx(null);
            setNewJobModalInv(invItem);
          }}
          onAssigned={() => {
            setAssignModalCtx(null);
            onRefresh?.();
          }}
          onMutated={onRefresh}
        />
      )}

      {newJobModalInv && (
        <InvoicesNewJobModal
          newJobData={{
            inv: {
              invoiceNo: newJobModalInv.rawAccountingInvoiceNo || newJobModalInv.invoiceNo || "",
              client: newJobModalInv.client || clientName || "",
              job: newJobModalInv.accountingJobHint || newJobModalInv.reference || "",
              amount: newJobModalInv.netAmount,
              vatAmount: newJobModalInv.vatAmount,
              sentDate: newJobModalInv.sendDate ? newJobModalInv.sendDate : "",
              dueDate: newJobModalInv.accountingDueDate || "",
              daysToPay: newJobModalInv.daysToPay ?? 30,
              status: newJobModalInv.status || "",
              isCreditNote: Boolean(newJobModalInv.isCreditNote),
              detectedRechargedAmount: newJobModalInv.rechargedAmount || 0,
            },
          }}
          invoicesClient={{
            clientId,
            clientName,
            defaultDaysToPay: 30,
          }}
          surface={embedded ? "pma" : "portal"}
          currencySymbol={currencySymbol}
          onClose={() => setNewJobModalInv(null)}
          onMarkPullPending={() => {}}
          onSuccess={() => {
            setNewJobModalInv(null);
            onRefresh?.();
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
                setPeriodPreset("all");
                setCustomFrom("");
                setCustomTo("");
                setSortBy("sendDateAsc");
                setShowPrePulse(false);
                pendingPreserveAnchorRef.current = null;
                setShowPaidInvoices(false);
                if (filterType === "paid") updateFilterType("all");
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
        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          <label htmlFor="portal-invoices-drawer-period" style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#334155" }}>
            Time period
          </label>
          <select
            id="portal-invoices-drawer-period"
            value={periodPreset}
            disabled={allDatesActive}
            onChange={(e) => {
              const nextVal = e.target.value;
              if (nextVal === "all" && isTableScrollEnabled) {
                pendingPreserveAnchorRef.current = { key: null };
              }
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
          <label htmlFor="portal-invoices-drawer-sort" style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#334155" }}>
            Sort by
          </label>
          <select
            id="portal-invoices-drawer-sort"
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
            <option value="sendDateAsc">Send date (oldest first)</option>
            <option value="sendDateDesc">Send date (newest first)</option>
            <option value="amountDesc">Amount (highest first)</option>
            <option value="amountAsc">Amount (lowest first)</option>
            <option value="clientAsc">Client (A–Z)</option>
            <option value="clientDesc">Client (Z–A)</option>
            <option value="invoiceNoAsc">Invoice no. (A–Z)</option>
            <option value="invoiceNoDesc">Invoice no. (Z–A)</option>
            <option value="statusAsc">Status</option>
            <option value="daysToPayDesc">Days to pay (highest first)</option>
            <option value="paymentDateAsc">Payment date (oldest first)</option>
            <option value="paymentDateDesc">Payment date (newest first)</option>
          </select>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#334155" }}>Display options</div>
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: "10px",
              padding: "10px 12px",
              borderRadius: "8px",
              border: `1px solid ${showPaidInvoices ? "#93c5fd" : "#e2e8f0"}`,
              background: showPaidInvoices ? "#eff6ff" : "#f8fafc",
              fontSize: "var(--pma-text-base, 13.5px)",
              fontWeight: 600,
              color: showPaidInvoices ? "#0047AB" : "#334155",
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={showPaidInvoices}
              onChange={(e) => {
                const checked = e.target.checked;
                if (checked) {
                  captureTopVisibleInvoiceAnchor();
                  setShowPaidInvoices(true);
                } else {
                  pendingPreserveAnchorRef.current = null;
                  setShowPaidInvoices(false);
                  if (filterType === "paid") updateFilterType("all");
                }
                setCurrentPage(1);
              }}
              style={{ width: "16px", height: "16px", accentColor: "#0047AB", margin: 0 }}
            />
            <span>Show paid invoices</span>
          </label>

          {showPrePulseToggle && (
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
              <span>Show pre-Pulse invoices</span>
            </label>
          )}
        </div>

        {canAssignInvoices && (unassignedInboxItems.length > 0 || ignoredInvoices.length > 0) && (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#334155" }}>Assignment inbox</div>
            {unassignedInboxItems.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setMobileFiltersOpen(false);
                  setUnassignedModalTab("unassigned");
                  setUnassignedModalOpen(true);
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
                {`Unassigned invoices (${unassignedInboxItems.length})`}
              </button>
            )}
            {ignoredInvoices.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setMobileFiltersOpen(false);
                  setUnassignedModalTab("ignored");
                  setUnassignedModalOpen(true);
                }}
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
                {`Ignored invoices (${ignoredInvoices.length})`}
              </button>
            )}
          </div>
        )}
      </PortalMobileDrawer>

      <style jsx>{`
        .portal-mobile-sort-row,
        .portal-mobile-card-list,
        .portal-inv-mobile-bar-btns {
          display: none;
        }
        .search-outside-filter-row {
          opacity: 0.78;
          transition: opacity 0.15s ease;
        }
        .search-outside-filter-row:hover {
          opacity: 1;
        }
        @media (max-width: 768px) {
          .portal-desktop-table {
            display: none !important;
          }
          .portal-invoices-table-scroll {
            overflow-y: visible !important;
            max-height: none !important;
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
          .is-portal-invoices .portal-invoices-top-controls-bar,
          .is-portal-invoices .portal-mobile-sort-row,
          .is-portal-invoices .portal-invoices-paid-toggle-wrap {
            display: none !important;
          }
          .is-portal-invoices .portal-filter-container {
            padding: 0 !important;
            border: none !important;
            background: transparent !important;
          }
          .is-portal-invoices .portal-inv-mobile-bar-btns {
            display: inline-flex !important;
            align-items: center;
            gap: 6px;
            flex-shrink: 0;
          }
          .is-portal-invoices .portal-inv-search-input-wrap {
            flex-wrap: nowrap !important;
            width: 100% !important;
            min-width: 0 !important;
          }
          .is-portal-invoices .portal-inv-search-input-wrap > :global(div:has(> input)) {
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
          .is-portal-invoices .inv-mobile-note-empty {
            display: none !important;
          }
          .portal-action-bar h2 {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
          }
          .portal-invoices-send-date-bar {
            width: 100% !important;
            padding: 8px 10px !important;
            gap: 8px !important;
          }
          .portal-invoices-send-date-bar label,
          .portal-invoices-send-date-bar select {
            font-size: 13px !important;
          }
          .portal-invoices-send-date-bar select {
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
