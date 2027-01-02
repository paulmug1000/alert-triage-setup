import React, { useState, useEffect, useRef } from "react";
import { formatMoney as universalFormatMoney } from "../../services/deepDiveHelper";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";
import { buildWeeklyRunningBalanceRows, formatPulseDateDmy } from "../../utils/cashflowHorizonAndBasisHelper";
import {
  buildWeeklyItemPopover,
  buildWeeklyRunningBalancePopover,
  buildWeeklySummaryCellPopover,
  resolveWeeklyItemDisplayLabel,
} from "../../utils/weeklyCashflowPopoverHelper";
import { usePortalJobModal } from "../../contexts/PortalJobModalContext";
import DeepDivePopover from "../portal/DeepDivePopover";
import Spinner from "../Spinner";

const weeklyPopoverTriggerStyle = {
  cursor: "pointer",
  textDecoration: "underline dashed #94a3b8 1px",
  textUnderlineOffset: "2px",
};

const weeklyJobLinkBtnStyle = {
  background: "none",
  border: "none",
  padding: 0,
  margin: 0,
  font: "inherit",
  color: "#0047AB",
  textAlign: "left",
  cursor: "pointer",
  textDecoration: "underline",
  textDecorationColor: "rgba(0, 71, 171, 0.32)",
  textUnderlineOffset: "2px",
};

const weeklyItemLabelBtnStyle = {
  background: "none",
  border: "none",
  padding: 0,
  margin: 0,
  font: "inherit",
  color: "inherit",
  textAlign: "left",
  cursor: "pointer",
};

function computeNiceAxisScale(rawMinVal, rawMaxVal, targetTicks = 6) {
  const safeMin = Number.isFinite(rawMinVal) ? rawMinVal : 0;
  const safeMax = Number.isFinite(rawMaxVal) ? rawMaxVal : 10000;
  const span = Math.max(1000, safeMax - safeMin);
  const roughStep = span / Math.max(3, targetTicks);
  const mag = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const norm = roughStep / mag;
  let factor = 10;
  if (norm <= 1) factor = 1;
  else if (norm <= 2) factor = 2;
  else if (norm <= 2.5) factor = 2.5;
  else if (norm <= 5) factor = 5;
  const niceStep = factor * mag;
  const niceMin = Math.floor(safeMin / niceStep) * niceStep;
  const niceMax = Math.ceil(safeMax / niceStep) * niceStep;
  const ticks = [];
  for (let t = niceMin; t <= niceMax + niceStep * 0.01; t += niceStep) {
    ticks.push(Math.round(t));
  }
  return { niceMin, niceMax, niceStep, ticks };
}

export function WeeklyKpiStrip({
  weeklyData = null,
  reserveThreshold = null,
  currencySymbol = "£",
  thousandsSeparator = ",",
}) {
  const summary = weeklyData?.summary || {};
  const fmt = (val) => universalFormatMoney(val, 0, currencySymbol, thousandsSeparator);
  const fmtSigned = (val) => {
    const r = Math.round(Number(val) || 0);
    if (r === 0) return fmt(0);
    return r > 0 ? `+${fmt(r)}` : `-${fmt(Math.abs(r))}`;
  };
  const isLowNegative = (summary.lowestDailyBalance || 0) < 0;
  const isLowReserveBreach =
    !isLowNegative &&
    Boolean(reserveThreshold && (summary.lowestDailyBalance || 0) < reserveThreshold);

  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "10px", width: "100%", maxWidth: "100%", minWidth: 0, boxSizing: "border-box" }}>
      <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", minWidth: 0 }}>
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569" }}>Opening balance</div>
        <div className="portal-kpi-value" style={{ fontSize: "1.25rem", fontWeight: 800, color: (summary.openingBalance || 0) < 0 ? "#dc2626" : "#0047AB", fontVariantNumeric: "tabular-nums" }}>
          {fmt(summary.openingBalance || 0)}
        </div>
        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>From {formatPulseDateDmy(weeklyData?.todayYmd)}</div>
      </div>
      <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", minWidth: 0 }}>
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569" }}>13-week net movement</div>
        <div className="portal-kpi-value" style={{ fontSize: "1.25rem", fontWeight: 800, color: (summary.net13WeekMovement || 0) < 0 ? "#dc2626" : "#15803d", fontVariantNumeric: "tabular-nums" }}>
          {fmtSigned(summary.net13WeekMovement || 0)}
        </div>
        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>91-day rolling window</div>
      </div>
      <div className="portal-kpi-card" style={{ background: "#ffffff", border: `1px solid ${isLowNegative ? "#fecaca" : isLowReserveBreach ? "#bae6fd" : "#e2e8f0"}`, borderRadius: "10px", padding: "10px 14px", minWidth: 0 }}>
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569" }}>Lowest intra-week balance</div>
        <div className="portal-kpi-value" style={{ fontSize: "1.25rem", fontWeight: 800, color: isLowNegative ? "#dc2626" : isLowReserveBreach ? "#0369a1" : "#0f172a", fontVariantNumeric: "tabular-nums" }}>
          {fmt(summary.lowestDailyBalance || 0)}
        </div>
        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: (summary.lowestDailyBalance || 0) < 0 ? "#b91c1c" : "#64748b" }}>
          On {formatPulseDateDmy(summary.lowestDailyDate)}
        </div>
      </div>
      <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", minWidth: 0 }}>
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569" }}>Week 13 closing balance</div>
        <div className="portal-kpi-value" style={{ fontSize: "1.25rem", fontWeight: 800, color: (summary.endOf13WeekBalance || 0) < 0 ? "#dc2626" : "#15803d", fontVariantNumeric: "tabular-nums" }}>
          {fmt(summary.endOf13WeekBalance || 0)}
        </div>
        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
          {summary.learnedOverheadDayCount > 0
            ? `${summary.learnedOverheadDayCount} learned debit day(s)`
            : "Estimated weekly spread"}
        </div>
      </div>
    </div>
  );
}

export default function WeeklyCashflowView({
  weeklyData = null,
  baselineWeeklyData = null,
  activeScenarioKey = "",
  activeScenarioLabel = "",
  comparisonSeries = null,
  isLoading = false,
  error = "",
  reserveThreshold = null,
  reserveBasisText = "",
  currencySymbol = "£",
  thousandsSeparator = ",",
  showKpis = true,
  keyData = null,
  isSenior = false,
  isTransfersMode = undefined,
  taxBillMetaByMonth = null,
  disableJobLinks = false,
  onRetry,
}) {
  const { openJobModal } = usePortalJobModal();
  const canOpenJobModal = Boolean(!disableJobLinks && typeof openJobModal === "function");
  const effectiveTransfersMode = Boolean(
    isTransfersMode !== undefined ? isTransfersMode : weeklyData?.isTransfersMode
  );
  const [expandedWeekIdx, setExpandedWeekIdx] = useState(null);
  const [hoveredIdx, setHoveredIdx] = useState(null);
  const [reserveHoverSource, setReserveHoverSource] = useState(null);
  const [activePopover, setActivePopover] = useState(null);
  const chartContainerRef = useRef(null);
  const [chartBoxWidth, setChartBoxWidth] = useState(0);
  const weeks = Array.isArray(weeklyData?.weeks) ? weeklyData.weeks : [];

  useEffect(() => {
    setActivePopover(null);
  }, [weeklyData?.todayYmd, weeklyData?.basisKey, activeScenarioKey]);

  useEffect(() => {
    setActivePopover((prev) => {
      if (!prev?.isOpen || !prev._sourceSpec) return prev;
      const spec = prev._sourceSpec;
      const targetWeek = spec.weekIndex !== undefined
        ? weeks.find((wk) => wk.weekIndex === spec.weekIndex) || spec.week
        : spec.week;
      if (!targetWeek) return prev;
      let nextData = null;
      if (spec.kind === "summary") {
        nextData = buildWeeklySummaryCellPopover({
          columnKey: spec.columnKey,
          week: targetWeek,
          weeks,
          weeklyData,
          keyData,
          reserveThreshold,
          isSenior,
          isTransfersMode: effectiveTransfersMode,
          currencySymbol,
          thousandsSeparator,
        });
      } else if (spec.kind === "item") {
        const freshItem = (targetWeek.items || []).find((it) => it?.id === spec.item?.id) || spec.item;
        nextData = buildWeeklyItemPopover({
          item: freshItem,
          week: targetWeek,
          weeklyData,
          keyData,
          taxBillMetaByMonth,
          isSenior,
          isTransfersMode: effectiveTransfersMode,
          currencySymbol,
          thousandsSeparator,
        });
      }
      if (!nextData) return prev;
      return {
        ...prev,
        title: nextData.title,
        period: nextData.period,
        total: nextData.total,
        items: nextData.items || [],
        sections: nextData.sections || null,
        jobTarget: nextData.jobTarget || null,
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyData, effectiveTransfersMode, isSenior, taxBillMetaByMonth]);

  const openSummaryPopover = (e, columnKey, week) => {
    e.stopPropagation();
    const rect = e.currentTarget?.getBoundingClientRect?.();
    if (!rect) return;
    const pop = buildWeeklySummaryCellPopover({
      columnKey,
      week,
      weeks,
      weeklyData,
      keyData,
      reserveThreshold,
      isSenior,
      isTransfersMode: effectiveTransfersMode,
      currencySymbol,
      thousandsSeparator,
    });
    if (!pop) return;
    setActivePopover({
      isOpen: true,
      targetRect: rect,
      title: pop.title,
      period: pop.period,
      total: pop.total,
      items: pop.items || [],
      sections: pop.sections || null,
      jobTarget: pop.jobTarget || null,
      _sourceSpec: { kind: "summary", columnKey, weekIndex: week.weekIndex, week },
    });
  };

  const openItemPopover = (e, item, week) => {
    e.stopPropagation();
    const rect = e.currentTarget?.getBoundingClientRect?.();
    if (!rect) return;
    const pop = buildWeeklyItemPopover({
      item,
      week,
      weeklyData,
      keyData,
      taxBillMetaByMonth,
      isSenior,
      isTransfersMode: effectiveTransfersMode,
      currencySymbol,
      thousandsSeparator,
    });
    if (!pop) return;
    setActivePopover({
      isOpen: true,
      targetRect: rect,
      title: pop.title,
      period: pop.period,
      total: pop.total,
      items: pop.items || [],
      sections: pop.sections || null,
      jobTarget: pop.jobTarget || null,
      _sourceSpec: { kind: "item", item, weekIndex: week.weekIndex, week },
    });
  };

  const openRunningBalancePopover = (e, row, rowIndex, breakdown, week) => {
    e.stopPropagation();
    const rect = e.currentTarget?.getBoundingClientRect?.();
    if (!rect) return;
    const pop = buildWeeklyRunningBalancePopover({
      row,
      rowIndex,
      breakdown,
      week,
      isTransfersMode: effectiveTransfersMode,
      isSenior,
      currencySymbol,
      thousandsSeparator,
    });
    if (!pop) return;
    setActivePopover({
      isOpen: true,
      targetRect: rect,
      title: pop.title,
      period: pop.period,
      total: pop.total,
      items: pop.items || [],
      sections: pop.sections || null,
      jobTarget: pop.jobTarget || null,
      _sourceSpec: { kind: "running", weekIndex: week.weekIndex, rowIndex },
    });
  };

  const handleOpenJobDirect = (e, jobTarget) => {
    e.stopPropagation();
    if (!canOpenJobModal || !jobTarget) return;
    setActivePopover(null);
    openJobModal(jobTarget);
  };

  const renderItemTransactionLabel = (it, week) => {
    const displayLabel = resolveWeeklyItemDisplayLabel(it, { isTransfersMode: effectiveTransfersMode });
    const hasJobLink = Boolean(canOpenJobModal && it?.jobTarget);
    const isDirectCost = String(it?.category || "") === "direct_cost";
    const jobLinkText = it?.jobName
      ? `${formatClientNameDisplay(it?.customerName)} – ${it.jobName}`
      : formatClientNameDisplay(it?.customerName);

    if (hasJobLink && !isDirectCost) {
      return (
        <button
          type="button"
          onClick={(e) => handleOpenJobDirect(e, it.jobTarget)}
          title="Open job details"
          style={{ ...weeklyJobLinkBtnStyle, fontWeight: 700 }}
        >
          {displayLabel}
        </button>
      );
    }

    if (hasJobLink && isDirectCost) {
      return (
        <>
          <button
            type="button"
            onClick={(e) => openItemPopover(e, it, week)}
            title="View transaction breakdown"
            style={{ ...weeklyItemLabelBtnStyle, fontWeight: 700 }}
          >
            {displayLabel}
          </button>
          <span style={{ color: "#64748b" }}>{" · "}</span>
          <button
            type="button"
            onClick={(e) => handleOpenJobDirect(e, it.jobTarget)}
            title="Open job details"
            style={weeklyJobLinkBtnStyle}
          >
            {jobLinkText}
          </button>
        </>
      );
    }

    return (
      <button
        type="button"
        onClick={(e) => openItemPopover(e, it, week)}
        title="View transaction breakdown"
        style={{ ...weeklyItemLabelBtnStyle, fontWeight: 700 }}
      >
        {displayLabel}
      </button>
    );
  };

  useEffect(() => {
    const el = chartContainerRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.round(el.getBoundingClientRect().width || 0);
      if (w > 0) {
        setChartBoxWidth((prev) => (prev === w ? prev : w));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [weeks.length]);

  const fmt = (val) => universalFormatMoney(val, 0, currencySymbol, thousandsSeparator);
  const fmtSigned = (val) => {
    const r = Math.round(Number(val) || 0);
    if (r === 0) return fmt(0);
    return r > 0 ? `+${fmt(r)}` : `-${fmt(Math.abs(r))}`;
  };
  const fmtShort = (n) => {
    if (n === 0) return `${currencySymbol}0`;
    const abs = Math.abs(n);
    if (abs >= 1000000) return `${n < 0 ? "-" : ""}${currencySymbol}${(abs / 1000000).toFixed(abs % 1000000 === 0 ? 0 : 1)}m`;
    if (abs >= 1000) {
      const k = abs / 1000;
      return `${n < 0 ? "-" : ""}${currencySymbol}${Number.isInteger(k) ? k : k.toFixed(1)}k`;
    }
    return `${n < 0 ? "-" : ""}${currencySymbol}${Math.round(abs)}`;
  };

  if (isLoading && !weeklyData) {
    return (
      <div style={{ padding: "48px 24px", textAlign: "center", color: "#64748b", display: "flex", alignItems: "center", justifyContent: "center", gap: "10px" }}>
        <Spinner size={18} color="#0047AB" />
        <span>Loading 13-week treasury forecast...</span>
      </div>
    );
  }

  if (error && !weeklyData) {
    return (
      <div style={{ padding: "16px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", color: "#991b1b", fontSize: "var(--pma-text-base, 13px)", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px" }}>
        <span>{error}</span>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            style={{ padding: "5px 12px", borderRadius: "6px", border: "1px solid #fca5a5", background: "#ffffff", color: "#991b1b", fontWeight: 600, cursor: "pointer" }}
          >
            Try again
          </button>
        )}
      </div>
    );
  }

  if (weeks.length === 0) {
    return (
      <div style={{ padding: "32px", textAlign: "center", background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
        No weekly cashflow data available yet for this workspace.
      </div>
    );
  }

  const openingAnchorBal = Number(weeklyData?.summary?.openingBalance ?? weeks[0]?.openingBalance) || 0;
  const chartPoints = [
    {
      pointIndex: 0,
      isOpeningPoint: true,
      dateYmd: weeks[0].startYmd,
      closingBalance: openingAnchorBal,
      lowestDailyBalance: openingAnchorBal,
      week: weeks[0],
    },
    ...weeks.map((w, idx) => ({
      pointIndex: idx + 1,
      isOpeningPoint: false,
      dateYmd: w.endYmd,
      closingBalance: Number(w.closingBalance) || 0,
      lowestDailyBalance: Number(w.lowestDailyBalance) || 0,
      week: w,
    })),
  ];
  const closingVals = chartPoints.map((pt) => pt.closingBalance);
  const troughVals = chartPoints.map((pt) => pt.lowestDailyBalance);
  const baselineVals =
    Array.isArray(baselineWeeklyData?.weeks) && baselineWeeklyData.weeks.length === weeks.length
      ? [
          Number(baselineWeeklyData?.summary?.openingBalance ?? baselineWeeklyData.weeks[0]?.openingBalance) || 0,
          ...baselineWeeklyData.weeks.map((w) => Number(w.closingBalance) || 0),
        ]
      : null;
  const resolvedScenarioKey = activeScenarioKey || comparisonSeries?.activeScenarioKey || "";
  const activeCurveColor =
    resolvedScenarioKey === "excl_pipeline"
      ? "#9900ff"
      : resolvedScenarioKey === "incl_pipeline"
        ? "#e69138"
        : resolvedScenarioKey === "incl_new_business"
          ? "#0d9488"
          : "#0047AB";
  const curveLegendLabel = activeScenarioLabel ? `${activeScenarioLabel} (closing)` : "Week closing";
  const allChartVals = [
    ...closingVals,
    ...troughVals,
    ...(baselineVals || []),
    0,
    ...(reserveThreshold && reserveThreshold > 0 ? [reserveThreshold] : []),
  ];
  const { niceMin, niceMax, ticks: yTicks } = computeNiceAxisScale(
    Math.min(...allChartVals),
    Math.max(...allChartVals),
    6
  );
  const effRange = Math.max(1, niceMax - niceMin);

  const fallbackW =
    typeof window !== "undefined" && window.innerWidth > 0
      ? Math.min(960, Math.max(280, window.innerWidth - 48))
      : 960;
  const effectiveW = chartBoxWidth > 0 ? chartBoxWidth : fallbackW;
  const isMobileChart = effectiveW < 520;
  const isTabletChart = effectiveW >= 520 && effectiveW < 920;
  const svgW = Math.max(260, Math.round(effectiveW));
  const svgH = isMobileChart ? 232 : 280;
  const padL = isMobileChart ? 42 : 62;
  const padR = isMobileChart ? 12 : 32;
  const padT = isMobileChart ? 16 : 20;
  const padB = isMobileChart ? 32 : 42;
  const labelStep = isMobileChart ? 3 : isTabletChart ? 2 : 1;
  const getX = (i) => padL + (i / Math.max(1, chartPoints.length - 1)) * (svgW - padL - padR);
  const getY = (v) => padT + (1 - (v - niceMin) / effRange) * (svgH - padT - padB);
  const toPath = (arr) => arr.map((v, i) => `${i === 0 ? "M" : "L"} ${getX(i).toFixed(1)} ${getY(v).toFixed(1)}`).join(" ");
  const hoveredPoint = hoveredIdx !== null ? chartPoints[hoveredIdx] || null : null;
  const hoveredWeek = hoveredPoint?.week || null;
  const stepW = (svgW - padL - padR) / Math.max(1, chartPoints.length - 1);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "1rem", width: "100%", maxWidth: "100%", minWidth: 0, boxSizing: "border-box" }}>
      {showKpis && (
        <WeeklyKpiStrip
          weeklyData={weeklyData}
          reserveThreshold={reserveThreshold}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
        />
      )}

      {/* 13-week Balance & Trough Chart */}
      <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: isMobileChart ? "12px 10px" : "14px 18px", width: "100%", maxWidth: "100%", minWidth: 0, boxSizing: "border-box" }}>
        <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", marginBottom: "6px", flexWrap: "wrap", gap: "8px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "14px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569", flexWrap: "wrap" }}>
            <span>
              <span style={{ display: "inline-block", width: "12px", height: "3px", background: activeCurveColor, marginRight: "5px", verticalAlign: "middle", borderRadius: "2px" }} />
              {curveLegendLabel}
            </span>
            <span><span style={{ display: "inline-block", width: "12px", height: "0", borderTop: "2px dotted #0284c7", marginRight: "5px", verticalAlign: "middle" }} />Intra-week low</span>
            {reserveThreshold && reserveThreshold > 0 && (
              <span
                style={{ position: "relative", cursor: reserveBasisText ? "help" : "default", display: "inline-flex", alignItems: "center" }}
                onMouseEnter={() => reserveBasisText && setReserveHoverSource("legend")}
                onMouseLeave={() => setReserveHoverSource((p) => (p === "legend" ? null : p))}
              >
                <span style={{ display: "inline-block", width: "12px", height: "0", borderTop: "2px dashed #d97706", marginRight: "5px", verticalAlign: "middle" }} />
                Min reserve ({fmt(reserveThreshold)})
                {reserveHoverSource === "legend" && reserveBasisText && (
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
                      fontSize: "var(--pma-text-xs, 11px)",
                      boxShadow: "0 4px 12px rgba(15, 23, 42, 0.22)",
                      maxWidth: "calc(100vw - 32px)",
                      whiteSpace: isMobileChart ? "normal" : "nowrap",
                      zIndex: 25,
                      pointerEvents: "none",
                      lineHeight: 1.4,
                    }}
                  >
                    <div style={{ fontWeight: 700, color: "#fcd34d" }}>Reserve target: {fmt(reserveThreshold)}</div>
                    <div style={{ color: "#e2e8f0" }}>{reserveBasisText}</div>
                  </div>
                )}
              </span>
            )}
            {baselineVals && weeklyData?.hasSandboxOverlay && (
              <span><span style={{ display: "inline-block", width: "12px", height: "0", borderTop: "2px dashed #94a3b8", marginRight: "5px", verticalAlign: "middle" }} />Baseline</span>
            )}
          </div>
        </div>
        <div ref={chartContainerRef} style={{ width: "100%", maxWidth: "100%", minWidth: 0, position: "relative" }}>
            <svg viewBox={`0 0 ${svgW} ${svgH}`} style={{ width: "100%", height: "auto", display: "block" }}>
              {/* Horizontal gridlines & round-number Y-axis ticks */}
              {yTicks.map((yVal) => {
                const yPos = getY(yVal);
                return (
                  <g key={yVal}>
                    <line
                      x1={padL}
                      y1={yPos}
                      x2={svgW - padR}
                      y2={yPos}
                      stroke={yVal === 0 ? "#cbd5e1" : "#f1f5f9"}
                      strokeWidth={yVal === 0 ? "1.25" : "1"}
                    />
                    <text x={padL - (isMobileChart ? 6 : 10)} y={yPos + 4} textAnchor="end" fontSize={isMobileChart ? "10" : "11"} fontWeight="600" fill="#64748b">
                      {fmtShort(yVal)}
                    </text>
                  </g>
                );
              })}

              {/* Sub-zero shading and zero dashed marker */}
              {niceMin < 0 && (
                <rect
                  x={padL}
                  y={getY(Math.min(0, niceMax))}
                  width={Math.max(0, svgW - padL - padR)}
                  height={Math.max(0, svgH - padB - getY(Math.min(0, niceMax)))}
                  fill="rgba(220, 38, 38, 0.06)"
                />
              )}
              {niceMin <= 0 && niceMax >= 0 && (
                <line
                  x1={padL}
                  y1={getY(0)}
                  x2={svgW - padR}
                  y2={getY(0)}
                  stroke="#dc2626"
                  strokeOpacity="0.45"
                  strokeWidth="1.25"
                  strokeDasharray="4 4"
                />
              )}

              {/* Minimum cash reserve threshold line */}
              {reserveThreshold && reserveThreshold > 0 && reserveThreshold >= niceMin && reserveThreshold <= niceMax && (
                <g>
                  <line
                    x1={padL}
                    y1={getY(reserveThreshold)}
                    x2={svgW - padR}
                    y2={getY(reserveThreshold)}
                    stroke="#d97706"
                    strokeWidth="1.5"
                    strokeDasharray="6 4"
                  />
                  <text x={svgW - padR - 4} y={getY(reserveThreshold) - 6} textAnchor="end" fontSize="10.5" fontWeight="700" fill="#b45309">
                    Reserve {fmtShort(reserveThreshold)}
                  </text>
                </g>
              )}

              {/* Hover guide line */}
              {hoveredIdx !== null && (
                <line
                  x1={getX(hoveredIdx)}
                  y1={padT}
                  x2={getX(hoveredIdx)}
                  y2={svgH - padB}
                  stroke="#94a3b8"
                  strokeWidth="1"
                  strokeDasharray="3 3"
                />
              )}

              {baselineVals && weeklyData?.hasSandboxOverlay && (
                <path d={toPath(baselineVals)} fill="none" stroke="#94a3b8" strokeWidth="1.5" strokeDasharray="4 4" />
              )}
              <path d={toPath(troughVals)} fill="none" stroke="#0284c7" strokeWidth="1.75" strokeDasharray="2 3" />
              <path d={toPath(closingVals)} fill="none" stroke={activeCurveColor} strokeWidth="2.5" strokeLinejoin="round" />

              {chartPoints.map((pt, i) => {
                const cx = getX(i);
                const cyClose = getY(pt.closingBalance);
                const cyLow = getY(pt.lowestDailyBalance);
                const isHover = hoveredIdx === i;
                const hasDip = !pt.isOpeningPoint && pt.lowestDailyBalance < pt.closingBalance - 1;
                const hitX = Math.max(padL - 10, cx - stepW / 2);
                const hitW = Math.min(svgW - padR + 10 - hitX, stepW);
                const isFirst = i === 0;
                const isLast = i === chartPoints.length - 1;
                const showLabel =
                  isLast ||
                  (i % labelStep === 0 && (labelStep === 1 || chartPoints.length - 1 - i >= 2));
                const labelAnchor = isMobileChart || isTabletChart ? (isFirst ? "start" : isLast ? "end" : "middle") : "middle";
                const labelX = isMobileChart || isTabletChart ? (isFirst ? Math.max(2, cx - 6) : isLast ? Math.min(svgW - 2, cx + 4) : cx) : cx;
                return (
                  <g key={pt.isOpeningPoint ? `open_${pt.dateYmd}` : `close_${pt.dateYmd}`}>
                    {hasDip && (
                      <circle
                        cx={cx}
                        cy={cyLow}
                        r={isHover ? "4.5" : isMobileChart ? "2.5" : "3"}
                        fill={pt.lowestDailyBalance < 0 ? "#dc2626" : "#0284c7"}
                        stroke="#ffffff"
                        strokeWidth="1.5"
                      />
                    )}
                    <circle
                      cx={cx}
                      cy={cyClose}
                      r={isHover ? "5.5" : isMobileChart ? "3" : "4"}
                      fill={pt.closingBalance < 0 ? "#dc2626" : activeCurveColor}
                      stroke="#ffffff"
                      strokeWidth="1.5"
                    />
                    {showLabel && (
                      <text
                        x={labelX}
                        y={svgH - (isMobileChart ? 10 : 14)}
                        textAnchor={labelAnchor}
                        fontSize={isMobileChart ? "10" : "10.5"}
                        fontWeight={isHover ? "700" : "600"}
                        fill={isHover ? "#0047AB" : "#64748b"}
                      >
                        {pt.isOpeningPoint ? formatPulseDateDmy(pt.week.startYmd) : formatPulseDateDmy(pt.dateYmd)}
                      </text>
                    )}
                    <rect
                      x={hitX}
                      y={padT}
                      width={Math.max(16, hitW)}
                      height={svgH - padT - padB}
                      fill="transparent"
                      style={{ cursor: "pointer" }}
                      onMouseEnter={() => setHoveredIdx(i)}
                      onMouseLeave={() => setHoveredIdx(null)}
                      onClick={() => {
                        setHoveredIdx((p) => (p === i ? null : i));
                        if (pt.week) {
                          setExpandedWeekIdx((p) => (p === pt.week.weekIndex ? null : pt.week.weekIndex));
                        }
                      }}
                    />
                  </g>
                );
              })}

              {/* Reserve label hover target rendered above weekly column hit rects */}
              {reserveThreshold && reserveThreshold > 0 && reserveThreshold >= niceMin && reserveThreshold <= niceMax && reserveBasisText && (
                <rect
                  x={Math.max(padL, svgW - padR - 140)}
                  y={Math.max(0, getY(reserveThreshold) - 22)}
                  width={140}
                  height={24}
                  fill="transparent"
                  style={{ cursor: "help" }}
                  onMouseEnter={() => {
                    setHoveredIdx(null);
                    setReserveHoverSource("svg");
                  }}
                  onMouseLeave={() => setReserveHoverSource((p) => (p === "svg" ? null : p))}
                />
              )}
            </svg>

            {/* Reserve label SVG hover popup */}
            {reserveHoverSource === "svg" && reserveBasisText && reserveThreshold && reserveThreshold > 0 && (
              <div
                role="tooltip"
                style={{
                  position: "absolute",
                  right: "16px",
                  top: `${Math.max(14, Math.min(82, (getY(reserveThreshold) / svgH) * 100))}%`,
                  transform: "translateY(-115%)",
                  background: "#0f172a",
                  color: "#ffffff",
                  padding: "6px 10px",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-xs, 11px)",
                  pointerEvents: "none",
                  boxShadow: "0 4px 12px rgba(15, 23, 42, 0.22)",
                  border: "1px solid rgba(255, 255, 255, 0.12)",
                  zIndex: 25,
                  maxWidth: "calc(100vw - 32px)",
                  whiteSpace: isMobileChart ? "normal" : "nowrap",
                  lineHeight: 1.4,
                }}
              >
                <div style={{ fontWeight: 700, color: "#fcd34d" }}>Reserve target: {fmt(reserveThreshold)}</div>
                <div style={{ color: "#e2e8f0" }}>{reserveBasisText}</div>
              </div>
            )}

            {/* Interactive Hover Popup */}
            {hoveredPoint && (() => {
              const cx = getX(hoveredIdx);
              const cy = Math.min(getY(hoveredPoint.closingBalance), getY(hoveredPoint.lowestDailyBalance));
              const pctX = (cx / svgW) * 100;
              const pctY = (cy / svgH) * 100;
              const clampedLeft = `${Math.max(14, Math.min(86, pctX))}%`;
              const clampedTop = `${Math.max(14, Math.min(76, pctY))}%`;
              const popupStyle = {
                position: "absolute",
                left: isMobileChart ? "50%" : clampedLeft,
                top: clampedTop,
                transform: pctY < 32 ? "translate(-50%, 14px)" : "translate(-50%, -112%)",
                background: "#0f172a",
                color: "#ffffff",
                padding: isMobileChart ? "7px 10px" : "9px 12px",
                borderRadius: "8px",
                fontSize: isMobileChart ? "11px" : "11.5px",
                maxWidth: "calc(100% - 8px)",
                boxSizing: "border-box",
                pointerEvents: "none",
                boxShadow: "0 6px 16px rgba(15, 23, 42, 0.25)",
                border: "1px solid rgba(255, 255, 255, 0.12)",
                zIndex: 15,
                whiteSpace: "nowrap",
                display: "flex",
                flexDirection: "column",
                gap: "4px",
              };
              if (hoveredPoint.isOpeningPoint) {
                return (
                  <div style={popupStyle}>
                    <div style={{ fontWeight: 700, color: "#e2e8f0", borderBottom: "1px solid rgba(255, 255, 255, 0.14)", paddingBottom: "3px" }}>
                      Opening balance · {formatPulseDateDmy(hoveredPoint.dateYmd)}
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", gap: "14px", color: hoveredPoint.closingBalance < 0 ? "#fca5a5" : "#93c5fd" }}>
                      <span>Opening</span>
                      <strong style={{ fontVariantNumeric: "tabular-nums" }}>{fmt(hoveredPoint.closingBalance)}</strong>
                    </div>
                  </div>
                );
              }
              const combinedOut = (Number(hoveredWeek.payrollAndTaxOut) || 0) + (Number(hoveredWeek.suppliersAndOverheadsOut) || 0);
              return (
                <div style={popupStyle}>
                  <div style={{ fontWeight: 700, color: "#e2e8f0", borderBottom: "1px solid rgba(255, 255, 255, 0.14)", paddingBottom: "3px" }}>
                    {formatPulseDateDmy(hoveredWeek.startYmd)} – {formatPulseDateDmy(hoveredWeek.endYmd)}
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: "14px", color: "#cbd5e1" }}>
                    <span>Opening</span>
                    <strong style={{ color: "#ffffff", fontVariantNumeric: "tabular-nums" }}>{fmt(hoveredWeek.openingBalance)}</strong>
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: "14px", color: "#cbd5e1" }}>
                    <span>Inflows / outflows</span>
                    <span style={{ fontVariantNumeric: "tabular-nums" }}>
                      <strong style={{ color: "#86efac" }}>{fmt(hoveredWeek.inflows)}</strong>
                      {" / "}
                      <strong style={{ color: "#fca5a5" }}>{fmt(combinedOut)}</strong>
                    </span>
                  </div>
                  {Math.abs(Number(hoveredWeek.adjustmentsNet) || 0) >= 1 && (
                    <div style={{ display: "flex", justifyContent: "space-between", gap: "14px", color: "#cbd5e1" }}>
                      <span>Adjustments</span>
                      <strong style={{ color: "#e2e8f0", fontVariantNumeric: "tabular-nums" }}>{fmtSigned(hoveredWeek.adjustmentsNet)}</strong>
                    </div>
                  )}
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "14px", color: hoveredWeek.closingBalance < 0 ? "#fca5a5" : "#93c5fd", borderTop: "1px solid rgba(255, 255, 255, 0.1)", paddingTop: "3px" }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                      <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: hoveredWeek.closingBalance < 0 ? "#dc2626" : activeCurveColor }} />
                      Closing ({formatPulseDateDmy(hoveredWeek.endYmd)})
                    </span>
                    <strong style={{ fontVariantNumeric: "tabular-nums" }}>{fmt(hoveredWeek.closingBalance)} ({fmtSigned(hoveredWeek.netMovement)})</strong>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "14px", color: hoveredWeek.lowestDailyBalance < 0 ? "#fca5a5" : "#7dd3fc" }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                      <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: hoveredWeek.lowestDailyBalance < 0 ? "#dc2626" : "#0284c7" }} />
                      Intra-week low
                    </span>
                    <strong style={{ fontVariantNumeric: "tabular-nums" }}>
                      {fmt(hoveredWeek.lowestDailyBalance)}
                      {hoveredWeek.lowestDailyDate ? ` (${formatPulseDateDmy(hoveredWeek.lowestDailyDate)})` : ""}
                    </strong>
                  </div>
                </div>
              );
            })()}
        </div>
      </div>

      {/* 13-week Cashflow Table */}
      <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", overflow: "hidden", width: "100%", maxWidth: "100%", minWidth: 0, boxSizing: "border-box" }}>
        <div className="weekly-cf-desktop-table" style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-sm, 12.5px)" }}>
            <thead>
              <tr style={{ background: "#0047AB", color: "#ffffff" }}>
                <th style={{ padding: "10px 12px", textAlign: "left" }}>Week</th>
                <th style={{ padding: "10px 10px", textAlign: "right" }}>Opening</th>
                <th style={{ padding: "10px 10px", textAlign: "right" }}>Inflows</th>
                <th style={{ padding: "10px 10px", textAlign: "right" }}>Payroll &amp; tax</th>
                <th style={{ padding: "10px 10px", textAlign: "right" }}>Suppliers &amp; overheads</th>
                <th style={{ padding: "10px 10px", textAlign: "right" }}>Adjustments</th>
                <th style={{ padding: "10px 10px", textAlign: "right" }}>Closing</th>
                <th style={{ padding: "10px 12px", textAlign: "right" }}>Intra-week low</th>
              </tr>
            </thead>
            <tbody>
              {weeks.map((w) => {
                const isOpen = expandedWeekIdx === w.weekIndex;
                const lowBreach = w.lowestDailyBalance < 0 || (reserveThreshold && w.lowestDailyBalance < reserveThreshold);
                return (
                  <React.Fragment key={w.startYmd}>
                    <tr
                      onClick={() => setExpandedWeekIdx(isOpen ? null : w.weekIndex)}
                      style={{
                        cursor: "pointer",
                        background: isOpen ? "#f0f7ff" : "#ffffff",
                        borderBottom: "1px solid #f1f5f9",
                      }}
                    >
                      <td style={{ padding: "9px 12px", fontWeight: 600, color: "#0f172a", whiteSpace: "nowrap" }}>
                        {isOpen ? "▾ " : "▸ "}{formatPulseDateDmy(w.startYmd)} – {formatPulseDateDmy(w.endYmd)}
                        {w.items?.length > 0 && (
                          <span style={{ marginLeft: "6px", fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", fontWeight: 500 }}>
                            ({w.items.length})
                          </span>
                        )}
                      </td>
                      <td
                        onClick={(e) => openSummaryPopover(e, "opening", w)}
                        title="View opening balance breakdown"
                        style={{ padding: "9px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", ...weeklyPopoverTriggerStyle }}
                      >
                        {fmt(w.openingBalance)}
                      </td>
                      <td
                        onClick={Math.abs(Number(w.inflows) || 0) >= 0.01 ? (e) => openSummaryPopover(e, "inflows", w) : undefined}
                        title={Math.abs(Number(w.inflows) || 0) >= 0.01 ? "View inflows breakdown" : undefined}
                        style={{
                          padding: "9px 10px",
                          textAlign: "right",
                          color: w.inflows > 0 ? "#15803d" : "#64748b",
                          fontVariantNumeric: "tabular-nums",
                          ...(Math.abs(Number(w.inflows) || 0) >= 0.01 ? weeklyPopoverTriggerStyle : {}),
                        }}
                      >
                        {fmt(w.inflows)}
                      </td>
                      <td
                        onClick={Math.abs(Number(w.payrollAndTaxOut) || 0) >= 0.01 ? (e) => openSummaryPopover(e, "payroll_tax", w) : undefined}
                        title={Math.abs(Number(w.payrollAndTaxOut) || 0) >= 0.01 ? "View payroll and tax breakdown" : undefined}
                        style={{
                          padding: "9px 10px",
                          textAlign: "right",
                          color: w.payrollAndTaxOut < 0 ? "#b91c1c" : "#64748b",
                          fontVariantNumeric: "tabular-nums",
                          ...(Math.abs(Number(w.payrollAndTaxOut) || 0) >= 0.01 ? weeklyPopoverTriggerStyle : {}),
                        }}
                      >
                        {fmt(w.payrollAndTaxOut)}
                      </td>
                      <td
                        onClick={Math.abs(Number(w.suppliersAndOverheadsOut) || 0) >= 0.01 ? (e) => openSummaryPopover(e, "supplier_overhead", w) : undefined}
                        title={Math.abs(Number(w.suppliersAndOverheadsOut) || 0) >= 0.01 ? "View suppliers and overheads breakdown" : undefined}
                        style={{
                          padding: "9px 10px",
                          textAlign: "right",
                          color: w.suppliersAndOverheadsOut < 0 ? "#b91c1c" : "#64748b",
                          fontVariantNumeric: "tabular-nums",
                          ...(Math.abs(Number(w.suppliersAndOverheadsOut) || 0) >= 0.01 ? weeklyPopoverTriggerStyle : {}),
                        }}
                      >
                        {fmt(w.suppliersAndOverheadsOut)}
                      </td>
                      <td
                        onClick={Math.abs(Number(w.adjustmentsNet) || 0) >= 0.01 ? (e) => openSummaryPopover(e, "adjustments", w) : undefined}
                        title={Math.abs(Number(w.adjustmentsNet) || 0) >= 0.01 ? "View adjustments breakdown" : undefined}
                        style={{
                          padding: "9px 10px",
                          textAlign: "right",
                          fontVariantNumeric: "tabular-nums",
                          ...(Math.abs(Number(w.adjustmentsNet) || 0) >= 0.01 ? weeklyPopoverTriggerStyle : {}),
                        }}
                      >
                        {fmt(w.adjustmentsNet)}
                      </td>
                      <td
                        onClick={(e) => openSummaryPopover(e, "closing", w)}
                        title="View closing balance breakdown"
                        style={{ padding: "9px 10px", textAlign: "right", fontWeight: 700, color: w.closingBalance < 0 ? "#dc2626" : "#0047AB", fontVariantNumeric: "tabular-nums", ...weeklyPopoverTriggerStyle }}
                      >
                        {fmt(w.closingBalance)}
                      </td>
                      <td
                        onClick={(e) => openSummaryPopover(e, "low", w)}
                        title="View intra-week low breakdown"
                        style={{ padding: "9px 12px", textAlign: "right", fontWeight: lowBreach ? 700 : 500, color: w.lowestDailyBalance < 0 ? "#dc2626" : lowBreach ? "#0369a1" : "#475569", fontVariantNumeric: "tabular-nums", ...weeklyPopoverTriggerStyle }}
                      >
                        {fmt(w.lowestDailyBalance)}
                      </td>
                    </tr>
                    {isOpen && (() => {
                      const breakdown = buildWeeklyRunningBalanceRows(w, { reserveThreshold });
                      const pillBase = {
                        display: "inline-block",
                        marginLeft: "8px",
                        padding: "1px 6px",
                        borderRadius: "9999px",
                        fontSize: "var(--pma-text-2xs, 10.5px)",
                        fontWeight: 700,
                        lineHeight: "1.4",
                        verticalAlign: "middle",
                        whiteSpace: "nowrap",
                      };
                      const redPill = {
                        ...pillBase,
                        background: "#fee2e2",
                        color: "#b91c1c",
                        border: "1px solid #fecaca",
                      };
                      const weekLowPill = {
                        ...pillBase,
                        background: "#e0f2fe",
                        color: "#0369a1",
                        border: "1px solid #bae6fd",
                      };
                      return (
                        <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                          <td colSpan={8} style={{ padding: "10px 20px" }}>
                            {breakdown.rows.length === 0 ? (
                              <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>No dated movements scheduled in this week.</div>
                            ) : (
                              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                                <thead>
                                  <tr style={{ color: "#475569", borderBottom: "1px solid #cbd5e1", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700 }}>
                                    <th style={{ padding: "4px 8px 6px 10px", textAlign: "left", whiteSpace: "nowrap", width: "96px" }}>Date</th>
                                    <th style={{ padding: "4px 8px 6px", textAlign: "left" }}>Transaction</th>
                                    <th style={{ padding: "4px 10px 6px", textAlign: "right", whiteSpace: "nowrap", width: "110px" }}>Amount</th>
                                    <th style={{ padding: "4px 10px 6px", textAlign: "right", whiteSpace: "nowrap", width: "128px" }}>Running balance</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  <tr
                                    style={{
                                      background: breakdown.openingIsBelowZero ? "#fef2f2" : "#f1f5f9",
                                      borderBottom: "1px solid #e2e8f0",
                                    }}
                                  >
                                    <td
                                      style={{
                                        padding: "5px 8px 5px 7px",
                                        color: "#64748b",
                                        whiteSpace: "nowrap",
                                        fontVariantNumeric: "tabular-nums",
                                        borderLeft: breakdown.openingIsBelowZero ? "3px solid #dc2626" : "3px solid transparent",
                                      }}
                                    >
                                      {formatPulseDateDmy(w.startYmd)}
                                    </td>
                                    <td style={{ padding: "5px 8px", color: "#334155", fontWeight: 600 }}>
                                      Opening balance
                                      {breakdown.openingIsBelowZero && <span style={redPill}>Below zero</span>}
                                    </td>
                                    <td style={{ padding: "5px 10px", textAlign: "right", color: "#94a3b8", fontVariantNumeric: "tabular-nums" }}>—</td>
                                    <td
                                      onClick={(e) => openSummaryPopover(e, "opening", w)}
                                      title="View opening balance breakdown"
                                      style={{
                                        padding: "5px 10px",
                                        textAlign: "right",
                                        fontWeight: 700,
                                        color: breakdown.openingIsBelowZero ? "#dc2626" : breakdown.openingIsBelowReserve ? "#0369a1" : "#0f172a",
                                        fontVariantNumeric: "tabular-nums",
                                        whiteSpace: "nowrap",
                                        ...weeklyPopoverTriggerStyle,
                                      }}
                                    >
                                      {fmt(breakdown.openingBalance)}
                                    </td>
                                  </tr>
                                  {breakdown.rows.map((it, rowIdx) => {
                                    const rowBorderBottom = it.isDayLast ? "1px solid #e2e8f0" : "1px dashed #e2e8f0";
                                    let badge = null;
                                    if (it.pushedBelowZero && it.isWeekLow) {
                                      badge = <span style={redPill}>Below zero · week low</span>;
                                    } else if (it.pushedBelowZero) {
                                      badge = <span style={redPill}>Below zero</span>;
                                    } else if (it.isWeekLow) {
                                      badge = <span style={it.isBelowZero ? redPill : weekLowPill}>Week low</span>;
                                    }
                                    const hideDupCustomerSub =
                                      canOpenJobModal &&
                                      Boolean(it.jobTarget) &&
                                      String(it.category || "") === "direct_cost" &&
                                      Boolean(it.customerName);
                                    return (
                                      <tr
                                        key={it.id}
                                        style={{
                                          background: it.isBelowZero ? "#fef2f2" : "transparent",
                                          borderBottom: rowBorderBottom,
                                        }}
                                      >
                                        <td
                                          style={{
                                            padding: "4px 8px 4px 7px",
                                            color: "#64748b",
                                            whiteSpace: "nowrap",
                                            fontVariantNumeric: "tabular-nums",
                                            borderLeft: it.isBelowZero ? "3px solid #dc2626" : "3px solid transparent",
                                          }}
                                        >
                                          {formatPulseDateDmy(it.dateYmd)}
                                        </td>
                                        <td style={{ padding: "4px 8px", color: "#0f172a" }}>
                                          {renderItemTransactionLabel(it, w)}
                                          {it.subLabel && !hideDupCustomerSub && <span style={{ color: "#64748b" }}> · {it.subLabel}</span>}
                                          {badge}
                                        </td>
                                        <td
                                          onClick={(e) => openItemPopover(e, it, w)}
                                          title="View transaction breakdown"
                                          style={{
                                            padding: "4px 10px",
                                            textAlign: "right",
                                            fontWeight: 700,
                                            color: it.amount < 0 ? "#b91c1c" : it.amount > 0 ? "#15803d" : "#64748b",
                                            fontVariantNumeric: "tabular-nums",
                                            whiteSpace: "nowrap",
                                            ...weeklyPopoverTriggerStyle,
                                          }}
                                        >
                                          {fmtSigned(it.amount)}
                                        </td>
                                        <td
                                          onClick={(e) => openRunningBalancePopover(e, it, rowIdx, breakdown, w)}
                                          title="View running balance breakdown"
                                          style={{
                                            padding: "4px 10px",
                                            textAlign: "right",
                                            fontWeight: it.isBelowZero || it.isBelowReserve || it.isWeekLow ? 700 : 500,
                                            color: it.isBelowZero ? "#dc2626" : it.isBelowReserve ? "#0369a1" : "#0f172a",
                                            fontVariantNumeric: "tabular-nums",
                                            whiteSpace: "nowrap",
                                            ...weeklyPopoverTriggerStyle,
                                          }}
                                        >
                                          {fmt(it.runningBalance)}
                                        </td>
                                      </tr>
                                    );
                                  })}
                                  <tr style={{ background: "#f1f5f9", borderTop: "1px solid #cbd5e1" }}>
                                    <td
                                      style={{
                                        padding: "5px 8px 5px 7px",
                                        color: "#64748b",
                                        whiteSpace: "nowrap",
                                        fontVariantNumeric: "tabular-nums",
                                        borderLeft: "3px solid transparent",
                                      }}
                                    >
                                      {formatPulseDateDmy(w.endYmd)}
                                    </td>
                                    <td style={{ padding: "5px 8px", color: "#0f172a", fontWeight: 700 }}>Closing balance</td>
                                    <td
                                      onClick={(e) => openSummaryPopover(e, "net", w)}
                                      title="View weekly net movement breakdown"
                                      style={{
                                        padding: "5px 10px",
                                        textAlign: "right",
                                        fontWeight: 700,
                                        color: (Number(w.netMovement) || 0) < 0 ? "#b91c1c" : (Number(w.netMovement) || 0) > 0 ? "#15803d" : "#64748b",
                                        fontVariantNumeric: "tabular-nums",
                                        whiteSpace: "nowrap",
                                        ...weeklyPopoverTriggerStyle,
                                      }}
                                    >
                                      {fmtSigned(w.netMovement)}
                                    </td>
                                    <td
                                      onClick={(e) => openSummaryPopover(e, "closing", w)}
                                      title="View closing balance breakdown"
                                      style={{
                                        padding: "5px 10px",
                                        textAlign: "right",
                                        fontWeight: 700,
                                        color: w.closingBalance < 0 ? "#dc2626" : "#0047AB",
                                        fontVariantNumeric: "tabular-nums",
                                        whiteSpace: "nowrap",
                                        ...weeklyPopoverTriggerStyle,
                                      }}
                                    >
                                      {fmt(w.closingBalance)}
                                    </td>
                                  </tr>
                                </tbody>
                              </table>
                            )}
                          </td>
                        </tr>
                      );
                    })()}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Mobile portrait zero-scroll 4-column table (<= 640px) */}
        <div className="weekly-cf-mobile-table">
          <table style={{ width: "100%", tableLayout: "fixed", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 11px)" }}>
            <colgroup>
              <col style={{ width: "28%" }} />
              <col style={{ width: "24%" }} />
              <col style={{ width: "24%" }} />
              <col style={{ width: "24%" }} />
            </colgroup>
            <thead>
              <tr style={{ background: "#0047AB", color: "#ffffff" }}>
                <th style={{ padding: "8px 6px 8px 8px", textAlign: "left", fontWeight: 700 }}>Week</th>
                <th style={{ padding: "8px 5px", textAlign: "right", fontWeight: 700 }}>In / out</th>
                <th style={{ padding: "8px 5px", textAlign: "right", fontWeight: 700 }}>Closing</th>
                <th style={{ padding: "8px 8px 8px 4px", textAlign: "right", fontWeight: 700 }}>Week low</th>
              </tr>
            </thead>
            <tbody>
              {weeks.map((w) => {
                const isOpen = expandedWeekIdx === w.weekIndex;
                const lowBreach = w.lowestDailyBalance < 0 || (reserveThreshold && w.lowestDailyBalance < reserveThreshold);
                const combinedOut = round2Simple((Number(w.payrollAndTaxOut) || 0) + (Number(w.suppliersAndOverheadsOut) || 0));
                const hasDip = (Number(w.lowestDailyBalance) || 0) < (Number(w.closingBalance) || 0) - 1;
                const hasAdj = Math.abs(Number(w.adjustmentsNet) || 0) >= 1;
                return (
                  <React.Fragment key={`m_${w.startYmd}`}>
                    <tr
                      onClick={() => setExpandedWeekIdx(isOpen ? null : w.weekIndex)}
                      style={{
                        cursor: "pointer",
                        background: isOpen ? "#f0f7ff" : "#ffffff",
                        borderBottom: "1px solid #f1f5f9",
                      }}
                    >
                      <td style={{ padding: "8px 4px 8px 8px", verticalAlign: "top" }}>
                        <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#0f172a", lineHeight: 1.25, whiteSpace: "nowrap" }}>
                          {isOpen ? "▾ " : "▸ "}{formatPulseDateDmy(w.startYmd)}
                        </div>
                        <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", paddingLeft: "10px", lineHeight: 1.25, whiteSpace: "nowrap" }}>
                          to {formatPulseDateDmy(w.endYmd).replace(/-\d{2}$/, "")}
                          {w.items?.length > 0 ? ` (${w.items.length})` : ""}
                        </div>
                      </td>
                      <td style={{ padding: "8px 5px", textAlign: "right", verticalAlign: "top", fontVariantNumeric: "tabular-nums" }}>
                        <div
                          onClick={Math.abs(Number(w.inflows) || 0) >= 0.01 ? (e) => openSummaryPopover(e, "inflows", w) : undefined}
                          style={{
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 600,
                            color: w.inflows > 0 ? "#15803d" : "#94a3b8",
                            lineHeight: 1.25,
                            whiteSpace: "nowrap",
                            ...(Math.abs(Number(w.inflows) || 0) >= 0.01 ? weeklyPopoverTriggerStyle : {}),
                          }}
                        >
                          {w.inflows > 0 ? `+${fmt(w.inflows)}` : fmt(0)}
                        </div>
                        <div
                          onClick={Math.abs(combinedOut) >= 0.01 ? (e) => openSummaryPopover(e, "outflows", w) : undefined}
                          style={{
                            fontSize: "var(--pma-text-2xs, 10.5px)",
                            color: combinedOut < 0 ? "#b91c1c" : "#94a3b8",
                            lineHeight: 1.25,
                            whiteSpace: "nowrap",
                            ...(Math.abs(combinedOut) >= 0.01 ? weeklyPopoverTriggerStyle : {}),
                          }}
                        >
                          {fmt(combinedOut)}
                        </div>
                        {hasAdj && (
                          <div
                            onClick={(e) => openSummaryPopover(e, "adjustments", w)}
                            style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#475569", lineHeight: 1.25, whiteSpace: "nowrap", ...weeklyPopoverTriggerStyle }}
                          >
                            Adj {fmtSigned(w.adjustmentsNet)}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: "8px 5px", textAlign: "right", verticalAlign: "top", fontVariantNumeric: "tabular-nums" }}>
                        <div
                          onClick={(e) => openSummaryPopover(e, "closing", w)}
                          style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: w.closingBalance < 0 ? "#dc2626" : "#0047AB", lineHeight: 1.25, whiteSpace: "nowrap", ...weeklyPopoverTriggerStyle }}
                        >
                          {fmt(w.closingBalance)}
                        </div>
                        <div
                          onClick={(e) => openSummaryPopover(e, "opening", w)}
                          style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", lineHeight: 1.25, whiteSpace: "nowrap", ...weeklyPopoverTriggerStyle }}
                        >
                          Op {fmtShort(w.openingBalance)}
                        </div>
                      </td>
                      <td style={{ padding: "8px 8px 8px 4px", textAlign: "right", verticalAlign: "top", fontVariantNumeric: "tabular-nums" }}>
                        <div
                          onClick={(e) => openSummaryPopover(e, "low", w)}
                          style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: lowBreach ? 700 : 500, color: w.lowestDailyBalance < 0 ? "#dc2626" : lowBreach ? "#0369a1" : "#475569", lineHeight: 1.25, whiteSpace: "nowrap", ...weeklyPopoverTriggerStyle }}
                        >
                          {fmt(w.lowestDailyBalance)}
                        </div>
                        {hasDip && w.lowestDailyDate && (
                          <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", lineHeight: 1.25, whiteSpace: "nowrap" }}>
                            {formatPulseDateDmy(w.lowestDailyDate).replace(/-\d{2}$/, "")}
                          </div>
                        )}
                      </td>
                    </tr>
                    {isOpen && (() => {
                      const breakdown = buildWeeklyRunningBalanceRows(w, { reserveThreshold });
                      const pillBase = {
                        display: "inline-block",
                        marginLeft: "4px",
                        padding: "0px 5px",
                        borderRadius: "9999px",
                        fontSize: "var(--pma-text-2xs, 9.5px)",
                        fontWeight: 700,
                        lineHeight: "1.45",
                        verticalAlign: "middle",
                        whiteSpace: "nowrap",
                      };
                      const redPill = {
                        ...pillBase,
                        background: "#fee2e2",
                        color: "#b91c1c",
                        border: "1px solid #fecaca",
                      };
                      const weekLowPill = {
                        ...pillBase,
                        background: "#e0f2fe",
                        color: "#0369a1",
                        border: "1px solid #bae6fd",
                      };
                      return (
                        <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                          <td colSpan={4} style={{ padding: "8px" }}>
                            <div
                              style={{
                                display: "grid",
                                gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                                gap: "4px 10px",
                                padding: "6px 8px",
                                marginBottom: "8px",
                                background: "#ffffff",
                                border: "1px solid #e2e8f0",
                                borderRadius: "6px",
                                fontSize: "var(--pma-text-xs, 11px)",
                              }}
                            >
                              <div style={{ display: "flex", justifyContent: "space-between", gap: "4px", minWidth: 0 }}>
                                <span style={{ color: "#64748b" }}>Opening</span>
                                <strong
                                  onClick={(e) => openSummaryPopover(e, "opening", w)}
                                  style={{ color: "#0f172a", fontVariantNumeric: "tabular-nums", ...weeklyPopoverTriggerStyle }}
                                >
                                  {fmt(w.openingBalance)}
                                </strong>
                              </div>
                              <div style={{ display: "flex", justifyContent: "space-between", gap: "4px", minWidth: 0 }}>
                                <span style={{ color: "#64748b" }}>Inflows</span>
                                <strong
                                  onClick={Math.abs(Number(w.inflows) || 0) >= 0.01 ? (e) => openSummaryPopover(e, "inflows", w) : undefined}
                                  style={{
                                    color: w.inflows > 0 ? "#15803d" : "#64748b",
                                    fontVariantNumeric: "tabular-nums",
                                    ...(Math.abs(Number(w.inflows) || 0) >= 0.01 ? weeklyPopoverTriggerStyle : {}),
                                  }}
                                >
                                  {fmt(w.inflows)}
                                </strong>
                              </div>
                              <div style={{ display: "flex", justifyContent: "space-between", gap: "4px", minWidth: 0 }}>
                                <span style={{ color: "#64748b" }}>Payroll &amp; tax</span>
                                <strong
                                  onClick={Math.abs(Number(w.payrollAndTaxOut) || 0) >= 0.01 ? (e) => openSummaryPopover(e, "payroll_tax", w) : undefined}
                                  style={{
                                    color: w.payrollAndTaxOut < 0 ? "#b91c1c" : "#64748b",
                                    fontVariantNumeric: "tabular-nums",
                                    ...(Math.abs(Number(w.payrollAndTaxOut) || 0) >= 0.01 ? weeklyPopoverTriggerStyle : {}),
                                  }}
                                >
                                  {fmt(w.payrollAndTaxOut)}
                                </strong>
                              </div>
                              <div style={{ display: "flex", justifyContent: "space-between", gap: "4px", minWidth: 0 }}>
                                <span style={{ color: "#64748b" }}>Suppliers &amp; overheads</span>
                                <strong
                                  onClick={Math.abs(Number(w.suppliersAndOverheadsOut) || 0) >= 0.01 ? (e) => openSummaryPopover(e, "supplier_overhead", w) : undefined}
                                  style={{
                                    color: w.suppliersAndOverheadsOut < 0 ? "#b91c1c" : "#64748b",
                                    fontVariantNumeric: "tabular-nums",
                                    ...(Math.abs(Number(w.suppliersAndOverheadsOut) || 0) >= 0.01 ? weeklyPopoverTriggerStyle : {}),
                                  }}
                                >
                                  {fmt(w.suppliersAndOverheadsOut)}
                                </strong>
                              </div>
                              {hasAdj && (
                                <div style={{ display: "flex", justifyContent: "space-between", gap: "4px", minWidth: 0 }}>
                                  <span style={{ color: "#64748b" }}>Adjustments</span>
                                  <strong
                                    onClick={(e) => openSummaryPopover(e, "adjustments", w)}
                                    style={{ color: "#0f172a", fontVariantNumeric: "tabular-nums", ...weeklyPopoverTriggerStyle }}
                                  >
                                    {fmtSigned(w.adjustmentsNet)}
                                  </strong>
                                </div>
                              )}
                              <div style={{ display: "flex", justifyContent: "space-between", gap: "4px", minWidth: 0 }}>
                                <span style={{ color: "#64748b" }}>Closing</span>
                                <strong
                                  onClick={(e) => openSummaryPopover(e, "closing", w)}
                                  style={{ color: w.closingBalance < 0 ? "#dc2626" : "#0047AB", fontVariantNumeric: "tabular-nums", ...weeklyPopoverTriggerStyle }}
                                >
                                  {fmt(w.closingBalance)}
                                </strong>
                              </div>
                              <div style={{ display: "flex", justifyContent: "space-between", gap: "4px", minWidth: 0 }}>
                                <span style={{ color: "#64748b" }}>Intra-week low</span>
                                <strong
                                  onClick={(e) => openSummaryPopover(e, "low", w)}
                                  style={{ color: w.lowestDailyBalance < 0 ? "#dc2626" : lowBreach ? "#0369a1" : "#475569", fontVariantNumeric: "tabular-nums", ...weeklyPopoverTriggerStyle }}
                                >
                                  {fmt(w.lowestDailyBalance)}
                                </strong>
                              </div>
                            </div>

                            {breakdown.rows.length === 0 ? (
                              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>No dated movements scheduled in this week.</div>
                            ) : (
                              <table style={{ width: "100%", tableLayout: "fixed", borderCollapse: "collapse", fontSize: "var(--pma-text-2xs, 10.5px)" }}>
                                <colgroup>
                                  <col style={{ width: "52%" }} />
                                  <col style={{ width: "24%" }} />
                                  <col style={{ width: "24%" }} />
                                </colgroup>
                                <thead>
                                  <tr style={{ color: "#475569", borderBottom: "1px solid #cbd5e1", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700 }}>
                                    <th style={{ padding: "4px 4px 5px 6px", textAlign: "left" }}>Transaction</th>
                                    <th style={{ padding: "4px 4px 5px", textAlign: "right" }}>Amount</th>
                                    <th style={{ padding: "4px 6px 5px 2px", textAlign: "right" }}>Balance</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  <tr
                                    style={{
                                      background: breakdown.openingIsBelowZero ? "#fef2f2" : "#f1f5f9",
                                      borderBottom: "1px solid #e2e8f0",
                                    }}
                                  >
                                    <td
                                      style={{
                                        padding: "5px 4px 5px 5px",
                                        color: "#334155",
                                        fontWeight: 600,
                                        borderLeft: breakdown.openingIsBelowZero ? "3px solid #dc2626" : "3px solid transparent",
                                      }}
                                    >
                                      <div>
                                        Opening balance
                                        {breakdown.openingIsBelowZero && <span style={redPill}>Below zero</span>}
                                      </div>
                                      <div style={{ fontSize: "var(--pma-text-2xs, 9.5px)", fontWeight: 400, color: "#64748b" }}>{formatPulseDateDmy(w.startYmd)}</div>
                                    </td>
                                    <td style={{ padding: "5px 4px", textAlign: "right", color: "#94a3b8", verticalAlign: "top" }}>—</td>
                                    <td
                                      onClick={(e) => openSummaryPopover(e, "opening", w)}
                                      style={{
                                        padding: "5px 6px 5px 2px",
                                        textAlign: "right",
                                        fontWeight: 700,
                                        color: breakdown.openingIsBelowZero ? "#dc2626" : breakdown.openingIsBelowReserve ? "#0369a1" : "#0f172a",
                                        fontVariantNumeric: "tabular-nums",
                                        verticalAlign: "top",
                                        whiteSpace: "nowrap",
                                        ...weeklyPopoverTriggerStyle,
                                      }}
                                    >
                                      {fmt(breakdown.openingBalance)}
                                    </td>
                                  </tr>
                                  {breakdown.rows.map((it, rowIdx) => {
                                    let badge = null;
                                    if (it.pushedBelowZero && it.isWeekLow) {
                                      badge = <span style={redPill}>Below zero · week low</span>;
                                    } else if (it.pushedBelowZero) {
                                      badge = <span style={redPill}>Below zero</span>;
                                    } else if (it.isWeekLow) {
                                      badge = <span style={it.isBelowZero ? redPill : weekLowPill}>Week low</span>;
                                    }
                                    const hideDupCustomerSub =
                                      canOpenJobModal &&
                                      Boolean(it.jobTarget) &&
                                      String(it.category || "") === "direct_cost" &&
                                      Boolean(it.customerName);
                                    return (
                                      <tr
                                        key={`m_${it.id}`}
                                        style={{
                                          background: it.isBelowZero ? "#fef2f2" : "transparent",
                                          borderBottom: it.isDayLast ? "1px solid #e2e8f0" : "1px dashed #e2e8f0",
                                        }}
                                      >
                                        <td
                                          style={{
                                            padding: "5px 4px 5px 5px",
                                            color: "#0f172a",
                                            overflowWrap: "anywhere",
                                            wordBreak: "break-word",
                                            borderLeft: it.isBelowZero ? "3px solid #dc2626" : "3px solid transparent",
                                          }}
                                        >
                                          <div>
                                            {renderItemTransactionLabel(it, w)}
                                            {badge}
                                          </div>
                                          <div style={{ fontSize: "var(--pma-text-2xs, 9.5px)", color: "#64748b", marginTop: "1px" }}>
                                            {formatPulseDateDmy(it.dateYmd)}
                                            {it.subLabel && !hideDupCustomerSub ? ` · ${it.subLabel}` : ""}
                                          </div>
                                        </td>
                                        <td
                                          onClick={(e) => openItemPopover(e, it, w)}
                                          style={{
                                            padding: "5px 4px",
                                            textAlign: "right",
                                            fontWeight: 700,
                                            color: it.amount < 0 ? "#b91c1c" : it.amount > 0 ? "#15803d" : "#64748b",
                                            fontVariantNumeric: "tabular-nums",
                                            verticalAlign: "top",
                                            whiteSpace: "nowrap",
                                            ...weeklyPopoverTriggerStyle,
                                          }}
                                        >
                                          {fmtSigned(it.amount)}
                                        </td>
                                        <td
                                          onClick={(e) => openRunningBalancePopover(e, it, rowIdx, breakdown, w)}
                                          style={{
                                            padding: "5px 6px 5px 2px",
                                            textAlign: "right",
                                            fontWeight: it.isBelowZero || it.isBelowReserve || it.isWeekLow ? 700 : 500,
                                            color: it.isBelowZero ? "#dc2626" : it.isBelowReserve ? "#0369a1" : "#0f172a",
                                            fontVariantNumeric: "tabular-nums",
                                            verticalAlign: "top",
                                            whiteSpace: "nowrap",
                                            ...weeklyPopoverTriggerStyle,
                                          }}
                                        >
                                          {fmt(it.runningBalance)}
                                        </td>
                                      </tr>
                                    );
                                  })}
                                  <tr style={{ background: "#f1f5f9", borderTop: "1px solid #cbd5e1" }}>
                                    <td
                                      style={{
                                        padding: "5px 4px 5px 5px",
                                        color: "#0f172a",
                                        fontWeight: 700,
                                        borderLeft: "3px solid transparent",
                                      }}
                                    >
                                      <div>Closing balance</div>
                                      <div style={{ fontSize: "var(--pma-text-2xs, 9.5px)", fontWeight: 400, color: "#64748b" }}>{formatPulseDateDmy(w.endYmd)}</div>
                                    </td>
                                    <td
                                      onClick={(e) => openSummaryPopover(e, "net", w)}
                                      style={{
                                        padding: "5px 4px",
                                        textAlign: "right",
                                        fontWeight: 700,
                                        color: (Number(w.netMovement) || 0) < 0 ? "#b91c1c" : (Number(w.netMovement) || 0) > 0 ? "#15803d" : "#64748b",
                                        fontVariantNumeric: "tabular-nums",
                                        verticalAlign: "top",
                                        whiteSpace: "nowrap",
                                        ...weeklyPopoverTriggerStyle,
                                      }}
                                    >
                                      {fmtSigned(w.netMovement)}
                                    </td>
                                    <td
                                      onClick={(e) => openSummaryPopover(e, "closing", w)}
                                      style={{
                                        padding: "5px 6px 5px 2px",
                                        textAlign: "right",
                                        fontWeight: 700,
                                        color: w.closingBalance < 0 ? "#dc2626" : "#0047AB",
                                        fontVariantNumeric: "tabular-nums",
                                        verticalAlign: "top",
                                        whiteSpace: "nowrap",
                                        ...weeklyPopoverTriggerStyle,
                                      }}
                                    >
                                      {fmt(w.closingBalance)}
                                    </td>
                                  </tr>
                                </tbody>
                              </table>
                            )}
                          </td>
                        </tr>
                      );
                    })()}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <DeepDivePopover
        isOpen={Boolean(activePopover?.isOpen)}
        targetRect={activePopover?.targetRect}
        title={activePopover?.title}
        period={activePopover?.period}
        total={activePopover?.total}
        items={activePopover?.items || []}
        sections={activePopover?.sections || null}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        disableJobLinks={disableJobLinks}
        onClose={() => setActivePopover(null)}
        footerContent={
          activePopover?.jobTarget && canOpenJobModal ? (
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={(e) => handleOpenJobDirect(e, activePopover.jobTarget)}
                style={{
                  padding: "5px 12px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#0047AB",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Open job
              </button>
            </div>
          ) : null
        }
      />

      <style jsx>{`
        .weekly-cf-desktop-table {
          display: block;
        }
        .weekly-cf-mobile-table {
          display: none;
          width: 100%;
          overflow-x: hidden;
        }
        @media (max-width: 640px) {
          .weekly-cf-desktop-table {
            display: none;
          }
          .weekly-cf-mobile-table {
            display: block;
          }
        }
      `}</style>
    </div>
  );
}

function round2Simple(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}
