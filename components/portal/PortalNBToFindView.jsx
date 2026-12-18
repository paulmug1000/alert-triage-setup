import React, { useState, useEffect, useMemo, useCallback } from "react";
import Spinner from "../Spinner";
import { PortalTableSkeleton } from "../Skeleton";
import PortalErrorCard from "./PortalErrorCard";
import PulseNoteTrigger from "./PulseNoteTrigger";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { buildScreenNoteKey } from "../../utils/pulseNotesKeys";
import { formatMoney, parseMoney } from "../../services/deepDiveHelper";
import { downloadCsv } from "../../utils/helpers";
import { computeNbToFindKpis } from "../../utils/portalKeyDataKpis";
import {
  readPortalSearchParams,
  syncPortalViewParams,
  formatFyParam,
  findYearNumberByParam,
} from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";

export default function PortalNBToFindView({
  clientName,
  clientId,
  data,
  performanceData = null,
  currencySymbol: propCurrencySymbol,
  thousandsSeparator: propThousandsSeparator,
  isLoading,
  error,
  onRefresh,
  isReadOnly = true,
  showKpis = true,
}) {
  const { openNotes, getEntitySummary } = usePulseNotes();
  const nbData = data?.nbtofind;
  const defaultYear = nbData?.currentYear || 1;
  const [userSelectedYear, setUserSelectedYear] = useState(null);
  const selectedYear = userSelectedYear !== null ? userSelectedYear : defaultYear;
  const setSelectedYear = useCallback((next) => {
    setUserSelectedYear((prev) => {
      const base = prev !== null ? prev : defaultYear;
      return typeof next === "function" ? next(base) : next;
    });
  }, [defaultYear]);

  const mode = nbData?.mode || data?.mode || data?.outgoingsMeta?.mode || "Revenue";
  const isRevenueMode = String(mode).toLowerCase() === "revenue";
  const modeTermLower = isRevenueMode ? "revenue" : "income";
  const directCostsMode =
    nbData?.directCostsMode ||
    data?.directCostsMode ||
    data?.outgoingsMeta?.directCostsMode ||
    (isRevenueMode ? "Contractors" : "Pass-through");
  const dcTerm = directCostsMode === "Pass-through" ? "pass-through costs" : "direct costs";

  const fyLabels = useMemo(() => {
    if (data?.outgoings?.fyLabels) return data.outgoings.fyLabels;
    const hdrKeys = Object.keys(nbData?.headers || {})
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 1)
      .sort((a, b) => a - b);
    const years = hdrKeys.length > 0 ? hdrKeys : [1, 2, 3];
    const out = {};
    years.forEach((yr) => {
      const hdrs = nbData?.headers?.[yr] || [];
      const last = hdrs[hdrs.length - 1] || hdrs[0];
      const m = String(last).match(/(\d{2,4})/);
      out[yr] = m ? `FY${m[1].slice(-2)}` : `FY${25 + yr}`;
    });
    return out;
  }, [data, nbData]);

  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const dataReady = Boolean(nbData && Object.keys(fyLabels || {}).length > 0);

  useEffect(() => {
    if (!dataReady || urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    const rawFy = sp.get("fy");
    if (rawFy) {
      const yrNum = findYearNumberByParam(fyLabels, rawFy);
      if (yrNum !== null) {
        setUserSelectedYear(yrNum);
      }
    } else if (popstateTick > 0) {
      setUserSelectedYear(null);
    }
    setUrlHydratedKey(hydrateKey);
  }, [dataReady, urlHydratedKey, hydrateKey, popstateTick, fyLabels]);

  useEffect(() => {
    if (!dataReady || urlHydratedKey !== hydrateKey) return;
    syncPortalViewParams("nbtofind", {
      fy: formatFyParam(fyLabels?.[selectedYear] || ""),
    });
  }, [dataReady, urlHydratedKey, hydrateKey, fyLabels, selectedYear]);

  const maxNbYear = useMemo(() => {
    const k1 = Object.keys(nbData?.headers || {}).length;
    const k2 = Object.keys(fyLabels || {}).length;
    return Math.max(3, k1, k2);
  }, [nbData?.headers, fyLabels]);

  const monthHeaders = useMemo(() => {
    return nbData?.headers?.[selectedYear] || nbData?.headers?.[1] || [];
  }, [nbData, selectedYear]);

  const rawSymbol =
    (propCurrencySymbol && propCurrencySymbol !== "£" ? propCurrencySymbol : null) ||
    data?.currencySymbol ||
    data?.clientInfo?.currencySymbol ||
    propCurrencySymbol ||
    "£";
  const currencySymbol =
    rawSymbol === "EUR" ? "€" : rawSymbol === "GBP" ? "£" : rawSymbol === "USD" ? "$" : rawSymbol;
  const thousandsSeparator =
    (propThousandsSeparator && propThousandsSeparator !== "," ? propThousandsSeparator : null) ||
    data?.thousandsSeparator ||
    data?.clientInfo?.thousandsSeparator ||
    propThousandsSeparator ||
    (currencySymbol === "€" ? "." : ",");

  // Row 18: "New business to find" figures from NBtoFind tab
  const monthlyAllocations = useMemo(() => {
    return nbData?.allocations?.[selectedYear] || nbData?.monthlyAllocations || [];
  }, [nbData, selectedYear]);

  const numAllocations = useMemo(() => {
    return monthlyAllocations.map((v) => parseMoney(v, thousandsSeparator));
  }, [monthlyAllocations, thousandsSeparator]);

  const totalTarget = useMemo(() => {
    return numAllocations.reduce((acc, v) => acc + v, 0);
  }, [numAllocations]);

  // Row 23: "NB to find direct costs" figures from NBtoFind tab (only in Revenue mode)
  const monthlyDirectCosts = useMemo(() => {
    return nbData?.directCosts?.[selectedYear] || nbData?.monthlyDirectCosts || [];
  }, [nbData, selectedYear]);

  const numDirectCosts = useMemo(() => {
    return monthlyDirectCosts.map((v) => parseMoney(v, thousandsSeparator));
  }, [monthlyDirectCosts, thousandsSeparator]);

  const totalDirectCosts = useMemo(() => {
    return numDirectCosts.reduce((acc, v) => acc + v, 0);
  }, [numDirectCosts]);

  const nbKpis = useMemo(() => {
    if (!showKpis) return null;
    if (!nbData) return null;
    return computeNbToFindKpis({
      nbData,
      performanceData,
      selectedYear,
      fyLabel: fyLabels?.[selectedYear] || `FY${selectedYear}`,
      thousandsSeparator,
    });
  }, [showKpis, nbData, performanceData, selectedYear, fyLabels, thousandsSeparator]);

  const formatGBP = (val) => {
    return formatMoney(val, 0, currencySymbol, thousandsSeparator);
  };

  const handleDownloadCSV = () => {
    if (!monthlyAllocations) return;
    const dateStr = new Date().toISOString().split("T")[0];

    const header = ["", ...(monthHeaders || []), "Total target"];
    const rows = [
      [
        `New business to find ${modeTermLower}`,
        ...monthHeaders.map((_, mIdx) => monthlyAllocations[mIdx] || `${currencySymbol}0`),
        formatGBP(totalTarget),
      ],
    ];

    if (isRevenueMode && monthlyDirectCosts.length > 0) {
      rows.push([
        `NB to find ${dcTerm}`,
        ...monthHeaders.map((_, mIdx) => monthlyDirectCosts[mIdx] || `${currencySymbol}0`),
        formatGBP(totalDirectCosts),
      ]);
    }

    downloadCsv(`Pulse_NB_To_Find_Year_${selectedYear}_${dateStr}.csv`, [header, ...rows]);
  };

  if (error && !nbData) {
    return <PortalErrorCard title="Unable to load new business data" error={error} onRetry={onRefresh} />;
  }

  if (!nbData) {
    return <PortalTableSkeleton title="New business to find" columns={6} />;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "1rem", width: "100%", fontFamily: "var(--font-pulse-sans)" }}>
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
            New business to find
          </h2>

          {/* Controls (Notes | Refresh | CSV) */}
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            {(() => {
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
          </div>
        </div>
      </div>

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
              minHeight: "96px",
              boxSizing: "border-box",
              boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
              display: "flex",
              flexDirection: "column",
              gap: "2px",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
              <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
                Total to find
              </span>
              <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 600 }}>
                {nbKpis.totalToFind.fyLabel}
              </span>
            </div>
            <div className="portal-kpi-value" style={{ fontSize: "1.35rem", fontWeight: 800, color: "#0047AB", lineHeight: 1.15 }}>
              {formatGBP(nbKpis.totalToFind.amount)}
            </div>
            <div style={{ fontSize: "12px", color: "#64748b" }}>
              {nbKpis.totalToFind.activeMonthCount > 0
                ? `${nbKpis.totalToFind.activeMonthCount} ${nbKpis.totalToFind.activeMonthCount === 1 ? "month" : "months"} with target · Avg ${formatGBP(nbKpis.totalToFind.avgPerActiveMonth)} / active mo`
                : "No new business gap set"}
            </div>
            <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "2px", fontWeight: 600 }}>
              {nbKpis.totalToFind.isRevenueMode && nbKpis.totalToFind.directCosts > 0
                ? `${formatGBP(nbKpis.totalToFind.netContribution)} net after ${dcTerm}`
                : `Avg ${formatGBP(nbKpis.totalToFind.avgMonthly)} / month across FY`}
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
              minHeight: "96px",
              boxSizing: "border-box",
              boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
              display: "flex",
              flexDirection: "column",
              gap: "2px",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
              <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
                Remaining to find
              </span>
              <span style={{ fontSize: "11px", color: "#0369a1", fontWeight: 600 }}>
                {nbKpis.remaining.windowBadge}
              </span>
            </div>
            <div className="portal-kpi-value" style={{ fontSize: "1.35rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15 }}>
              {formatGBP(nbKpis.remaining.amount)}
            </div>
            <div style={{ fontSize: "12px", color: "#64748b" }}>
              {nbKpis.remaining.isCurrentFy
                ? `This month: ${formatGBP(nbKpis.remaining.thisMonthAmount)} · Next month: ${formatGBP(nbKpis.remaining.nextMonthAmount)}`
                : nbKpis.remaining.isFutureFy
                  ? `Full year ahead · Avg ${formatGBP(nbKpis.totalToFind.avgMonthly)} / mo`
                  : "Financial year closed"}
            </div>
            {!nbKpis.remaining.isPastFy && (
              <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "2px", fontWeight: 600 }}>
                {`${nbKpis.remaining.remainingMonthCount} ${nbKpis.remaining.remainingMonthCount === 1 ? "month" : "months"} remaining`}
                {nbKpis.remaining.remainingWithTargetCount !== nbKpis.remaining.remainingMonthCount &&
                nbKpis.remaining.remainingWithTargetCount > 0
                  ? ` · ${nbKpis.remaining.remainingWithTargetCount} with target`
                  : ""}
              </div>
            )}
          </div>

          {/* Card 3: Share of FY plan */}
          <div
            className="portal-kpi-card"
            style={{
              background: "#ffffff",
              border: "1px solid #e2e8f0",
              borderRadius: "10px",
              padding: "10px 14px",
              minHeight: "96px",
              boxSizing: "border-box",
              boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
              display: "flex",
              flexDirection: "column",
              gap: "2px",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
              <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
                Share of FY plan
              </span>
              <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 600 }}>
                {nbKpis.shareOfPlan.fyLabel}
              </span>
            </div>
            <div className="portal-kpi-value" style={{ fontSize: "1.35rem", fontWeight: 800, color: "#0369a1", lineHeight: 1.15 }}>
              {nbKpis.shareOfPlan.hasPlanData ? `${nbKpis.shareOfPlan.sharePct}%` : "—"}
              {nbKpis.shareOfPlan.hasPlanData && (
                <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                  of FY {modeTermLower}
                </span>
              )}
            </div>
            <div style={{ fontSize: "12px", color: "#64748b" }}>
              {nbKpis.shareOfPlan.hasPlanData
                ? `${formatGBP(nbKpis.shareOfPlan.securedAndPipeline)} confirmed & weighted pipeline`
                : "FY forecast loading"}
            </div>
            {nbKpis.shareOfPlan.hasPlanData && (
              <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "2px", fontWeight: 600 }}>
                {`${formatGBP(nbKpis.shareOfPlan.totalPlanRevenue)} total FY ${modeTermLower}`}
              </div>
            )}
          </div>

          {/* Card 4: Peak month gap */}
          <div
            className="portal-kpi-card"
            style={{
              background: "#ffffff",
              border: "1px solid #e2e8f0",
              borderRadius: "10px",
              padding: "10px 14px",
              minHeight: "96px",
              boxSizing: "border-box",
              boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
              display: "flex",
              flexDirection: "column",
              gap: "2px",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
              <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
                Peak month gap
              </span>
              <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 600 }}>
                {nbKpis.peakMonth.monthLabel || nbKpis.totalToFind.fyLabel}
              </span>
            </div>
            <div className="portal-kpi-value" style={{ fontSize: "1.35rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15 }}>
              {formatGBP(nbKpis.peakMonth.amount)}
            </div>
            <div style={{ fontSize: "12px", color: "#64748b" }}>
              {nbKpis.remaining.isCurrentFy
                ? `Next 3 months: ${formatGBP(nbKpis.peakMonth.next3MonthsTotal)}`
                : nbKpis.peakMonth.hasGap
                  ? `${nbKpis.peakMonth.peakSharePct}% of selected FY gap`
                  : "No remaining monthly gap"}
            </div>
            <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "2px", fontWeight: 600 }}>
              {`Monthly avg: ${formatGBP(nbKpis.peakMonth.avgMonthly)}`}
            </div>
          </div>
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", width: "100%" }}>
        {/* Financial Year Selector (directly above table) */}
        <div
          className="portal-subbar-row"
          style={{
            display: "flex",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "8px 10px",
            width: "100%",
          }}
        >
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
            <span style={{ fontSize: "12px", fontWeight: 700, color: "#0047AB", padding: "0 6px", whiteSpace: "nowrap" }}>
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
        </div>

        {/* Mobile horizontal scroll hint */}
        <div className="portal-table-scroll-hint">Scroll sideways to view all months →</div>

        {/* Target Breakdown Table */}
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
          <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", width: "100%" }}>
            <table
              style={{
                width: "100%",
                minWidth: "860px",
                borderCollapse: "separate",
                borderSpacing: 0,
                fontSize: "12px",
                tableLayout: "fixed",
              }}
            >
              <thead>
                <tr style={{ background: "#0047AB", color: "#ffffff" }}>
                  <th
                    style={{
                      padding: "6px 8px",
                      textAlign: "left",
                      fontWeight: 700,
                      width: "18.8%",
                      position: "sticky",
                      left: 0,
                      background: "#0047AB",
                      zIndex: 6,
                    }}
                  />
                  {monthHeaders.map((m, idx) => (
                    <th
                      key={idx}
                      style={{
                        padding: "6px 4px",
                        textAlign: "right",
                        fontWeight: 700,
                        fontSize: "11px",
                        width: "6.1%",
                      }}
                    >
                      {m}
                    </th>
                  ))}
                  <th
                    style={{
                      padding: "6px 8px",
                      textAlign: "right",
                      fontWeight: 800,
                      width: "8.0%",
                      background: "#0047AB",
                    }}
                  >
                    Total target
                  </th>
                </tr>
              </thead>

              <tbody>
                {/* Row 18: New Business to Find */}
                <tr style={{ background: "#ffffff", borderBottom: isRevenueMode ? "1px solid #e2e8f0" : "none" }}>
                  <td
                    style={{
                      padding: "8px 8px",
                      fontWeight: 700,
                      color: "#0f172a",
                      position: "sticky",
                      left: 0,
                      background: "#ffffff",
                      zIndex: 5,
                      borderRight: "1px solid #e2e8f0",
                    }}
                  >
                    New business to find {modeTermLower}
                  </td>

                  {monthHeaders.map((_, mIdx) => {
                    const val = monthlyAllocations[mIdx] !== undefined ? monthlyAllocations[mIdx] : `${currencySymbol}0`;
                    return (
                      <td
                        key={mIdx}
                        style={{
                          padding: "8px 4px",
                          textAlign: "right",
                          fontSize: "11px",
                          fontWeight: 600,
                          color: "#1e293b",
                        }}
                      >
                        {formatGBP(val)}
                      </td>
                    );
                  })}

                  <td
                    style={{
                      padding: "8px 8px",
                      textAlign: "right",
                      fontWeight: 800,
                      color: "#0047AB",
                      fontSize: "12px",
                      background: "#ffffff",
                    }}
                  >
                    {formatGBP(totalTarget)}
                  </td>
                </tr>

                {/* Row 23: NB to Find Direct / Pass-through Costs (Shown in Revenue mode only) */}
                {isRevenueMode && (
                  <tr style={{ background: "#f8fafc" }}>
                    <td
                      style={{
                        padding: "8px 8px",
                        fontWeight: 700,
                        color: "#991b1b",
                        position: "sticky",
                        left: 0,
                        background: "#f8fafc",
                        zIndex: 5,
                        borderRight: "1px solid #e2e8f0",
                      }}
                    >
                      NB to find {dcTerm}
                    </td>

                    {monthHeaders.map((_, mIdx) => {
                      const val = monthlyDirectCosts[mIdx] !== undefined ? monthlyDirectCosts[mIdx] : `${currencySymbol}0`;
                      return (
                        <td
                          key={mIdx}
                          style={{
                            padding: "8px 4px",
                            textAlign: "right",
                            fontSize: "11px",
                            fontWeight: 600,
                            color: "#991b1b",
                          }}
                        >
                          {formatGBP(val)}
                        </td>
                      );
                    })}

                    <td
                      style={{
                        padding: "8px 8px",
                        textAlign: "right",
                        fontWeight: 800,
                        color: "#991b1b",
                        fontSize: "12px",
                        background: "#f8fafc",
                      }}
                    >
                      {formatGBP(totalDirectCosts)}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
      </div>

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
