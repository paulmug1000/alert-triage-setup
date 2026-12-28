import React, { useState, useEffect, useLayoutEffect, useRef } from "react";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;
import Spinner from "../Spinner";
import { MonthViewSkeleton } from "../Skeleton";
import DeepDivePopover from "./DeepDivePopover";
import BelowOperatingProfitToggle, { POST_TAX_PROFIT_BAR_BG, POST_TAX_PROFIT_ACCENT } from "./BelowOperatingProfitToggle";
import PortalErrorCard from "./PortalErrorCard";
import PulseNoteTrigger from "./PulseNoteTrigger";
import { buildCorpTaxDeepDiveData } from "../../utils/corpTaxCalcHelper";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { buildScreenNoteKey } from "../../utils/pulseNotesKeys";
import { getMarginThresholdColor } from "../../utils/marginThresholds";
import { getDeepDiveType, buildDeepDiveData, DeepDiveEngine, formatMoney, parseMoney, formatCurrencyString, isNBToFindLabel, hasNBToFindInPerformance } from "../../services/deepDiveHelper";
import { downloadCsv } from "../../utils/csvDownload";
import { readPortalSearchParams, syncPortalViewParams, parseMonthLabelToYm } from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export default function MonthView({
  clientName,
  clientId,
  payload,
  keyData,
  performanceData,
  currencySymbol: propCurrencySymbol,
  thousandsSeparator: propThousandsSeparator,
  isLoading,
  isLoadingPerformance = false,
  onRefresh,
  error,
  perfError = null,
  isSenior = false,
}) {
  const { openNotes, getEntitySummary } = usePulseNotes();
  const currencySymbol = propCurrencySymbol || payload?.clientInfo?.currencySymbol || payload?.currencySymbol || "£";
  const thousandsSeparator = propThousandsSeparator || payload?.clientInfo?.thousandsSeparator || payload?.thousandsSeparator || ",";
  const [activePopover, setActivePopover] = useState(null);
  const [showBelowOpProfit, setShowBelowOpProfit] = useState(false);
  const [activePeriod, setActivePeriod] = useState("curr"); // 'curr' | 'prev' | 'next'
  const prevClientIdRef = useRef(clientId);
  const touchStartRef = useRef(null);
  const leftColRef = useRef(null);
  const rightColRef = useRef(null);
  const bopTbodyRef = useRef(null);

  const canGoPrev = activePeriod === "curr" || activePeriod === "next";
  const canGoNext = activePeriod === "curr" || activePeriod === "prev";

  const goPrevMonth = () => {
    if (!canGoPrev) return;
    setActivePopover(null);
    setActivePeriod((p) => (p === "next" ? "curr" : "prev"));
  };

  const goNextMonth = () => {
    if (!canGoNext) return;
    setActivePopover(null);
    setActivePeriod((p) => (p === "prev" ? "curr" : "next"));
  };

  const handleTableTouchStart = (e) => {
    if (!e.touches || e.touches.length !== 1 || activePopover?.isOpen) return;
    touchStartRef.current = {
      x: e.touches[0].clientX,
      y: e.touches[0].clientY,
      time: Date.now(),
    };
  };

  const handleTableTouchEnd = (e) => {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    if (!start || !e.changedTouches || e.changedTouches.length === 0) return;

    const touch = e.changedTouches[0];
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    const dt = Date.now() - start.time;

    if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt <= 700) {
      if (dx < 0) {
        goNextMonth();
      } else {
        goPrevMonth();
      }
    }
  };

  const handleTableTouchCancel = () => {
    touchStartRef.current = null;
  };

  useEffect(() => {
    if (prevClientIdRef.current !== clientId) {
      const hadPrev = Boolean(prevClientIdRef.current);
      prevClientIdRef.current = clientId;
      setActivePopover(null);
      if (hadPrev) {
        setActivePeriod("curr");
      }
    }
  }, [clientId]);

  const popstateTick = usePortalPopstateTick();
  const hydrateKey = `${clientId || ""}:${popstateTick}`;
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const isPayloadReady = Boolean(payload);

  useEffect(() => {
    if (!isPayloadReady || urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    const rawPeriod = sp.get("period");
    if (rawPeriod) {
      const lower = String(rawPeriod).trim().toLowerCase();
      if (lower === "prev" || lower === "curr" || lower === "next") {
        setActivePeriod(lower);
      } else {
        const targetYm = parseMonthLabelToYm(rawPeriod);
        if (targetYm) {
          const matchedPeriod = ["prev", "curr", "next"].find(
            (k) => parseMonthLabelToYm(payload?.months?.[k]?.monthPeriod) === targetYm
          );
          if (matchedPeriod) {
            setActivePeriod(matchedPeriod);
          }
        }
      }
    } else if (popstateTick > 0) {
      setActivePeriod("curr");
    }
    setUrlHydratedKey(hydrateKey);
  }, [isPayloadReady, urlHydratedKey, hydrateKey, popstateTick, payload]);

  useEffect(() => {
    if (!isPayloadReady || urlHydratedKey !== hydrateKey) return;
    syncPortalViewParams("month", {
      period: activePeriod === "curr" ? null : activePeriod,
    });
  }, [isPayloadReady, urlHydratedKey, hydrateKey, activePeriod]);

  useEffect(() => {
    if (activePopover?.isOpen && activePopover._clickParams && keyData) {
      const p = activePopover._clickParams;
      const resolvedYm = resolvePortalPeriodYearAndMonth(p.monthPeriod, keyData);
      const ddData = buildDeepDiveData({
        ddType: p.ddType,
        periodLabel: p.monthPeriod,
        monthIndex: resolvedYm.monthIndex,
        cellValue: p.val,
        yearIndex: resolvedYm.yearIndex,
        targetDate: p.parsedTargetDate,
        keyData,
        isIncomeMode: p.isIncomeMode,
        isRestricted: isSenior,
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
  }, [keyData]);

  const activeMonthPreview =
    payload?.months?.[activePeriod] || (activePeriod === "curr" ? payload?.currMonth : null) || payload?.currMonth;
  const isBopExpanded = Boolean(showBelowOpProfit && activeMonthPreview?.belowOperatingProfit);

  useIsomorphicLayoutEffect(() => {
    const rightEl = rightColRef.current;
    if (!rightEl) return;
    if (!isBopExpanded) {
      rightEl.style.removeProperty("--home-right-locked-h");
      return;
    }
    const syncLockedHeight = () => {
      const leftEl = leftColRef.current;
      const bopEl = bopTbodyRef.current;
      if (!leftEl || !bopEl || !rightColRef.current) return;
      const leftH = leftEl.getBoundingClientRect().height;
      const bopH = bopEl.getBoundingClientRect().height;
      if (leftH > 0 && bopH > 0 && leftH - bopH > 0) {
        rightColRef.current.style.setProperty("--home-right-locked-h", `${leftH - bopH}px`);
      } else {
        rightColRef.current.style.removeProperty("--home-right-locked-h");
      }
    };
    syncLockedHeight();
    let ro = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(syncLockedHeight);
      if (leftColRef.current) ro.observe(leftColRef.current);
      if (bopTbodyRef.current) ro.observe(bopTbodyRef.current);
    }
    window.addEventListener("resize", syncLockedHeight);
    return () => {
      if (ro) ro.disconnect();
      window.removeEventListener("resize", syncLockedHeight);
    };
  }, [isBopExpanded, activePeriod, clientId, payload]);

  // Render immediately as soon as payload is ready so the Pulse Home Page never blocks on secondary fetches.
  const isReady = Boolean(payload);

  if (!isReady) {
    if (error) {
      return <PortalErrorCard title="Unable to load dashboard data" error={error} onRetry={onRefresh} />;
    }
    return <MonthViewSkeleton />;
  }

  const activeMonthData = payload?.months?.[activePeriod] || (activePeriod === "curr" ? payload?.currMonth : null) || payload?.currMonth;
  const currMonth = activeMonthData;
  const chartData = payload?.chartData;
  const thresholds = activeMonthData?.thresholds || payload?.currMonth?.thresholds || [0.5, 0.45, 0, 0, 0, 0.309, 0, 0, 0, 0, 0.15, 0.05];
  const headerSummaryText = activeMonthData?.headerText || "";

  const monthPeriod = activeMonthData?.monthPeriod || "Current month";

  const getMonthIndexFromPeriod = (periodStr) => {
    if (!periodStr) return 0;
    const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const lower = periodStr.toLowerCase();
    for (let i = 0; i < months.length; i++) {
      if (lower.includes(months[i])) return i;
    }
    return 0;
  };

  const resolvePortalPeriodYearAndMonth = (periodStr, kd) => {
    const fallbackM = getMonthIndexFromPeriod(periodStr);
    const parsedTarget = periodStr ? DeepDiveEngine.parseHeaderDate(periodStr) : null;
    const headersObj = kd?.outgoings?.headers;
    if (!parsedTarget || !headersObj || typeof headersObj !== "object") {
      return { yearIndex: 1, monthIndex: fallbackM };
    }
    const tYr = parsedTarget.getFullYear();
    const tMo = parsedTarget.getMonth();
    const yearKeys = Object.keys(headersObj)
      .map((k) => Number(k))
      .filter((n) => Number.isInteger(n) && n >= 1)
      .sort((a, b) => a - b);
    let firstValidDate = null;
    for (const yNum of yearKeys) {
      const arr = Array.isArray(headersObj[yNum]) ? headersObj[yNum] : [];
      for (let m = 0; m < arr.length; m++) {
        const hd = arr[m] ? DeepDiveEngine.parseHeaderDate(arr[m]) : null;
        if (!hd) continue;
        if (!firstValidDate) firstValidDate = hd;
        if (hd.getFullYear() === tYr && hd.getMonth() === tMo) {
          return { yearIndex: yNum, monthIndex: m };
        }
      }
    }
    if (firstValidDate && (tYr < firstValidDate.getFullYear() || (tYr === firstValidDate.getFullYear() && tMo < firstValidDate.getMonth()))) {
      return { yearIndex: 0, monthIndex: 0 };
    }
    return { yearIndex: 1, monthIndex: fallbackM };
  };

  const isNoGrossProfitMode = Boolean(
    currMonth?.tableRows?.some((r) => String(r?.label || "").toLowerCase().trim() === "total outgoings")
  );

  const handleCellClick = (e, rowLabel, val) => {
    const l = String(rowLabel || "").toLowerCase();
    if (l.includes("total overheads") || l.includes("total outgoings") || l.includes("overheads as %") || l.includes("overheads %")) return;
    const ddType = getDeepDiveType(rowLabel, { isNoGrossProfitMode });
    if (!ddType || !val || val === "£0" || val === `${currencySymbol}0` || val === "0" || val === "—") return;

    const rect = e.currentTarget.getBoundingClientRect();
    const resolvedYm = resolvePortalPeriodYearAndMonth(monthPeriod, keyData);
    const mIdx = resolvedYm.monthIndex;
    const parsedTargetDate = DeepDiveEngine.parseHeaderDate(monthPeriod);
    const isIncomeMode =
      String(keyData?.outgoingsMeta?.mode || "").toLowerCase() === "income" ||
      Boolean(currMonth?.tableRows?.some((r) => r.label && String(r.label).toLowerCase().includes("confirmed income")));

    const isDataLoading = !keyData || isLoading;

    const ddData = buildDeepDiveData({
      ddType,
      periodLabel: monthPeriod,
      monthIndex: mIdx,
      cellValue: val,
      yearIndex: resolvedYm.yearIndex,
      targetDate: parsedTargetDate,
      keyData,
      isIncomeMode,
      isRestricted: isSenior,
    });

    setActivePopover({
      isOpen: true,
      targetRect: rect,
      title: ddData.title,
      period: ddData.period,
      total: ddData.total,
      items: ddData.items || [],
      sections: ddData.sections || null,
      isLoading: isDataLoading,
      _clickParams: { ddType, monthPeriod, mIdx, val, parsedTargetDate, isIncomeMode, rect },
    });
  };

  const handleCorpTaxCellClick = (e, taxKind = "modelled") => {
    const bop = activeMonthData?.belowOperatingProfit;
    if (!bop) return;
    const ddData = buildCorpTaxDeepDiveData({
      bop,
      periodLabel: monthPeriod,
      taxKind,
      isRestricted: Boolean(isSenior),
    });
    setActivePopover({
      isOpen: true,
      targetRect: e.currentTarget.getBoundingClientRect(),
      title: ddData.title,
      period: ddData.period,
      total: ddData.total,
      items: ddData.items || [],
      sections: ddData.sections || null,
      isLoading: false,
    });
  };


  const validPerformanceData =
    performanceData?.clientId && clientId
      ? (performanceData.clientId === clientId ? performanceData : null)
      : performanceData;

  const showNBToFind = (() => {
    if (typeof payload?.hasNBToFind === "boolean") return payload.hasNBToFind;
    if (typeof payload?.clientInfo?.hasNBToFind === "boolean") return payload.clientInfo.hasNBToFind;
    const perfCheck = hasNBToFindInPerformance(validPerformanceData);
    if (typeof perfCheck === "boolean") return perfCheck;
    return true;
  })();

  // Helper for CSV export matching original
  const handleExportCsv = () => {
    if (!currMonth?.tableRows) return;
    const cleanRows = currMonth.tableRows
      .filter((r) => r.label && r.label.toLowerCase() !== "hide" && (showNBToFind || !isNBToFindLabel(r.label)))
      .map((r) => [r.label, formatCurrencyString(r.value, null, currencySymbol, thousandsSeparator)]);
    const header = [`Line item`, `Amount (${monthPeriod})`];
    downloadCsv(`Pulse_${monthPeriod.replace(/\s+/g, "_")}.csv`, [header, ...cleanRows]);
  };

  // Calculate threshold background color for percentage cells
  const getThresholdBg = (lineIdx, labelStr, valueStr) => {
    return getMarginThresholdColor(labelStr, valueStr, thresholds, lineIdx);
  };

  const isRevMode =
    String(keyData?.outgoingsMeta?.mode || payload?.mode || payload?.clientInfo?.mode || "").toLowerCase() !== "income" &&
    !currMonth?.tableRows?.some((r) => r.label && String(r.label).toLowerCase().includes("confirmed income"));
  const rawDirectCostsMode =
    payload?.directCostsMode ||
    payload?.clientInfo?.directCostsMode ||
    keyData?.outgoingsMeta?.directCostsMode ||
    keyData?.nbtofind?.directCostsMode ||
    performanceData?.directCostsMode ||
    "";
  const isPassThroughMode = isRevMode && String(rawDirectCostsMode).toLowerCase().includes("pass");
  const primaryLabel = isRevMode ? "Revenue" : "Income";

  // Build timeline and compute At A Glance metrics + sparklines
  const glanceMetrics = computeGlanceMetrics({
    glanceTimeline: payload?.glanceTimeline,
    performanceData: validPerformanceData,
    chartData,
    activeMonthData,
    monthPeriod,
    currencySymbol,
    thousandsSeparator,
  });

  const glanceMonthHeading = (() => {
    if (!monthPeriod) return "AT A GLANCE";
    const d = DeepDiveEngine.parseHeaderDate(monthPeriod);
    if (d && !isNaN(d.getTime())) {
      const months = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
      const yy = String(d.getFullYear()).slice(-2);
      return `AT A GLANCE: ${months[d.getMonth()]} ${yy}`;
    }
    return `AT A GLANCE: ${String(monthPeriod).toUpperCase().trim()}`;
  })();

  return (
    <div
      className="home-view-container"
      style={{
        width: "100%",
        margin: "0 auto",
        padding: "0 0 3rem 0",
        display: "flex",
        flexDirection: "column",
        gap: "6px"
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
      />

      {/* Action Bar (Standardized Top Right Controls: Notes | Refresh | CSV) */}
      <div
        className="home-action-bar"
        style={{
          display: "flex",
          justifyContent: "flex-end",
          alignItems: "center",
          gap: "6px",
          width: "100%",
          padding: "0 4px",
          marginTop: "-10px"
        }}
      >
        {(() => {
          const fyLabel = payload?.currMonth?.fyLabel || validPerformanceData?.years?.[validPerformanceData?.currentYearIdx ?? 1]?.fyLabel || "Current year";
          const noteKey = buildScreenNoteKey("performance", fyLabel);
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
                  entityLabel: `Performance — ${fyLabel}`,
                  drawerTitle: "Performance notes",
                  contextMeta: { fyLabel, subView: "month", period: monthPeriod },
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
            padding: "5px",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: "#0047AB",
            borderRadius: "50%",
            transition: "all 0.2s ease"
          }}
          onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = "rgba(0, 71, 171, 0.1)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = "transparent"; }}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{
              animation: isLoading ? "spin 1s linear infinite" : "none"
            }}
          >
            <path d="M23 4v6h-6" />
            <path d="M1 20v-6h6" />
            <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
          </svg>
        </button>

        <button
          type="button"
          onClick={handleExportCsv}
          title="Download CSV"
          style={{
            background: "transparent",
            border: "none",
            cursor: "pointer",
            padding: "5px",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: "#0047AB",
            borderRadius: "50%",
            transition: "all 0.2s ease"
          }}
          onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = "rgba(0, 71, 171, 0.1)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = "transparent"; }}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
        </button>
      </div>

      {/* 2-Column Responsive Workspace Grid */}
      <div className="home-workspace-grid">
        {/* Left Column: Executive Summary + Monthly Blueprint Table */}
        <div ref={leftColRef} className="home-col-left">
          {/* Executive Summary Box (Ice-blue tint) */}
          {headerSummaryText && (
            <div
              className="home-executive-summary-box"
              style={{
                width: "410px",
                maxWidth: "410px",
                boxSizing: "border-box",
                background: "#f0f5fc",
                border: "1px solid #d0e1f9",
                borderLeft: "4px solid #0047AB",
                borderRadius: "8px",
                padding: "16px 18px",
                boxShadow: "0 1px 4px rgba(0, 71, 171, 0.06)",
                display: "flex",
                flexDirection: "column",
                gap: "8px",
              }}
            >
              <div
                className="home-exec-title"
                style={{
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 700,
                  letterSpacing: "0.6px",
                  color: "#0047AB",
                  fontFamily: "var(--font-pulse-sans)",
                  marginBottom: "4px",
                }}
              >
                Executive summary
              </div>
              <div
                className="home-exec-body"
                style={{
                  color: "#0f294a",
                  fontSize: "18px",
                  fontWeight: 500,
                  lineHeight: 1.5,
                  whiteSpace: "pre-wrap",
                  textWrap: "pretty",
                  fontFamily: "var(--font-pulse-sans)",
                }}
                dangerouslySetInnerHTML={{
                  __html: escapeHtml(headerSummaryText)
                    .replace(/([+-]?[£$€¥]\s*\d[\d.,]*\d|[+-]?[£$€¥]\s*\d)/g, "<strong style='font-weight: 700; color: #0047AB; font-size: 1.15em; white-space: nowrap;'>$1</strong>")
                    .replace(/([ \t]+)(\(?\s*[-+]?\d[\d.,]*%\s*\)?)/g, "&nbsp;<span style='white-space: nowrap;'>$2</span>")
                    .replace(/\n/g, "<br />"),
                }}
              />
            </div>
          )}

          {/* Main Blueprint Table with Navigation Arrows either side */}
          <div
            className="home-table-container"
            style={{
              display: "flex",
              justifyContent: "flex-start",
              alignItems: "center",
              position: "relative",
              margin: 0,
              width: "410px",
            }}
          >
            <div
              className="month-table-wrapper"
              onTouchStart={handleTableTouchStart}
              onTouchEnd={handleTableTouchEnd}
              onTouchCancel={handleTableTouchCancel}
              style={{ position: "relative", display: "inline-block", width: "410px" }}
            >
              <table
                className="month-blueprint-table"
                style={{
                  width: "410px",
                  borderCollapse: "separate",
                  borderSpacing: 0,
                  background: "#ffffff",
                  borderRadius: "8px",
                  overflow: "hidden",
                  border: "1px solid #e2e8f0",
                  boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
                  fontFamily: "var(--font-pulse-sans)"
                }}
              >
                <colgroup>
                  <col className="month-col-label" style={{ width: "290px" }} />
                  <col className="month-col-val" style={{ width: "120px" }} />
                </colgroup>
                <tbody>
                  {(currMonth?.tableRows || currMonth?.rows || []).map((row, i) => {
                    let label = String(row.label || "").trim();
                    const lowerLabel = label.toLowerCase();
                    if (lowerLabel === "direct costs" || lowerLabel === "pass-through costs") {
                      label = isPassThroughMode ? "Pass-through costs" : "Hide";
                    } else if (i === 12 && isRevMode && lowerLabel !== "other expenses - delivery") {
                      label = isPassThroughMode ? "Pass-through costs" : "Hide";
                    }
                    const value = String(row.value || "").trim();
                    const isHide = label.toLowerCase() === "hide" || (!showNBToFind && isNBToFindLabel(label));

                    // Spacers
                    const spacers = [6, 7, 9, 14, 16, 18, 20, 24, 26, 28, 30, 32];
                    const isSpacer = spacers.includes(i) || (!label && !value);

                    const normLabel = label.toLowerCase().trim();
                    const isSectionHeader =
                      ["revenue", "income", "costs of sale", "cost of sales", "overheads"].includes(normLabel) ||
                      i === 2 ||
                      i === 10 ||
                      i === 21;

                    const isTotalRevenue = normLabel === "total revenue" || normLabel === "total income" || i === 8;
                    const isGrossProfit = normLabel === "gross profit" || i === 17;
                    const isTotalOverheads = normLabel === "total overheads" || i === 25;
                    const isOpProfit = normLabel === "operating profit" || i === 29;
                    const isTotalCosts = normLabel === "total costs of sale" || normLabel === "total cost of sales" || i === 15;
                    const isPercentage = normLabel.includes("%") || normLabel.includes("margin") || normLabel.includes("ratio") || [19, 27, 31, 33].includes(i);
                    const isMajor = isTotalRevenue || isGrossProfit || isTotalOverheads || isOpProfit;

                    // KPI margin row accent bars
                    let marginAccentBar = null;
                    if (i === 19 || normLabel.includes("gross profit margin") || normLabel.includes("gross profit %")) {
                      marginAccentBar = "#e69138";
                    } else if (i === 27 || normLabel.includes("overheads as %") || normLabel.includes("overheads %")) {
                      marginAccentBar = "#45818e";
                    } else if (i === 31 || normLabel.includes("operating profit %")) {
                      marginAccentBar = "#1155cc";
                    } else if (i === 33 || normLabel.includes("staff ratio") || normLabel.includes("staff costs to")) {
                      marginAccentBar = "#64748b";
                    }

                    let bgColor = "#ffffff";
                    let textColor = "#0047AB";
                    let isBold = false;
                    let isItalic = false;
                    let fontSize = isPercentage ? "var(--pma-text-xs, 11px)" : "var(--pma-text-sm, 11.5px)";
                    let rowHeight = isMajor ? 32 : isPercentage ? 21 : 24;

                    // Detect 18px gap between Operating profit % and Staff ratio
                    const isOpToStaffGap = i === 32;

                    if (isSpacer) {
                      const spacerHeight = isOpToStaffGap ? 18 : 6;
                      return (
                        <tr key={i} style={{ height: `${spacerHeight}px`, lineHeight: 0 }}>
                          <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                          <td style={{ padding: 0, border: "none", background: "rgba(0, 71, 171, 0.04)", borderLeft: "1px solid #cbd5e1" }} />
                        </tr>
                      );
                    }

                    if (isHide) {
                      return null;
                    }

                    if (i === 0) {
                      // Top Header (Current Month)
                      bgColor = "#0047AB";
                      textColor = "#ffffff";
                      isBold = true;
                      fontSize = "var(--pma-text-base, 13px)";
                      rowHeight = 31;
                    } else if (i === 1) {
                      // Status (Forecast vs Actual)
                      isItalic = true;
                      fontSize = "var(--pma-text-xs, 10.5px)";
                      textColor = "#666666";
                      bgColor = "#ffffff";
                    } else if (isSectionHeader) {
                      bgColor = "#ffffff";
                      textColor = "#0047AB";
                      isBold = true;
                      fontSize = "var(--pma-text-xs, 11px)";
                      rowHeight = 24;
                    } else if (isTotalRevenue) {
                      bgColor = "#9900ff";
                      textColor = "#ffffff";
                      isBold = true;
                      fontSize = "var(--pma-text-md, 14px)";
                      rowHeight = 32;
                    } else if (isTotalCosts) {
                      bgColor = "#ffffff";
                      textColor = "#0047AB";
                      isBold = true;
                      fontSize = "var(--pma-text-sm, 11.5px)";
                      rowHeight = 24;
                    } else if (isGrossProfit) {
                      bgColor = "#e69138";
                      textColor = "#ffffff";
                      isBold = true;
                      fontSize = "var(--pma-text-md, 14px)";
                      rowHeight = 32;
                    } else if (isTotalOverheads) {
                      bgColor = "#45818e";
                      textColor = "#ffffff";
                      isBold = true;
                      fontSize = "var(--pma-text-md, 14px)";
                      rowHeight = 32;
                    } else if (isOpProfit) {
                      bgColor = "#1155cc";
                      textColor = "#ffffff";
                      isBold = true;
                      fontSize = "var(--pma-text-md, 14px)";
                      rowHeight = 32;
                    } else if (isPercentage) {
                      bgColor = "#ffffff";
                      textColor = "#0047AB";
                      isItalic = true;
                      fontSize = "var(--pma-text-xs, 11px)";
                    }

                    // Dynamic KPI threshold badge for the value column
                    const threshBg = isPercentage ? getThresholdBg(i, label, value) : null;

                    // Deep dive clickability
                    const isBlockedRow =
                      isTotalOverheads ||
                      normLabel.includes("overheads as %") ||
                      normLabel.includes("overheads %");
                    const ddType = !isSpacer && !isHide && !isBlockedRow && !isSectionHeader ? getDeepDiveType(label, { isNoGrossProfitMode }) : null;
                    const isClickable = Boolean(ddType && value && value !== "£0" && value !== `${currencySymbol}0` && value !== "0" && value !== "—" && value !== "");

                    let displayVal = value;
                    if (i === 1 && typeof value === "string") {
                      if (value.toUpperCase() === "ACTUAL") displayVal = "Actual";
                      else if (value.toUpperCase() === "FORECAST") displayVal = "Forecast";
                    } else if (!isSectionHeader) {
                      displayVal = formatCurrencyString(value, null, currencySymbol, thousandsSeparator);
                    }

                    const rowEl = (
                      <tr
                        key={i === 0 ? undefined : i}
                        className={i === 0 ? "month-header-row-desktop" : undefined}
                        style={{
                          height: `${rowHeight}px`,
                          background: (isMajor || i === 0) ? bgColor : "#ffffff",
                          borderBottom: i === 0 ? "none" : i === 1 ? "1px solid #cbd5e1" : isMajor ? "2px solid #cbd5e1" : "1px solid #f1f5f9",
                        }}
                      >
                        {i === 0 ? (
                          <td
                            colSpan={2}
                            style={{
                              padding: "4px 10px",
                              background: bgColor,
                              color: "#ffffff",
                              fontWeight: 700,
                              fontSize,
                              borderBottom: "none",
                            }}
                          >
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: label ? "space-between" : "flex-end",
                                gap: "8px",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {label ? (
                                <span style={{ whiteSpace: "nowrap" }}>{label}</span>
                              ) : null}
                              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", whiteSpace: "nowrap" }}>
                                <button
                                  type="button"
                                  className="month-header-nav-btn"
                                  style={{ width: "24px", height: "22px" }}
                                  onClick={goPrevMonth}
                                  disabled={!canGoPrev}
                                  aria-label="Previous month"
                                  title="Previous month"
                                >
                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                                    <polyline points="15 18 9 12 15 6" />
                                  </svg>
                                </button>
                                <span style={{ whiteSpace: "nowrap", minWidth: "56px", textAlign: "center" }}>
                                  {displayVal || monthPeriod}
                                </span>
                                <button
                                  type="button"
                                  className="month-header-nav-btn"
                                  style={{ width: "24px", height: "22px" }}
                                  onClick={goNextMonth}
                                  disabled={!canGoNext}
                                  aria-label="Next month"
                                  title="Next month"
                                >
                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                                    <polyline points="9 18 15 12 9 6" />
                                  </svg>
                                </button>
                              </div>
                            </div>
                          </td>
                        ) : (
                          <>
                            {/* Column A: Line Item */}
                            <td
                              style={{
                                padding: isSectionHeader ? "5px 8px" : isPercentage ? "2px 8px" : "4px 8px",
                                paddingLeft: isPercentage
                                  ? "20px"
                                  : isSectionHeader
                                    ? "8px"
                                    : isMajor
                                      ? "12px"
                                      : "16px",
                                textAlign: "left",
                                color: isMajor ? "#ffffff" : textColor,
                                fontWeight: isBold ? 700 : 400,
                                fontStyle: isItalic ? "italic" : "normal",
                                fontSize,
                                textTransform: isSectionHeader ? "uppercase" : "none",
                                letterSpacing: isSectionHeader ? "0.5px" : "normal",
                                borderLeft: isPercentage && marginAccentBar ? `4px solid ${marginAccentBar}` : "none",
                                background: isMajor ? bgColor : "#ffffff",
                                borderBottom: i === 1 ? "1px solid #cbd5e1" : isMajor ? "2px solid #cbd5e1" : "1px solid #f1f5f9",
                              }}
                            >
                              {isSectionHeader ? label.toUpperCase() : label}
                            </td>

                            {/* Column B: Amount (Shaded like Total column with continuous dividing line) */}
                            <td
                              className="month-val-cell"
                              onClick={(e) => isClickable && handleCellClick(e, label, value)}
                              style={{
                                padding: isPercentage ? "1px 6px" : "4px 16px",
                                textAlign: "right",
                                background: isMajor ? bgColor : "rgba(0, 71, 171, 0.04)",
                                borderLeft: "1px solid #cbd5e1",
                                borderBottom: i === 1 ? "1px solid #cbd5e1" : isMajor ? "2px solid #cbd5e1" : "1px solid #f1f5f9",
                                color: isMajor ? "#ffffff" : i === 1 ? "#64748b" : "#0047AB",
                                fontWeight: isBold ? 700 : 400,
                                fontStyle: isItalic ? "italic" : "normal",
                                fontSize,
                                cursor: isClickable ? "pointer" : "default",
                                textDecoration: isClickable ? "underline dashed #0047AB 1px" : "none",
                                textUnderlineOffset: isClickable ? "3px" : "initial",
                                width: "120px",
                                fontVariantNumeric: "tabular-nums",
                              }}
                              onMouseEnter={(e) => {
                                if (isClickable) e.currentTarget.style.filter = "brightness(0.95)";
                              }}
                              onMouseLeave={(e) => {
                                if (isClickable) e.currentTarget.style.filter = "none";
                              }}
                            >
                              {isPercentage && threshBg ? (
                                <div
                                  style={{
                                    display: "inline-block",
                                    padding: "1.5px 8px",
                                    borderRadius: "4px",
                                    background: threshBg,
                                    color: "#0047AB",
                                    border: "1.5px solid rgba(0, 71, 171, 0.04)",
                                    fontStyle: "italic",
                                    fontWeight: 700,
                                    boxSizing: "border-box",
                                  }}
                                >
                                  {displayVal || ""}
                                </div>
                              ) : (
                                isSectionHeader ? "" : displayVal || ""
                              )}
                            </td>
                          </>
                        )}
                      </tr>
                    );

                    if (i === 0) {
                      return (
                        <React.Fragment key={i}>
                          {rowEl}
                          <tr
                            className="month-header-row-mobile"
                            style={{
                              height: "40px",
                              background: "#0047AB",
                              borderBottom: "none",
                            }}
                          >
                            <td
                              colSpan={2}
                              style={{
                                padding: "4px 6px",
                                background: "#0047AB",
                                color: "#ffffff",
                                borderBottom: "none",
                              }}
                            >
                              <div
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  gap: "8px",
                                }}
                              >
                                <button
                                  type="button"
                                  className="month-header-nav-btn"
                                  onClick={goPrevMonth}
                                  disabled={!canGoPrev}
                                  aria-label="Previous month"
                                  title="Previous month"
                                >
                                  <svg
                                    width="18"
                                    height="18"
                                    viewBox="0 0 24 24"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="2.4"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                  >
                                    <polyline points="15 18 9 12 15 6" />
                                  </svg>
                                </button>
                                <span
                                  style={{
                                    fontWeight: 700,
                                    fontSize: "var(--pma-text-md, 14px)",
                                    color: "#ffffff",
                                    textAlign: "center",
                                    flex: 1,
                                    whiteSpace: "nowrap",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                  }}
                                >
                                  {displayVal || label || monthPeriod}
                                </span>
                                <button
                                  type="button"
                                  className="month-header-nav-btn"
                                  onClick={goNextMonth}
                                  disabled={!canGoNext}
                                  aria-label="Next month"
                                  title="Next month"
                                >
                                  <svg
                                    width="18"
                                    height="18"
                                    viewBox="0 0 24 24"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="2.4"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                  >
                                    <polyline points="9 18 15 12 9 6" />
                                  </svg>
                                </button>
                              </div>
                            </td>
                          </tr>
                        </React.Fragment>
                      );
                    }

                    return rowEl;
                  })}
                </tbody>
                {isBopExpanded && (() => {
                  const bop = activeMonthData.belowOperatingProfit;
                  const fmtBopMoney = (v) => formatMoney(v, 0, currencySymbol, thousandsSeparator);
                  const fmtBopPct = (v) => `${Math.round((Number(v) || 0) * 100)}%`;
                  const rowList = [
                    ...(bop.hasNonOpIncome
                      ? [{ key: "non_op_inc", label: "Non-operating income", value: fmtBopMoney(bop.nonOpIncome), kind: "plain" }]
                      : []),
                    ...(bop.hasNonOpExpense
                      ? [{ key: "non_op_exp", label: "Non-operating expenses", value: fmtBopMoney(bop.nonOpExpense), kind: "plain" }]
                      : []),
                    {
                      key: "ct_mod",
                      label: "Corporation tax (modelled)",
                      value: fmtBopMoney(bop.modelledTax),
                      kind: "tax",
                      taxKind: "modelled",
                    },
                    ...(bop.hasActualBill
                      ? [{
                          key: "ct_act",
                          label: "Corporation tax (actual)",
                          value: fmtBopMoney(bop.actualTax),
                          kind: "tax",
                          taxKind: "actual",
                        }]
                      : []),
                    { key: "post_tax", label: "Post-tax profit", value: fmtBopMoney(bop.postTaxProfit), kind: "major" },
                    { key: "post_tax_pct", label: "Post-tax profit %", value: fmtBopPct(bop.postTaxProfitPct), kind: "pct" },
                  ];
                  return (
                    <tbody ref={bopTbodyRef} className="month-bop-tbody">
                      <tr style={{ height: "14px", lineHeight: 0 }}>
                        <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                        <td style={{ padding: 0, border: "none", background: "rgba(0, 71, 171, 0.04)", borderLeft: "1px solid #cbd5e1" }} />
                      </tr>
                      {rowList.map((br) => {
                        const isMajor = br.kind === "major";
                        const isPct = br.kind === "pct";
                        const isClickableTax = br.kind === "tax";
                        return (
                          <tr
                            key={br.key}
                            style={{
                              height: isMajor ? "32px" : isPct ? "21px" : "24px",
                              borderBottom: isMajor ? "2px solid #cbd5e1" : "1px solid #f1f5f9",
                              background: isMajor ? POST_TAX_PROFIT_BAR_BG : "#ffffff",
                            }}
                          >
                            <td
                              style={{
                                padding: isPct ? "2px 8px 2px 20px" : isMajor ? "4px 8px 4px 12px" : "4px 8px 4px 16px",
                                textAlign: "left",
                                color: isMajor ? "#ffffff" : "#0047AB",
                                fontWeight: isMajor ? 700 : 400,
                                fontStyle: isPct ? "italic" : "normal",
                                fontSize: isMajor ? "var(--pma-text-md, 14px)" : isPct ? "var(--pma-text-xs, 11px)" : "var(--pma-text-sm, 11.5px)",
                                borderLeft: isPct ? `4px solid ${POST_TAX_PROFIT_ACCENT}` : "none",
                                background: isMajor ? POST_TAX_PROFIT_BAR_BG : "#ffffff",
                              }}
                            >
                              {br.label}
                            </td>
                            <td
                              className="month-val-cell"
                              onClick={isClickableTax ? (e) => handleCorpTaxCellClick(e, br.taxKind) : undefined}
                              style={{
                                padding: isPct ? "1px 6px" : "4px 16px",
                                textAlign: "right",
                                background: isMajor ? POST_TAX_PROFIT_BAR_BG : "rgba(0, 71, 171, 0.04)",
                                borderLeft: "1px solid #cbd5e1",
                                color: isMajor ? "#ffffff" : "#0047AB",
                                fontWeight: isMajor ? 700 : 400,
                                fontStyle: isPct ? "italic" : "normal",
                                fontSize: isMajor ? "var(--pma-text-md, 14px)" : isPct ? "var(--pma-text-xs, 11px)" : "var(--pma-text-sm, 11.5px)",
                                cursor: isClickableTax ? "pointer" : "default",
                                textDecoration: isClickableTax ? "underline dashed #0047AB 1px" : "none",
                                textUnderlineOffset: isClickableTax ? "3px" : "initial",
                                width: "120px",
                                fontVariantNumeric: "tabular-nums",
                              }}
                            >
                              {br.value}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  );
                })()}
              </table>
              <BelowOperatingProfitToggle
                expanded={showBelowOpProfit}
                onToggle={() => setShowBelowOpProfit((prev) => !prev)}
                hasActualBill={Boolean(activeMonthData?.belowOperatingProfit?.hasActualBill)}
                className="month-bop-toggle-anchor"
                style={{ background: "transparent", borderTop: "none", padding: "4px 2px 0 0" }}
              />
            </div>
          </div>
        </div>

        {/* Right Column: "At a glance" + "Last 12 months" Chart */}
        <div
          ref={rightColRef}
          className="home-col-right"
          data-bop-expanded={isBopExpanded ? "true" : undefined}
        >
          {/* "At a glance" Card */}
          <div
            className="home-glance-card"
            style={{
              background: "#ffffff",
              borderRadius: "8px",
              border: "1px solid #e2e8f0",
              padding: "18px 24px",
              boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
            }}
          >
            <div
              style={{
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 700,
                letterSpacing: "0.8px",
                textTransform: "uppercase",
                color: "#64748b",
                marginBottom: "14px",
                fontFamily: "var(--font-pulse-sans)",
              }}
            >
              {glanceMonthHeading}
            </div>

            <div className="glance-grid">
              {/* Column 1: Income / Revenue */}
              <div className="glance-col-revenue">
                <div className="glance-rev-top">
                  <div>
                    <h4 style={{ margin: "0 0 3px 0", color: "#0047AB", fontSize: "16px", fontWeight: 700, lineHeight: 1.25, fontFamily: "var(--font-pulse-sans)" }}>
                      {primaryLabel}
                    </h4>
                    <div style={{ fontSize: "19px", fontWeight: 700, color: "#0f172a", letterSpacing: "-0.5px", lineHeight: 1.2, fontVariantNumeric: "tabular-nums", fontFamily: "var(--font-pulse-sans)" }}>
                      {glanceMetrics.revDisplay}
                    </div>
                  </div>

                  <div style={{ display: "flex", flexDirection: "column", gap: "4px", minHeight: "38px", justifyContent: "flex-start" }}>
                    {glanceMetrics.revMoM !== null && (
                      <DeltaRow
                        isPositive={glanceMetrics.revMoM >= 0}
                        valueText={`${glanceMetrics.revMoM >= 0 ? "" : "-"}${Math.round(Math.abs(glanceMetrics.revMoM))}%`}
                        periodText="prev month"
                      />
                    )}
                    {glanceMetrics.revYoY !== null && (
                      <DeltaRow
                        isPositive={glanceMetrics.revYoY >= 0}
                        valueText={`${glanceMetrics.revYoY >= 0 ? "" : "-"}${Math.round(Math.abs(glanceMetrics.revYoY))}%`}
                        periodText="prev year"
                      />
                    )}
                  </div>
                </div>

                {glanceMetrics.revSeries?.length > 0 && (
                  <div className="glance-rev-spark">
                    <Sparkline data={glanceMetrics.revSeries} width={200} height={50} id="rev-spark" />
                  </div>
                )}
              </div>

              {/* Column 2: Gross profit (hidden in No-GP mode, B15a-02) */}
              {!isNoGrossProfitMode && (
              <div className="glance-col-gp">
                <div>
                  <h4 style={{ margin: "0 0 3px 0", color: "#0047AB", fontSize: "16px", fontWeight: 700, lineHeight: 1.25, fontFamily: "var(--font-pulse-sans)" }}>
                    Gross profit
                  </h4>
                  <div style={{ fontSize: "19px", fontWeight: 700, color: "#0f172a", letterSpacing: "-0.5px", lineHeight: 1.2, fontVariantNumeric: "tabular-nums", fontFamily: "var(--font-pulse-sans)" }}>
                    {glanceMetrics.gpDisplay}
                  </div>
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: "2px", minHeight: "34px", justifyContent: "flex-start" }}>
                  {glanceMetrics.gpMoM !== null && (
                    <DeltaRow
                      isPositive={glanceMetrics.gpMoM >= 0}
                      valueText={`${glanceMetrics.gpMoM >= 0 ? "" : "-"}${Math.round(Math.abs(glanceMetrics.gpMoM))}%`}
                      periodText="prev month"
                    />
                  )}
                  {glanceMetrics.gpYoY !== null && (
                    <DeltaRow
                      isPositive={glanceMetrics.gpYoY >= 0}
                      valueText={`${glanceMetrics.gpYoY >= 0 ? "" : "-"}${Math.round(Math.abs(glanceMetrics.gpYoY))}%`}
                      periodText="prev year"
                    />
                  )}
                </div>

                <Sparkline data={glanceMetrics.gpSeries} width={200} height={32} id="gp-spark" />

                {/* Compact Margin Footer */}
                <div style={{ marginTop: "2px", paddingTop: "8px", borderTop: "1px solid #f1f5f9", display: "flex", flexDirection: "column", gap: "3px" }}>
                  <div style={{ display: "flex", alignItems: "baseline", gap: "6px", fontFamily: "var(--font-pulse-sans)" }}>
                    <span style={{ fontSize: "17px", fontWeight: 700, color: "#0f172a", lineHeight: 1.2, fontVariantNumeric: "tabular-nums" }}>
                      {glanceMetrics.gpMarginDisplay}
                    </span>
                    <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 500, color: "#64748b" }}>margin</span>
                  </div>

                  <div style={{ display: "flex", flexDirection: "column", gap: "2px", minHeight: "34px", justifyContent: "flex-start" }}>
                    {glanceMetrics.prevMonthPoint && (
                      <DeltaRow
                        isPositive={glanceMetrics.currentPoint.gpMargin >= glanceMetrics.prevMonthPoint.gpMargin}
                        valueText={`from ${Math.round(glanceMetrics.prevMonthPoint.gpMargin * 100)}%`}
                        periodText="prev month"
                      />
                    )}
                    {glanceMetrics.prevYearPoint && (
                      <DeltaRow
                        isPositive={glanceMetrics.currentPoint.gpMargin >= glanceMetrics.prevYearPoint.gpMargin}
                        valueText={`from ${Math.round(glanceMetrics.prevYearPoint.gpMargin * 100)}%`}
                        periodText="prev year"
                      />
                    )}
                  </div>
                </div>
              </div>
              )}

              {/* Column 3: Operating profit */}
              <div className="glance-col-op">
                <div>
                  <h4 style={{ margin: "0 0 3px 0", color: "#0047AB", fontSize: "16px", fontWeight: 700, lineHeight: 1.25, fontFamily: "var(--font-pulse-sans)" }}>
                    Operating profit
                  </h4>
                  <div style={{ fontSize: "19px", fontWeight: 700, color: "#0f172a", letterSpacing: "-0.5px", lineHeight: 1.2, fontVariantNumeric: "tabular-nums", fontFamily: "var(--font-pulse-sans)" }}>
                    {glanceMetrics.opDisplay}
                  </div>
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: "2px", minHeight: "34px", justifyContent: "flex-start" }}>
                  {glanceMetrics.opMoM !== null && (
                    <DeltaRow
                      isPositive={glanceMetrics.opMoM >= 0}
                      valueText={`${glanceMetrics.opMoM >= 0 ? "" : "-"}${Math.round(Math.abs(glanceMetrics.opMoM))}%`}
                      periodText="prev month"
                    />
                  )}
                  {glanceMetrics.opYoY !== null && (
                    <DeltaRow
                      isPositive={glanceMetrics.opYoY >= 0}
                      valueText={`${glanceMetrics.opYoY >= 0 ? "" : "-"}${Math.round(Math.abs(glanceMetrics.opYoY))}%`}
                      periodText="prev year"
                    />
                  )}
                </div>

                <Sparkline data={glanceMetrics.opSeries} width={200} height={32} id="op-spark" />

                {/* Compact Margin Footer */}
                <div style={{ marginTop: "2px", paddingTop: "8px", borderTop: "1px solid #f1f5f9", display: "flex", flexDirection: "column", gap: "3px" }}>
                  <div style={{ display: "flex", alignItems: "baseline", gap: "6px", fontFamily: "var(--font-pulse-sans)" }}>
                    <span style={{ fontSize: "17px", fontWeight: 700, color: "#0f172a", lineHeight: 1.2, fontVariantNumeric: "tabular-nums" }}>
                      {glanceMetrics.opMarginDisplay}
                    </span>
                    <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 500, color: "#64748b" }}>margin</span>
                  </div>

                  <div style={{ display: "flex", flexDirection: "column", gap: "2px", minHeight: "34px", justifyContent: "flex-start" }}>
                    {glanceMetrics.prevMonthPoint && (
                      <DeltaRow
                        isPositive={glanceMetrics.currentPoint.opMargin >= glanceMetrics.prevMonthPoint.opMargin}
                        valueText={`from ${Math.round(glanceMetrics.prevMonthPoint.opMargin * 100)}%`}
                        periodText="prev month"
                      />
                    )}
                    {glanceMetrics.prevYearPoint && (
                      <DeltaRow
                        isPositive={glanceMetrics.currentPoint.opMargin >= glanceMetrics.prevYearPoint.opMargin}
                        valueText={`from ${Math.round(glanceMetrics.prevYearPoint.opMargin * 100)}%`}
                        periodText="prev year"
                      />
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* "Last 12 months" Performance Chart Card */}
          {chartData?.showChart && chartData?.months?.length > 0 && (
            <div
              className="home-chart-card"
              style={{
                background: "#ffffff",
                borderRadius: "8px",
                border: "1px solid #e2e8f0",
                padding: "20px 24px",
                boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
                display: "flex",
                flexDirection: "column",
                flex: "1 1 0%",
                minHeight: 0,
                boxSizing: "border-box",
              }}
            >
              <div
                style={{
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 700,
                  letterSpacing: "0.8px",
                  textTransform: "uppercase",
                  color: "#64748b",
                  marginBottom: "18px",
                  textAlign: "left",
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                Last 12 months
              </div>

              <HomeLineChart
                months={chartData.months}
                revenue={chartData.revenue || []}
                grossProfit={isNoGrossProfitMode ? [] : (chartData.grossProfit || [])}
                operatingProfit={chartData.operatingProfit || []}
                showTrendlines={chartData.showTrendlines}
                isNoGrossProfitMode={isNoGrossProfitMode}
                label1={chartData.label1 || primaryLabel}
                label2={chartData.label2 || "Gross profit"}
                label3={chartData.label3 || "Operating profit"}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
              />
            </div>
          )}
        </div>
      </div>

      <style jsx global>{`
    .home-workspace-grid {
      display: grid;
      grid-template-columns: 410px 1fr;
      column-gap: 72px;
      row-gap: 24px;
      align-items: stretch;
      width: 100%;
      max-width: 1440px;
      margin: 0;
    }
    .home-col-left {
      display: flex;
      flex-direction: column;
      gap: 18px;
      width: 410px;
      max-width: 410px;
    }
    .home-col-right {
      display: flex;
      flex-direction: column;
      gap: 20px;
      width: 100%;
      min-width: 0;
      min-height: 0;
      height: var(--home-right-locked-h, 100%);
    }
    .home-col-right[data-bop-expanded="true"] {
      align-self: start;
    }
    .home-chart-card {
      flex: 1 1 0%;
      min-height: 0;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }
    .glance-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 24px;
      align-items: start;
    }
    .glance-col-revenue {
      display: flex;
      flex-direction: column;
      gap: 16px;
      padding-top: 12px;
      min-width: 0;
    }
    .glance-col-gp,
    .glance-col-op {
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-width: 0;
    }
    .glance-rev-top {
      display: flex;
      flex-direction: column;
      gap: 16px;
      min-width: 0;
    }
    .glance-rev-spark {
      width: 100%;
      min-width: 0;
    }
    .home-chart-axis-label {
      font-size: 11.5px;
      font-family: var(--font-pulse-sans);
      fill: #64748b;
      user-select: none;
    }
    .home-chart-legend {
      font-size: 11.5px;
    }
    .month-bop-toggle-anchor {
      position: absolute;
      top: 100%;
      left: 0;
      right: 0;
    }
    .month-header-row-mobile {
      display: none;
    }
    .month-header-nav-btn {
      width: 36px;
      height: 32px;
      border: none;
      border-radius: 6px;
      background: rgba(255, 255, 255, 0.14);
      color: #ffffff;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
      flex-shrink: 0;
      transition: background 0.15s ease, opacity 0.15s ease;
      -webkit-tap-highlight-color: transparent;
    }
    .month-header-nav-btn:hover:not(:disabled) {
      background: rgba(255, 255, 255, 0.24);
    }
    .month-header-nav-btn:active:not(:disabled) {
      background: rgba(255, 255, 255, 0.32);
    }
    .month-header-nav-btn:disabled {
      background: transparent;
      opacity: 0.28;
      cursor: default;
    }

    @media (max-width: 1080px) {
      .home-view-container {
        padding: 0 0.5rem 3rem 0.5rem !important;
      }
      .home-workspace-grid {
        display: flex;
        flex-direction: column;
        gap: 20px;
      }
      .home-col-left {
        width: 100% !important;
        max-width: 100% !important;
      }
      .home-col-left,
      .home-col-right {
        display: contents;
      }
      .home-executive-summary-box {
        order: 1 !important;
        width: 100% !important;
        max-width: 100% !important;
      }
      .home-table-container {
        order: 2 !important;
        width: 100% !important;
        display: flex !important;
        justify-content: center !important;
        margin: 0 auto !important;
      }
      .home-glance-card {
        order: 3 !important;
        width: 100% !important;
        max-width: 100% !important;
      }
      .home-chart-card {
        order: 4 !important;
        flex: none !important;
        width: 100% !important;
        max-width: 100% !important;
        height: auto !important;
        min-height: 340px !important;
      }
      .home-chart-svg-wrap {
        width: 100% !important;
        height: 260px !important;
        min-height: 240px !important;
      }
      .month-table-wrapper {
        width: 100% !important;
        display: block !important;
        margin: 0 !important;
        touch-action: pan-y;
      }
      .month-bop-toggle-anchor {
        position: static !important;
      }
      .month-blueprint-table {
        width: 100% !important;
        table-layout: fixed;
      }
      .month-col-label {
        width: auto !important;
      }
      .month-col-val,
      .month-val-cell {
        width: 120px !important;
      }
      .month-nav-arrow-left,
      .month-nav-arrow-right {
        display: none !important;
      }
      .month-header-row-desktop {
        display: none !important;
      }
      .month-header-row-mobile {
        display: table-row !important;
      }
    }

    @media (max-width: 768px) {
      .home-view-container {
        padding: 0 0 3rem 0 !important;
      }
      .home-action-bar {
        margin-top: -4px !important;
      }
      .home-chart-legend {
        font-size: 12px !important;
      }
      .home-chart-axis-label {
        font-size: 11px !important;
      }
    }

    @media (max-width: 640px) {
      .home-chart-card {
        padding: 16px 12px !important;
      }
      .home-exec-body {
        font-size: 17.3px !important;
      }
      .home-glance-card {
        padding: 16px 16px !important;
      }
      .glance-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
        gap: 16px !important;
      }
      .glance-col-revenue {
        grid-column: 1 / -1 !important;
        flex-direction: row !important;
        align-items: center !important;
        justify-content: space-between !important;
        gap: 14px !important;
        padding-top: 0 !important;
        padding-bottom: 12px;
        border-bottom: 1px solid #f1f5f9;
      }
      .glance-rev-top {
        flex: 0 0 auto;
        gap: 8px !important;
      }
      .glance-rev-spark {
        flex: 0 1 150px;
        max-width: 150px;
        min-width: 96px;
      }
      .glance-rev-spark > div {
        height: 44px !important;
      }
    }

    @media (max-width: 500px) {
      .month-blueprint-table {
        width: 100% !important;
      }
      .month-col-label {
        width: auto !important;
      }
      .month-col-val,
      .month-val-cell {
        width: 112px !important;
      }
    }
  `}</style>
    </div>
  );
}

// Lightweight, responsive SVG Sparkline with soft gradient fill
function Sparkline({ data = [], width = 140, height = 36, color = "#0047AB", id = "spark" }) {
  if (!data || data.length === 0) return null;
  const paddingX = 4;
  const paddingTop = 4;
  const paddingBottom = Math.max(4, Math.round(height * 0.1));
  const innerW = width - paddingX * 2;
  const innerH = height - paddingTop - paddingBottom;

  const safeData = data.length === 1 ? [data[0], data[0]] : data;
  const minVal = Math.min(...safeData);
  const maxVal = Math.max(...safeData);
  const span = maxVal - minVal || 1;

  const points = safeData.map((val, idx) => {
    const x = paddingX + (idx / (safeData.length - 1)) * innerW;
    const y = paddingTop + innerH - ((val - minVal) / span) * innerH;
    return { x, y, val };
  });

  let linePath = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = i > 0 ? points[i - 1] : points[i];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = i < points.length - 2 ? points[i + 2] : p2;

    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;

    linePath += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }

  const baselineY = height;
  const firstP = points[0];
  const lastP = points[points.length - 1];
  const areaPath = `${linePath} L ${lastP.x} ${baselineY} L ${firstP.x} ${baselineY} Z`;

  const gradId = `spark-grad-${id}`;

  return (
    <div style={{ width: "100%", maxWidth: `${width}px`, height: `${height}px`, display: "flex", alignItems: "center" }}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={{ width: "100%", height: "100%", overflow: "visible" }}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.25" />
            <stop offset="100%" stopColor={color} stopOpacity="0.01" />
          </linearGradient>
        </defs>
        <path d={areaPath} fill={`url(#${gradId})`} />
        <path
          d={linePath}
          fill="none"
          stroke={color}
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle
          cx={lastP.x}
          cy={lastP.y}
          r="3"
          fill={color}
          stroke="#ffffff"
          strokeWidth="1.5"
        />
      </svg>
    </div>
  );
}

// Delta Row with up/down arrows and period label
function DeltaRow({ isPositive, valueText, periodText }) {
  const arrow = isPositive ? "▲" : "▼";
  const color = isPositive ? "#16a34a" : "#dc2626";
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: "4px",
        fontSize: "var(--pma-text-sm, 12px)",
        fontFamily: "var(--font-pulse-sans)",
        lineHeight: 1.35,
      }}
    >
      <span style={{ color, fontWeight: 700, fontSize: "var(--pma-text-2xs, 10px)" }}>{arrow}</span>
      <span style={{ color, fontWeight: 600 }}>{valueText}</span>
      <span style={{ color: "#64748b", fontWeight: 400, fontSize: "var(--pma-text-xs, 11px)", marginLeft: "2px" }}>
        {periodText}
      </span>
    </div>
  );
}

// Clean, smooth SVG Line Chart mirroring Chart.js
function HomeLineChart({
  months: rawMonths = [],
  revenue: rawRevenue = [],
  grossProfit: rawGrossProfit = [],
  operatingProfit: rawOperatingProfit = [],
  showTrendlines = false,
  isNoGrossProfitMode = false,
  label1 = "Revenue",
  label2 = "Gross profit",
  label3 = "Operating profit",
  currencySymbol = "£",
  thousandsSeparator = ",",
}) {
  // Trim leading months where revenue is zero so chart starts at first active revenue month
  const firstNonZeroRevIdx = rawRevenue.findIndex((v) => Math.abs(Number(v) || 0) > 0);
  const startIdx = firstNonZeroRevIdx > 0 ? firstNonZeroRevIdx : 0;
  const months = rawMonths.slice(startIdx);
  const revenue = rawRevenue.slice(startIdx);
  const grossProfit = rawGrossProfit.slice(startIdx);
  const operatingProfit = rawOperatingProfit.slice(startIdx);

  const containerRef = useRef(null);
  const [dimensions, setDimensions] = useState({ width: 850, height: 260 });

  useEffect(() => {
    if (!containerRef.current) return;
    const updateDimensions = () => {
      if (containerRef.current) {
        const rect = containerRef.current.getBoundingClientRect();
        const rawW = rect?.width || containerRef.current.clientWidth;
        const rawH = rect?.height || containerRef.current.clientHeight;
        if (rawW > 0 && rawH > 0) {
          setDimensions((prev) => {
            const nextW = Math.round(rawW);
            const nextH = Math.round(rawH);
            if (prev.width === nextW && prev.height === nextH) return prev;
            return { width: nextW, height: nextH };
          });
        }
      }
    };
    updateDimensions();
    const rafId = window.requestAnimationFrame(updateDimensions);

    let ro = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(updateDimensions);
      ro.observe(containerRef.current);
    }
    window.addEventListener("resize", updateDimensions);
    window.addEventListener("orientationchange", updateDimensions);

    return () => {
      window.cancelAnimationFrame(rafId);
      if (ro) ro.disconnect();
      window.removeEventListener("resize", updateDimensions);
      window.removeEventListener("orientationchange", updateDimensions);
    };
  }, []);

  const [hoveredPoint, setHoveredPoint] = useState(null);

  const { width, height } = dimensions;
  const isCompact = width < 480;
  const padding = isCompact
    ? { top: 16, right: 12, bottom: 30, left: 46 }
    : { top: 20, right: 28, bottom: 35, left: 68 };

  const chartW = Math.max(width - padding.left - padding.right, 10);
  const chartH = Math.max(height - padding.top - padding.bottom, 10);

  // Calculate linear regression trendlines mirroring original Pulse WebApp
  const calculateTrendline = (data) => {
    if (!data || data.length < 2) return [];
    const n = data.length;
    let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0;

    for (let i = 0; i < n; i++) {
      const val = Number(data[i]) || 0;
      sumX += i;
      sumY += val;
      sumXY += i * val;
      sumX2 += i * i;
    }

    const denom = n * sumX2 - sumX * sumX;
    if (denom === 0) return data.map(() => 0);

    const slope = (n * sumXY - sumX * sumY) / denom;
    const intercept = (sumY - slope * sumX) / n;

    return data.map((_, i) => slope * i + intercept);
  };

  const showGpSeries = !isNoGrossProfitMode && grossProfit.length > 0;
  const revTrend = showTrendlines && months.length > 1 ? calculateTrendline(revenue) : [];
  const gpTrend = showGpSeries && showTrendlines && months.length > 1 ? calculateTrendline(grossProfit) : [];
  const opTrend = showTrendlines && months.length > 1 ? calculateTrendline(operatingProfit) : [];

  const trendVals = showTrendlines
    ? [...revTrend, ...gpTrend, ...opTrend].filter((v) => typeof v === "number" && !isNaN(v))
    : [];

  const allVals = [...revenue, ...(showGpSeries ? grossProfit : []), ...operatingProfit, ...trendVals].filter(
    (v) => typeof v === "number" && !isNaN(v)
  );
  const rawMax = Math.max(...allVals, 10000);
  const rawMin = Math.min(...allVals, 0);

  // Calculate sensible, whole-number interval (e.g. £10,000, £20,000, £50,000)
  const targetTicks = 5;
  const span = Math.max(rawMax - (rawMin < 0 ? rawMin : 0), 10000);
  const roughStep = span / targetTicks;
  const magnitude = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const residual = roughStep / magnitude;
  let niceFactor = 1;
  if (residual > 7) niceFactor = 10;
  else if (residual > 3) niceFactor = 5;
  else if (residual > 1.5) niceFactor = 2;
  else niceFactor = 1;
  const step = Math.max(niceFactor * magnitude, 1000);

  const minTick = rawMin < 0 ? Math.floor(rawMin / step) * step : 0;
  const maxTick = Math.max(Math.ceil(rawMax / step) * step, minTick + step * targetTicks);

  const yTicks = [];
  for (let val = minTick; val <= maxTick; val += step) {
    yTicks.push(val);
  }

  const chartMin = minTick;
  const chartMax = maxTick;
  const range = chartMax - chartMin || 1;

  const getX = (idx) => padding.left + (idx / Math.max(months.length - 1, 1)) * chartW;
  const getY = (val) => padding.top + chartH - ((val - chartMin) / range) * chartH;

  // Build SVG path strings with smooth curves (Catmull-Rom to Cubic Bezier, matching Cashflow chart)
  const buildSmoothPath = (data) => {
    if (!data || data.length === 0) return "";
    const points = data.map((val, idx) => ({ x: getX(idx), y: getY(Number(val) || 0) }));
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

  const buildAreaPath = (linePath, firstIdx, lastIdx) => {
    if (!linePath) return "";
    const startX = getX(firstIdx);
    const endX = getX(lastIdx);
    const bottomY = getY(chartMin);
    return `${linePath} L ${endX} ${bottomY} L ${startX} ${bottomY} Z`;
  };

  const revPath = buildSmoothPath(revenue);
  const gpPath = showGpSeries ? buildSmoothPath(grossProfit) : "";
  const opPath = buildSmoothPath(operatingProfit);

  const revArea = buildAreaPath(revPath, 0, months.length - 1);
  const gpArea = showGpSeries ? buildAreaPath(gpPath, 0, months.length - 1) : "";
  const opArea = buildAreaPath(opPath, 0, months.length - 1);

  const formatShortMoney = (n) => {
    if (n === 0) return `${currencySymbol}0`;
    const abs = Math.abs(n);
    const sign = n < 0 ? "-" : "";
    if (abs >= 1000000) {
      const formattedM = (abs / 1000000).toFixed(1).replace(".", thousandsSeparator === "." ? "," : ".");
      return `${sign}${currencySymbol}${formattedM}m`;
    }
    if (abs >= 1000) {
      const kVal = Math.round(abs / 1000).toString().replace(/\B(?=(\d{3})+(?!\d))/g, thousandsSeparator);
      return `${sign}${currencySymbol}${kVal}k`;
    }
    return `${sign}${currencySymbol}${Math.round(abs)}`;
  };

  return (
    <div style={{ width: "100%", flex: "1 1 auto", minHeight: "260px", display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
      <div
        ref={containerRef}
        className="home-chart-svg-wrap"
        style={{
          position: "relative",
          width: "100%",
          flex: "1 1 auto",
          minHeight: "240px",
          height: "260px",
          maxHeight: "440px"
        }}
        onMouseLeave={() => setHoveredPoint(null)}
      >
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: "100%",
            height: "100%",
            display: "block"
          }}
        >
          <defs>
            <linearGradient id="v2RevGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#9900ff" stopOpacity="0.22" />
              <stop offset="100%" stopColor="#9900ff" stopOpacity="0.0" />
            </linearGradient>
            <linearGradient id="v2GpGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#e69138" stopOpacity="0.20" />
              <stop offset="100%" stopColor="#e69138" stopOpacity="0.0" />
            </linearGradient>
            <linearGradient id="v2OpGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#1155cc" stopOpacity="0.22" />
              <stop offset="100%" stopColor="#1155cc" stopOpacity="0.0" />
            </linearGradient>
          </defs>

          {/* Y Grid lines */}
          {yTicks.map((tick, i) => {
            const y = getY(tick);
            return (
              <g key={i}>
                <line
                  x1={padding.left}
                  y1={y}
                  x2={width - padding.right}
                  y2={y}
                  stroke={tick === 0 ? "#94a3b8" : "#f1f5f9"}
                  strokeWidth={tick === 0 ? "1.5" : "1"}
                />
                <text
                  className="home-chart-axis-label"
                  x={padding.left - (isCompact ? 6 : 8)}
                  y={y}
                  textAnchor="end"
                  dominantBaseline="central"
                  fontSize={isCompact ? "10" : "11.5"}
                  fill="#64748b"
                  style={{ fontFamily: "var(--font-pulse-sans)" }}
                >
                  {formatShortMoney(tick)}
                </text>
              </g>
            );
          })}

          {/* Area Gradient Glows under lines */}
          {revArea && <path d={revArea} fill="url(#v2RevGrad)" />}
          {gpArea && <path d={gpArea} fill="url(#v2GpGrad)" />}
          {opArea && <path d={opArea} fill="url(#v2OpGrad)" />}

          {/* X Ticks (Month labels) */}
          {months.map((m, i) => {
            if (isCompact && months.length > 8 && chartW / Math.max(months.length - 1, 1) < 22 && i % 2 !== 0 && i !== months.length - 1) {
              return null;
            }
            const x = getX(i);
            const shortMonth = String(m).split(" ")[0]; // e.g. "Oct"
            return (
              <text
                key={i}
                className="home-chart-axis-label"
                x={x}
                y={height - 10}
                textAnchor="middle"
                dominantBaseline="auto"
                fontSize={isCompact ? "9.5" : "11.5"}
                fill="#64748b"
                style={{ fontFamily: "var(--font-pulse-sans)" }}
              >
                {shortMonth}
              </text>
            );
          })}

          {/* Trendlines (linear regression, dashed lines matching series colors) */}
          {showTrendlines && months.length > 1 && (
            <g className="chart-trendlines">
              {revTrend.length > 0 && (
                <line
                  x1={getX(0)}
                  y1={getY(revTrend[0])}
                  x2={getX(months.length - 1)}
                  y2={getY(revTrend[months.length - 1])}
                  stroke="#9900ff"
                  strokeWidth="1.5"
                  strokeDasharray="4 4"
                  strokeLinecap="round"
                  opacity="0.85"
                >
                  <title>{`${label1} trend`}</title>
                </line>
              )}
              {gpTrend.length > 0 && (
                <line
                  x1={getX(0)}
                  y1={getY(gpTrend[0])}
                  x2={getX(months.length - 1)}
                  y2={getY(gpTrend[months.length - 1])}
                  stroke="#e69138"
                  strokeWidth="1.5"
                  strokeDasharray="4 4"
                  strokeLinecap="round"
                  opacity="0.85"
                >
                  <title>{`${label2} trend`}</title>
                </line>
              )}
              {opTrend.length > 0 && (
                <line
                  x1={getX(0)}
                  y1={getY(opTrend[0])}
                  x2={getX(months.length - 1)}
                  y2={getY(opTrend[months.length - 1])}
                  stroke="#1155cc"
                  strokeWidth="1.5"
                  strokeDasharray="4 4"
                  strokeLinecap="round"
                  opacity="0.85"
                >
                  <title>{`${label3} trend`}</title>
                </line>
              )}
            </g>
          )}

          {/* Revenue line */}
          <path
            d={revPath}
            fill="none"
            stroke="#9900ff"
            strokeWidth="2.2"
            strokeLinecap="round"
          />

          {/* Gross Profit line */}
          {showGpSeries && (
            <path
              d={gpPath}
              fill="none"
              stroke="#e69138"
              strokeWidth="2.2"
              strokeLinecap="round"
            />
          )}

          {/* Operating Profit line */}
          <path
            d={opPath}
            fill="none"
            stroke="#1155cc"
            strokeWidth="2.2"
            strokeLinecap="round"
          />

          {/* Vertical guide line on hover */}
          {hoveredPoint && (
            <line
              x1={hoveredPoint.cx}
              y1={padding.top}
              x2={hoveredPoint.cx}
              y2={padding.top + chartH}
              stroke="#94a3b8"
              strokeWidth="1"
              strokeDasharray="3 3"
              strokeOpacity="0.6"
              pointerEvents="none"
            />
          )}

          {/* Interactive Data Points and Column Hover Zones */}
          {months.map((m, i) => {
            const revVal = revenue[i] !== undefined ? revenue[i] : 0;
            const gpVal = grossProfit[i] !== undefined ? grossProfit[i] : 0;
            const opVal = operatingProfit[i] !== undefined ? operatingProfit[i] : 0;
            const cx = getX(i);
            const cyRev = getY(revVal);
            const cyGp = getY(gpVal);
            const cyOp = getY(opVal);
            const isHovered = hoveredPoint?.idx === i;
            const colW = chartW / Math.max(months.length - 1, 1);
            const gpMargin = revVal ? Math.round((gpVal / revVal) * 100) : null;
            const opMargin = revVal ? Math.round((opVal / revVal) * 100) : null;

            const triggerHover = (activeCy) => {
              setHoveredPoint({
                idx: i,
                month: m,
                revVal,
                gpVal,
                opVal,
                gpMargin,
                opMargin,
                cx,
                cy: activeCy !== undefined ? activeCy : Math.min(cyRev, cyGp, cyOp),
              });
            };

            return (
              <g key={i}>
                {/* Invisible full-height hit area for effortless hovering across the month */}
                <rect
                  x={cx - colW / 2}
                  y={padding.top}
                  width={colW}
                  height={chartH}
                  fill="transparent"
                  style={{ cursor: "pointer" }}
                  onMouseEnter={() => triggerHover(Math.min(cyRev, cyGp, cyOp))}
                  onMouseMove={() => triggerHover(Math.min(cyRev, cyGp, cyOp))}
                  onClick={() => triggerHover(Math.min(cyRev, cyGp, cyOp))}
                />

                {/* Revenue circle */}
                <circle
                  cx={cx}
                  cy={cyRev}
                  r={isHovered ? "4.5" : "3"}
                  fill="#9900ff"
                  stroke="#ffffff"
                  strokeWidth={isHovered ? "2" : "1.5"}
                  style={{ cursor: "pointer", transition: "r 0.15s ease" }}
                  onMouseEnter={() => triggerHover(cyRev)}
                />

                {/* Gross profit circle */}
                {showGpSeries && (
                  <circle
                    cx={cx}
                    cy={cyGp}
                    r={isHovered ? "4.5" : "3"}
                    fill="#e69138"
                    stroke="#ffffff"
                    strokeWidth={isHovered ? "2" : "1.5"}
                    style={{ cursor: "pointer", transition: "r 0.15s ease" }}
                    onMouseEnter={() => triggerHover(cyGp)}
                  />
                )}

                {/* Operating profit circle */}
                <circle
                  cx={cx}
                  cy={cyOp}
                  r={isHovered ? "4.5" : "3"}
                  fill="#1155cc"
                  stroke="#ffffff"
                  strokeWidth={isHovered ? "2" : "1.5"}
                  style={{ cursor: "pointer", transition: "r 0.15s ease" }}
                  onMouseEnter={() => triggerHover(cyOp)}
                />
              </g>
            );
          })}
        </svg>

        {/* Interactive Popup Breakdown Tooltip */}
        {hoveredPoint && (
          <div
            style={{
              position: "absolute",
              left: `${(hoveredPoint.cx / width) * 100}%`,
              top: `${(hoveredPoint.cy / height) * 100}%`,
              transform:
                hoveredPoint.idx === 0
                  ? (hoveredPoint.cy < 90 ? "translate(-15%, 12px)" : "translate(-15%, -115%)")
                  : hoveredPoint.idx === months.length - 1
                    ? (hoveredPoint.cy < 90 ? "translate(-85%, 12px)" : "translate(-85%, -115%)")
                    : (hoveredPoint.cy < 90 ? "translate(-50%, 12px)" : "translate(-50%, -115%)"),
              background: "#0f172a",
              color: "#ffffff",
              padding: "8px 12px",
              borderRadius: "6px",
              fontSize: "var(--pma-text-xs, 11px)",
              pointerEvents: "none",
              boxShadow: "0 4px 16px rgba(0, 0, 0, 0.25)",
              border: "1px solid rgba(255, 255, 255, 0.12)",
              zIndex: 20,
              whiteSpace: "nowrap",
              display: "flex",
              flexDirection: "column",
              gap: "4px",
              fontFamily: "var(--font-pulse-sans)",
            }}
          >
            <div
              style={{
                fontWeight: 700,
                color: "#e2e8f0",
                borderBottom: "1px solid rgba(255, 255, 255, 0.15)",
                paddingBottom: "3px",
                marginBottom: "2px",
              }}
            >
              {hoveredPoint.month}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "6px", color: "#d8b4fe" }}>
              <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: "#9900ff", display: "inline-block" }} />
              <span>{label1}: <strong>{formatMoney(hoveredPoint.revVal, 0, currencySymbol, thousandsSeparator)}</strong></span>
            </div>
            {showGpSeries && (
              <div style={{ display: "flex", alignItems: "center", gap: "6px", color: "#fde68a" }}>
                <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: "#e69138", display: "inline-block" }} />
                <span>
                  {label2}: <strong>{formatMoney(hoveredPoint.gpVal, 0, currencySymbol, thousandsSeparator)}</strong>
                  {hoveredPoint.gpMargin !== null && !isNaN(hoveredPoint.gpMargin) ? ` (${hoveredPoint.gpMargin}%)` : ""}
                </span>
              </div>
            )}
            <div style={{ display: "flex", alignItems: "center", gap: "6px", color: "#93c5fd" }}>
              <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: "#1155cc", display: "inline-block" }} />
              <span>
                {label3}: <strong>{formatMoney(hoveredPoint.opVal, 0, currencySymbol, thousandsSeparator)}</strong>
                {hoveredPoint.opMargin !== null && !isNaN(hoveredPoint.opMargin) ? ` (${hoveredPoint.opMargin}%)` : ""}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Chart Legend */}
      <div
        className="home-chart-legend"
        style={{
          display: "flex",
          justifyContent: "center",
          alignItems: "center",
          gap: "16px",
          marginTop: "6px",
          fontFamily: "var(--font-pulse-sans)",
          flexWrap: "wrap"
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "5px" }}>
          <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: "#9900ff", display: "inline-block" }} />
          <span style={{ color: "#334155", fontWeight: 500 }}>{label1}</span>
        </div>
        {showGpSeries && (
          <div style={{ display: "flex", alignItems: "center", gap: "5px" }}>
            <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: "#e69138", display: "inline-block" }} />
            <span style={{ color: "#334155", fontWeight: 500 }}>{label2}</span>
          </div>
        )}
        <div style={{ display: "flex", alignItems: "center", gap: "5px" }}>
          <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: "#1155cc", display: "inline-block" }} />
          <span style={{ color: "#334155", fontWeight: 500 }}>{label3}</span>
        </div>
        {showTrendlines && (
          <div style={{ display: "flex", alignItems: "center", gap: "5px" }}>
            <span style={{ display: "inline-block", width: "14px", height: "0px", borderTop: "2px dashed #64748b" }} />
            <span style={{ color: "#64748b", fontWeight: 500 }}>Trendlines</span>
          </div>
        )}
      </div>

      <style jsx>{`
        :global(.home-chart-axis-label) {
          font-size: 11.5px;
          font-family: var(--font-pulse-sans);
          fill: #64748b;
          user-select: none;
        }
        :global(.home-chart-legend) {
          font-size: 11.5px;
        }
        @media (max-width: 768px) {
          :global(.home-chart-legend) {
            font-size: 12px !important;
          }
          :global(.home-chart-axis-label) {
            font-size: 11px !important;
          }
        }
      `}</style>
    </div>
  );
}

// Compute At A Glance metrics + multi-year sparklines
function computeGlanceMetrics({
  glanceTimeline,
  performanceData,
  chartData,
  activeMonthData,
  monthPeriod,
  currencySymbol = "£",
  thousandsSeparator = ",",
}) {
  const parseNum = (val) => {
    if (typeof val === "number" && !isNaN(val)) return val;
    if (!val) return 0;
    const s = String(val).trim();
    if (s.includes("%")) {
      const clean = s.replace(/[%\s]/g, "").replace(",", ".");
      const n = parseFloat(clean);
      return isNaN(n) ? 0 : n;
    }
    return parseMoney(s, thousandsSeparator);
  };

  const resolveMarginFromRow = (margRow, m, profit, rev) => {
    const rawMath = margRow?.monthlyMath?.[m];
    const dispVal = margRow?.monthlyValues?.[m];
    if (typeof rawMath === "number" && Number.isFinite(rawMath)) {
      const dispStr = String(dispVal ?? "").trim();
      const dispNum = parseNum(dispStr);
      if (Math.abs(rawMath) > 1 && dispStr !== "" && Math.abs(rawMath - dispNum) < 1) {
        return rawMath / 100;
      }
      return rawMath;
    }
    if (dispVal) {
      const p = parseNum(dispVal);
      return String(dispVal).includes("%") || Math.abs(p) > 1 ? p / 100 : p;
    }
    return rev ? profit / rev : 0;
  };

  // Flatten years into a continuous timeline starting from Year 0 Month 0
  // Prefer payload.glanceTimeline (embedded in home payload) so deltas & sparklines render in Stage 1
  const timeline = [];
  if (Array.isArray(glanceTimeline) && glanceTimeline.length > 0) {
    glanceTimeline.forEach((p) => {
      const d =
        typeof p.year === "number" && typeof p.month0 === "number"
          ? new Date(p.year, p.month0, 1)
          : DeepDiveEngine.parseHeaderDate(p.monthStr);
      timeline.push({
        yIdx: p.yIdx ?? 0,
        mIdx: p.mIdx ?? 0,
        monthStr: p.monthStr || "",
        date: d,
        rev: typeof p.rev === "number" ? p.rev : 0,
        gp: typeof p.gp === "number" ? p.gp : 0,
        op: typeof p.op === "number" ? p.op : 0,
        gpMargin: typeof p.gpMargin === "number" ? p.gpMargin : 0,
        opMargin: typeof p.opMargin === "number" ? p.opMargin : 0,
      });
    });
  } else if (performanceData?.years && performanceData.years.length > 0) {
    performanceData.years.forEach((yr, yIdx) => {
      const months = yr.headerMonths || [];
      const revRow =
        yr.rows?.find((r) => /total revenue|total income/i.test(r.label)) ||
        yr.rows?.find((r) => /^revenue|^income/i.test(r.label));
      const gpRow = yr.rows?.find((r) => /gross profit/i.test(r.label) && !/margin|%/i.test(r.label));
      const opRow = yr.rows?.find((r) => /operating profit/i.test(r.label) && !/margin|%/i.test(r.label));
      const gpMargRow = yr.rows?.find((r) => /gross profit margin|gross profit %/i.test(r.label));
      const opMargRow = yr.rows?.find((r) => /operating profit %|operating profit margin/i.test(r.label));

      for (let m = 0; m < months.length; m++) {
        const mStr = months[m];
        const d = DeepDiveEngine.parseHeaderDate(mStr);
        const rev =
          typeof revRow?.monthlyMath?.[m] === "number"
            ? revRow.monthlyMath[m]
            : parseNum(revRow?.monthlyValues?.[m]);
        const gp =
          typeof gpRow?.monthlyMath?.[m] === "number"
            ? gpRow.monthlyMath[m]
            : parseNum(gpRow?.monthlyValues?.[m]);
        const op =
          typeof opRow?.monthlyMath?.[m] === "number"
            ? opRow.monthlyMath[m]
            : parseNum(opRow?.monthlyValues?.[m]);

        const gpMargin = resolveMarginFromRow(gpMargRow, m, gp, rev);
        const opMargin = resolveMarginFromRow(opMargRow, m, op, rev);

        timeline.push({
          yIdx,
          mIdx: m,
          monthStr: mStr,
          date: d,
          rev,
          gp,
          op,
          gpMargin,
          opMargin,
        });
      }
    });
  }

  // Fallback to chartData if performanceData is not loaded
  if (timeline.length === 0 && chartData?.months && chartData.months.length > 0) {
    chartData.months.forEach((mStr, idx) => {
      const rev = chartData.revenue?.[idx] || 0;
      const gp = chartData.grossProfit?.[idx] || 0;
      const op = chartData.operatingProfit?.[idx] || 0;
      const d = DeepDiveEngine.parseHeaderDate(mStr);
      timeline.push({
        yIdx: 0,
        mIdx: idx,
        monthStr: mStr,
        date: d,
        rev,
        gp,
        op,
        gpMargin: rev ? gp / rev : 0,
        opMargin: rev ? op / rev : 0,
      });
    });
  }

  // Identify target index in timeline corresponding to monthPeriod
  let targetIdx = -1;
  const targetDate = DeepDiveEngine.parseHeaderDate(monthPeriod);
  if (targetDate && timeline.length > 0) {
    targetIdx = timeline.findIndex(
      (p) =>
        p.date &&
        p.date.getFullYear() === targetDate.getFullYear() &&
        p.date.getMonth() === targetDate.getMonth()
    );
  }

  if (targetIdx === -1 && monthPeriod && timeline.length > 0) {
    const cleanPeriod = monthPeriod.toLowerCase().replace(/\s+/g, "");
    targetIdx = timeline.findIndex(
      (p) => p.monthStr && p.monthStr.toLowerCase().replace(/\s+/g, "").includes(cleanPeriod)
    );
  }

  if (targetIdx === -1 && timeline.length > 0) {
    const baseYear = performanceData?.currentYearIdx !== undefined ? performanceData.currentYearIdx : 1;
    const mIdx = monthPeriod ? ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].findIndex((m) => monthPeriod.toLowerCase().includes(m)) : 0;
    const candidateIdx = baseYear * 12 + Math.max(0, mIdx);
    targetIdx = Math.min(Math.max(0, candidateIdx), timeline.length - 1);
  }

  if (targetIdx === -1) {
    targetIdx = Math.max(0, timeline.length - 1);
  }

  const currentPoint = timeline[targetIdx] || { rev: 0, gp: 0, op: 0, gpMargin: 0, opMargin: 0 };
  const prevMonthPoint = targetIdx > 0 ? timeline[targetIdx - 1] : null;
  const prevYearPoint = targetIdx >= 12 ? timeline[targetIdx - 12] : null;

  // Multi-year sparkline series up to current viewed month
  // Trim leading months where revenue is zero so ALL charts start at the first month with non-zero revenue
  const fullSlice = timeline.slice(0, targetIdx + 1);
  const firstNonZeroRevIdx = fullSlice.findIndex((p) => {
    const rev = typeof p.rev === "number" ? p.rev : parseMoney(p.rev || 0, thousandsSeparator);
    return Math.abs(rev) > 0;
  });
  const startIdx = firstNonZeroRevIdx !== -1 ? firstNonZeroRevIdx : 0;
  const sparklineSlice = fullSlice.slice(startIdx);

  const revSeries = sparklineSlice.map((p) => p.rev);
  const gpSeries = sparklineSlice.map((p) => p.gp);
  const opSeries = sparklineSlice.map((p) => p.op);
  const gpMarginSeries = sparklineSlice.map((p) => p.gpMargin * 100);
  const opMarginSeries = sparklineSlice.map((p) => p.opMargin * 100);

  // Read active month display values from table rows
  const tableRows = activeMonthData?.tableRows || activeMonthData?.rows || [];
  const findRow = (matcher) => {
    const found = tableRows.find((r) => r.label && matcher(String(r.label).toLowerCase().trim()));
    return found ? String(found.value || "").trim() : "";
  };

  const formatGlanceVal = (val, fallbackNum) => {
    if (val && String(val).trim()) {
      return formatCurrencyString(val, 0, currencySymbol, thousandsSeparator);
    }
    return formatMoney(fallbackNum, 0, currencySymbol, thousandsSeparator);
  };

  const revDisplay = formatGlanceVal(
    findRow((l) => l === "total revenue" || l === "total income") ||
    findRow((l) => l.startsWith("revenue") || l.startsWith("income")),
    currentPoint.rev
  );

  const gpDisplay = formatGlanceVal(
    findRow((l) => l === "gross profit"),
    currentPoint.gp
  );

  const gpMarginDisplay =
    findRow((l) => l.includes("gross profit margin") || l.includes("gross profit %")) ||
    `${Math.round(currentPoint.gpMargin * 100)}%`;

  const opDisplay = formatGlanceVal(
    findRow((l) => l === "operating profit"),
    currentPoint.op
  );

  const opMarginDisplay =
    findRow((l) => l.includes("operating profit %") || l.includes("operating profit margin")) ||
    `${Math.round(currentPoint.opMargin * 100)}%`;

  const calcDelta = (curr, prev) => {
    if (prev === null || prev === undefined || prev === 0) return null;
    return ((curr - prev) / Math.abs(prev)) * 100;
  };

  return {
    revDisplay,
    gpDisplay,
    gpMarginDisplay,
    opDisplay,
    opMarginDisplay,
    currentPoint,
    prevMonthPoint,
    prevYearPoint,
    revMoM: prevMonthPoint ? calcDelta(currentPoint.rev, prevMonthPoint.rev) : null,
    revYoY: prevYearPoint ? calcDelta(currentPoint.rev, prevYearPoint.rev) : null,
    gpMoM: prevMonthPoint ? calcDelta(currentPoint.gp, prevMonthPoint.gp) : null,
    gpYoY: prevYearPoint ? calcDelta(currentPoint.gp, prevYearPoint.gp) : null,
    opMoM: prevMonthPoint ? calcDelta(currentPoint.op, prevMonthPoint.op) : null,
    opYoY: prevYearPoint ? calcDelta(currentPoint.op, prevYearPoint.op) : null,
    revSeries,
    gpSeries,
    opSeries,
    gpMarginSeries,
    opMarginSeries,
  };
}
