import React, { useState, useMemo, useEffect } from "react";
import { createPortal } from "react-dom";
import { CompareScalesIcon } from "./PulseCompareTrigger";
import {
  analyzeFigureComparison,
  formatComparisonSummaryText,
  formatComparisonValue,
} from "../../services/figureComparisonHelper";
import { useMobileVisualViewport } from "../../hooks/useMobileVisualViewport";
import { useModalEscape } from "../../hooks/useModalEscape";

function statusPillLabel(status) {
  switch (status) {
    case "actual":
      return { label: "Actual", bg: "#eef2ff", color: "#1e40af" };
    case "budget":
      return { label: "Budget", bg: "#f0fdf4", color: "#166534" };
    case "scenario":
      return { label: "Scenario", bg: "#faf5ff", color: "#6b21a8" };
    case "mixed":
      return { label: "Mixed actual/forecast", bg: "#fffbeb", color: "#92400e" };
    default:
      return { label: "Forecast", bg: "#f1f5f9", color: "#475569" };
  }
}

export default function PulseCompareDrawer({
  isOpen = false,
  selectedFigures = [],
  currencySymbol = "£",
  thousandsSeparator = ",",
  isSenior = false,
  onClose,
  onSwapPair,
  onRemoveFigure,
  onAddMore,
  onClear,
}) {
  const [mounted, setMounted] = useState(false);
  const [copied, setCopied] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [unchangedOpen, setUnchangedOpen] = useState(false);
  const [openSteps, setOpenSteps] = useState({});
  const mobileVp = useMobileVisualViewport(isOpen);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    setCopied(false);
    setSearchTerm("");
    setUnchangedOpen(false);
    setOpenSteps({});
  }, [isOpen, selectedFigures.length]);

  const analysis = useMemo(() => {
    if (!isOpen || selectedFigures.length < 2) return null;
    return analyzeFigureComparison(selectedFigures, {
      currencySymbol,
      thousandsSeparator,
      isSenior,
    });
  }, [isOpen, selectedFigures, currencySymbol, thousandsSeparator, isSenior]);

  useModalEscape(
    Boolean(mounted && isOpen && selectedFigures.length >= 2 && analysis),
    () => onClose?.()
  );

  if (!mounted || !isOpen || selectedFigures.length < 2 || !analysis) {
    return null;
  }

  const fmtVal = (val, kind = analysis.valueKind || "currency") =>
    formatComparisonValue(val, kind, currencySymbol, thousandsSeparator);

  const fmtSigned = (val, kind = analysis.valueKind || "currency") => {
    const num = Number(val) || 0;
    const absStr = formatComparisonValue(Math.abs(num), kind, currencySymbol, thousandsSeparator);
    if (kind === "percent") {
      return `${num > 0 ? "+" : num < 0 ? "-" : ""}${Math.abs(num).toFixed(1)} pp`;
    }
    return num > 0 ? `+${absStr}` : num < 0 ? `-${absStr}` : absStr;
  };

  const handleCopySummary = async () => {
    const txt = formatComparisonSummaryText(analysis, { currencySymbol, thousandsSeparator });
    try {
      await navigator.clipboard.writeText(txt);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback ignored cleanly
    }
  };

  const qLower = searchTerm.trim().toLowerCase();
  const filterDriverItem = (it) => {
    if (!qLower) return true;
    return (
      String(it.displayLabel || "").toLowerCase().includes(qLower) ||
      String(it.summaryLabel || "").toLowerCase().includes(qLower) ||
      String(it.name || "").toLowerCase().includes(qLower) ||
      String(it.client || "").toLowerCase().includes(qLower) ||
      String(it.jobName || "").toLowerCase().includes(qLower) ||
      String(it.staffKind || "").toLowerCase().includes(qLower) ||
      String(it.sectionTitle || "").toLowerCase().includes(qLower)
    );
  };

  const getDeltaColor = (delta, pol = analysis?.polarity || "favorable_up") => {
    const num = Number(delta) || 0;
    if (Math.abs(num) < 0.005) return "#64748b";
    if (pol === "cost_positive") {
      return num > 0 ? "#b91c1c" : "#15803d";
    }
    return num > 0 ? "#15803d" : "#b91c1c";
  };

  const renderEntityPrimaryLine = (it) => {
    if (it?.isDirectCost && it?.vendor) {
      return (
        <span>
          <strong style={{ fontWeight: 700, color: "#0f172a" }}>{it.vendor}</strong>
          {it.jobLabel && (
            <span style={{ fontWeight: 500, color: "#475569" }}> — {it.jobLabel}</span>
          )}
        </span>
      );
    }
    if (it?.client && it?.jobName) {
      return (
        <span>
          <strong style={{ fontWeight: 700, color: "#0f172a" }}>{it.client}</strong>
          <span style={{ fontWeight: 500, color: "#334155" }}> — {it.jobName}</span>
        </span>
      );
    }
    return <span style={{ fontWeight: 600, color: "#0f172a" }}>{it?.displayLabel || it?.name}</span>;
  };

  const getRoleTag = (it) =>
    it?.staffKind === "employee" ? "Employee" : it?.staffKind === "contractor" ? "Contractor" : "";

  const getDistinctSectionTitle = (it) => {
    const sec = String(it?.sectionTitle || "").trim();
    if (!sec) return "";
    if (sec.toLowerCase() === String(analysis?.metricLabel || "").trim().toLowerCase()) return "";
    return sec;
  };

  const renderDriverSection = (title, items, renderItem, emptyHide = true, footerNote = "", rightBadge = null) => {
    const filtered = items.filter(filterDriverItem);
    if (emptyHide && filtered.length === 0) return null;
    return (
      <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", background: "#ffffff", flexShrink: 0 }}>
        <div
          style={{
            padding: "8px 12px",
            background: "#f8fafc",
            borderBottom: "1px solid #e2e8f0",
            borderRadius: "8px 8px 0 0",
            fontSize: "var(--pma-text-sm, 12px)",
            fontWeight: 700,
            color: "#0047AB",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "8px",
          }}
        >
          <span>{title}</span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: "8px", color: "#64748b", fontWeight: 600 }}>
            {rightBadge}
            <span>{filtered.length}</span>
          </span>
        </div>
        <div>{filtered.map((it, idx) => renderItem(it, idx, idx === filtered.length - 1))}</div>
        {footerNote && (
          <div style={{ padding: "7px 12px", background: "#fafcff", borderTop: "1px solid #f1f5f9", fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
            {footerNote}
          </div>
        )}
      </div>
    );
  };

  const drawerContent = (
    <div
      className="pulse-compare-backdrop"
      onClick={onClose}
      style={{
        position: "fixed",
        top: mobileVp ? `${mobileVp.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileVp ? "auto" : 0,
        height: mobileVp ? `${mobileVp.height}px` : undefined,
        background: "rgba(15, 23, 42, 0.38)",
        zIndex: 10020,
        display: "flex",
        justifyContent: "flex-end",
        boxSizing: "border-box",
        fontFamily: "var(--font-pulse-sans)",
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Figure comparison"
        className="pulse-compare-panel"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "540px",
          maxWidth: "100vw",
          height: mobileVp?.height ? `${mobileVp.height}px` : "100vh",
          maxHeight: mobileVp?.height ? `${mobileVp.height}px` : "100dvh",
          background: "#ffffff",
          boxShadow: "-10px 0 30px rgba(15, 23, 42, 0.2)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        {/* Header */}
        <div
          className="pulse-compare-header"
          style={{
            padding: "calc(14px + env(safe-area-inset-top, 0px)) max(18px, env(safe-area-inset-right, 0px)) 14px 18px",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
            background: "#ffffff",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
            <span
              style={{
                width: "28px",
                height: "28px",
                borderRadius: "7px",
                background: "#eff6ff",
                color: "#0047AB",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <CompareScalesIcon size={17} strokeWidth={2.1} color="currentColor" />
            </span>
            <div style={{ minWidth: 0 }}>
              <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#0047AB" }}>
                Figure comparison
              </h3>
              <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                {analysis.mode === "mixed_metrics"
                  ? `${selectedFigures.length} selected metrics`
                  : analysis.metricLabel}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
            {selectedFigures.length === 2 && (
              <button
                type="button"
                onClick={onSwapPair}
                style={{
                  padding: "5px 9px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: "inherit",
                }}
              >
                Swap order
              </button>
            )}
            <button
              type="button"
              onClick={handleCopySummary}
              style={{
                padding: "5px 9px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: copied ? "#dcfce7" : "#ffffff",
                color: copied ? "#166534" : "#334155",
                fontSize: "var(--pma-text-xs, 11.5px)",
                fontWeight: 600,
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              {copied ? "Copied" : "Copy summary"}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close comparison"
              style={{
                background: "transparent",
                border: "none",
                color: "#64748b",
                fontSize: "var(--pma-text-xl, 18px)",
                cursor: "pointer",
                padding: "4px 6px",
                lineHeight: 1,
              }}
            >
              ×
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div
          className="pulse-compare-scroll-body"
          style={{
            flex: "1 1 0%",
            minHeight: 0,
            overflowY: "auto",
            overflowX: "hidden",
            WebkitOverflowScrolling: "touch",
            overscrollBehavior: "contain",
            padding: "16px 18px",
            background: "#f8fafc",
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
          {/* 1. Selected Figures Summary Cards */}
          {selectedFigures.length === 2 ? (
            <div className="pulse-compare-pair-grid" style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "10px" }}>
              {selectedFigures.map((fig, idx) => {
                const st = statusPillLabel(fig.periodStatus);
                return (
                  <div
                    key={fig.id}
                    style={{
                      background: "#ffffff",
                      border: "1px solid #e2e8f0",
                      borderRadius: "8px",
                      padding: "10px 12px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#64748b" }}>
                        {idx === 0 ? "Baseline" : "Compared"} · {fig.periodLabel}
                      </span>
                      <span
                        style={{
                          fontSize: "var(--pma-text-2xs, 10px)",
                          fontWeight: 600,
                          padding: "1px 6px",
                          borderRadius: "999px",
                          background: st.bg,
                          color: st.color,
                        }}
                      >
                        {st.label}
                      </span>
                    </div>
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
                      {fig.metricLabel}
                    </div>
                    <div
                      style={{
                        fontSize: "var(--pma-text-xl, 18px)",
                        fontWeight: 800,
                        color: "#0047AB",
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {fig.displayValue}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b" }}>
                      {fig.sourceBadge}{fig.fyLabel ? ` · ${fig.fyLabel}` : ""}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
              <div style={{ display: "flex", gap: "8px", overflowX: "auto", paddingBottom: "4px" }}>
                {selectedFigures.map((fig, idx) => (
                  <div
                    key={fig.id}
                    style={{
                      minWidth: "136px",
                      background: "#ffffff",
                      border: "1px solid #e2e8f0",
                      borderRadius: "8px",
                      padding: "8px 10px",
                      flexShrink: 0,
                      display: "flex",
                      flexDirection: "column",
                      gap: "2px",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                      <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, color: "#64748b" }}>
                        {idx + 1}. {fig.periodLabel}
                      </span>
                      <button
                        type="button"
                        onClick={() => onRemoveFigure?.(fig.id)}
                        title="Remove figure"
                        style={{ background: "none", border: "none", color: "#94a3b8", cursor: "pointer", fontSize: "var(--pma-text-sm, 12px)", padding: 0 }}
                      >
                        ×
                      </button>
                    </div>
                    <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 800, color: "#0047AB", fontVariantNumeric: "tabular-nums" }}>
                      {fig.displayValue}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {fig.sourceBadge}
                    </div>
                  </div>
                ))}
              </div>

              {analysis.mode === "multi_same_metric" && (
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))", gap: "8px" }}>
                  {analysis.sumTotal !== null && (
                    <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "8px 10px" }}>
                      <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#64748b" }}>Total</div>
                      <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 800, color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                        {fmtVal(analysis.sumTotal)}
                      </div>
                    </div>
                  )}
                  <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "8px 10px" }}>
                    <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#64748b" }}>Average</div>
                    <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 800, color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                      {fmtVal(analysis.average)}
                    </div>
                  </div>
                  <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "8px 10px" }}>
                    <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#64748b" }}>Highest</div>
                    <div
                      style={{
                        fontSize: "var(--pma-text-base, 13px)",
                        fontWeight: 700,
                        color: analysis.polarity === "cost_positive" ? "#b91c1c" : "#15803d",
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {analysis.maxSnap?.displayValue}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b" }}>{analysis.maxSnap?.periodLabel}</div>
                  </div>
                  <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "8px 10px" }}>
                    <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#64748b" }}>Lowest</div>
                    <div
                      style={{
                        fontSize: "var(--pma-text-base, 13px)",
                        fontWeight: 700,
                        color: analysis.polarity === "cost_positive" ? "#15803d" : "#b91c1c",
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {analysis.minSnap?.displayValue}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b" }}>{analysis.minSnap?.periodLabel}</div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 2. Plain-English Explanation Card */}
          <div
            style={{
              background: "#eff6ff",
              border: "1px solid #bfdbfe",
              borderRadius: "8px",
              padding: "12px 14px",
              display: "flex",
              flexDirection: "column",
              gap: "6px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#1e40af" }}>
                Summary
              </span>
              {analysis.mode === "pair_same_metric" && (
                <span
                  style={{
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 700,
                    padding: "2px 8px",
                    borderRadius: "999px",
                    background:
                      analysis.delta === 0
                        ? "#e2e8f0"
                        : analysis.isFavorable
                          ? "#dcfce7"
                          : "#fee2e2",
                    color:
                      analysis.delta === 0
                        ? "#334155"
                        : analysis.isFavorable
                          ? "#166534"
                          : "#991b1b",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  {fmtSigned(analysis.delta)}
                  {analysis.pctChange !== null && analysis.pctChange !== undefined
                    ? ` (${analysis.pctChange >= 0 ? "+" : ""}${analysis.pctChange.toFixed(1)}%)`
                    : ""}
                </span>
              )}
            </div>
            <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13px)", lineHeight: 1.5, color: "#1e293b" }}>
              {analysis.narrative}
            </p>
          </div>

          {/* 3. Multi-period Visual Bar Chart */}
          {analysis.mode === "multi_same_metric" && (() => {
            const items = analysis.snapshots;
            const maxAbs = Math.max(1, ...items.map((s) => Math.abs(s.rawValue)));
            const w = 480;
            const h = 115;
            const barW = Math.max(18, Math.min(44, Math.floor((w - 24) / items.length) - 8));
            const gap = Math.max(6, Math.floor((w - 24 - barW * items.length) / Math.max(1, items.length - 1)));
            return (
              <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 12px" }}>
                <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#0047AB", marginBottom: "6px" }}>
                  Selected periods
                </div>
                <svg viewBox={`0 0 ${w} ${h}`} style={{ width: "100%", height: "115px", display: "block" }}>
                  {items.map((s, idx) => {
                    const x = 12 + idx * (barW + gap);
                    const barH = Math.max(4, Math.round((Math.abs(s.rawValue) / maxAbs) * 70));
                    const y = 80 - barH;
                    const fill = s.rawValue < 0 ? "#dc2626" : "#0047AB";
                    return (
                      <g key={s.id}>
                        <rect x={x} y={y} width={barW} height={barH} rx="4" fill={fill} opacity="0.88" />
                        <text
                          x={x + barW / 2}
                          y={100}
                          textAnchor="middle"
                          fontSize="10"
                          fill="#475569"
                        >
                          {String(s.periodLabel || "").slice(0, 8)}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>
            );
          })()}

          {/* 4. Pairwise Constituent Line Bridge & Entity Drivers */}
          {analysis.mode === "pair_same_metric" && analysis.drivers && analysis.drivers.bridgeMode === "cash_balance_window" && (
            <>
              <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", flexShrink: 0 }}>
                <div
                  style={{
                    padding: "8px 12px",
                    background: "#f8fafc",
                    borderBottom: "1px solid #e2e8f0",
                    borderRadius: "8px 8px 0 0",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 700,
                    color: "#0047AB",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                  }}
                >
                  <span>Cashflow movements ({analysis.drivers.windowLabel})</span>
                  <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: analysis.drivers.windowNet >= 0 ? "#15803d" : "#b91c1c", fontVariantNumeric: "tabular-nums" }}>
                    Net {fmtSigned(analysis.drivers.windowNet)}
                  </span>
                </div>
                <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
                  <table style={{ width: "100%", minWidth: "400px", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                    <tbody>
                      <tr style={{ borderBottom: "1px solid #e2e8f0", background: "#fafcff" }}>
                        <td style={{ padding: "7px 12px", fontWeight: 600, color: "#475569" }}>
                          {analysis.drivers.startPeriodLabel} {analysis.metricLabel.toLowerCase()}
                        </td>
                        <td style={{ padding: "7px 12px", textAlign: "right", fontWeight: 700, color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                          {fmtVal(analysis.drivers.startBalance)}
                        </td>
                      </tr>
                      {(analysis.drivers.bridgeLines || []).map((line) => (
                        <tr key={line.key || line.label} style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "7px 12px", color: "#0f172a" }}>
                            <div style={{ fontWeight: 500 }}>{line.label}</div>
                            {Array.isArray(line.taxSubItems) && line.taxSubItems.length > 0 && (
                              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "1px" }}>
                                {line.taxSubItems.map((t) => `${t.label}: ${fmtSigned(t.amount)}`).join(" · ")}
                              </div>
                            )}
                          </td>
                          <td
                            style={{
                              padding: "7px 12px",
                              textAlign: "right",
                              fontWeight: 700,
                              color: line.amount >= 0 ? "#15803d" : "#b91c1c",
                              whiteSpace: "nowrap",
                              fontVariantNumeric: "tabular-nums",
                            }}
                          >
                            {fmtSigned(line.amount)}
                          </td>
                        </tr>
                      ))}
                      <tr style={{ background: "#f8fafc", borderTop: "1px solid #cbd5e1" }}>
                        <td style={{ padding: "8px 12px", fontWeight: 700, color: "#0047AB" }}>
                          {analysis.drivers.endPeriodLabel} {analysis.metricLabel.toLowerCase()}
                        </td>
                        <td
                          style={{
                            padding: "8px 12px",
                            textAlign: "right",
                            fontWeight: 800,
                            color: analysis.drivers.endBalance < 0 ? "#b91c1c" : "#0047AB",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          {fmtVal(analysis.drivers.endBalance)}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              {(analysis.drivers.cashOutflows?.length || 0) + (analysis.drivers.cashInflows?.length || 0) > 8 && (
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Filter cashflow items..."
                  style={{
                    width: "100%",
                    boxSizing: "border-box",
                    padding: "7px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    background: "#ffffff",
                  }}
                />
              )}

              {renderDriverSection(
                `Cash outflows in ${analysis.drivers.windowLabel}`,
                analysis.drivers.cashOutflows || [],
                (it, idx, isLast) => {
                  const subMeta = [
                    getRoleTag(it),
                    getDistinctSectionTitle(it),
                    it.subLabel,
                    it.detail,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <div
                      key={(it.entityKey || it.name) + idx}
                      style={{
                        padding: "8px 12px",
                        borderBottom: isLast ? "none" : "1px solid #f1f5f9",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "flex-start",
                        gap: "12px",
                        fontSize: "var(--pma-text-sm, 12.5px)",
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div>{renderEntityPrimaryLine(it)}</div>
                        {subMeta && (
                          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "2px" }}>
                            {subMeta}
                          </div>
                        )}
                      </div>
                      <div style={{ fontWeight: 700, color: "#b91c1c", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                        {fmtSigned(it.amount)}
                      </div>
                    </div>
                  );
                }
              )}

              {renderDriverSection(
                `Cash inflows in ${analysis.drivers.windowLabel}`,
                analysis.drivers.cashInflows || [],
                (it, idx, isLast) => {
                  const subMeta = [
                    getRoleTag(it),
                    getDistinctSectionTitle(it),
                    it.subLabel,
                    it.detail,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <div
                      key={(it.entityKey || it.name) + idx}
                      style={{
                        padding: "8px 12px",
                        borderBottom: isLast ? "none" : "1px solid #f1f5f9",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "flex-start",
                        gap: "12px",
                        fontSize: "var(--pma-text-sm, 12.5px)",
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div>{renderEntityPrimaryLine(it)}</div>
                        {subMeta && (
                          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "2px" }}>
                            {subMeta}
                          </div>
                        )}
                      </div>
                      <div style={{ fontWeight: 700, color: "#15803d", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                        {fmtSigned(it.amount)}
                      </div>
                    </div>
                  );
                }
              )}
            </>
          )}

          {analysis.mode === "pair_same_metric" && analysis.drivers && analysis.drivers.bridgeMode === "pnl_profit_bridge" && (
            <>
              {(analysis.drivers.pnlGroups || []).length > 0 && (
                <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", flexShrink: 0 }}>
                  <div
                    style={{
                      padding: "8px 12px",
                      background: "#f8fafc",
                      borderBottom: "1px solid #e2e8f0",
                      borderRadius: "8px 8px 0 0",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 700,
                      color: "#0047AB",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <span>
                      {analysis.metricKey === "gross_profit" ? "Gross profit bridge" : "Operating profit bridge"}
                    </span>
                    <span
                      style={{
                        fontSize: "var(--pma-text-xs, 11px)",
                        fontWeight: 700,
                        color: getDeltaColor(analysis.delta, "favorable_up"),
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {fmtSigned(analysis.delta)}
                    </span>
                  </div>
                  <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
                    <table style={{ width: "100%", minWidth: "460px", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                      <thead>
                        <tr style={{ borderBottom: "1px solid #e2e8f0", color: "#64748b", fontSize: "var(--pma-text-xs, 11px)" }}>
                          <th style={{ padding: "6px 12px", textAlign: "left", fontWeight: 600 }}>Line</th>
                          <th style={{ padding: "6px 8px", textAlign: "right", fontWeight: 600 }}>{selectedFigures[0].periodLabel}</th>
                          <th style={{ padding: "6px 8px", textAlign: "right", fontWeight: 600 }}>{selectedFigures[1].periodLabel}</th>
                          <th style={{ padding: "6px 12px", textAlign: "right", fontWeight: 600 }}>Profit impact</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(analysis.drivers.pnlGroups || []).map((grp) => (
                          <React.Fragment key={grp.groupKey}>
                            <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                              <td style={{ padding: "5px 12px", fontWeight: 700, fontSize: "var(--pma-text-xs, 11px)", color: "#334155" }}>
                                {grp.groupLabel}
                              </td>
                              <td style={{ padding: "5px 8px", textAlign: "right", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", fontVariantNumeric: "tabular-nums" }}>
                                {fmtVal(grp.lineAmountA)}
                              </td>
                              <td style={{ padding: "5px 8px", textAlign: "right", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", fontVariantNumeric: "tabular-nums" }}>
                                {fmtVal(grp.lineAmountB)}
                              </td>
                              <td
                                style={{
                                  padding: "5px 12px",
                                  textAlign: "right",
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  fontWeight: 700,
                                  color: getDeltaColor(grp.profitDelta, "favorable_up"),
                                  fontVariantNumeric: "tabular-nums",
                                }}
                              >
                                {fmtSigned(grp.profitDelta)}
                              </td>
                            </tr>
                            {grp.lines.map((sl) => (
                              <tr key={sl.key} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                <td style={{ padding: "6px 12px 6px 20px", fontWeight: 500, color: sl.isRestrictedBucket ? "#64748b" : "#0f172a", fontStyle: sl.isRestrictedBucket ? "italic" : "normal" }}>
                                  {sl.label}
                                </td>
                                <td style={{ padding: "6px 8px", textAlign: "right", color: "#475569", fontVariantNumeric: "tabular-nums" }}>
                                  {fmtVal(sl.lineAmountA)}
                                </td>
                                <td style={{ padding: "6px 8px", textAlign: "right", color: "#475569", fontVariantNumeric: "tabular-nums" }}>
                                  {fmtVal(sl.lineAmountB)}
                                </td>
                                <td
                                  style={{
                                    padding: "6px 12px",
                                    textAlign: "right",
                                    fontWeight: 700,
                                    color: getDeltaColor(sl.delta, "favorable_up"),
                                    whiteSpace: "nowrap",
                                    fontVariantNumeric: "tabular-nums",
                                  }}
                                >
                                  {fmtSigned(sl.delta)}
                                </td>
                              </tr>
                            ))}
                          </React.Fragment>
                        ))}
                        <tr style={{ background: "#f8fafc", borderTop: "1px solid #cbd5e1" }}>
                          <td style={{ padding: "8px 12px", fontWeight: 700, color: "#0047AB" }} colSpan={3}>
                            Net {analysis.metricLabel.toLowerCase()} change
                          </td>
                          <td
                            style={{
                              padding: "8px 12px",
                              textAlign: "right",
                              fontWeight: 800,
                              color: getDeltaColor(analysis.delta, "favorable_up"),
                              fontVariantNumeric: "tabular-nums",
                            }}
                          >
                            {fmtSigned(analysis.delta)}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  {analysis.drivers.unitemizedNote && (
                    <div style={{ padding: "7px 12px", borderTop: "1px solid #f1f5f9", fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                      {analysis.drivers.unitemizedNote}
                    </div>
                  )}
                </div>
              )}

              {(analysis.drivers.pnlGroups || []).reduce((acc, g) => acc + (g.movers?.length || 0), 0) > 8 && (
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Filter drivers..."
                  style={{
                    width: "100%",
                    boxSizing: "border-box",
                    padding: "7px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    background: "#ffffff",
                  }}
                />
              )}

              {(analysis.drivers.pnlGroups || []).map((grp) => {
                const unitemizedFooter =
                  grp.unitemizedLineLabels?.length > 0 && grp.movers.length > 0
                    ? `${grp.unitemizedLineLabels.join(", ")} tracked at line level without itemised entries.`
                    : "";
                const isCostGroup = grp.groupKey === "cos" || grp.groupKey === "overheads";
                return (
                  <React.Fragment key={grp.groupKey}>
                    {renderDriverSection(
                      grp.moversTitle,
                      grp.movers || [],
                      (it, idx, isLast) => {
                        const statusDesc =
                          it.changeStatus === "added"
                            ? `Added in ${selectedFigures[1].periodLabel}${isCostGroup ? ` (${fmtVal(it.lineAmountB)} cost)` : ""}`
                            : it.changeStatus === "removed"
                              ? `Ended after ${selectedFigures[0].periodLabel}${isCostGroup ? ` (${fmtVal(it.lineAmountA)} cost)` : ""}`
                              : `${fmtVal(it.lineAmountA)} → ${fmtVal(it.lineAmountB)}${isCostGroup ? ` (${fmtSigned(it.lineDelta)} cost)` : ""}`;
                        const subMeta = [
                          statusDesc,
                          getRoleTag(it),
                          it.lineLabel && it.lineLabel.toLowerCase() !== String(it.sectionTitle || "").toLowerCase() ? it.lineLabel : "",
                          getDistinctSectionTitle(it),
                          it.subLabel,
                          it.changeStatus === "added" ? it.detailB : it.changeStatus === "removed" ? it.detailA : "",
                        ]
                          .filter(Boolean)
                          .join(" · ");
                        return (
                          <div
                            key={(it.entityKey || it.name) + idx}
                            style={{
                              padding: "8px 12px",
                              borderBottom: isLast ? "none" : "1px solid #f1f5f9",
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "flex-start",
                              gap: "12px",
                              fontSize: "var(--pma-text-sm, 12.5px)",
                            }}
                          >
                            <div style={{ minWidth: 0 }}>
                              <div>{renderEntityPrimaryLine(it)}</div>
                              {subMeta && (
                                <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "2px", fontVariantNumeric: "tabular-nums" }}>
                                  {subMeta}
                                </div>
                              )}
                            </div>
                            <div
                              style={{
                                fontWeight: 700,
                                color: getDeltaColor(it.delta, "favorable_up"),
                                whiteSpace: "nowrap",
                                fontVariantNumeric: "tabular-nums",
                              }}
                            >
                              {fmtSigned(it.delta)}
                            </div>
                          </div>
                        );
                      },
                      true,
                      unitemizedFooter,
                      <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 500, color: "#64748b" }}>Profit impact</span>
                    )}
                  </React.Fragment>
                );
              })}

              {analysis.drivers.unchanged.length > 0 && (
                <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", background: "#ffffff", flexShrink: 0 }}>
                  <button
                    type="button"
                    onClick={() => setUnchangedOpen((prev) => !prev)}
                    style={{
                      width: "100%",
                      padding: "8px 12px",
                      background: "#f8fafc",
                      border: "none",
                      borderRadius: unchangedOpen ? "8px 8px 0 0" : "8px",
                      cursor: "pointer",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      color: "#475569",
                      fontFamily: "inherit",
                    }}
                  >
                    <span>
                      {unchangedOpen ? "▾" : "▸"} Unchanged baseline ({analysis.drivers.unchanged.length}{" "}
                      {analysis.drivers.unchanged.length === 1 ? "item" : "items"})
                    </span>
                    <span style={{ fontVariantNumeric: "tabular-nums" }}>
                      {fmtVal(analysis.drivers.unchangedTotal)}
                    </span>
                  </button>
                  {unchangedOpen && (
                    <div style={{ borderTop: "1px solid #e2e8f0" }}>
                      {analysis.drivers.unchanged.map((it, idx) => (
                        <div
                          key={(it.entityKey || it.name) + idx}
                          style={{
                            padding: "7px 12px",
                            borderBottom: idx === analysis.drivers.unchanged.length - 1 ? "none" : "1px solid #f1f5f9",
                            display: "flex",
                            justifyContent: "space-between",
                            gap: "10px",
                            fontSize: "var(--pma-text-sm, 12px)",
                            color: "#475569",
                          }}
                        >
                          <span style={{ minWidth: 0 }}>
                            {renderEntityPrimaryLine(it)}
                            {getRoleTag(it) ? ` (${getRoleTag(it).toLowerCase()})` : ""}
                            {it.lineLabel ? ` · ${it.lineLabel}` : ""}
                          </span>
                          <span style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                            {fmtVal(it.lineAmountB ?? it.amountB)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {analysis.mode === "pair_same_metric" &&
            analysis.drivers &&
            analysis.drivers.bridgeMode !== "cash_balance_window" &&
            analysis.drivers.bridgeMode !== "pnl_profit_bridge" && (
            <>
              {analysis.drivers.subLineDiffs.length > 0 && (
                <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", flexShrink: 0 }}>
                  <div style={{ padding: "8px 12px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", borderRadius: "8px 8px 0 0", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB" }}>
                    {analysis.metricKey === "total_overheads"
                      ? "Overheads breakdown"
                      : analysis.metricKey === "total_cos"
                        ? "Costs of sale breakdown"
                        : analysis.metricKey === "total_revenue"
                          ? "Revenue breakdown"
                          : "Line breakdown"}
                  </div>
                  <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
                    <table style={{ width: "100%", minWidth: "420px", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                      <thead>
                        <tr style={{ borderBottom: "1px solid #e2e8f0", color: "#64748b", fontSize: "var(--pma-text-xs, 11px)" }}>
                          <th style={{ padding: "6px 12px", textAlign: "left", fontWeight: 600 }}>Line</th>
                          <th style={{ padding: "6px 8px", textAlign: "right", fontWeight: 600 }}>{selectedFigures[0].periodLabel}</th>
                          <th style={{ padding: "6px 8px", textAlign: "right", fontWeight: 600 }}>{selectedFigures[1].periodLabel}</th>
                          <th style={{ padding: "6px 12px", textAlign: "right", fontWeight: 600 }}>Change</th>
                        </tr>
                      </thead>
                      <tbody>
                        {analysis.drivers.subLineDiffs.map((sl) => (
                          <tr key={sl.key} style={{ borderBottom: "1px solid #f1f5f9" }}>
                            <td style={{ padding: "7px 12px", fontWeight: 500, color: sl.isRestrictedBucket ? "#64748b" : "#0f172a", fontStyle: sl.isRestrictedBucket ? "italic" : "normal" }}>
                              {sl.label}
                            </td>
                            <td style={{ padding: "7px 8px", textAlign: "right", color: "#475569", fontVariantNumeric: "tabular-nums" }}>{fmtVal(sl.amountA)}</td>
                            <td style={{ padding: "7px 8px", textAlign: "right", color: "#475569", fontVariantNumeric: "tabular-nums" }}>{fmtVal(sl.amountB)}</td>
                            <td style={{ padding: "7px 12px", textAlign: "right", fontWeight: 700, color: getDeltaColor(sl.delta), fontVariantNumeric: "tabular-nums" }}>
                              {fmtSigned(sl.delta)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Search filter when > 8 movers */}
              {analysis.drivers.added.length + analysis.drivers.removed.length + analysis.drivers.changed.length > 8 && (
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Filter drivers..."
                  style={{
                    width: "100%",
                    boxSizing: "border-box",
                    padding: "7px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    background: "#ffffff",
                  }}
                />
              )}

              {renderDriverSection(
                `Added in ${selectedFigures[1].periodLabel}`,
                analysis.drivers.added,
                (it, idx, isLast) => {
                  const subMeta = [
                    getRoleTag(it),
                    getDistinctSectionTitle(it),
                    it.subLabel,
                    it.detailB,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <div
                      key={it.entityKey + idx}
                      style={{
                        padding: "8px 12px",
                        borderBottom: isLast ? "none" : "1px solid #f1f5f9",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "flex-start",
                        gap: "12px",
                        fontSize: "var(--pma-text-sm, 12.5px)",
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div>{renderEntityPrimaryLine(it)}</div>
                        {subMeta && (
                          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "2px" }}>
                            {subMeta}
                          </div>
                        )}
                      </div>
                      <div style={{ fontWeight: 700, color: getDeltaColor(it.amountB), whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                        {fmtSigned(it.amountB)}
                      </div>
                    </div>
                  );
                }
              )}

              {renderDriverSection(
                `Changed between periods`,
                analysis.drivers.changed,
                (it, idx, isLast) => {
                  const subMeta = [
                    getRoleTag(it),
                    getDistinctSectionTitle(it),
                    it.subLabel,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <div
                      key={it.entityKey + idx}
                      style={{
                        padding: "8px 12px",
                        borderBottom: isLast ? "none" : "1px solid #f1f5f9",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "flex-start",
                        gap: "12px",
                        fontSize: "var(--pma-text-sm, 12.5px)",
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div>{renderEntityPrimaryLine(it)}</div>
                        <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "2px", fontVariantNumeric: "tabular-nums" }}>
                          {fmtVal(it.amountA)} → {fmtVal(it.amountB)}
                          {subMeta ? ` · ${subMeta}` : ""}
                        </div>
                      </div>
                      <div
                        style={{
                          fontWeight: 700,
                          color: getDeltaColor(it.delta),
                          whiteSpace: "nowrap",
                          fontVariantNumeric: "tabular-nums",
                        }}
                      >
                        {fmtSigned(it.delta)}
                      </div>
                    </div>
                  );
                }
              )}

              {renderDriverSection(
                `Ended after ${selectedFigures[0].periodLabel}`,
                analysis.drivers.removed,
                (it, idx, isLast) => {
                  const subMeta = [
                    getRoleTag(it),
                    getDistinctSectionTitle(it),
                    it.subLabel,
                    it.detailA,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <div
                      key={it.entityKey + idx}
                      style={{
                        padding: "8px 12px",
                        borderBottom: isLast ? "none" : "1px solid #f1f5f9",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "flex-start",
                        gap: "12px",
                        fontSize: "var(--pma-text-sm, 12.5px)",
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div>{renderEntityPrimaryLine(it)}</div>
                        {subMeta && (
                          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "2px" }}>
                            {subMeta}
                          </div>
                        )}
                      </div>
                      <div style={{ fontWeight: 700, color: getDeltaColor(-it.amountA), whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                        {fmtSigned(-it.amountA)}
                      </div>
                    </div>
                  );
                }
              )}

              {analysis.drivers.unchanged.length > 0 && (
                <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", background: "#ffffff", flexShrink: 0 }}>
                  <button
                    type="button"
                    onClick={() => setUnchangedOpen((prev) => !prev)}
                    style={{
                      width: "100%",
                      padding: "8px 12px",
                      background: "#f8fafc",
                      border: "none",
                      borderRadius: unchangedOpen ? "8px 8px 0 0" : "8px",
                      cursor: "pointer",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      color: "#475569",
                      fontFamily: "inherit",
                    }}
                  >
                    <span>
                      {unchangedOpen ? "▾" : "▸"} Unchanged baseline ({analysis.drivers.unchanged.length}{" "}
                      {analysis.drivers.unchanged.length === 1 ? "item" : "items"})
                    </span>
                    <span style={{ fontVariantNumeric: "tabular-nums" }}>
                      {fmtVal(analysis.drivers.unchangedTotal)}
                    </span>
                  </button>
                  {unchangedOpen && (
                    <div style={{ borderTop: "1px solid #e2e8f0" }}>
                      {analysis.drivers.unchanged.map((it, idx) => (
                        <div
                          key={it.entityKey + idx}
                          style={{
                            padding: "7px 12px",
                            borderBottom: idx === analysis.drivers.unchanged.length - 1 ? "none" : "1px solid #f1f5f9",
                            display: "flex",
                            justifyContent: "space-between",
                            gap: "10px",
                            fontSize: "var(--pma-text-sm, 12px)",
                            color: "#475569",
                          }}
                        >
                          <span style={{ minWidth: 0 }}>
                            {renderEntityPrimaryLine(it)}
                            {getRoleTag(it) ? ` (${getRoleTag(it).toLowerCase()})` : ""}
                          </span>
                          <span style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{fmtVal(it.amountB)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {/* 5. Multi-period Line Trends, Step-by-Step Transitions, Biggest Swings & Contributors */}
          {analysis.mode === "multi_same_metric" && (
            <>
              {(analysis.multiSubLineSummary || []).length > 0 && (
                <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", background: "#ffffff", flexShrink: 0 }}>
                  <div style={{ padding: "8px 12px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", borderRadius: "8px 8px 0 0", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB" }}>
                    {analysis.metricKey === "gross_profit" || analysis.metricKey === "op_profit"
                      ? "P&L line trends"
                      : "Line breakdown across periods"}
                  </div>
                  <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
                    <table style={{ width: "100%", minWidth: "380px", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                      <thead>
                        <tr style={{ borderBottom: "1px solid #e2e8f0", color: "#64748b", fontSize: "var(--pma-text-xs, 11px)" }}>
                          <th style={{ padding: "6px 12px", textAlign: "left", fontWeight: 600 }}>Line</th>
                          <th style={{ padding: "6px 8px", textAlign: "right", fontWeight: 600 }}>Average</th>
                          <th style={{ padding: "6px 12px", textAlign: "right", fontWeight: 600 }}>
                            {selectedFigures[0].periodLabel} → {selectedFigures[selectedFigures.length - 1].periodLabel}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {analysis.multiSubLineSummary.map((sl) => {
                          const isProfitLine = sl.profitFirstToLastDelta !== null;
                          const deltaToColor = isProfitLine ? sl.profitFirstToLastDelta : sl.lineFirstToLastDelta;
                          const polForLine = isProfitLine ? "favorable_up" : analysis.polarity;
                          return (
                            <tr key={sl.key} style={{ borderBottom: "1px solid #f1f5f9" }}>
                              <td style={{ padding: "7px 12px", fontWeight: 500, color: sl.isRestrictedBucket ? "#64748b" : "#0f172a", fontStyle: sl.isRestrictedBucket ? "italic" : "normal" }}>
                                {sl.label}
                              </td>
                              <td style={{ padding: "7px 8px", textAlign: "right", color: "#475569", fontVariantNumeric: "tabular-nums" }}>
                                {fmtVal(sl.averageLineAmount)}
                              </td>
                              <td
                                style={{
                                  padding: "7px 12px",
                                  textAlign: "right",
                                  fontWeight: 700,
                                  color: getDeltaColor(deltaToColor, polForLine),
                                  whiteSpace: "nowrap",
                                  fontVariantNumeric: "tabular-nums",
                                }}
                              >
                                {fmtSigned(sl.lineFirstToLastDelta)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", background: "#ffffff", flexShrink: 0 }}>
                <div style={{ padding: "8px 12px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", borderRadius: "8px 8px 0 0", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB" }}>
                  Step-by-step movements
                </div>
                {analysis.stepTransitions.map((st, idx) => {
                  const isStepOpen = Boolean(openSteps[idx]);
                  const hasDetail = st.topMovers.length > 0 || st.subLineDiffs.length > 0;
                  const isStepProfitBridge = st.bridgeMode === "pnl_profit_bridge";
                  return (
                    <div key={idx} style={{ borderBottom: idx === analysis.stepTransitions.length - 1 ? "none" : "1px solid #f1f5f9" }}>
                      <button
                        type="button"
                        disabled={!hasDetail}
                        onClick={() => hasDetail && setOpenSteps((prev) => ({ ...prev, [idx]: !prev[idx] }))}
                        style={{
                          width: "100%",
                          padding: "8px 12px",
                          background: "#ffffff",
                          border: "none",
                          cursor: hasDetail ? "pointer" : "default",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          gap: "10px",
                          fontSize: "var(--pma-text-sm, 12.5px)",
                          fontFamily: "inherit",
                        }}
                      >
                        <span style={{ fontWeight: 600, color: "#0f172a" }}>
                          {hasDetail ? (isStepOpen ? "▾ " : "▸ ") : ""}
                          {st.fromLabel} → {st.toLabel}
                        </span>
                        <span
                          style={{
                            fontWeight: 700,
                            color: st.delta === 0 ? "#64748b" : st.isFavorable ? "#15803d" : "#b91c1c",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          {fmtSigned(st.delta)}
                          {st.pctChange !== null && st.pctChange !== undefined
                            ? ` (${st.pctChange >= 0 ? "+" : ""}${st.pctChange.toFixed(1)}%)`
                            : ""}
                        </span>
                      </button>
                      {isStepOpen && hasDetail && (
                        <div style={{ padding: "6px 12px 10px 22px", background: "#f8fafc", borderTop: "1px solid #f1f5f9", display: "flex", flexDirection: "column", gap: "5px" }}>
                          {st.subLineDiffs.length > 0 && st.topMovers.length > 0 && (
                            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", paddingBottom: "4px", borderBottom: "1px dashed #e2e8f0" }}>
                              {st.subLineDiffs.slice(0, 3).map((sl, sIdx) => (
                                <span
                                  key={sIdx}
                                  style={{
                                    fontSize: "var(--pma-text-2xs, 10.5px)",
                                    padding: "2px 6px",
                                    borderRadius: "4px",
                                    background: "#ffffff",
                                    border: "1px solid #e2e8f0",
                                    color: "#334155",
                                    fontVariantNumeric: "tabular-nums",
                                  }}
                                >
                                  {sl.label}:{" "}
                                  <strong style={{ color: getDeltaColor(sl.delta, isStepProfitBridge ? "favorable_up" : analysis.polarity) }}>
                                    {fmtSigned(sl.lineDelta ?? sl.delta)}
                                  </strong>
                                </span>
                              ))}
                            </div>
                          )}
                          {(st.topMovers.length > 0 ? st.topMovers : st.subLineDiffs.map((s) => ({ name: s.label, delta: s.delta, lineDelta: s.lineDelta ?? s.delta }))).map((m, mIdx) => {
                            const isCostProfitItem = isStepProfitBridge && (m.pnlGroup === "cos" || m.pnlGroup === "overheads");
                            return (
                              <div key={mIdx} style={{ display: "flex", justifyContent: "space-between", gap: "10px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155" }}>
                                <span style={{ minWidth: 0 }}>
                                  {m.name}
                                  {isCostProfitItem && Number.isFinite(m.lineDelta) ? ` (${fmtSigned(m.lineDelta)} cost)` : ""}
                                </span>
                                <span
                                  style={{
                                    fontWeight: 600,
                                    color: getDeltaColor(m.delta, isStepProfitBridge ? "favorable_up" : analysis.polarity),
                                    fontVariantNumeric: "tabular-nums",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {fmtSigned(m.delta)}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {(analysis.biggestSwings || []).length > 0 && (
                <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", background: "#ffffff", flexShrink: 0 }}>
                  <div style={{ padding: "8px 12px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", borderRadius: "8px 8px 0 0", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB" }}>
                    Biggest swings across periods
                  </div>
                  {analysis.biggestSwings.map((sw, idx) => (
                    <div
                      key={(sw.summaryLabel || sw.name) + idx}
                      style={{
                        padding: "7px 12px",
                        borderBottom: idx === analysis.biggestSwings.length - 1 ? "none" : "1px solid #f1f5f9",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "flex-start",
                        gap: "10px",
                        fontSize: "var(--pma-text-sm, 12px)",
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div>
                          {renderEntityPrimaryLine(sw)}
                          {getRoleTag(sw) ? ` (${getRoleTag(sw).toLowerCase()})` : ""}
                        </div>
                        <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "2px", fontVariantNumeric: "tabular-nums" }}>
                          {fmtVal(sw.rawMin)} → {fmtVal(sw.rawMax)}
                          {sw.lineLabel ? ` · ${sw.lineLabel}` : ""}
                        </div>
                      </div>
                      <span style={{ fontWeight: 700, color: "#0f172a", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                        {fmtVal(sw.spread)} swing
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {(analysis.topRevenueContributors || []).length > 0 && (
                <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", background: "#ffffff", flexShrink: 0 }}>
                  <div style={{ padding: "8px 12px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", borderRadius: "8px 8px 0 0", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB" }}>
                    Top revenue contributors
                  </div>
                  {analysis.topRevenueContributors.map((c, idx) => (
                    <div
                      key={idx}
                      style={{
                        padding: "7px 12px",
                        borderBottom: idx === analysis.topRevenueContributors.length - 1 ? "none" : "1px solid #f1f5f9",
                        display: "flex",
                        justifyContent: "space-between",
                        gap: "10px",
                        fontSize: "var(--pma-text-sm, 12px)",
                      }}
                    >
                      <span style={{ minWidth: 0 }}>
                        {renderEntityPrimaryLine(c)}
                        {c.lineLabel ? ` · ${c.lineLabel}` : ""}
                      </span>
                      <span style={{ fontWeight: 700, color: "#15803d", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                        {fmtVal(c.rawTotal)}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {(analysis.topCostContributors || []).length > 0 && (
                <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", background: "#ffffff", flexShrink: 0 }}>
                  <div style={{ padding: "8px 12px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", borderRadius: "8px 8px 0 0", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB" }}>
                    Top cost & overhead contributors
                  </div>
                  {analysis.topCostContributors.map((c, idx) => (
                    <div
                      key={idx}
                      style={{
                        padding: "7px 12px",
                        borderBottom: idx === analysis.topCostContributors.length - 1 ? "none" : "1px solid #f1f5f9",
                        display: "flex",
                        justifyContent: "space-between",
                        gap: "10px",
                        fontSize: "var(--pma-text-sm, 12px)",
                      }}
                    >
                      <span style={{ minWidth: 0 }}>
                        {renderEntityPrimaryLine(c)}
                        {getRoleTag(c) ? ` (${getRoleTag(c).toLowerCase()})` : ""}
                        {c.lineLabel ? ` · ${c.lineLabel}` : ""}
                      </span>
                      <span style={{ fontWeight: 700, color: "#0047AB", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                        {fmtVal(c.total)}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {analysis.topContributors.length > 0 && (
                <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", background: "#ffffff", flexShrink: 0 }}>
                  <div style={{ padding: "8px 12px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", borderRadius: "8px 8px 0 0", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB" }}>
                    {analysis.metricKey === "total_overheads"
                      ? "Top overhead contributors"
                      : "Top contributors across selection"}
                  </div>
                  {analysis.topContributors.map((c, idx) => (
                    <div
                      key={idx}
                      style={{
                        padding: "7px 12px",
                        borderBottom: idx === analysis.topContributors.length - 1 ? "none" : "1px solid #f1f5f9",
                        display: "flex",
                        justifyContent: "space-between",
                        gap: "10px",
                        fontSize: "var(--pma-text-sm, 12px)",
                      }}
                    >
                      <span style={{ minWidth: 0 }}>
                        {renderEntityPrimaryLine(c)}
                        {getRoleTag(c) ? ` (${getRoleTag(c).toLowerCase()})` : ""}
                      </span>
                      <span style={{ fontWeight: 700, color: "#0047AB", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                        {fmtVal(c.total)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {/* 6. Mixed Metrics Breakdown Cards */}
          {analysis.mode === "mixed_metrics" && (
            <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
              {selectedFigures.map((fig) => (
                <div key={fig.id} style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 12px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                    <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0047AB" }}>
                      {fig.metricLabel} · {fig.periodLabel}
                    </span>
                    <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 800, color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                      {fig.displayValue}
                    </span>
                  </div>
                  {(fig.entities?.length || 0) > 0 ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                      {fig.entities.slice(0, 5).map((e, eIdx) => (
                        <div key={eIdx} style={{ display: "flex", justifyContent: "space-between", gap: "8px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                          <span style={{ minWidth: 0 }}>
                            {renderEntityPrimaryLine(e)}
                            {getRoleTag(e) ? ` (${getRoleTag(e).toLowerCase()})` : ""}
                          </span>
                          <span style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{fmtVal(e.amount, fig.valueKind)}</span>
                        </div>
                      ))}
                    </div>
                  ) : (fig.subLines?.length || 0) > 0 ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                      {fig.subLines.map((sl, sIdx) => (
                        <div key={sIdx} style={{ display: "flex", justifyContent: "space-between", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                          <span>{sl.label}</span>
                          <span style={{ fontVariantNumeric: "tabular-nums" }}>{fmtVal(sl.amount, fig.valueKind)}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                      No itemized sub-lines available for this figure.
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          </div>
        </div>

        {/* Footer */}
        <div
          className="pulse-compare-footer"
          style={{
            padding: "12px max(18px, env(safe-area-inset-right, 0px)) calc(12px + env(safe-area-inset-bottom, 0px)) 18px",
            borderTop: "1px solid #e2e8f0",
            background: "#ffffff",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "10px",
            flexShrink: 0,
            flexWrap: "wrap",
          }}
        >
          <button
            type="button"
            onClick={onAddMore}
            style={{
              padding: "7px 12px",
              borderRadius: "6px",
              border: "1px solid #0047AB",
              background: "#eff6ff",
              color: "#0047AB",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 600,
              cursor: "pointer",
              fontFamily: "inherit",
            }}
          >
            Add more figures
          </button>
          <button
            type="button"
            onClick={onClear}
            style={{
              padding: "7px 12px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#475569",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 600,
              cursor: "pointer",
              fontFamily: "inherit",
            }}
          >
            Clear comparison
          </button>
        </div>
      </div>

      <style>{`
        @media (max-width: 768px) {
          .pulse-compare-backdrop {
            align-items: flex-end !important;
            justify-content: center !important;
            padding-top: max(20px, calc(env(safe-area-inset-top, 0px) + 12px)) !important;
            box-sizing: border-box !important;
          }
          .pulse-compare-panel {
            width: 100% !important;
            height: 88% !important;
            max-height: 100% !important;
            border-radius: 16px 16px 0 0 !important;
          }
          .pulse-compare-header {
            padding: 14px 18px !important;
          }
        }
        @media (max-width: 640px) {
          .pulse-compare-scroll-body {
            padding: 12px 14px !important;
          }
          .pulse-compare-footer {
            padding: 10px max(14px, env(safe-area-inset-right, 0px)) calc(12px + env(safe-area-inset-bottom, 0px)) 14px !important;
          }
        }
        @media (max-width: 380px) {
          .pulse-compare-pair-grid {
            grid-template-columns: 1fr !important;
          }
        }
      `}</style>
    </div>
  );

  return createPortal(drawerContent, document.body);
}
