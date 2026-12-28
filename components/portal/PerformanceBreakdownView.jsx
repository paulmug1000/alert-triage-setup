import React, { useState, useMemo, useEffect } from "react";
import Spinner from "../Spinner";
import { BreakdownViewSkeleton } from "../Skeleton";
import PortalErrorCard from "./PortalErrorCard";
import { DeepDiveEngine, buildDeepDiveData, getDeepDiveType, parseMoney, formatMoney as universalFormatMoney, sortPerformanceBreakdownItems } from "../../services/deepDiveHelper";
import { downloadCsv } from "../../utils/helpers";
import PulseNoteTrigger from "./PulseNoteTrigger";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { usePortalJobModal } from "../../contexts/PortalJobModalContext";
import { buildScreenNoteKey } from "../../utils/pulseNotesKeys";
import { PortalHeaderMobileOverflow } from "./PortalMobileDrawer";

const breakdownJobLinkBtnStyle = {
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
import {
  readPortalSearchParams,
  syncPortalViewParams,
  formatFyParam,
  findFyIndexByParam,
  formatMonthParam,
  parseMonthLabelToYm,
  matchCaseInsensitiveOption,
} from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";

export default function PerformanceBreakdownView({
  clientName,
  data,
  keyData,
  currencySymbol: propCurrencySymbol,
  thousandsSeparator: propThousandsSeparator,
  isLoading,
  error,
  onRefresh,
  isSenior = false,
}) {
  const years = useMemo(() => data?.years || [], [data?.years]);

  // Flatten all non-Year-0 months from years into a single chronological list with FY totals
  const periodOptions = useMemo(() => {
    const list = [];
    years.forEach((yr, yIdx) => {
      const isYear0Row = Boolean(
        yr?.id === "hist" ||
        yr?.id === "year0" ||
        yr?.yearIndex === 0 ||
        String(yr?.name || "").toLowerCase().includes("historical") ||
        String(yr?.name || "").toLowerCase().includes("year 0") ||
        String(yr?.fyLabel || "").toLowerCase().includes("year 0") ||
        (yIdx === 0 && (!yr?.yearIndex || yr.yearIndex === 0) && yr?.id !== "year1")
      );
      if (isYear0Row) return;
      const months = yr.headerMonths || [];
      months.forEach((mStr, mIdx) => {
        // Parse date for comparison
        let parsedDate = null;
        const match = String(mStr).match(/([a-zA-Z]{3,})\s*[\-\s]?\s*(\d{2,4})/);
        if (match) {
          const monthMap = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
          const m = monthMap[match[1].toLowerCase().substring(0, 3)];
          let y = parseInt(match[2], 10);
          if (y < 100) y += 2000;
          if (m !== undefined && !isNaN(y)) {
            parsedDate = new Date(y, m, 1);
          }
        }
        list.push({
          key: `m_${yIdx}_${mIdx}`,
          label: mStr,
          yearIdx: yIdx,
          monthIdx: mIdx,
          isFY: false,
          date: parsedDate,
        });
      });

      // Add FY Total at the end of each financial year
      const fyLabel = yr.fyLabel || `FY${String(yr.displayTitle || "").replace(/[^0-9]/g, "")}`;
      list.push({
        key: `fy_${yIdx}`,
        label: `${fyLabel} total`,
        yearIdx: yIdx,
        monthIdx: -1,
        isFY: true,
        date: null,
      });
    });
    return list;
  }, [years]);

  // Determine initial period: closest to current date (excluding FY total)
  const defaultPeriodKey = useMemo(() => {
    if (periodOptions.length === 0) return "";
    const now = new Date();
    const currMonthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

    let closestKey = "";
    let closestDiff = Infinity;

    for (const opt of periodOptions) {
      if (opt.date && !opt.isFY) {
        const diff = Math.abs(opt.date.getTime() - currMonthStart);
        if (diff < closestDiff) {
          closestDiff = diff;
          closestKey = opt.key;
        }
      }
    }
    return closestKey || periodOptions[0]?.key || "";
  }, [periodOptions]);

  const [selectedPeriodKey, setSelectedPeriodKey] = useState("");
  const [breakdownType, setBreakdownType] = useState("confRev");
  const [sortBy, setSortBy] = useState("name_asc"); // "name_asc" | "amount_desc"
  const [openAccordions, setOpenAccordions] = useState({});
  const { openNotes, getEntitySummary } = usePulseNotes();
  const { openJobModal } = usePortalJobModal();
  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const dataReady = periodOptions.length > 0;

  useEffect(() => {
    setOpenAccordions({});
  }, [selectedPeriodKey, breakdownType]);

  const toggleAccordion = (key) => {
    setOpenAccordions((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  useEffect(() => {
    if (urlHydratedKey === hydrateKey && defaultPeriodKey && (!selectedPeriodKey || !periodOptions.some((p) => p.key === selectedPeriodKey))) {
      setSelectedPeriodKey(defaultPeriodKey);
    }
  }, [urlHydratedKey, hydrateKey, defaultPeriodKey, selectedPeriodKey, periodOptions]);

  const activePeriod = periodOptions.find((p) => p.key === selectedPeriodKey) || periodOptions[0] || null;

  const isIncomeMode = useMemo(() => {
    if (data?.mode) return String(data.mode).toLowerCase() === "income";
    if (keyData?.outgoingsMeta?.mode) return String(keyData.outgoingsMeta.mode).toLowerCase() === "income";
    // Check if client sheet uses income instead of revenue in headers/labels
    const allLabels = (years[0]?.rows || []).map((r) => String(r.label || "").toLowerCase());
    return allLabels.some((l) => l.includes("confirmed income") || l.includes("total income"));
  }, [data?.mode, keyData?.outgoingsMeta?.mode, years]);

  const directCostsMode = useMemo(() => {
    if (isIncomeMode) return "Pass-through";
    const rawMode =
      data?.directCostsMode ||
      keyData?.outgoingsMeta?.directCostsMode ||
      keyData?.nbtofind?.directCostsMode ||
      "";
    if (String(rawMode).toLowerCase().includes("pass")) return "Pass-through";
    if (String(rawMode).toLowerCase().includes("contractor")) return "Contractors";
    const allLabels = (years[0]?.rows || []).map((r) => String(r.label || "").toLowerCase());
    if (allLabels.some((l) => l.includes("pass-through"))) return "Pass-through";
    return "Contractors";
  }, [isIncomeMode, data?.directCostsMode, keyData?.outgoingsMeta?.directCostsMode, keyData?.nbtofind?.directCostsMode, years]);

  const showDirectCostsOption = !isIncomeMode && directCostsMode === "Pass-through";
  const directCostsLabel = directCostsMode === "Pass-through" ? "Pass-through costs" : "Direct costs";

  useEffect(() => {
    if (!showDirectCostsOption && breakdownType === "dirCosts") {
      setBreakdownType("confRev");
    }
    if (isSenior && (breakdownType === "staffDel" || breakdownType === "staffNonDel")) {
      setBreakdownType("confRev");
    }
  }, [showDirectCostsOption, isSenior, breakdownType]);

  useEffect(() => {
    if (!dataReady || urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    const rawType = sp.get("type");
    const allowedTypes = [
      "confRev",
      "pipeRev",
      ...(showDirectCostsOption ? ["dirCosts"] : []),
      ...(!isSenior ? ["staffDel", "staffNonDel"] : []),
      "expDel",
      "expNonDel",
    ];
    const matchedType = matchCaseInsensitiveOption(rawType, allowedTypes);
    if (matchedType) {
      setBreakdownType(matchedType);
    } else if (popstateTick > 0) {
      setBreakdownType("confRev");
    }

    const rawPeriod = sp.get("period");
    let matchedPeriod = null;
    if (rawPeriod) {
      const targetYm = parseMonthLabelToYm(rawPeriod);
      if (targetYm) {
        matchedPeriod = periodOptions.find((opt) => !opt.isFY && parseMonthLabelToYm(opt.label) === targetYm) || null;
      }
      if (!matchedPeriod) {
        const fyOpts = periodOptions.filter((opt) => opt.isFY);
        const fyLabelsList = fyOpts.map((opt) => years[opt.yearIdx]?.fyLabel || opt.label);
        const fyOptIdx = findFyIndexByParam(fyLabelsList, rawPeriod);
        if (fyOptIdx >= 0) {
          matchedPeriod = fyOpts[fyOptIdx];
        }
      }
      if (!matchedPeriod) {
        matchedPeriod = periodOptions.find((opt) => opt.key === rawPeriod) || null;
      }
    }
    if (matchedPeriod) {
      setSelectedPeriodKey(matchedPeriod.key);
    } else if (!selectedPeriodKey || popstateTick > 0) {
      setSelectedPeriodKey(defaultPeriodKey);
    }

    const rawSort = sp.get("sort");
    const matchedSort = matchCaseInsensitiveOption(rawSort, ["name_asc", "amount_desc"]);
    if (matchedSort) {
      setSortBy(matchedSort);
    } else if (popstateTick > 0) {
      setSortBy("name_asc");
    }

    setUrlHydratedKey(hydrateKey);
  }, [dataReady, urlHydratedKey, hydrateKey, popstateTick, showDirectCostsOption, isSenior, periodOptions, years, defaultPeriodKey, selectedPeriodKey]);

  useEffect(() => {
    if (!dataReady || urlHydratedKey !== hydrateKey) return;
    const serializedPeriod = activePeriod
      ? activePeriod.isFY
        ? formatFyParam(years[activePeriod.yearIdx]?.fyLabel || activePeriod.label)
        : formatMonthParam([activePeriod.label], 0) || activePeriod.key
      : null;
    syncPortalViewParams("perfBreakdown", {
      type: breakdownType,
      period: serializedPeriod,
      sort: sortBy === "name_asc" ? null : sortBy,
    });
  }, [dataReady, urlHydratedKey, hydrateKey, activePeriod, years, breakdownType, sortBy]);

  const currencySymbol = propCurrencySymbol || keyData?.currencySymbol || "£";
  const thousandsSeparator = propThousandsSeparator || keyData?.thousandsSeparator || ",";

  const formatMoney = (val) => {
    return universalFormatMoney(val, 2, currencySymbol, thousandsSeparator);
  };

  // Build deep dive data based on active period and breakdownType using shared buildDeepDiveData
  const ddData = useMemo(() => {
    if (!activePeriod || !keyData) {
      return { items: [], sections: null, total: `${currencySymbol}0` };
    }

    const isFY = activePeriod.isFY;
    const yIdx = activePeriod.yearIdx;
    const activeYearData = years[yIdx];
    const firstMonthStr = activeYearData?.headerMonths?.[0];
    const fyStartDate = DeepDiveEngine.parseHeaderDate(firstMonthStr) || new Date(2025 + yIdx, 3, 1);

    let targetDate = null;
    if (isFY) {
      targetDate = fyStartDate;
    } else {
      const monthStr = activeYearData?.headerMonths?.[activePeriod.monthIdx];
      targetDate = monthStr
        ? DeepDiveEngine.parseHeaderDate(monthStr)
        : (activePeriod.date || new Date(fyStartDate.getFullYear(), fyStartDate.getMonth() + activePeriod.monthIdx, 1));
    }

    // Find target row in table matching breakdownType
    const targetRow = (activeYearData?.rows || []).find((r) => {
      const dt = getDeepDiveType(r.label);
      if (dt === breakdownType) return true;
      const l = String(r.label || "").toLowerCase();
      if (breakdownType === "staffDel" && l.includes("staff costs - delivery")) return true;
      if (breakdownType === "staffNonDel" && l.includes("staff costs - non-delivery")) return true;
      return false;
    });

    let cellValue = `${currencySymbol}0`;
    if (targetRow) {
      cellValue = isFY
        ? (targetRow.totalVal || `${currencySymbol}0`)
        : (targetRow.monthlyValues?.[activePeriod.monthIdx] || `${currencySymbol}0`);
    }

    return buildDeepDiveData({
      ddType: breakdownType,
      periodLabel: activePeriod.label,
      monthIndex: isFY ? -1 : activePeriod.monthIdx,
      cellValue,
      yearIndex: yIdx,
      targetDate,
      aggregateCount: isFY ? 12 : 1,
      keyData,
      isIncomeMode,
      isRestricted: isSenior,
    });
  }, [activePeriod, breakdownType, keyData, isIncomeMode, years, isSenior, currencySymbol]);

  const hasSections = Array.isArray(ddData?.sections) && ddData.sections.length > 0;
  const sections = ddData?.sections || [];
  const items = useMemo(
    () => sortPerformanceBreakdownItems(ddData?.items, sortBy),
    [ddData, sortBy]
  );

  const totalAmount = useMemo(() => {
    if (Array.isArray(ddData?.sections) && ddData.sections.length > 0) {
      return ddData.sections.reduce((sum, sec) => sum + (sec.amount || 0), 0);
    }
    return (ddData?.items || []).reduce((sum, item) => sum + (item.amount || 0), 0);
  }, [ddData]);

  if (error && !data) {
    return <PortalErrorCard title="Unable to load performance breakdowns" error={error} onRetry={onRefresh} />;
  }

  if (!data && !keyData) {
    return <BreakdownViewSkeleton />;
  }

  const handleDownloadCSV = () => {
    let rows = [];
    const metricName =
      breakdownType === "confRev"
        ? isIncomeMode ? "Confirmed income" : "Confirmed revenue"
        : breakdownType === "pipeRev"
          ? isIncomeMode ? "Pipeline income" : "Pipeline revenue"
          : breakdownType === "dirCosts"
            ? directCostsLabel
            : breakdownType === "staffDel"
              ? "Delivery staff costs"
              : breakdownType === "staffNonDel"
                ? "Non-delivery staff costs"
                : breakdownType === "expDel"
                  ? "Delivery expenses"
                  : "Non-delivery expenses";

    rows.push([`Performance breakdown: ${metricName} - ${activePeriod?.label || ""}`]);
    rows.push([]);

    if (hasSections) {
      rows.push(["Section", "Name / Role", "Details", "Amount"]);
      sections.forEach((sec) => {
        if (sec.items && sec.items.length > 0) {
          rows.push([sec.title, "", "", sec.amount || 0]);
          sec.items.forEach((item) => {
            const label = item.isDirectCost || item.isJobDirectCost
              ? (item.jobLabel ? `${item.vendor || item.name || ""} (${item.jobLabel})` : (item.vendor || item.name || ""))
              : (item.name || "");
            rows.push(["", label, item.role || item.detail || "", item.amount || 0]);
          });
        } else {
          rows.push([sec.title, "", "", sec.amount || 0]);
        }
      });
      rows.push([]);
      rows.push(["Total", "", "", totalAmount]);
    } else {
      rows.push(["Category / Item", "Details", "Amount", "Reference", "Net", "VAT", "Gross", "Status"]);
      items.forEach((item) => {
        const rowLabel = item.isDirectCost
          ? (item.jobLabel ? `${item.vendor || item.name || ""} (${item.jobLabel})` : (item.vendor || item.name || ""))
          : (item.client ? `${item.client} - ${item.name || item.jobName || ""}` : (item.name || item.jobName || ""));
        rows.push([
          rowLabel,
          item.detail || "",
          item.amount || 0,
          "", "", "", "", ""
        ]);
        if (item.transactions && item.transactions.length > 0) {
          item.transactions.forEach((t) => {
            rows.push([
              `  [Txn] ${t.date}`,
              t.supplier,
              t.net !== undefined ? t.net : (t.amount || t.gross || 0),
              t.ref || "",
              t.net || 0,
              t.vat || 0,
              t.gross || 0,
              t.isUnreconciled ? "Pending reconciliation" : "Reconciled"
            ]);
          });
        }
      });
      rows.push([]);
      rows.push(["Total", "", totalAmount]);
    }

    downloadCsv(
      `performance_breakdown_${breakdownType}_${activePeriod?.label || "export"}.csv`,
      rows
    );
  };

  const dropdownStyle = {
    fontFamily: "var(--font-pulse-sans)",
    border: "1.5px solid #0047AB",
    borderRadius: "8px",
    padding: "0.5rem 0.75rem",
    fontSize: "0.88rem",
    fontWeight: 600,
    color: "#0047AB",
    backgroundColor: "#f8fafc",
    cursor: "pointer",
    outline: "none",
    boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", width: "100%", fontFamily: "var(--font-pulse-sans)" }}>
      {/* Top Header Bar */}
      <div
        className="portal-page-header breakdown-header-bar"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "8px",
          padding: "0.25rem 0",
          marginBottom: "1.25rem",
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
          <h1 style={{ margin: 0, fontSize: "1.45rem", fontWeight: 700, color: "#0047AB" }}>
            Performance breakdowns
          </h1>

          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            {(() => {
              const yrObj = activePeriod ? years[activePeriod.yearIdx] : years[0];
              const fyStr = yrObj?.fyLabel || yrObj?.displayTitle || "Current year";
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
                      contextMeta: { fyLabel: fyStr, subView: "perfBreakdown", period: activePeriod?.label || "" },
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
                padding: "4px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "#0047AB",
              }}
            >
              <svg
                width="20"
                height="20"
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
                  padding: "4px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#0047AB",
                }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
              </button>
            </span>
            <PortalHeaderMobileOverflow onDownloadCsv={handleDownloadCSV} />
          </div>
        </div>

        {/* Row 2: Metric & Period Selectors */}
        <div
          className="portal-subbar-row breakdown-controls-row"
          style={{
            display: "flex",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "8px 10px",
            width: "100%",
          }}
        >
          {/* Metric Dropdown */}
          <select
            className="breakdown-select"
            value={breakdownType}
            onChange={(e) => setBreakdownType(e.target.value)}
            style={dropdownStyle}
          >
            <option value="confRev">{isIncomeMode ? "Confirmed income" : "Confirmed revenue"}</option>
            <option value="pipeRev">{isIncomeMode ? "Pipeline income" : "Pipeline revenue"}</option>
            {showDirectCostsOption && <option value="dirCosts">{directCostsLabel}</option>}
            {!isSenior && <option value="staffDel">Delivery staff costs</option>}
            {!isSenior && <option value="staffNonDel">Non-delivery staff costs</option>}
            <option value="expDel">Delivery expenses</option>
            <option value="expNonDel">Non-delivery expenses</option>
          </select>

          {/* Combined Month-Year Dropdown */}
          <select
            className="breakdown-select"
            value={selectedPeriodKey}
            onChange={(e) => setSelectedPeriodKey(e.target.value)}
            style={dropdownStyle}
          >
            {periodOptions.map((opt) => (
              <option key={opt.key} value={opt.key}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Breakdown List Container */}
      <div style={{ maxWidth: "960px", width: "100%" }}>
        {/* Sort toggle + right-aligned Total */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            padding: "0 17px 10px 16px",
            borderBottom: "1px solid #cbd5e1",
            marginBottom: "12px",
            flexWrap: "wrap",
          }}
        >
          {!hasSections && items.length > 1 && (
            <button
              type="button"
              onClick={() => setSortBy((prev) => (prev === "amount_desc" ? "name_asc" : "amount_desc"))}
              style={{
                background: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                padding: "3px 9px",
                fontSize: "var(--pma-text-xs, 11.5px)",
                fontWeight: 600,
                color: "#475569",
                cursor: "pointer",
              }}
              title="Toggle sort order"
            >
              {sortBy === "amount_desc" ? "Sorted: Amount (high to low)" : "Sorted: Name (A–Z)"}
            </button>
          )}
          <div style={{ display: "flex", alignItems: "baseline", gap: "10px", marginLeft: "auto" }}>
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.5px" }}>
              Total
            </span>
            <span style={{ fontSize: "1.25rem", fontWeight: 700, color: "#0047AB", fontVariantNumeric: "tabular-nums" }}>
              {formatMoney(totalAmount)}
            </span>
          </div>
        </div>

        {/* Sections or Item Rows */}
        {hasSections ? (
          sections.length === 0 ? (
            isLoading || !keyData ? (
              <div style={{ padding: "4rem 0", textAlign: "center", color: "#64748b" }}>
                <Spinner size={28} color="#0047AB" />
                <p style={{ marginTop: "1rem", color: "#0047AB", fontWeight: 500, fontSize: "var(--pma-text-md, 14px)" }}>
                  Loading breakdown...
                </p>
              </div>
            ) : (
              <div style={{ padding: "2.5rem 0", textAlign: "center", color: "#94a3b8", fontSize: "var(--pma-text-md, 14px)" }}>
                No items in this period.
              </div>
            )
          ) : (
            <div>
              {sections.map((sec, sIdx) => {
                const secKey = sec.key || sIdx;
                const isAccordion = Boolean(sec.isAccordion);
                const isExpanded = Boolean(openAccordions[secKey]);
                const isAdjustment = Boolean(sec.isAdjustment);

                if (isAdjustment) {
                  return (
                    <div
                      key={secKey}
                      style={{
                        border: "1px dashed #cbd5e1",
                        borderRadius: "8px",
                        background: "#f8fafc",
                        marginBottom: "10px",
                        padding: "10px 16px",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        fontSize: "var(--pma-text-md, 14px)",
                      }}
                    >
                      <span style={{ color: "#64748b", fontStyle: "italic", fontSize: "var(--pma-text-base, 13px)" }}>{sec.title}</span>
                      <span style={{ fontWeight: 700, color: "#0047AB" }}>{formatMoney(sec.amount)}</span>
                    </div>
                  );
                }

                if (isAccordion) {
                  return (
                    <div
                      key={secKey}
                      style={{
                        border: "1px solid #e2e8f0",
                        borderRadius: "8px",
                        background: "#ffffff",
                        marginBottom: "10px",
                        overflow: "hidden",
                        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.03)",
                      }}
                    >
                      <div
                        onClick={() => toggleAccordion(secKey)}
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          padding: "12px 16px",
                          background: "#f8fafc",
                          cursor: "pointer",
                          fontWeight: 600,
                          color: "#0047AB",
                          fontSize: "var(--pma-text-md, 14px)",
                          userSelect: "none",
                          transition: "background 0.15s ease",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                          <span
                            style={{
                              fontSize: "var(--pma-text-xs, 11px)",
                              transition: "transform 0.15s ease",
                              transform: isExpanded ? "rotate(0deg)" : "rotate(-90deg)",
                              display: "inline-block",
                            }}
                          >
                            ▼
                          </span>
                          <span>{sec.title}</span>
                        </div>
                        <span style={{ fontWeight: 700 }}>{formatMoney(sec.amount)}</span>
                      </div>

                      {isExpanded && (
                        <div style={{ borderTop: "1px solid #e2e8f0", background: "#ffffff" }}>
                          {(!sec.items || sec.items.length === 0) ? (
                            <div style={{ padding: "12px 18px", color: "#94a3b8", fontSize: "var(--pma-text-sm, 12.3px)", fontStyle: "italic" }}>
                              None in this period
                            </div>
                          ) : (
                            sec.items.map((item, iIdx) => (
                              <div
                                key={iIdx}
                                style={{
                                  padding: "11px 16px 11px 32px",
                                  borderBottom: iIdx === sec.items.length - 1 ? "none" : "1px solid #f1f5f9",
                                  display: "flex",
                                  justifyContent: "space-between",
                                  alignItems: "center",
                                  fontSize: "var(--pma-text-base, 13.3px)",
                                }}
                              >
                                <div style={{ color: "#1e293b", fontWeight: 500, paddingRight: "10px" }}>
                                  <div style={{ fontWeight: item.isDirectCost || item.isJobDirectCost ? 600 : 500, color: "#0f172a" }}>
                                    {item.vendor || item.name}{item.role ? ` – ${item.role}` : ""}
                                  </div>
                                  {item.jobLabel && (
                                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", fontWeight: 400, marginTop: "1px" }}>
                                      {item.jobTarget && openJobModal ? (
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            openJobModal(item.jobTarget);
                                          }}
                                          title="Open job details"
                                          style={breakdownJobLinkBtnStyle}
                                        >
                                          {item.jobLabel}
                                        </button>
                                      ) : (
                                        item.jobLabel
                                      )}
                                    </div>
                                  )}
                                  {item.detail && (
                                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", fontWeight: 400, fontStyle: "italic", marginTop: "2px" }}>
                                      {item.detail}
                                    </div>
                                  )}
                                </div>
                                <div style={{ fontWeight: 600, color: "#0047AB", whiteSpace: "nowrap" }}>
                                  {formatMoney(item.amount)}
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      )}
                    </div>
                  );
                }

                // Flat Section (Dividends as salary, Making up CoS, Profit share, Profit share accrual release)
                const isReleaseSec = sec.key === "profitShareRelease";
                return (
                  <div
                    key={secKey}
                    style={{
                      border: `1px solid ${isReleaseSec ? "#bbf7d0" : "#e2e8f0"}`,
                      borderRadius: "8px",
                      background: isReleaseSec ? "#f0fdf4" : "#f8fafc",
                      marginBottom: "10px",
                      padding: "12px 16px",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      fontWeight: 600,
                      color: isReleaseSec ? "#047857" : "#0047AB",
                      fontSize: "var(--pma-text-md, 14px)",
                      userSelect: "none",
                      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.03)",
                    }}
                  >
                    <span>{sec.title}</span>
                    <span style={{ fontWeight: 700 }}>{formatMoney(sec.amount)}</span>
                  </div>
                );
              })}
            </div>
          )
        ) : (
          /* Render Regular List (Revenue, Expenses, Direct Costs) */
          items.length === 0 ? (
            isLoading || !keyData ? (
              <div style={{ padding: "4rem 0", textAlign: "center", color: "#64748b" }}>
                <Spinner size={28} color="#0047AB" />
                <p style={{ marginTop: "1rem", color: "#0047AB", fontWeight: 500, fontSize: "var(--pma-text-md, 14px)" }}>
                  Loading breakdown...
                </p>
              </div>
            ) : (
              <div style={{ padding: "2.5rem 0", textAlign: "center", color: "#94a3b8", fontSize: "var(--pma-text-md, 14px)" }}>
                No items in this period.
              </div>
            )
          ) : (
            items.map((item, idx) => {
              const isAdjustment =
                item.name === "Manual adjustment" ||
                String(item.name || "").startsWith("Manual adjustment") ||
                item.name === "Rounding adjustment" ||
                item.name === "Scenario adjustment" ||
                item.name === "Manual scenario adjustment";

              if (isAdjustment) {
                return (
                  <div
                    key={idx}
                    style={{
                      border: "1px dashed #cbd5e1",
                      borderRadius: "8px",
                      background: "#f8fafc",
                      marginBottom: "8px",
                      padding: "10px 16px",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      fontSize: "var(--pma-text-base, 13.3px)",
                    }}
                  >
                    <span style={{ color: "#64748b", fontStyle: "italic", fontSize: "var(--pma-text-sm, 12.3px)" }}>{item.name}</span>
                    <span style={{ fontWeight: 700, color: "#0047AB" }}>{formatMoney(item.amount)}</span>
                  </div>
                );
              }

              const hasTxns = Array.isArray(item.transactions) && item.transactions.length > 0;
              const itemKey = `item_cat_${idx}_${item.name}`;
              const isExpanded = Boolean(openAccordions[itemKey]);

              if (hasTxns) {
                const unrecCount = item.transactions.filter((t) => t.isUnreconciled).length;
                return (
                  <div
                    key={idx}
                    style={{
                      border: "1px solid #e2e8f0",
                      borderRadius: "8px",
                      background: "#ffffff",
                      marginBottom: "10px",
                      overflow: "hidden",
                      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.03)",
                    }}
                  >
                    <div
                      onClick={() => toggleAccordion(itemKey)}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        padding: "12px 16px",
                        background: isExpanded ? "#f1f5f9" : "#f8fafc",
                        cursor: "pointer",
                        fontWeight: 600,
                        color: "#0047AB",
                        fontSize: "var(--pma-text-md, 14px)",
                        userSelect: "none",
                        transition: "background 0.15s ease",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                        <span
                          style={{
                            fontSize: "var(--pma-text-xs, 11px)",
                            transition: "transform 0.15s ease",
                            transform: isExpanded ? "rotate(0deg)" : "rotate(-90deg)",
                            display: "inline-block",
                          }}
                        >
                          ▼
                        </span>
                        <span style={{ color: "#0f172a", fontWeight: 700 }}>{item.name}</span>
                        <span
                          style={{
                            fontSize: "var(--pma-text-xs, 11px)",
                            padding: "2px 8px",
                            borderRadius: "10px",
                            background: "#e2e8f0",
                            color: "#475569",
                            fontWeight: 500,
                          }}
                        >
                          {item.transactions.length} txn{item.transactions.length === 1 ? "" : "s"}
                        </span>
                      </div>
                      <span style={{ fontWeight: 700, color: "#0047AB", whiteSpace: "nowrap" }}>
                        {formatMoney(item.amount)}
                      </span>
                    </div>

                    {isExpanded && (
                      <>
                        <div className="perf-bd-desktop-txn-table" style={{ borderTop: "1px solid #e2e8f0", background: "#ffffff", overflowX: "auto" }}>
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                            <thead>
                              <tr style={{ background: "#f8fafc", color: "#64748b", borderBottom: "1px solid #e2e8f0", textAlign: "left" }}>
                                <th style={{ padding: "9px 16px", fontWeight: 600, width: "105px" }}>Date</th>
                                <th style={{ padding: "9px 16px", fontWeight: 600 }}>Supplier / description</th>
                                <th style={{ padding: "9px 16px", fontWeight: 600, width: "120px" }}>Reference</th>
                                <th style={{ padding: "9px 16px", fontWeight: 600, textAlign: "right", width: "95px" }}>Net</th>
                                <th style={{ padding: "9px 16px", fontWeight: 600, textAlign: "right", width: "80px" }}>VAT</th>
                                <th style={{ padding: "9px 16px", fontWeight: 600, textAlign: "right", width: "95px" }}>Gross</th>
                              </tr>
                            </thead>
                            <tbody>
                              {item.transactions.map((txn, tIdx) => (
                                <tr
                                  key={tIdx}
                                  style={{
                                    borderBottom: tIdx === item.transactions.length - 1 ? "none" : "1px solid #f1f5f9",
                                    background: txn.isUnreconciled ? "#fffdf5" : "transparent",
                                    transition: "background 0.1s ease",
                                  }}
                                >
                                  <td style={{ padding: "8px 16px", color: "#475569", whiteSpace: "nowrap", fontSize: "var(--pma-text-xs, 12px)" }}>
                                    {txn.date || "—"}
                                  </td>
                                  <td style={{ padding: "8px 16px", color: "#0f172a" }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "7px", flexWrap: "wrap" }}>
                                      <span style={{ fontWeight: 500 }}>{txn.supplier || "—"}</span>
                                      {txn.isUnreconciled && (
                                        <span
                                          style={{
                                            fontSize: "var(--pma-text-2xs, 10px)",
                                            padding: "1px 5px",
                                            borderRadius: "3px",
                                            background: "#fef3c7",
                                            color: "#92400e",
                                            border: "1px solid #fde68a",
                                            fontWeight: 600,
                                            lineHeight: "1.2",
                                          }}
                                          title="Unreconciled bank statement transaction"
                                        >
                                          Pending reconciliation
                                        </span>
                                      )}
                                    </div>
                                  </td>
                                  <td style={{ padding: "8px 16px", color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)", whiteSpace: "nowrap" }}>
                                    {txn.ref || "—"}
                                  </td>
                                  <td style={{ padding: "8px 16px", textAlign: "right", fontWeight: 600, color: "#0047AB", fontVariantNumeric: "tabular-nums" }}>
                                    {formatMoney(txn.net !== undefined ? txn.net : (txn.amount || 0))}
                                  </td>
                                  <td style={{ padding: "8px 16px", textAlign: "right", color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)", fontVariantNumeric: "tabular-nums" }}>
                                    {txn.vat ? formatMoney(txn.vat) : "—"}
                                  </td>
                                  <td style={{ padding: "8px 16px", textAlign: "right", color: "#475569", fontVariantNumeric: "tabular-nums" }}>
                                    {formatMoney(txn.gross || txn.amount)}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        <div className="breakdown-mobile-txn-list" style={{ borderTop: "1px solid #e2e8f0", background: "#ffffff" }}>
                          {item.transactions.map((txn, tIdx) => (
                            <div
                              key={tIdx}
                              style={{
                                padding: "10px 14px",
                                borderBottom: tIdx === item.transactions.length - 1 ? "none" : "1px solid #f1f5f9",
                                background: txn.isUnreconciled ? "#fffdf5" : "transparent",
                                display: "flex",
                                flexDirection: "column",
                                gap: "3px",
                              }}
                            >
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px" }}>
                                <span style={{ fontWeight: 600, color: "#0f172a", fontSize: "var(--pma-text-base, 13px)", lineHeight: 1.3, minWidth: 0, overflowWrap: "anywhere" }}>
                                  {txn.supplier || "—"}
                                </span>
                                <span style={{ fontWeight: 700, color: "#0047AB", fontSize: "var(--pma-text-base, 13px)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", flexShrink: 0 }}>
                                  {formatMoney(txn.net !== undefined ? txn.net : (txn.amount || 0))}
                                </span>
                              </div>
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "8px", flexWrap: "wrap", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                                <span>
                                  {txn.date || "—"}
                                  {txn.ref && txn.ref !== "—" ? ` · ${txn.ref}` : ""}
                                </span>
                                {txn.vat ? (
                                  <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                                    {formatMoney(txn.vat)} VAT · {formatMoney(txn.gross || txn.amount)} gross
                                  </span>
                                ) : null}
                              </div>
                              {txn.isUnreconciled && (
                                <div style={{ marginTop: "2px" }}>
                                  <span
                                    style={{
                                      display: "inline-block",
                                      fontSize: "var(--pma-text-2xs, 10px)",
                                      padding: "1px 6px",
                                      borderRadius: "999px",
                                      background: "#fef3c7",
                                      color: "#92400e",
                                      border: "1px solid #fde68a",
                                      fontWeight: 600,
                                      lineHeight: "1.25",
                                    }}
                                  >
                                    Pending reconciliation
                                  </span>
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                );
              }

              return (
                <div
                  key={idx}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "flex-start",
                    padding: "12px 17px 12px 16px",
                    borderBottom: "1px solid #f1f5f9",
                  }}
                >
                  <div style={{ paddingRight: "1rem" }}>
                    <div style={{ fontSize: "var(--pma-text-md, 14px)", color: "#0f172a" }}>
                      {item.isDirectCost ? (
                        <>
                          <strong style={{ fontWeight: 700 }}>{item.vendor || item.name}</strong>
                          {item.jobLabel && (
                            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", marginTop: "2px" }}>
                              {item.jobTarget && openJobModal ? (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openJobModal(item.jobTarget);
                                  }}
                                  title="Open job details"
                                  style={breakdownJobLinkBtnStyle}
                                >
                                  {item.jobLabel}
                                </button>
                              ) : (
                                item.jobLabel
                              )}
                            </div>
                          )}
                        </>
                      ) : item.jobTarget && openJobModal ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            openJobModal(item.jobTarget);
                          }}
                          title="Open job details"
                          style={breakdownJobLinkBtnStyle}
                        >
                          {item.client ? (
                            <>
                              <strong style={{ fontWeight: 700 }}>{item.client}</strong>
                              {(item.name || item.jobName) && (
                                <span style={{ fontWeight: 500 }}> – {item.jobName || item.name}</span>
                              )}
                            </>
                          ) : (
                            <strong style={{ fontWeight: 700 }}>{item.name || item.jobName}</strong>
                          )}
                        </button>
                      ) : item.client ? (
                        <>
                          <strong style={{ fontWeight: 700 }}>{item.client}</strong>
                          {(item.name || item.jobName) && (
                            <span style={{ color: "#334155" }}> – {item.jobName || item.name}</span>
                          )}
                        </>
                      ) : (
                        <strong style={{ fontWeight: 700 }}>{item.name || item.jobName}</strong>
                      )}
                    </div>
                    {item.detail && (
                      <div style={{ fontSize: "var(--pma-text-sm, 12.3px)", color: "#64748b", fontStyle: "italic", marginTop: "3px" }}>
                        {item.detail}
                      </div>
                    )}
                  </div>
                  <div
                    style={{
                      fontSize: "var(--pma-text-md, 14px)",
                      fontWeight: 700,
                      color: "#0047AB",
                      textAlign: "right",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {formatMoney(item.amount)}
                  </div>
                </div>
              );
            })
          )
        )}
      </div>

      <style jsx>{`
        .breakdown-mobile-txn-list {
          display: none;
        }
        @media (max-width: 768px) {
          .perf-bd-desktop-txn-table {
            display: none !important;
          }
          .breakdown-mobile-txn-list {
            display: flex !important;
            flex-direction: column;
          }
        }
        @media (max-width: 640px) {
          .portal-title-row h1 {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
          }
          .breakdown-header-bar {
            gap: 0.5rem !important;
          }
          .breakdown-controls-row {
            display: grid !important;
            grid-template-columns: minmax(0, 1.45fr) minmax(0, 1fr);
            gap: 8px !important;
          }
          .breakdown-select {
            width: 100%;
            min-width: 0;
            max-width: 100%;
            box-sizing: border-box;
            padding: 0.45rem 0.6rem !important;
            font-size: 0.85rem !important;
          }
        }
      `}</style>
    </div>
  );
}
