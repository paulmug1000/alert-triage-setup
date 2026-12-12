import React, { useState, useEffect, useMemo, useCallback } from "react";
import DateInput from "../DateInput";
import DeferredSearchInput from "../DeferredSearchInput";
import { PortalTableSkeleton } from "../Skeleton";
import PulseNoteTrigger from "./PulseNoteTrigger";
import PortalInvoiceDetailModal from "./PortalInvoiceDetailModal";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { formatMoney as formatDeepMoney } from "../../services/deepDiveHelper";
import { downloadCsv, getStatusPill, sanitizeSpreadsheetTerms } from "../../utils/helpers";
import {
  computePortalInvoicesKpis,
  filterAndSortPortalInvoices,
  formatInvoiceDateDdMmmYy,
  isAllDatesActionFilter,
  matchesPortalInvoiceFilter,
  normalizeInvRefKey,
  resolveDateWindowBounds,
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
  matchCaseInsensitiveOption,
} from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";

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
  "fromMonthStart",
  "thisMonth",
  "lastMonth",
  "last3Months",
  "fy",
  "all",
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
  { id: "fromMonthStart", label: "From 1st of month" },
  { id: "thisMonth", label: "This month" },
  { id: "lastMonth", label: "Last month" },
  { id: "last3Months", label: "Last 3 months" },
  { id: "fy", label: "Current financial year" },
  { id: "all", label: "All dates" },
  { id: "custom", label: "Custom range" },
];

const PAGE_SIZE = 25;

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
  currencySymbol: propCurrencySymbol,
  thousandsSeparator: propThousandsSeparator,
  isLoading,
  error,
  onRefresh,
  onNavigateToJob,
  isReadOnly = false,
}) {
  const popstateTick = usePortalPopstateTick();
  const { openNotes, openAllNotes, getEntitySummary } = usePulseNotes();

  const [filterType, setFilterType] = useState(() => {
    const p = readPortalSearchParams();
    return matchCaseInsensitiveOption(p.get("filter"), ALLOWED_FILTERS) || "all";
  });
  const [periodPreset, setPeriodPreset] = useState(() => {
    const p = readPortalSearchParams();
    return matchCaseInsensitiveOption(p.get("period"), ALLOWED_PERIODS) || "fromMonthStart";
  });
  const [customFrom, setCustomFrom] = useState(() => readPortalSearchParams().get("from") || "");
  const [customTo, setCustomTo] = useState(() => readPortalSearchParams().get("to") || "");
  const [searchTerm, setSearchTerm] = useState(() => readPortalSearchParams().get("q") || "");
  const [sortBy, setSortBy] = useState(() => {
    const p = readPortalSearchParams();
    return matchCaseInsensitiveOption(p.get("sort"), ALLOWED_SORTS) || "sendDateAsc";
  });
  const [currentPage, setCurrentPage] = useState(() => {
    const n = parseInt(readPortalSearchParams().get("page") || "1", 10);
    return Number.isFinite(n) && n >= 1 ? n : 1;
  });

  const [selectedModalRef, setSelectedModalRef] = useState(null); // { id, invoiceNo }

  // Sync state from browser Back/Forward
  useEffect(() => {
    if (popstateTick === 0) return;
    const p = readPortalSearchParams();
    setFilterType(matchCaseInsensitiveOption(p.get("filter"), ALLOWED_FILTERS) || "all");
    setPeriodPreset(matchCaseInsensitiveOption(p.get("period"), ALLOWED_PERIODS) || "fromMonthStart");
    setCustomFrom(p.get("from") || "");
    setCustomTo(p.get("to") || "");
    setSearchTerm(p.get("q") || "");
    setSortBy(matchCaseInsensitiveOption(p.get("sort"), ALLOWED_SORTS) || "sendDateAsc");
    const n = parseInt(p.get("page") || "1", 10);
    setCurrentPage(Number.isFinite(n) && n >= 1 ? n : 1);
  }, [popstateTick]);

  // Keep URL parameters synced cleanly
  useEffect(() => {
    syncPortalViewParams("invoices", {
      filter: filterType === "all" ? "" : filterType,
      period: periodPreset === "fromMonthStart" ? "" : periodPreset,
      from: periodPreset === "custom" ? customFrom : "",
      to: periodPreset === "custom" ? customTo : "",
      q: searchTerm,
      sort: sortBy === "sendDateAsc" ? "" : sortBy,
      page: currentPage > 1 ? String(currentPage) : "",
    });
  }, [filterType, periodPreset, customFrom, customTo, searchTerm, sortBy, currentPage]);

  const currencySymbol = data?.currencySymbol || propCurrencySymbol || "£";
  const thousandsSeparator = data?.thousandsSeparator || propThousandsSeparator || ",";
  const hasAccountingIntegration = Boolean(data?.hasAccountingIntegration);
  const fyStartYmd = data?.fyStartYmd || "";
  const fyEndYmd = data?.fyEndYmd || "";
  const todayYmd = data?.todayYmd || "";

  const allInvoices = useMemo(() => (Array.isArray(data?.invoices) ? data.invoices : []), [data?.invoices]);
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
      return allInvoices.find((inv) => normalizeInvRefKey(inv.invoiceNo) === targetKey) || null;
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
      }),
    [allInvoices, periodPreset, customFrom, customTo, fyStartYmd, fyEndYmd, todayYmd]
  );

  // Filter pill badge counts:
  // - Status counts respect the selected period + search query
  // - All-dates action filters (Overdue, Overdue to send, Unassigned) count across all dates (respecting search query)
  const filterCounts = useMemo(() => {
    const qLower = searchTerm.trim().toLowerCase();
    const searchFiltered = qLower
      ? allInvoices.filter((inv) => (inv._searchText || "").includes(qLower))
      : allInvoices;

    const inPeriod = filterAndSortPortalInvoices(searchFiltered, {
      filter: "all",
      period: periodPreset,
      from: customFrom,
      to: customTo,
      q: "",
      sort: "sendDateAsc",
      fyStartYmd,
      fyEndYmd,
      todayYmd,
    });

    const counts = {
      all: inPeriod.length,
      none: 0,
      draft: 0,
      sent: 0,
      partPaid: 0,
      paid: 0,
      overdue: 0,
      overdueToSend: 0,
      unassigned: 0,
    };

    for (const inv of inPeriod) {
      if (inv.status === "None") counts.none++;
      else if (inv.status === "Draft") counts.draft++;
      else if (inv.status === "Sent") counts.sent++;
      else if (inv.status === "Part-paid") counts.partPaid++;
      else if (inv.status === "Paid") counts.paid++;
    }

    for (const inv of searchFiltered) {
      if (inv.isOverdue) counts.overdue++;
      if (inv.isOverdueToSend) counts.overdueToSend++;
      if (inv.isUnassigned) counts.unassigned++;
    }

    return counts;
  }, [allInvoices, searchTerm, periodPreset, customFrom, customTo, fyStartYmd, fyEndYmd, todayYmd]);

  const filteredInvoices = useMemo(
    () =>
      filterAndSortPortalInvoices(allInvoices, {
        filter: filterType,
        period: periodPreset,
        from: customFrom,
        to: customTo,
        q: searchTerm,
        sort: sortBy,
        fyStartYmd,
        fyEndYmd,
        todayYmd,
      }),
    [allInvoices, filterType, periodPreset, customFrom, customTo, searchTerm, sortBy, fyStartYmd, fyEndYmd, todayYmd]
  );

  // Inline summary for the currently filtered table rows
  const filteredSummary = useMemo(() => {
    let totalNet = 0;
    let totalGross = 0;
    let paidDaysSum = 0;
    let paidDaysCount = 0;
    for (const inv of filteredInvoices) {
      totalNet += Number(inv.netAmount) || 0;
      totalGross += Number(inv.grossAmount) || 0;
      if (inv.status === "Paid" && inv.sendDate && Number.isFinite(Number(inv.daysToPay))) {
        paidDaysSum += Number(inv.daysToPay);
        paidDaysCount++;
      }
    }
    return {
      count: filteredInvoices.length,
      totalNet: Math.round(totalNet * 100) / 100,
      totalGross: Math.round(totalGross * 100) / 100,
      avgDaysToPay: paidDaysCount > 0 ? Math.round(paidDaysSum / paidDaysCount) : null,
    };
  }, [filteredInvoices]);

  const totalPages = Math.max(1, Math.ceil(filteredInvoices.length / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const paginatedInvoices = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredInvoices.slice(start, start + PAGE_SIZE);
  }, [filteredInvoices, safePage]);

  const handleDownloadCsv = () => {
    if (filteredInvoices.length === 0) return;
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
    const rows = filteredInvoices.map((inv) => {
      const jobCol = inv.isUnassigned
        ? "Unassigned"
        : inv.attachedJobs.map((aj) => (aj.monthLabel ? `${aj.displayJobName} (${aj.monthLabel})` : aj.displayJobName)).join("; ");
      const overdueLabel = inv.isOverdue
        ? `${inv.overdueDays}d overdue`
        : inv.isOverdueToSend
          ? `${inv.overdueToSendDays}d overdue to send`
          : "";
      return [
        inv.isPlaceholder ? "Scheduled" : inv.invoiceNo,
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
        <p style={{ margin: "0 0 12px 0", fontSize: "14px" }}>{sanitizeSpreadsheetTerms(error)}</p>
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
    return <PortalTableSkeleton title="Invoices" columns={8} />;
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

  const showUnassignedPill = hasAccountingIntegration || filterCounts.unassigned > 0 || filterType === "unassigned";

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "1rem",
        width: "100%",
        fontFamily: "var(--font-pulse-sans)",
      }}
    >
      {/* Action Bar */}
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
          <span
            style={{
              padding: "2px 8px",
              borderRadius: "10px",
              fontSize: "11px",
              fontWeight: 700,
              background: "rgba(0, 71, 171, 0.08)",
              color: "#0047AB",
            }}
          >
            {filteredInvoices.length} shown
          </span>
        </div>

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

          <PulseNoteTrigger
            variant="toolbar"
            title="Invoice notes"
            onClick={() => openAllNotes({ entityType: "invoice" })}
          />
        </div>
      </div>

      {/* Option A: 4 Bounded Actionable Summary Cards */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          gap: "12px",
        }}
      >
        {/* Card 1: Invoiced this month / period */}
        <div
          style={{
            background: "#ffffff",
            border: "1px solid #e2e8f0",
            borderRadius: "10px",
            padding: "14px 16px",
            boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
            display: "flex",
            flexDirection: "column",
            gap: "4px",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
            <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
              {kpis.invoicedPeriod.title}
            </span>
            <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 600 }}>
              {kpis.invoicedPeriod.subtitle}
            </span>
          </div>
          <div style={{ fontSize: "1.45rem", fontWeight: 800, color: "#0047AB", lineHeight: 1.2 }}>
            {fmtMoney(kpis.invoicedPeriod.netAmount, currencySymbol, thousandsSeparator, 0)}
            <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
              excl. VAT
            </span>
          </div>
          <div style={{ fontSize: "12px", color: "#64748b" }}>
            {kpis.invoicedPeriod.count} {kpis.invoicedPeriod.count === 1 ? "invoice" : "invoices"} ·{" "}
            {fmtMoney(kpis.invoicedPeriod.grossAmount, currencySymbol, thousandsSeparator, 0)} incl. VAT
          </div>
          {kpis.invoicedPeriod.scheduledCount > 0 && (
            <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "2px", fontWeight: 600 }}>
              + {fmtMoney(kpis.invoicedPeriod.scheduledNet, currencySymbol, thousandsSeparator, 0)} scheduled / draft ({kpis.invoicedPeriod.scheduledCount})
            </div>
          )}
        </div>

        {/* Card 2: Awaiting payment */}
        <button
          type="button"
          onClick={() => {
            setFilterType((prev) => (prev === "awaiting" ? "all" : "awaiting"));
            setCurrentPage(1);
          }}
          style={{
            textAlign: "left",
            background: filterType === "awaiting" ? "#f0f7ff" : "#ffffff",
            border: filterType === "awaiting" ? "1px solid #0047AB" : "1px solid #e2e8f0",
            borderRadius: "10px",
            padding: "14px 16px",
            boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
            display: "flex",
            flexDirection: "column",
            gap: "4px",
            cursor: "pointer",
            fontFamily: "inherit",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
            <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
              Awaiting payment
            </span>
            <span style={{ fontSize: "11px", color: "#0369a1", fontWeight: 600 }}>
              All dates
            </span>
          </div>
          <div style={{ fontSize: "1.45rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.2 }}>
            {fmtMoney(kpis.awaitingPayment.netAmount, currencySymbol, thousandsSeparator, 0)}
            <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
              excl. VAT
            </span>
          </div>
          <div style={{ fontSize: "12px", color: "#64748b" }}>
            {kpis.awaitingPayment.count} unpaid {kpis.awaitingPayment.count === 1 ? "invoice" : "invoices"} ·{" "}
            {fmtMoney(kpis.awaitingPayment.grossAmount, currencySymbol, thousandsSeparator, 0)} incl. VAT
          </div>
        </button>

        {/* Card 3: Overdue */}
        <button
          type="button"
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
            padding: "14px 16px",
            boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
            display: "flex",
            flexDirection: "column",
            gap: "4px",
            cursor: "pointer",
            fontFamily: "inherit",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
            <span style={{ fontSize: "12px", fontWeight: 700, color: kpis.overdue.count > 0 ? "#991b1b" : "#475569" }}>
              Overdue
            </span>
            <span style={{ fontSize: "11px", color: kpis.overdue.count > 0 ? "#b91c1c" : "#64748b", fontWeight: 600 }}>
              All dates
            </span>
          </div>
          <div
            style={{
              fontSize: "1.45rem",
              fontWeight: 800,
              color: kpis.overdue.count > 0 ? "#b91c1c" : "#15803d",
              lineHeight: 1.2,
            }}
          >
            {fmtMoney(kpis.overdue.netAmount, currencySymbol, thousandsSeparator, 0)}
            <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
              excl. VAT
            </span>
          </div>
          <div style={{ fontSize: "12px", color: "#64748b" }}>
            {kpis.overdue.count === 0
              ? "No overdue invoices"
              : `${kpis.overdue.count} overdue · ${fmtMoney(kpis.overdue.grossAmount, currencySymbol, thousandsSeparator, 0)} incl. VAT`}
          </div>
        </button>

        {/* Card 4: Needs attention */}
        <div
          style={{
            background: "#ffffff",
            border: kpis.needsAttention.totalCount > 0 ? "1px solid #fde68a" : "1px solid #e2e8f0",
            borderRadius: "10px",
            padding: "14px 16px",
            boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
            display: "flex",
            flexDirection: "column",
            gap: "8px",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
            <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
              Needs attention
            </span>
            <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 600 }}>
              All dates
            </span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            <button
              type="button"
              onClick={() => {
                setFilterType((prev) => (prev === "overdueToSend" ? "all" : "overdueToSend"));
                setCurrentPage(1);
              }}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "4px 8px",
                borderRadius: "6px",
                border: filterType === "overdueToSend" ? "1px solid #d97706" : "1px solid #e2e8f0",
                background: filterType === "overdueToSend"
                  ? "#fef3c7"
                  : kpis.needsAttention.overdueToSendCount > 0
                    ? "#fffbeb"
                    : "#f8fafc",
                color: kpis.needsAttention.overdueToSendCount > 0 ? "#92400e" : "#64748b",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              <span>Overdue to send ({kpis.needsAttention.overdueToSendCount})</span>
              <span>{fmtMoney(kpis.needsAttention.overdueToSendNet, currencySymbol, thousandsSeparator, 0)}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setFilterType((prev) => (prev === "unassigned" ? "all" : "unassigned"));
                setCurrentPage(1);
              }}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "4px 8px",
                borderRadius: "6px",
                border: filterType === "unassigned" ? "1px solid #ea580c" : "1px solid #e2e8f0",
                background: filterType === "unassigned"
                  ? "#ffedd5"
                  : kpis.needsAttention.unassignedCount > 0
                    ? "#fff7ed"
                    : "#f8fafc",
                color: kpis.needsAttention.unassignedCount > 0 ? "#9a3412" : "#64748b",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              <span>Unassigned ({kpis.needsAttention.unassignedCount})</span>
              <span>{fmtMoney(kpis.needsAttention.unassignedNet, currencySymbol, thousandsSeparator, 0)}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Filter & Period Bar */}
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
            { id: "all", label: `All (${filterCounts.all})` },
            { id: "none", label: `None (${filterCounts.none})` },
            { id: "draft", label: `Draft (${filterCounts.draft})` },
            { id: "sent", label: `Sent (${filterCounts.sent})` },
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
                  fontSize: "12px",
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

          <span style={{ width: "1px", height: "18px", background: "#e2e8f0", margin: "0 2px" }} />

          <button
            type="button"
            onClick={() => {
              setFilterType((prev) => (prev === "overdue" ? "all" : "overdue"));
              setCurrentPage(1);
            }}
            style={{
              padding: "3px 10px",
              borderRadius: "14px",
              fontSize: "12px",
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
              setFilterType((prev) => (prev === "overdueToSend" ? "all" : "overdueToSend"));
              setCurrentPage(1);
            }}
            style={{
              padding: "3px 10px",
              borderRadius: "14px",
              fontSize: "12px",
              fontWeight: 700,
              cursor: "pointer",
              border: filterType === "overdueToSend" ? "1px solid #d97706" : "1px solid #fde68a",
              background: filterType === "overdueToSend" ? "#d97706" : "#fffbeb",
              color: filterType === "overdueToSend" ? "#ffffff" : "#92400e",
            }}
          >
            Overdue to send ({filterCounts.overdueToSend})
          </button>

          {showUnassignedPill && (
            <button
              type="button"
              onClick={() => {
                setFilterType((prev) => (prev === "unassigned" ? "all" : "unassigned"));
                setCurrentPage(1);
              }}
              style={{
                padding: "3px 10px",
                borderRadius: "14px",
                fontSize: "12px",
                fontWeight: 700,
                cursor: "pointer",
                border: filterType === "unassigned" ? "1px solid #c2410c" : "1px solid #fed7aa",
                background: filterType === "unassigned" ? "#ea580c" : "#fff7ed",
                color: filterType === "unassigned" ? "#ffffff" : "#9a3412",
              }}
            >
              Unassigned ({filterCounts.unassigned})
            </button>
          )}
        </div>

        {/* Date Window Controls */}
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <label htmlFor="portal-invoices-period" style={{ fontSize: "12px", fontWeight: 600, color: "#475569" }}>
            Send date:
          </label>
          <select
            id="portal-invoices-period"
            value={periodPreset}
            disabled={allDatesActive}
            onChange={(e) => {
              setPeriodPreset(e.target.value);
              setCurrentPage(1);
            }}
            style={{
              padding: "4px 8px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              fontSize: "12.5px",
              fontWeight: 600,
              background: allDatesActive ? "#f1f5f9" : "#ffffff",
              color: allDatesActive ? "#64748b" : "#0f172a",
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
                style={{ padding: "4px 6px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px" }}
              />
              <span style={{ fontSize: "12px", color: "#64748b" }}>to</span>
              <DateInput
                value={customTo}
                outputFormat="iso"
                onChange={(e) => {
                  setCustomTo(e.target.value);
                  setCurrentPage(1);
                }}
                aria-label="To date"
                style={{ padding: "4px 6px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px" }}
              />
            </div>
          )}

          {allDatesActive && (
            <span
              style={{
                padding: "3px 8px",
                borderRadius: "6px",
                fontSize: "11.5px",
                fontWeight: 600,
                background: "#eff6ff",
                color: "#1d4ed8",
                border: "1px solid #bfdbfe",
              }}
            >
              Showing all dates
            </span>
          )}
        </div>
      </div>

      {/* Main Invoices Table Card */}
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
        {/* Search Bar + Filtered Rows Inline Summary */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "10px",
            padding: "0.65rem 1rem",
            background: "#ffffff",
            borderBottom: "1px solid #e2e8f0",
          }}
        >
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
              fontSize: "13px",
              width: "100%",
              maxWidth: "360px",
            }}
          />

          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", fontSize: "12.5px", color: "#475569" }}>
            <span>
              <strong>{filteredSummary.count}</strong> {filteredSummary.count === 1 ? "invoice" : "invoices"}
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
                  fontSize: "11.5px",
                  fontWeight: 600,
                  background: "#f0fdf4",
                  color: "#166534",
                  border: "1px solid #bbf7d0",
                }}
              >
                Avg {filteredSummary.avgDaysToPay} days to pay
              </span>
            )}
          </div>
        </div>

        {/* Table */}
        <div style={{ overflowX: "auto", width: "100%", WebkitOverflowScrolling: "touch" }}>
          <table
            className="portal-data-table"
            style={{
              width: "100%",
              minWidth: "1060px",
              borderCollapse: "separate",
              borderSpacing: 0,
              fontSize: "13.5px",
              tableLayout: "fixed",
            }}
          >
            <thead style={{ background: "#0047AB" }}>
              <tr style={{ background: "#0047AB", color: "#ffffff" }}>
                {[
                  { base: "invoiceNo", label: "Invoice no.", width: "10%", align: "left", defaultDir: "asc", pad: "10px 10px" },
                  { base: "client", label: "Client", width: "12.5%", align: "left", defaultDir: "asc", pad: "10px 10px" },
                  { base: "description", label: "Description / reference", width: "17%", align: "left", defaultDir: "asc", pad: "10px 10px", wrapHeader: true },
                  { base: "jobName", label: "Job name", width: "16.5%", align: "left", defaultDir: "asc", pad: "10px 10px" },
                  { base: "amount", label: "Amount", width: "12%", align: "right", defaultDir: "desc", pad: "10px 10px" },
                  { base: "status", label: "Status", width: "10.5%", align: "left", defaultDir: "asc", pad: "10px 8px" },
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
                        fontSize: "12.8px",
                        background: "#0047AB",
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
                        <span style={{ fontSize: "10px", opacity: isActive ? 1 : 0.45 }}>{indicator}</span>
                      </span>
                    </th>
                  );
                })}
              </tr>
            </thead>

            <tbody>
              {paginatedInvoices.length === 0 ? (
                <tr>
                  <td colSpan={9} style={{ padding: "3rem", textAlign: "center", color: "#64748b", fontSize: "14px" }}>
                    <div>No invoices match your search or filter criteria.</div>
                    {!allDatesActive && periodPreset !== "all" && (
                      <div style={{ marginTop: "8px" }}>
                        <button
                          type="button"
                          onClick={() => {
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
                            fontSize: "12.5px",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Show all dates ({windowBounds.label} active)
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ) : (
                paginatedInvoices.map((inv, idx) => {
                  const statusPill = getStatusPill(inv.status === "None" ? "" : inv.status);
                  const nativeSym = getCurrencySymbolFromCode(inv.currencyCode, currencySymbol);
                  const primaryAttJob = inv.attachedJobs?.[0] || null;
                  const primaryRawJob = primaryAttJob ? jobsById?.[primaryAttJob.jobId] : null;
                  const noteKey = primaryRawJob
                    ? buildInvoiceNoteKey(primaryRawJob, { ref: inv.invoiceNo || primaryAttJob.slots?.[0]?.ref || "" }, (primaryAttJob.slots?.[0]?.slotIndex ?? 0) + 1)
                    : `invoice:ref:${normalizeInvRefKey(inv.invoiceNo || inv.id)}`;
                  const noteSum = getEntitySummary(noteKey);

                  return (
                    <tr
                      key={inv.id}
                      className="pulse-note-row"
                      onClick={() => setSelectedModalRef({ id: inv.id, invoiceNo: inv.invoiceNo })}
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
                      {/* 1. Invoice no. */}
                      <td style={{ padding: "10px 10px", verticalAlign: "middle", wordBreak: "break-word" }}>
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "3px" }}>
                          <span
                            style={{
                              fontWeight: 700,
                              fontSize: "13px",
                              color: inv.isPlaceholder ? "#64748b" : "#0047AB",
                              fontStyle: inv.isPlaceholder ? "italic" : "normal",
                            }}
                          >
                            {inv.displayRef}
                          </span>
                          {inv.isCreditNote && (
                            <span
                              style={{
                                padding: "1px 6px",
                                borderRadius: "10px",
                                fontSize: "10px",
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
                                fontSize: "10px",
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
                      <td style={{ padding: "10px 10px", verticalAlign: "middle", wordBreak: "break-word", overflowWrap: "break-word" }}>
                        <div style={{ fontWeight: 700, color: "#0f172a", fontSize: "13px", lineHeight: 1.35 }}>
                          {inv.client || "—"}
                        </div>
                      </td>

                      {/* 3. Description / reference */}
                      <td style={{ padding: "10px 10px", verticalAlign: "middle", wordBreak: "break-word", overflowWrap: "break-word" }}>
                        {inv.displayDescription ? (
                          <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                            <div style={{ fontSize: "12.5px", color: "#334155", fontWeight: 500, lineHeight: 1.35 }}>
                              {inv.displayDescription}
                            </div>
                            {inv.secondaryDescription && (
                              <div style={{ fontSize: "11px", color: "#64748b", lineHeight: 1.3 }}>
                                {inv.secondaryDescription}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span style={{ color: "#94a3b8", fontSize: "12.5px" }}>—</span>
                        )}
                      </td>

                      {/* 4. Job name */}
                      <td style={{ padding: "10px 10px", verticalAlign: "middle", wordBreak: "break-word", overflowWrap: "break-word" }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                          {inv.isUnassigned ? (
                            <span
                              style={{
                                padding: "2px 8px",
                                borderRadius: "10px",
                                fontSize: "11px",
                                fontWeight: 700,
                                background: "#fff7ed",
                                color: "#c2410c",
                                border: "1px solid #fed7aa",
                              }}
                            >
                              Unassigned
                            </span>
                          ) : (
                            <div style={{ display: "flex", flexDirection: "column", gap: "4px", minWidth: 0 }}>
                              {inv.attachedJobs.map((aj) => (
                                <div key={aj.jobId} style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                                  <span style={{ fontSize: "12.5px", fontWeight: 600, color: "#1e293b", lineHeight: 1.3 }}>
                                    {aj.displayJobName || aj.jobName}
                                  </span>
                                  {aj.monthLabel && (
                                    <span
                                      style={{
                                        padding: "1px 5px",
                                        borderRadius: "8px",
                                        fontSize: "10px",
                                        fontWeight: 600,
                                        background: "#f0f9ff",
                                        color: "#0369a1",
                                        border: "1px solid #bae6fd",
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      {aj.monthLabel}
                                    </span>
                                  )}
                                  {aj.type === "Pipeline" && (
                                    <span
                                      style={{
                                        padding: "1px 5px",
                                        borderRadius: "8px",
                                        fontSize: "10px",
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
                              ))}
                            </div>
                          )}

                          <PulseNoteTrigger
                            variant="row"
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
                                  : `${inv.client || clientName} — ${inv.displayRef}`,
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
                        <div style={{ fontWeight: 700, color: inv.isCreditNote ? "#7e22ce" : "#0047AB", fontSize: "13.5px" }}>
                          {fmtMoney(inv.netAmount, currencySymbol, thousandsSeparator)}
                        </div>
                        <div style={{ fontSize: "11px", color: "#64748b", marginTop: "2px" }}>
                          {fmtMoney(inv.grossAmount, currencySymbol, thousandsSeparator)} incl. VAT
                        </div>
                        {inv.status === "Part-paid" && inv.balanceNetAmount > 0.01 && (
                          <div style={{ fontSize: "10.5px", fontWeight: 600, color: "#b45309", marginTop: "1px" }}>
                            {fmtMoney(inv.balanceNetAmount, currencySymbol, thousandsSeparator)} due
                          </div>
                        )}
                        {inv.rechargedAmount > 0 && (
                          <div style={{ fontSize: "10.5px", fontWeight: 600, color: "#1d4ed8", marginTop: "1px" }}>
                            + {fmtMoney(inv.rechargedAmount, currencySymbol, thousandsSeparator)} rechgd
                          </div>
                        )}
                        {inv.isForeignCurrency && (
                          <div style={{ fontSize: "10.5px", color: "#4338ca", marginTop: "1px" }}>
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
                              fontSize: "11.5px",
                              fontWeight: 700,
                              whiteSpace: "nowrap",
                            }}
                          >
                            {inv.status}
                          </span>
                          {inv.isOverdue && (
                            <span
                              style={{
                                padding: "1px 6px",
                                borderRadius: "8px",
                                fontSize: "10px",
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
                          {inv.isOverdueToSend && (
                            <span
                              style={{
                                padding: "1px 6px",
                                borderRadius: "8px",
                                fontSize: "10px",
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
                        </div>
                      </td>

                      {/* 7. Send date */}
                      <td style={{ padding: "10px 6px", textAlign: "center", color: "#475569", fontSize: "12.5px", whiteSpace: "nowrap" }}>
                        {formatInvoiceDateDdMmmYy(inv.sendDate)}
                      </td>

                      {/* 8. Days to pay */}
                      <td style={{ padding: "10px 6px", textAlign: "center", color: "#475569", fontSize: "12.5px", whiteSpace: "nowrap" }}>
                        {inv.sendDate ? `${inv.daysToPay}d` : "—"}
                      </td>

                      {/* 9. Payment date */}
                      <td style={{ padding: "10px 6px", textAlign: "center", whiteSpace: "nowrap" }}>
                        <div
                          style={{
                            fontSize: "12.5px",
                            fontWeight: inv.paymentDateKind === "actual" || inv.isOverdue ? 700 : 500,
                            color: inv.paymentDateKind === "actual" ? "#15803d" : inv.isOverdue ? "#b91c1c" : "#475569",
                          }}
                        >
                          {formatInvoiceDateDdMmmYy(inv.paymentDate)}
                        </div>
                        {inv.paymentDate && inv.paymentDateKind === "due" && (
                          <div style={{ fontSize: "10px", color: inv.isOverdue ? "#b91c1c" : "#94a3b8" }}>
                            Expected
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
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
            <div style={{ fontSize: "12.5px", color: "#64748b" }}>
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
                  fontSize: "12px",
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
                  fontSize: "12px",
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
          isReadOnly={isReadOnly}
          onClose={() => setSelectedModalRef(null)}
          onSelectInvoice={(sib) => setSelectedModalRef({ id: sib.id, invoiceNo: sib.invoiceNo })}
          onViewInJobs={(attJob) => {
            setSelectedModalRef(null);
            onNavigateToJob?.(attJob.displayJobName || attJob.jobName || attJob.client || "");
          }}
          onMutated={onRefresh}
        />
      )}
    </div>
  );
}
