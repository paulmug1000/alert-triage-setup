import React, { useState, useMemo, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import { useModalEscape } from "../../hooks/useModalEscape";
import { useIsMobileViewport } from "../../hooks/useMobilePortrait";
import { PortalHeaderMobileOverflow } from "./PortalMobileDrawer";
import { PerformanceSkeleton } from "../Skeleton";
import PortalErrorCard from "./PortalErrorCard";
import {
  formatMoney as universalFormatMoney,
  getCurrencySymbol,
  getThousandsSeparator,
} from "../../services/deepDiveHelper";
import { downloadCsv, sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";
import { toast } from "../../utils/toastManager";

function getPopoverItemFilterBucket(item, metric) {
  if (metric === "reductions") {
    return item?.reasonCode || item?.reason_code || item?.leadSourceKey || NO_LEAD_SOURCE_KEY;
  }
  return item?.leadSourceKey || NO_LEAD_SOURCE_KEY;
}
import {
  buildAvailableEndMonths,
  buildLeadSourceWindowView,
  buildReductionsWindowView,
  buildPipelineTrendsWindowView,
  classifyLikelihoodBandKey,
  computePie3DLayout,
  formatLongMonthYm,
  getLondonLastCompletedYm,
  isLightHexColor,
  normalizeLeadSourceLabel,
  NO_LEAD_SOURCE_KEY,
  NO_LEAD_SOURCE_LABEL,
  NO_PRODUCT_LINE_KEY,
  PERIOD_OPTIONS,
  TREND_WEEKS_OPTIONS,
} from "../../utils/leadSourceAnalysisMath";
import {
  ReductionsKpiStrip,
  ExcludedBookingsModal,
} from "./LeadSourceReductionsSection";
import {
  PipelineTrendsKpiStrip,
  PipelineTrendsMainChart,
  PipelineTrendsBreakdownTable,
  PipelineTrendsWeekPopover,
} from "./PipelineTrendsSection";
import {
  readPortalSearchParams,
  syncPortalViewParams,
  parseMonthLabelToYm,
  matchCaseInsensitiveOption,
} from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";

function computeNiceAxisScale(minVal, maxVal) {
  const safeMin = Number.isFinite(minVal) ? Math.min(0, minVal) : 0;
  const safeMax = Number.isFinite(maxVal) && maxVal > 0 ? maxVal : 1000;
  const rawSpan = Math.max(100, safeMax - safeMin);
  const roughStep = rawSpan / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(Math.max(1, roughStep))));
  const residual = roughStep / mag;
  let step;
  if (residual <= 1) step = 1 * mag;
  else if (residual <= 2) step = 2 * mag;
  else if (residual <= 2.5) step = 2.5 * mag;
  else if (residual <= 5) step = 5 * mag;
  else step = 10 * mag;
  if (!Number.isFinite(step) || step <= 0) step = 1000;

  const niceMin = Math.floor(safeMin / step) * step;
  const niceMax = Math.max(niceMin + step, Math.ceil(safeMax / step) * step);
  const ticks = [];
  for (let v = niceMin; v <= niceMax + step * 0.001 && ticks.length < 25; v += step) {
    ticks.push(Math.round(v));
  }
  return { min: niceMin, max: niceMax, step, ticks };
}

function getTargetRectFromEvent(e) {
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

function BreakdownTablePopover({
  popover,
  metric,
  amountLabel,
  currencySymbol,
  thousandsSeparator,
  activeSources,
  canManageExclusions = false,
  onIgnoreItem,
  onShowFullMonth,
  onClose,
}) {
  const [mounted, setMounted] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [sortBy, setSortBy] = useState("date"); // 'date' | 'client' | 'amount'
  const [sortDir, setSortDir] = useState("desc"); // 'asc' | 'desc'
  const [ignoringKey, setIgnoringKey] = useState("");
  const openWidthRef = useRef(typeof window !== "undefined" ? window.innerWidth : 0);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    setSearchTerm("");
    setSourceFilter("all");
    setSortBy("date");
    setSortDir("desc");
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
      return { top: "80px", bottom: "auto", left: "24px", width: "840px", maxHeight: "520px", isAbove: false };
    }
    const padding = 16;
    const popoverWidth = Math.min(860, Math.max(320, window.innerWidth - padding * 2));
    const rect = popover.targetRect;
    const spaceBelow = window.innerHeight - rect.bottom - padding;
    const spaceAbove = rect.top - padding;
    const isAbove = spaceBelow < 320 && spaceAbove > spaceBelow;

    const targetCenter = rect.left + rect.width / 2;
    let left = targetCenter - popoverWidth / 2;
    const maxLeft = window.innerWidth - popoverWidth - padding;
    if (left < padding) left = padding;
    if (left > maxLeft) left = Math.max(padding, maxLeft);

    let top = "auto";
    let bottom = "auto";
    let maxHeight = 460;
    if (isAbove) {
      bottom = `${Math.max(padding, window.innerHeight - rect.top + 8)}px`;
      maxHeight = Math.max(220, Math.min(window.innerHeight * 0.78, spaceAbove - 16));
    } else {
      top = `${Math.max(padding, rect.bottom + 8)}px`;
      maxHeight = Math.max(220, Math.min(window.innerHeight * 0.78, spaceBelow - 16));
    }
    return {
      isAbove,
      top,
      bottom,
      left: `${left}px`,
      width: `${popoverWidth}px`,
      maxHeight: `${Math.round(maxHeight)}px`,
    };
  }, [popover]);

  const showLeadSourceCol = popover?.kind === "month";

  const sourceColorByKey = useMemo(() => {
    const m = new Map();
    for (const s of activeSources || []) {
      m.set(s.key, s.color);
    }
    return m;
  }, [activeSources]);

  const monthSourcesInItems = useMemo(() => {
    if (!popover || popover.kind !== "month") return [];
    const seen = new Map();
    for (const item of popover.items || []) {
      const k = item.leadSourceKey || NO_LEAD_SOURCE_KEY;
      if (!seen.has(k)) {
        seen.set(k, item.leadSourceLabel || normalizeLeadSourceLabel(item.leadSourceRaw) || NO_LEAD_SOURCE_LABEL);
      }
    }
    return Array.from(seen.entries()).map(([key, label]) => ({ key, label }));
  }, [popover]);

  const filteredAndSortedItems = useMemo(() => {
    const raw = Array.isArray(popover?.items) ? popover.items : [];
    const parsedSearch = compileSearchQuery(searchTerm);
    const filtered = raw.filter((item) => {
      if (popover?.kind === "month" && sourceFilter !== "all") {
        const filterKey = getPopoverItemFilterBucket(item, metric);
        if (filterKey !== sourceFilter) return false;
      }
      if (parsedSearch.isEmpty) return true;
      return matchesCompiledSearchQuery(
        [formatClientNameDisplay(item.customerName), item.jobName, item.leadSourceLabel || item.leadSourceRaw, item.reasonLabel || item.reason_label, item.dateDisplay],
        parsedSearch
      );
    });
    const dirMult = sortDir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      if (sortBy === "client") {
        const cmp = String(a.customerName || "").localeCompare(String(b.customerName || ""));
        if (cmp !== 0) return cmp * dirMult;
      } else if (sortBy === "amount") {
        const diff = (Number(a.amount) || 0) - (Number(b.amount) || 0);
        if (Math.abs(diff) > 0.0001) return diff * dirMult;
      } else {
        const cmp = String(a.dateIso || "").localeCompare(String(b.dateIso || ""));
        if (cmp !== 0) return cmp * dirMult;
      }
      return ((Number(b.amount) || 0) - (Number(a.amount) || 0));
    });
  }, [popover, searchTerm, sourceFilter, sortBy, sortDir, metric]);

  const filteredTotal = useMemo(
    () => filteredAndSortedItems.reduce((sum, it) => sum + (Number(it.amount) || 0), 0),
    [filteredAndSortedItems]
  );

  if (!mounted || !popover) return null;

  const fmtMoney = (v, decimals = 0) => universalFormatMoney(v, decimals, currencySymbol, thousandsSeparator);
  const dateHeaderLabel =
    metric === "pipeline"
      ? "Date added to pipeline"
      : metric === "reductions"
        ? "Date"
        : "Date confirmed";
  const isReductionsMetric = metric === "reductions";
  const itemUnitLabel = isReductionsMetric ? "reduction" : "job";
  const itemUnitsLabel = isReductionsMetric ? "reductions" : "jobs";
  const handleIgnoreRow = async (it) => {
    if (typeof onIgnoreItem !== "function" || ignoringKey) return;
    const key = it.id || it.adjustmentId || it.jobId;
    setIgnoringKey(key);
    try {
      await onIgnoreItem(it);
    } catch (err) {
      toast.error(sanitizeSpreadsheetTerms(err?.message || "Could not ignore item."));
    } finally {
      setIgnoringKey("");
    }
  };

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

  const handleExportBreakdownCsv = () => {
    const headers = isReductionsMetric
      ? (showLeadSourceCol
          ? [dateHeaderLabel, "Client name", "Job name", "Type", "Reduction type", "Original lead source", amountLabel]
          : [dateHeaderLabel, "Client name", "Job name", "Type", "Original lead source", amountLabel])
      : (showLeadSourceCol
          ? [dateHeaderLabel, "Client name", "Job name", "Type", "Lead source", amountLabel, "Start date", "End date"]
          : [dateHeaderLabel, "Client name", "Job name", "Type", amountLabel, "Start date", "End date"]);
    const rows = [headers];
    for (const it of filteredAndSortedItems) {
      const base = [
        it.dateDisplay || it.dateIso || "",
        formatClientNameDisplay(it.customerName),
        it.jobName || "",
        it.jobType || "",
      ];
      if (isReductionsMetric) {
        if (showLeadSourceCol) {
          base.push(it.reasonLabel || "Booking reduction");
        }
        base.push(
          it.originalLeadSourceLabel || it.leadSourceLabel || it.leadSourceRaw || NO_LEAD_SOURCE_LABEL,
          -Math.abs(Math.round((Number(it.amount) || 0) * 100) / 100)
        );
      } else {
        if (showLeadSourceCol) {
          base.push(it.leadSourceLabel || it.leadSourceRaw || NO_LEAD_SOURCE_LABEL);
        }
        base.push(
          Math.round((Number(it.amount) || 0) * 100) / 100,
          it.startDateDisplay || "",
          it.endDateDisplay || ""
        );
      }
      rows.push(base);
    }
    const slug = String(popover.title || "breakdown")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "");
    downloadCsv(`Pulse_${slug || "breakdown"}.csv`, rows);
  };

  const markup = (
    <div className="ls-popover-backdrop" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={popover.title || "Breakdown"}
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

        {/* Popover Header */}
        <div
          style={{
            padding: "14px 16px",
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
                <span
                  style={{
                    width: "10px",
                    height: "10px",
                    borderRadius: "3px",
                    background: popover.color,
                    flexShrink: 0,
                  }}
                />
              )}
              <span style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#0f172a" }}>
                {popover.title}
              </span>
              <span
                style={{
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontWeight: 600,
                  color: "#475569",
                  background: "#e2e8f0",
                  padding: "2px 8px",
                  borderRadius: "999px",
                }}
              >
                {filteredAndSortedItems.length} {filteredAndSortedItems.length === 1 ? itemUnitLabel : itemUnitsLabel}
              </span>
              <span
                style={{
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 700,
                  color: isReductionsMetric ? "#dc2626" : "#0047AB",
                  background: isReductionsMetric ? "#fef2f2" : "#eff6ff",
                  border: `1px solid ${isReductionsMetric ? "#fecaca" : "#bfdbfe"}`,
                  padding: "2px 9px",
                  borderRadius: "999px",
                }}
              >
                {isReductionsMetric ? `-${fmtMoney(Math.abs(filteredTotal))}` : fmtMoney(filteredTotal)}
              </span>
            </div>
            {popover.subtitle && (
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "3px" }}>
                {popover.subtitle}
              </div>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0, flexWrap: "wrap" }}>
            {popover.kind === "month_source" && typeof onShowFullMonth === "function" && (
              <button
                type="button"
                onClick={() => onShowFullMonth(popover.monthYm)}
                style={{
                  padding: "5px 10px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  color: "#0047AB",
                  background: "#ffffff",
                  border: "1px solid #bfdbfe",
                  borderRadius: "6px",
                  cursor: "pointer",
                }}
              >
                Show full month
              </button>
            )}
            <button
              type="button"
              onClick={handleExportBreakdownCsv}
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

        {/* Optional filter bar */}
        {((popover.items?.length || 0) > 5 || monthSourcesInItems.length > 1) && (
          <div
            style={{
              padding: "10px 16px",
              borderBottom: "1px solid #e2e8f0",
              background: "#ffffff",
              display: "flex",
              gap: "10px",
              alignItems: "center",
              flexWrap: "wrap",
              flexShrink: 0,
            }}
          >
            {(popover.items?.length || 0) > 5 && (
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Filter by client, job, or source..."
                style={{
                  flex: "1 1 200px",
                  padding: "6px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  color: "#0f172a",
                  outline: "none",
                }}
              />
            )}
            {popover.kind === "month" && monthSourcesInItems.length > 1 && (
              <select
                value={sourceFilter}
                onChange={(e) => setSourceFilter(e.target.value)}
                style={{
                  padding: "6px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  color: "#0f172a",
                  background: "#ffffff",
                }}
              >
                <option value="all">All lead sources ({monthSourcesInItems.length})</option>
                {monthSourcesInItems.map((src) => (
                  <option key={src.key} value={src.key}>
                    {src.label}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}

        {/* Table Content */}
        <div style={{ overflow: "auto", flex: 1 }}>
          {filteredAndSortedItems.length === 0 ? (
            <div style={{ padding: "28px 16px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
              No matching {itemUnitsLabel} found.
            </div>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-sm, 12.5px)" }}>
              <thead>
                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #cbd5e1", position: "sticky", top: 0, zIndex: 2 }}>
                  <th
                    onClick={() => handleSort("date")}
                    style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, color: "#334155", whiteSpace: "nowrap", cursor: "pointer", userSelect: "none" }}
                  >
                    {dateHeaderLabel}
                    {renderSortArrow("date")}
                  </th>
                  <th
                    onClick={() => handleSort("client")}
                    style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, color: "#334155", cursor: "pointer", userSelect: "none" }}
                  >
                    Client name
                    {renderSortArrow("client")}
                  </th>
                  <th style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, color: "#334155" }}>
                    Job name
                  </th>
                  {showLeadSourceCol && (
                    <th style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, color: "#334155" }}>
                      {isReductionsMetric ? "Reduction type" : "Lead source"}
                    </th>
                  )}
                  {isReductionsMetric && (
                    <th style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, color: "#334155" }}>
                      Original lead source
                    </th>
                  )}
                  <th
                    onClick={() => handleSort("amount")}
                    style={{ padding: "9px 12px", textAlign: "right", fontWeight: 700, color: "#334155", whiteSpace: "nowrap", cursor: "pointer", userSelect: "none" }}
                  >
                    {amountLabel}
                    {renderSortArrow("amount")}
                  </th>
                  {!isReductionsMetric && (
                    <>
                      <th style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, color: "#334155", whiteSpace: "nowrap" }}>
                        Start date
                      </th>
                      <th style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, color: "#334155", whiteSpace: "nowrap" }}>
                        End date
                      </th>
                    </>
                  )}
                  {canManageExclusions && (
                    <th style={{ padding: "9px 12px", textAlign: "right", fontWeight: 700, color: "#334155", whiteSpace: "nowrap" }}>
                      Action
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {filteredAndSortedItems.map((it) => {
                  const rowKey = it.id || it.adjustmentId || it.jobId;
                  const showRetainerNote =
                    !isReductionsMetric &&
                    it.isRetainer &&
                    it.monthlyAmount !== null &&
                    it.bookedMonths !== null &&
                    (it.bookedMonths !== 1 || it.isNoEndDate);
                  const rowColor = sourceColorByKey.get(isReductionsMetric ? (it.reasonCode || "other") : it.leadSourceKey);
                  const canIgnoreRow = Boolean(canManageExclusions && (it.adjustmentId || it.jobId));
                  return (
                    <tr key={rowKey} style={{ borderBottom: "1px solid #f1f5f9" }}>
                      <td style={{ padding: "8px 12px", color: "#334155", whiteSpace: "nowrap", verticalAlign: "top" }}>
                        {it.dateDisplay || "—"}
                      </td>
                      <td style={{ padding: "8px 12px", color: "#0f172a", fontWeight: 600, verticalAlign: "top" }}>
                        {formatClientNameDisplay(it.customerName)}
                      </td>
                      <td style={{ padding: "8px 12px", color: "#334155", verticalAlign: "top" }}>
                        <span>{it.jobName || "—"}</span>
                        {it.isRetainer && (
                          <span
                            style={{
                              display: "inline-block",
                              marginLeft: "6px",
                              padding: "1px 6px",
                              fontSize: "var(--pma-text-2xs, 10.5px)",
                              fontWeight: 600,
                              color: "#475569",
                              background: "#f1f5f9",
                              border: "1px solid #e2e8f0",
                              borderRadius: "4px",
                            }}
                          >
                            Retainer
                          </span>
                        )}
                        {it.isAdjustment && it.sourceOriginLabel && (
                          <span style={{ display: "inline-block", marginLeft: "6px", fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b" }}>
                            ({it.sourceOriginLabel})
                          </span>
                        )}
                      </td>
                      {showLeadSourceCol && (
                        <td
                          style={{ padding: "8px 12px", color: "#334155", verticalAlign: "top" }}
                          title={
                            !isReductionsMetric && (it.leadSourceKey || NO_LEAD_SOURCE_KEY) === NO_LEAD_SOURCE_KEY && it.leadSourceRaw
                              ? `Unrecognised value: ${it.leadSourceRaw}`
                              : undefined
                          }
                        >
                          <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                            {rowColor && (
                              <span
                                style={{
                                  width: "8px",
                                  height: "8px",
                                  borderRadius: "2px",
                                  background: rowColor,
                                  flexShrink: 0,
                                }}
                              />
                            )}
                            <span>{isReductionsMetric ? (it.reasonLabel || "Booking reduction") : (it.leadSourceLabel || NO_LEAD_SOURCE_LABEL)}</span>
                          </span>
                        </td>
                      )}
                      {isReductionsMetric && (
                        <td style={{ padding: "8px 12px", color: "#475569", verticalAlign: "top" }}>
                          {it.originalLeadSourceLabel || it.originalLeadSourceRaw || NO_LEAD_SOURCE_LABEL}
                        </td>
                      )}
                      <td style={{ padding: "8px 12px", textAlign: "right", fontWeight: 700, color: isReductionsMetric ? "#dc2626" : "#0f172a", whiteSpace: "nowrap", verticalAlign: "top" }}>
                        <div>{isReductionsMetric ? `-${fmtMoney(Math.abs(it.amount || 0), 0)}` : fmtMoney(it.amount, 0)}</div>
                        {showRetainerNote && (
                          <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 500, color: "#64748b", marginTop: "1px" }}>
                            {fmtMoney(it.monthlyAmount, 0)}/mo × {it.bookedMonths}m{it.isNoEndDate ? " (ongoing)" : ""}
                          </div>
                        )}
                      </td>
                      {!isReductionsMetric && (
                        <>
                          <td style={{ padding: "8px 12px", color: "#475569", whiteSpace: "nowrap", verticalAlign: "top" }}>
                            {it.startDateDisplay || "—"}
                          </td>
                          <td style={{ padding: "8px 12px", color: "#475569", whiteSpace: "nowrap", verticalAlign: "top" }}>
                            {it.endDateDisplay || "—"}
                          </td>
                        </>
                      )}
                      {canManageExclusions && (
                        <td style={{ padding: "8px 12px", textAlign: "right", whiteSpace: "nowrap", verticalAlign: "top" }}>
                          {canIgnoreRow && (
                            <button
                              type="button"
                              disabled={ignoringKey === rowKey}
                              onClick={() => handleIgnoreRow(it)}
                              style={{
                                padding: "2px 8px",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: 600,
                                borderRadius: "4px",
                                border: "1px solid #cbd5e1",
                                background: "#ffffff",
                                color: "#475569",
                                cursor: ignoringKey === rowKey ? "wait" : "pointer",
                              }}
                            >
                              {ignoringKey === rowKey ? "..." : "Ignore"}
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr style={{ background: "#f8fafc", borderTop: "2px solid #cbd5e1", position: "sticky", bottom: 0 }}>
                  <td colSpan={(showLeadSourceCol ? 4 : 3) + (isReductionsMetric ? 1 : 0)} style={{ padding: "9px 12px", fontWeight: 700, color: "#0f172a" }}>
                    Total ({filteredAndSortedItems.length} {filteredAndSortedItems.length === 1 ? itemUnitLabel : itemUnitsLabel})
                  </td>
                  <td style={{ padding: "9px 12px", textAlign: "right", fontWeight: 800, color: isReductionsMetric ? "#dc2626" : "#0047AB", whiteSpace: "nowrap" }}>
                    {isReductionsMetric ? `-${fmtMoney(Math.abs(filteredTotal), 0)}` : fmtMoney(filteredTotal, 0)}
                  </td>
                  <td colSpan={(isReductionsMetric ? 0 : 2) + (canManageExclusions ? 1 : 0)} />
                </tr>
              </tfoot>
            </table>
          )}
        </div>
      </div>
    </div>
  );

  return createPortal(markup, document.body);
}

function StackedMonthlyChart({
  viewData,
  metricLabel,
  currencySymbol,
  thousandsSeparator,
  isSolo = false,
  hoveredSourceKey,
  onHoverSource,
  onHoverTooltip,
  onLeaveHover,
  onClickSegment,
  onClickMonth,
  onClickSource,
}) {
  const months = viewData?.months || [];
  const activeSources = viewData?.activeSources || [];
  const maxMonthTotal = Math.max(1000, ...months.map((m) => m.total || 0));
  const scale = computeNiceAxisScale(0, maxMonthTotal * 1.1);
  const isMobileChart = useIsMobileViewport(640);
  const [showAllMobileSources, setShowAllMobileSources] = useState(false);
  const fitMobilePortrait = Boolean(isMobileChart && months.length <= 13);

  const width = fitMobilePortrait ? 360 : (isSolo ? 1100 : 860);
  const height = fitMobilePortrait ? 215 : (isSolo ? 320 : 340);
  const padLeft = fitMobilePortrait ? 38 : 68;
  const padRight = fitMobilePortrait ? 6 : 22;
  const padTop = fitMobilePortrait ? 18 : 26;
  const padBottom = fitMobilePortrait ? 34 : (isSolo ? 46 : 48);
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const yForVal = (v) => padTop + plotH - ((v - scale.min) / (scale.max - scale.min || 1)) * plotH;
  const slotW = plotW / Math.max(1, months.length);
  const barW = fitMobilePortrait
    ? Math.min(20, Math.max(11, slotW * 0.64))
    : Math.min(isSolo ? 62 : 54, Math.max(20, slotW * 0.6));

  const fmtShortAxis = (n) => {
    if (n === 0) return `${currencySymbol}0`;
    const abs = Math.abs(n);
    if (abs >= 1000000) return `${n < 0 ? "-" : ""}${currencySymbol}${(abs / 1000000).toFixed(1)}m`;
    if (abs >= 1000) return `${n < 0 ? "-" : ""}${currencySymbol}${Math.round(abs / 1000)}k`;
    return `${n < 0 ? "-" : ""}${currencySymbol}${Math.round(abs)}`;
  };
  const fmtMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
      <div style={{ width: "100%", overflowX: "auto" }}>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="xMidYMid meet"
          style={{
            width: "100%",
            minWidth: fitMobilePortrait ? "100%" : (months.length > 6 ? "600px" : "320px"),
            maxHeight: isSolo ? "clamp(220px, calc(100vh - 385px), 370px)" : "340px",
            height: "auto",
            display: "block",
          }}
          role="img"
          aria-label={`${metricLabel} per month stacked column chart`}
        >
          {/* Horizontal gridlines & Y-axis ticks */}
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
                  x={fitMobilePortrait ? padLeft - 5 : padLeft - 10}
                  y={y + 4}
                  textAnchor="end"
                  fontSize={fitMobilePortrait ? "9.5" : "11.5"}
                  fontWeight={isZero ? 700 : 500}
                  fill={isZero ? "#1e293b" : "#64748b"}
                  style={{ fontFamily: "var(--font-pulse-sans)" }}
                >
                  {fmtShortAxis(tick)}
                </text>
              </g>
            );
          })}

          {/* Stacked bars & interactive totals / labels */}
          {months.map((m, mIdx) => {
            const cx = padLeft + slotW * (mIdx + 0.5);
            const x = cx - barW / 2;
            let running = 0;
            const totalTopY = yForVal(m.total || 0);
            const topThree = [...(m.segments || [])].sort((a, b) => b.value - a.value).slice(0, 3);
            const parts = String(m.label || "").trim().split(/\s+/);

            return (
              <g key={m.ym}>
                {(m.segments || []).map((seg, segIdx) => {
                  const yBottom = yForVal(running);
                  const yTop = yForVal(running + seg.value);
                  running += seg.value;
                  const segH = Math.max(2, yBottom - yTop);
                  const isTop = segIdx === m.segments.length - 1;
                  const isDimmed = hoveredSourceKey && hoveredSourceKey !== seg.sourceKey;
                  const shareOfMonth = m.total > 0 ? (seg.value / m.total) * 100 : 0;

                  return (
                    <rect
                      key={`${m.ym}-${seg.sourceKey}`}
                      x={x}
                      y={yTop}
                      width={barW}
                      height={segH}
                      rx={isTop ? 2 : 0}
                      fill={seg.color}
                      opacity={isDimmed ? 0.25 : 1}
                      style={{ cursor: "pointer", transition: "opacity 0.12s ease" }}
                      onMouseEnter={(e) => {
                        onHoverSource(seg.sourceKey);
                        onHoverTooltip({
                          x: e.clientX,
                          y: e.clientY,
                          title: `${m.label} · ${seg.label}`,
                          color: seg.color,
                          rows: [
                            { label: "Amount", value: fmtMoney(seg.value) },
                            { label: "Share of month", value: `${shareOfMonth.toFixed(1)}%` },
                            { label: "Jobs", value: String(seg.jobCount) },
                          ],
                          hint: "Click to view breakdown",
                        });
                      }}
                      onMouseMove={(e) =>
                        onHoverTooltip({
                          x: e.clientX,
                          y: e.clientY,
                          title: `${m.label} · ${seg.label}`,
                          color: seg.color,
                          rows: [
                            { label: "Amount", value: fmtMoney(seg.value) },
                            { label: "Share of month", value: `${shareOfMonth.toFixed(1)}%` },
                            { label: "Jobs", value: String(seg.jobCount) },
                          ],
                          hint: "Click to view breakdown",
                        })
                      }
                      onMouseLeave={() => {
                        onHoverSource(null);
                        onLeaveHover();
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onClickSegment(m.ym, seg.sourceKey, getTargetRectFromEvent(e));
                      }}
                    />
                  );
                })}

                {/* Clickable month total above bar */}
                {(!fitMobilePortrait || (m.total > 0 && m.total === maxMonthTotal)) && (
                  <text
                    x={cx}
                    y={totalTopY - (fitMobilePortrait ? 6 : 9)}
                    textAnchor="middle"
                    fontSize={fitMobilePortrait ? "9.5" : "11.5"}
                    fontWeight={m.total > 0 ? 700 : 500}
                    fill={m.total > 0 ? "#334155" : "#94a3b8"}
                    style={{
                      fontFamily: "var(--font-pulse-sans)",
                      cursor: m.total > 0 ? "pointer" : "default",
                    }}
                    onMouseEnter={(e) => {
                      if (m.total <= 0) return;
                      onHoverTooltip({
                        x: e.clientX,
                        y: e.clientY,
                        title: `${m.label} (all sources)`,
                        rows: [
                          { label: "Month total", value: fmtMoney(m.total) },
                          { label: "Jobs", value: String(m.jobCount) },
                          ...topThree.map((s) => ({ label: s.label, value: fmtMoney(s.value) })),
                        ],
                        hint: "Click to view full month breakdown",
                      });
                    }}
                    onMouseMove={(e) => {
                      if (m.total <= 0) return;
                      onHoverTooltip({
                        x: e.clientX,
                        y: e.clientY,
                        title: `${m.label} (all sources)`,
                        rows: [
                          { label: "Month total", value: fmtMoney(m.total) },
                          { label: "Jobs", value: String(m.jobCount) },
                          ...topThree.map((s) => ({ label: s.label, value: fmtMoney(s.value) })),
                        ],
                        hint: "Click to view full month breakdown",
                      });
                    }}
                    onMouseLeave={onLeaveHover}
                    onClick={(e) => {
                      if (m.total <= 0) return;
                      e.stopPropagation();
                      onClickMonth(m.ym, getTargetRectFromEvent(e));
                    }}
                  >
                    {fitMobilePortrait ? fmtShortAxis(m.total || 0) : fmtMoney(m.total || 0)}
                  </text>
                )}

                {/* Clickable X-axis month label */}
                <g
                  style={{ cursor: m.total > 0 ? "pointer" : "default" }}
                  onMouseEnter={(e) => {
                    if (m.total <= 0) return;
                    onHoverTooltip({
                      x: e.clientX,
                      y: e.clientY,
                      title: `${m.label} (all sources)`,
                      rows: [
                        { label: "Month total", value: fmtMoney(m.total) },
                        { label: "Jobs", value: String(m.jobCount) },
                        ...topThree.map((s) => ({ label: s.label, value: fmtMoney(s.value) })),
                      ],
                      hint: "Click to view full month breakdown",
                    });
                  }}
                  onMouseMove={(e) => {
                    if (m.total <= 0) return;
                    onHoverTooltip({
                      x: e.clientX,
                      y: e.clientY,
                      title: `${m.label} (all sources)`,
                      rows: [
                        { label: "Month total", value: fmtMoney(m.total) },
                        { label: "Jobs", value: String(m.jobCount) },
                        ...topThree.map((s) => ({ label: s.label, value: fmtMoney(s.value) })),
                      ],
                      hint: "Click to view full month breakdown",
                    });
                  }}
                  onMouseLeave={onLeaveHover}
                  onClick={(e) => {
                    if (m.total <= 0) return;
                    e.stopPropagation();
                    onClickMonth(m.ym, getTargetRectFromEvent(e));
                  }}
                >
                  <rect
                    x={cx - Math.min(44, slotW / 2)}
                    y={padTop + plotH + 4}
                    width={Math.min(88, slotW)}
                    height={38}
                    fill="transparent"
                  />
                  {fitMobilePortrait ? (
                    <>
                      <text
                        x={cx}
                        y={padTop + plotH + 15}
                        textAnchor="middle"
                        fontSize="10"
                        fontWeight={600}
                        fill="#334155"
                        style={{ fontFamily: "var(--font-pulse-sans)" }}
                      >
                        {String(parts[0] || m.label || "").charAt(0)}
                      </text>
                      {parts.length === 2 && parts[1].length >= 2 && (mIdx === 0 || parts[0].toLowerCase().startsWith("jan")) && (
                        <text
                          x={cx}
                          y={padTop + plotH + 26}
                          textAnchor="middle"
                          fontSize="9"
                          fill="#64748b"
                          style={{ fontFamily: "var(--font-pulse-sans)" }}
                        >
                          {`'${parts[1].slice(-2)}`}
                        </text>
                      )}
                    </>
                  ) : parts.length === 2 && parts[1].length === 4 ? (
                    <>
                      <text
                        x={cx}
                        y={padTop + plotH + 19}
                        textAnchor="middle"
                        fontSize="11.5"
                        fontWeight={600}
                        fill="#334155"
                        style={{ fontFamily: "var(--font-pulse-sans)" }}
                      >
                        {parts[0]}
                      </text>
                      <text
                        x={cx}
                        y={padTop + plotH + 34}
                        textAnchor="middle"
                        fontSize="11"
                        fill="#64748b"
                        style={{ fontFamily: "var(--font-pulse-sans)" }}
                      >
                        {parts[1]}
                      </text>
                    </>
                  ) : (
                    <text
                      x={cx}
                      y={padTop + plotH + 22}
                      textAnchor="middle"
                      fontSize="11.5"
                      fontWeight={600}
                      fill="#334155"
                      style={{ fontFamily: "var(--font-pulse-sans)" }}
                    >
                      {m.label}
                    </text>
                  )}
                </g>
              </g>
            );
          })}
        </svg>
      </div>

      {/* Interactive Legend */}
      {activeSources.length > 0 && isMobileChart && (() => {
        const sortedSources = [...activeSources].sort((a, b) => (b.total || 0) - (a.total || 0));
        const visibleSources = showAllMobileSources ? sortedSources : sortedSources.slice(0, 5);
        return (
          <div
            className="ls-mobile-ranked-sources"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "8px",
              paddingTop: "10px",
              borderTop: "1px solid #f1f5f9",
            }}
          >
            {visibleSources.map((s) => (
              <button
                key={s.key}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onClickSource(s.key, getTargetRectFromEvent(e));
                }}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                  width: "100%",
                  background: "transparent",
                  border: "none",
                  padding: "2px 0",
                  textAlign: "left",
                  cursor: "pointer",
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", width: "100%" }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "7px", minWidth: 0, flex: "1 1 0%" }}>
                    <span style={{ width: "10px", height: "10px", borderRadius: "2px", background: s.color, flexShrink: 0 }} />
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#1e293b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {s.displayLabel}
                    </span>
                  </span>
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", flexShrink: 0 }}>
                    {`${fmtMoney(s.total)} · ${s.sharePct.toFixed(0)}%`}
                  </span>
                </div>
                <div style={{ width: "100%", height: "4px", borderRadius: "999px", background: "#f1f5f9", overflow: "hidden" }}>
                  <div
                    style={{
                      width: `${Math.max(3, Math.min(100, s.sharePct))}%`,
                      height: "100%",
                      borderRadius: "999px",
                      background: s.color,
                    }}
                  />
                </div>
              </button>
            ))}
            {sortedSources.length > 5 && (
              <button
                type="button"
                onClick={() => setShowAllMobileSources((prev) => !prev)}
                style={{
                  alignSelf: "flex-start",
                  marginTop: "2px",
                  background: "#f8fafc",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  padding: "5px 10px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  color: "#0047AB",
                  cursor: "pointer",
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                {showAllMobileSources ? "Show top 5 sources" : `Show all ${sortedSources.length} sources`}
              </button>
            )}
          </div>
        );
      })()}

      {activeSources.length > 0 && !isMobileChart && (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "5px",
            paddingTop: "8px",
            borderTop: "1px solid #f1f5f9",
          }}
        >
          {activeSources.map((s) => {
            const isActive = hoveredSourceKey === s.key;
            return (
              <button
                key={s.key}
                type="button"
                onMouseEnter={(e) => {
                  onHoverSource(s.key);
                  onHoverTooltip({
                    x: e.clientX,
                    y: e.clientY,
                    title: s.displayLabel,
                    color: s.color,
                    rows: [
                      { label: "Period total", value: fmtMoney(s.total) },
                      { label: "Share of period", value: `${s.sharePct.toFixed(1)}%` },
                      { label: "Jobs", value: String(s.jobCount) },
                    ],
                    hint: "Click to view breakdown",
                  });
                }}
                onMouseLeave={() => {
                  onHoverSource(null);
                  onLeaveHover();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  onClickSource(s.key, getTargetRectFromEvent(e));
                }}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  padding: "3px 8px",
                  borderRadius: "999px",
                  border: `1px solid ${isActive ? s.color : "#e2e8f0"}`,
                  background: isActive ? "#f8fafc" : "#ffffff",
                  color: "#334155",
                  fontSize: "var(--pma-text-xs, 11px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                <span style={{ width: "8px", height: "8px", borderRadius: "2px", background: s.color, flexShrink: 0 }} />
                <span>{s.displayLabel}</span>
                <span style={{ color: "#64748b", fontWeight: 500 }}>{fmtMoney(s.total)}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function SourcePieChart({
  viewData,
  metricLabel,
  currencySymbol,
  thousandsSeparator,
  isSolo = false,
  hoveredSourceKey,
  onHoverSource,
  onHoverTooltip,
  onLeaveHover,
  onClickSource,
}) {
  const pieItems = useMemo(() => viewData?.pieItems || [], [viewData?.pieItems]);
  const grandTotal = viewData?.grandTotal || 0;
  const isMobilePie = useIsMobileViewport(640);
  const fmtMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);
  const fmtShortValue = (n) => {
    if (n === 0) return `${currencySymbol}0`;
    const abs = Math.abs(n);
    if (abs >= 1000000) return `${n < 0 ? "-" : ""}${currencySymbol}${(abs / 1000000).toFixed(1)}m`;
    if (abs >= 1000) return `${n < 0 ? "-" : ""}${currencySymbol}${Math.round(abs / 1000)}k`;
    return `${n < 0 ? "-" : ""}${currencySymbol}${Math.round(abs)}`;
  };

  const layout = useMemo(
    () =>
      computePie3DLayout({
        pieItems,
        grandTotal,
        width: isMobilePie ? 360 : 860,
        height: isMobilePie ? 236 : 440,
        rx: isMobilePie ? 148 : 225,
        ry: isMobilePie ? 92 : 142,
        depth: isMobilePie ? 22 : 28,
      }),
    [pieItems, grandTotal, isMobilePie]
  );

  const svgViewBox = isMobilePie
    ? `0 ${Math.floor(layout.cy - layout.ry - 12)} ${layout.width} ${Math.ceil(layout.ry * 2 + layout.depth + 24)}`
    : layout.viewBox;

  const sortedByValue = useMemo(
    () => [...pieItems].sort((a, b) => b.value - a.value),
    [pieItems]
  );

  const buildTooltipPayload = (e, item) => ({
    x: e.clientX,
    y: e.clientY,
    title: item.label,
    color: item.color,
    rows: [
      { label: "Period total", value: fmtMoney(item.value) },
      { label: "Share of total", value: `${item.sharePct.toFixed(1)}%` },
      { label: "Jobs", value: String(item.jobCount) },
    ],
    hint: "Click to view breakdown",
  });

  const renderCallout = (c) => {
    const isDimmed = hoveredSourceKey && hoveredSourceKey !== c.key;
    return (
      <g
        key={`callout-${c.key}`}
        opacity={isDimmed ? 0.3 : 1}
        style={{ cursor: "pointer", transition: "opacity 0.12s ease" }}
        onMouseEnter={(e) => {
          onHoverSource(c.key);
          onHoverTooltip(buildTooltipPayload(e, c));
        }}
        onMouseMove={(e) => onHoverTooltip(buildTooltipPayload(e, c))}
        onMouseLeave={() => {
          onHoverSource(null);
          onLeaveHover();
        }}
        onClick={(e) => {
          e.stopPropagation();
          onClickSource(c.key, getTargetRectFromEvent(e));
        }}
      >
        <polyline points={c.polyPoints} fill="none" stroke="#94a3b8" strokeWidth="1.2" />
        <circle cx={c.anchorX} cy={c.anchorY} r="2.4" fill="#64748b" />
        {c.lines.map((ln, idx) => (
          <text
            key={idx}
            x={c.edgeX}
            y={c.targetY - 5 - (c.lines.length - 1 - idx) * layout.lineHeight}
            textAnchor={c.align}
            fontSize="11.5"
            fontWeight="700"
            fill="#0b5394"
            style={{ fontFamily: "var(--font-pulse-sans)" }}
          >
            {ln}
          </text>
        ))}
        <text
          x={c.edgeX}
          y={c.targetY + 13}
          textAnchor={c.align}
          fontSize="10.5"
          fontWeight="600"
          fill="#64748b"
          style={{ fontFamily: "var(--font-pulse-sans)" }}
        >
          {c.sharePct.toFixed(1)}% · {fmtMoney(c.value)}
        </text>
      </g>
    );
  };

  return (
    <div
      className={isSolo ? "ls-pie-solo-layout" : "ls-pie-stacked-layout"}
      style={isSolo ? undefined : { display: "flex", flexDirection: "column", gap: "12px", width: "100%", maxWidth: "100%", minWidth: 0 }}
    >
      <style>{`
        .ls-pie-solo-layout {
          display: flex;
          align-items: center;
          gap: 18px;
          width: 100%;
          max-width: 100%;
          min-width: 0;
        }
        .ls-pie-solo-chart {
          flex: 1 1 0%;
          min-width: 0;
          max-width: 100%;
          display: flex;
          justify-content: center;
          overflow-x: auto;
        }
        .ls-pie-solo-list {
          flex: 0 0 300px;
          min-width: 0;
          max-height: clamp(270px, calc(100vh - 305px), 460px);
          overflow-y: auto;
          border-left: 1px solid #f1f5f9;
          padding-left: 16px;
          display: flex;
          flex-direction: column;
          gap: 6px;
        }
        @media (max-width: 960px) {
          .ls-pie-solo-layout {
            flex-direction: column;
            align-items: stretch;
            gap: 12px;
          }
          .ls-pie-solo-chart {
            flex: none;
            width: 100%;
            max-width: 100%;
            min-width: 0;
            display: block;
            overflow-x: auto;
          }
          .ls-pie-solo-list {
            flex: none;
            width: 100%;
            max-width: 100%;
            min-width: 0;
            max-height: none;
            overflow-y: visible;
            border-left: none;
            padding-left: 0;
            border-top: 1px solid #f1f5f9;
            padding-top: 10px;
            display: grid;
            grid-template-columns: repeat(auto-fill, minmax(min(100%, 220px), 1fr));
          }
        }
        @media (max-width: 640px) {
          .ls-pie-solo-chart,
          .ls-pie-stacked-chart {
            overflow-x: hidden;
          }
          .ls-pie-svg {
            min-width: 0 !important;
            max-width: 100% !important;
          }
          .ls-pie-solo-list {
            grid-template-columns: minmax(0, 1fr);
          }
        }
      `}</style>
      <div
        className={isSolo ? "ls-pie-solo-chart" : "ls-pie-stacked-chart"}
        style={isSolo ? undefined : { width: "100%", maxWidth: "100%", minWidth: 0, overflowX: isMobilePie ? "hidden" : "auto" }}
      >
        <svg
          className="ls-pie-svg"
          viewBox={svgViewBox}
          preserveAspectRatio="xMidYMid meet"
          style={{
            width: "100%",
            maxWidth: isMobilePie ? "360px" : (isSolo ? "920px" : undefined),
            minWidth: isMobilePie ? "0px" : (isSolo ? "460px" : "420px"),
            maxHeight: isMobilePie ? "240px" : (isSolo ? "clamp(270px, calc(100vh - 305px), 460px)" : "380px"),
            height: "auto",
            display: "block",
            margin: "0 auto",
          }}
          role="img"
          aria-label={`${metricLabel} by source 3D pie chart`}
        >
          {/* Layer 1: 3D side extrusion walls (front-facing slices) */}
          {layout.slices.map((s) => {
            if (!s.sidePaths || s.sidePaths.length === 0) return null;
            const isHovered = hoveredSourceKey === s.key;
            const isDimmed = hoveredSourceKey && !isHovered;
            const popDist = isHovered ? 6 : 0;
            const dx = Math.cos(s.midAngle) * popDist;
            const dy = Math.sin(s.midAngle) * popDist;
            return (
              <g
                key={`side-${s.key}`}
                transform={`translate(${dx.toFixed(2)}, ${dy.toFixed(2)})`}
                opacity={isDimmed ? 0.28 : 1}
                style={{ cursor: "pointer", transition: "opacity 0.12s ease, transform 0.15s ease" }}
                onMouseEnter={(e) => {
                  onHoverSource(s.key);
                  onHoverTooltip(buildTooltipPayload(e, s));
                }}
                onMouseMove={(e) => onHoverTooltip(buildTooltipPayload(e, s))}
                onMouseLeave={() => {
                  onHoverSource(null);
                  onLeaveHover();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  onClickSource(s.key, getTargetRectFromEvent(e));
                }}
              >
                {s.sidePaths.map((d, wallIdx) => (
                  <path key={wallIdx} d={d} fill={s.sideColor} stroke="none" />
                ))}
              </g>
            );
          })}

          {/* Layer 2: Top angled elliptical wedges & interior value labels */}
          {layout.slices.map((s) => {
            const isHovered = hoveredSourceKey === s.key;
            const isDimmed = hoveredSourceKey && !isHovered;
            const popDist = isHovered ? 6 : 0;
            const dx = Math.cos(s.midAngle) * popDist;
            const dy = Math.sin(s.midAngle) * popDist;
            const textColor = isLightHexColor(s.color) ? "#1e293b" : "#ffffff";

            return (
              <g
                key={s.key}
                transform={`translate(${dx.toFixed(2)}, ${dy.toFixed(2)})`}
                opacity={isDimmed ? 0.28 : 1}
                style={{ cursor: "pointer", transition: "opacity 0.12s ease, transform 0.15s ease" }}
                onMouseEnter={(e) => {
                  onHoverSource(s.key);
                  onHoverTooltip(buildTooltipPayload(e, s));
                }}
                onMouseMove={(e) => onHoverTooltip(buildTooltipPayload(e, s))}
                onMouseLeave={() => {
                  onHoverSource(null);
                  onLeaveHover();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  onClickSource(s.key, getTargetRectFromEvent(e));
                }}
              >
                {s.isFullCircle ? (
                  <ellipse
                    cx={layout.cx}
                    cy={layout.cy}
                    rx={layout.rx}
                    ry={layout.ry}
                    fill={s.color}
                    stroke="#ffffff"
                    strokeWidth="1.2"
                  />
                ) : (
                  <path d={s.topPath} fill={s.color} stroke="#ffffff" strokeWidth="1.2" />
                )}
                {(isMobilePie ? s.frac >= 0.08 : s.showInteriorLabel) && (
                  <text
                    x={s.labelX}
                    y={s.labelY}
                    textAnchor="middle"
                    fontSize={isMobilePie ? "11" : "11.5"}
                    fontWeight="700"
                    fontStyle="italic"
                    fill={textColor}
                    style={{ fontFamily: "var(--font-pulse-sans)", pointerEvents: "none" }}
                  >
                    {isMobilePie ? fmtShortValue(s.value) : fmtMoney(s.value)}
                  </text>
                )}
              </g>
            );
          })}

          {/* Layer 3: Collision-free exterior callout leader lines & labels */}
          {!isMobilePie && layout.leftCallouts.map((c) => renderCallout(c))}
          {!isMobilePie && layout.rightCallouts.map((c) => renderCallout(c))}
        </svg>
      </div>

      {/* Interactive ranked breakdown list so even small slices (<1%) are easy to click */}
      {sortedByValue.length > 0 && (
        <div
          className={isSolo ? "ls-pie-solo-list" : undefined}
          style={
            isSolo
              ? undefined
              : {
                  borderTop: "1px solid #f1f5f9",
                  paddingTop: "10px",
                  width: "100%",
                  maxWidth: "100%",
                  minWidth: 0,
                  display: "grid",
                  gridTemplateColumns: isMobilePie ? "minmax(0, 1fr)" : "repeat(auto-fill, minmax(min(100%, 220px), 1fr))",
                  gap: "6px",
                }
          }
        >
          {sortedByValue.map((s) => {
            const isHovered = hoveredSourceKey === s.key;
            return (
              <button
                key={`row-${s.key}`}
                type="button"
                onMouseEnter={(e) => {
                  onHoverSource(s.key);
                  onHoverTooltip({
                    x: e.clientX,
                    y: e.clientY,
                    title: s.label,
                    color: s.color,
                    rows: [
                      { label: "Period total", value: fmtMoney(s.value) },
                      { label: "Share of total", value: `${s.sharePct.toFixed(1)}%` },
                      { label: "Jobs", value: String(s.jobCount) },
                    ],
                    hint: "Click to view breakdown",
                  });
                }}
                onMouseLeave={() => {
                  onHoverSource(null);
                  onLeaveHover();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  onClickSource(s.key, getTargetRectFromEvent(e));
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  width: "100%",
                  maxWidth: "100%",
                  minWidth: 0,
                  padding: "6px 9px",
                  borderRadius: "6px",
                  border: `1px solid ${isHovered ? s.color : "#e2e8f0"}`,
                  background: isHovered ? "#f8fafc" : "#ffffff",
                  cursor: "pointer",
                  textAlign: "left",
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: "7px", minWidth: 0, flex: "1 1 0%" }}>
                  <span style={{ width: "8px", height: "8px", borderRadius: "2px", background: s.color, flexShrink: 0 }} />
                  <span
                    style={{
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      fontWeight: 600,
                      color: "#1e293b",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {s.label}
                  </span>
                </span>
                <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#0f172a", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums", flexShrink: 0 }}>
                  {fmtMoney(s.value)}{" "}
                  <span style={{ fontWeight: 500, color: "#64748b" }}>({s.sharePct.toFixed(1)}%)</span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default function LeadSourceAnalysisView({
  clientName,
  data,
  workspaceCtx = null,
  currencySymbol: propCurrencySymbol,
  thousandsSeparator: propThousandsSeparator,
  isLoading,
  error,
  onRefresh,
  isAdmin = false,
  showKpis = true,
}) {
  const [metric, setMetric] = useState("bookings"); // 'bookings' | 'reductions' | 'pipeline' | 'trends'
  const [excludedModalOpen, setExcludedModalOpen] = useState(false);
  const [chartView, setChartView] = useState("both"); // 'monthly' | 'source' | 'both'
  const [hasExplicitChartChoice, setHasExplicitChartChoice] = useState(false);
  const isMobileViewport = useIsMobileViewport(640);
  const [periodMonths, setPeriodMonths] = useState(12);
  const [selectedEndYm, setSelectedEndYm] = useState(null);
  const [hoveredSourceKey, setHoveredSourceKey] = useState(null);
  const [hoverTooltip, setHoverTooltip] = useState(null);
  const [popover, setPopover] = useState(null);

  const [trendBreakdown, setTrendBreakdown] = useState("total");
  const [trendWeighting, setTrendWeighting] = useState("weighted");
  const [trendWeeks, setTrendWeeks] = useState(26);
  const [trendPlFilter, setTrendPlFilter] = useState("all");
  const [trendSourceFilter, setTrendSourceFilter] = useState("all");
  const [trendHoveredCat, setTrendHoveredCat] = useState(null);
  const [trendPopover, setTrendPopover] = useState(null);

  const currencySymbol = getCurrencySymbol(data?.currencySymbol || propCurrencySymbol);
  const thousandsSeparator = getThousandsSeparator(data?.thousandsSeparator || propThousandsSeparator);
  const amountLabel = data?.mode === "Income" ? "Income" : "Revenue";
  const canManageExclusions = Boolean(data?.canManageExclusions);
  const hasAnyReductions = Boolean(
    (Array.isArray(data?.reductions?.items) && data.reductions.items.length > 0) ||
      (canManageExclusions && Array.isArray(data?.reductions?.excludedItems) && data.reductions.excludedItems.length > 0)
  );
  useEffect(() => {
    if (metric === "reductions" && !hasAnyReductions) {
      setMetric("bookings");
    }
  }, [metric, hasAnyReductions]);
  const metricLabel =
    metric === "pipeline"
      ? "Pipeline additions"
      : metric === "reductions"
        ? "Reductions"
        : "Bookings";

  // Reset popover & end month override when switching clients
  const prevClientNameRef = useRef(clientName);
  useEffect(() => {
    if (prevClientNameRef.current !== clientName) {
      const hadPrev = Boolean(prevClientNameRef.current);
      prevClientNameRef.current = clientName;
      setPopover(null);
      setTrendPopover(null);
      setHoverTooltip(null);
      setHoveredSourceKey(null);
      setTrendHoveredCat(null);
      if (hadPrev) {
        setSelectedEndYm(null);
        setTrendBreakdown("total");
        setTrendWeighting("weighted");
        setTrendWeeks(26);
        setTrendPlFilter("all");
        setTrendSourceFilter("all");
      }
    }
  }, [clientName]);

  const metricDataset = useMemo(() => {
    if (!data) return { items: [], excludedItems: [] };
    if (metric === "pipeline") return data.pipeline || { items: [], excludedItems: [] };
    if (metric === "reductions") return data.reductions || { items: [], excludedItems: [] };
    return data.bookings || { items: [], excludedItems: [] };
  }, [data, metric]);

  const availableEndMonths = useMemo(() => {
    const defaultEndYm = data?.defaultEndYm || getLondonLastCompletedYm();
    return buildAvailableEndMonths({
      items: metricDataset.items,
      excludedItems: metricDataset.excludedItems,
      defaultEndYm,
      currentYm: data?.currentYm,
    });
  }, [data?.defaultEndYm, data?.currentYm, metricDataset]);

  const resolvedEndYm = useMemo(() => {
    if (selectedEndYm && availableEndMonths.some((m) => m.ym === selectedEndYm)) {
      return selectedEndYm;
    }
    return data?.defaultEndYm || availableEndMonths[1]?.ym || availableEndMonths[0]?.ym || getLondonLastCompletedYm();
  }, [selectedEndYm, availableEndMonths, data?.defaultEndYm]);

  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const dataReady = Boolean(data && availableEndMonths.length > 0);

  useEffect(() => {
    if (!dataReady || urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    const allowedMetrics = hasAnyReductions
      ? ["bookings", "reductions", "pipeline", "trends"]
      : ["bookings", "pipeline", "trends"];
    const targetMetric = matchCaseInsensitiveOption(sp.get("metric"), allowedMetrics) || "bookings";
    const rawChartParam = sp.get("chart");
    const targetChart = matchCaseInsensitiveOption(rawChartParam, ["both", "monthly", "source"]) || "both";
    if (rawChartParam) {
      setHasExplicitChartChoice(true);
    } else if (popstateTick > 0) {
      setHasExplicitChartChoice(false);
    }
    const parsedMonths = parseInt(sp.get("months") || "", 10);
    const targetPeriodMonths = PERIOD_OPTIONS.includes(parsedMonths) ? parsedMonths : 12;

    const targetBreakdown =
      matchCaseInsensitiveOption(sp.get("breakdown"), ["total", "productLine", "leadSource", "likelihood", "jobType"]) ||
      "total";
    const targetWeighting =
      matchCaseInsensitiveOption(sp.get("weighting"), ["weighted", "unweighted"]) || "weighted";
    const rawWeeks = sp.get("weeks");
    const parsedWeeks = rawWeeks === "all" ? 0 : parseInt(rawWeeks || "", 10);
    const targetWeeks = TREND_WEEKS_OPTIONS.includes(parsedWeeks) ? parsedWeeks : 26;
    const targetPl = String(sp.get("pl") || "").trim() || "all";
    const targetSource = String(sp.get("source") || "").trim() || "all";

    const targetDataset =
      targetMetric === "pipeline"
        ? (data.pipeline || { items: [], excludedItems: [] })
        : targetMetric === "reductions"
          ? (data.reductions || { items: [], excludedItems: [] })
          : (data.bookings || { items: [], excludedItems: [] });
    const targetEndMonths = buildAvailableEndMonths({
      items: targetDataset.items,
      excludedItems: targetDataset.excludedItems,
      defaultEndYm: data?.defaultEndYm || getLondonLastCompletedYm(),
      currentYm: data?.currentYm,
    });

    const rawEndMonth = sp.get("endMonth");
    if (rawEndMonth) {
      const parsedYm = parseMonthLabelToYm(rawEndMonth);
      if (parsedYm && targetEndMonths.some((m) => m.ym === parsedYm)) {
        setSelectedEndYm(parsedYm);
      }
    } else if (popstateTick > 0) {
      setSelectedEndYm(null);
    }

    setMetric(targetMetric);
    setChartView(targetChart);
    setPeriodMonths(targetPeriodMonths);
    setTrendBreakdown(targetBreakdown);
    setTrendWeighting(targetWeighting);
    setTrendWeeks(targetWeeks);
    setTrendPlFilter(targetPl);
    setTrendSourceFilter(targetSource);
    setUrlHydratedKey(hydrateKey);
  }, [dataReady, urlHydratedKey, hydrateKey, popstateTick, data, hasAnyReductions]);

  useEffect(() => {
    if (!dataReady || urlHydratedKey !== hydrateKey) return;
    if (metric === "trends") {
      syncPortalViewParams("leadSourceAnalysis", {
        metric: "trends",
        chart: null,
        months: null,
        endMonth: null,
        breakdown: trendBreakdown === "total" ? null : trendBreakdown,
        weighting: trendBreakdown !== "total" && trendWeighting !== "weighted" ? trendWeighting : null,
        weeks: trendWeeks === 26 ? null : (trendWeeks === 0 ? "all" : String(trendWeeks)),
        pl: trendPlFilter === "all" ? null : trendPlFilter,
        source: trendSourceFilter === "all" ? null : trendSourceFilter,
      });
    } else {
      syncPortalViewParams("leadSourceAnalysis", {
        metric,
        chart: chartView === "both" ? null : chartView,
        months: String(periodMonths),
        endMonth: resolvedEndYm,
        breakdown: null,
        weighting: null,
        weeks: null,
        pl: null,
        source: null,
      });
    }
  }, [
    dataReady,
    urlHydratedKey,
    hydrateKey,
    metric,
    chartView,
    periodMonths,
    resolvedEndYm,
    trendBreakdown,
    trendWeighting,
    trendWeeks,
    trendPlFilter,
    trendSourceFilter,
  ]);

  const endMonthIndex = availableEndMonths.findIndex((m) => m.ym === resolvedEndYm);
  const canGoNewer = endMonthIndex > 0;
  const canGoOlder = endMonthIndex >= 0 && endMonthIndex < availableEndMonths.length - 1;

  const bookingsViewForNet = useMemo(() => {
    if (!data || metric !== "reductions") return null;
    return buildLeadSourceWindowView({
      items: data.bookings?.items || [],
      excludedItems: data.bookings?.excludedItems || [],
      configuredSources: data.configuredSources || [],
      endYm: resolvedEndYm,
      periodMonths,
    });
  }, [data, metric, resolvedEndYm, periodMonths]);

  const viewData = useMemo(() => {
    if (!data || metric === "trends") return null;
    if (metric === "reductions") {
      return buildReductionsWindowView({
        items: metricDataset.items,
        excludedItems: metricDataset.excludedItems,
        grossBookingsTotal: bookingsViewForNet?.grandTotal || 0,
        endYm: resolvedEndYm,
        periodMonths,
      });
    }
    return buildLeadSourceWindowView({
      items: metricDataset.items,
      excludedItems: metricDataset.excludedItems,
      configuredSources: data.configuredSources || [],
      endYm: resolvedEndYm,
      periodMonths,
    });
  }, [data, metric, metricDataset, bookingsViewForNet?.grandTotal, resolvedEndYm, periodMonths]);

  const handleToggleIgnoreItem = useCallback(
    async (item, shouldIgnore) => {
      const payload = item?.isAdjustment && item?.adjustmentId
        ? {
            action: "toggle_ignore_adjustment",
            adjustmentId: item.adjustmentId,
            isIgnored: Boolean(shouldIgnore),
          }
        : {
            action: "set_job_exclude",
            jobId: item?.jobId,
            exclude: Boolean(shouldIgnore),
          };
      const res = await fetch("/api/portal/booking-adjustments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(workspaceCtx || {}),
          clientName: workspaceCtx?.clientName || clientName || "",
          ...payload,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "Could not update item.");
      }
      setPopover(null);
      if (typeof onRefresh === "function") onRefresh();
    },
    [workspaceCtx, clientName, onRefresh]
  );

  const trendsView = useMemo(() => {
    if (!data?.pipelineTrends) return null;
    return buildPipelineTrendsWindowView({
      pipelineTrends: data.pipelineTrends,
      breakdown: trendBreakdown,
      weighting: trendWeighting,
      weeksWindow: trendWeeks,
      plFilter: trendPlFilter,
      sourceFilter: trendSourceFilter,
    });
  }, [data?.pipelineTrends, trendBreakdown, trendWeighting, trendWeeks, trendPlFilter, trendSourceFilter]);

  // Clear popovers when controls change
  useEffect(() => {
    setPopover(null);
    setTrendPopover(null);
    setHoverTooltip(null);
  }, [metric, periodMonths, resolvedEndYm, trendBreakdown, trendWeighting, trendWeeks, trendPlFilter, trendSourceFilter]);

  const openMonthSourcePopover = useCallback(
    (monthYm, sourceKey, targetRect) => {
      if (!viewData) return;
      const srcObj = viewData.activeSources.find((s) => s.key === sourceKey);
      const pairKey = `${monthYm}::${sourceKey}`;
      const items = viewData.jobsByMonthAndSource[pairKey] || [];
      setHoverTooltip(null);
      setPopover({
        kind: "month_source",
        monthYm,
        sourceKey,
        color: srcObj?.color || null,
        title: `${metricLabel} · ${formatLongMonthYm(monthYm)} — ${srcObj?.displayLabel || sourceKey}`,
        subtitle: `${periodMonths === 1 ? "1 month" : `${periodMonths}m ending ${formatLongMonthYm(resolvedEndYm)}`} · ${amountLabel.toLowerCase()} focus`,
        items,
        targetRect,
      });
    },
    [viewData, metricLabel, periodMonths, resolvedEndYm, amountLabel]
  );

  const openMonthPopover = useCallback(
    (monthYm, targetRect) => {
      if (!viewData) return;
      const items = viewData.jobsByMonth[monthYm] || [];
      setHoverTooltip(null);
      setPopover({
        kind: "month",
        monthYm,
        sourceKey: null,
        color: null,
        title: `${metricLabel} · ${formatLongMonthYm(monthYm)}`,
        subtitle:
          metric === "reductions"
            ? `All reduction reasons in ${formatLongMonthYm(monthYm)}`
            : `All lead sources in ${formatLongMonthYm(monthYm)}`,
        items,
        targetRect,
      });
    },
    [viewData, metricLabel, metric]
  );

  const openSourcePopover = useCallback(
    (sourceKey, targetRect) => {
      if (!viewData) return;
      const srcObj = viewData.activeSources.find((s) => s.key === sourceKey);
      const items = viewData.jobsBySource[sourceKey] || [];
      setHoverTooltip(null);
      setPopover({
        kind: "source",
        monthYm: null,
        sourceKey,
        color: srcObj?.color || null,
        title: `${metricLabel} · ${srcObj?.displayLabel || sourceKey}`,
        subtitle: periodMonths === 1
          ? formatLongMonthYm(resolvedEndYm)
          : `${periodMonths} months ending ${formatLongMonthYm(resolvedEndYm)}`,
        items,
        targetRect,
      });
    },
    [viewData, metricLabel, periodMonths, resolvedEndYm]
  );

  const openTrendPointPopover = useCallback(
    (point, priorPoint, targetRect) => {
      if (!point) return;
      setHoverTooltip(null);
      setTrendPopover({
        point,
        priorPoint: priorPoint || null,
        color: point.isLiveCurrent ? "#1d4ed8" : "#0047AB",
        title: point.isLiveCurrent ? "Current open pipeline" : `Open pipeline · Week of ${point.label}`,
        subtitle: priorPoint
          ? `Includes deal-level movement vs ${priorPoint.label}`
          : "All active pipeline deals in snapshot",
        items: point.items || [],
        initialTab: "deals",
        targetRect,
      });
    },
    []
  );

  const openTrendSegmentPopover = useCallback(
    (point, priorPoint, catKey, catLabel, catColor, targetRect) => {
      if (!point || !trendsView) return;
      const bd = trendsView.breakdown;
      const filtered = (point.items || []).filter((it) => {
        if (bd === "productLine") return (it.productLineKey || NO_PRODUCT_LINE_KEY) === catKey;
        if (bd === "leadSource") return (it.leadSourceKey || NO_LEAD_SOURCE_KEY) === catKey;
        if (bd === "likelihood") return classifyLikelihoodBandKey(it.likelihoodPct) === catKey;
        if (bd === "jobType") return (it.isRetainer || it.jobType === "Retainer" ? "Retainer" : "Project") === catKey;
        return true;
      });
      setHoverTooltip(null);
      setTrendPopover({
        point,
        priorPoint: priorPoint || null,
        color: catColor || null,
        title: `${point.isLiveCurrent ? "Current" : `Week of ${point.label}`} — ${catLabel}`,
        subtitle: `Filtered to ${catLabel} (${filtered.length} ${filtered.length === 1 ? "deal" : "deals"})`,
        items: filtered,
        initialTab: "deals",
        targetRect,
      });
    },
    [trendsView]
  );

  const handleExportSummaryCsv = () => {
    if (metric === "trends") {
      if (!trendsView || (trendsView.points || []).length === 0) return;
      const cats = trendsView.breakdown !== "total" ? (trendsView.activeCategories || []) : [];
      const headers = [
        "Week",
        "Type",
        "Deals",
        `Weighted ${amountLabel.toLowerCase()}`,
        `Unweighted ${amountLabel.toLowerCase()}`,
        "Avg likelihood %",
        ...cats.map((c) => `${c.label} (${trendsView.weighting})`),
      ];
      const rows = [headers];
      for (const pt of trendsView.points) {
        const segMap = new Map((pt.segments || []).map((s) => [s.key, s.value]));
        rows.push([
          pt.isLiveCurrent ? `Current (${pt.weekStartDate})` : pt.weekStartDate,
          pt.isLiveCurrent ? "Live" : "Weekly snapshot",
          pt.dealCount,
          pt.weightedTotal,
          pt.unweightedTotal,
          `${pt.avgLikelihoodPct.toFixed(1)}%`,
          ...cats.map((c) => segMap.get(c.key) || 0),
        ]);
      }
      downloadCsv(`Pulse_pipeline_over_time_${trendsView.breakdown}.csv`, rows);
      return;
    }

    if (!viewData) return;
    const isRed = metric === "reductions";
    const signMult = isRed ? -1 : 1;
    const headers = [
      isRed ? "Reason" : "Lead source",
      ...viewData.months.map((m) => m.label),
      "Total",
      "Share %",
      isRed ? "Reductions" : "Jobs",
    ];
    const rows = [headers];
    for (const s of viewData.activeSources) {
      rows.push([
        s.displayLabel,
        ...s.values.map((v) => Math.round(v * signMult * 100) / 100),
        Math.round(s.total * signMult * 100) / 100,
        `${s.sharePct.toFixed(1)}%`,
        s.jobCount,
      ]);
    }
    rows.push([
      "Total",
      ...viewData.months.map((m) => Math.round(m.total * signMult * 100) / 100),
      Math.round(viewData.grandTotal * signMult * 100) / 100,
      "100.0%",
      viewData.totalJobCount,
    ]);
    downloadCsv(`Pulse_${metric}_${periodMonths}m_ending_${resolvedEndYm}.csv`, rows);
  };

  if (isLoading && !data) {
    return <PerformanceSkeleton isYtd={false} />;
  }

  if (error && !data) {
    return (
      <PortalErrorCard
        title="Unable to load bookings & pipeline analysis"
        error={error}
        onRetry={onRefresh}
        isAdmin={isAdmin}
      />
    );
  }

  const canDownloadCsv =
    metric === "trends"
      ? Boolean(trendsView && (trendsView.points || []).length > 0)
      : Boolean(viewData && viewData.activeSources.length > 0);
  const effectiveChartView =
    !hasExplicitChartChoice && isMobileViewport && chartView === "both"
      ? "monthly"
      : chartView;
  const fmtMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);
  const showMonthly = effectiveChartView === "monthly" || effectiveChartView === "both";
  const showBySource = effectiveChartView === "source" || effectiveChartView === "both";
  const selectStyle = {
    padding: "5px 10px",
    borderRadius: "6px",
    border: "1px solid #cbd5e1",
    fontSize: "var(--pma-text-sm, 12.5px)",
    color: "#1e293b",
    background: "#ffffff",
    cursor: "pointer",
    outline: "none",
    fontWeight: 600,
    fontFamily: "var(--font-pulse-sans)",
  };

  return (
    <div style={{ width: "100%", maxWidth: "100%", minWidth: 0, display: "flex", flexDirection: "column", gap: "0.85rem", padding: "0.25rem 0 2rem 0", fontFamily: "var(--font-pulse-sans)" }}>
      {/* Action Bar Header */}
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
          <h2 style={{ fontSize: "1.4rem", fontWeight: 700, color: "#0047AB", margin: 0, fontFamily: "var(--font-pulse-sans)" }}>
            Bookings &amp; pipeline
          </h2>

          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            {typeof onRefresh === "function" && (
              <button
                type="button"
                className="refresh-btn no-click-spinner"
                onClick={onRefresh}
                disabled={isLoading}
                title="Refresh data"
                style={{
                  background: "transparent",
                  border: "none",
                  cursor: isLoading ? "wait" : "pointer",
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
            )}

            <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
              <button
                type="button"
                onClick={handleExportSummaryCsv}
                disabled={!canDownloadCsv}
                title="Download CSV"
                style={{
                  background: "transparent",
                  border: "none",
                  cursor: !canDownloadCsv ? "default" : "pointer",
                  padding: "6px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#0047AB",
                  borderRadius: "50%",
                  opacity: !canDownloadCsv ? 0.45 : 1,
                }}
              >
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
              </button>
            </span>
            <PortalHeaderMobileOverflow onDownloadCsv={handleExportSummaryCsv} csvDisabled={!canDownloadCsv} />
          </div>
        </div>
      </div>

      {/* KPI Cards Strip */}
      {showKpis && (metric === "trends" && trendsView ? (
        <PipelineTrendsKpiStrip
          trendsView={trendsView}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
        />
      ) : metric === "reductions" && viewData ? (
        <ReductionsKpiStrip
          viewData={viewData}
          periodMonths={periodMonths}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
        />
      ) : viewData ? (
        <div className="portal-kpi-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "12px" }}>
          <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              Total {metric === "pipeline" ? "pipeline additions" : "bookings"}
            </div>
            <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0047AB", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {fmtMoney(viewData.grandTotal)}
            </div>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {viewData.totalJobCount} {viewData.totalJobCount === 1 ? "job" : "jobs"}
            </div>
          </div>

          <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              Monthly average
            </div>
            <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {fmtMoney(viewData.monthlyAverage)}
            </div>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              Across {periodMonths} {periodMonths === 1 ? "month" : "months"}
            </div>
          </div>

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
              title={viewData.topSource?.displayLabel || ""}
            >
              {viewData.topSource ? viewData.topSource.displayLabel : "—"}
            </div>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {viewData.topSource
                ? `${fmtMoney(viewData.topSource.total)} (${viewData.topSource.sharePct.toFixed(1)}%)`
                : "No activity in period"}
            </div>
          </div>

          <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              Active lead sources
            </div>
            <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {viewData.activeSources.length}
            </div>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              Click any bar, slice, or label for breakdown
            </div>
          </div>
        </div>
      ) : null)}

      {/* Metric Toggle + Mode-Specific Controls (under KPI cards) */}
      <div
        className="portal-subbar-row ls-controls-row"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "8px 10px",
          width: "100%",
        }}
      >
        <div className="ls-ctrl-left-group" style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px 10px" }}>
          {metric === "trends" ? (
            <select
              className="ls-ctrl-period"
              aria-label="Weeks window"
              value={trendWeeks}
              onChange={(e) => setTrendWeeks(Number(e.target.value))}
              style={selectStyle}
            >
              {TREND_WEEKS_OPTIONS.map((w) => (
                <option key={w} value={w}>
                  {w === 0 ? "All history" : `Last ${w} weeks`}
                </option>
              ))}
            </select>
          ) : (
            <select
              id="ls-period-select"
              className="ls-ctrl-period"
              aria-label="Period"
              value={periodMonths}
              onChange={(e) => setPeriodMonths(Number(e.target.value))}
              style={selectStyle}
            >
              {PERIOD_OPTIONS.map((p) => (
                <option key={p} value={p}>
                  {p === 1 ? "1 month" : `Last ${p} months`}
                </option>
              ))}
            </select>
          )}

          <div className="ls-ctrl-metric" style={{ display: "inline-flex", background: "#f1f5f9", borderRadius: "6px", padding: "2px" }}>
            {[
              { id: "bookings", label: "Bookings" },
              ...(hasAnyReductions ? [{ id: "reductions", label: "Reductions" }] : []),
              { id: "pipeline", label: "Pipeline additions" },
              { id: "trends", label: "Pipeline over time" },
            ].map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setMetric(opt.id)}
                style={{
                  padding: "4px 10px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  border: "none",
                  borderRadius: "4px",
                  cursor: "pointer",
                  background: metric === opt.id ? "#0047AB" : "transparent",
                  color: metric === opt.id ? "#ffffff" : "#64748b",
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {metric === "trends" && (
            <div className="ls-ctrl-trend-sub" style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px 10px" }}>
              <div style={{ display: "inline-flex", background: "#f1f5f9", borderRadius: "6px", padding: "2px", flexWrap: "wrap" }}>
                {[
                  { id: "total", label: "Total" },
                  ...(trendsView?.hasProductLines ? [{ id: "productLine", label: "By product line" }] : []),
                  { id: "leadSource", label: "By lead source" },
                  { id: "likelihood", label: "By likelihood" },
                  { id: "jobType", label: "By type" },
                ].map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setTrendBreakdown(opt.id)}
                    style={{
                      padding: "4px 10px",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      border: "none",
                      borderRadius: "4px",
                      cursor: "pointer",
                      background: trendBreakdown === opt.id ? "#0047AB" : "transparent",
                      color: trendBreakdown === opt.id ? "#ffffff" : "#64748b",
                      fontFamily: "var(--font-pulse-sans)",
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {trendBreakdown !== "total" && (
                <div style={{ display: "inline-flex", background: "#f1f5f9", borderRadius: "6px", padding: "2px" }}>
                  {[
                    { id: "weighted", label: "Weighted" },
                    { id: "unweighted", label: "Unweighted" },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setTrendWeighting(opt.id)}
                      style={{
                        padding: "4px 10px",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        border: "none",
                        borderRadius: "4px",
                        cursor: "pointer",
                        background: trendWeighting === opt.id ? "#0047AB" : "transparent",
                        color: trendWeighting === opt.id ? "#ffffff" : "#64748b",
                        fontFamily: "var(--font-pulse-sans)",
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}

              {trendsView?.hasProductLines && (trendsView.availableProductLines || []).length > 0 && (
                <select
                  aria-label="Filter by product line"
                  value={trendPlFilter}
                  onChange={(e) => setTrendPlFilter(e.target.value)}
                  style={selectStyle}
                >
                  <option value="all">All product lines</option>
                  {trendsView.availableProductLines.map((pl) => (
                    <option key={pl.key} value={pl.key}>
                      {pl.label}
                    </option>
                  ))}
                </select>
              )}

              {(trendsView?.availableLeadSources || []).length > 0 && (
                <select
                  aria-label="Filter by lead source"
                  value={trendSourceFilter}
                  onChange={(e) => setTrendSourceFilter(e.target.value)}
                  style={selectStyle}
                >
                  <option value="all">All lead sources</option>
                  {trendsView.availableLeadSources.map((ls) => (
                    <option key={ls.key} value={ls.key}>
                      {ls.label}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}
        </div>

        {metric !== "trends" && (
          <div className="ls-ctrl-right-group" style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px 10px" }}>
            <div className="ls-ctrl-upto" style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
              <label
                htmlFor="ls-end-month-select"
                style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#475569", whiteSpace: "nowrap" }}
              >
                Up to:
              </label>
              <div style={{ display: "inline-flex", alignItems: "center", gap: "3px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "2px 4px" }}>
                <button
                  type="button"
                  disabled={!canGoOlder}
                  onClick={() => canGoOlder && setSelectedEndYm(availableEndMonths[endMonthIndex + 1].ym)}
                  aria-label="Previous ending month"
                  title="Previous ending month"
                  style={{
                    width: "26px",
                    height: "26px",
                    border: "none",
                    borderRadius: "4px",
                    background: "transparent",
                    color: canGoOlder ? "#0047AB" : "#94a3b8",
                    cursor: canGoOlder ? "pointer" : "default",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="15 18 9 12 15 6" />
                  </svg>
                </button>
                <select
                  id="ls-end-month-select"
                  aria-label="Ending month"
                  value={resolvedEndYm}
                  onChange={(e) => setSelectedEndYm(e.target.value)}
                  style={{
                    border: "none",
                    background: "transparent",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 700,
                    color: "#0047AB",
                    padding: "2px 4px",
                    cursor: "pointer",
                    outline: "none",
                    fontFamily: "var(--font-pulse-sans)",
                  }}
                >
                  {availableEndMonths.map((m) => (
                    <option key={m.ym} value={m.ym}>
                      {m.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={!canGoNewer}
                  onClick={() => canGoNewer && setSelectedEndYm(availableEndMonths[endMonthIndex - 1].ym)}
                  aria-label="Next ending month"
                  title="Next ending month"
                  style={{
                    width: "26px",
                    height: "26px",
                    border: "none",
                    borderRadius: "4px",
                    background: "transparent",
                    color: canGoNewer ? "#0047AB" : "#94a3b8",
                    cursor: canGoNewer ? "pointer" : "default",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                </button>
              </div>
            </div>

            <div className="ls-ctrl-chartview" style={{ display: "inline-flex", background: "#f1f5f9", borderRadius: "6px", padding: "2px" }}>
              {[
                { id: "both", label: "Both" },
                { id: "monthly", label: "Per month" },
                { id: "source", label: metric === "reductions" ? "By type" : "By source" },
              ].map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    setHasExplicitChartChoice(true);
                    setChartView(opt.id);
                  }}
                  style={{
                    padding: "4px 10px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    border: "none",
                    borderRadius: "4px",
                    cursor: "pointer",
                    background: effectiveChartView === opt.id ? "#0047AB" : "transparent",
                    color: effectiveChartView === opt.id ? "#ffffff" : "#64748b",
                    fontFamily: "var(--font-pulse-sans)",
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {canManageExclusions && (viewData?.excludedCount || 0) > 0 && (
              <button
                type="button"
                onClick={() => setExcludedModalOpen(true)}
                style={{
                  background: "transparent",
                  border: "none",
                  padding: "2px 6px",
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontWeight: 600,
                  color: "#64748b",
                  cursor: "pointer",
                  textDecoration: "underline",
                  textUnderlineOffset: "2px",
                }}
              >
                {viewData.excludedCount} excluded
              </button>
            )}
          </div>
        )}
      </div>

      {metric === "trends" && trendsView ? (
        <>
          {(trendsView.points || []).length === 0 ? (
            <div
              style={{
                background: "#ffffff",
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "3rem 1.5rem",
                textAlign: "center",
                color: "#64748b",
                boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
              }}
            >
              <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#1e293b", marginBottom: "6px" }}>
                No open pipeline deals recorded
              </div>
              <div style={{ fontSize: "var(--pma-text-base, 13px)" }}>
                Add open pipeline deals or adjust the active filters to see weekly trends.
              </div>
            </div>
          ) : (
            <>
              <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 16px", boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)", minWidth: 0, maxWidth: "100%", overflow: "hidden" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: "6px", gap: "8px", flexWrap: "wrap" }}>
                  <h3 style={{ margin: 0, fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0f172a" }}>
                    {trendBreakdown === "total"
                      ? `Open pipeline over time (weighted vs unweighted ${amountLabel.toLowerCase()})`
                      : `Open pipeline over time (${trendWeighting})`}
                  </h3>
                  <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                    Click any week or segment to inspect deals and week-on-week movement
                  </span>
                </div>
                <PipelineTrendsMainChart
                  trendsView={trendsView}
                  amountLabel={amountLabel}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  hoveredCategoryKey={trendHoveredCat}
                  onHoverCategory={setTrendHoveredCat}
                  onHoverTooltip={setHoverTooltip}
                  onLeaveHover={() => setHoverTooltip(null)}
                  onClickPoint={openTrendPointPopover}
                  onClickSegment={openTrendSegmentPopover}
                />
              </div>

              <PipelineTrendsBreakdownTable
                trendsView={trendsView}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                hoveredCategoryKey={trendHoveredCat}
                onHoverCategory={setTrendHoveredCat}
                onClickCategory={openTrendSegmentPopover}
              />
            </>
          )}
        </>
      ) : (
        <>
      {/* Charts Area */}
      {viewData && viewData.activeSources.length === 0 ? (
        <div
          style={{
            background: "#ffffff",
            border: "1px solid #e2e8f0",
            borderRadius: "8px",
            padding: "3rem 1.5rem",
            textAlign: "center",
            color: "#64748b",
            boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
          }}
        >
          <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#1e293b", marginBottom: "6px" }}>
            No {metric === "pipeline" ? "pipeline additions" : metric === "reductions" ? "reductions" : "bookings"} recorded for this period
          </div>
          <div style={{ fontSize: "var(--pma-text-base, 13px)" }}>
            Try selecting a wider period or a different ending month.
          </div>
        </div>
      ) : viewData && (
        <div
          className="ls-charts-grid"
          style={{
            display: "grid",
            gridTemplateColumns:
              effectiveChartView === "both" && !isMobileViewport
                ? "repeat(auto-fit, minmax(min(100%, 480px), 1fr))"
                : "minmax(0, 1fr)",
            gap: "14px",
            alignItems: "start",
            width: "100%",
            maxWidth: "100%",
            minWidth: 0,
          }}
        >
          {showMonthly && (
            <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 16px", boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)", minWidth: 0, maxWidth: "100%", overflow: "hidden" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: "6px", gap: "8px", flexWrap: "wrap" }}>
                <h3 style={{ margin: 0, fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0f172a" }}>
                  {metricLabel} per month
                </h3>
                <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                  Click a bar segment for source detail, or a month total for all jobs
                </span>
              </div>
              <StackedMonthlyChart
                viewData={viewData}
                metricLabel={metricLabel}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                isSolo={effectiveChartView === "monthly"}
                hoveredSourceKey={hoveredSourceKey}
                onHoverSource={setHoveredSourceKey}
                onHoverTooltip={setHoverTooltip}
                onLeaveHover={() => setHoverTooltip(null)}
                onClickSegment={openMonthSourcePopover}
                onClickMonth={openMonthPopover}
                onClickSource={openSourcePopover}
              />
            </div>
          )}

          {showBySource && (
            <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 16px", boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)", minWidth: 0, maxWidth: "100%", overflow: "hidden" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: "6px", gap: "8px", flexWrap: "wrap" }}>
                <h3 style={{ margin: 0, fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0f172a" }}>
                  {metric === "reductions" ? "Reductions by type" : `${metricLabel} by source`}
                </h3>
                <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                  {isMobileViewport ? "Tap any slice or source row for jobs" : "Click any slice, label, or source row for jobs"}
                </span>
              </div>
              <SourcePieChart
                viewData={viewData}
                metricLabel={metricLabel}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                isSolo={effectiveChartView === "source"}
                hoveredSourceKey={hoveredSourceKey}
                onHoverSource={setHoveredSourceKey}
                onHoverTooltip={setHoverTooltip}
                onLeaveHover={() => setHoverTooltip(null)}
                onClickSource={openSourcePopover}
              />
            </div>
          )}
        </div>
      )}
        </>
      )}

      {/* Hover Tooltip */}
      {hoverTooltip && typeof document !== "undefined" && createPortal(
        <div
          style={{
            position: "fixed",
            left: `${Math.min(window.innerWidth - 260, Math.max(12, hoverTooltip.x + 14))}px`,
            top: `${Math.min(window.innerHeight - 160, Math.max(12, hoverTooltip.y + 14))}px`,
            minWidth: "210px",
            maxWidth: "280px",
            background: "rgba(15, 23, 42, 0.96)",
            color: "#ffffff",
            borderRadius: "8px",
            padding: "10px 12px",
            boxShadow: "0 10px 24px rgba(0, 0, 0, 0.25)",
            pointerEvents: "none",
            zIndex: 10030,
            fontFamily: "var(--font-pulse-sans)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "6px" }}>
            {hoverTooltip.color && (
              <span style={{ width: "8px", height: "8px", borderRadius: "2px", background: hoverTooltip.color, flexShrink: 0 }} />
            )}
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700 }}>{hoverTooltip.title}</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
            {(hoverTooltip.rows || []).map((r, i) => (
              <div key={i} style={{ display: "flex", justifyContent: "space-between", gap: "12px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                <span style={{ color: "#cbd5e1", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.label}</span>
                <span style={{ fontWeight: 700, whiteSpace: "nowrap" }}>{r.value}</span>
              </div>
            ))}
          </div>
          {hoverTooltip.hint && (
            <div style={{ marginTop: "6px", paddingTop: "5px", borderTop: "1px solid rgba(255,255,255,0.14)", fontSize: "var(--pma-text-2xs, 10.5px)", color: "#93c5fd" }}>
              {hoverTooltip.hint}
            </div>
          )}
        </div>,
        document.body
      )}

      {/* Click Breakdown Table Popover */}
      <BreakdownTablePopover
        popover={popover}
        metric={metric}
        amountLabel={amountLabel}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        activeSources={viewData?.activeSources || []}
        canManageExclusions={canManageExclusions}
        onIgnoreItem={(it) => handleToggleIgnoreItem(it, true)}
        onShowFullMonth={(monthYm) => openMonthPopover(monthYm, popover?.targetRect)}
        onClose={() => setPopover(null)}
      />

      {canManageExclusions && (
        <ExcludedBookingsModal
          isOpen={excludedModalOpen}
          title={`Excluded ${metric === "pipeline" ? "pipeline additions" : metric === "reductions" ? "reductions" : "bookings"}`}
          items={viewData?.excludedJobsInWindow || []}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          isReductions={metric === "reductions"}
          onRestoreItem={(it) => handleToggleIgnoreItem(it, false)}
          onClose={() => setExcludedModalOpen(false)}
        />
      )}

      <PipelineTrendsWeekPopover
        popover={trendPopover}
        hasProductLines={Boolean(trendsView?.hasProductLines)}
        confirmedMatchers={data?.pipelineTrends?.confirmedDealMatchers || null}
        weighting={trendWeighting}
        amountLabel={amountLabel}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        onClose={() => setTrendPopover(null)}
      />

      <style jsx>{`
        @media (max-width: 768px) {
          .portal-kpi-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
            gap: 8px !important;
          }
        }
        @media (max-width: 640px) {
          .portal-title-row h2 {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
          }
          .ls-controls-row {
            gap: 8px !important;
          }
          .ls-ctrl-left-group,
          .ls-ctrl-right-group {
            display: contents !important;
          }
          .ls-charts-grid {
            grid-template-columns: minmax(0, 1fr) !important;
          }
          .ls-ctrl-period {
            order: 1;
            max-width: 100%;
          }
          .ls-ctrl-upto {
            order: 2;
            margin-left: auto;
            max-width: 100%;
          }
          .ls-ctrl-metric {
            order: 3;
            width: 100%;
            max-width: 100%;
            display: flex !important;
          }
          .ls-ctrl-metric button {
            flex: 1 1 0%;
            min-width: 0;
            padding: 5px 4px !important;
            font-size: 11.5px !important;
            text-align: center;
            white-space: normal;
            line-height: 1.2;
          }
          .ls-ctrl-chartview {
            order: 4;
            width: 100%;
            max-width: 100%;
            display: flex !important;
          }
          .ls-ctrl-chartview button {
            flex: 1 1 0%;
            min-width: 0;
            padding: 5px 6px !important;
            font-size: 11.5px !important;
            text-align: center;
          }
          .ls-ctrl-trend-sub {
            order: 5;
            width: 100%;
          }
        }
        @media (max-width: 479px) {
          .portal-kpi-grid {
            grid-template-columns: 1fr !important;
          }
        }
      `}</style>
    </div>
  );
}
