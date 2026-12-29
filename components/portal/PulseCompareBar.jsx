import React, { useMemo, useRef } from "react";
import { CompareScalesIcon } from "./PulseCompareTrigger";
import { analyzeFigureComparison, formatComparisonValue } from "../../services/figureComparisonHelper";
import { useToastBottomOffset } from "../../hooks/useToast";
import { isNativeCapacitorApp } from "../../utils/capacitorBridge";

export default function PulseCompareBar({
  isCompareMode = false,
  selectedFigures = [],
  currencySymbol = "£",
  thousandsSeparator = ",",
  isSenior = false,
  loadingBudgetPreset = false,
  onToggleCompareMode,
  onRemoveFigure,
  onClearFigures,
  onOpenDrawer,
}) {
  const analysis = useMemo(() => {
    if (selectedFigures.length < 2) return null;
    return analyzeFigureComparison(selectedFigures, {
      currencySymbol,
      thousandsSeparator,
      isSenior,
    });
  }, [selectedFigures, currencySymbol, thousandsSeparator, isSenior]);

  const barRef = useRef(null);
  const isBarVisible = Boolean(isCompareMode || selectedFigures.length > 0 || loadingBudgetPreset);

  useToastBottomOffset("pulse-compare-bar", isBarVisible, barRef, {
    fallbackPx: 76,
    gapPx: 10,
    rightEdgeWidthPx: 460,
  });

  if (!isBarVisible) {
    return null;
  }

  const renderQuickStat = () => {
    if (loadingBudgetPreset) {
      return (
        <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#0047AB", fontWeight: 600 }}>
          Loading budget comparison...
        </span>
      );
    }
    if (selectedFigures.length === 0) {
      return (
        <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
          Click or drag across figures to compare (switch views or years anytime · Esc to cancel).
        </span>
      );
    }
    if (selectedFigures.length === 1) {
      return (
        <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
          Click or drag across additional figures to explain the difference (Esc to cancel).
        </span>
      );
    }
    if (!analysis) return null;
    if (analysis.mode === "pair_same_metric") {
      const sign = analysis.delta > 0 ? "+" : analysis.delta < 0 ? "-" : "";
      const valStr = formatComparisonValue(
        Math.abs(analysis.delta),
        analysis.valueKind,
        currencySymbol,
        thousandsSeparator
      );
      const suffix =
        analysis.valueKind === "percent"
          ? ` (${analysis.delta >= 0 ? "+" : ""}${analysis.delta.toFixed(1)} pp)`
          : analysis.pctChange !== null && analysis.pctChange !== undefined
            ? ` (${analysis.pctChange >= 0 ? "+" : ""}${analysis.pctChange.toFixed(1)}%)`
            : "";
      const badgeColor = analysis.isFavorable ? "#15803d" : "#b91c1c";
      const badgeBg = analysis.isFavorable ? "#dcfce7" : "#fee2e2";
      return (
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            padding: "2px 8px",
            borderRadius: "999px",
            fontSize: "var(--pma-text-sm, 12px)",
            fontWeight: 700,
            background: analysis.delta === 0 ? "#f1f5f9" : badgeBg,
            color: analysis.delta === 0 ? "#475569" : badgeColor,
            fontVariantNumeric: "tabular-nums",
            whiteSpace: "nowrap",
          }}
        >
          {analysis.valueKind === "percent"
            ? `${analysis.delta >= 0 ? "+" : ""}${analysis.delta.toFixed(1)} pp`
            : `${sign}${valStr}${suffix}`}
        </span>
      );
    }
    if (analysis.mode === "multi_same_metric") {
      const avgStr = formatComparisonValue(
        analysis.average,
        analysis.valueKind,
        currencySymbol,
        thousandsSeparator
      );
      const netSign = analysis.firstToLastDelta > 0 ? "+" : analysis.firstToLastDelta < 0 ? "-" : "";
      const netStr = formatComparisonValue(
        Math.abs(analysis.firstToLastDelta),
        analysis.valueKind,
        currencySymbol,
        thousandsSeparator
      );
      return (
        <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
          {selectedFigures.length} figures · Avg {avgStr} · Net {netSign}{netStr}
        </span>
      );
    }
    if (analysis.mode === "mixed_metrics" && analysis.pairSharePct !== null) {
      return (
        <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#0f172a" }}>
          {analysis.pairSharePct.toFixed(1)}% ratio
        </span>
      );
    }
    return (
      <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#0f172a" }}>
        {selectedFigures.length} figures selected
      </span>
    );
  };

  const isNativeApp = typeof window !== "undefined" && isNativeCapacitorApp();
  const barBottomStyle = isNativeApp ? "calc(68px + env(safe-area-inset-bottom, 0px))" : "16px";
  return (
    <div
      ref={barRef}
      role="region"
      aria-label="Figure comparison tray"
      className={`pulse-compare-bar${isNativeApp ? " is-native-app" : ""}`}
      style={{
        position: "fixed",
        bottom: barBottomStyle,
        left: "50%",
        transform: "translateX(-50%)",
        width: "min(920px, calc(100vw - 24px))",
        background: "#ffffff",
        border: "1px solid #cbd5e1",
        borderRadius: "12px",
        boxShadow: "0 14px 34px rgba(15, 23, 42, 0.18)",
        padding: "10px 14px",
        zIndex: 9990,
        display: "flex",
        flexDirection: "column",
        gap: "8px",
        fontFamily: "var(--font-pulse-sans)",
      }}
    >
      {/* Top Row: Selected chips */}
      {selectedFigures.length > 0 && (
        <div
          className="pulse-compare-chips"
          style={{
            display: "flex",
            alignItems: "center",
            gap: "6px",
            flexWrap: "wrap",
            maxHeight: "96px",
            overflowY: "auto",
          }}
        >
          {selectedFigures.map((fig, idx) => (
            <div
              key={fig.id}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                padding: "3px 8px 3px 6px",
                borderRadius: "999px",
                background: "#f8fafc",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-xs, 11.5px)",
                color: "#0f172a",
                maxWidth: "100%",
              }}
            >
              <span
                style={{
                  width: "16px",
                  height: "16px",
                  borderRadius: "999px",
                  background: "#0047AB",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-2xs, 10px)",
                  fontWeight: 700,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                {idx + 1}
              </span>
              <span style={{ fontWeight: 600, color: "#0047AB", whiteSpace: "nowrap" }}>
                {fig.metricLabel}
              </span>
              <span style={{ color: "#475569", whiteSpace: "nowrap" }}>
                {fig.periodLabel}
              </span>
              {fig.sourceBadge && (
                <span
                  style={{
                    fontSize: "var(--pma-text-2xs, 10px)",
                    padding: "1px 5px",
                    borderRadius: "4px",
                    background: "#eff6ff",
                    color: "#1e40af",
                    whiteSpace: "nowrap",
                  }}
                >
                  {fig.sourceBadge}
                </span>
              )}
              <span style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                {fig.displayValue}
              </span>
              <button
                type="button"
                onClick={() => onRemoveFigure?.(fig.id)}
                aria-label={`Remove ${fig.metricLabel} ${fig.periodLabel}`}
                title="Remove figure"
                style={{
                  background: "none",
                  border: "none",
                  color: "#64748b",
                  cursor: "pointer",
                  padding: "0 2px",
                  fontSize: "var(--pma-text-base, 13px)",
                  lineHeight: 1,
                }}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Bottom Row: Icon, Quick Stat & Actions */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "10px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0, flex: 1 }}>
          <span
            style={{
              width: "26px",
              height: "26px",
              borderRadius: "6px",
              background: "#eff6ff",
              color: "#0047AB",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <CompareScalesIcon size={16} strokeWidth={2.1} color="currentColor" />
          </span>
          {renderQuickStat()}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          {selectedFigures.length > 0 && (
            <button
              type="button"
              onClick={onToggleCompareMode}
              style={{
                padding: "5px 10px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: isCompareMode ? "#eff6ff" : "#ffffff",
                color: "#0047AB",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              {isCompareMode ? "Pause selecting" : "Add more"}
            </button>
          )}

          <button
            type="button"
            disabled={selectedFigures.length < 2}
            onClick={onOpenDrawer}
            style={{
              padding: "5px 12px",
              borderRadius: "6px",
              border: "none",
              background: selectedFigures.length >= 2 ? "#0047AB" : "#cbd5e1",
              color: "#ffffff",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 700,
              cursor: selectedFigures.length >= 2 ? "pointer" : "not-allowed",
              fontFamily: "inherit",
            }}
          >
            Explain difference
          </button>

          <button
            type="button"
            onClick={onClearFigures}
            style={{
              padding: "5px 9px",
              borderRadius: "6px",
              border: "1px solid #e2e8f0",
              background: "#ffffff",
              color: "#475569",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              cursor: "pointer",
              fontFamily: "inherit",
            }}
          >
            {selectedFigures.length === 0 ? "Cancel" : "Clear"}
          </button>
        </div>
      </div>
      <style jsx>{`
        @media (max-width: 768px) {
          .pulse-compare-bar.is-native-app {
            bottom: calc(68px + env(safe-area-inset-bottom, 0px)) !important;
          }
        }
        @media (max-width: 640px) {
          .pulse-compare-bar {
            bottom: max(8px, env(safe-area-inset-bottom, 0px)) !important;
            width: calc(100vw - 16px) !important;
            padding: 8px 10px !important;
          }
          .pulse-compare-bar.is-native-app {
            bottom: calc(68px + env(safe-area-inset-bottom, 0px)) !important;
          }
          .pulse-compare-chips {
            flex-wrap: nowrap !important;
            overflow-x: auto !important;
            overflow-y: hidden !important;
            max-height: none !important;
            -webkit-overflow-scrolling: touch;
          }
          .pulse-compare-chips > div {
            flex-shrink: 0 !important;
          }
        }
      `}</style>
    </div>
  );
}
