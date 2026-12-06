import React, { useState, useMemo } from "react";
import Spinner from "../Spinner";
import { BudgetSkeleton } from "../Skeleton";
import { formatMoney as universalFormatMoney, parseMoney, hasNBToFindInPerformance, hasNBToFindInBudget } from "../../services/deepDiveHelper";
import { downloadCsv } from "../../utils/helpers";
import PulseNoteTrigger from "./PulseNoteTrigger";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { buildScreenNoteKey } from "../../utils/pulseNotesKeys";

export default function BudgetView({
  clientName,
  data,
  allFYData,
  keyData,
  currencySymbol: propCurrencySymbol,
  thousandsSeparator: propThousandsSeparator,
  isLoading,
  error,
  onRefresh,
  isSenior = false,
}) {
  const defaultYearIdx = useMemo(() => {
    if (allFYData?.currentYearIdx !== undefined && allFYData.currentYearIdx > 0) {
      return Math.max(0, allFYData.currentYearIdx - 1);
    }
    if (data?.currentYearIdx !== undefined) {
      return data.currentYearIdx;
    }
    return 1;
  }, [allFYData?.currentYearIdx, data?.currentYearIdx]);

  const [userYearIdx, setUserYearIdx] = useState(null);
  const selectedYearIdx = userYearIdx !== null ? userYearIdx : defaultYearIdx;
  const { openNotes, getEntitySummary } = usePulseNotes();

  const isRevMode = useMemo(() => {
    if (keyData?.outgoingsMeta?.mode) {
      return !keyData.outgoingsMeta.mode.toLowerCase().includes("income");
    }
    const allLabels = (allFYData?.years?.[0]?.rows || []).map((r) => String(r.label || "").toLowerCase());
    return !allLabels.some((l) => l.includes("confirmed income") || l.includes("total income"));
  }, [keyData, allFYData]);

  const directCostsMode = useMemo(() => {
    if (!isRevMode) return "Pass-through";
    const m =
      data?.directCostsMode ||
      keyData?.outgoingsMeta?.directCostsMode ||
      keyData?.directCostsMode ||
      allFYData?.directCostsMode ||
      "Contractors";
    return String(m).trim() === "Pass-through" ? "Pass-through" : "Contractors";
  }, [isRevMode, data?.directCostsMode, keyData, allFYData?.directCostsMode]);

  const rawVals = data?.rawVals || [];
  const mathVals = data?.mathVals || rawVals;

  const activeFyLabel = useMemo(() => {
    const curYearObj = data?.years?.[selectedYearIdx];
    if (curYearObj?.fyLabel) return curYearObj.fyLabel;
    if (curYearObj?.fyTotalLabel) {
      const cleaned = curYearObj.fyTotalLabel.replace(/\s*total/i, "").trim();
      if (cleaned && !cleaned.toLowerCase().includes("fy")) return `FY${cleaned}`;
      if (cleaned) return cleaned;
    }
    const fyFromPerf = allFYData?.years?.[selectedYearIdx + 1]?.fyLabel || allFYData?.years?.[selectedYearIdx]?.fyLabel;
    if (fyFromPerf) return fyFromPerf;
    const fyFromKeyData = keyData?.outgoings?.fyLabels?.[selectedYearIdx + 1];
    if (fyFromKeyData) return fyFromKeyData;
    return selectedYearIdx === 0 ? "FY26" : selectedYearIdx === 1 ? "FY27" : "FY28";
  }, [data, selectedYearIdx, allFYData, keyData]);

  const currencySymbol = propCurrencySymbol || keyData?.currencySymbol || "£";
  const thousandsSeparator = propThousandsSeparator || keyData?.thousandsSeparator || ",";

  const cleanStr = (s) => String(s || "").toLowerCase().replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();

  // Year blocks: Year 1 = cols 6..17, Year 2 = 21..32, Year 3 = 36..47
  const blkStart = selectedYearIdx === 0 ? 6 : (selectedYearIdx === 1 ? 21 : 36);

  const resolveRowIndex = (rawRowIdx, fallbackLabel = "", excludeTerms = []) => {
    let effectiveRowIdx = rawRowIdx;
    const matchesRow = (r) => {
      const lbl = cleanStr(r?.[0]);
      if (!lbl) return false;
      if (excludeTerms.some((term) => lbl.includes(cleanStr(term)))) return false;
      if (lbl.includes(cleanStr(fallbackLabel))) return true;
      if (cleanStr(fallbackLabel) === "total costs of sale" && lbl.includes("total cost of sales")) return true;
      return false;
    };
    if (fallbackLabel && (!rawVals[rawRowIdx] || !matchesRow(rawVals[rawRowIdx]))) {
      const foundIdx = rawVals.findIndex((r) => matchesRow(r));
      if (foundIdx !== -1) effectiveRowIdx = foundIdx;
    }
    return effectiveRowIdx;
  };

  const isBudgetRowMasked = (rawRowIdx, fallbackLabel = "") => {
    const idx = resolveRowIndex(rawRowIdx, fallbackLabel);
    const r = rawVals[idx];
    if (!r) return Boolean(isSenior);
    for (let m = 0; m < 12; m++) {
      const rawCell = String(r?.[blkStart + m] ?? "").trim();
      const mathCell = mathVals?.[idx]?.[blkStart + m];
      const hasMath = typeof mathCell === "number" ? Number.isFinite(mathCell) : (String(mathCell ?? "").trim() !== "" && !isNaN(parseFloat(mathCell)));
      if ((rawCell !== "" && rawCell !== "—") || hasMath) return false;
    }
    return true;
  };

  const getRowData = (rawRowIdx, fallbackLabel = "", excludeTerms = []) => {
    const effectiveRowIdx = resolveRowIndex(rawRowIdx, fallbackLabel, excludeTerms);
    if (effectiveRowIdx === null || !rawVals[effectiveRowIdx]) return new Array(13).fill(0);
    const row = [];
    let total = 0;
    for (let m = 0; m < 12; m++) {
      let val = parseFloat(mathVals?.[effectiveRowIdx]?.[blkStart + m]);
      if (isNaN(val)) {
        val = parseMoney(rawVals?.[effectiveRowIdx]?.[blkStart + m], thousandsSeparator);
      }
      row.push(val);
      total += val;
    }
    row.push(total); // 13th item is Total
    return row;
  };

  const formatMoney = (val) => {
    return universalFormatMoney(val, 0, currencySymbol, thousandsSeparator);
  };

  const formatPct = (val) => `${Math.round((val || 0) * 100)}%`;

  const getMarginColor = (label, numVal) => {
    const t = allFYData?.thresholds || keyData?.thresholds || [];
    const parseT = (idx, def) => {
      const v = t[idx];
      if (v === undefined || v === null || v === "") return def;
      if (typeof v === "number") return v > 1 ? v / 100 : v;
      const n = parseFloat(String(v).replace(/%/g, "").trim());
      return isNaN(n) ? def : (String(v).includes("%") || n > 1 ? n / 100 : n);
    };

    if (label.includes("Gross profit margin")) {
      const z42 = parseT(0, 0.495);
      const z43 = parseT(1, 0.445);
      if (numVal < z43) return "#f4cccc";
      if (numVal <= z42) return "#fce5cd";
      return "#d9ead3";
    }
    if (label.includes("Overheads as %")) {
      const z47 = parseT(5, 0.309);
      const z48 = parseT(6, 0);
      if (numVal > z47) return "#f4cccc";
      if (numVal >= z48) return "#d9ead3";
      return "#fce5cd";
    }
    if (label.includes("Operating profit %")) {
      const z52 = parseT(10, 0.145);
      const z53 = parseT(11, 0.05);
      if (numVal < z53) return "#f4cccc";
      if (numVal <= z52) return "#fce5cd";
      return "#d9ead3";
    }
    if (label.includes("Staff costs to")) {
      const z57 = parseT(15, 0.705);
      const z58 = parseT(16, 0.66);
      const z59 = parseT(17, 0.54);
      if (numVal < z59) return "#fce5cd";
      if (numVal <= z58) return "#d9ead3";
      if (numVal <= z57) return "#fce5cd";
      return "#f4cccc";
    }
    return null;
  };

  if (error && (!data || rawVals.length === 0)) {
    return (
      <div
        style={{
          background: "#fef2f2",
          border: "1px solid #fecaca",
          borderRadius: "8px",
          padding: "1.5rem",
          color: "#991b1b",
          margin: "1rem 0",
        }}
      >
        <h4 style={{ margin: "0 0 6px 0", fontWeight: 700 }}>Unable to load budget data</h4>
        <p style={{ margin: "0 0 12px 0", fontSize: "14px" }}>{error}</p>
        <button
          onClick={onRefresh}
          style={{
            padding: "6px 14px",
            background: "#dc2626",
            color: "#ffffff",
            border: "none",
            borderRadius: "6px",
            cursor: "pointer",
            fontWeight: 600,
          }}
        >
          Try again
        </button>
      </div>
    );
  }

  if (data && data.hasBudget === false) {
    return (
      <div
        style={{
          background: "#ffffff",
          borderRadius: "8px",
          padding: "3rem 2rem",
          boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
          border: "1px solid #e2e8f0",
          textAlign: "center",
          fontFamily: "'Kumbh Sans', sans-serif",
        }}
      >
        <h3 style={{ color: "#0047AB", fontWeight: 700, margin: "0 0 8px 0" }}>
          No budget configured
        </h3>
        <p style={{ color: "#64748b", maxWidth: "460px", margin: "0 auto" }}>
          This client does not have budget tracking enabled or no budget data has been configured.
        </p>
      </div>
    );
  }

  if (!data || rawVals.length === 0) {
    return <BudgetSkeleton />;
  }

  // Row Extraction matching WebApp.html blueprint
  const conf = getRowData(isRevMode ? 4 : 20);
  const pipe = getRowData(isRevMode ? 5 : 21);
  const nb = getRowData(isRevMode ? 6 : 22);

  const hasPassThroughRow = isRevMode && directCostsMode === "Pass-through";
  const staffDel = getRowData(28, "staff costs - delivery");
  const dirCosts = hasPassThroughRow
    ? getRowData(29, "pass-through costs")
    : new Array(13).fill(0);
  const expDel = getRowData(hasPassThroughRow ? 30 : 29, "other expenses - delivery");

  const staffNonDel = getRowData(39, "staff costs - non-delivery");
  const expNonDel = getRowData(40, "other expenses - non-delivery");

  const preTotalCoS = getRowData(32, "total costs of sale");
  const preGp = getRowData(34, "gross profit", ["%", "margin"]);
  const preTotalOverheads = getRowData(42, "total overheads");
  const preOpProfit = getRowData(46, "operating profit", ["%", "margin"]);
  const isStaffRedacted = Boolean(
    isSenior ||
    (isBudgetRowMasked(28, "staff costs - delivery") &&
      isBudgetRowMasked(39, "staff costs - non-delivery") &&
      (preTotalCoS.some((v) => Math.abs(v) > 0) || preTotalOverheads.some((v) => Math.abs(v) > 0)))
  );

  const totalRev = conf.map((v, i) => v + pipe[i] + nb[i]);
  const totalCoS = isStaffRedacted
    ? preTotalCoS
    : isRevMode
      ? staffDel.map((v, i) => v + dirCosts[i] + expDel[i])
      : staffDel.map((v, i) => v + expDel[i]);
  const gp = isStaffRedacted ? preGp : totalRev.map((v, i) => v - totalCoS[i]);
  const gpMargin = gp.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));

  const totalOverheads = isStaffRedacted
    ? preTotalOverheads
    : staffNonDel.map((v, i) => v + expNonDel[i]);
  const overheadsPct = totalOverheads.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));
  const opProfit = isStaffRedacted ? preOpProfit : gp.map((v, i) => v - totalOverheads[i]);
  const opProfitPct = opProfit.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));
  const staffToIncPct = isStaffRedacted
    ? new Array(13).fill(null)
    : totalRev.map((v, i) => (totalRev[i] ? (staffDel[i] + staffNonDel[i]) / totalRev[i] : 0));

  const showExtraRows = Boolean(allFYData?.years?.[0]?.rows?.length > 32);

  // Month header labels
  const monthHeaders = [];
  for (let m = 0; m < 12; m++) {
    const rawH = rawVals[0]?.[blkStart + m];
    monthHeaders.push(rawH || `M${m + 1}`);
  }

  // Construct structured rows matching renderViewBudget
  const tableRows = [];

  const addSpacer = (height = 6) => {
    tableRows.push({ type: "spacer", height });
  };

  const addSectionHeader = (label) => {
    tableRows.push({ type: "section", label, height: 22 });
  };

  const addDataRow = (label, dataArr, isCurrency, isBigTotal, isMargin, bg, color, isBold = false, isRedacted = false) => {
    let accentBar = null;
    const l = String(label || "").toLowerCase();
    if (l.includes("gross profit margin") || l.includes("gross profit %")) accentBar = "#e69138";
    else if (l.includes("overheads as %") || l.includes("overheads %")) accentBar = "#45818e";
    else if (l.includes("operating profit %")) accentBar = "#1155cc";
    else if (l.includes("staff costs to") || l.includes("staff ratio")) accentBar = "#64748b";

    tableRows.push({
      type: "data",
      label,
      data: dataArr,
      isCurrency,
      isBigTotal,
      isMargin,
      isRedacted,
      accentBar,
      bg: bg || "#ffffff",
      color: color || "#0047AB",
      isBold: isBigTotal || isBold,
      height: isBigTotal ? 32 : (isMargin ? 21 : 25),
      fontSize: isBigTotal ? 13 : (isMargin ? 11 : 11.5),
    });
  };

  const perfHasNB = hasNBToFindInPerformance(allFYData);
  const budHasNB = hasNBToFindInBudget(data, isRevMode);
  const showNBToFind = budHasNB === true || perfHasNB === true || (budHasNB === null && perfHasNB === null);

  addSpacer(15);
  addSectionHeader(isRevMode ? "Revenue" : "Income");
  addDataRow(isRevMode ? "Confirmed revenue" : "Confirmed income", conf, true, false, false, "#ffffff", "#0047AB");
  addDataRow(isRevMode ? "Pipeline revenue" : "Pipeline income", pipe, true, false, false, "#ffffff", "#0047AB");
  if (showNBToFind) {
    addDataRow(isRevMode ? "New business to find revenue" : "New business to find income", nb, true, false, false, "#ffffff", "#0047AB");
  }
  addSpacer(6);
  addDataRow(isRevMode ? "Total revenue" : "Total income", totalRev, true, true, false, "#9900ff", "#ffffff");
  addSpacer(20);

  addSectionHeader("Costs of sale");
  addDataRow("Staff costs - delivery", staffDel, true, false, false, "#ffffff", "#0047AB", false, isStaffRedacted);
  if (isRevMode && directCostsMode === "Pass-through") {
    addDataRow("Pass-through costs", dirCosts, true, false, false, "#ffffff", "#0047AB");
  }
  addDataRow("Other expenses - delivery", expDel, true, false, false, "#ffffff", "#0047AB");
  addSpacer(4);
  addDataRow("Total costs of sale", totalCoS, true, false, false, "#ffffff", "#0047AB", true);
  addSpacer(12);
  addDataRow("Gross profit", gp, true, true, false, "#e69138", "#ffffff");
  addSpacer(10);
  addDataRow("Gross profit margin %", gpMargin, false, false, true, "#ffffff", "#0047AB");
  addSpacer(16);

  addSectionHeader("Overheads");
  addDataRow("Staff costs - non-delivery", staffNonDel, true, false, false, "#ffffff", "#0047AB", false, isStaffRedacted);
  addDataRow("Other expenses - non-delivery", expNonDel, true, false, false, "#ffffff", "#0047AB");
  addSpacer(20);
  addDataRow("Total overheads", totalOverheads, true, true, false, "#45818e", "#ffffff");
  addSpacer(12);
  addDataRow(isRevMode ? "Overheads as % of revenue" : "Overheads as % of income", overheadsPct, false, false, true, "#ffffff", "#0047AB");
  addSpacer(20);

  addDataRow("Operating profit", opProfit, true, true, false, "#1155cc", "#ffffff");
  addSpacer(12);
  addDataRow("Operating profit %", opProfitPct, false, false, true, "#ffffff", "#0047AB");

  if (showExtraRows && !isStaffRedacted) {
    addSpacer(18);
    addDataRow(isRevMode ? "Staff costs to revenue %" : "Staff costs to income %", staffToIncPct, false, false, true, "#ffffff", "#0047AB");
  } else if (showExtraRows && isStaffRedacted) {
    addSpacer(18);
    addDataRow(isRevMode ? "Staff costs to revenue %" : "Staff costs to income %", staffToIncPct, false, false, true, "#ffffff", "#0047AB", false, true);
  }

  const selectStyle = {
    padding: "5px 12px",
    borderRadius: "6px",
    border: "1px solid #cbd5e1",
    fontSize: "13px",
    color: "#1e293b",
    background: "#ffffff",
    cursor: "pointer",
    outline: "none",
    fontWeight: 600,
    fontFamily: "'Kumbh Sans', sans-serif",
  };

  const handleDownloadCSV = () => {
    const dateStr = new Date().toISOString().split("T")[0];
    const yearLabel = activeFyLabel.replace(/\s+/g, "_");
    const exportRows = [];
    exportRows.push([`Budget overview: ${activeFyLabel}`]);
    exportRows.push([]);
    exportRows.push(["Metric", ...monthHeaders, "", "Total"]);
    tableRows.forEach((r) => {
      if (r.type === "section") {
        exportRows.push([r.label]);
      } else if (r.type !== "spacer") {
        if (r.isRedacted) {
          exportRows.push([r.label, ...Array(12).fill("—"), "", "—"]);
          return;
        }
        const rowVals = Array.from({ length: 12 }).map((_, mIdx) => {
          const val = r.data[mIdx];
          return r.isCurrency ? formatMoney(val) : formatPct(val);
        });
        const totalVal = r.isCurrency ? formatMoney(r.data[12]) : formatPct(r.data[12]);
        exportRows.push([r.label, ...rowVals, "", totalVal]);
      }
    });

    downloadCsv(`Pulse_Budget_Overview_${yearLabel}_${dateStr}.csv`, exportRows);
  };

  return (
    <div
      style={{
        width: "100%",
        display: "flex",
        flexDirection: "column",
        gap: "1rem",
        padding: "0.5rem 0 3rem 0",
      }}
    >
      {/* Action Bar Header */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
          <h2
            style={{
              fontSize: "1.4rem",
              fontWeight: 700,
              color: "#0047AB",
              margin: 0,
              fontFamily: "'Kumbh Sans', sans-serif",
            }}
          >
            Budget overview
          </h2>
          <span
            style={{
              fontSize: "11px",
              fontWeight: 700,
              color: "#0047AB",
              background: "rgba(0, 71, 171, 0.08)",
              padding: "2px 8px",
              borderRadius: "4px",
            }}
          >
            {activeFyLabel}
          </span>
        </div>

        {/* Controls */}
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          {(() => {
            const noteKey = buildScreenNoteKey("budget", activeFyLabel);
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
                    entityType: "budget",
                    entityKey: noteKey,
                    entityLabel: `Budget — ${activeFyLabel}`,
                    drawerTitle: "Budget notes",
                    contextMeta: { fyLabel: activeFyLabel, subView: "viewBudget" },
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
            title="Refresh budget data"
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
        </div>
      </div>

      {/* Main Budget Table with Navigation Arrows */}
      <div style={{ position: "relative", width: "100%", display: "flex", alignItems: "center" }}>
        {selectedYearIdx > 0 && (
          <button
            type="button"
            className="fy-nav-arrow-left"
            onClick={() => setUserYearIdx(Math.max(0, selectedYearIdx - 1))}
            title="Previous Year"
            style={{
              position: "absolute",
              left: "-42px",
              top: "50%",
              transform: "translateY(-50%)",
              background: "transparent",
              color: "#a2c4c9",
              border: "none",
              fontSize: "2.8rem",
              fontWeight: "bold",
              cursor: "pointer",
              padding: "0",
              zIndex: 10,
              lineHeight: 1,
              userSelect: "none",
              transition: "color 0.2s",
            }}
            onMouseEnter={(e) => (e.currentTarget.style.color = "#8fb5bb")}
            onMouseLeave={(e) => (e.currentTarget.style.color = "#a2c4c9")}
          >
            ‹
          </button>
        )}

        <div
          className="fy-table-scroll-wrapper"
          style={{
            background: "#ffffff",
            borderRadius: "8px",
            boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
            border: "1px solid #e2e8f0",
            overflow: "hidden",
            width: "100%",
          }}
        >
          <div style={{ overflowX: "auto", width: "100%" }}>
            <table
              className="fy-main-table"
              style={{
                width: "100%",
                minWidth: "980px",
                tableLayout: "fixed",
                borderCollapse: "separate",
                borderSpacing: 0,
                fontSize: "11.5px",
                fontFamily: "'Kumbh Sans', sans-serif",
              }}
            >
              <thead>
                <tr style={{ background: "#0047AB", color: "#ffffff", height: "31px" }}>
                  <th
                    style={{
                      padding: "6px 10px",
                      textAlign: "left",
                      fontWeight: 700,
                      width: "19%",
                      position: "sticky",
                      left: 0,
                      background: "#0047AB",
                      zIndex: 3,
                      fontSize: "12px",
                    }}
                  >
                    {/* Empty top-left cell */}
                  </th>
                  {monthHeaders.map((mLabel, idx) => (
                    <th
                      key={idx}
                      style={{
                        padding: "6px 4px",
                        textAlign: "right",
                        fontWeight: 700,
                        fontSize: "11.5px",
                        width: "6.1%",
                        background: "#0047AB",
                      }}
                    >
                      {mLabel}
                    </th>
                  ))}
                  {/* Total Column */}
                  <th
                    style={{
                      padding: "6px 10px",
                      textAlign: "right",
                      fontWeight: 800,
                      fontSize: "12px",
                      width: "7.8%",
                      background: "#0047AB",
                      borderLeft: "1px solid #cbd5e1",
                    }}
                  >
                    Total
                  </th>
                </tr>
              </thead>

              <tbody>
                {tableRows.map((r, rIdx) => {
                  if (r.type === "spacer") {
                    return (
                      <tr key={rIdx} style={{ height: `${r.height}px`, lineHeight: 0 }}>
                        <td
                          style={{
                            padding: 0,
                            background: "#ffffff",
                            position: "sticky",
                            left: 0,
                            zIndex: 2,
                            border: "none",
                          }}
                        />
                        {Array.from({ length: 12 }).map((_, cIdx) => (
                          <td key={cIdx} style={{ padding: 0, background: "#ffffff", border: "none" }} />
                        ))}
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

                  if (r.type === "section") {
                    return (
                      <tr key={rIdx} style={{ height: "26px", borderBottom: "1px solid #f1f5f9" }}>
                        <td
                          style={{
                            padding: "5px 10px",
                            paddingLeft: "10px",
                            textAlign: "left",
                            fontWeight: 700,
                            fontSize: "11px",
                            textTransform: "uppercase",
                            letterSpacing: "0.6px",
                            color: "#0047AB",
                            position: "sticky",
                            left: 0,
                            background: "#ffffff",
                            zIndex: 2,
                            boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                          }}
                        >
                          {r.label}
                        </td>
                        {Array.from({ length: 12 }).map((_, cIdx) => (
                          <td key={cIdx} style={{ padding: 0, background: "#ffffff", border: "none" }} />
                        ))}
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

                  // Data Row
                  const isBigTotal = r.isBigTotal;
                  const rowBg = r.bg;
                  const rowColor = r.color;
                  const isBold = r.isBold;
                  const isMargin = r.isMargin;
                  const rowHeight = isBigTotal ? "32px" : isMargin ? "21px" : "25px";
                  const fontSize = isBigTotal ? "13px" : isMargin ? "11px" : "11.5px";
                  const borderBottom = isBigTotal ? "2px solid #cbd5e1" : "1px solid #f1f5f9";

                  return (
                    <tr
                      key={rIdx}
                      style={{
                        height: rowHeight,
                        background: isBigTotal ? rowBg : "#ffffff",
                        borderBottom,
                        fontWeight: isBold ? 700 : 400,
                      }}
                    >
                      {/* Line item label (Col A) */}
                      <td
                        style={{
                          padding: isMargin ? "2px 10px" : "4.5px 10px",
                          paddingLeft: isMargin ? "20px" : isBigTotal ? "10px" : "16px",
                          textAlign: "left",
                          color: isBigTotal ? "#ffffff" : rowColor,
                          fontWeight: isBold ? 700 : 400,
                          fontStyle: isMargin ? "italic" : "normal",
                          fontSize: fontSize,
                          position: "sticky",
                          left: 0,
                          background: isBigTotal ? rowBg : "#ffffff",
                          borderLeft: isMargin && r.accentBar ? `4px solid ${r.accentBar}` : "none",
                          zIndex: 2,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                        }}
                        title={r.label}
                      >
                        {r.label}
                      </td>

                      {/* 12 Month values */}
                      {Array.from({ length: 12 }).map((_, mIdx) => {
                        const val = r.data[mIdx];
                        const displayVal = r.isRedacted ? "—" : (r.isCurrency ? formatMoney(val) : formatPct(val));

                        if (isBigTotal) {
                          return (
                            <td
                              key={mIdx}
                              style={{
                                padding: "4.5px 4px",
                                textAlign: "right",
                                color: "#ffffff",
                                fontSize: "13px",
                                fontWeight: 700,
                                background: "transparent",
                                whiteSpace: "nowrap",
                                fontVariantNumeric: "tabular-nums",
                              }}
                            >
                              {displayVal}
                            </td>
                          );
                        }

                        if (isMargin) {
                          const threshBg = r.isRedacted ? null : getMarginColor(r.label, val);
                          return (
                            <td
                              key={mIdx}
                              style={{
                                padding: "1px 2px",
                                background: "#ffffff",
                                textAlign: "right",
                                height: "21px",
                              }}
                            >
                              <div
                                style={{
                                  display: "inline-block",
                                  width: "100%",
                                  padding: "1.5px 3px",
                                  borderRadius: "4px",
                                  background: threshBg || "transparent",
                                  color: "#0047AB",
                                  border: threshBg ? "1.5px solid #ffffff" : "none",
                                  fontStyle: "italic",
                                  fontSize: "11px",
                                  fontWeight: 700,
                                  fontVariantNumeric: "tabular-nums",
                                  boxSizing: "border-box",
                                }}
                              >
                                {displayVal}
                              </div>
                            </td>
                          );
                        }

                        return (
                          <td
                            key={mIdx}
                            style={{
                              padding: "4.5px 4px",
                              textAlign: "right",
                              background: "#ffffff",
                              color: rowColor,
                              fontWeight: isBold ? 700 : 400,
                              fontStyle: isMargin ? "italic" : "normal",
                              fontSize: fontSize,
                              whiteSpace: "nowrap",
                              fontVariantNumeric: "tabular-nums",
                            }}
                          >
                            {displayVal}
                          </td>
                        );
                      })}

                      {/* Total cell (Continuous unbroken Total column shading) */}
                      {(() => {
                        const totalVal = r.data[12];
                        const displayTotal = r.isRedacted ? "—" : (r.isCurrency ? formatMoney(totalVal) : formatPct(totalVal));
                        const totalColBg = "rgba(0, 71, 171, 0.04)";

                        if (isBigTotal) {
                          return (
                            <td
                              style={{
                                padding: "4.5px 10px",
                                textAlign: "right",
                                background: "transparent",
                                borderLeft: "1px solid #cbd5e1",
                                color: "#ffffff",
                                fontWeight: 800,
                                fontSize: "13px",
                                whiteSpace: "nowrap",
                                fontVariantNumeric: "tabular-nums",
                              }}
                            >
                              {displayTotal}
                            </td>
                          );
                        }

                        if (isMargin) {
                          const totalThreshBg = r.isRedacted ? null : getMarginColor(r.label, totalVal);
                          return (
                            <td
                              style={{
                                padding: "1px 2px",
                                background: totalColBg,
                                borderLeft: "1px solid #cbd5e1",
                                textAlign: "right",
                                height: "21px",
                              }}
                            >
                              <div
                                style={{
                                  display: "inline-block",
                                  width: "100%",
                                  padding: "1.5px 6px",
                                  borderRadius: "4px",
                                  background: totalThreshBg || "transparent",
                                  color: "#0047AB",
                                  border: totalThreshBg ? `1.5px solid ${totalColBg}` : "none",
                                  fontStyle: "italic",
                                  fontSize: "11px",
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
                            style={{
                              padding: "4.5px 10px",
                              textAlign: "right",
                              background: totalColBg,
                              borderLeft: "1px solid #cbd5e1",
                              color: "#0047AB",
                              fontWeight: isBold ? 700 : 600,
                              fontStyle: isMargin ? "italic" : "normal",
                              fontSize: fontSize,
                              whiteSpace: "nowrap",
                              fontVariantNumeric: "tabular-nums",
                            }}
                          >
                            {displayTotal}
                          </td>
                        );
                      })()}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        {selectedYearIdx < 2 && (
          <button
            type="button"
            className="fy-nav-arrow-right"
            onClick={() => setUserYearIdx(Math.min(2, selectedYearIdx + 1))}
            title="Next Year"
            style={{
              position: "absolute",
              right: "-42px",
              top: "50%",
              transform: "translateY(-50%)",
              background: "transparent",
              color: "#a2c4c9",
              border: "none",
              fontSize: "2.8rem",
              fontWeight: "bold",
              cursor: "pointer",
              padding: "0",
              zIndex: 10,
              lineHeight: 1,
              userSelect: "none",
              transition: "color 0.2s",
            }}
            onMouseEnter={(e) => (e.currentTarget.style.color = "#8fb5bb")}
            onMouseLeave={(e) => (e.currentTarget.style.color = "#a2c4c9")}
          >
            ›
          </button>
        )}
      </div>

      <style jsx>{`
      @media (orientation: landscape) and (max-width: 1024px) {
        .fy-table-scroll-wrapper {
          margin: 0 !important;
          width: 100% !important;
        }
        .fy-nav-arrow-left {
          left: -32px !important;
          font-size: 2.4rem !important;
        }
        .fy-nav-arrow-right {
          right: -32px !important;
          font-size: 2.4rem !important;
        }
      }
      @media (max-width: 768px) and (orientation: portrait) {
        .fy-nav-arrow-left {
          left: 2px !important;
          font-size: 2.2rem !important;
        }
        .fy-nav-arrow-right {
          right: 2px !important;
          font-size: 2.2rem !important;
        }
        .fy-table-scroll-wrapper {
          margin: 0 24px !important;
          width: calc(100% - 48px) !important;
        }
      }
    `}</style>
    </div>
  );
}
