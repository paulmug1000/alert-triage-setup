import React, { useState, useMemo, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { PerformanceSkeleton } from "../Skeleton";
import PortalErrorCard from "./PortalErrorCard";
import {
  formatMoney as universalFormatMoney,
  getCurrencySymbol,
  getThousandsSeparator,
} from "../../services/deepDiveHelper";
import { downloadCsv } from "../../utils/helpers";
import {
  NO_LEAD_SOURCE_KEY,
  NO_LEAD_SOURCE_LABEL,
  PERIOD_OPTIONS,
  buildAvailableEndMonths,
  buildLeadSourceWindowView,
  formatLongMonthYm,
  getLondonLastCompletedYm,
  normalizeLeadSourceLabel,
} from "../../utils/leadSourceAnalysisMath";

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

function wrapLines(text, maxChars = 24, maxLines = 2) {
  const clean = String(text || "").trim();
  if (!clean) return [""];
  if (clean.length <= maxChars) return [clean];
  const words = clean.split(/\s+/);
  const lines = [];
  let current = "";
  for (const w of words) {
    const cand = current ? `${current} ${w}` : w;
    if (cand.length > maxChars && current) {
      lines.push(current);
      current = w;
    } else {
      current = cand;
    }
  }
  if (current) lines.push(current);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines - 1);
    const tail = lines.slice(maxLines - 1).join(" ");
    kept.push(tail.length > maxChars ? `${tail.slice(0, Math.max(4, maxChars - 1)).trimEnd()}…` : tail);
    return kept;
  }
  return lines;
}

function truncateText(text, maxChars = 22) {
  const s = String(text || "").trim();
  if (!s || s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(4, maxChars - 1)).trimEnd()}…`;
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
  onShowFullMonth,
  onClose,
}) {
  const [mounted, setMounted] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [sortBy, setSortBy] = useState("date"); // 'date' | 'client' | 'amount'
  const [sortDir, setSortDir] = useState("desc"); // 'asc' | 'desc'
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

  useEffect(() => {
    if (!popover) return undefined;
    openWidthRef.current = window.innerWidth;
    const onKeyDown = (e) => {
      if (e.key === "Escape") onClose();
    };
    const onResize = () => {
      if (Math.abs(window.innerWidth - openWidthRef.current) > 40) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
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
    const q = searchTerm.trim().toLowerCase();
    const filtered = raw.filter((item) => {
      if (popover?.kind === "month" && sourceFilter !== "all" && item.leadSourceKey !== sourceFilter) {
        return false;
      }
      if (!q) return true;
      return (
        String(item.customerName || "").toLowerCase().includes(q) ||
        String(item.jobName || "").toLowerCase().includes(q) ||
        String(item.leadSourceLabel || item.leadSourceRaw || "").toLowerCase().includes(q) ||
        String(item.dateDisplay || "").toLowerCase().includes(q)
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
  }, [popover, searchTerm, sourceFilter, sortBy, sortDir]);

  const filteredTotal = useMemo(
    () => filteredAndSortedItems.reduce((sum, it) => sum + (Number(it.amount) || 0), 0),
    [filteredAndSortedItems]
  );

  if (!mounted || !popover) return null;

  const fmtMoney = (v, decimals = 0) => universalFormatMoney(v, decimals, currencySymbol, thousandsSeparator);
  const dateHeaderLabel = metric === "pipeline" ? "Date added to pipeline" : "Date confirmed";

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
    const headers = showLeadSourceCol
      ? [dateHeaderLabel, "Client name", "Job name", "Type", "Lead source", amountLabel, "Start date", "End date"]
      : [dateHeaderLabel, "Client name", "Job name", "Type", amountLabel, "Start date", "End date"];
    const rows = [headers];
    for (const it of filteredAndSortedItems) {
      const base = [
        it.dateDisplay || it.dateIso || "",
        it.customerName || "",
        it.jobName || "",
        it.jobType || "",
      ];
      if (showLeadSourceCol) {
        base.push(it.leadSourceLabel || it.leadSourceRaw || NO_LEAD_SOURCE_LABEL);
      }
      base.push(
        Math.round((Number(it.amount) || 0) * 100) / 100,
        it.startDateDisplay || "",
        it.endDateDisplay || ""
      );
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
            }
            .ls-popover-box {
              position: relative !important;
              top: auto !important;
              bottom: auto !important;
              left: auto !important;
              width: 100% !important;
              max-width: 100% !important;
              max-height: 86vh !important;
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
              <span style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                {popover.title}
              </span>
              <span
                style={{
                  fontSize: "11.5px",
                  fontWeight: 600,
                  color: "#475569",
                  background: "#e2e8f0",
                  padding: "2px 8px",
                  borderRadius: "999px",
                }}
              >
                {filteredAndSortedItems.length} {filteredAndSortedItems.length === 1 ? "job" : "jobs"}
              </span>
              <span
                style={{
                  fontSize: "12.5px",
                  fontWeight: 700,
                  color: "#0047AB",
                  background: "#eff6ff",
                  border: "1px solid #bfdbfe",
                  padding: "2px 9px",
                  borderRadius: "999px",
                }}
              >
                {fmtMoney(filteredTotal)}
              </span>
            </div>
            {popover.subtitle && (
              <div style={{ fontSize: "12px", color: "#64748b", marginTop: "3px" }}>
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
                  fontSize: "12px",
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
                fontSize: "12px",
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
                fontSize: "14px",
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
                  fontSize: "12.5px",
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
                  fontSize: "12.5px",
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
            <div style={{ padding: "28px 16px", textAlign: "center", color: "#64748b", fontSize: "13px" }}>
              No matching jobs found.
            </div>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12.5px" }}>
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
                      Lead source
                    </th>
                  )}
                  <th
                    onClick={() => handleSort("amount")}
                    style={{ padding: "9px 12px", textAlign: "right", fontWeight: 700, color: "#334155", whiteSpace: "nowrap", cursor: "pointer", userSelect: "none" }}
                  >
                    {amountLabel}
                    {renderSortArrow("amount")}
                  </th>
                  <th style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, color: "#334155", whiteSpace: "nowrap" }}>
                    Start date
                  </th>
                  <th style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, color: "#334155", whiteSpace: "nowrap" }}>
                    End date
                  </th>
                </tr>
              </thead>
              <tbody>
                {filteredAndSortedItems.map((it) => {
                  const showRetainerNote =
                    it.isRetainer &&
                    it.monthlyAmount !== null &&
                    it.bookedMonths !== null &&
                    (it.bookedMonths !== 1 || it.isNoEndDate);
                  const rowColor = sourceColorByKey.get(it.leadSourceKey);
                  return (
                    <tr key={it.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                      <td style={{ padding: "8px 12px", color: "#334155", whiteSpace: "nowrap", verticalAlign: "top" }}>
                        {it.dateDisplay || "—"}
                      </td>
                      <td style={{ padding: "8px 12px", color: "#0f172a", fontWeight: 600, verticalAlign: "top" }}>
                        {it.customerName || "—"}
                      </td>
                      <td style={{ padding: "8px 12px", color: "#334155", verticalAlign: "top" }}>
                        <span>{it.jobName || "—"}</span>
                        {it.isRetainer && (
                          <span
                            style={{
                              display: "inline-block",
                              marginLeft: "6px",
                              padding: "1px 6px",
                              fontSize: "10.5px",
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
                      </td>
                      {showLeadSourceCol && (
                        <td
                          style={{ padding: "8px 12px", color: "#334155", verticalAlign: "top" }}
                          title={
                            (it.leadSourceKey || NO_LEAD_SOURCE_KEY) === NO_LEAD_SOURCE_KEY && it.leadSourceRaw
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
                            <span>{it.leadSourceLabel || NO_LEAD_SOURCE_LABEL}</span>
                          </span>
                        </td>
                      )}
                      <td style={{ padding: "8px 12px", textAlign: "right", fontWeight: 700, color: "#0f172a", whiteSpace: "nowrap", verticalAlign: "top" }}>
                        <div>{fmtMoney(it.amount, 0)}</div>
                        {showRetainerNote && (
                          <div style={{ fontSize: "11px", fontWeight: 500, color: "#64748b", marginTop: "1px" }}>
                            {fmtMoney(it.monthlyAmount, 0)}/mo × {it.bookedMonths}m{it.isNoEndDate ? " (ongoing)" : ""}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: "8px 12px", color: "#475569", whiteSpace: "nowrap", verticalAlign: "top" }}>
                        {it.startDateDisplay || "—"}
                      </td>
                      <td style={{ padding: "8px 12px", color: "#475569", whiteSpace: "nowrap", verticalAlign: "top" }}>
                        {it.endDateDisplay || "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr style={{ background: "#f8fafc", borderTop: "2px solid #cbd5e1", position: "sticky", bottom: 0 }}>
                  <td colSpan={showLeadSourceCol ? 4 : 3} style={{ padding: "9px 12px", fontWeight: 700, color: "#0f172a" }}>
                    Total ({filteredAndSortedItems.length} {filteredAndSortedItems.length === 1 ? "job" : "jobs"})
                  </td>
                  <td style={{ padding: "9px 12px", textAlign: "right", fontWeight: 800, color: "#0047AB", whiteSpace: "nowrap" }}>
                    {fmtMoney(filteredTotal, 0)}
                  </td>
                  <td colSpan={2} />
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

  const width = isSolo ? 1100 : 860;
  const height = isSolo ? 320 : 340;
  const padLeft = 68;
  const padRight = 22;
  const padTop = 26;
  const padBottom = isSolo ? 46 : 48;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const yForVal = (v) => padTop + plotH - ((v - scale.min) / (scale.max - scale.min || 1)) * plotH;
  const slotW = plotW / Math.max(1, months.length);
  const barW = Math.min(isSolo ? 62 : 54, Math.max(20, slotW * 0.6));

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
            minWidth: months.length > 6 ? "600px" : "320px",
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
                <text
                  x={cx}
                  y={totalTopY - 9}
                  textAnchor="middle"
                  fontSize="11.5"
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
                  {fmtMoney(m.total || 0)}
                </text>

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
                  {parts.length === 2 && parts[1].length === 4 ? (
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
      {activeSources.length > 0 && (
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
                  fontSize: "11px",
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

const PIE_WIDTH = 740;
const PIE_HEIGHT = 330;
const PIE_CX = PIE_WIDTH / 2;
const PIE_CY = PIE_HEIGHT / 2;
const PIE_RADIUS = 122;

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
  const fmtMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);

  const width = PIE_WIDTH;
  const cx = PIE_CX;
  const cy = PIE_CY;
  const radius = PIE_RADIUS;

  const slices = useMemo(() => {
    let angle = -Math.PI / 2;
    return pieItems.map((it) => {
      const frac = grandTotal > 0 ? it.value / grandTotal : 0;
      const sweep = frac * Math.PI * 2;
      const startAngle = angle;
      const endAngle = angle + sweep;
      const midAngle = (startAngle + endAngle) / 2;
      angle = endAngle;
      return { ...it, frac, startAngle, endAngle, midAngle };
    });
  }, [pieItems, grandTotal]);

  const callouts = useMemo(() => {
    const left = [];
    const right = [];
    const step = 34;
    const minY = 24;
    const maxY = PIE_HEIGHT - 24;
    const maxPerSide = Math.max(1, Math.floor((maxY - minY) / step) + 1);

    for (const s of slices) {
      const cosM = Math.cos(s.midAngle);
      const sinM = Math.sin(s.midAngle);
      const anchorX = PIE_CX + PIE_RADIUS * 0.86 * cosM;
      const anchorY = PIE_CY + PIE_RADIUS * 0.86 * sinM;
      const item = { ...s, anchorX, anchorY, targetY: Math.max(minY, Math.min(maxY, anchorY)) };
      if (cosM >= 0) right.push(item);
      else left.push(item);
    }

    const layoutSide = (raw) => {
      if (raw.length === 0) return [];
      const kept = raw.length > maxPerSide
        ? [...raw].sort((a, b) => b.value - a.value).slice(0, maxPerSide)
        : raw;
      const sorted = [...kept].sort((a, b) => a.anchorY - b.anchorY);
      for (let iter = 0; iter < 50; iter++) {
        let moved = false;
        for (let i = 1; i < sorted.length; i++) {
          const diff = sorted[i].targetY - sorted[i - 1].targetY;
          if (diff < step - 0.1) {
            const push = (step - diff) / 2;
            sorted[i - 1].targetY -= push;
            sorted[i].targetY += push;
            moved = true;
          }
        }
        if (sorted[0].targetY < minY) sorted[0].targetY = minY;
        if (sorted[sorted.length - 1].targetY > maxY) sorted[sorted.length - 1].targetY = maxY;
        if (!moved) break;
      }
      for (let i = 1; i < sorted.length; i++) {
        if (sorted[i].targetY < sorted[i - 1].targetY + step) {
          sorted[i].targetY = sorted[i - 1].targetY + step;
        }
      }
      const last = sorted.length - 1;
      if (sorted[last].targetY > maxY) sorted[last].targetY = maxY;
      for (let i = last - 1; i >= 0; i--) {
        if (sorted[i].targetY > sorted[i + 1].targetY - step) {
          sorted[i].targetY = sorted[i + 1].targetY - step;
        }
      }
      return sorted;
    };

    return {
      left: layoutSide(left),
      right: layoutSide(right),
    };
  }, [slices]);

  // Dynamically crop top/bottom viewBox padding around the pie circle + rendered callout bounds
  const tightViewBox = useMemo(() => {
    const hoverPopPad = 7;
    let contentMinY = PIE_CY - PIE_RADIUS - hoverPopPad;
    let contentMaxY = PIE_CY + PIE_RADIUS + hoverPopPad;
    for (const c of [...callouts.left, ...callouts.right]) {
      const lineCount = wrapLines(c.label, 22, 2).length;
      const calloutTop = c.targetY - 4 - (lineCount - 1) * 13 - 12;
      const calloutBottom = c.targetY + 16;
      if (calloutTop < contentMinY) contentMinY = calloutTop;
      if (calloutBottom > contentMaxY) contentMaxY = calloutBottom;
    }
    const padY = 10;
    const vbY = Math.floor(contentMinY - padY);
    const vbHeight = Math.ceil(contentMaxY - contentMinY + padY * 2);
    return `0 ${vbY} ${PIE_WIDTH} ${vbHeight}`;
  }, [callouts]);

  const sortedByValue = useMemo(
    () => [...pieItems].sort((a, b) => b.value - a.value),
    [pieItems]
  );

  const renderCallout = (c, isRight) => {
    const edgeX = isRight ? width - 16 : 16;
    const align = isRight ? "end" : "start";
    const elbowX = isRight
      ? Math.min(edgeX - 120, Math.max(c.anchorX + 18, cx + radius + 18))
      : Math.max(edgeX + 120, Math.min(c.anchorX - 18, cx - radius - 18));
    const polyPts =
      Math.abs(c.targetY - c.anchorY) < 4
        ? `${c.anchorX.toFixed(1)},${c.targetY.toFixed(1)} ${edgeX},${c.targetY.toFixed(1)}`
        : `${c.anchorX.toFixed(1)},${c.anchorY.toFixed(1)} ${elbowX.toFixed(1)},${c.targetY.toFixed(1)} ${edgeX},${c.targetY.toFixed(1)}`;
    const lines = wrapLines(c.label, 22, 2);
    const isDimmed = hoveredSourceKey && hoveredSourceKey !== c.key;

    return (
      <g
        key={`callout-${c.key}`}
        opacity={isDimmed ? 0.3 : 1}
        style={{ cursor: "pointer", transition: "opacity 0.12s ease" }}
        onMouseEnter={(e) => {
          onHoverSource(c.key);
          onHoverTooltip({
            x: e.clientX,
            y: e.clientY,
            title: c.label,
            color: c.color,
            rows: [
              { label: "Period total", value: fmtMoney(c.value) },
              { label: "Share of total", value: `${c.sharePct.toFixed(1)}%` },
              { label: "Jobs", value: String(c.jobCount) },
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
          onClickSource(c.key, getTargetRectFromEvent(e));
        }}
      >
        <polyline points={polyPts} fill="none" stroke="#94a3b8" strokeWidth="1.2" />
        <circle cx={c.anchorX} cy={c.anchorY} r="2.5" fill="#64748b" />
        {lines.map((ln, idx) => (
          <text
            key={idx}
            x={edgeX}
            y={c.targetY - 4 - (lines.length - 1 - idx) * 13}
            textAnchor={align}
            fontSize="11.5"
            fontWeight="700"
            fill="#0f172a"
            style={{ fontFamily: "var(--font-pulse-sans)" }}
          >
            {truncateText(ln, 24)}
          </text>
        ))}
        <text
          x={edgeX}
          y={c.targetY + 13}
          textAnchor={align}
          fontSize="11"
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
    <div className={isSolo ? "ls-pie-solo-layout" : undefined} style={isSolo ? undefined : { display: "flex", flexDirection: "column", gap: "12px" }}>
      <style>{`
        .ls-pie-solo-layout {
          display: flex;
          align-items: center;
          gap: 18px;
        }
        .ls-pie-solo-chart {
          flex: 1 1 0%;
          min-width: 0;
          display: flex;
          justify-content: center;
          overflow-x: auto;
        }
        .ls-pie-solo-list {
          flex: 0 0 320px;
          max-height: clamp(230px, calc(100vh - 340px), 390px);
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
          .ls-pie-solo-list {
            flex: none;
            width: 100%;
            max-height: none;
            overflow-y: visible;
            border-left: none;
            padding-left: 0;
            border-top: 1px solid #f1f5f9;
            padding-top: 10px;
            display: grid;
            grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
          }
        }
      `}</style>
      <div className={isSolo ? "ls-pie-solo-chart" : undefined} style={isSolo ? undefined : { width: "100%", overflowX: "auto" }}>
        <svg
          viewBox={tightViewBox}
          preserveAspectRatio="xMidYMid meet"
          style={{
            width: "100%",
            maxWidth: isSolo ? "740px" : undefined,
            minWidth: "420px",
            maxHeight: isSolo ? "clamp(230px, calc(100vh - 340px), 390px)" : "300px",
            height: "auto",
            display: "block",
          }}
          role="img"
          aria-label={`${metricLabel} by source pie chart`}
        >
          {slices.map((s) => {
            const isHovered = hoveredSourceKey === s.key;
            const isDimmed = hoveredSourceKey && !isHovered;
            const popDist = isHovered ? 6 : 0;
            const dx = Math.cos(s.midAngle) * popDist;
            const dy = Math.sin(s.midAngle) * popDist;
            const x1 = cx + radius * Math.cos(s.startAngle);
            const y1 = cy + radius * Math.sin(s.startAngle);
            const x2 = cx + radius * Math.cos(s.endAngle);
            const y2 = cy + radius * Math.sin(s.endAngle);
            const largeArc = s.endAngle - s.startAngle > Math.PI ? 1 : 0;
            const vx = cx + radius * 0.62 * Math.cos(s.midAngle);
            const vy = cy + radius * 0.62 * Math.sin(s.midAngle) + 4;

            return (
              <g
                key={s.key}
                transform={`translate(${dx.toFixed(2)}, ${dy.toFixed(2)})`}
                opacity={isDimmed ? 0.28 : 1}
                style={{ cursor: "pointer", transition: "opacity 0.12s ease, transform 0.15s ease" }}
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
                onMouseMove={(e) =>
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
                  })
                }
                onMouseLeave={() => {
                  onHoverSource(null);
                  onLeaveHover();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  onClickSource(s.key, getTargetRectFromEvent(e));
                }}
              >
                {s.frac >= 0.9999 ? (
                  <circle cx={cx} cy={cy} r={radius} fill={s.color} stroke="#ffffff" strokeWidth="1.5" />
                ) : (
                  <path
                    d={`M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${radius} ${radius} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`}
                    fill={s.color}
                    stroke="#ffffff"
                    strokeWidth="1.5"
                  />
                )}
                {s.frac >= 0.055 && (
                  <text
                    x={vx}
                    y={vy}
                    textAnchor="middle"
                    fontSize="11.5"
                    fontWeight="700"
                    fill="#ffffff"
                    style={{ fontFamily: "var(--font-pulse-sans)", pointerEvents: "none" }}
                  >
                    {fmtMoney(s.value)}
                  </text>
                )}
              </g>
            );
          })}

          {callouts.left.map((c) => renderCallout(c, false))}
          {callouts.right.map((c) => renderCallout(c, true))}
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
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))",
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
                  padding: "6px 9px",
                  borderRadius: "6px",
                  border: `1px solid ${isHovered ? s.color : "#e2e8f0"}`,
                  background: isHovered ? "#f8fafc" : "#ffffff",
                  cursor: "pointer",
                  textAlign: "left",
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: "7px", minWidth: 0 }}>
                  <span style={{ width: "8px", height: "8px", borderRadius: "2px", background: s.color, flexShrink: 0 }} />
                  <span
                    style={{
                      fontSize: "11.5px",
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
                <span style={{ fontSize: "11.5px", fontWeight: 700, color: "#0f172a", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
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
  currencySymbol: propCurrencySymbol,
  thousandsSeparator: propThousandsSeparator,
  isLoading,
  error,
  onRefresh,
  isAdmin = false,
}) {
  const [metric, setMetric] = useState("bookings"); // 'bookings' | 'pipeline'
  const [chartView, setChartView] = useState("both"); // 'monthly' | 'source' | 'both'
  const [periodMonths, setPeriodMonths] = useState(12);
  const [selectedEndYm, setSelectedEndYm] = useState(null);
  const [hoveredSourceKey, setHoveredSourceKey] = useState(null);
  const [hoverTooltip, setHoverTooltip] = useState(null);
  const [popover, setPopover] = useState(null);

  const currencySymbol = getCurrencySymbol(data?.currencySymbol || propCurrencySymbol);
  const thousandsSeparator = getThousandsSeparator(data?.thousandsSeparator || propThousandsSeparator);
  const amountLabel = data?.mode === "Income" ? "Income" : "Revenue";
  const metricLabel = metric === "pipeline" ? "Pipeline additions" : "Bookings";

  // Reset popover & end month override when switching clients
  useEffect(() => {
    setPopover(null);
    setSelectedEndYm(null);
    setHoverTooltip(null);
    setHoveredSourceKey(null);
  }, [clientName]);

  const metricDataset = useMemo(() => {
    if (!data) return { items: [], excludedItems: [] };
    return metric === "pipeline"
      ? (data.pipeline || { items: [], excludedItems: [] })
      : (data.bookings || { items: [], excludedItems: [] });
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

  const endMonthIndex = availableEndMonths.findIndex((m) => m.ym === resolvedEndYm);
  const canGoNewer = endMonthIndex > 0;
  const canGoOlder = endMonthIndex >= 0 && endMonthIndex < availableEndMonths.length - 1;

  const viewData = useMemo(() => {
    if (!data) return null;
    return buildLeadSourceWindowView({
      items: metricDataset.items,
      excludedItems: metricDataset.excludedItems,
      configuredSources: data.configuredSources || [],
      endYm: resolvedEndYm,
      periodMonths,
    });
  }, [data, metricDataset, resolvedEndYm, periodMonths]);

  // Clear popover when controls change
  useEffect(() => {
    setPopover(null);
    setHoverTooltip(null);
  }, [metric, periodMonths, resolvedEndYm]);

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
        subtitle: `All lead sources in ${formatLongMonthYm(monthYm)}`,
        items,
        targetRect,
      });
    },
    [viewData, metricLabel]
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

  const handleExportSummaryCsv = () => {
    if (!viewData) return;
    const headers = [
      "Lead source",
      ...viewData.months.map((m) => m.label),
      "Total",
      "Share %",
      "Jobs",
    ];
    const rows = [headers];
    for (const s of viewData.activeSources) {
      rows.push([
        s.displayLabel,
        ...s.values.map((v) => Math.round(v * 100) / 100),
        Math.round(s.total * 100) / 100,
        `${s.sharePct.toFixed(1)}%`,
        s.jobCount,
      ]);
    }
    rows.push([
      "Total",
      ...viewData.months.map((m) => Math.round(m.total * 100) / 100),
      Math.round(viewData.grandTotal * 100) / 100,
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

  const fmtMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);
  const showMonthly = chartView === "monthly" || chartView === "both";
  const showBySource = chartView === "source" || chartView === "both";
  const selectStyle = {
    padding: "5px 10px",
    borderRadius: "6px",
    border: "1px solid #cbd5e1",
    fontSize: "12.5px",
    color: "#1e293b",
    background: "#ffffff",
    cursor: "pointer",
    outline: "none",
    fontWeight: 600,
    fontFamily: "var(--font-pulse-sans)",
  };

  return (
    <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: "0.85rem", padding: "0.25rem 0 2rem 0", fontFamily: "var(--font-pulse-sans)" }}>
      {/* Action Bar Header (Matches standard unboxed Pulse portal pages) */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px", padding: "0.25rem 0" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          <h2 style={{ fontSize: "1.4rem", fontWeight: 700, color: "#0047AB", margin: 0, fontFamily: "var(--font-pulse-sans)" }}>
            Bookings &amp; pipeline
          </h2>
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
                fontSize: "12px",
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

        {/* Controls */}
        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          <div style={{ display: "inline-flex", background: "#f1f5f9", borderRadius: "6px", padding: "2px" }}>
            {[
              { id: "bookings", label: "Bookings" },
              { id: "pipeline", label: "Pipeline additions" },
            ].map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setMetric(opt.id)}
                style={{
                  padding: "4px 10px",
                  fontSize: "12px",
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

          <div style={{ display: "inline-flex", background: "#f1f5f9", borderRadius: "6px", padding: "2px" }}>
            {[
              { id: "both", label: "Both" },
              { id: "monthly", label: "Per month" },
              { id: "source", label: "By source" },
            ].map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setChartView(opt.id)}
                style={{
                  padding: "4px 10px",
                  fontSize: "12px",
                  fontWeight: 600,
                  border: "none",
                  borderRadius: "4px",
                  cursor: "pointer",
                  background: chartView === opt.id ? "#0047AB" : "transparent",
                  color: chartView === opt.id ? "#ffffff" : "#64748b",
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <select
            id="ls-period-select"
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

          <button
            type="button"
            onClick={handleExportSummaryCsv}
            disabled={!viewData || viewData.activeSources.length === 0}
            title="Download CSV"
            style={{
              background: "transparent",
              border: "none",
              cursor: !viewData || viewData.activeSources.length === 0 ? "default" : "pointer",
              padding: "6px",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#0047AB",
              borderRadius: "50%",
              opacity: !viewData || viewData.activeSources.length === 0 ? 0.45 : 1,
            }}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
          </button>
        </div>
      </div>

      {/* Summary KPI Strip */}
      {viewData && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: "10px" }}>
          <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "9px 14px" }}>
            <div style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b" }}>
              Total {metric === "pipeline" ? "pipeline additions" : "bookings"}
            </div>
            <div style={{ fontSize: "1.2rem", fontWeight: 700, color: "#0047AB", marginTop: "3px", fontVariantNumeric: "tabular-nums" }}>
              {fmtMoney(viewData.grandTotal)}
            </div>
            <div style={{ fontSize: "11px", color: "#64748b", marginTop: "2px" }}>
              {viewData.totalJobCount} {viewData.totalJobCount === 1 ? "job" : "jobs"}
            </div>
          </div>

          <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "9px 14px" }}>
            <div style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b" }}>
              Monthly average
            </div>
            <div style={{ fontSize: "1.2rem", fontWeight: 700, color: "#0f172a", marginTop: "3px", fontVariantNumeric: "tabular-nums" }}>
              {fmtMoney(viewData.monthlyAverage)}
            </div>
            <div style={{ fontSize: "11px", color: "#64748b", marginTop: "2px" }}>
              Across {periodMonths} {periodMonths === 1 ? "month" : "months"}
            </div>
          </div>

          <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "9px 14px" }}>
            <div style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b" }}>
              Top lead source
            </div>
            <div
              style={{
                fontSize: "1rem",
                fontWeight: 700,
                color: "#0f172a",
                marginTop: "4px",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
              title={viewData.topSource?.displayLabel || ""}
            >
              {viewData.topSource ? viewData.topSource.displayLabel : "—"}
            </div>
            <div style={{ fontSize: "11px", color: "#64748b", marginTop: "2px", fontVariantNumeric: "tabular-nums" }}>
              {viewData.topSource
                ? `${fmtMoney(viewData.topSource.total)} (${viewData.topSource.sharePct.toFixed(1)}%)`
                : "No activity in period"}
            </div>
          </div>

          <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "9px 14px" }}>
            <div style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b" }}>
              Active lead sources
            </div>
            <div style={{ fontSize: "1.2rem", fontWeight: 700, color: "#0f172a", marginTop: "3px", fontVariantNumeric: "tabular-nums" }}>
              {viewData.activeSources.length}
            </div>
            <div style={{ fontSize: "11px", color: "#64748b", marginTop: "2px" }}>
              Click any bar, slice, or label for breakdown
            </div>
          </div>
        </div>
      )}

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
          <div style={{ fontSize: "15px", fontWeight: 700, color: "#1e293b", marginBottom: "6px" }}>
            No {metric === "pipeline" ? "pipeline additions" : "bookings"} recorded for this period
          </div>
          <div style={{ fontSize: "13px" }}>
            Try selecting a wider period or a different ending month.
          </div>
        </div>
      ) : viewData && (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: chartView === "both" ? "repeat(auto-fit, minmax(min(100%, 480px), 1fr))" : "1fr",
            gap: "14px",
            alignItems: "start",
          }}
        >
          {showMonthly && (
            <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 16px", boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: "6px", gap: "8px", flexWrap: "wrap" }}>
                <h3 style={{ margin: 0, fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>
                  {metricLabel} per month
                </h3>
                <span style={{ fontSize: "11.5px", color: "#64748b" }}>
                  Click a bar segment for source detail, or a month total for all jobs
                </span>
              </div>
              <StackedMonthlyChart
                viewData={viewData}
                metricLabel={metricLabel}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                isSolo={chartView === "monthly"}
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
            <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 16px", boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: "6px", gap: "8px", flexWrap: "wrap" }}>
                <h3 style={{ margin: 0, fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>
                  {metricLabel} by source
                </h3>
                <span style={{ fontSize: "11.5px", color: "#64748b" }}>
                  Click any slice, label, or source row for jobs
                </span>
              </div>
              <SourcePieChart
                viewData={viewData}
                metricLabel={metricLabel}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                isSolo={chartView === "source"}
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
            <span style={{ fontSize: "12px", fontWeight: 700 }}>{hoverTooltip.title}</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
            {(hoverTooltip.rows || []).map((r, i) => (
              <div key={i} style={{ display: "flex", justifyContent: "space-between", gap: "12px", fontSize: "11.5px" }}>
                <span style={{ color: "#cbd5e1", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.label}</span>
                <span style={{ fontWeight: 700, whiteSpace: "nowrap" }}>{r.value}</span>
              </div>
            ))}
          </div>
          {hoverTooltip.hint && (
            <div style={{ marginTop: "6px", paddingTop: "5px", borderTop: "1px solid rgba(255,255,255,0.14)", fontSize: "10.5px", color: "#93c5fd" }}>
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
        onShowFullMonth={(monthYm) => openMonthPopover(monthYm, popover?.targetRect)}
        onClose={() => setPopover(null)}
      />
    </div>
  );
}
