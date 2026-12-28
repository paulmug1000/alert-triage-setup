import React, { useState, useId } from "react";
import { formatMoney, getCurrencySymbol, getThousandsSeparator } from "../../services/deepDiveHelper";

/**
 * PerformanceTrajectoryChartRow
 * 
 * Performance trajectory chart sitting beneath the performance table.
 * Visualises Revenue/Income (Purple), Gross Profit (Amber), and Operating Profit (Cobalt Blue).
 * 
 * Key Architectural Alignment:
 * - Shares the exact column geometry of the table above (19% / 240px left, 73.2% / N*96px month zone, 7.8% / 110px right).
 * - Data points sit at (i + 0.5) * colWidth, aligning perfectly with the middle of each month column in the table above.
 * - Sits below the table with generous white space (3x previous spacing), without an obvious card border.
 * - Solid lines for Actual months and dashed lines for Forecast months.
 * - Vertical dividing line sitting directly ON the last "Actual" month, labelled with "ACTUAL" (left) and "FORECAST" (right).
 * - Month labels displayed along the X-axis directly beneath each month's data point.
 * - Clean Y-axis scale in the left column matching horizontal gridlines.
 * - Centered legend placed underneath the chart.
 * - Interactive hover guideline & tooltip showing exact figures.
 */
export default function PerformanceTrajectoryChartRow({
  months = [],
  statuses = [],
  revenue = [],
  grossProfit = [],
  operatingProfit = [],
  revenueLabel = "Revenue",
  currencySymbol: propCurrencySymbol,
  thousandsSeparator: propThousandsSeparator,
  layout = "fy", // "fy" (percentage widths) or "ytd" (fixed pixel widths)
  scrollRef = null,
  onScroll = null,
}) {
  const [hoveredIdx, setHoveredIdx] = useState(null);
  const reactId = useId().replace(/:/g, "_");

  if (!months || months.length === 0) return null;

  // Geometry configuration — static constant viewBox so SSR and client match 100%
  const colSvgW = layout === "fy" ? 100 : 96;
  const svgW = months.length * colSvgW;
  const svgH = 260;
  const paddingTop = 28;
  const paddingBottom = 34;
  const chartH = svgH - paddingTop - paddingBottom;

  // Calculate Last Actual Month Index
  let lastActualIdx = -1;
  for (let i = 0; i < months.length; i++) {
    const st = String(statuses[i] || "").trim().toLowerCase();
    if (st === "actual") {
      lastActualIdx = i;
    }
  }

  // If statuses array is empty or lacks actual markers, default all to actual
  if (statuses.length === 0 || !statuses.some((s) => String(s).trim().toLowerCase() === "actual")) {
    lastActualIdx = months.length - 1;
  }

  const showGrossProfit = Array.isArray(grossProfit) && grossProfit.length > 0;

  // Min / Max calculation with sensible whole-number Y scale ticks
  const allVals = [...revenue, ...(showGrossProfit ? grossProfit : []), ...operatingProfit].filter(
    (v) => typeof v === "number" && !isNaN(v)
  );
  const rawMax = Math.max(...allVals, 10000);
  const rawMin = Math.min(...allVals, 0);

  const targetTicks = 4;
  const span = Math.max(rawMax - (rawMin < 0 ? rawMin : 0), 10000);
  const roughStep = span / targetTicks;
  const magnitude = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const residual = roughStep / magnitude;
  let niceFactor = 1;
  if (residual > 7) niceFactor = 10;
  else if (residual > 3.5) niceFactor = 5;
  else if (residual > 1.8) niceFactor = 2;
  else niceFactor = 1;
  const step = Math.max(niceFactor * magnitude, 1000);

  const minTick = rawMin < 0 ? Math.floor(rawMin / step) * step : 0;
  const maxTick = Math.max(Math.ceil(rawMax / step) * step, minTick + step * targetTicks);

  const yTicks = [];
  for (let val = minTick; val <= maxTick + step * 0.01; val += step) {
    yTicks.push(val);
  }

  const chartMin = minTick;
  const chartMax = maxTick;
  const range = chartMax - chartMin || 1;

  const getX = (i) => (i + 0.5) * colSvgW;
  const getY = (val) => paddingTop + chartH - ((val - chartMin) / range) * chartH;

  const currencySymbol = getCurrencySymbol(propCurrencySymbol);
  const thousandsSeparator = getThousandsSeparator(propThousandsSeparator);

  // Formatters
  const formatShortMoney = (n) => {
    if (n === 0) return `${currencySymbol}0`;
    const abs = Math.abs(n);
    if (abs >= 1000000) return `${n < 0 ? "-" : ""}${currencySymbol}${(abs / 1000000).toFixed(1)}m`;
    if (abs >= 1000) return `${n < 0 ? "-" : ""}${currencySymbol}${Math.round(abs / 1000)}k`;
    return `${n < 0 ? "-" : ""}${currencySymbol}${Math.round(abs)}`;
  };

  const formatFullMoney = (n) => {
    return formatMoney(n, 0, currencySymbol, thousandsSeparator);
  };

  // Build Bézier path string
  const buildSmoothSegment = (pts) => {
    if (!pts || pts.length === 0) return "";
    if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y}`;
    let d = `M ${pts[0].x} ${pts[0].y}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      const mx = (p0.x + p1.x) / 2;
      d += ` C ${mx} ${p0.y}, ${mx} ${p1.y}, ${p1.x} ${p1.y}`;
    }
    return d;
  };

  const buildAreaPath = (linePath, firstPt, lastPt) => {
    if (!linePath || !firstPt || !lastPt) return "";
    const bottomY = getY(Math.max(0, chartMin));
    return `${linePath} L ${lastPt.x} ${bottomY} L ${firstPt.x} ${bottomY} Z`;
  };

  // Series points
  const revPts = revenue.map((val, i) => ({ x: getX(i), y: getY(val), val, idx: i }));
  const gpPts = grossProfit.map((val, i) => ({ x: getX(i), y: getY(val), val, idx: i }));
  const opPts = operatingProfit.map((val, i) => ({ x: getX(i), y: getY(val), val, idx: i }));

  // Gradient area paths
  const fullRevPath = buildSmoothSegment(revPts);
  const fullGpPath = buildSmoothSegment(gpPts);
  const fullOpPath = buildSmoothSegment(opPts);

  const revArea = buildAreaPath(fullRevPath, revPts[0], revPts[revPts.length - 1]);
  const gpArea = buildAreaPath(fullGpPath, gpPts[0], gpPts[gpPts.length - 1]);
  const opArea = buildAreaPath(fullOpPath, opPts[0], opPts[opPts.length - 1]);

  // Actual vs Forecast Line Paths
  const getLineSegments = (pts) => {
    if (pts.length === 0) return { actual: "", forecast: "" };
    if (lastActualIdx < 0) {
      return { actual: "", forecast: buildSmoothSegment(pts) };
    }
    if (lastActualIdx >= pts.length - 1) {
      return { actual: buildSmoothSegment(pts), forecast: "" };
    }
    // Mixed: Actual from 0..lastActualIdx, Forecast from lastActualIdx..end
    const actualSegment = buildSmoothSegment(pts.slice(0, lastActualIdx + 1));
    const forecastSegment = buildSmoothSegment(pts.slice(lastActualIdx, pts.length));
    return { actual: actualSegment, forecast: forecastSegment };
  };

  const revSegments = getLineSegments(revPts);
  const gpSegments = getLineSegments(gpPts);
  const opSegments = getLineSegments(opPts);

  // Transition divider coordinate: sits directly ON the last actual month column
  const hasDivider = lastActualIdx >= 0 && lastActualIdx < months.length - 1;
  const xDiv = getX(lastActualIdx);

  // Mouse move handler for column tooltip & guide
  const handleMouseMove = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = e.clientX - rect.left;
    const colW = rect.width / Math.max(1, months.length);
    const idx = Math.floor(relX / colW);
    if (idx >= 0 && idx < months.length) {
      setHoveredIdx(idx);
    }
  };

  const handleMouseLeave = () => setHoveredIdx(null);

  // Active hover data
  const hoveredMonth = hoveredIdx !== null ? months[hoveredIdx] : null;
  const hoveredIsActual = hoveredIdx !== null ? hoveredIdx <= lastActualIdx : true;
  const hoveredRev = hoveredIdx !== null ? revenue[hoveredIdx] : null;
  const hoveredGp = hoveredIdx !== null ? grossProfit[hoveredIdx] : null;
  const hoveredOp = hoveredIdx !== null ? operatingProfit[hoveredIdx] : null;

  return (
    <div
      className="fy-chart-outer-block"
      style={{
        width: layout === "fy" ? "100%" : "fit-content",
        maxWidth: "100%",
        marginTop: "38px",
      }}
    >
      <div
        className="fy-chart-scroll-wrapper"
        ref={scrollRef}
        onScroll={onScroll}
        style={{
          width: "100%",
          maxWidth: "100%",
          marginTop: 0,
          background: "transparent",
          border: "none",
          borderLeft: "1px solid transparent",
          borderRight: "1px solid transparent",
          boxSizing: "border-box",
          boxShadow: "none",
          overflowX: "auto",
          WebkitOverflowScrolling: "touch",
        }}
      >
      <table
        className="perf-traj-table"
        style={{
          width: layout === "fy" ? "100%" : "max-content",
          minWidth: layout === "fy" ? "980px" : undefined,
          tableLayout: "fixed",
          borderCollapse: "separate",
          borderSpacing: 0,
          border: "none",
          background: "transparent",
        }}
      >
        <colgroup>
          <col
            className="traj-col-first"
            style={{
              ...(layout === "fy"
                ? { width: "19%", minWidth: "19%" }
                : { width: "240px", minWidth: "240px", maxWidth: "240px" }),
            }}
          />
          {months.map((_, idx) => (
            <col
              key={idx}
              className="traj-col-month"
              style={{
                ...(layout === "fy"
                  ? { width: "6.1%", minWidth: "6.1%" }
                  : { width: "96px", minWidth: "96px", maxWidth: "96px" }),
              }}
            />
          ))}
          <col
            className="traj-col-total"
            style={{
              ...(layout === "fy"
                ? { width: "7.8%", minWidth: "7.8%" }
                : { width: "110px", minWidth: "110px", maxWidth: "110px" }),
            }}
          />
        </colgroup>
        <tbody>
          <tr>
            {/* Left Column: Y-Axis Ticks (width: 19% on FY, 240px on YTD), clean without box border */}
            <td
              className="traj-col-first"
              style={{
                padding: 0,
                verticalAlign: "top",
                border: "none",
                position: "sticky",
                left: 0,
                zIndex: 3,
                background: "#ffffff",
                ...(layout === "fy"
                  ? { width: "19%", minWidth: "19%" }
                  : { width: "240px", minWidth: "240px", maxWidth: "240px" }),
              }}
            >
              <div
                style={{
                  position: "relative",
                  width: "100%",
                  height: `${svgH}px`,
                }}
              >
                <div
                  style={{
                    position: "absolute",
                    right: 0,
                    top: 0,
                    bottom: 0,
                    width: "70px",
                    pointerEvents: "none",
                  }}
                >
                  <svg width="70" height={svgH} style={{ display: "block" }}>
                    {yTicks.map((tick, i) => (
                      <text
                        key={i}
                        x="62"
                        y={getY(tick) + 3.5}
                        textAnchor="end"
                        fontSize="10"
                        fontWeight={tick === 0 ? "700" : "500"}
                        fill={tick === 0 ? "#1e293b" : "#64748b"}
                        style={{ fontFamily: "var(--font-pulse-sans)" }}
                      >
                        {formatShortMoney(tick)}
                      </text>
                    ))}
                  </svg>
                </div>
              </div>
            </td>

            {/* Center Month Zone: colSpan={months.length} (width: 73.2% on FY, N*96px on YTD), no borders */}
            <td
              colSpan={months.length}
              className="traj-col-center"
              style={{
                padding: 0,
                verticalAlign: "top",
                border: "none",
                background: "transparent",
                width: layout === "fy" ? "73.2%" : `${months.length * 96}px`,
                minWidth: layout === "fy" ? "73.2%" : `${months.length * 96}px`,
              }}
            >
              <div
                onMouseMove={handleMouseMove}
                onMouseLeave={handleMouseLeave}
                style={{
                  position: "relative",
                  width: "100%",
                  cursor: "crosshair",
                }}
              >
                <svg
                  className="traj-svg"
                  viewBox={`0 0 ${svgW} ${svgH}`}
                  preserveAspectRatio="none"
                  style={{
                    width: layout === "fy" ? "100%" : `${svgW}px`,
                    height: `${svgH}px`,
                    display: "block",
                  }}
                >
                  <defs>
                    <linearGradient id={`${reactId}_revGrad`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#9900ff" stopOpacity="0.22" />
                      <stop offset="100%" stopColor="#9900ff" stopOpacity="0.0" />
                    </linearGradient>
                    <linearGradient id={`${reactId}_gpGrad`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#e69138" stopOpacity="0.20" />
                      <stop offset="100%" stopColor="#e69138" stopOpacity="0.0" />
                    </linearGradient>
                    <linearGradient id={`${reactId}_opGrad`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#1155cc" stopOpacity="0.22" />
                      <stop offset="100%" stopColor="#1155cc" stopOpacity="0.0" />
                    </linearGradient>
                  </defs>

                  {/* Horizontal Gridlines */}
                  {yTicks.map((tick, i) => {
                    const y = getY(tick);
                    const isZero = tick === 0;
                    return (
                      <line
                        key={i}
                        x1="0"
                        y1={y}
                        x2={svgW}
                        y2={y}
                        stroke={isZero ? "#94a3b8" : "#f1f5f9"}
                        strokeWidth={isZero ? "1.5" : "1"}
                        strokeDasharray={isZero ? "4 3" : undefined}
                        vectorEffect="non-scaling-stroke"
                      />
                    );
                  })}

                  {/* Glowing Gradient Area Fills */}
                  {revArea && <path d={revArea} fill={`url(#${reactId}_revGrad)`} />}
                  {gpArea && <path d={gpArea} fill={`url(#${reactId}_gpGrad)`} />}
                  {opArea && <path d={opArea} fill={`url(#${reactId}_opGrad)`} />}

                  {/* Actual / Forecast Vertical Divider sitting directly ON the last actual month */}
                  {hasDivider && (
                    <line
                      x1={xDiv}
                      y1={paddingTop - 6}
                      x2={xDiv}
                      y2={paddingTop + chartH}
                      stroke="#0047AB"
                      strokeWidth="1.5"
                      strokeDasharray="4 3"
                      opacity="0.6"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}

                  {/* Active Hover Column Guideline */}
                  {hoveredIdx !== null && (
                    <line
                      x1={getX(hoveredIdx)}
                      y1={paddingTop - 6}
                      x2={getX(hoveredIdx)}
                      y2={paddingTop + chartH + 6}
                      stroke="#0047AB"
                      strokeWidth="1.5"
                      strokeDasharray="3 3"
                      opacity="0.45"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}

                  {/* Revenue Curves: Solid for Actuals, Dashed for Forecast */}
                  {revSegments.actual && (
                    <path
                      d={revSegments.actual}
                      fill="none"
                      stroke="#9900ff"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                  {revSegments.forecast && (
                    <path
                      d={revSegments.forecast}
                      fill="none"
                      stroke="#9900ff"
                      strokeWidth="2.5"
                      strokeDasharray="6 4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}

                  {/* Gross Profit Curves: Solid for Actuals, Dashed for Forecast */}
                  {showGrossProfit && gpSegments.actual && (
                    <path
                      d={gpSegments.actual}
                      fill="none"
                      stroke="#e69138"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                  {showGrossProfit && gpSegments.forecast && (
                    <path
                      d={gpSegments.forecast}
                      fill="none"
                      stroke="#e69138"
                      strokeWidth="2.5"
                      strokeDasharray="6 4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}

                  {/* Operating Profit Curves: Solid for Actuals, Dashed for Forecast */}
                  {opSegments.actual && (
                    <path
                      d={opSegments.actual}
                      fill="none"
                      stroke="#1155cc"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                  {opSegments.forecast && (
                    <path
                      d={opSegments.forecast}
                      fill="none"
                      stroke="#1155cc"
                      strokeWidth="2.5"
                      strokeDasharray="6 4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}

                  {/* X-Axis Baseline */}
                  <line
                    x1="0"
                    y1={paddingTop + chartH}
                    x2={svgW}
                    y2={paddingTop + chartH}
                    stroke="#e2e8f0"
                    strokeWidth="1"
                    vectorEffect="non-scaling-stroke"
                  />
                </svg>

                {/* HTML Overlay: Actual / Forecast Badges (zero horizontal distortion) */}
                {hasDivider && (
                  <div
                    className="traj-divider-badges"
                    style={{
                      position: "absolute",
                      left: `${((lastActualIdx + 0.5) / months.length) * 100}%`,
                      top: `${paddingTop - 22}px`,
                      width: 0,
                      height: 0,
                      pointerEvents: "none",
                      zIndex: 2,
                    }}
                  >
                    <span
                      className="traj-badge-actual"
                      style={{
                        position: "absolute",
                        right: "4px",
                        top: 0,
                        padding: "2px 6px",
                        borderRadius: "3px",
                        background: "#f8fafc",
                        border: "1px solid #e2e8f0",
                        color: "#64748b",
                        fontSize: "var(--pma-text-2xs, 9px)",
                        fontWeight: 700,
                        letterSpacing: "0.4px",
                        lineHeight: "12px",
                        whiteSpace: "nowrap",
                        fontFamily: "var(--font-pulse-sans)",
                      }}
                    >
                      ACTUAL
                    </span>
                    <span
                      className="traj-badge-forecast"
                      style={{
                        position: "absolute",
                        left: "4px",
                        top: 0,
                        padding: "2px 6px",
                        borderRadius: "3px",
                        background: "rgba(0, 71, 171, 0.08)",
                        border: "1px solid rgba(0, 71, 171, 0.2)",
                        color: "#0047AB",
                        fontSize: "var(--pma-text-2xs, 9px)",
                        fontWeight: 700,
                        letterSpacing: "0.4px",
                        lineHeight: "12px",
                        whiteSpace: "nowrap",
                        fontFamily: "var(--font-pulse-sans)",
                      }}
                    >
                      FORECAST
                    </span>
                  </div>
                )}

                {/* HTML Overlay: Crisp Circular Data Dots */}
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    pointerEvents: "none",
                  }}
                >
                  {revPts.map((pt, i) => {
                    const isAct = i <= lastActualIdx;
                    const isHov = i === hoveredIdx;
                    const sz = isHov ? 10 : 8;
                    return (
                      <span
                        key={`r-hdot-${i}`}
                        className="traj-data-dot"
                        title={`${months[i]}: ${revenueLabel} ${formatShortMoney(pt.val)}`}
                        style={{
                          position: "absolute",
                          left: `${((i + 0.5) / months.length) * 100}%`,
                          top: `${pt.y}px`,
                          width: `${sz}px`,
                          height: `${sz}px`,
                          borderRadius: "50%",
                          transform: "translate(-50%, -50%)",
                          background: isAct ? "#9900ff" : "#ffffff",
                          border: "2px solid #9900ff",
                          boxSizing: "border-box",
                          boxShadow: isHov ? "0 0 0 4px rgba(153, 0, 255, 0.2)" : "none",
                        }}
                      />
                    );
                  })}
                  {showGrossProfit && gpPts.map((pt, i) => {
                    const isAct = i <= lastActualIdx;
                    const isHov = i === hoveredIdx;
                    const sz = isHov ? 10 : 8;
                    return (
                      <span
                        key={`gp-hdot-${i}`}
                        className="traj-data-dot"
                        title={`${months[i]}: Gross profit ${formatShortMoney(pt.val)}`}
                        style={{
                          position: "absolute",
                          left: `${((i + 0.5) / months.length) * 100}%`,
                          top: `${pt.y}px`,
                          width: `${sz}px`,
                          height: `${sz}px`,
                          borderRadius: "50%",
                          transform: "translate(-50%, -50%)",
                          background: isAct ? "#e69138" : "#ffffff",
                          border: "2px solid #e69138",
                          boxSizing: "border-box",
                          boxShadow: isHov ? "0 0 0 4px rgba(230, 145, 56, 0.2)" : "none",
                        }}
                      />
                    );
                  })}
                  {opPts.map((pt, i) => {
                    const isAct = i <= lastActualIdx;
                    const isHov = i === hoveredIdx;
                    const sz = isHov ? 10 : 8;
                    return (
                      <span
                        key={`op-hdot-${i}`}
                        className="traj-data-dot"
                        title={`${months[i]}: Operating profit ${formatShortMoney(pt.val)}`}
                        style={{
                          position: "absolute",
                          left: `${((i + 0.5) / months.length) * 100}%`,
                          top: `${pt.y}px`,
                          width: `${sz}px`,
                          height: `${sz}px`,
                          borderRadius: "50%",
                          transform: "translate(-50%, -50%)",
                          background: isAct ? "#1155cc" : "#ffffff",
                          border: "2px solid #1155cc",
                          boxSizing: "border-box",
                          boxShadow: isHov ? "0 0 0 4px rgba(17, 85, 204, 0.2)" : "none",
                        }}
                      />
                    );
                  })}
                </div>

                {/* HTML Overlay: X-Axis Month Labels centered under each column */}
                <div
                  className="traj-x-labels"
                  style={{
                    position: "absolute",
                    left: 0,
                    right: 0,
                    top: `${paddingTop + chartH + 8}px`,
                    display: "grid",
                    gridTemplateColumns: `repeat(${months.length}, minmax(0, 1fr))`,
                    pointerEvents: "none",
                  }}
                >
                  {months.map((m, i) => {
                    const isAct = i <= lastActualIdx;
                    const fullLbl = String(m || "").trim();
                    const shortLbl =
                      months.length > 6
                        ? fullLbl.replace(/[\s\-/']+\d{2,4}$/, "")
                        : fullLbl;
                    return (
                      <span
                        key={`x-hlbl-${i}`}
                        style={{
                          textAlign: "center",
                          fontSize: "var(--pma-text-2xs, 10px)",
                          lineHeight: "14px",
                          fontWeight: isAct ? 600 : 500,
                          color: isAct ? "#1e293b" : "#64748b",
                          whiteSpace: "nowrap",
                          fontFamily: "var(--font-pulse-sans)",
                        }}
                      >
                        {shortLbl !== fullLbl ? (
                          <>
                            <span className="traj-xlbl-desktop">{fullLbl}</span>
                            <span className="traj-xlbl-mobile">{shortLbl}</span>
                          </>
                        ) : (
                          fullLbl
                        )}
                      </span>
                    );
                  })}
                </div>

                {/* Interactive Tooltip Card */}
                {hoveredIdx !== null && (
                  <div
                    style={{
                      position: "absolute",
                      top: "14px",
                      left: `${((hoveredIdx + 0.5) / months.length) * 100}%`,
                      transform: (() => {
                        const pct = (hoveredIdx + 0.5) / months.length;
                        if (pct <= 0.22) return "translateX(-10%)";
                        if (pct >= 0.78) return "translateX(-90%)";
                        return "translateX(-50%)";
                      })(),
                      background: "rgba(255, 255, 255, 0.98)",
                      backdropFilter: "blur(8px)",
                      border: "1px solid #cbd5e1",
                      borderRadius: "8px",
                      padding: "8px 12px",
                      boxShadow: "0 10px 25px -5px rgba(0, 0, 0, 0.12), 0 8px 10px -6px rgba(0, 0, 0, 0.06)",
                      pointerEvents: "none",
                      zIndex: 10,
                      whiteSpace: "nowrap",
                      fontSize: "var(--pma-text-xs, 11px)",
                      fontFamily: "var(--font-pulse-sans)",
                      minWidth: "160px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: "10px",
                        borderBottom: "1px solid #e2e8f0",
                        paddingBottom: "5px",
                        marginBottom: "6px",
                      }}
                    >
                      <span style={{ fontWeight: 700, color: "#0f172a", fontSize: "var(--pma-text-sm, 12px)" }}>
                        {hoveredMonth}
                      </span>
                      <span
                        style={{
                          fontSize: "var(--pma-text-2xs, 9.5px)",
                          fontWeight: 700,
                          padding: "1px 6px",
                          borderRadius: "4px",
                          background: hoveredIsActual ? "#f4f7fa" : "rgba(0, 71, 171, 0.08)",
                          color: hoveredIsActual ? "#64748b" : "#0047AB",
                          fontStyle: hoveredIsActual ? "normal" : "italic",
                        }}
                      >
                        {hoveredIsActual ? "Actual" : "Forecast"}
                      </span>
                    </div>

                    <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "5px" }}>
                          <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: "#9900ff" }} />
                          <span style={{ color: "#475569" }}>{revenueLabel}:</span>
                        </div>
                        <span style={{ fontWeight: 700, color: "#9900ff", fontVariantNumeric: "tabular-nums" }}>
                          {formatFullMoney(hoveredRev)}
                        </span>
                      </div>

                      {showGrossProfit && (
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "5px" }}>
                            <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: "#e69138" }} />
                            <span style={{ color: "#475569" }}>Gross profit:</span>
                          </div>
                          <span style={{ fontWeight: 700, color: "#e69138", fontVariantNumeric: "tabular-nums" }}>
                            {formatFullMoney(hoveredGp)}
                          </span>
                        </div>
                      )}

                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "5px" }}>
                          <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: "#1155cc" }} />
                          <span style={{ color: "#475569" }}>Operating profit:</span>
                        </div>
                        <span style={{ fontWeight: 700, color: "#1155cc", fontVariantNumeric: "tabular-nums" }}>
                          {formatFullMoney(hoveredOp)}
                        </span>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </td>

            {/* Right Total Spacer: (width: 7.8% on FY, 110px on YTD), no borders */}
            <td
              className="traj-col-total"
              style={{
                padding: 0,
                border: "none",
                background: "transparent",
                ...(layout === "fy"
                  ? { width: "7.8%", minWidth: "7.8%" }
                  : { width: "110px", minWidth: "110px", maxWidth: "110px" }),
              }}
            />
          </tr>
        </tbody>
      </table>
      </div>

      {/* Static Centered Legend Underneath the Chart */}
      <div
        className="perf-traj-legend"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: "20px",
          padding: "12px 14px 14px 14px",
          fontSize: "var(--pma-text-xs, 11px)",
          fontFamily: "var(--font-pulse-sans)",
          flexWrap: "wrap",
          width: "100%",
          boxSizing: "border-box",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
          <span
            style={{
              width: "9px",
              height: "9px",
              borderRadius: "50%",
              background: "#9900ff",
              display: "inline-block",
            }}
          />
          <span style={{ color: "#334155", fontWeight: 600 }}>{revenueLabel}</span>
        </div>
        {showGrossProfit && (
          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <span
              style={{
                width: "9px",
                height: "9px",
                borderRadius: "50%",
                background: "#e69138",
                display: "inline-block",
              }}
            />
            <span style={{ color: "#334155", fontWeight: 600 }}>Gross profit</span>
          </div>
        )}
        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
          <span
            style={{
              width: "9px",
              height: "9px",
              borderRadius: "50%",
              background: "#1155cc",
              display: "inline-block",
            }}
          />
          <span style={{ color: "#334155", fontWeight: 600 }}>Operating profit</span>
        </div>
        <span className="perf-traj-legend-sep" style={{ width: "1px", height: "12px", background: "#cbd5e1" }} />
        <div style={{ display: "flex", alignItems: "center", gap: "6px", color: "#64748b", fontSize: "var(--pma-text-2xs, 10.5px)" }}>
          <span
            style={{
              width: "16px",
              height: "2.5px",
              background: "#64748b",
              borderRadius: "2px",
              display: "inline-block",
            }}
          />
          <span>Solid = Actual</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "6px", color: "#64748b", fontSize: "var(--pma-text-2xs, 10.5px)" }}>
          <span
            style={{
              width: "16px",
              height: "0px",
              borderTop: "2.5px dashed #64748b",
              display: "inline-block",
            }}
          />
          <span>Dashed = Forecast</span>
        </div>
      </div>

      <style jsx>{`
        .traj-xlbl-mobile {
          display: none;
        }
        @media (max-width: 640px) {
          .fy-chart-outer-block {
            width: 100% !important;
            max-width: 100% !important;
            margin-top: 20px !important;
          }
          .fy-chart-scroll-wrapper {
            width: 100% !important;
            max-width: 100% !important;
            overflow-x: hidden !important;
          }
          .perf-traj-table {
            width: 100% !important;
            min-width: 0 !important;
            max-width: 100% !important;
          }
          .traj-col-first {
            width: 48px !important;
            min-width: 48px !important;
            max-width: 48px !important;
            position: static !important;
            z-index: auto !important;
            background: transparent !important;
          }
          .traj-col-total {
            width: 4px !important;
            min-width: 4px !important;
            max-width: 4px !important;
          }
          .traj-col-month {
            width: calc((100% - 52px) / ${months.length}) !important;
            min-width: 0 !important;
            max-width: none !important;
          }
          .traj-col-center {
            width: calc(100% - 52px) !important;
            min-width: 0 !important;
            max-width: none !important;
          }
          .traj-svg {
            width: 100% !important;
            min-width: 0 !important;
          }
          .traj-data-dot {
            width: 6px !important;
            height: 6px !important;
            border-width: 1.5px !important;
          }
          .traj-xlbl-desktop {
            display: none !important;
          }
          .traj-xlbl-mobile {
            display: inline !important;
          }
          .traj-x-labels span {
            font-size: 8.5px !important;
          }
          .traj-badge-actual,
          .traj-badge-forecast {
            font-size: 7.5px !important;
            padding: 1px 4px !important;
            letter-spacing: 0.2px !important;
          }
          .traj-badge-actual {
            right: 2px !important;
          }
          .traj-badge-forecast {
            left: 2px !important;
          }
          .perf-traj-legend {
            gap: 8px 14px !important;
            padding: 10px 10px 12px 10px !important;
          }
          .perf-traj-legend-sep {
            display: none !important;
          }
        }
        @media (orientation: landscape) and (max-width: 1024px) {
          .fy-chart-outer-block {
            margin: 38px 0 0 0 !important;
            width: ${layout === "fy" ? "100%" : "fit-content"} !important;
            max-width: 100% !important;
          }
        }
        @media (max-width: 768px) and (orientation: portrait) {
          .fy-chart-outer-block {
            margin: 20px 0 0 0 !important;
            width: 100% !important;
            max-width: 100% !important;
          }
        }
      `}</style>
    </div>
  );
}
