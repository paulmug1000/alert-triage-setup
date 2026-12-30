import React, { useState, useRef, useEffect, useMemo } from "react";
import { PerformanceSkeleton } from "../Skeleton";
import DeepDivePopover from "./DeepDivePopover";
import PortalErrorCard from "./PortalErrorCard";
import BelowOperatingProfitToggle, {
  POST_TAX_PROFIT_BAR_BG,
  POST_TAX_PROFIT_ACCENT,
} from "./BelowOperatingProfitToggle";
import { buildCorpTaxDeepDiveData } from "../../utils/corpTaxCalcHelper";
import { getMarginThresholdStyle } from "../../utils/marginThresholds";
import { getDeepDiveType, buildDeepDiveData, DeepDiveEngine, parseMoney, formatMoney as universalFormatMoney, formatCurrencyString, isNBToFindLabel, hasNBToFindInPerformance } from "../../services/deepDiveHelper";
import {
  getPerformanceRowExpansionType,
  getAvailableGroupDimensions,
  isGroupingExpansionType,
  buildDimensionFolderNodes,
  buildPerformanceExpansionNodes,
  buildSummarySectionExpansionNodes,
  flattenExpandedNodesForCsv,
  buildNodeCellPopoverData,
} from "../../services/performanceExpansionHelper";
import { SubtleExpansionArrow, PerformanceExpandedRows } from "./PerformanceExpandedRows";
import PerformanceTrajectoryChartRow from "./PerformanceTrajectoryChartRow";
import PerformanceKpiCard from "./PerformanceKpiCard";
import { computePerformanceFyKpis } from "../../utils/performanceKpisHelper";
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
import { readPortalSearchParams, syncPortalViewParams, formatFyParam, findFyIndexByParam } from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";
import {
  useIsomorphicLayoutEffect,
  findAutoScrollMonthIndex,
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

export default function PerformanceFYView({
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
  const [expandedSummaryRows, setExpandedSummaryRows] = useState({});
  const [expandedSummarySubNodes, setExpandedSummarySubNodes] = useState({});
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
      if (p.isSummaryPeriod) {
        const ddData = buildSummaryPeriodDeepDive({
          summaryKey: p.summaryKey,
          rowLabel: p.rowLabel,
          periodLabel: p.periodLabel,
          startIdx: p.startIdx,
          spanCount: p.spanCount,
          cellVal: p.cellVal,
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
      if (p.isComposite && p.compareSnapshot) {
        const ddData = buildCompositeRowDeepDiveData({
          metricKey: p.metricKey,
          rowLabel: p.rowLabel,
          periodLabel: p.periodLabel,
          cellVal: p.val,
          subLines: p.compareSnapshot.subLines,
          keyData,
          yearIndex: p.activeYearIdx,
          monthIndex: p.mIdx,
          targetDate: p.targetDate,
          aggregateCount: p.mIdx === -1 ? 12 : 1,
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

  // Default to currentYearIdx from data or fallback to 1 (Year 1)
  const defaultYearIdx = data?.currentYearIdx !== undefined ? data.currentYearIdx : (years.length > 1 ? 1 : 0);
  const activeYearIdx = selectedYearIdx !== null ? Math.min(Math.max(0, selectedYearIdx), Math.max(0, years.length - 1)) : defaultYearIdx;
  const activeYear = years[activeYearIdx];
  const showNBToFind = hasNBToFindInPerformance(data) !== false;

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
    setExpandedSummaryRows({});
    setExpandedSummarySubNodes({});
  }, [clientName]);

  useEffect(() => {
    if (!dataReady || urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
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
    setUrlHydratedKey(hydrateKey);
  }, [dataReady, urlHydratedKey, hydrateKey, popstateTick, years]);

  useEffect(() => {
    if (!dataReady || urlHydratedKey !== hydrateKey) return;
    syncPortalViewParams("dashboard", {
      fy: formatFyParam(activeYear?.fyLabel || activeYear?.displayTitle || ""),
    });
  }, [dataReady, urlHydratedKey, hydrateKey, activeYear]);

  const tableScrollRef = useRef(null);
  const chartScrollRef = useRef(null);
  const quartersScrollRef = useRef(null);
  const halvesScrollRef = useRef(null);
  const isSyncingScrollRef = useRef(false);
  const autoScrolledKeyRef = useRef("");

  const syncHorizontalScroll = (sourceRef) => {
    if (typeof window !== "undefined" && window.innerWidth <= 640) return;
    if (isSyncingScrollRef.current || !sourceRef?.current) return;
    isSyncingScrollRef.current = true;
    const nextLeft = sourceRef.current.scrollLeft;
    [tableScrollRef, chartScrollRef, quartersScrollRef, halvesScrollRef].forEach((ref) => {
      if (ref !== sourceRef && ref.current) {
        ref.current.scrollLeft = nextLeft;
      }
    });
    isSyncingScrollRef.current = false;
  };

  useIsomorphicLayoutEffect(() => {
    if (typeof window === "undefined" || window.innerWidth > 640) return;
    const hdrMonths = activeYear?.headerMonths || [];
    const statuses = activeYear?.statusValues || activeYear?.monthStatuses || [];
    if (hdrMonths.length === 0 || !tableScrollRef.current) return;
    const scrollKey = `${clientName || ""}::${activeYearIdx}`;
    if (autoScrolledKeyRef.current === scrollKey) return;
    const sampleTh = tableScrollRef.current.querySelector("th.fy-col-month");
    const colW = sampleTh ? sampleTh.getBoundingClientRect().width : 0;
    if (colW <= 0) return;
    autoScrolledKeyRef.current = scrollKey;
    const targetIdx = findAutoScrollMonthIndex(hdrMonths, statuses);
    const targetLeft = targetIdx > 0 ? Math.round(targetIdx * colW) : 0;
    isSyncingScrollRef.current = true;
    if (tableScrollRef.current) tableScrollRef.current.scrollLeft = targetLeft;
    [chartScrollRef, quartersScrollRef, halvesScrollRef].forEach((ref) => {
      if (ref.current) ref.current.scrollLeft = 0;
    });
    isSyncingScrollRef.current = false;
  }, [clientName, activeYearIdx, activeYear?.headerMonths?.length]);

  if (error && !data) {
    return <PortalErrorCard title="Unable to load performance data" error={error} onRetry={onRefresh} />;
  }

  if (!activeYear) {
    if (isLoading || !data) {
      return <PerformanceSkeleton showKpis={showKpis} />;
    }
    return (
      <div style={{ background: "#ffffff", borderRadius: "8px", padding: "4rem", textAlign: "center" }}>
        <p style={{ color: "#64748b" }}>No financial year data found for this client.</p>
      </div>
    );
  }

  // Extract key summary KPI metrics from the active year's rows
  const findRow = (prefixArr) => {
    // 1. Exact match in priority order
    for (const prefix of prefixArr) {
      const p = prefix.toLowerCase().trim();
      const exact = activeYear.rows?.find((r) => {
        if (!r.label || !r.totalVal) return false;
        return String(r.label).toLowerCase().trim() === p;
      });
      if (exact) return exact;
    }

    // 2. StartsWith match in priority order
    for (const prefix of prefixArr) {
      const p = prefix.toLowerCase().trim();
      const starts = activeYear.rows?.find((r) => {
        if (!r.label || !r.totalVal) return false;
        const lbl = String(r.label).toLowerCase().trim();
        if (p === "income" || p === "revenue" || p === "turnover") {
          if (lbl.includes("confirmed") || lbl.includes("pipeline")) return false;
        }
        return lbl.startsWith(p);
      });
      if (starts) return starts;
    }

    // 3. Substring match in priority order
    for (const prefix of prefixArr) {
      const p = prefix.toLowerCase().trim();
      const includesMatch = activeYear.rows?.find((r) => {
        if (!r.label || !r.totalVal) return false;
        const lbl = String(r.label).toLowerCase().trim();
        if (p === "income" || p === "revenue" || p === "turnover") {
          if (lbl.includes("confirmed") || lbl.includes("pipeline")) return false;
        }
        return lbl.includes(p);
      });
      if (includesMatch) return includesMatch;
    }

    return null;
  };

  const currencySymbol = propCurrencySymbol || keyData?.currencySymbol || "£";
  const thousandsSeparator = propThousandsSeparator || keyData?.thousandsSeparator || ",";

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

  // Strictly target Total Income / Total Revenue, never Confirmed or Pipeline
  const totalRevRow =
    activeYear.rows?.find((r) => {
      const l = String(r.label || "").toLowerCase().trim();
      return l === "total income" || l === "total revenue" || l === "total turnover";
    }) ||
    activeYear.rows?.find((r) => {
      const l = String(r.label || "").toLowerCase().trim();
      return l.startsWith("total income") || l.startsWith("total revenue") || l.startsWith("total turnover");
    }) ||
    activeYear.rows?.find((r) => {
      const l = String(r.label || "").toLowerCase().trim();
      return (l === "income" || l === "revenue" || l === "turnover") && !l.includes("confirmed") && !l.includes("pipeline");
    }) ||
    findRow(["total income", "total revenue", "total turnover", "income", "revenue"]);

  const totalCosRow =
    activeYear.rows?.find((r) => {
      const l = String(r.label || "").toLowerCase().trim();
      return l === "total costs of sale" || l === "total cost of sales";
    }) || findRow(["total costs of sale", "total cost of sales"]);
  const grossProfitRow = activeYear.rows?.find((r) => {
    const l = String(r.label || "").toLowerCase().trim();
    return l === "gross profit";
  });
  const gpMarginRow = findRow(["gross profit margin"]);
  const overheadsRow = findRow(["total outgoings", "total overheads", "overheads"]);
  const overheadsPctRow = findRow(["outgoings as %", "overheads as %"]);
  const opProfitRow = activeYear.rows?.find((r) => {
    const l = String(r.label || "").toLowerCase().trim();
    return l === "operating profit";
  });
  const opMarginRow = findRow(["operating profit %"]);
  const staffRatioRow = activeYear.rows?.find((r) => {
    const l = String(r.label || "").toLowerCase().trim();
    return l.includes("staff costs to") || l.includes("staff ratio");
  });
  const staffDelRow = activeYear.rows?.find((r) => {
    const l = String(r.label || "").toLowerCase().trim();
    return l.includes("staff costs - delivery") || l.includes("delivery staff");
  });
  const staffNonDelRow = activeYear.rows?.find((r) => {
    const l = String(r.label || "").toLowerCase().trim();
    return l.includes("staff costs - non-delivery") || l.includes("non-delivery staff");
  });

  // Trajectory chart values
  const chartRevVals =
    (totalRevRow?.monthlyMath || []).length > 0 && totalRevRow.monthlyMath.some((v) => typeof v === "number")
      ? totalRevRow.monthlyMath.map((m, idx) => (typeof m === "number" && !isNaN(m) ? m : parseNum(totalRevRow?.monthlyValues?.[idx])))
      : (totalRevRow?.monthlyValues || []).map(parseNum);
  const chartGpVals =
    (grossProfitRow?.monthlyMath || []).length > 0 && grossProfitRow.monthlyMath.some((v) => typeof v === "number")
      ? grossProfitRow.monthlyMath.map((m, idx) => (typeof m === "number" && !isNaN(m) ? m : parseNum(grossProfitRow?.monthlyValues?.[idx])))
      : (grossProfitRow?.monthlyValues || []).map(parseNum);
  const chartOpVals =
    (opProfitRow?.monthlyMath || []).length > 0 && opProfitRow.monthlyMath.some((v) => typeof v === "number")
      ? opProfitRow.monthlyMath.map((m, idx) => (typeof m === "number" && !isNaN(m) ? m : parseNum(opProfitRow?.monthlyValues?.[idx])))
      : (opProfitRow?.monthlyValues || []).map(parseNum);

  const isIncomeMode =
    String(keyData?.outgoingsMeta?.mode || "").toLowerCase() === "income" ||
    Boolean(totalRevRow?.label && String(totalRevRow.label).toLowerCase().includes("income")) ||
    Boolean(activeYear?.rows?.some((r) => r.label && String(r.label).toLowerCase().includes("confirmed income")));
  const revenueLabel = isIncomeMode ? "Income" : "Revenue";

  // Threshold margin styling (shared helper)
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
    if (["income", "revenue", "costs of sale", "cost of sales", "overheads", "outgoings"].includes(l)) {
      return { bg: "#ffffff", color: "#0047AB", bold: true, isHeader: true };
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

  const COMPOSITE_METRIC_KEYS = new Set([
    "total_revenue",
    "total_cos",
    "gross_profit",
    "total_overheads",
    "op_profit",
  ]);

  const buildFyCellCompareSnapshot = (row, mIdx, spanCount = 1, customPeriodLabel = "") => {
    if (!row || !row.label) return null;
    const lbl = String(row.label).trim();
    const norm = normalizeComparisonMetric(lbl);
    if (norm.valueKind === "percent" && isStaffRowRedacted(row, mIdx === -1 ? 0 : mIdx, mIdx === -1 ? 11 : mIdx + spanCount - 1) && norm.metricKey === "staff_ratio") {
      return null;
    }
    if (isPerfRowRedacted(row)) return null;

    const firstMonthStr = activeYear?.headerMonths?.[0] || "Apr 25";
    const fyStartDate = DeepDiveEngine.parseHeaderDate(firstMonthStr) || new Date(2025, 3, 1);
    const mStart = mIdx === -1 ? 0 : mIdx;
    const mStr = activeYear?.headerMonths?.[mStart];
    const targetDate = mStr
      ? DeepDiveEngine.parseHeaderDate(mStr) || new Date(fyStartDate.getFullYear(), fyStartDate.getMonth() + mStart, 1)
      : new Date(fyStartDate.getFullYear(), fyStartDate.getMonth() + mStart, 1);

    const readValAt = (r) => {
      if (!r) return 0;
      if (mIdx === -1) {
        return typeof r.totalMath === "number" && Number.isFinite(r.totalMath) ? r.totalMath : parseNum(r.totalVal);
      }
      if (spanCount > 1) {
        return sumPeriod(r, mIdx, mIdx + spanCount - 1);
      }
      return getMonthMathVal(r, mIdx);
    };

    let rawVal = readValAt(row);
    let dispVal = "";
    let periodLabel = customPeriodLabel;
    let periodKey = "";
    let periodStatus = "forecast";
    let numeratorVal = null;
    let denominatorVal = null;
    const statuses = activeYear?.statusValues || activeYear?.monthStatuses || [];

    if (mIdx === -1) {
      if (row.totalVal === "—") return null;
      dispVal = row.totalVal === "—" ? "" : formatCurrencyString(row.totalVal, null, currencySymbol, thousandsSeparator);
      periodLabel = customPeriodLabel || `${activeYear?.fyLabel || "FY"} Total`;
      periodKey = `${activeYear?.fyLabel || activeYearIdx}::fy_total`;
      const actCount = statuses.filter((s) => String(s || "").toLowerCase() === "actual").length;
      periodStatus = actCount === statuses.length && statuses.length > 0 ? "actual" : actCount > 0 ? "mixed" : "forecast";
    } else if (spanCount > 1) {
      const endIdx = Math.min((activeYear?.headerMonths?.length || 12) - 1, mIdx + spanCount - 1);
      const pPrefix = spanCount === 3 ? `Q${Math.floor(mIdx / 3) + 1}` : spanCount === 6 ? `H${Math.floor(mIdx / 6) + 1}` : "";
      periodKey = `${activeYear?.fyLabel || activeYearIdx}::${pPrefix || `span_${mIdx}_${spanCount}`}`;
      if (norm.valueKind === "percent" && totalRevRow) {
        const revSum = sumPeriod(totalRevRow, mIdx, endIdx);
        let numRow = null;
        if (norm.metricKey === "gp_margin") numRow = grossProfitRow;
        else if (norm.metricKey === "op_margin") numRow = opProfitRow;
        else if (norm.metricKey === "overheads_pct") numRow = overheadsRow;
        if (numRow) {
          numeratorVal = sumPeriod(numRow, mIdx, endIdx);
          denominatorVal = revSum;
          rawVal = Math.abs(revSum) >= 0.001 ? (numeratorVal / revSum) * 100 : 0;
        }
      }
      const sliceSt = statuses.slice(mIdx, endIdx + 1).map((s) => String(s || "").toLowerCase());
      const actCount = sliceSt.filter((s) => s === "actual").length;
      periodStatus = actCount === sliceSt.length ? "actual" : actCount > 0 ? "mixed" : "forecast";
    } else {
      if (row.monthlyValues?.[mIdx] === "—") return null;
      dispVal = row.monthlyValues?.[mIdx] === "—" ? "" : formatCurrencyString(row.monthlyValues?.[mIdx], null, currencySymbol, thousandsSeparator);
      periodLabel = customPeriodLabel || activeYear?.headerMonths?.[mIdx] || `Month ${mIdx + 1}`;
      periodKey = `${activeYear?.fyLabel || activeYearIdx}::m_${mIdx}`;
      periodStatus = String(statuses[mIdx] || "").toLowerCase() === "actual" ? "actual" : "forecast";
    }

    if (norm.valueKind === "percent" && totalRevRow && spanCount === 1) {
      denominatorVal = readValAt(totalRevRow);
      if (norm.metricKey === "gp_margin") numeratorVal = readValAt(grossProfitRow);
      else if (norm.metricKey === "op_margin") numeratorVal = readValAt(opProfitRow);
      else if (norm.metricKey === "overheads_pct") numeratorVal = readValAt(overheadsRow);
    }

    return createFigureSnapshot({
      sourceType: "performance_fy",
      sourceBadge: "Performance",
      label: lbl,
      fyLabel: activeYear?.fyLabel || activeYear?.displayTitle || "",
      periodLabel,
      periodKey,
      rawValue: rawVal,
      displayValue: dispVal,
      periodStatus,
      yearIdx: isYear0 ? 0 : activeYearIdx,
      monthIdx: mIdx,
      spanCount,
      currencySymbol,
      thousandsSeparator,
      isSenior,
      isIncomeMode,
      numeratorVal,
      denominatorVal,
      rowsForComposite: activeYear?.rows || [],
      readCompositeRowValue: readValAt,
      keyData: isYear0 ? null : keyData,
      targetDate,
      rehydrateSpec: {
        isIncomeMode,
        targetDateMs: targetDate ? targetDate.getTime() : null,
      },
    });
  };

  const buildFySubCompareSnapshot = (parentLabel, node, mIdx, rawVal, periodLabel, spanCount = 1, periodKeySuffix = "") => {
    if (!node || !parentLabel) return null;
    const parentNorm = normalizeComparisonMetric(parentLabel);
    const statuses = activeYear?.statusValues || activeYear?.monthStatuses || [];
    let periodStatus = "forecast";
    if (mIdx === -1) {
      const actCount = statuses.filter((s) => String(s || "").toLowerCase() === "actual").length;
      periodStatus = actCount === statuses.length && statuses.length > 0 ? "actual" : actCount > 0 ? "mixed" : "forecast";
    } else if (spanCount > 1) {
      const sliceSt = statuses.slice(mIdx, mIdx + spanCount).map((s) => String(s || "").toLowerCase());
      const actCount = sliceSt.filter((s) => s === "actual").length;
      periodStatus = actCount === sliceSt.length ? "actual" : actCount > 0 ? "mixed" : "forecast";
    } else {
      periodStatus = String(statuses[mIdx] || "").toLowerCase() === "actual" ? "actual" : "forecast";
    }

    return createFigureSnapshot({
      sourceType: "performance_fy",
      sourceBadge: "Performance",
      label: node.label,
      isExpandedSub: true,
      parentMetricKey: parentNorm.metricKey,
      subClient: node.clientLabel || "",
      subStaffKind: node.staffKind || "",
      fyLabel: activeYear?.fyLabel || activeYear?.displayTitle || "",
      periodLabel,
      periodKey: `${activeYear?.fyLabel || activeYearIdx}::${periodKeySuffix || (mIdx === -1 ? "fy_total" : `m_${mIdx}`)}`,
      rawValue: rawVal,
      periodStatus,
      yearIdx: isYear0 ? 0 : activeYearIdx,
      monthIdx: mIdx,
      spanCount,
      currencySymbol,
      thousandsSeparator,
      isSenior,
      isIncomeMode,
    });
  };

  const handleCellClick = (e, rowLabel, val, mIdx, periodLabel, rowObj = null) => {
    const targetRow = rowObj || activeYear?.rows?.find((r) => r.label === rowLabel);
    if (compareApi?.shouldInterceptCellClick(e) && targetRow) {
      e.stopPropagation();
      const snap = buildFyCellCompareSnapshot(targetRow, mIdx, 1, periodLabel);
      if (snap) compareApi.toggleFigure(snap);
      return;
    }

    if (isYear0) return;
    const ddType = getDeepDiveType(rowLabel, { isNoGrossProfitMode });
    const norm = normalizeComparisonMetric(rowLabel);
    const isComposite = COMPOSITE_METRIC_KEYS.has(norm.metricKey);
    if ((!ddType && !isComposite) || !val || val === "—" || val === "" || Math.abs(parseMoney(val, thousandsSeparator)) < 0.001) return;

    const rect = e.currentTarget.getBoundingClientRect();
    const isFYTotal = mIdx === -1;
    const firstMonthStr = activeYear?.headerMonths?.[0] || "Apr 25";
    const fyStartDate = DeepDiveEngine.parseHeaderDate(firstMonthStr) || new Date(2025, 3, 1);

    let targetDate = null;
    if (isFYTotal) {
      targetDate = fyStartDate;
    } else {
      const monthStr = activeYear?.headerMonths?.[mIdx];
      targetDate = monthStr ? DeepDiveEngine.parseHeaderDate(monthStr) : null;
      if (!targetDate) {
        targetDate = new Date(fyStartDate.getFullYear(), fyStartDate.getMonth() + mIdx, 1);
      }
    }

    const isDataLoading = !keyData || isLoading;
    const compareSnapshot = targetRow ? buildFyCellCompareSnapshot(targetRow, mIdx, 1, periodLabel) : null;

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
        aggregateCount: isFYTotal ? 12 : 1,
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
      _clickParams: { ddType, periodLabel, mIdx, val, activeYearIdx, targetDate, isIncomeMode, rect, isComposite, metricKey: norm.metricKey, rowLabel, compareSnapshot },
    });
  };


  const getMonthMathVal = (row, mIdx) => {
    if (!row) return 0;
    const rawMath = row.monthlyMath?.[mIdx];
    if (typeof rawMath === "number" && Number.isFinite(rawMath)) return rawMath;
    return parseNum(row.monthlyValues?.[mIdx]);
  };

  const sumPeriod = (row, startIdx, endIdx) => {
    if (!row) return 0;
    let total = 0;
    for (let i = startIdx; i <= endIdx; i++) {
      total += getMonthMathVal(row, i);
    }
    return total;
  };

  const formatMonthRange = (startStr, endStr) => {
    const s = String(startStr || "").trim();
    const e = String(endStr || "").trim();
    if (!s || !e) return s || e || "";
    const m1 = s.match(/^([A-Za-z]{3})[\s\-]+(\d{2,4})$/);
    const m2 = e.match(/^([A-Za-z]{3})[\s\-]+(\d{2,4})$/);
    if (m1 && m2 && m1[2] === m2[2]) {
      return `${m1[1]}–${m2[1]} ${m1[2]}`;
    }
    return `${s}–${e}`;
  };

  const getPeriodStatus = (statuses, startIdx, endIdx) => {
    const total = endIdx - startIdx + 1;
    let actualCount = 0;
    for (let i = startIdx; i <= endIdx; i++) {
      if (String(statuses[i] || "").trim().toLowerCase() === "actual") {
        actualCount++;
      }
    }
    if (actualCount === total) {
      return {
        label: "Actual",
        type: "actual",
        colBg: "#f4f7fa",
        color: "#0047AB",
        fontWeight: 600,
        fontStyle: "normal",
        tooltip: "All months actual",
      };
    }
    return {
      label: "Forecast",
      type: "forecast",
      colBg: "#ffffff",
      color: "#64748b",
      fontWeight: 400,
      fontStyle: "italic",
      tooltip: actualCount === 0 ? "All months forecast" : `${actualCount} actual, ${total - actualCount} forecast`,
    };
  };

  const headerMonths = activeYear.headerMonths || [];
  const monthStatuses = activeYear.statusValues || activeYear.monthStatuses || [];
  const hasFull12Months = Array.isArray(headerMonths) && headerMonths.length === 12;

  const buildPeriodDefs = (defs) =>
    defs.map((d) => {
      const rangeLabel = formatMonthRange(headerMonths[d.startIdx], headerMonths[d.endIdx]);
      return {
        ...d,
        rangeLabel,
        fullLabel: rangeLabel ? `${d.label} (${rangeLabel})` : d.label,
        status: getPeriodStatus(monthStatuses, d.startIdx, d.endIdx),
      };
    });

  const quarters = hasFull12Months
    ? buildPeriodDefs([
        { key: "q1", label: "Q1", startIdx: 0, endIdx: 2, span: 3 },
        { key: "q2", label: "Q2", startIdx: 3, endIdx: 5, span: 3 },
        { key: "q3", label: "Q3", startIdx: 6, endIdx: 8, span: 3 },
        { key: "q4", label: "Q4", startIdx: 9, endIdx: 11, span: 3 },
      ])
    : [];

  const halves = hasFull12Months
    ? buildPeriodDefs([
        { key: "h1", label: "H1", startIdx: 0, endIdx: 5, span: 6 },
        { key: "h2", label: "H2", startIdx: 6, endIdx: 11, span: 6 },
      ])
    : [];

  const coreSummaryRowDefs = [
    totalRevRow ? { key: "totalRev", row: totalRevRow, kind: "currency", isMajor: true } : null,
    totalCosRow ? { key: "totalCos", row: totalCosRow, kind: "currency", isMajor: false } : null,
    grossProfitRow ? { key: "gpGap", kind: "spacer", height: 10 } : null,
    grossProfitRow ? { key: "grossProfit", row: grossProfitRow, kind: "currency", isMajor: true } : null,
    gpMarginRow && grossProfitRow ? { key: "gpMargin", row: gpMarginRow, kind: "percent", numeratorRow: grossProfitRow } : null,
    overheadsRow ? { key: "ovhGap", kind: "spacer", height: 10 } : null,
    overheadsRow ? { key: "totalOverheads", row: overheadsRow, kind: "currency", isMajor: true } : null,
    overheadsPctRow && overheadsRow ? { key: "overheadsPct", row: overheadsPctRow, kind: "percent", numeratorRow: overheadsRow } : null,
    opProfitRow ? { key: "opGap", kind: "spacer", height: 10 } : null,
    opProfitRow ? { key: "opProfit", row: opProfitRow, kind: "currency", isMajor: true } : null,
    opMarginRow && opProfitRow ? { key: "opMargin", row: opMarginRow, kind: "percent", numeratorRow: opProfitRow } : null,
    ...(staffRatioRow
      ? [
          { key: "staffGap", kind: "spacer", height: 14 },
          { key: "staffRatio", row: staffRatioRow, kind: "staffPercent" },
        ]
      : []),
  ].filter(Boolean);

  const summaryRowDefs =
    coreSummaryRowDefs.length > 0
      ? [
          { key: "topGap", kind: "spacer", height: 8 },
          ...coreSummaryRowDefs,
          { key: "bottomGap", kind: "spacer", height: 6 },
        ]
      : [];

  const isStaffRowRedacted = (row, startIdx, endIdx) => {
    if (isSenior) return true;
    if (row?.totalVal === "—" || staffDelRow?.totalVal === "—" || staffNonDelRow?.totalVal === "—") {
      return true;
    }
    for (let i = startIdx; i <= endIdx; i++) {
      if (
        row?.monthlyValues?.[i] === "—" ||
        staffDelRow?.monthlyValues?.[i] === "—" ||
        staffNonDelRow?.monthlyValues?.[i] === "—"
      ) {
        return true;
      }
    }
    return false;
  };

  const computeSummaryCell = (def, startIdx, endIdx) => {
    if (def.kind === "currency") {
      const numericVal = sumPeriod(def.row, startIdx, endIdx);
      const displayVal = universalFormatMoney(numericVal, 0, currencySymbol, thousandsSeparator);
      return {
        displayVal,
        numericVal,
        badge: null,
        isClickable: Math.abs(numericVal) >= 0.001,
      };
    }

    if (def.kind === "staffPercent") {
      if (isStaffRowRedacted(def.row, startIdx, endIdx)) {
        return { displayVal: "", numericVal: null, badge: null, isClickable: false };
      }
      const rev = sumPeriod(totalRevRow, startIdx, endIdx);
      if (Math.abs(rev) < 0.001) {
        return { displayVal: "", numericVal: null, badge: null, isClickable: false };
      }
      const staffSum = sumPeriod(staffDelRow, startIdx, endIdx) + sumPeriod(staffNonDelRow, startIdx, endIdx);
      const displayVal = `${Math.round((staffSum / rev) * 100)}%`;
      return {
        displayVal,
        numericVal: staffSum / rev,
        badge: getMarginBadgeStyle(def.row.label, displayVal),
        isClickable: false,
      };
    }

    // Percentage row (GP margin %, Overheads %, Operating profit %)
    const rev = sumPeriod(totalRevRow, startIdx, endIdx);
    if (Math.abs(rev) < 0.001) {
      return { displayVal: "", numericVal: null, badge: null, isClickable: false };
    }
    const num = sumPeriod(def.numeratorRow, startIdx, endIdx);
    const displayVal = `${Math.round((num / rev) * 100)}%`;
    return {
      displayVal,
      numericVal: num / rev,
      badge: getMarginBadgeStyle(def.row.label, displayVal),
      isClickable: false,
    };
  };

  const getSectionSubRows = (startHeaderLabels, stopRow) => {
    const rows = activeYear.rows || [];
    const headerSet = new Set(startHeaderLabels.map((h) => h.toLowerCase().trim()));
    let inSection = false;
    const subRows = [];
    for (const r of rows) {
      const lbl = String(r?.label || "").trim();
      const lower = lbl.toLowerCase();
      if (!inSection) {
        if (headerSet.has(lower)) {
          inSection = true;
        }
        continue;
      }
      if (stopRow && (r === stopRow || lower === String(stopRow.label || "").toLowerCase().trim())) {
        break;
      }
      if (!lbl || lower === "hide") continue;
      const rs = getRowStyle(lbl);
      if (rs.isHeader || rs.isMajor || rs.isMarginRow) continue;
      subRows.push(r);
    }
    return subRows;
  };

  const buildSummaryPeriodDeepDive = ({ summaryKey, rowLabel, periodLabel, startIdx, spanCount, cellVal }) => {
    const firstMonthStr = headerMonths[0] || "Apr 25";
    const fyStartDate = DeepDiveEngine.parseHeaderDate(firstMonthStr) || new Date(2025, 3, 1);
    const startMonthStr = headerMonths[startIdx];
    let targetDate = startMonthStr ? DeepDiveEngine.parseHeaderDate(startMonthStr) : null;
    if (!targetDate) {
      targetDate = new Date(fyStartDate.getFullYear(), fyStartDate.getMonth() + startIdx, 1);
    }

    const summaryRowMap = {
      totalRev: totalRevRow,
      totalCos: totalCosRow,
      grossProfit: grossProfitRow,
      totalOverheads: overheadsRow,
      opProfit: opProfitRow,
    };
    const summaryRowObj = summaryRowMap[summaryKey];

    const monthlyBreakdownItems = [];
    for (let m = startIdx; m < startIdx + spanCount; m++) {
      const val = getMonthMathVal(summaryRowObj, m);
      const stRaw = String(monthStatuses[m] || "").trim().toLowerCase();
      let detail = stRaw === "actual" ? "Actual" : "Forecast";
      if (summaryKey === "grossProfit" || summaryKey === "opProfit") {
        const revM = getMonthMathVal(totalRevRow, m);
        if (Math.abs(revM) >= 0.001) {
          detail += ` • ${Math.round((val / revM) * 100)}% margin`;
        }
      }
      monthlyBreakdownItems.push({
        name: headerMonths[m] || `Month ${m + 1}`,
        detail,
        amount: val,
      });
    }

    const monthlySection = {
      key: "monthly_breakdown",
      title: "Monthly breakdown",
      amount: sumPeriod(summaryRowObj, startIdx, startIdx + spanCount - 1),
      isAccordion: true,
      items: monthlyBreakdownItems,
    };

    const buildConstituentSection = (subRow) => {
      const subVal = sumPeriod(subRow, startIdx, startIdx + spanCount - 1);
      if (Math.abs(subVal) < 0.005) return null;

      if (!isYear0 && keyData) {
        const ddType = getDeepDiveType(subRow.label, { isNoGrossProfitMode });
        if (ddType) {
          const dd = buildDeepDiveData({
            ddType,
            periodLabel,
            monthIndex: startIdx,
            cellValue: subVal,
            yearIndex: activeYearIdx,
            targetDate,
            aggregateCount: spanCount,
            keyData,
            isIncomeMode,
            isRestricted: isSenior,
          });
          let items = Array.isArray(dd.items) ? dd.items : [];
          if (items.length === 0 && Array.isArray(dd.sections) && dd.sections.length > 0) {
            const flattened = [];
            dd.sections.forEach((sec) => {
              if (Array.isArray(sec.items) && sec.items.length > 0) {
                sec.items.forEach((it) => {
                  flattened.push({
                    ...it,
                    detail: it.detail ? `${sec.title} • ${it.detail}` : sec.title,
                  });
                });
              } else if (sec.title) {
                flattened.push({
                  name: sec.title,
                  amount: sec.amount || 0,
                });
              }
            });
            items = flattened;
          }
          return {
            key: subRow.label,
            title: subRow.label,
            amount: subVal,
            isAccordion: true,
            items,
          };
        }
      }

      return {
        key: subRow.label,
        title: subRow.label,
        amount: subVal,
        isAccordion: false,
      };
    };

    let sections = null;
    let items = [];

    if (summaryKey === "totalRev") {
      const subSections = getSectionSubRows(["income", "revenue", "turnover"], totalRevRow)
        .map(buildConstituentSection)
        .filter(Boolean);
      sections = [...subSections, monthlySection];
    } else if (summaryKey === "totalCos") {
      if (isSenior) {
        sections = null;
        items = monthlyBreakdownItems;
      } else {
        const subSections = getSectionSubRows(["costs of sale", "cost of sales"], totalCosRow)
          .map(buildConstituentSection)
          .filter(Boolean);
        sections = [...subSections, monthlySection];
      }
    } else if (summaryKey === "grossProfit") {
      const revSum = sumPeriod(totalRevRow, startIdx, startIdx + spanCount - 1);
      const cosSum = sumPeriod(totalCosRow, startIdx, startIdx + spanCount - 1);
      sections = [
        {
          key: "gp_rev",
          title: totalRevRow?.label || `Total ${revenueLabel.toLowerCase()}`,
          amount: revSum,
          isAccordion: false,
        },
        {
          key: "gp_cos",
          title: `Less: ${totalCosRow?.label || "Total costs of sale"}`,
          amount: -cosSum,
          isAccordion: false,
        },
        monthlySection,
      ];
    } else if (summaryKey === "totalOverheads") {
      if (isSenior) {
        sections = null;
        items = monthlyBreakdownItems;
      } else {
        const subSections = getSectionSubRows(["overheads"], overheadsRow)
          .map(buildConstituentSection)
          .filter(Boolean);
        sections = [...subSections, monthlySection];
      }
    } else if (summaryKey === "opProfit") {
      const gpSum = sumPeriod(grossProfitRow, startIdx, startIdx + spanCount - 1);
      const ovhSum = sumPeriod(overheadsRow, startIdx, startIdx + spanCount - 1);
      if (grossProfitRow) {
        sections = [
          { key: "op_gp", title: "Gross profit", amount: gpSum, isAccordion: false },
          { key: "op_ovh", title: `Less: ${overheadsRow?.label || "Total overheads"}`, amount: -ovhSum, isAccordion: false },
          monthlySection,
        ];
      } else {
        const revSum = sumPeriod(totalRevRow, startIdx, startIdx + spanCount - 1);
        sections = [
          { key: "op_rev", title: totalRevRow?.label || `Total ${revenueLabel.toLowerCase()}`, amount: revSum, isAccordion: false },
          { key: "op_ovh", title: `Less: ${overheadsRow?.label || "Total outgoings"}`, amount: -ovhSum, isAccordion: false },
          monthlySection,
        ];
      }
    }

    return {
      title: `${rowLabel} (${periodLabel})`,
      period: periodLabel,
      total: cellVal,
      items,
      sections,
    };
  };

  const handleSummaryCellClick = (e, def, rowLabel, cellVal, startIdx, spanCount, periodLabel) => {
    const summaryKey = def?.key;
    const rowObj = def?.row;
    if (compareApi?.shouldInterceptCellClick(e) && rowObj) {
      e.stopPropagation();
      const snap = buildFyCellCompareSnapshot(rowObj, startIdx, spanCount, periodLabel);
      if (snap) compareApi.toggleFigure(snap);
      return;
    }

    if (cellVal === null || cellVal === undefined || cellVal === "" || cellVal === "—" || Math.abs(parseMoney(cellVal, thousandsSeparator)) < 0.001) {
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const ddData = buildSummaryPeriodDeepDive({
      summaryKey,
      rowLabel,
      periodLabel,
      startIdx,
      spanCount,
      cellVal,
    });
    const compareSnapshot = rowObj ? buildFyCellCompareSnapshot(rowObj, startIdx, spanCount, periodLabel) : null;
    const isDataLoading = !isYear0 && (!keyData || isLoading);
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
      _clickParams: {
        isSummaryPeriod: true,
        summaryKey,
        rowLabel,
        periodLabel,
        startIdx,
        spanCount,
        cellVal,
        compareSnapshot,
      },
    });
  };

  const handleCorpTaxCellClick = (e, taxKind, mIdx, periodLabel) => {
    const bop = activeYear?.belowOperatingProfit;
    if (!bop) return;
    const ddData = buildCorpTaxDeepDiveData({
      bop,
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

  const isPerfRowRedacted = (row) =>
    Boolean(
      row?.totalVal === "—" ||
      (Array.isArray(row?.monthlyValues) && row.monthlyValues.length > 0 && row.monthlyValues.every((v) => v === "—"))
    );

  const nbRowForExp = (activeYear?.rows || []).find((r) => isNBToFindLabel(r?.label));
  const nbMonthlyNums = (activeYear?.headerMonths || []).map((_, mIdx) => getMonthMathVal(nbRowForExp, mIdx));

  const getMainRowExpNodes = (row, expType, expRowKey) => {
    if (!keyData || isYear0 || !expType) return [];
    const parentMonthly = (activeYear?.headerMonths || []).map((_, mIdx) => getMonthMathVal(row, mIdx));
    const parentTotal =
      typeof row?.totalMath === "number" && Number.isFinite(row.totalMath)
        ? row.totalMath
        : parseNum(row?.totalVal);
    const buildForGroupBy = (dimId) =>
      buildPerformanceExpansionNodes({
        expType,
        groupBy: dimId,
        headerMonths: activeYear?.headerMonths || [],
        parentMonthlyValues: parentMonthly,
        parentTotalValue: parentTotal,
        yearIdx: activeYearIdx,
        keyData,
        isIncomeMode,
        directCostsMode,
        isRestricted: isSenior,
        nbMonthlyValues: expType === "totalRev" ? nbMonthlyNums : null,
      });

    if (isGroupingExpansionType(expType)) {
      const jobsScope = expType === "confRev" ? "confirmed" : expType === "pipeRev" ? "pipeline" : "all";
      const dims = getAvailableGroupDimensions(keyData, {
        includeLikelihoodOption: expType === "pipeRev",
        jobsScope,
      });
      return buildDimensionFolderNodes({
        prefix: expRowKey,
        dimensions: dims,
        openMap: expandedSubNodes,
        buildChildrenForDim: buildForGroupBy,
      });
    }
    return buildForGroupBy(null);
  };

  const getSummaryDefExpansionType = (defKey) => {
    if (!expansionsEnabled || isYear0) return null;
    if (defKey === "totalRev") return "totalRevSummary";
    if ((defKey === "totalCos" || defKey === "totalOverheads") && !isSenior) return defKey;
    return null;
  };

  const getSummaryRowExpNodes = (def, periods, summaryExpKey) => {
    const sExpType = getSummaryDefExpansionType(def.key);
    if (!keyData || !sExpType) return [];
    const subRows =
      def.key === "totalRev"
        ? getSectionSubRows(["income", "revenue", "turnover"], totalRevRow)
        : def.key === "totalCos"
          ? getSectionSubRows(["costs of sale", "cost of sales"], totalCosRow)
          : getSectionSubRows(["overheads"], overheadsRow);
    const buildForGroupBy = (dimId) =>
      buildSummarySectionExpansionNodes({
        summaryKey: def.key,
        groupBy: dimId,
        periods,
        headerMonths,
        yearIdx: activeYearIdx,
        keyData,
        isIncomeMode,
        directCostsMode,
        isRestricted: isSenior,
        subRows,
      });

    if (def.key === "totalRev") {
      const dims = getAvailableGroupDimensions(keyData, { includeLineOption: true, jobsScope: "all" });
      return buildDimensionFolderNodes({
        prefix: summaryExpKey,
        dimensions: dims,
        openMap: expandedSummarySubNodes,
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
    const dateStr = new Date().toISOString().split("T")[0];
    const fyName = (activeYear?.fyLabel || activeYear?.displayTitle || "FY").replace(/\s+/g, "_");
    const exportRows = [];
    exportRows.push([`Performance: ${activeYear?.fyLabel || activeYear?.displayTitle}`]);
    exportRows.push([]);
    exportRows.push(["Metric", ...(activeYear?.headerMonths || []), "", "Total"]);
    (activeYear?.rows || []).forEach((r, rIdx) => {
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
              isRestricted: isSenior,
              isRowRedacted: isPerfRowRedacted(r),
            })
          : null;
        const expRowKey = expType || String(rIdx);
        if (expType && expandedRows[expRowKey]) {
          const nodes = getMainRowExpNodes(r, expType, expRowKey);
          const subCsvRows = flattenExpandedNodesForCsv(nodes, expandedSubNodes, (node) => {
            const labelCell = `${"  ".repeat(node.depth || 1)}${node.label}${node.subLabel ? ` (${node.subLabel})` : ""}`;
            if (node.isDimensionGroup || node.isDimensionEmpty) {
              return [labelCell, ...Array((activeYear?.headerMonths || []).length).fill(""), "", ""];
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

    if (hasFull12Months && summaryRowDefs.length > 0) {
      const appendSummaryCsvSection = (sectionTitle, tableKey, periods) => {
        exportRows.push([]);
        exportRows.push([sectionTitle]);
        exportRows.push(["Metric", ...periods.map((p) => p.fullLabel)]);
        exportRows.push(["Status", ...periods.map((p) => p.status.label)]);
        summaryRowDefs.forEach((def) => {
          if (def.kind === "spacer") return;
          const vals = periods.map((p) => computeSummaryCell(def, p.startIdx, p.endIdx).displayVal);
          exportRows.push([def.row.label, ...vals]);
          const sumKey = `${tableKey}:${def.key}`;
          if (getSummaryDefExpansionType(def.key) && expandedSummaryRows[sumKey]) {
            const nodes = getSummaryRowExpNodes(def, periods, sumKey);
            const subCsvRows = flattenExpandedNodesForCsv(nodes, expandedSummarySubNodes, (node) => {
              const labelCell = `${"  ".repeat(node.depth || 1)}${node.label}${node.subLabel ? ` (${node.subLabel})` : ""}`;
              if (node.isDimensionGroup || node.isDimensionEmpty) {
                return [labelCell, ...Array(periods.length).fill("")];
              }
              return [
                labelCell,
                ...(node.monthlyValues || []).map((v) =>
                  universalFormatMoney(v, 0, currencySymbol, thousandsSeparator)
                ),
              ];
            });
            exportRows.push(...subCsvRows);
          }
        });
      };
      appendSummaryCsvSection("Quarters", "quarters", quarters);
      appendSummaryCsvSection("Halves", "halves", halves);
    }

    downloadCsv(`Pulse_Performance_${fyName}_${dateStr}.csv`, exportRows);
  };

  const renderPeriodSummaryTable = ({ title, tableKey, periods, scrollRef, wrapperClassName }) => {
    if (!hasFull12Months || !periods || periods.length === 0 || summaryRowDefs.length === 0) {
      return null;
    }

    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem", width: "100%" }}>
        <h3 style={{ margin: 0, fontSize: "1.05rem", fontWeight: 700, color: "#0047AB" }}>
          {title}
        </h3>
        <div
          className={wrapperClassName}
          ref={scrollRef}
          onScroll={() => syncHorizontalScroll(scrollRef)}
          style={{
            background: "transparent",
            overflowX: "auto",
            width: "100%",
          }}
        >
          <div className="fy-period-outer" style={{ width: "100%", minWidth: "980px" }}>
            <div
              className="fy-period-card"
              style={{
                width: "92.2%",
                background: "#ffffff",
                borderRadius: "8px",
                boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
                border: "1px solid #e2e8f0",
                overflow: "hidden",
              }}
            >
              <table
                className="fy-period-summary-table"
                style={{
                  width: "100%",
                  borderCollapse: "separate",
                  borderSpacing: 0,
                  tableLayout: "fixed",
                  fontSize: "var(--pma-text-xs, 12px)",
                  fontFamily: "var(--font-pulse-sans)",
                  background: "#ffffff",
                }}
              >
                <colgroup>
                  <col className="fy-col-first" style={{ width: "20.6074%", minWidth: "20.6074%" }} />
                  {headerMonths.map((_, idx) => (
                    <col key={idx} className="fy-col-month" style={{ width: "6.61605%", minWidth: "6.61605%" }} />
                  ))}
                </colgroup>
                <thead>
                  <tr style={{ background: "#0047AB", color: "#ffffff" }}>
                    <th
                      className="fy-col-first"
                      style={{
                        padding: "8px 10px",
                        textAlign: "left",
                        fontWeight: 700,
                        fontSize: "var(--pma-text-xs, 12px)",
                        position: "sticky",
                        left: 0,
                        background: "#0047AB",
                        zIndex: 3,
                        width: "20.6074%",
                      }}
                    />
                    {periods.map((p) => (
                      <th
                        key={p.key}
                        className="fy-period-th"
                        colSpan={p.span}
                        style={{
                          padding: "8px 10px",
                          textAlign: "center",
                          fontWeight: 700,
                          fontSize: "var(--pma-text-xs, 11.5px)",
                          borderLeft: "1px solid rgba(255, 255, 255, 0.18)",
                          whiteSpace: "nowrap",
                          "--period-span": p.span,
                        }}
                      >
                        <span>{p.label}</span>
                        {p.rangeLabel && (
                          <span
                            className="fy-period-range-lbl"
                            style={{
                              marginLeft: "5px",
                              fontSize: "var(--pma-text-2xs, 10.5px)",
                              fontWeight: 500,
                              color: "rgba(255, 255, 255, 0.82)",
                            }}
                          >
                            {p.rangeLabel}
                          </span>
                        )}
                      </th>
                    ))}
                  </tr>

                  <tr style={{ background: "#ffffff", borderBottom: "1px solid #e2e8f0", fontSize: "var(--pma-text-2xs, 10.5px)" }}>
                    <td
                      className="fy-col-first"
                      style={{
                        padding: "5px 10px",
                        position: "sticky",
                        left: 0,
                        background: "#ffffff",
                        zIndex: 3,
                        borderBottom: "1px solid #e2e8f0",
                      }}
                    />
                    {periods.map((p) => (
                      <td
                        key={p.key}
                        className="fy-period-td"
                        colSpan={p.span}
                        title={p.status.tooltip}
                        style={{
                          padding: "5px 10px",
                          textAlign: "center",
                          color: p.status.color,
                          fontWeight: p.status.fontWeight,
                          fontStyle: p.status.fontStyle,
                          background: p.status.colBg,
                          borderLeft: "1px solid #e2e8f0",
                          borderBottom: "1px solid #e2e8f0",
                          "--period-span": p.span,
                        }}
                      >
                        {p.status.label}
                      </td>
                    ))}
                  </tr>
                </thead>

                <tbody>
                  {summaryRowDefs.map((def) => {
                    if (def.kind === "spacer") {
                      return (
                        <tr key={def.key} style={{ height: `${def.height || 10}px`, lineHeight: 0 }}>
                          <td
                            className="fy-col-first"
                            style={{
                              padding: 0,
                              background: "#ffffff",
                              position: "sticky",
                              left: 0,
                              zIndex: 2,
                              border: "none",
                            }}
                          />
                          {periods.map((p) => (
                            <td
                              key={p.key}
                              colSpan={p.span}
                              style={{
                                padding: 0,
                                background: "#ffffff",
                                border: "none",
                                borderLeft: "1px solid #f1f5f9",
                              }}
                            />
                          ))}
                        </tr>
                      );
                    }

                    const label = def.row.label;
                    const rowStyle = getRowStyle(label);
                    const isPctRow = def.kind === "percent" || def.kind === "staffPercent";
                    const isMarginRow = Boolean(rowStyle.isMarginRow);
                    const isMajor = Boolean(def.isMajor && rowStyle.isMajor);
                    const rowHeight = isMajor ? "34px" : isMarginRow ? "28px" : "30px";
                    const sumExpType = getSummaryDefExpansionType(def.key);
                    const sumExpKey = `${tableKey}:${def.key}`;
                    const isSumExpanded = Boolean(sumExpType && expandedSummaryRows[sumExpKey]);
                    const toggleSumRow = () => {
                      if (!sumExpType) return;
                      setExpandedSummaryRows((prev) => ({ ...prev, [sumExpKey]: !prev[sumExpKey] }));
                    };
                    const sumNodes = isSumExpanded ? getSummaryRowExpNodes(def, periods, sumExpKey) : [];

                    return (
                      <React.Fragment key={def.key}>
                      <tr
                        style={{
                          height: rowHeight,
                          borderBottom: isMajor ? "2px solid #cbd5e1" : "1px solid #f1f5f9",
                          background: isMajor ? rowStyle.bg : "#ffffff",
                          fontWeight: isMajor || !isPctRow ? 700 : 400,
                        }}
                      >
                        <td
                          className="fy-col-first"
                          onClick={sumExpType ? toggleSumRow : undefined}
                          style={{
                            padding: isMarginRow ? "4px 10px" : "6px 10px",
                            color: isMajor ? "#ffffff" : rowStyle.color,
                            fontSize: isMajor ? "13px" : isMarginRow ? "11px" : "12px",
                            fontWeight: isMajor ? 700 : isMarginRow ? 400 : 600,
                            paddingLeft: isMarginRow ? "20px" : "10px",
                            fontStyle: isPctRow ? "italic" : "normal",
                            position: "sticky",
                            left: 0,
                            background: isMajor ? rowStyle.bg : "#ffffff",
                            borderLeft: isMarginRow && rowStyle.accentBar ? `4px solid ${rowStyle.accentBar}` : "none",
                            zIndex: 2,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            cursor: sumExpType ? "pointer" : "default",
                            boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                          }}
                          title={label}
                        >
                          {sumExpType && (
                            <SubtleExpansionArrow
                              isExpanded={isSumExpanded}
                              onToggle={toggleSumRow}
                              isMajor={isMajor}
                              leftPx="2px"
                              label={label}
                            />
                          )}
                          {renderResponsiveFinLabel(label)}
                        </td>

                        {periods.map((p) => {
                          const cell = computeSummaryCell(def, p.startIdx, p.endIdx);
                          const colBg = p.status.colBg;
                          const sumSnap = def.row ? buildFyCellCompareSnapshot(def.row, p.startIdx, p.span, p.fullLabel) : null;
                          const sumSelOrder = sumSnap ? compareApi?.getSelectionOrder(sumSnap.id) || 0 : 0;
                          const sumIsSelected = sumSelOrder > 0;
                          const canSelectSum = Boolean(compareApi?.isCompareMode && sumSnap);
                          const sumCompareStyle = getCompareCellOverlayStyle({
                            isSelected: sumIsSelected,
                            isMajor,
                            isCompareMode: Boolean(compareApi?.isCompareMode),
                            isSelectable: Boolean(sumSnap),
                          });

                          if (isMajor) {
                            return (
                              <td
                                key={p.key}
                                className="fy-period-data-td"
                                colSpan={p.span}
                                onClick={(e) => {
                                  if (sumSnap && compareApi?.shouldInterceptCellClick(e)) {
                                    e.stopPropagation();
                                    compareApi.toggleFigure(sumSnap);
                                    return;
                                  }
                                  if (cell.isClickable) {
                                    handleSummaryCellClick(e, def, label, cell.numericVal, p.startIdx, p.span, p.fullLabel);
                                  }
                                }}
                                style={{
                                  padding: "6px 10px",
                                  textAlign: "center",
                                  color: "#ffffff",
                                  fontSize: "var(--pma-text-sm, 13px)",
                                  fontWeight: 700,
                                  background: "transparent",
                                  borderLeft: "1px solid rgba(255, 255, 255, 0.2)",
                                  cursor: cell.isClickable || canSelectSum ? "pointer" : "default",
                                  textDecoration: cell.isClickable && !compareApi?.isCompareMode ? "underline dashed rgba(255,255,255,0.6) 1px" : "none",
                                  textUnderlineOffset: "2px",
                                  whiteSpace: "nowrap",
                                  fontVariantNumeric: "tabular-nums",
                                  ...sumCompareStyle,
                                }}
                              >
                                <CompareSelectionBadge order={sumSelOrder} isMajor={true} />
                                {cell.displayVal}
                              </td>
                            );
                          }

                          if (isMarginRow) {
                            return (
                              <td
                                key={p.key}
                                className="fy-period-data-td"
                                colSpan={p.span}
                                onClick={(e) => {
                                  if (sumSnap && compareApi?.shouldInterceptCellClick(e)) {
                                    e.stopPropagation();
                                    compareApi.toggleFigure(sumSnap);
                                  }
                                }}
                                style={{
                                  padding: "4px 10px",
                                  background: colBg,
                                  borderLeft: "1px solid #e2e8f0",
                                  textAlign: "center",
                                  height: "28px",
                                  cursor: canSelectSum ? "pointer" : "default",
                                  ...sumCompareStyle,
                                }}
                              >
                                <CompareSelectionBadge order={sumSelOrder} isMajor={false} />
                                <div
                                  className="fy-period-margin-pill"
                                  style={{
                                    display: "inline-block",
                                    minWidth: "54px",
                                    padding: "2px 12px",
                                    borderRadius: "4px",
                                    background: cell.badge ? cell.badge.bg : "transparent",
                                    color: cell.badge ? cell.badge.color : "#0047AB",
                                    fontStyle: "italic",
                                    fontSize: "var(--pma-text-xs, 11px)",
                                    fontWeight: cell.badge ? 700 : 400,
                                    fontVariantNumeric: "tabular-nums",
                                    boxSizing: "border-box",
                                    textAlign: "center",
                                  }}
                                >
                                  {cell.displayVal}
                                </div>
                              </td>
                            );
                          }

                          return (
                            <td
                              key={p.key}
                              className="fy-period-data-td"
                              colSpan={p.span}
                              onMouseDown={(e) => {
                                if (sumSnap) compareApi?.handleCompareMouseDown?.(e, sumSnap);
                              }}
                              onClick={(e) => {
                                if (sumSnap && compareApi?.shouldInterceptCellClick(e)) {
                                  e.stopPropagation();
                                  compareApi.toggleFigure(sumSnap);
                                  return;
                                }
                                if (cell.isClickable) {
                                  handleSummaryCellClick(e, def, label, cell.numericVal, p.startIdx, p.span, p.fullLabel);
                                }
                              }}
                              style={{
                                padding: "6px 10px",
                                textAlign: "center",
                                color: rowStyle.color,
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                fontWeight: 600,
                                background: colBg,
                                borderLeft: "1px solid #e2e8f0",
                                cursor: cell.isClickable || canSelectSum ? "pointer" : "default",
                                textDecoration: cell.isClickable && !compareApi?.isCompareMode ? "underline dashed #94a3b8 1px" : "none",
                                textUnderlineOffset: "2px",
                                whiteSpace: "nowrap",
                                fontVariantNumeric: "tabular-nums",
                                transition: "background-color 0.15s ease",
                                ...sumCompareStyle,
                              }}
                              onMouseEnter={(e) => {
                                if (sumSnap) compareApi?.handleCompareMouseEnter?.(e, sumSnap);
                                if (cell.isClickable || canSelectSum) e.currentTarget.style.filter = "brightness(0.92)";
                              }}
                              onMouseLeave={(e) => {
                                if (cell.isClickable || canSelectSum) e.currentTarget.style.filter = "none";
                              }}
                            >
                              <CompareSelectionBadge order={sumSelOrder} isMajor={false} />
                              {cell.displayVal}
                            </td>
                          );
                        })}
                      </tr>
                      {isSumExpanded && (
                        <PerformanceExpandedRows
                          nodes={sumNodes}
                          openMap={expandedSummarySubNodes}
                          onToggleNode={(nKey) =>
                            setExpandedSummarySubNodes((prev) => ({ ...prev, [nKey]: !prev[nKey] }))
                          }
                          monthStatuses={periods.map((p) => p.status.type)}
                          colCount={periods.length}
                          colSpans={periods.map((p) => p.span)}
                          hasTotalCol={false}
                          currencySymbol={currencySymbol}
                          thousandsSeparator={thousandsSeparator}
                          isLoading={!keyData && isLoading}
                          alignSummaryCenter={true}
                          compareApi={compareApi}
                          buildSubCompareSnapshot={(node, pIdx, rawVal) => {
                            const p = periods[pIdx];
                            return p
                              ? buildFySubCompareSnapshot(label, node, p.startIdx, rawVal, p.fullLabel, p.span, `${tableKey}_${p.key}`)
                              : null;
                          }}
                          onCellPopoverClick={(e, node, pIdx, rawVal) =>
                            handleExpandedCellPopover(e, node, pIdx, rawVal, periods[pIdx]?.fullLabel || "")
                          }
                          cellPadding="4px 10px"
                        />
                      )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const fyKpis = showKpis
    ? computePerformanceFyKpis({
        years,
        activeYearIdx,
        data,
        keyData,
        thresholds: data?.thresholds || [],
        currencySymbol,
        thousandsSeparator,
      })
    : null;

  return (
    <div
      className="perf-fy-view-root"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "1.25rem",
        width: "100%",
        fontFamily: "var(--font-pulse-sans)",
        "--fy-month-count": (activeYear?.headerMonths || []).length || 12,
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

      {/* Action Bar (Top header with Title, Actions & Row 2 Year Navigator) */}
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
            Financial year performance
          </h2>

          {/* Action Controls */}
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
                      contextMeta: { fyLabel: fyStr, subView: "dashboard" },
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
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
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
      {showKpis && fyKpis?.cards?.length > 0 && (
        <div
          className="perf-kpi-section"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "6px",
            width: "100%",
          }}
        >
          {fyKpis.contextNote ? (
            <div
              className="perf-kpi-context-note"
              style={{
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 500,
                color: "#64748b",
                lineHeight: "16px",
              }}
            >
              {fyKpis.contextNote}
            </div>
          ) : null}
          <div
            className="portal-kpi-grid"
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
              gap: "12px",
            }}
          >
            {fyKpis.cards.map((card) => (
              <PerformanceKpiCard key={card.key} card={card} />
            ))}
          </div>
        </div>
      )}

      <div className="perf-fy-matrix-scope" style={{ display: "flex", flexDirection: "column", gap: "1.25rem", width: "100%" }}>
      <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", width: "100%" }}>
        {/* Row 2: Financial Year Selector */}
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
            <span
              style={{
                fontSize: "var(--pma-text-xs, 11px)",
                fontWeight: 700,
                color: "#0047AB",
                background: "rgba(0, 71, 171, 0.08)",
                padding: "2px 8px",
                borderRadius: "4px",
              }}
            >
              {activeYear?.fyLabel || activeYear?.displayTitle}
            </span>
          )}
        </div>

        {/* Mobile horizontal scroll hint */}
        <div className="portal-table-scroll-hint">Scroll sideways to view all months →</div>

        {/* Main 12-Month Performance Table */}
        <div style={{ position: "relative", width: "100%", display: "flex", flexDirection: "column", alignItems: "stretch" }}>

        {/* Scrollable Table Container */}
        <div
          className="fy-table-scroll-wrapper"
          ref={tableScrollRef}
          onScroll={() => syncHorizontalScroll(tableScrollRef)}
          style={{
            background: "#ffffff",
            borderRadius: "8px",
            boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
            border: "1px solid #e2e8f0",
            overflowX: "auto",
            WebkitOverflowScrolling: "touch",
            width: "100%",
          }}
        >
          <table
            className="fy-main-table"
            style={{
              width: "100%",
              minWidth: "980px",
              borderCollapse: "separate",
              borderSpacing: 0,
              tableLayout: "fixed",
              fontSize: "var(--pma-text-xs, 12px)",
              fontFamily: "var(--font-pulse-sans)",
              background: "#ffffff",
            }}
          >
            <colgroup>
              <col className="fy-col-first" style={{ width: "19%", minWidth: "19%" }} />
              {activeYear.headerMonths?.map((_, idx) => (
                <col key={idx} className="fy-col-month" style={{ width: "6.1%", minWidth: "6.1%" }} />
              ))}
              <col className="fy-col-total" style={{ width: "7.8%", minWidth: "7.8%" }} />
            </colgroup>
            <thead>
              {/* Row 1: Month Names & FY Total Header (Signature Cobalt Blue #0047AB) */}
              <tr style={{ background: "#0047AB", color: "#ffffff" }}>
                <th
                  className="fy-col-first"
                  style={{
                    padding: "7px 10px",
                    textAlign: "left",
                    fontWeight: 700,
                    fontSize: "var(--pma-text-xs, 12px)",
                    position: "sticky",
                    left: 0,
                    background: "#0047AB",
                    zIndex: 3,
                    width: "19%",
                  }}
                >
                  {/* Empty top-left cell */}
                </th>
                {activeYear.headerMonths?.map((m, idx) => (
                  <th
                    key={idx}
                    className="fy-col-month"
                    style={{
                      padding: "7px 4px",
                      textAlign: "right",
                      fontWeight: 700,
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      width: "6.1%",
                    }}
                  >
                    {m}
                  </th>
                ))}
                <th
                  className="fy-col-total"
                  style={{
                    padding: "7px 10px",
                    textAlign: "right",
                    fontWeight: 800,
                    fontSize: "var(--pma-text-xs, 12px)",
                    background: "#0047AB",
                    width: "7.8%",
                    borderLeft: "1px solid #cbd5e1",
                  }}
                >
                  {activeYear.totalColHeader || "Total"}
                </th>
              </tr>

              {/* Row 2: Status row (Actual vs Forecast) - Distinct Shading for Actuals vs Forecast */}
              <tr style={{ background: "#ffffff", borderBottom: "1px solid #e2e8f0", fontSize: "var(--pma-text-2xs, 10.5px)" }}>
                <td
                  className="fy-col-first"
                  style={{
                    padding: "4px 10px",
                    position: "sticky",
                    left: 0,
                    background: "#ffffff",
                    zIndex: 3,
                    borderBottom: "1px solid #e2e8f0",
                  }}
                >
                  {/* Empty cell, NO Status label */}
                </td>
                {(activeYear.statusValues || activeYear.monthStatuses || []).map((st, idx) => {
                  const raw = String(st || "").trim();
                  const isAct = raw.toLowerCase() === "actual";
                  const text = isAct ? "Actual" : "Forecast";
                  const colBg = isAct ? "#f4f7fa" : "#ffffff";
                  return (
                    <td
                      key={idx}
                      style={{
                        padding: "4px 4px",
                        textAlign: "right",
                        color: isAct ? "#0047AB" : "#64748b",
                        fontWeight: isAct ? 600 : 400,
                        fontStyle: isAct ? "normal" : "italic",
                        background: colBg,
                        borderBottom: "1px solid #e2e8f0",
                      }}
                    >
                      {text}
                    </td>
                  );
                })}
                <td
                  style={{
                    padding: "4px 10px",
                    textAlign: "right",
                    background: "rgba(0, 71, 171, 0.04)",
                    borderLeft: "1px solid #cbd5e1",
                    borderBottom: "1px solid #e2e8f0",
                  }}
                >
                  {/* Empty cell under Total with consistent Total column shading */}
                </td>
              </tr>
            </thead>

            <tbody>
              {activeYear.rows?.map((row, rIdx) => {
                const label = row.label;
                const totalVal = row.totalVal;

                // Detect if this spacer is the gap between Operating Profit % and Staff costs ratio
                let prevLbl = "";
                for (let k = rIdx - 1; k >= 0; k--) {
                  if (activeYear.rows[k]?.label && activeYear.rows[k].label.toLowerCase() !== "hide") {
                    prevLbl = activeYear.rows[k].label.toLowerCase();
                    break;
                  }
                }
                let nextLbl = "";
                for (let k = rIdx + 1; k < activeYear.rows.length; k++) {
                  if (activeYear.rows[k]?.label && activeYear.rows[k].label.toLowerCase() !== "hide") {
                    nextLbl = activeYear.rows[k].label.toLowerCase();
                    break;
                  }
                }
                const isOpToStaffGap =
                  (prevLbl.includes("operating profit %") || prevLbl.includes("operating profit margin")) &&
                  (nextLbl.includes("staff costs to") || nextLbl.includes("staff ratio"));

                if ((label && label.toLowerCase() === "hide") || (!showNBToFind && isNBToFindLabel(label))) {
                  return null;
                }

                // Spacer rows (Clean white for label column, exact continuous shading for month & total columns)
                if (!label) {
                  const spacerHeight = isOpToStaffGap ? 18 : 6;
                  return (
                    <tr key={rIdx} style={{ height: `${spacerHeight}px`, lineHeight: 0 }}>
                      <td
                        className="fy-col-first"
                        style={{
                          padding: 0,
                          background: "#ffffff",
                          position: "sticky",
                          left: 0,
                          zIndex: 2,
                          border: "none",
                        }}
                      />
                      {activeYear.headerMonths?.map((_, mIdx) => {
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
                const isPercentageRow =
                  label.includes("%") ||
                  label.toLowerCase().includes("ratio") ||
                  label.toLowerCase().includes("margin");
                const totalBadge = isPercentageRow ? getMarginBadgeStyle(label, totalVal) : null;
                const isMarginRow = Boolean(rowStyle.isMarginRow);

                // Row height: narrower for KPI margin rows (21px) vs regular (25px) vs major (32px)
                const rowHeight = rowStyle.isMajor ? "32px" : isMarginRow ? "21px" : "25px";
                const fontSize = rowStyle.isMajor ? "13px" : isMarginRow ? "11px" : rowStyle.isHeader ? "11px" : "11.5px";
                const expType = expansionsEnabled && !isYear0 && !rowStyle.isHeader
                  ? getPerformanceRowExpansionType(label, {
                      isNoGrossProfitMode,
                      isRestricted: isSenior,
                      isRowRedacted: isPerfRowRedacted(row),
                    })
                  : null;
                const expRowKey = expType || String(rIdx);
                const isRowExpanded = Boolean(expType && expandedRows[expRowKey]);
                const toggleMainRow = () => {
                  if (!expType) return;
                  setExpandedRows((prev) => ({ ...prev, [expRowKey]: !prev[expRowKey] }));
                };
                const expNodes = isRowExpanded ? getMainRowExpNodes(row, expType, expRowKey) : [];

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
                      className="fy-col-first"
                      onClick={expType ? toggleMainRow : undefined}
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
                          onToggle={toggleMainRow}
                          isMajor={Boolean(rowStyle.isMajor)}
                          label={label}
                        />
                      )}
                      {renderResponsiveFinLabel(label)}
                    </td>

                    {/* 12 Monthly Value Columns */}
                    {row.monthlyValues?.map((val, mIdx) => {
                      const mBadge = isPercentageRow ? getMarginBadgeStyle(label, val) : null;
                      const ddType = !isPercentageRow && !rowStyle.isHeader ? getDeepDiveType(label, { isNoGrossProfitMode }) : null;
                      const normMetric = normalizeComparisonMetric(label);
                      const isCompositeRow = COMPOSITE_METRIC_KEYS.has(normMetric.metricKey);
                      const isClickable = !isYear0 && Boolean((ddType || isCompositeRow) && val && val !== "—" && val !== "" && Math.abs(parseMoney(val, thousandsSeparator)) >= 0.001);
                      const monthLabel = activeYear.headerMonths?.[mIdx] || `Month ${mIdx + 1}`;
                      const displayVal = val === "—" ? "" : formatCurrencyString(val, null, currencySymbol, thousandsSeparator);
                      const st = String((activeYear.statusValues || activeYear.monthStatuses || [])[mIdx] || "").trim().toLowerCase();
                      const isAct = st === "actual";
                      const colBg = isAct ? "#f4f7fa" : "#ffffff";
                      const cellSnap = !rowStyle.isHeader && displayVal ? buildFyCellCompareSnapshot(row, mIdx, 1, monthLabel) : null;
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
                        const cellMathVal = typeof row.monthlyMath?.[mIdx] === "number" ? row.monthlyMath[mIdx] : val;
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
                              if (isClickable) handleCellClick(e, label, cellMathVal, mIdx, monthLabel, row);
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
                      const cellMathVal = typeof row.monthlyMath?.[mIdx] === "number" ? row.monthlyMath[mIdx] : val;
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
                            if (isClickable) handleCellClick(e, label, cellMathVal, mIdx, monthLabel, row);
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

                    {/* FY Total Column (Continuous unbroken Total column shading) */}
                    {(() => {
                      const ddType = !isPercentageRow && !rowStyle.isHeader ? getDeepDiveType(label, { isNoGrossProfitMode }) : null;
                      const normMetric = normalizeComparisonMetric(label);
                      const isCompositeRow = COMPOSITE_METRIC_KEYS.has(normMetric.metricKey);
                      const isClickable = !isYear0 && Boolean((ddType || isCompositeRow) && totalVal && totalVal !== "—" && totalVal !== "" && Math.abs(parseMoney(totalVal, thousandsSeparator)) >= 0.001);
                      const displayTotal = totalVal === "—" ? "" : formatCurrencyString(totalVal, null, currencySymbol, thousandsSeparator);
                      const totalColBg = "rgba(0, 71, 171, 0.04)";
                      const totalPeriodLabel = `${activeYear.fyLabel} Total`;
                      const totalSnap = !rowStyle.isHeader && displayTotal ? buildFyCellCompareSnapshot(row, -1, 1, totalPeriodLabel) : null;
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
                        const totalCellMathVal = typeof row.totalMath === "number" ? row.totalMath : totalVal;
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
                              if (isClickable) handleCellClick(e, label, totalCellMathVal, -1, totalPeriodLabel, row);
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

                      const totalCellMathVal = typeof row.totalMath === "number" ? row.totalMath : totalVal;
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
                            if (isClickable) handleCellClick(e, label, totalCellMathVal, -1, totalPeriodLabel, row);
                          }}
                          style={{
                            padding: "4.5px 10px",
                            textAlign: "right",
                            color: "#0047AB",
                            fontStyle: isPercentageRow ? "italic" : "normal",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            fontWeight: 700,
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
                      monthStatuses={activeYear.statusValues || activeYear.monthStatuses || []}
                      colCount={(activeYear.headerMonths || []).length}
                      hasTotalCol={true}
                      currencySymbol={currencySymbol}
                      thousandsSeparator={thousandsSeparator}
                      isLoading={!keyData && isLoading}
                      compareApi={compareApi}
                      firstColClassName="fy-col-first"
                      buildSubCompareSnapshot={(node, mIdx, rawVal) => {
                        const pLbl =
                          mIdx === -1
                            ? `${activeYear?.fyLabel || "FY"} total`
                            : activeYear?.headerMonths?.[mIdx] || `Month ${mIdx + 1}`;
                        return buildFySubCompareSnapshot(label, node, mIdx, rawVal, pLbl, 1);
                      }}
                      onCellPopoverClick={(e, node, mIdx, rawVal) => {
                        const pLbl =
                          mIdx === -1
                            ? `${activeYear?.fyLabel || "FY"} total`
                            : activeYear?.headerMonths?.[mIdx] || `Month ${mIdx + 1}`;
                        handleExpandedCellPopover(e, node, mIdx, rawVal, pLbl);
                      }}
                    />
                  )}
                  </React.Fragment>
                );
              })}
              {showBelowOpProfit && activeYear?.belowOperatingProfit && (() => {
                const bop = activeYear.belowOperatingProfit;
                const fyHdrMonths = activeYear.headerMonths || [];
                const fyStatuses = activeYear.statusValues || activeYear.monthStatuses || [];
                const fyTotalPeriodLabel = `${activeYear?.fyLabel || "FY"} total`;
                const fmtBopMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);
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
                      <td className="fy-col-first" style={{ padding: 0, background: "#ffffff", position: "sticky", left: 0, zIndex: 2, border: "none" }} />
                      {fyHdrMonths.map((_, mIdx) => {
                        const isAct = String(fyStatuses[mIdx] || "").trim().toLowerCase() === "actual";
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
                            className="fy-col-first"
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
                              boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                            }}
                            title={br.label}
                          >
                            {renderResponsiveFinLabel(br.label)}
                          </td>
                          {fyHdrMonths.map((monthLabel, mIdx) => {
                            const isAct = String(fyStatuses[mIdx] || "").trim().toLowerCase() === "actual";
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
                            onClick={isClickableTax ? (e) => handleCorpTaxCellClick(e, br.taxKind, -1, fyTotalPeriodLabel) : undefined}
                            style={{
                              padding: isPct ? "1px 8px" : "4.5px 10px",
                              textAlign: "right",
                              color: rowColor,
                              fontSize: isMajor ? "13px" : isPct ? "11px" : "11.5px",
                              fontWeight: isMajor ? 800 : br.bold ? 700 : 700,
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
        months={activeYear.headerMonths || []}
        statuses={activeYear.statusValues || activeYear.monthStatuses || []}
        revenue={chartRevVals}
        grossProfit={isNoGrossProfitMode ? [] : chartGpVals}
        operatingProfit={chartOpVals}
        revenueLabel={revenueLabel}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        layout="fy"
        scrollRef={chartScrollRef}
        onScroll={() => syncHorizontalScroll(chartScrollRef)}
      />

      {hasFull12Months && summaryRowDefs.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: "1.75rem", marginTop: "0.75rem" }}>
          {renderPeriodSummaryTable({
            title: "Quarters",
            tableKey: "quarters",
            periods: quarters,
            scrollRef: quartersScrollRef,
            wrapperClassName: "fy-quarters-scroll-wrapper",
          })}
          {renderPeriodSummaryTable({
            title: "Halves",
            tableKey: "halves",
            periods: halves,
            scrollRef: halvesScrollRef,
            wrapperClassName: "fy-halves-scroll-wrapper",
          })}
        </div>
      )}
      </div>

      <style jsx>{`
        .portal-table-scroll-hint {
          display: none;
        }
        .perf-fy-view-root :global(.perf-lbl-mobile) {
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
          .perf-fy-view-root :global(.perf-lbl-desktop) {
            display: none !important;
          }
          .perf-fy-view-root :global(.perf-lbl-mobile) {
            display: inline !important;
          }
          .perf-fy-matrix-scope {
            container-type: inline-size;
          }
          .perf-fy-matrix-scope > * {
            --fy-sticky-w: 135px;
            --fy-month-w: calc((100vw - 34px - 135px) / 3);
            --fy-total-w: calc((100vw - 34px - 135px) / 3);
          }
          @supports (width: 100cqi) {
            .perf-fy-matrix-scope > * {
              --fy-month-w: calc((100cqi - 2px - 135px) / 3);
              --fy-total-w: calc((100cqi - 2px - 135px) / 3);
            }
          }
          .perf-fy-view-root :global(.fy-main-table) {
            width: calc(var(--fy-sticky-w, 135px) + var(--fy-month-count, 12) * var(--fy-month-w, 76px) + var(--fy-total-w, 76px)) !important;
            min-width: calc(var(--fy-sticky-w, 135px) + var(--fy-month-count, 12) * var(--fy-month-w, 76px) + var(--fy-total-w, 76px)) !important;
            max-width: calc(var(--fy-sticky-w, 135px) + var(--fy-month-count, 12) * var(--fy-month-w, 76px) + var(--fy-total-w, 76px)) !important;
          }
          .perf-fy-view-root :global(.fy-col-first) {
            width: var(--fy-sticky-w, 135px) !important;
            min-width: var(--fy-sticky-w, 135px) !important;
            max-width: var(--fy-sticky-w, 135px) !important;
            white-space: normal !important;
            line-height: 1.2 !important;
            overflow: visible !important;
            text-overflow: clip !important;
          }
          .perf-fy-view-root :global(.fy-col-month) {
            width: var(--fy-month-w, 76px) !important;
            min-width: var(--fy-month-w, 76px) !important;
            max-width: var(--fy-month-w, 76px) !important;
          }
          .perf-fy-view-root :global(.fy-col-total) {
            width: var(--fy-total-w, 76px) !important;
            min-width: var(--fy-total-w, 76px) !important;
            max-width: var(--fy-total-w, 76px) !important;
          }
          .perf-fy-view-root :global(.fy-quarters-scroll-wrapper),
          .perf-fy-view-root :global(.fy-halves-scroll-wrapper) {
            background: #ffffff !important;
            border: 1px solid #e2e8f0 !important;
            border-radius: 8px !important;
            box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05) !important;
            width: 100% !important;
            max-width: 100% !important;
            overflow-x: hidden !important;
          }
          .perf-fy-view-root :global(.fy-period-outer) {
            min-width: 0 !important;
            width: 100% !important;
            max-width: 100% !important;
            background: transparent !important;
          }
          .perf-fy-view-root :global(.fy-period-card) {
            width: 100% !important;
            min-width: 0 !important;
            max-width: 100% !important;
            overflow: hidden !important;
            border: none !important;
            border-radius: 0 !important;
            box-shadow: none !important;
          }
          .perf-fy-view-root :global(.fy-period-summary-table) {
            width: 100% !important;
            min-width: 0 !important;
            max-width: 100% !important;
          }
          .perf-fy-view-root :global(.fy-period-summary-table .fy-col-first) {
            width: 104px !important;
            min-width: 104px !important;
            max-width: 104px !important;
            padding-left: 8px !important;
            padding-right: 4px !important;
            font-size: 10.5px !important;
            line-height: 1.2 !important;
            white-space: normal !important;
          }
          .perf-fy-view-root :global(.fy-period-summary-table .fy-col-month) {
            width: calc((100% - 104px) / 12) !important;
            min-width: 0 !important;
            max-width: none !important;
          }
          .perf-fy-view-root :global(.fy-period-th),
          .perf-fy-view-root :global(.fy-period-td) {
            width: calc(var(--period-span, 3) * (100% - 104px) / 12) !important;
            min-width: 0 !important;
            max-width: none !important;
            padding: 5px 2px !important;
            white-space: normal !important;
            line-height: 1.2 !important;
          }
          .perf-fy-view-root :global(.fy-period-range-lbl) {
            display: block !important;
            margin-left: 0 !important;
            margin-top: 1px !important;
            font-size: 8.5px !important;
            white-space: nowrap !important;
          }
          .perf-fy-view-root :global(.fy-period-td) {
            font-size: 9.5px !important;
            padding: 3px 2px !important;
          }
          .perf-fy-view-root :global(.fy-period-summary-table tbody td:not(.fy-col-first)) {
            padding-left: 2px !important;
            padding-right: 2px !important;
            font-size: 10.5px !important;
          }
          .perf-fy-view-root :global(.fy-period-margin-pill) {
            min-width: 38px !important;
            padding: 1.5px 5px !important;
            font-size: 10px !important;
          }
        }
        @media (orientation: landscape) and (max-height: 600px) {
          .perf-fy-view-root :global(.fy-table-scroll-wrapper),
          .perf-fy-view-root :global(.fy-quarters-scroll-wrapper),
          .perf-fy-view-root :global(.fy-halves-scroll-wrapper),
          .perf-fy-view-root :global(.fy-chart-scroll-wrapper) {
            margin: 0 !important;
            width: 100% !important;
          }
        }
        @media (max-width: 768px) and (orientation: portrait) {
          .perf-fy-view-root :global(.fy-table-scroll-wrapper),
          .perf-fy-view-root :global(.fy-quarters-scroll-wrapper),
          .perf-fy-view-root :global(.fy-halves-scroll-wrapper),
          .perf-fy-view-root :global(.fy-chart-scroll-wrapper) {
            margin: 0 !important;
            width: 100% !important;
          }
        }
      `}</style>
    </div>
  );
}
