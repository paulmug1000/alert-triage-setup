import React, { useState, useMemo, useRef, useEffect } from "react";
import Spinner from "../Spinner";
import { PerformanceSkeleton } from "../Skeleton";
import DeepDivePopover from "./DeepDivePopover";
import PortalErrorCard from "./PortalErrorCard";
import BelowOperatingProfitToggle, {
  POST_TAX_PROFIT_BAR_BG,
  POST_TAX_PROFIT_ACCENT,
} from "./BelowOperatingProfitToggle";
import { buildCorpTaxDeepDiveData, calcSignedMarginValue } from "../../utils/corpTaxCalcHelper";
import { getMarginThresholdStyle } from "../../utils/marginThresholds";
import { getDeepDiveType, buildDeepDiveData, DeepDiveEngine, formatMoney as universalFormatMoney, parseMoney, formatCurrencyString, isNBToFindLabel, hasNBToFindInPerformance } from "../../services/deepDiveHelper";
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
import PerformanceTrajectoryChartRow from "./PerformanceTrajectoryChartRow";
import PerformanceKpiCard from "./PerformanceKpiCard";
import { computePerformanceYtdKpis } from "../../utils/performanceKpisHelper";
import { downloadCsv } from "../../utils/helpers";
import PulseNoteTrigger from "./PulseNoteTrigger";
import PulseCompareTrigger, { CompareSelectionBadge, getCompareCellOverlayStyle } from "./PulseCompareTrigger";
import { usePulseCompareOptional } from "../../contexts/PulseCompareContext";
import {
  createFigureSnapshot,
  buildCompositeRowDeepDiveData,
  normalizeComparisonMetric,
} from "../../services/figureComparisonHelper";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { buildScreenNoteKey } from "../../utils/pulseNotesKeys";
import {
  readPortalSearchParams,
  syncPortalViewParams,
  formatFyParam,
  findFyIndexByParam,
  formatMonthParam,
  findMonthIndexByParam,
  parseMonthLabelToYm,
} from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";
import {
  useIsomorphicLayoutEffect,
  formatConciseMobileFinLabel,
} from "../../hooks/useMobilePortrait";

function renderResponsiveFinLabel(label) {
  const concise = formatConciseMobileFinLabel(label);
  if (!concise || concise === label) return label;
  return (
    <>
      <span className="perf-lbl-desktop">{label}</span>
      <span className="perf-lbl-mobile">{concise}</span>
    </>
  );
}
import { PortalHeaderMobileOverflow } from "./PortalMobileDrawer";

export default function PerformanceYTDView({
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
}) {
  const expansionsEnabled = Boolean(
    showExpansionBreakdowns &&
      data?.showExpansionBreakdowns !== false &&
      keyData?.showExpansionBreakdowns !== false
  );
  const years = useMemo(() => data?.years || [], [data?.years]);
  const [selectedYearIdx, setSelectedYearIdx] = useState(null);
  const [activePopover, setActivePopover] = useState(null);
  const [expandedRows, setExpandedRows] = useState({});
  const [expandedSubNodes, setExpandedSubNodes] = useState({});
  const [showBelowOpProfit, setShowBelowOpProfit] = useState(false);
  const { openNotes, getEntitySummary } = usePulseNotes();
  const compareApi = usePulseCompareOptional();
  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const dataReady = years.length > 0;

  useEffect(() => {
    if (activePopover?.isOpen && activePopover._clickParams && keyData) {
      const p = activePopover._clickParams;
      if (p.isComposite && p.compareSnapshot) {
        const ddData = buildCompositeRowDeepDiveData({
          metricKey: p.metricKey,
          rowLabel: p.rowLabel,
          periodLabel: p.periodLabel,
          cellVal: p.val,
          subLines: p.compareSnapshot.subLines,
          keyData,
          yearIndex: p.activeYearIdx,
          monthIndex: p.mIdx === -1 ? 0 : p.mIdx,
          targetDate: p.targetDate,
          aggregateCount: p.isYTDTotal ? p.displayedMonthsCount : 1,
          isIncomeMode: p.isIncomeMode,
          isSenior,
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
        cellValue: p.val,
        yearIndex: p.activeYearIdx,
        targetDate: p.targetDate,
        aggregateCount: p.isYTDTotal ? p.displayedMonthsCount : 1,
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
  const defaultYearIdx = data?.currentYearIdx !== undefined ? data.currentYearIdx : (years.length > 1 ? 1 : 0);
  const activeYearIdx = selectedYearIdx !== null ? Math.min(Math.max(0, selectedYearIdx), Math.max(0, years.length - 1)) : defaultYearIdx;
  const activeYear = years[activeYearIdx];

  const isYear0 = Boolean(
    activeYear?.id === "hist" ||
    activeYear?.id === "year0" ||
    activeYear?.yearIndex === 0 ||
    String(activeYear?.name || "").toLowerCase().includes("historical") ||
    String(activeYear?.name || "").toLowerCase().includes("year 0") ||
    String(activeYear?.fyLabel || "").toLowerCase().includes("year 0") ||
    (activeYearIdx === 0 && (!activeYear?.yearIndex || activeYear.yearIndex === 0) && activeYear?.id !== "year1")
  );

  // Close active popover on year/client switch, but preserve expansion state across FY switches
  useEffect(() => {
    setActivePopover(null);
  }, [activeYearIdx, clientName]);

  useEffect(() => {
    setExpandedRows({});
    setExpandedSubNodes({});
  }, [clientName]);

  const tableScrollRef = useRef(null);
  const chartScrollRef = useRef(null);
  const isSyncingScrollRef = useRef(false);
  const autoScrolledKeyRef = useRef("");

  const handleTableScroll = () => {
    if (typeof window !== "undefined" && window.innerWidth <= 640) return;
    if (isSyncingScrollRef.current) return;
    isSyncingScrollRef.current = true;
    if (chartScrollRef.current && tableScrollRef.current) {
      chartScrollRef.current.scrollLeft = tableScrollRef.current.scrollLeft;
    }
    isSyncingScrollRef.current = false;
  };

  const handleChartScroll = () => {
    if (typeof window !== "undefined" && window.innerWidth <= 640) return;
    if (isSyncingScrollRef.current) return;
    isSyncingScrollRef.current = true;
    if (tableScrollRef.current && chartScrollRef.current) {
      tableScrollRef.current.scrollLeft = chartScrollRef.current.scrollLeft;
    }
    isSyncingScrollRef.current = false;
  };

  // Determine previous calendar month cutoff
  const defaultMonthCutoff = useMemo(() => {
    if (!activeYear || !activeYear.headerMonths) return 6;
    const now = new Date();
    const currMonthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    let prevCalMonthIdx = -1;
    for (let i = 0; i < activeYear.headerMonths.length; i++) {
      const match = String(activeYear.headerMonths[i]).trim().match(/^([a-zA-Z]{3})[\s\-](\d{2,4})$/);
      if (match) {
        const monthsMap = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
        const m = monthsMap[match[1].toLowerCase()];
        let yr = parseInt(match[2], 10);
        if (yr < 100) yr += 2000;
        const d = new Date(yr, m, 1);
        if (d.getTime() < currMonthStart) {
          prevCalMonthIdx = i;
        }
      }
    }
    if (prevCalMonthIdx !== -1) {
      return prevCalMonthIdx + 1; // 1-based count of months up to and including prev calendar month
    }
    return 1;
  }, [activeYear]);

  const [userEndMonthIdx, setUserEndMonthIdx] = useState(null);
  const currencySymbol = propCurrencySymbol || keyData?.currencySymbol || "£";
  const thousandsSeparator = propThousandsSeparator || keyData?.thousandsSeparator || ",";

  const rawEndMonthIdx = userEndMonthIdx !== null ? userEndMonthIdx : defaultMonthCutoff;
  const maxMonthCount = activeYear?.headerMonths?.length || 12;
  const endMonthIdx = Math.min(Math.max(1, rawEndMonthIdx), maxMonthCount);
  const displayedMonthCount = Math.min(endMonthIdx, activeYear?.headerMonths?.length || 0);
  const ytdVisibleCols = displayedMonthCount <= 1 ? 2 : 3;

  useEffect(() => {
    if (!dataReady || urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    const rawFy = sp.get("fy");
    const rawEndMonth = sp.get("endMonth");
    const fyLabelsList = years.map((y) => y?.fyLabel || y?.displayTitle || "");
    let matchedYearIdx = rawFy ? findFyIndexByParam(fyLabelsList, rawFy) : -1;

    if (matchedYearIdx === -1 && rawEndMonth) {
      const targetYm = parseMonthLabelToYm(rawEndMonth);
      if (targetYm) {
        matchedYearIdx = years.findIndex((y) => findMonthIndexByParam(y?.headerMonths, targetYm) !== -1);
      }
    }

    const effectiveYearIdx =
      matchedYearIdx >= 0
        ? matchedYearIdx
        : Math.min(Math.max(0, defaultYearIdx), Math.max(0, years.length - 1));

    if (matchedYearIdx >= 0) {
      setSelectedYearIdx(matchedYearIdx);
    } else if (popstateTick > 0 && !rawFy) {
      setSelectedYearIdx(null);
    }

    if (rawEndMonth) {
      const targetMonths = years[effectiveYearIdx]?.headerMonths || [];
      const mIdx = findMonthIndexByParam(targetMonths, rawEndMonth);
      if (mIdx >= 0) {
        setUserEndMonthIdx(mIdx + 1);
      }
    } else if (popstateTick > 0) {
      setUserEndMonthIdx(null);
    }

    setUrlHydratedKey(hydrateKey);
  }, [dataReady, urlHydratedKey, hydrateKey, popstateTick, years, defaultYearIdx]);

  useEffect(() => {
    if (!dataReady || urlHydratedKey !== hydrateKey) return;
    syncPortalViewParams("ytd", {
      fy: formatFyParam(activeYear?.fyLabel || activeYear?.displayTitle || ""),
      endMonth: formatMonthParam(activeYear?.headerMonths, endMonthIdx - 1),
    });
  }, [dataReady, urlHydratedKey, hydrateKey, activeYear, endMonthIdx]);

  useIsomorphicLayoutEffect(() => {
    if (typeof window === "undefined" || window.innerWidth > 640) return;
    if (!tableScrollRef.current) return;
    const len = Math.min(endMonthIdx, activeYear?.headerMonths?.length || 0);
    if (len <= 0) return;
    const scrollKey = `${clientName || ""}::${activeYearIdx}::${endMonthIdx}`;
    if (autoScrolledKeyRef.current === scrollKey) return;
    autoScrolledKeyRef.current = scrollKey;
    const targetLeft =
      len >= 2
        ? Math.max(0, tableScrollRef.current.scrollWidth - tableScrollRef.current.clientWidth)
        : 0;
    isSyncingScrollRef.current = true;
    if (tableScrollRef.current) tableScrollRef.current.scrollLeft = targetLeft;
    if (chartScrollRef.current) chartScrollRef.current.scrollLeft = 0;
    isSyncingScrollRef.current = false;
  }, [clientName, activeYearIdx, endMonthIdx, activeYear?.headerMonths?.length]);

  // Parse numerical money string (e.g. "£45,270", "€45.270,50" -> 45270.5)
  const parseNum = (val) => {
    if (typeof val === "number") return val;
    if (!val) return 0;
    const str = String(val).trim();
    if (str.includes("%")) {
      const clean = str.replace(/%/g, "").replace(",", ".").trim();
      return (parseFloat(clean) || 0) / 100;
    }
    return parseMoney(val, thousandsSeparator);
  };

  const formatMoney = (val) => {
    return universalFormatMoney(val, 0, currencySymbol, thousandsSeparator);
  };

  const formatPct = (val) => {
    if (!val || isNaN(val) || Math.abs(val) > 10) return "0%";
    return `${Math.round(val * 100)}%`;
  };

  // Margin threshold badge styling (shared helper)
  const getMarginBadgeStyle = (label, valStr) => {
    return getMarginThresholdStyle(label, valStr, data?.thresholds || []);
  };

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
    if (["income", "revenue", "costs of sale", "cost of sales", "overheads"].includes(l)) {
      return { bg: "#ffffff", color: "#0047AB", bold: true, isHeader: true };
    }
    if (l.includes("gross profit margin") || l.includes("gross profit %")) {
      return { bg: "#ffffff", color: "#0047AB", bold: false, isMajor: false, isMarginRow: true, accentBar: "#e69138" };
    }
    if (l.includes("overheads as %") || l.includes("overheads %")) {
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

  if (error && !data) {
    return <PortalErrorCard title="Unable to load YTD performance" error={error} onRetry={onRefresh} />;
  }

  if (!activeYear) {
    if (isLoading || !data) {
      return <PerformanceSkeleton isYtd={true} showKpis={showKpis} />;
    }
    return (
      <div style={{ background: "#ffffff", borderRadius: "8px", padding: "4rem", textAlign: "center" }}>
        <p style={{ color: "#64748b" }}>No YTD data available.</p>
      </div>
    );
  }

  // Active month range: index 0 to endMonthIdx - 1
  const displayedMonths = activeYear.headerMonths ? activeYear.headerMonths.slice(0, endMonthIdx) : [];
  const cutoffLabel = displayedMonths[displayedMonths.length - 1] || "Current";
  const showNBToFind = hasNBToFindInPerformance(data) !== false;

  // Calculate YTD row totals
  const ytdRows = (activeYear.rows || []).map((row) => {
    const label = String(row.label || "");
    const lowerLabel = label.toLowerCase();
    const isPct = label.includes("%") || lowerLabel.includes("ratio") || lowerLabel.includes("margin");
    const monthVals = (row.monthlyValues || []).slice(0, endMonthIdx);

    let ytdTotalVal = 0;
    if (!isPct) {
      ytdTotalVal = monthVals.reduce((acc, v, mIdx) => {
        const rawM = row.monthlyMath?.[mIdx];
        if (typeof rawM === "number" && Number.isFinite(rawM)) return acc + rawM;
        return acc + parseNum(v);
      }, 0);
    }

    return {
      ...row,
      monthVals,
      ytdTotalVal,
      isPct,
    };
  });

  // Precise row finder matching exact label or prefix in priority order
  const findYtdRow = (pArr) => {
    for (const prefix of pArr) {
      const target = prefix.toLowerCase().trim();
      const exact = ytdRows.find((r) => String(r.label || "").toLowerCase().trim() === target);
      if (exact) return exact;
      const starts = ytdRows.find((r) => {
        const l = String(r.label || "").toLowerCase().trim();
        if (target === "income" || target === "revenue" || target === "turnover") {
          if (l.includes("confirmed") || l.includes("pipeline")) return false;
        }
        return l.startsWith(target);
      });
      if (starts) return starts;
    }
    return null;
  };

  const ytdRevRow =
    ytdRows.find((r) => {
      const l = String(r.label || "").toLowerCase().trim();
      return l === "total income" || l === "total revenue" || l === "total turnover";
    }) ||
    ytdRows.find((r) => {
      const l = String(r.label || "").toLowerCase().trim();
      return l.startsWith("total income") || l.startsWith("total revenue") || l.startsWith("total turnover");
    }) ||
    ytdRows.find((r) => {
      const l = String(r.label || "").toLowerCase().trim();
      return (l === "revenue" || l === "income" || l === "turnover") && !l.includes("confirmed") && !l.includes("pipeline");
    }) ||
    findYtdRow(["total income", "total revenue", "total turnover", "revenue", "income"]);
  const ytdGpRow = findYtdRow(["gross profit"]);
  const ytdOverheadsRow = findYtdRow(["total outgoings", "total overheads", "overheads"]);
  const ytdOpRow = findYtdRow(["operating profit"]);
  const ytdStaffDelRow = findYtdRow(["staff costs - delivery", "delivery staff"]);
  const ytdStaffNonDelRow = findYtdRow(["staff costs - non-delivery", "overhead staff"]);

  const ytdRevTotal = (ytdRevRow && ytdRevRow.ytdTotalVal > 0) ? ytdRevRow.ytdTotalVal : 0;
  const ytdGpTotal = ytdGpRow?.ytdTotalVal || 0;
  const ytdOverheadsTotal = ytdOverheadsRow?.ytdTotalVal || 0;
  const ytdOpTotal = ytdOpRow?.ytdTotalVal || 0;
  const ytdStaffTotal = (ytdStaffDelRow?.ytdTotalVal || 0) + (ytdStaffNonDelRow?.ytdTotalVal || 0);

  // Trajectory series extraction
  const chartRevVals = (ytdRevRow?.monthVals || []).map(parseNum);
  const chartGpVals = (ytdGpRow?.monthVals || []).map(parseNum);
  const chartOpVals = (ytdOpRow?.monthVals || []).map(parseNum);

  const isIncomeMode =
    String(keyData?.outgoingsMeta?.mode || "").toLowerCase() === "income" ||
    Boolean(ytdRevRow?.label && String(ytdRevRow.label).toLowerCase().includes("income")) ||
    Boolean(activeYear?.rows?.some((r) => r.label && String(r.label).toLowerCase().includes("confirmed income")));
  const revenueLabel = isIncomeMode ? "Income" : "Revenue";

  const ytdGpMarginPct = ytdRevTotal > 0 ? ytdGpTotal / ytdRevTotal : 0;
  const ytdOverheadsPct = ytdRevTotal > 0 ? ytdOverheadsTotal / ytdRevTotal : 0;
  const ytdOpMarginPct = ytdRevTotal > 0 ? ytdOpTotal / ytdRevTotal : 0;
  const ytdStaffRatioPct = ytdRevTotal > 0 ? ytdStaffTotal / ytdRevTotal : 0;

  const ytdKpis = showKpis
    ? computePerformanceYtdKpis({
        years,
        activeYearIdx,
        endMonthIdx,
        data,
        keyData,
        thresholds: data?.thresholds || [],
        currencySymbol,
        thousandsSeparator,
      })
    : null;

  const COMPOSITE_METRIC_KEYS = new Set([
    "total_revenue",
    "total_cos",
    "gross_profit",
    "total_overheads",
    "op_profit",
  ]);

  const buildYtdCellCompareSnapshot = (row, mIdx, customPeriodLabel = "") => {
    if (!row || !row.label) return null;
    const lbl = String(row.label).trim();
    if (isYtdRowRedacted(row)) return null;
    const norm = normalizeComparisonMetric(lbl);
    if (mIdx >= 0 && row.monthVals?.[mIdx] === "—") return null;

    const firstMonthStr = displayedMonths?.[0] || activeYear?.headerMonths?.[0] || "Apr 25";
    const fyStartDate = DeepDiveEngine.parseHeaderDate(firstMonthStr) || new Date(2025, 3, 1);
    const mStr = mIdx === -1 ? firstMonthStr : displayedMonths?.[mIdx];
    const targetDate = mStr
      ? DeepDiveEngine.parseHeaderDate(mStr) || new Date(fyStartDate.getFullYear(), fyStartDate.getMonth() + Math.max(0, mIdx), 1)
      : fyStartDate;

    const readValAt = (r) => {
      if (!r) return 0;
      if (mIdx === -1) {
        const l2 = String(r.label || "").trim().toLowerCase();
        if (r.isPct || l2.includes("%") || l2.includes("ratio")) {
          if (l2.includes("gross profit margin")) return ytdGpMarginPct * 100;
          if (l2.includes("overheads as %")) return ytdOverheadsPct * 100;
          if (l2.includes("operating profit %")) return ytdOpMarginPct * 100;
          if (l2.includes("staff ratio") || l2.includes("staff costs to")) return ytdStaffRatioPct * 100;
        }
        return r.ytdTotalVal || 0;
      }
      return getYtdMonthMathVal(r, mIdx);
    };

    const rawVal = readValAt(row);
    const statuses = (activeYear?.statusValues || activeYear?.monthStatuses || []).slice(0, displayedMonths.length);
    let periodStatus = "forecast";
    if (mIdx === -1) {
      const actCount = statuses.filter((s) => String(s || "").toLowerCase() === "actual").length;
      periodStatus = actCount === statuses.length && statuses.length > 0 ? "actual" : actCount > 0 ? "mixed" : "forecast";
    } else {
      periodStatus = String(statuses[mIdx] || "").toLowerCase() === "actual" ? "actual" : "forecast";
    }

    const dispVal = mIdx === -1
      ? getYtdRowDisplay(row)
      : row.monthVals?.[mIdx] === "—"
        ? ""
        : formatCurrencyString(row.monthVals?.[mIdx], null, currencySymbol, thousandsSeparator);

    const periodLabel = customPeriodLabel || (mIdx === -1 ? `YTD through ${cutoffLabel}` : displayedMonths[mIdx] || `Month ${mIdx + 1}`);
    const periodKey = `${activeYear?.fyLabel || activeYearIdx}::${mIdx === -1 ? `ytd_${displayedMonths.length}` : `m_${mIdx}`}`;

    let numeratorVal = null;
    let denominatorVal = null;
    if (norm.valueKind === "percent" && ytdRevRow) {
      denominatorVal = readValAt(ytdRevRow);
      if (norm.metricKey === "gp_margin") numeratorVal = readValAt(ytdGpRow);
      else if (norm.metricKey === "op_margin") numeratorVal = readValAt(ytdOpRow);
      else if (norm.metricKey === "overheads_pct") numeratorVal = readValAt(ytdOverheadsRow);
    }

    return createFigureSnapshot({
      sourceType: mIdx === -1 ? "performance_ytd" : "performance_fy",
      sourceBadge: mIdx === -1 ? "YTD" : "Performance",
      label: lbl,
      fyLabel: activeYear?.fyLabel || activeYear?.displayTitle || "",
      periodLabel,
      periodKey,
      rawValue: rawVal,
      displayValue: dispVal,
      periodStatus,
      yearIdx: isYear0 ? 0 : activeYearIdx,
      monthIdx: mIdx === -1 ? 0 : mIdx,
      spanCount: mIdx === -1 ? (displayedMonths?.length || 1) : 1,
      currencySymbol,
      thousandsSeparator,
      isSenior,
      isIncomeMode,
      numeratorVal,
      denominatorVal,
      rowsForComposite: ytdRows,
      readCompositeRowValue: readValAt,
      keyData: isYear0 ? null : keyData,
      targetDate,
      rehydrateSpec: {
        isIncomeMode,
        targetDateMs: targetDate ? targetDate.getTime() : null,
      },
    });
  };

  const buildYtdSubCompareSnapshot = (parentLabel, node, mIdx, rawVal, periodLabel) => {
    if (!node || !parentLabel) return null;
    const parentNorm = normalizeComparisonMetric(parentLabel);
    const statuses = (activeYear?.statusValues || activeYear?.monthStatuses || []).slice(0, displayedMonths.length);
    const periodStatus =
      mIdx === -1
        ? statuses.every((s) => String(s || "").toLowerCase() === "actual")
          ? "actual"
          : "mixed"
        : String(statuses[mIdx] || "").toLowerCase() === "actual"
          ? "actual"
          : "forecast";

    return createFigureSnapshot({
      sourceType: mIdx === -1 ? "performance_ytd" : "performance_fy",
      sourceBadge: mIdx === -1 ? "YTD" : "Performance",
      label: node.label,
      isExpandedSub: true,
      parentMetricKey: parentNorm.metricKey,
      subClient: node.clientLabel || "",
      subStaffKind: node.staffKind || "",
      fyLabel: activeYear?.fyLabel || activeYear?.displayTitle || "",
      periodLabel,
      periodKey: `${activeYear?.fyLabel || activeYearIdx}::${mIdx === -1 ? `ytd_${displayedMonths.length}` : `m_${mIdx}`}`,
      rawValue: rawVal,
      periodStatus,
      yearIdx: isYear0 ? 0 : activeYearIdx,
      monthIdx: mIdx === -1 ? 0 : mIdx,
      spanCount: mIdx === -1 ? (displayedMonths?.length || 1) : 1,
      currencySymbol,
      thousandsSeparator,
      isSenior,
      isIncomeMode,
    });
  };

  const handleCellClick = (e, rowLabel, val, mIdx, periodLabel, rowObj = null) => {
    const targetRow = rowObj || ytdRows.find((r) => String(r.label || "").trim() === String(rowLabel || "").trim());
    if (compareApi?.shouldInterceptCellClick(e) && targetRow) {
      e.stopPropagation();
      const snap = buildYtdCellCompareSnapshot(targetRow, mIdx, periodLabel);
      if (snap) compareApi.toggleFigure(snap);
      return;
    }

    if (isYear0) return;
    const isNoGpForClick = Boolean(activeYear?.rows?.some((r) => String(r?.label || "").toLowerCase().trim() === "total outgoings"));
    const ddType = getDeepDiveType(rowLabel, { isNoGrossProfitMode: isNoGpForClick });
    const norm = normalizeComparisonMetric(rowLabel);
    const isComposite = COMPOSITE_METRIC_KEYS.has(norm.metricKey);
    if ((!ddType && !isComposite) || !val || val === "—" || val === "" || Math.abs(parseMoney(val, thousandsSeparator)) < 0.001) return;

    const rect = e.currentTarget.getBoundingClientRect();
    const isYTDTotal = mIdx === -1;
    const firstMonthStr = displayedMonths?.[0] || activeYear?.headerMonths?.[0] || "Apr 25";
    const fyStartDate = DeepDiveEngine.parseHeaderDate(firstMonthStr) || new Date(2025, 3, 1);

    let targetDate = null;
    if (isYTDTotal) {
      targetDate = fyStartDate;
    } else {
      const monthStr = displayedMonths?.[mIdx];
      targetDate = monthStr ? DeepDiveEngine.parseHeaderDate(monthStr) : null;
      if (!targetDate) {
        targetDate = new Date(fyStartDate.getFullYear(), fyStartDate.getMonth() + mIdx, 1);
      }
    }

    const isDataLoading = !keyData || isLoading;
    const compareSnapshot = targetRow ? buildYtdCellCompareSnapshot(targetRow, mIdx, periodLabel) : null;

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
        monthIndex: isYTDTotal ? 0 : mIdx,
        targetDate,
        aggregateCount: isYTDTotal ? (displayedMonths?.length || 12) : 1,
        isIncomeMode,
        isSenior,
      });
    } else {
      ddData = buildDeepDiveData({
        ddType,
        periodLabel,
        monthIndex: mIdx,
        cellValue: val,
        yearIndex: activeYearIdx,
        targetDate,
        aggregateCount: isYTDTotal ? (displayedMonths?.length || 12) : 1,
        keyData,
        isIncomeMode,
        isRestricted: isSenior,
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
      _clickParams: { ddType, periodLabel, mIdx, val, activeYearIdx, targetDate, isYTDTotal, displayedMonthsCount: displayedMonths?.length || 12, isIncomeMode, rect, isComposite, metricKey: norm.metricKey, rowLabel, compareSnapshot },
    });
  };

  const handleCorpTaxCellClick = (e, taxKind, mIdx, periodLabel) => {
    const bop = activeYear?.belowOperatingProfit;
    if (!bop) return;
    const ddData = buildCorpTaxDeepDiveData({
      bop,
      monthIndex: mIdx,
      ytdLimit: displayedMonths.length,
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


  const getYtdRowDisplay = (r, { forCsv = false } = {}) => {
    const isAllRedacted =
      Array.isArray(r?.monthVals) &&
      r.monthVals.length > 0 &&
      r.monthVals.every((v) => v === "—");
    if (isAllRedacted) return "—";
    const lbl = String(r?.label || "").trim().toLowerCase();
    if (r?.isPct) {
      if (lbl.includes("gross profit margin")) return formatPct(ytdGpMarginPct);
      if (lbl.includes("overheads as %") || lbl.includes("outgoings as %") || lbl.includes("outgoings %")) return formatPct(ytdOverheadsPct);
      if (lbl.includes("operating profit %")) return formatPct(ytdOpMarginPct);
      if (lbl.includes("staff ratio") || lbl.includes("staff costs to")) return formatPct(ytdStaffRatioPct);
      return r.monthVals?.[r.monthVals.length - 1] || "";
    }
    if (forCsv) {
      return formatMoney(r.ytdTotalVal);
    }
    return formatMoney(r.ytdTotalVal);
  };

  const directCostsMode =
    String(
      keyData?.outgoingsMeta?.directCostsMode ||
      keyData?.directCostsMode ||
      data?.directCostsMode ||
      ""
    ).trim() === "Pass-through" || isIncomeMode
      ? "Pass-through"
      : "Contractors";

  const isNoGrossProfitMode = Boolean(
    activeYear?.rows?.some((r) => String(r?.label || "").toLowerCase().trim() === "total outgoings")
  );

  const isYtdRowRedacted = (r) =>
    Boolean(
      Array.isArray(r?.monthVals) &&
      r.monthVals.length > 0 &&
      r.monthVals.every((v) => v === "—")
    );

  const getYtdMonthMathVal = (r, mIdx) => {
    if (!r) return 0;
    const rawM = r.monthlyMath?.[mIdx];
    if (typeof rawM === "number" && Number.isFinite(rawM)) return rawM;
    return parseNum(r.monthVals?.[mIdx]);
  };

  const nbYtdRow = ytdRows.find((r) => isNBToFindLabel(r?.label));
  const nbYtdMonthlyNums = displayedMonths.map((_, mIdx) => getYtdMonthMathVal(nbYtdRow, mIdx));

  const getYtdRowExpNodes = (r, expType, expRowKey) => {
    if (!keyData || isYear0 || !expType) return [];
    const parentMonthly = displayedMonths.map((_, mIdx) => getYtdMonthMathVal(r, mIdx));
    const parentTotal = parentMonthly.reduce((s, v) => s + (Number(v) || 0), 0);
    const buildForGroupBy = (dimId) =>
      buildPerformanceExpansionNodes({
        expType,
        groupBy: dimId,
        headerMonths: displayedMonths,
        parentMonthlyValues: parentMonthly,
        parentTotalValue: parentTotal,
        yearIdx: activeYearIdx,
        keyData,
        isIncomeMode,
        directCostsMode,
        isRestricted: isSenior,
        nbMonthlyValues: expType === "totalRev" ? nbYtdMonthlyNums : null,
      });

    if (isGroupingExpansionType(expType)) {
      const jobsScope = expType === "confRev" ? "confirmed" : expType === "pipeRev" ? "pipeline" : "all";
      const dims = getAvailableGroupDimensions(keyData, {
        includeLikelihoodOption: expType === "pipeRev",
        jobsScope,
      });
      return buildDimensionFolderNodes({
        prefix: `ytd:${expRowKey}`,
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
    const fyName = (activeYear.fyLabel || activeYear.displayTitle || "YTD").replace(/[^a-zA-Z0-9_-]/g, "_");
    const dateStr = new Date().toISOString().split("T")[0];

    const header = ["Line item", ...(displayedMonths || []), "YTD total"];
    const rowsData = [];
    ytdRows.forEach((r, rIdx) => {
      if (rIdx < 2) return;
      const lbl = String(r.label || "").trim();
      if (lbl.toLowerCase() === "hide") return;
      if (!showNBToFind && isNBToFindLabel(lbl)) return;
      rowsData.push([
        r.label || "",
        ...r.monthVals.map((v) => (v === "—" ? "" : v || "")),
        getYtdRowDisplay(r, { forCsv: true }),
      ]);
      const rowStyle = getRowStyle(lbl);
      const expType = expansionsEnabled && !isYear0 && !rowStyle.isHeader
        ? getPerformanceRowExpansionType(lbl, {
            isNoGrossProfitMode,
            isRestricted: isSenior,
            isRowRedacted: isYtdRowRedacted(r),
          })
        : null;
      const expRowKey = expType || String(rIdx);
      if (expType && expandedRows[expRowKey]) {
        const nodes = getYtdRowExpNodes(r, expType, expRowKey);
        const subCsvRows = flattenExpandedNodesForCsv(nodes, expandedSubNodes, (node) => {
          const labelCell = `${"  ".repeat(node.depth || 1)}${node.label}${node.subLabel ? ` (${node.subLabel})` : ""}`;
          if (node.isDimensionGroup || node.isDimensionEmpty) {
            return [labelCell, ...Array(displayedMonths.length).fill(""), ""];
          }
          return [
            labelCell,
            ...(node.monthlyValues || []).map((v) =>
              universalFormatMoney(v, 0, currencySymbol, thousandsSeparator)
            ),
            universalFormatMoney(node.totalValue, 0, currencySymbol, thousandsSeparator),
          ];
        });
        rowsData.push(...subCsvRows);
      }
    });

    downloadCsv(`Pulse_Performance_YTD_${fyName}_${dateStr}.csv`, [header, ...rowsData]);
  };

  // Fixed column widths fitting 100% desktop width
  const totalMonths = Math.max(1, displayedMonths.length);
  const monthColPct = (58 / totalMonths).toFixed(2);

  return (
    <div
      className="perf-ytd-view-root"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "1rem",
        width: "100%",
        "--ytd-vis-cols": ytdVisibleCols,
        "--ytd-month-count": Math.max(1, displayedMonthCount),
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
      />

      {/* Action Bar (Top header with Title, Actions & Row 2 Year / Cutoff Controls) */}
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
            YTD performance
          </h2>

          {/* Actions */}
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
              <PulseCompareTrigger variant="toolbar" />
            </span>
            {(() => {
              const fyStr = activeYear?.fyLabel || activeYear?.displayTitle || "Current year";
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
                      entityLabel: `Performance — ${fyStr}`,
                      drawerTitle: "Performance notes",
                      contextMeta: { fyLabel: fyStr, subView: "ytd" },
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
            <PortalHeaderMobileOverflow showCompare={true} onDownloadCsv={handleDownloadCSV} />
          </div>
        </div>
      </div>

      {/* 4 Desktop Summary KPI Cards */}
      {showKpis && ytdKpis?.cards?.length > 0 && (
        <div
          className="perf-kpi-section"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "6px",
            width: "100%",
          }}
        >
          <div
            className="portal-kpi-grid"
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
              gap: "12px",
            }}
          >
            {ytdKpis.cards.map((card) => (
              <PerformanceKpiCard key={card.key} card={card} />
            ))}
          </div>
        </div>
      )}

      <div className="perf-ytd-matrix-scope" style={{ display: "flex", flexDirection: "column", gap: "0.75rem", width: "100%" }}>
      <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", width: "100%" }}>
        {/* Row 2: Year Navigator, Period Badge & Cutoff Month Selector */}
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
          {years.length > 1 ? (
            <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "2px 4px" }}>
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
                {activeYear.fyLabel || activeYear.displayTitle}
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
            <span
              style={{
                padding: "2px 8px",
                borderRadius: "4px",
                fontSize: "var(--pma-text-xs, 11px)",
                fontWeight: 700,
                background: "rgba(0, 71, 171, 0.08)",
                color: "#0047AB",
              }}
            >
              {activeYear.fyLabel || activeYear.displayTitle}
            </span>
          )}
          <span
            className="ytd-period-badge-desktop"
            style={{
              padding: "2px 8px",
              borderRadius: "10px",
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: 700,
              background: "rgba(0, 71, 171, 0.08)",
              color: "#0047AB",
            }}
          >
            Month 1 to {cutoffLabel}
          </span>

          {/* Month Cutoff selector */}
          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#64748b" }}>Through to:</span>
            <select
              value={endMonthIdx}
              onChange={(e) => setUserEndMonthIdx(parseInt(e.target.value, 10))}
              style={selectStyle}
            >
              {(activeYear.headerMonths || []).map((m, idx) => (
                <option key={idx} value={idx + 1}>
                  {m} (M{idx + 1})
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Mobile horizontal scroll hint */}
        <div className="portal-table-scroll-hint">Scroll sideways to view all months →</div>

        {/* YTD Cumulative Table */}
        <div className="ytd-table-outer-box" style={{ position: "relative", width: "fit-content", maxWidth: "100%", display: "flex", flexDirection: "column", alignItems: "stretch" }}>

        <div
          className="fy-table-scroll-wrapper"
          ref={tableScrollRef}
          onScroll={handleTableScroll}
          style={{
            background: "#ffffff",
            borderRadius: "8px",
            boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
            border: "1px solid #e2e8f0",
            overflowX: "auto",
            WebkitOverflowScrolling: "touch",
            width: "fit-content",
            maxWidth: "100%",
          }}
        >
        <table
          className="fy-main-table"
          style={{
            width: "max-content",
            tableLayout: "fixed",
            borderCollapse: "separate",
            borderSpacing: 0,
            fontSize: "var(--pma-text-xs, 12px)",
            fontFamily: "var(--font-pulse-sans)",
          }}
        >
          <colgroup>
            <col className="ytd-col-first" style={{ width: "200px", minWidth: "200px", maxWidth: "200px" }} />
            {displayedMonths.map((_, idx) => (
              <col key={idx} className="ytd-col-month" style={{ width: "82px", minWidth: "82px", maxWidth: "82px" }} />
            ))}
            <col className="ytd-col-total" style={{ width: "96px", minWidth: "96px", maxWidth: "96px" }} />
          </colgroup>
          <thead>
            {/* Header Row: Line item, displayed months, YTD total */}
            <tr style={{ background: "#0047AB", color: "#ffffff" }}>
              <th
                className="ytd-col-first"
                style={{
                  padding: "6px 8px",
                  textAlign: "left",
                  fontWeight: 700,
                  fontSize: "var(--pma-text-xs, 12px)",
                  position: "sticky",
                  left: 0,
                  background: "#0047AB",
                  zIndex: 3,
                  width: "200px",
                  minWidth: "200px",
                }}
              >
                {/* Empty header, NO Line item label */}
              </th>
              {displayedMonths.map((m, idx) => (
                <th
                  key={idx}
                  className="ytd-col-month"
                  style={{
                    padding: "6px 4px",
                    textAlign: "right",
                    fontWeight: 700,
                    fontSize: "var(--pma-text-xs, 11px)",
                    width: "82px",
                    minWidth: "82px",
                  }}
                >
                  {m}
                </th>
              ))}
              <th
                className="ytd-col-total"
                style={{
                  padding: "6px 10px",
                  textAlign: "right",
                  fontWeight: 800,
                  fontSize: "var(--pma-text-xs, 12px)",
                  background: "#0047AB",
                  width: "96px",
                  minWidth: "96px",
                  borderLeft: "1px solid #cbd5e1",
                }}
              >
                YTD total
              </th>
            </tr>

            {/* Status row: Actual / Forecast markers */}
            <tr style={{ background: "#ffffff", borderBottom: "1px solid #cbd5e1", fontSize: "var(--pma-text-2xs, 10.5px)" }}>
              <td
                className="ytd-col-first"
                style={{
                  padding: "3px 8px",
                  position: "sticky",
                  left: 0,
                  background: "#ffffff",
                  zIndex: 3,
                  border: "none",
                }}
              >
                {/* Empty cell, NO Status label */}
              </td>
              {displayedMonths.map((_, idx) => {
                const st = (activeYear.statusValues || activeYear.monthStatuses || [])[idx] || "";
                const raw = String(st).trim();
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
                  border: "none",
                  borderLeft: "1px solid #cbd5e1",
                }}
              />
            </tr>
          </thead>

          <tbody>
            {ytdRows.map((row, rIdx) => {
              if (rIdx < 2) return null;

              const label = String(row.label || "").trim();

              // Detect if this spacer is the gap between Operating Profit % and Staff costs ratio
              let prevLbl = "";
              for (let k = rIdx - 1; k >= 2; k--) {
                if (ytdRows[k]?.label && ytdRows[k].label.toLowerCase() !== "hide") {
                  prevLbl = ytdRows[k].label.toLowerCase();
                  break;
                }
              }
              let nextLbl = "";
              for (let k = rIdx + 1; k < ytdRows.length; k++) {
                if (ytdRows[k]?.label && ytdRows[k].label.toLowerCase() !== "hide") {
                  nextLbl = ytdRows[k].label.toLowerCase();
                  break;
                }
              }
              const isOpToStaffGap =
                (prevLbl.includes("operating profit %") || prevLbl.includes("operating profit margin")) &&
                (nextLbl.includes("staff costs to") || nextLbl.includes("staff ratio"));

              if (label.toLowerCase() === "hide" || (!showNBToFind && isNBToFindLabel(label))) {
                return null;
              }

              if (!label && !row.totalVal) {
                const spacerHeight = isOpToStaffGap ? 18 : 6;
                return (
                  <tr key={rIdx} style={{ height: `${spacerHeight}px`, lineHeight: 0 }}>
                    <td
                      className="ytd-col-first"
                      style={{
                        padding: 0,
                        background: "#ffffff",
                        position: "sticky",
                        left: 0,
                        zIndex: 2,
                        border: "none",
                      }}
                    />
                    {displayedMonths.map((_, mIdx) => {
                      const st = String((activeYear.statusValues || activeYear.monthStatuses || [])[mIdx] || "").trim().toLowerCase();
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
              const isPercentageRow = row.isPct || label.includes("%") || label.toLowerCase().includes("ratio") || label.toLowerCase().includes("margin");
              const isMarginRow = Boolean(rowStyle.isMarginRow);

              // Row height: narrower for KPI margin rows (21px) vs regular (25px) vs major (32px)
              const rowHeight = rowStyle.isMajor ? "32px" : isMarginRow ? "21px" : "25px";
              const fontSize = rowStyle.isMajor ? "13px" : isMarginRow ? "11px" : rowStyle.isHeader ? "11px" : "11.5px";

              // YTD Total formatted string
              const ytdDisplay = getYtdRowDisplay(row);
              const expType = expansionsEnabled && !isYear0 && !rowStyle.isHeader
                ? getPerformanceRowExpansionType(label, {
                    isNoGrossProfitMode,
                    isRestricted: isSenior,
                    isRowRedacted: isYtdRowRedacted(row),
                  })
                : null;
              const expRowKey = expType || String(rIdx);
              const isRowExpanded = Boolean(expType && expandedRows[expRowKey]);
              const toggleYtdRow = () => {
                if (!expType) return;
                setExpandedRows((prev) => ({ ...prev, [expRowKey]: !prev[expRowKey] }));
              };
              const expNodes = isRowExpanded ? getYtdRowExpNodes(row, expType, expRowKey) : [];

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
                  {/* Sticky Line Item Column */}
                  <td
                    className="ytd-col-first"
                    onClick={expType ? toggleYtdRow : undefined}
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
                      cursor: expType ? "pointer" : "default",
                      boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                    }}
                    title={label}
                  >
                    {expType && (
                      <SubtleExpansionArrow
                        isExpanded={isRowExpanded}
                        onToggle={toggleYtdRow}
                        isMajor={Boolean(rowStyle.isMajor)}
                        label={label}
                      />
                    )}
                    {renderResponsiveFinLabel(label)}
                  </td>

                  {/* Monthly Value Columns */}
                  {row.monthVals.map((val, mIdx) => {
                    const mBadge = isPercentageRow ? getMarginBadgeStyle(label, val) : null;
                    const ddType = !isPercentageRow && !rowStyle.isHeader ? getDeepDiveType(label, { isNoGrossProfitMode }) : null;
                    const normMetric = normalizeComparisonMetric(label);
                    const isCompositeRow = COMPOSITE_METRIC_KEYS.has(normMetric.metricKey);
                    const isClickable = !isYear0 && Boolean((ddType || isCompositeRow) && val && val !== "—" && val !== "" && Math.abs(parseMoney(val)) >= 0.001);
                    const monthLabel = activeYear.headerMonths?.[mIdx] || `Month ${mIdx + 1}`;
                    const displayVal = val === "—" ? "" : formatCurrencyString(val, null, currencySymbol, thousandsSeparator);
                    const st = String((activeYear.statusValues || activeYear.monthStatuses || [])[mIdx] || "").trim().toLowerCase();
                    const isAct = st === "actual";
                    const colBg = isAct ? "#f4f7fa" : "#ffffff";
                    const cellSnap = !rowStyle.isHeader && displayVal ? buildYtdCellCompareSnapshot(row, mIdx, monthLabel) : null;
                    const selOrder = cellSnap ? compareApi?.getSelectionOrder(cellSnap.id) || 0 : 0;
                    const isSelected = selOrder > 0;
                    const canCompareCell = Boolean(compareApi?.isCompareMode && cellSnap);
                    const cellCompareStyle = getCompareCellOverlayStyle({
                      isSelected,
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
                            if (isClickable) handleCellClick(e, label, val, mIdx, monthLabel, row);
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
                          if (isClickable) handleCellClick(e, label, val, mIdx, monthLabel, row);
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

                  {/* YTD Total Column (Continuous unbroken Total column shading) */}
                  {(() => {
                    const ddType = !isPercentageRow && !rowStyle.isHeader ? getDeepDiveType(label, { isNoGrossProfitMode }) : null;
                    const normMetric = normalizeComparisonMetric(label);
                    const isCompositeRow = COMPOSITE_METRIC_KEYS.has(normMetric.metricKey);
                    const isClickable = !isYear0 && Boolean((ddType || isCompositeRow) && ytdDisplay && ytdDisplay !== "—" && ytdDisplay !== "" && Math.abs(parseMoney(ytdDisplay)) >= 0.001);
                    const ytdBadge = isPercentageRow ? getMarginBadgeStyle(label, ytdDisplay) : null;
                    const displayTotal = ytdDisplay === "—" ? "" : ytdDisplay || "";
                    const totalColBg = "rgba(0, 71, 171, 0.04)";
                    const ytdPeriodLabel = `YTD through ${cutoffLabel}`;
                    const totalSnap = !rowStyle.isHeader && displayTotal ? buildYtdCellCompareSnapshot(row, -1, ytdPeriodLabel) : null;
                    const totalSelOrder = totalSnap ? compareApi?.getSelectionOrder(totalSnap.id) || 0 : 0;
                    const totalIsSelected = totalSelOrder > 0;
                    const canCompareTotal = Boolean(compareApi?.isCompareMode && totalSnap);
                    const totalCompareStyle = getCompareCellOverlayStyle({
                      isSelected: totalIsSelected,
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
                            if (isClickable) handleCellClick(e, label, ytdDisplay, -1, ytdPeriodLabel, row);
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
                              background: ytdBadge ? ytdBadge.bg : "transparent",
                              color: ytdBadge ? ytdBadge.color : "#0047AB",
                              border: ytdBadge ? `1.5px solid ${totalColBg}` : "none",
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
                          if (isClickable) handleCellClick(e, label, ytdDisplay, -1, ytdPeriodLabel, row);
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
                    monthStatuses={(activeYear.statusValues || activeYear.monthStatuses || []).slice(0, displayedMonths.length)}
                    colCount={displayedMonths.length}
                    hasTotalCol={true}
                    currencySymbol={currencySymbol}
                    thousandsSeparator={thousandsSeparator}
                    isLoading={!keyData && isLoading}
                    compareApi={compareApi}
                    buildSubCompareSnapshot={(node, mIdx, rawVal) => {
                      const pLbl =
                        mIdx === -1
                          ? `YTD through ${cutoffLabel}`
                          : displayedMonths[mIdx] || `Month ${mIdx + 1}`;
                      return buildYtdSubCompareSnapshot(label, node, mIdx, rawVal, pLbl);
                    }}
                    firstColClassName="ytd-col-first"
                    firstColBaseStyle={{ width: "200px", minWidth: "200px", maxWidth: "200px" }}
                    onCellPopoverClick={(e, node, mIdx, rawVal) => {
                      const pLbl =
                        mIdx === -1
                          ? `YTD through ${cutoffLabel}`
                          : displayedMonths[mIdx] || `Month ${mIdx + 1}`;
                      handleExpandedCellPopover(e, node, mIdx, rawVal, pLbl);
                    }}
                  />
                )}
                </React.Fragment>
              );
            })}
            {showBelowOpProfit && activeYear?.belowOperatingProfit && (() => {
              const bop = activeYear.belowOperatingProfit;
              const ytdLimit = displayedMonths.length;
              const sumBop = (arr) =>
                Array.isArray(arr)
                  ? arr.slice(0, ytdLimit).reduce((acc, v) => acc + (Number(v) || 0), 0)
                  : 0;
              const ytdNonOpInc = sumBop(bop.nonOpIncomeMonths);
              const ytdNonOpExp = sumBop(bop.nonOpExpenseMonths);
              const ytdModelledTax = sumBop(bop.modelledTaxMonths);
              const ytdActualTax = bop.hasActualBill ? sumBop(bop.actualTaxMonths) : 0;
              const ytdPostTax = sumBop(bop.postTaxProfitMonths);
              const ytdPostTaxPctVal = calcSignedMarginValue(ytdPostTax, ytdRevTotal);
              const ytdStatuses = activeYear.statusValues || activeYear.monthStatuses || [];
              const ytdPeriodLabel = `YTD through ${cutoffLabel}`;
              const fmtBopMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);
              const fmtBopPct = (v) => `${Math.round((Number(v) || 0) * 100)}%`;

              const bopRows = [
                ...(bop.hasNonOpIncome
                  ? [{ key: "bop_non_op_inc", label: "Non-operating income", months: bop.nonOpIncomeMonths, total: ytdNonOpInc, kind: "plain" }]
                  : []),
                ...(bop.hasNonOpExpense
                  ? [{ key: "bop_non_op_exp", label: "Non-operating expenses", months: bop.nonOpExpenseMonths, total: ytdNonOpExp, kind: "plain" }]
                  : []),
                {
                  key: "bop_ct_mod",
                  label: "Corporation tax (modelled)",
                  months: bop.modelledTaxMonths,
                  total: ytdModelledTax,
                  kind: "tax",
                  taxKind: "modelled",
                  muted: Boolean(bop.hasActualBill),
                },
                ...(bop.hasActualBill
                  ? [{
                      key: "bop_ct_act",
                      label: "Corporation tax (actual)",
                      months: bop.actualTaxMonths,
                      total: ytdActualTax,
                      kind: "tax",
                      taxKind: "actual",
                      bold: true,
                    }]
                  : []),
                { key: "bop_post_tax", label: "Post-tax profit", months: bop.postTaxProfitMonths, total: ytdPostTax, kind: "major" },
                { key: "bop_post_tax_pct", label: "Post-tax profit %", months: bop.postTaxProfitPctMonths, total: ytdPostTaxPctVal, kind: "pct" },
              ];

              return (
                <>
                  <tr key="bop_spacer" style={{ height: "14px", lineHeight: 0 }}>
                    <td
                      className="ytd-col-first"
                      style={{
                        padding: 0,
                        background: "#ffffff",
                        position: "sticky",
                        left: 0,
                        zIndex: 2,
                        border: "none",
                      }}
                    />
                    {displayedMonths.map((_, mIdx) => {
                      const isAct = String(ytdStatuses[mIdx] || "").trim().toLowerCase() === "actual";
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
                    const isClickableTax = br.kind === "tax";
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
                          className="ytd-col-first"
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
                            width: "200px",
                            minWidth: "200px",
                            maxWidth: "200px",
                            boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                          }}
                          title={br.label}
                        >
                          {renderResponsiveFinLabel(br.label)}
                        </td>
                        {displayedMonths.map((monthLabel, mIdx) => {
                          const isAct = String(ytdStatuses[mIdx] || "").trim().toLowerCase() === "actual";
                          const rawM = Number(br.months?.[mIdx]) || 0;
                          const dispVal = isPct ? fmtBopPct(rawM) : fmtBopMoney(rawM);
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
                          onClick={isClickableTax ? (e) => handleCorpTaxCellClick(e, br.taxKind, -1, ytdPeriodLabel) : undefined}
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
                          {isPct ? fmtBopPct(br.total) : fmtBopMoney(br.total)}
                        </td>
                      </tr>
                    );
                  })}
                </>
              );
            })()}
          </tbody>
        </table>
      </div>
      <BelowOperatingProfitToggle
        expanded={showBelowOpProfit}
        onToggle={() => setShowBelowOpProfit((prev) => !prev)}
        hasActualBill={Boolean(activeYear?.belowOperatingProfit?.hasActualBill)}
        style={{ background: "transparent", borderTop: "none", padding: "4px 2px 0 0" }}
      />
    </div>
    </div>

      {/* Performance Trajectory Chart sitting below the table with 3x white space */}
      <PerformanceTrajectoryChartRow
        months={displayedMonths}
        statuses={(activeYear.statusValues || activeYear.monthStatuses || []).slice(0, displayedMonths.length)}
        revenue={chartRevVals}
        grossProfit={isNoGrossProfitMode ? [] : chartGpVals}
        operatingProfit={chartOpVals}
        revenueLabel={revenueLabel}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        layout="ytd"
        scrollRef={chartScrollRef}
        onScroll={handleChartScroll}
      />
      </div>

      <style jsx>{`
        .portal-table-scroll-hint {
          display: none;
        }
        .perf-ytd-view-root :global(.perf-lbl-mobile) {
          display: none;
        }
        @media (max-width: 768px), (orientation: landscape) and (max-height: 520px) and (max-width: 1024px) {
          .perf-kpi-section {
            display: none !important;
          }
        }
        @media (max-width: 768px) {
          .portal-table-scroll-hint {
            display: none !important;
          }
        }
        @media (max-width: 640px) {
          .portal-title-row h2 {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
          }
          .perf-ytd-view-root :global(.perf-lbl-desktop) {
            display: none !important;
          }
          .perf-ytd-view-root :global(.perf-lbl-mobile) {
            display: inline !important;
          }
          .ytd-period-badge-desktop {
            display: none !important;
          }
          .perf-ytd-matrix-scope {
            container-type: inline-size;
          }
          .perf-ytd-matrix-scope > * {
            --fy-sticky-w: 135px;
            --fy-month-w: calc((100vw - 34px - 135px) / var(--ytd-vis-cols, 3));
            --fy-total-w: calc((100vw - 34px - 135px) / var(--ytd-vis-cols, 3));
          }
          @supports (width: 100cqi) {
            .perf-ytd-matrix-scope > * {
              --fy-month-w: calc((100cqi - 2px - 135px) / var(--ytd-vis-cols, 3));
              --fy-total-w: calc((100cqi - 2px - 135px) / var(--ytd-vis-cols, 3));
            }
          }
          .perf-ytd-view-root :global(.ytd-table-outer-box) {
            width: 100% !important;
            max-width: 100% !important;
          }
          .perf-ytd-view-root :global(.fy-table-scroll-wrapper) {
            width: 100% !important;
            max-width: 100% !important;
          }
          .perf-ytd-view-root :global(.fy-main-table) {
            width: calc(var(--fy-sticky-w, 135px) + var(--ytd-month-count, 1) * var(--fy-month-w, 76px) + var(--fy-total-w, 76px)) !important;
            min-width: calc(var(--fy-sticky-w, 135px) + var(--ytd-month-count, 1) * var(--fy-month-w, 76px) + var(--fy-total-w, 76px)) !important;
            max-width: calc(var(--fy-sticky-w, 135px) + var(--ytd-month-count, 1) * var(--fy-month-w, 76px) + var(--fy-total-w, 76px)) !important;
          }
          .perf-ytd-view-root :global(.ytd-col-first) {
            width: var(--fy-sticky-w, 135px) !important;
            min-width: var(--fy-sticky-w, 135px) !important;
            max-width: var(--fy-sticky-w, 135px) !important;
            white-space: normal !important;
            line-height: 1.2 !important;
            overflow: visible !important;
            text-overflow: clip !important;
          }
          .perf-ytd-view-root :global(.ytd-col-month) {
            width: var(--fy-month-w, 76px) !important;
            min-width: var(--fy-month-w, 76px) !important;
            max-width: var(--fy-month-w, 76px) !important;
          }
          .perf-ytd-view-root :global(.ytd-col-total) {
            width: var(--fy-total-w, 76px) !important;
            min-width: var(--fy-total-w, 76px) !important;
            max-width: var(--fy-total-w, 76px) !important;
            padding-left: 4px !important;
            padding-right: 6px !important;
            font-size: 11px !important;
            white-space: nowrap !important;
          }
          .perf-ytd-view-root :global(.fy-main-table tbody td:last-child) {
            padding-left: 4px !important;
            padding-right: 6px !important;
          }
        }
        @media (orientation: landscape) and (max-height: 600px) and (min-width: 641px) {
          .perf-ytd-view-root :global(.fy-table-scroll-wrapper),
          .perf-ytd-view-root :global(.fy-chart-scroll-wrapper) {
            margin: 0 !important;
            width: fit-content !important;
            max-width: 100% !important;
          }
        }
        @media (max-width: 768px) and (orientation: portrait) {
          .perf-ytd-view-root :global(.fy-table-scroll-wrapper),
          .perf-ytd-view-root :global(.fy-chart-scroll-wrapper) {
            margin: 0 !important;
            width: 100% !important;
          }
        }
      `}</style>
    </div>
  );
}

const selectStyle = {
  border: "1px solid #cbd5e1",
  borderRadius: "6px",
  padding: "4px 8px",
  fontSize: "var(--pma-text-sm, 12px)",
  fontWeight: 600,
  color: "#0f172a",
  background: "#ffffff",
  cursor: "pointer",
};
