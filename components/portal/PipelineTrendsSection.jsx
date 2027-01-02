import React, { useState, useMemo, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import { useModalEscape } from "../../hooks/useModalEscape";
import { formatMoney as universalFormatMoney } from "../../services/deepDiveHelper";
import { downloadCsv } from "../../utils/helpers";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";
import {
  NO_LEAD_SOURCE_LABEL,
  NO_PRODUCT_LINE_LABEL,
  computePipelineWeekMovement,
} from "../../utils/leadSourceAnalysisMath";

function computeNiceScale_(maxVal) {
  const safeMax = Number.isFinite(maxVal) && maxVal > 0 ? maxVal : 1000;
  const roughStep = safeMax / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(Math.max(1, roughStep))));
  const residual = roughStep / mag;
  let step;
  if (residual <= 1) step = 1 * mag;
  else if (residual <= 2) step = 2 * mag;
  else if (residual <= 2.5) step = 2.5 * mag;
  else if (residual <= 5) step = 5 * mag;
  else step = 10 * mag;
  if (!Number.isFinite(step) || step <= 0) step = 1000;

  const niceMax = Math.max(step, Math.ceil(safeMax / step) * step);
  const ticks = [];
  for (let v = 0; v <= niceMax + step * 0.001 && ticks.length < 25; v += step) {
    ticks.push(Math.round(v));
  }
  return { min: 0, max: niceMax, step, ticks };
}

function getRectFromEvent_(e) {
  if (!e?.currentTarget || typeof e.currentTarget.getBoundingClientRect !== "function") {
    return {
      top: 200,
      bottom: 220,
      left: typeof window !== "undefined" ? window.innerWidth / 2 - 20 : 400,
      width: 40,
      height: 20,
    };
  }
  const r = e.currentTarget.getBoundingClientRect();
  return {
    top: r.top,
    bottom: r.bottom,
    left: r.left,
    width: r.width,
    height: r.height,
  };
}

function formatSignedMoney_(val, fmtMoney) {
  const n = Number(val) || 0;
  if (Math.abs(n) < 0.5) return fmtMoney(0);
  return `${n > 0 ? "+" : "-"}${fmtMoney(Math.abs(n))}`;
}

function formatSignedPct_(pct) {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return "";
  const rounded = Math.round(pct * 10) / 10;
  return `${rounded > 0 ? "+" : ""}${rounded.toFixed(1)}%`;
}

export function PipelineTrendsKpiStrip({
  trendsView,
  currencySymbol,
  thousandsSeparator,
}) {
  const fmtMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);
  const cur = trendsView?.currentPoint;
  const vsLast = trendsView?.vsLastWeek;
  const vsWin = trendsView?.vsWindowStart;
  const nb = trendsView?.nbToFindCoverage;
  const hasNb = Boolean(nb?.hasNbToFind);
  const isFiltered = Boolean(trendsView?.isFiltered);
  const topSource = trendsView?.topLeadSource || null;

  const deltaColor = (val) => {
    const n = Number(val) || 0;
    if (Math.abs(n) < 0.5) return "#475569";
    return n > 0 ? "#15803d" : "#b91c1c";
  };

  return (
    <div className="portal-kpi-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "12px" }}>
      {/* Card 1: Current open pipeline */}
      <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          Current open pipeline (weighted)
        </div>
        <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0047AB", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {fmtMoney(cur?.weightedTotal || 0)}
        </div>
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          Unweighted: {fmtMoney(cur?.unweightedTotal || 0)} · {cur?.dealCount || 0} {(cur?.dealCount || 0) === 1 ? "deal" : "deals"}
          {cur && cur.unweightedTotal > 0 ? ` (${cur.avgLikelihoodPct.toFixed(0)}% avg)` : ""}
        </div>
      </div>

      {/* Card 2: Change vs last week */}
      <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          Change vs last snapshot
        </div>
        {vsLast ? (
          <>
            <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: deltaColor(vsLast.weightedDelta), lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {formatSignedMoney_(vsLast.weightedDelta, fmtMoney)}
              {vsLast.weightedPct !== null ? (
                <span style={{ fontSize: "0.85rem", fontWeight: 600, marginLeft: "5px" }}>
                  ({formatSignedPct_(vsLast.weightedPct)})
                </span>
              ) : null}
            </div>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              Unweighted: {formatSignedMoney_(vsLast.unweightedDelta, fmtMoney)} · vs {vsLast.baseLabel}
            </div>
          </>
        ) : (
          <>
            <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              Baseline ready
            </div>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              Weekly snapshots run Mondays 2am–4am
            </div>
          </>
        )}
      </div>

      {/* Card 3: Change over period */}
      <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          Change over period
        </div>
        {vsWin ? (
          <>
            <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: deltaColor(vsWin.weightedDelta), lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {formatSignedMoney_(vsWin.weightedDelta, fmtMoney)}
              {vsWin.weightedPct !== null ? (
                <span style={{ fontSize: "0.85rem", fontWeight: 600, marginLeft: "5px" }}>
                  ({formatSignedPct_(vsWin.weightedPct)})
                </span>
              ) : null}
            </div>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              Unweighted: {formatSignedMoney_(vsWin.unweightedDelta, fmtMoney)} · since {vsWin.baseLabel}
            </div>
          </>
        ) : (
          <>
            <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              —
            </div>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              Trend builds as weekly snapshots accrue
            </div>
          </>
        )}
      </div>

      {/* Card 4: New business to find coverage (or Top lead source if NB not used) */}
      {hasNb ? (
        <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            New business to find ({nb.fyLabel || "Current FY"})
          </div>
          <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {fmtMoney(nb.nbToFindFyRemaining || 0)}
            <span style={{ fontSize: "0.8rem", fontWeight: 600, color: "#64748b", marginLeft: "5px" }}>
              remaining
            </span>
          </div>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {nb.coveredPct !== null ? `${nb.coveredPct.toFixed(0)}% of ${fmtMoney(nb.unconfirmedFyTotal)} gap covered` : "FY pipeline coverage"}
            {isFiltered ? ` (client-wide ${nb.fyLabel})` : ""}
          </div>
        </div>
      ) : (
        <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            Top lead source
          </div>
          <div
            className="portal-kpi-value"
            style={{
              fontSize: "1.3rem",
              fontWeight: 800,
              color: "#0f172a",
              lineHeight: 1.15,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
            title={topSource?.label || ""}
          >
            {topSource ? topSource.label : "—"}
          </div>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {topSource
              ? `${fmtMoney(topSource.value)} (${topSource.sharePct.toFixed(1)}%) · ${topSource.dealCount} ${topSource.dealCount === 1 ? "deal" : "deals"}`
              : "No open pipeline deals"}
          </div>
        </div>
      )}
    </div>
  );
}

export function PipelineTrendsMainChart({
  trendsView,
  amountLabel,
  currencySymbol,
  thousandsSeparator,
  hoveredCategoryKey,
  onHoverCategory,
  onHoverTooltip,
  onLeaveHover,
  onClickPoint,
  onClickSegment,
}) {
  const points = useMemo(() => trendsView?.points || [], [trendsView?.points]);
  const breakdown = trendsView?.breakdown || "total";
  const weighting = trendsView?.weighting || "weighted";
  const activeCategories = trendsView?.activeCategories || [];

  const maxVal = useMemo(() => {
    let m = 1000;
    for (const pt of points) {
      if (breakdown === "total") {
        m = Math.max(m, pt.unweightedTotal || 0, pt.weightedTotal || 0);
      } else {
        const val = weighting === "unweighted" ? pt.unweightedTotal : pt.weightedTotal;
        m = Math.max(m, val || 0);
      }
    }
    return m;
  }, [points, breakdown, weighting]);

  const scale = useMemo(() => computeNiceScale_(maxVal * 1.12), [maxVal]);

  const width = 1100;
  const height = 340;
  const padLeft = 70;
  const padRight = 24;
  const padTop = 30;
  const padBottom = 50;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const yForVal = (v) => padTop + plotH - ((v - scale.min) / (scale.max - scale.min || 1)) * plotH;
  const slotW = plotW / Math.max(1, points.length);
  const barW = Math.min(58, Math.max(14, slotW * 0.62));
  const innerBarW = Math.max(10, barW * 0.62);

  const fmtShortAxis = (n) => {
    if (n === 0) return `${currencySymbol}0`;
    const abs = Math.abs(n);
    if (abs >= 1000000) return `${n < 0 ? "-" : ""}${currencySymbol}${(abs / 1000000).toFixed(1)}m`;
    if (abs >= 1000) return `${n < 0 ? "-" : ""}${currencySymbol}${Math.round(abs / 1000)}k`;
    return `${n < 0 ? "-" : ""}${currencySymbol}${Math.round(abs)}`;
  };
  const fmtMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);

  // Label stride so dense 52-week timelines stay legible
  const labelStride = points.length > 30 ? 4 : points.length > 16 ? 2 : 1;

  const linePointsAttr = useMemo(() => {
    if (breakdown !== "total" || points.length < 2) return "";
    return points
      .map((pt, ptIdx) => {
        const cx = padLeft + slotW * (ptIdx + 0.5);
        const cy = yForVal(pt.weightedTotal || 0);
        return `${cx.toFixed(1)},${cy.toFixed(1)}`;
      })
      .join(" ");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [breakdown, points, slotW, scale.min, scale.max]);

  const getPriorForPt = (ptIdx) => {
    if (ptIdx > 0) return points[ptIdx - 1];
    return trendsView?.priorRefPoint || null;
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
      <div style={{ width: "100%", overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="xMidYMid meet"
          style={{
            width: "100%",
            minWidth: points.length > 14 ? "660px" : "320px",
            maxHeight: "360px",
            height: "auto",
            display: "block",
          }}
          role="img"
          aria-label="Open pipeline over time chart"
        >
          {/* Y-axis gridlines */}
          {scale.ticks.map((tick) => {
            const y = yForVal(tick);
            const isZero = Math.abs(tick) < 0.001;
            return (
              <g key={tick}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={padLeft + plotW}
                  y2={y}
                  stroke={isZero ? "#334155" : "#e2e8f0"}
                  strokeWidth={isZero ? 1.4 : 1}
                />
                <text
                  x={padLeft - 10}
                  y={y + 4}
                  textAnchor="end"
                  fontSize="11.5"
                  fontWeight={isZero ? 700 : 500}
                  fill={isZero ? "#1e293b" : "#64748b"}
                  style={{ fontFamily: "var(--font-pulse-sans)" }}
                >
                  {fmtShortAxis(tick)}
                </text>
              </g>
            );
          })}

          {breakdown === "total" ? (
            <>
              {points.map((pt, ptIdx) => {
                const cx = padLeft + slotW * (ptIdx + 0.5);
                const yBottom = yForVal(0);
                const yUnw = yForVal(pt.unweightedTotal || 0);
                const yW = yForVal(pt.weightedTotal || 0);
                const unwH = Math.max(2, yBottom - yUnw);
                const wH = Math.max(2, yBottom - yW);
                const priorPt = getPriorForPt(ptIdx);
                const wowW = priorPt ? pt.weightedTotal - priorPt.weightedTotal : null;
                const showLabel = ptIdx === points.length - 1 || ptIdx % labelStride === 0;

                const tooltipPayload = (e) => ({
                  x: e.clientX,
                  y: e.clientY,
                  title: pt.isLiveCurrent ? "Current live pipeline" : `Week of ${pt.label}`,
                  color: pt.isLiveCurrent ? "#1d4ed8" : "#0047AB",
                  rows: [
                    { label: `Weighted ${amountLabel.toLowerCase()}`, value: fmtMoney(pt.weightedTotal) },
                    { label: `Unweighted ${amountLabel.toLowerCase()}`, value: fmtMoney(pt.unweightedTotal) },
                    { label: "Avg likelihood", value: `${pt.avgLikelihoodPct.toFixed(0)}%` },
                    { label: "Open deals", value: String(pt.dealCount) },
                    ...(wowW !== null ? [{ label: "Vs prior snapshot", value: formatSignedMoney_(wowW, fmtMoney) }] : []),
                  ],
                  hint: "Click to inspect deals & movement",
                });

                return (
                  <g
                    key={pt.pointKey}
                    style={{ cursor: "pointer" }}
                    onMouseEnter={(e) => onHoverTooltip(tooltipPayload(e))}
                    onMouseMove={(e) => onHoverTooltip(tooltipPayload(e))}
                    onMouseLeave={onLeaveHover}
                    onClick={(e) => {
                      e.stopPropagation();
                      onClickPoint(pt, priorPt, getRectFromEvent_(e));
                    }}
                  >
                    {/* Unweighted outer backdrop bar */}
                    <rect
                      x={cx - barW / 2}
                      y={yUnw}
                      width={barW}
                      height={unwH}
                      rx={3}
                      fill={pt.isLiveCurrent ? "#eff6ff" : "#dbeafe"}
                      stroke={pt.isLiveCurrent ? "#60a5fa" : "#93c5fd"}
                      strokeWidth={1.2}
                      strokeDasharray={pt.isLiveCurrent ? "4 2" : undefined}
                    />
                    {/* Weighted foreground bar */}
                    <rect
                      x={cx - innerBarW / 2}
                      y={yW}
                      width={innerBarW}
                      height={wH}
                      rx={2}
                      fill={pt.isLiveCurrent ? "#1d4ed8" : "#0047AB"}
                    />
                    {/* Top value label */}
                    {(points.length <= 14 || ptIdx === points.length - 1) && (
                      <text
                        x={cx}
                        y={Math.min(yUnw, yW) - 8}
                        textAnchor="middle"
                        fontSize="11"
                        fontWeight={700}
                        fill="#1e293b"
                        style={{ fontFamily: "var(--font-pulse-sans)" }}
                      >
                        {fmtShortAxis(pt.weightedTotal)}
                      </text>
                    )}
                    {/* X-axis label */}
                    {showLabel && (
                      <text
                        x={cx}
                        y={padTop + plotH + 20}
                        textAnchor="middle"
                        fontSize="11"
                        fontWeight={pt.isLiveCurrent ? 700 : 600}
                        fill={pt.isLiveCurrent ? "#0047AB" : "#334155"}
                        style={{ fontFamily: "var(--font-pulse-sans)" }}
                      >
                        {pt.shortLabel}
                      </text>
                    )}
                    {pt.isLiveCurrent && (
                      <text
                        x={cx}
                        y={padTop + plotH + 34}
                        textAnchor="middle"
                        fontSize="10"
                        fontWeight={600}
                        fill="#1d4ed8"
                        style={{ fontFamily: "var(--font-pulse-sans)" }}
                      >
                        Live
                      </text>
                    )}
                  </g>
                );
              })}

              {/* Weighted trend connector line */}
              {linePointsAttr && (
                <polyline
                  points={linePointsAttr}
                  fill="none"
                  stroke="#0f172a"
                  strokeOpacity={0.35}
                  strokeWidth={1.8}
                  pointerEvents="none"
                />
              )}
              {points.length >= 2 &&
                points.map((pt, ptIdx) => {
                  const cx = padLeft + slotW * (ptIdx + 0.5);
                  const cy = yForVal(pt.weightedTotal || 0);
                  return (
                    <circle
                      key={`dot-${pt.pointKey}`}
                      cx={cx}
                      cy={cy}
                      r={3}
                      fill="#ffffff"
                      stroke="#0047AB"
                      strokeWidth={2}
                      pointerEvents="none"
                    />
                  );
                })}
            </>
          ) : (
            points.map((pt, ptIdx) => {
              const cx = padLeft + slotW * (ptIdx + 0.5);
              const x = cx - barW / 2;
              const priorPt = getPriorForPt(ptIdx);
              const totalVal = weighting === "unweighted" ? pt.unweightedTotal : pt.weightedTotal;
              const totalTopY = yForVal(totalVal || 0);
              const showLabel = ptIdx === points.length - 1 || ptIdx % labelStride === 0;
              let running = 0;

              return (
                <g key={pt.pointKey}>
                  {(pt.segments || []).map((seg, segIdx) => {
                    const yBottom = yForVal(running);
                    const yTop = yForVal(running + seg.value);
                    running += seg.value;
                    const segH = Math.max(2, yBottom - yTop);
                    const isTop = segIdx === pt.segments.length - 1;
                    const isDimmed = hoveredCategoryKey && hoveredCategoryKey !== seg.key;
                    const sharePct = totalVal > 0 ? (seg.value / totalVal) * 100 : 0;

                    const tooltipData = (e) => ({
                      x: e.clientX,
                      y: e.clientY,
                      title: `${pt.isLiveCurrent ? "Current" : `Week of ${pt.label}`} · ${seg.label}`,
                      color: seg.color,
                      rows: [
                        { label: weighting === "unweighted" ? "Unweighted" : "Weighted", value: fmtMoney(seg.value) },
                        { label: "Share of week", value: `${sharePct.toFixed(1)}%` },
                        { label: "Deals", value: String(seg.dealCount) },
                      ],
                      hint: "Click to view deals",
                    });

                    return (
                      <rect
                        key={`${pt.pointKey}-${seg.key}`}
                        x={x}
                        y={yTop}
                        width={barW}
                        height={segH}
                        rx={isTop ? 2 : 0}
                        fill={seg.color}
                        opacity={isDimmed ? 0.25 : 1}
                        style={{ cursor: "pointer", transition: "opacity 0.12s ease" }}
                        onMouseEnter={(e) => {
                          onHoverCategory(seg.key);
                          onHoverTooltip(tooltipData(e));
                        }}
                        onMouseMove={(e) => onHoverTooltip(tooltipData(e))}
                        onMouseLeave={() => {
                          onHoverCategory(null);
                          onLeaveHover();
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          onClickSegment(pt, priorPt, seg.key, seg.label, seg.color, getRectFromEvent_(e));
                        }}
                      />
                    );
                  })}

                  {(points.length <= 14 || ptIdx === points.length - 1) && (
                    <text
                      x={cx}
                      y={totalTopY - 8}
                      textAnchor="middle"
                      fontSize="11"
                      fontWeight={700}
                      fill="#334155"
                      style={{ cursor: "pointer", fontFamily: "var(--font-pulse-sans)" }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onClickPoint(pt, priorPt, getRectFromEvent_(e));
                      }}
                    >
                      {fmtShortAxis(totalVal || 0)}
                    </text>
                  )}

                  {showLabel && (
                    <g
                      style={{ cursor: "pointer" }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onClickPoint(pt, priorPt, getRectFromEvent_(e));
                      }}
                    >
                      <text
                        x={cx}
                        y={padTop + plotH + 20}
                        textAnchor="middle"
                        fontSize="11"
                        fontWeight={pt.isLiveCurrent ? 700 : 600}
                        fill={pt.isLiveCurrent ? "#0047AB" : "#334155"}
                        style={{ fontFamily: "var(--font-pulse-sans)" }}
                      >
                        {pt.shortLabel}
                      </text>
                      {pt.isLiveCurrent && (
                        <text
                          x={cx}
                          y={padTop + plotH + 34}
                          textAnchor="middle"
                          fontSize="10"
                          fontWeight={600}
                          fill="#1d4ed8"
                          style={{ fontFamily: "var(--font-pulse-sans)" }}
                        >
                          Live
                        </text>
                      )}
                    </g>
                  )}
                </g>
              );
            })
          )}
        </svg>
      </div>

      {/* Legend */}
      {breakdown === "total" ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "14px", paddingTop: "6px", borderTop: "1px solid #f1f5f9", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontWeight: 600 }}>
            <span style={{ width: "12px", height: "12px", borderRadius: "2px", background: "#0047AB", display: "inline-block" }} />
            <span>Weighted {amountLabel.toLowerCase()}</span>
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontWeight: 600 }}>
            <span style={{ width: "12px", height: "12px", borderRadius: "2px", background: "#dbeafe", border: "1px solid #93c5fd", display: "inline-block" }} />
            <span>Unweighted {amountLabel.toLowerCase()}</span>
          </span>
        </div>
      ) : activeCategories.length > 0 ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "5px", paddingTop: "8px", borderTop: "1px solid #f1f5f9" }}>
          {activeCategories.map((cat) => {
            const isActive = hoveredCategoryKey === cat.key;
            return (
              <button
                key={cat.key}
                type="button"
                onMouseEnter={() => onHoverCategory(cat.key)}
                onMouseLeave={() => onHoverCategory(null)}
                onClick={(e) => {
                  e.stopPropagation();
                  const cur = trendsView?.currentPoint;
                  const prev = trendsView?.previousPoint;
                  if (cur) {
                    onClickSegment(cur, prev, cat.key, cat.label, cat.color, getRectFromEvent_(e));
                  }
                }}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  padding: "3px 8px",
                  borderRadius: "999px",
                  border: `1px solid ${isActive ? cat.color : "#e2e8f0"}`,
                  background: isActive ? "#f8fafc" : "#ffffff",
                  color: "#334155",
                  fontSize: "var(--pma-text-xs, 11px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                <span style={{ width: "8px", height: "8px", borderRadius: "2px", background: cat.color, flexShrink: 0 }} />
                <span>{cat.label}</span>
                <span style={{ color: "#64748b", fontWeight: 500 }}>{fmtMoney(cat.currentValue)}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function PipelineTrendsBreakdownTable({
  trendsView,
  currencySymbol,
  thousandsSeparator,
  hoveredCategoryKey,
  onHoverCategory,
  onClickCategory,
}) {
  const activeCategories = trendsView?.activeCategories || [];
  if (trendsView?.breakdown === "total" || activeCategories.length === 0) return null;

  const fmtMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);
  const weighting = trendsView?.weighting || "weighted";
  const breakdownLabelMap = {
    productLine: "Product line",
    leadSource: "Lead source",
    likelihood: "Likelihood band",
    jobType: "Deal type",
  };
  const dimLabel = breakdownLabelMap[trendsView?.breakdown] || "Category";

  return (
    <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 16px", boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: "8px", gap: "8px", flexWrap: "wrap" }}>
        <h3 style={{ margin: 0, fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0f172a" }}>
          Current open pipeline by {dimLabel.toLowerCase()}
        </h3>
        <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
          Click any row to view open deals
        </span>
      </div>
      <div style={{ width: "100%", overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-sm, 12.5px)", minWidth: "560px" }}>
          <thead>
            <tr style={{ borderBottom: "1px solid #e2e8f0", color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)", textAlign: "left" }}>
              <th style={{ padding: "6px 8px" }}>{dimLabel}</th>
              <th style={{ padding: "6px 8px", textAlign: "right" }}>Weighted</th>
              <th style={{ padding: "6px 8px", textAlign: "right" }}>Unweighted</th>
              <th style={{ padding: "6px 8px", textAlign: "right" }}>Share ({weighting})</th>
              <th style={{ padding: "6px 8px", textAlign: "right" }}>Deals</th>
              <th style={{ padding: "6px 8px", textAlign: "right" }}>Vs prior snapshot</th>
            </tr>
          </thead>
          <tbody>
            {activeCategories.map((cat) => {
              const isHover = hoveredCategoryKey === cat.key;
              const wowColor =
                cat.wowDelta === null || Math.abs(cat.wowDelta) < 0.5
                  ? "#64748b"
                  : cat.wowDelta > 0
                    ? "#15803d"
                    : "#b91c1c";
              return (
                <tr
                  key={cat.key}
                  onMouseEnter={() => onHoverCategory(cat.key)}
                  onMouseLeave={() => onHoverCategory(null)}
                  onClick={(e) => {
                    const cur = trendsView?.currentPoint;
                    const prev = trendsView?.previousPoint;
                    if (cur) {
                      onClickCategory(cur, prev, cat.key, cat.label, cat.color, getRectFromEvent_(e));
                    }
                  }}
                  style={{
                    borderBottom: "1px solid #f1f5f9",
                    background: isHover ? "#f8fafc" : "transparent",
                    cursor: "pointer",
                  }}
                >
                  <td style={{ padding: "7px 8px", fontWeight: 600, color: "#0f172a" }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: "7px" }}>
                      <span style={{ width: "9px", height: "9px", borderRadius: "2px", background: cat.color, flexShrink: 0 }} />
                      <span>{cat.label}</span>
                    </span>
                  </td>
                  <td style={{ padding: "7px 8px", textAlign: "right", fontWeight: 700, color: "#0047AB", fontVariantNumeric: "tabular-nums" }}>
                    {fmtMoney(cat.currentWeighted)}
                  </td>
                  <td style={{ padding: "7px 8px", textAlign: "right", color: "#334155", fontVariantNumeric: "tabular-nums" }}>
                    {fmtMoney(cat.currentUnweighted)}
                  </td>
                  <td style={{ padding: "7px 8px", textAlign: "right", color: "#475569", fontVariantNumeric: "tabular-nums" }}>
                    {cat.sharePct.toFixed(1)}%
                  </td>
                  <td style={{ padding: "7px 8px", textAlign: "right", color: "#475569", fontVariantNumeric: "tabular-nums" }}>
                    {cat.dealCount}
                  </td>
                  <td style={{ padding: "7px 8px", textAlign: "right", fontWeight: 600, color: wowColor, fontVariantNumeric: "tabular-nums" }}>
                    {cat.wowDelta === null ? "—" : formatSignedMoney_(cat.wowDelta, fmtMoney)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function PipelineTrendsWeekPopover({
  popover,
  hasProductLines,
  confirmedMatchers,
  weighting,
  amountLabel,
  currencySymbol,
  thousandsSeparator,
  onClose,
}) {
  const [mounted, setMounted] = useState(false);
  const [activeTab, setActiveTab] = useState("deals"); // 'deals' | 'movement'
  const [searchTerm, setSearchTerm] = useState("");
  const [sortBy, setSortBy] = useState("weighted"); // 'weighted' | 'unweighted' | 'likelihood' | 'client'
  const [sortDir, setSortDir] = useState("desc");
  const [moveFilter, setMoveFilter] = useState("all"); // 'all' | 'added' | 'won' | 'removed' | 'changed'
  const openWidthRef = useRef(typeof window !== "undefined" ? window.innerWidth : 0);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    setSearchTerm("");
    setSortBy("weighted");
    setSortDir("desc");
    setMoveFilter("all");
    setActiveTab(popover?.initialTab || "deals");
  }, [popover]);

  useModalEscape(Boolean(mounted && popover), onClose);

  useEffect(() => {
    if (!popover) return undefined;
    openWidthRef.current = window.innerWidth;
    const onResize = () => {
      if (Math.abs(window.innerWidth - openWidthRef.current) > 40) {
        onClose();
      }
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
    };
  }, [popover, onClose]);

  const placement = useMemo(() => {
    if (!popover?.targetRect || typeof window === "undefined") {
      return { top: "80px", bottom: "auto", left: "24px", width: "920px", maxHeight: "540px" };
    }
    const padding = 16;
    const popoverWidth = Math.min(940, Math.max(320, window.innerWidth - padding * 2));
    const rect = popover.targetRect;
    const spaceBelow = window.innerHeight - rect.bottom - padding;
    const spaceAbove = rect.top - padding;
    const isAbove = spaceBelow < 320 && spaceAbove > spaceBelow;

    let left = rect.left + rect.width / 2 - popoverWidth / 2;
    const maxLeft = window.innerWidth - popoverWidth - padding;
    if (left < padding) left = padding;
    if (left > maxLeft) left = Math.max(padding, maxLeft);

    let top = "auto";
    let bottom = "auto";
    let maxHeight = 480;
    if (isAbove) {
      bottom = `${Math.max(padding, window.innerHeight - rect.top + 8)}px`;
      maxHeight = Math.max(220, Math.min(window.innerHeight * 0.8, spaceAbove - 16));
    } else {
      top = `${Math.max(padding, rect.bottom + 8)}px`;
      maxHeight = Math.max(220, Math.min(window.innerHeight * 0.8, spaceBelow - 16));
    }
    return { top, bottom, left: `${left}px`, width: `${popoverWidth}px`, maxHeight: `${Math.round(maxHeight)}px` };
  }, [popover]);

  const filteredItems = useMemo(() => {
    const raw = Array.isArray(popover?.items) ? popover.items : [];
    const parsedSearch = compileSearchQuery(searchTerm);
    const filtered = raw.filter((it) => {
      if (parsedSearch.isEmpty) return true;
      return matchesCompiledSearchQuery(
        [formatClientNameDisplay(it.customerName), it.jobName, it.productLineLabel, it.leadSourceLabel],
        parsedSearch
      );
    });
    const dirMult = sortDir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      if (sortBy === "client") {
        const cmp = String(a.customerName || "").localeCompare(String(b.customerName || ""));
        if (cmp !== 0) return cmp * dirMult;
      } else if (sortBy === "unweighted") {
        const diff = (Number(a.unweightedAmount) || 0) - (Number(b.unweightedAmount) || 0);
        if (Math.abs(diff) > 0.001) return diff * dirMult;
      } else if (sortBy === "likelihood") {
        const diff = (Number(a.likelihoodPct) || 0) - (Number(b.likelihoodPct) || 0);
        if (Math.abs(diff) > 0.0001) return diff * dirMult;
      } else {
        const diff = (Number(a.weightedAmount) || 0) - (Number(b.weightedAmount) || 0);
        if (Math.abs(diff) > 0.001) return diff * dirMult;
      }
      return (Number(b.weightedAmount) || 0) - (Number(a.weightedAmount) || 0);
    });
  }, [popover?.items, searchTerm, sortBy, sortDir]);

  const movementData = useMemo(() => {
    if (!popover?.point || !popover?.priorPoint) return null;
    return computePipelineWeekMovement({
      currentPoint: popover.point,
      priorPoint: popover.priorPoint,
      confirmedMatchers,
      weighting,
    });
  }, [popover?.point, popover?.priorPoint, confirmedMatchers, weighting]);

  const filteredMovements = useMemo(() => {
    if (!movementData) return [];
    const parsedSearch = compileSearchQuery(searchTerm);
    return (movementData.movements || []).filter((m) => {
      if (moveFilter !== "all" && m.status !== moveFilter) return false;
      if (parsedSearch.isEmpty) return true;
      return matchesCompiledSearchQuery(
        [formatClientNameDisplay(m.item?.customerName), m.item?.jobName, m.item?.productLineLabel, m.item?.leadSourceLabel],
        parsedSearch
      );
    });
  }, [movementData, moveFilter, searchTerm]);

  if (!mounted || !popover) return null;

  const fmtMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);
  const weightedSum = filteredItems.reduce((s, it) => s + (Number(it.weightedAmount) || 0), 0);
  const unweightedSum = filteredItems.reduce((s, it) => s + (Number(it.unweightedAmount) || 0), 0);

  const handleSort = (col) => {
    if (sortBy === col) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(col);
      setSortDir(col === "client" ? "asc" : "desc");
    }
  };

  const renderSortArrow = (col) => {
    if (sortBy !== col) return <span style={{ opacity: 0.35, marginLeft: "4px" }}>↕</span>;
    return <span style={{ marginLeft: "4px" }}>{sortDir === "asc" ? "↑" : "↓"}</span>;
  };

  const handleExportPopoverCsv = () => {
    if (activeTab === "movement" && movementData) {
      const headers = [
        "Status",
        "Client name",
        "Job name",
        "Type",
        ...(hasProductLines ? ["Product line"] : []),
        "Lead source",
        "Prior likelihood %",
        "Current likelihood %",
        `Prior ${weighting} ${amountLabel.toLowerCase()}`,
        `Current ${weighting} ${amountLabel.toLowerCase()}`,
        "Change",
      ];
      const rows = [headers];
      for (const m of filteredMovements) {
        const it = m.item || {};
        rows.push([
          m.statusLabel,
          formatClientNameDisplay(it.customerName),
          it.jobName || "",
          it.jobType || "",
          ...(hasProductLines ? [it.productLineLabel || NO_PRODUCT_LINE_LABEL] : []),
          it.leadSourceLabel || NO_LEAD_SOURCE_LABEL,
          m.prevLikelihoodPct !== null ? `${Math.round(m.prevLikelihoodPct * 100)}%` : "",
          m.currentLikelihoodPct !== null ? `${Math.round(m.currentLikelihoodPct * 100)}%` : "",
          m.prevValue,
          m.currentValue,
          m.delta,
        ]);
      }
      downloadCsv(`Pulse_pipeline_movement_${popover.point?.weekStartDate || "week"}.csv`, rows);
      return;
    }

    const headers = [
      "Client name",
      "Job name",
      "Type",
      ...(hasProductLines ? ["Product line"] : []),
      "Lead source",
      "Likelihood %",
      `Unweighted ${amountLabel.toLowerCase()}`,
      `Weighted ${amountLabel.toLowerCase()}`,
      "Start date",
      "End date",
    ];
    const rows = [headers];
    for (const it of filteredItems) {
      rows.push([
        formatClientNameDisplay(it.customerName),
        it.jobName || "",
        it.jobType || "",
        ...(hasProductLines ? [it.productLineLabel || NO_PRODUCT_LINE_LABEL] : []),
        it.leadSourceLabel || NO_LEAD_SOURCE_LABEL,
        `${Math.round((Number(it.likelihoodPct) || 0) * 100)}%`,
        it.unweightedAmount,
        it.weightedAmount,
        it.startDateDisplay || "",
        it.endDateDisplay || "",
      ]);
    }
    downloadCsv(`Pulse_pipeline_snapshot_${popover.point?.weekStartDate || "week"}.csv`, rows);
  };

  const statusPillStyle = (status) => {
    if (status === "added") return { bg: "#dcfce7", color: "#166534", border: "#86efac" };
    if (status === "won") return { bg: "#dbeafe", color: "#1e40af", border: "#93c5fd" };
    if (status === "removed") return { bg: "#fee2e2", color: "#991b1b", border: "#fca5a5" };
    return { bg: "#fef3c7", color: "#92400e", border: "#fcd34d" };
  };

  return createPortal(
    <div className="ls-popover-backdrop" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={popover.title || "Pipeline snapshot detail"}
        className="ls-popover-box"
        onClick={(e) => e.stopPropagation()}
        style={{
          position: "fixed",
          top: placement.top,
          bottom: placement.bottom,
          left: placement.left,
          width: placement.width,
          maxHeight: placement.maxHeight,
          background: "#ffffff",
          border: "1px solid #cbd5e1",
          borderRadius: "10px",
          boxShadow: "0 16px 36px -6px rgba(15, 23, 42, 0.2), 0 8px 16px -6px rgba(15, 23, 42, 0.08)",
          zIndex: 10020,
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          fontFamily: "var(--font-pulse-sans)",
        }}
      >
        <style>{`
          .ls-popover-backdrop {
            position: fixed;
            inset: 0;
            background: rgba(15, 23, 42, 0.14);
            z-index: 10015;
          }
          @media (max-width: 768px) {
            .ls-popover-backdrop {
              background: rgba(15, 23, 42, 0.45);
              backdrop-filter: blur(2px);
              display: flex;
              align-items: flex-end;
              justify-content: center;
              padding-top: max(24px, calc(env(safe-area-inset-top, 0px) + 12px));
              box-sizing: border-box;
            }
            .ls-popover-box {
              position: relative !important;
              top: auto !important;
              bottom: auto !important;
              left: auto !important;
              width: 100% !important;
              max-width: 100% !important;
              max-height: min(86vh, 100%) !important;
              padding-bottom: env(safe-area-inset-bottom, 0px);
              border-radius: 16px 16px 0 0 !important;
              border-bottom: none !important;
            }
          }
        `}</style>

        {/* Header */}
        <div
          style={{
            padding: "13px 16px",
            borderBottom: "1px solid #e2e8f0",
            background: "#f8fafc",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: "12px",
            flexShrink: 0,
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              {popover.color && (
                <span style={{ width: "10px", height: "10px", borderRadius: "3px", background: popover.color, flexShrink: 0 }} />
              )}
              <span style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#0f172a" }}>{popover.title}</span>
              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#475569", background: "#e2e8f0", padding: "2px 8px", borderRadius: "999px" }}>
                {filteredItems.length} {filteredItems.length === 1 ? "deal" : "deals"}
              </span>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB", background: "#eff6ff", border: "1px solid #bfdbfe", padding: "2px 9px", borderRadius: "999px" }}>
                {fmtMoney(weightedSum)} weighted
              </span>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", background: "#f1f5f9", border: "1px solid #cbd5e1", padding: "2px 9px", borderRadius: "999px" }}>
                {fmtMoney(unweightedSum)} unweighted
              </span>
            </div>
            {popover.subtitle && (
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "3px" }}>{popover.subtitle}</div>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
            <button
              type="button"
              onClick={handleExportPopoverCsv}
              style={{
                padding: "5px 10px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                color: "#334155",
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                cursor: "pointer",
              }}
            >
              Export CSV
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close breakdown"
              style={{
                width: "28px",
                height: "28px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#475569",
                cursor: "pointer",
                fontSize: "var(--pma-text-md, 14px)",
                fontWeight: 700,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              ✕
            </button>
          </div>
        </div>

        {/* Tabs & Search */}
        <div
          style={{
            padding: "9px 16px",
            borderBottom: "1px solid #e2e8f0",
            background: "#ffffff",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "10px",
            flexWrap: "wrap",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "inline-flex", background: "#f1f5f9", borderRadius: "6px", padding: "2px" }}>
            <button
              type="button"
              onClick={() => setActiveTab("deals")}
              style={{
                padding: "4px 10px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                border: "none",
                borderRadius: "4px",
                cursor: "pointer",
                background: activeTab === "deals" ? "#0047AB" : "transparent",
                color: activeTab === "deals" ? "#ffffff" : "#64748b",
              }}
            >
              Open deals ({filteredItems.length})
            </button>
            {movementData && (
              <button
                type="button"
                onClick={() => setActiveTab("movement")}
                style={{
                  padding: "4px 10px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  border: "none",
                  borderRadius: "4px",
                  cursor: "pointer",
                  background: activeTab === "movement" ? "#0047AB" : "transparent",
                  color: activeTab === "movement" ? "#ffffff" : "#64748b",
                }}
              >
                Movement vs {movementData.priorLabel} ({movementData.movements.length})
              </button>
            )}
          </div>

          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search client, job, source..."
            style={{
              padding: "5px 10px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              fontSize: "var(--pma-text-sm, 12px)",
              minWidth: "180px",
              outline: "none",
            }}
          />
        </div>

        {/* Body */}
        <div style={{ overflow: "auto", WebkitOverflowScrolling: "touch", flex: "1 1 auto" }}>
          {activeTab === "movement" && movementData ? (
            <div style={{ display: "flex", flexDirection: "column" }}>
              {/* Movement summary strip */}
              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", padding: "10px 16px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", alignItems: "center" }}>
                {[
                  { id: "all", label: `All (${movementData.movements.length})`, amt: formatSignedMoney_(movementData.summary.netChange, fmtMoney) },
                  { id: "added", label: `Added (${movementData.summary.addedCount})`, amt: `+${fmtMoney(movementData.summary.addedTotal)}` },
                  { id: "won", label: `Won (${movementData.summary.wonCount})`, amt: `-${fmtMoney(movementData.summary.wonTotal)}` },
                  { id: "removed", label: `Lost / removed (${movementData.summary.removedCount})`, amt: `-${fmtMoney(movementData.summary.removedTotal)}` },
                  { id: "changed", label: `Adjusted (${movementData.summary.changedCount})`, amt: formatSignedMoney_(movementData.summary.changedNet, fmtMoney) },
                ].map((pill) => (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() => setMoveFilter(pill.id)}
                    style={{
                      padding: "4px 9px",
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      fontWeight: 600,
                      borderRadius: "6px",
                      border: `1px solid ${moveFilter === pill.id ? "#0047AB" : "#cbd5e1"}`,
                      background: moveFilter === pill.id ? "#eff6ff" : "#ffffff",
                      color: moveFilter === pill.id ? "#0047AB" : "#334155",
                      cursor: "pointer",
                    }}
                  >
                    {pill.label} · {pill.amt}
                  </button>
                ))}
              </div>

              {filteredMovements.length === 0 ? (
                <div style={{ padding: "2rem", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
                  No deal changes recorded between {movementData.priorLabel} and {movementData.currentLabel}.
                </div>
              ) : (
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)", minWidth: "700px" }}>
                  <thead>
                    <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569", textAlign: "left" }}>
                      <th style={{ padding: "8px 12px" }}>Status</th>
                      <th style={{ padding: "8px 10px" }}>Client</th>
                      <th style={{ padding: "8px 10px" }}>Job</th>
                      {hasProductLines && <th style={{ padding: "8px 10px" }}>Product line</th>}
                      <th style={{ padding: "8px 10px" }}>Lead source</th>
                      <th style={{ padding: "8px 10px", textAlign: "right" }}>Likelihood</th>
                      <th style={{ padding: "8px 10px", textAlign: "right" }}>Prior ({weighting})</th>
                      <th style={{ padding: "8px 10px", textAlign: "right" }}>Current ({weighting})</th>
                      <th style={{ padding: "8px 12px", textAlign: "right" }}>Change</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredMovements.map((m, mIdx) => {
                      const it = m.item || {};
                      const st = statusPillStyle(m.status);
                      const likStr =
                        m.prevLikelihoodPct !== null && m.currentLikelihoodPct !== null
                          ? Math.abs(m.prevLikelihoodPct - m.currentLikelihoodPct) >= 0.005
                            ? `${Math.round(m.prevLikelihoodPct * 100)}% → ${Math.round(m.currentLikelihoodPct * 100)}%`
                            : `${Math.round(m.currentLikelihoodPct * 100)}%`
                          : m.currentLikelihoodPct !== null
                            ? `${Math.round(m.currentLikelihoodPct * 100)}%`
                            : `${Math.round((m.prevLikelihoodPct || 0) * 100)}% → 0%`;
                      return (
                        <tr key={`${it.id || it.dealFingerprint || mIdx}-${m.status}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "7px 12px" }}>
                            <span style={{ padding: "2px 7px", borderRadius: "999px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, background: st.bg, color: st.color, border: `1px solid ${st.border}`, whiteSpace: "nowrap" }}>
                              {m.statusLabel}
                            </span>
                          </td>
                          <td style={{ padding: "7px 10px", fontWeight: 600, color: "#0f172a" }}>{formatClientNameDisplay(it.customerName)}</td>
                          <td style={{ padding: "7px 10px", color: "#334155" }}>{it.jobName || "—"}</td>
                          {hasProductLines && <td style={{ padding: "7px 10px", color: "#475569" }}>{it.productLineLabel || NO_PRODUCT_LINE_LABEL}</td>}
                          <td style={{ padding: "7px 10px", color: "#475569" }}>{it.leadSourceLabel || NO_LEAD_SOURCE_LABEL}</td>
                          <td style={{ padding: "7px 10px", textAlign: "right", color: "#475569", whiteSpace: "nowrap" }}>{likStr}</td>
                          <td style={{ padding: "7px 10px", textAlign: "right", color: "#475569", fontVariantNumeric: "tabular-nums" }}>{fmtMoney(m.prevValue)}</td>
                          <td style={{ padding: "7px 10px", textAlign: "right", color: "#0f172a", fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{fmtMoney(m.currentValue)}</td>
                          <td style={{ padding: "7px 12px", textAlign: "right", fontWeight: 700, color: m.delta >= 0 ? "#15803d" : "#b91c1c", fontVariantNumeric: "tabular-nums" }}>
                            {formatSignedMoney_(m.delta, fmtMoney)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          ) : filteredItems.length === 0 ? (
            <div style={{ padding: "2rem", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
              No matching open pipeline deals in this snapshot.
            </div>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)", minWidth: "740px" }}>
              <thead>
                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569", textAlign: "left" }}>
                  <th style={{ padding: "8px 12px", cursor: "pointer" }} onClick={() => handleSort("client")}>
                    Client {renderSortArrow("client")}
                  </th>
                  <th style={{ padding: "8px 10px" }}>Job name</th>
                  <th style={{ padding: "8px 10px" }}>Type</th>
                  {hasProductLines && <th style={{ padding: "8px 10px" }}>Product line</th>}
                  <th style={{ padding: "8px 10px" }}>Lead source</th>
                  <th style={{ padding: "8px 10px", textAlign: "right", cursor: "pointer" }} onClick={() => handleSort("likelihood")}>
                    Likelihood {renderSortArrow("likelihood")}
                  </th>
                  <th style={{ padding: "8px 10px", textAlign: "right", cursor: "pointer" }} onClick={() => handleSort("unweighted")}>
                    Unweighted {renderSortArrow("unweighted")}
                  </th>
                  <th style={{ padding: "8px 10px", textAlign: "right", cursor: "pointer" }} onClick={() => handleSort("weighted")}>
                    Weighted {renderSortArrow("weighted")}
                  </th>
                  <th style={{ padding: "8px 12px" }}>Dates</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map((it, itemIdx) => (
                  <tr key={it.id || `${it.dealFingerprint}-${itemIdx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                    <td style={{ padding: "7px 12px", fontWeight: 600, color: "#0f172a" }}>{formatClientNameDisplay(it.customerName)}</td>
                    <td style={{ padding: "7px 10px", color: "#334155" }}>{it.jobName || "—"}</td>
                    <td style={{ padding: "7px 10px", color: "#475569", whiteSpace: "nowrap" }}>
                      {it.jobType}
                      {it.isRetainer && it.contractMonths > 0 ? ` (${it.contractMonths}m)` : ""}
                    </td>
                    {hasProductLines && <td style={{ padding: "7px 10px", color: "#475569" }}>{it.productLineLabel || NO_PRODUCT_LINE_LABEL}</td>}
                    <td style={{ padding: "7px 10px", color: "#475569" }}>{it.leadSourceLabel || NO_LEAD_SOURCE_LABEL}</td>
                    <td style={{ padding: "7px 10px", textAlign: "right", color: "#475569", fontVariantNumeric: "tabular-nums" }}>
                      {Math.round((Number(it.likelihoodPct) || 0) * 100)}%
                    </td>
                    <td style={{ padding: "7px 10px", textAlign: "right", color: "#334155", fontVariantNumeric: "tabular-nums" }}>
                      {fmtMoney(it.unweightedAmount)}
                    </td>
                    <td style={{ padding: "7px 10px", textAlign: "right", fontWeight: 700, color: "#0047AB", fontVariantNumeric: "tabular-nums" }}>
                      {fmtMoney(it.weightedAmount)}
                    </td>
                    <td style={{ padding: "7px 12px", color: "#64748b", whiteSpace: "nowrap" }}>
                      {it.startDateDisplay || "—"}
                      {it.endDateDisplay ? ` – ${it.endDateDisplay}` : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
