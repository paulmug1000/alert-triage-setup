import React, { useState, useMemo } from "react";
import { BudgetSkeleton } from "../Skeleton";
import { formatMoney as universalFormatMoney, parseMoney as universalParseMoney, hasNBToFindInPerformance, hasNBToFindInBudget } from "../../services/deepDiveHelper";
import { downloadCsv } from "../../utils/helpers";
import PulseNoteTrigger from "./PulseNoteTrigger";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { buildScreenNoteKey } from "../../utils/pulseNotesKeys";

export default function BudgetVarianceView({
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
  const [viewMode, setViewMode] = useState("ytd"); // 'month' | 'ytd' | 'fy'
  const [userMonthIdx, setUserMonthIdx] = useState(null);
  const [userYearIdx, setUserYearIdx] = useState(null);
  const { openNotes, getEntitySummary } = usePulseNotes();

  const defaultYearIdx = useMemo(() => {
    if (allFYData?.currentYearIdx !== undefined && allFYData.currentYearIdx > 0) {
      return Math.min(2, Math.max(0, allFYData.currentYearIdx - 1));
    }
    if (data?.currentYearIdx !== undefined) {
      return Math.min(2, Math.max(0, data.currentYearIdx));
    }
    return 1; // Default to Year 2 (FY27)
  }, [allFYData?.currentYearIdx, data?.currentYearIdx]);

  const selectedYearIdx = userYearIdx !== null ? userYearIdx : defaultYearIdx;

  const rawVals = data?.rawVals || [];
  const mathVals = data?.mathVals || rawVals;

  const years = useMemo(() => allFYData?.years || [], [allFYData?.years]);
  const activeYearIdx = Math.min(Math.max(0, selectedYearIdx + 1), Math.max(0, years.length - 1));
  const activeYear = years[activeYearIdx] || years[0];

  const months = useMemo(() => {
    return activeYear?.headerMonths || [
      "Month 1", "Month 2", "Month 3", "Month 4", "Month 5", "Month 6",
      "Month 7", "Month 8", "Month 9", "Month 10", "Month 11", "Month 12"
    ];
  }, [activeYear?.headerMonths]);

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

  // Default to previous calendar month
  const defaultMonthIdx = useMemo(() => {
    if (!months || months.length === 0) return 0;
    const now = new Date();
    const currMonthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    let prevIdx = -1;
    for (let i = 0; i < months.length; i++) {
      const mLabel = months[i];
      const match = String(mLabel).trim().match(/^([a-zA-Z]{3})[\s\-](\d{2,4})$/);
      if (match) {
        const monthsMap = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
        const monthNum = monthsMap[match[1].toLowerCase()];
        let yr = parseInt(match[2], 10);
        if (yr < 100) yr += 2000;
        const d = new Date(yr, monthNum, 1);
        if (d.getTime() < currMonthStart) {
          prevIdx = i;
        }
      }
    }
    return prevIdx !== -1 ? prevIdx : 0;
  }, [months]);

  const selectedMonthIdx = userMonthIdx !== null ? userMonthIdx : defaultMonthIdx;

  const formatShortMonth = (mLabel) => {
    const s = String(mLabel || "").trim();
    const match = s.match(/^([a-zA-Z]{3})[a-zA-Z]*[\s\-]+(\d{2,4})$/);
    if (match) {
      const mon = match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase();
      const yr = match[2].slice(-2);
      return `${mon} ${yr}`;
    }
    return s;
  };

  const maxYearIdx = years.length > 1 ? Math.min(2, years.length - 2) : 2;
  const canGoLeft = viewMode === "month" ? (selectedMonthIdx > 0 || selectedYearIdx > 0) : selectedYearIdx > 0;
  const canGoRight = viewMode === "month" ? (selectedMonthIdx < months.length - 1 || selectedYearIdx < maxYearIdx) : selectedYearIdx < maxYearIdx;

  const handleNavLeft = () => {
    if (viewMode === "month") {
      if (selectedMonthIdx > 0) {
        setUserMonthIdx(selectedMonthIdx - 1);
      } else if (selectedYearIdx > 0) {
        const prevYearIdx = selectedYearIdx - 1;
        const prevActiveYearIdx = Math.min(Math.max(0, prevYearIdx + 1), Math.max(0, years.length - 1));
        const prevMonthsLen = years[prevActiveYearIdx]?.headerMonths?.length || 12;
        setUserYearIdx(prevYearIdx);
        setUserMonthIdx(Math.max(0, prevMonthsLen - 1));
      }
    } else {
      setUserYearIdx(Math.max(0, selectedYearIdx - 1));
      setUserMonthIdx(null);
    }
  };

  const handleNavRight = () => {
    if (viewMode === "month") {
      if (selectedMonthIdx < months.length - 1) {
        setUserMonthIdx(selectedMonthIdx + 1);
      } else if (selectedYearIdx < maxYearIdx) {
        setUserYearIdx(selectedYearIdx + 1);
        setUserMonthIdx(0);
      }
    } else {
      setUserYearIdx(Math.min(maxYearIdx, selectedYearIdx + 1));
      setUserMonthIdx(null);
    }
  };

  const isRevMode = useMemo(() => {
    if (keyData?.outgoingsMeta?.mode) {
      return !keyData.outgoingsMeta.mode.toLowerCase().includes("income");
    }
    const allLabels = (years[0]?.rows || []).map((r) => String(r.label || "").toLowerCase());
    return !allLabels.some((l) => l.includes("confirmed income") || l.includes("total income"));
  }, [keyData, years]);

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

  const currencySymbol = propCurrencySymbol || keyData?.currencySymbol || "£";
  const thousandsSeparator = propThousandsSeparator || keyData?.thousandsSeparator || ",";

  const parseMoney = (val) => {
    if (typeof val === "number") return isNaN(val) ? 0 : val;
    if (!val || val === "—" || val === "–" || val === "-") return 0;
    const s = String(val).trim();
    if (s.includes("%")) {
      const isParenNeg = s.startsWith("(") && s.endsWith(")");
      const clean = s.replace(/[()%]/g, "").trim();
      const p = parseFloat(clean);
      return isNaN(p) ? 0 : (p / 100) * (isParenNeg ? -1 : 1);
    }
    return universalParseMoney(val);
  };

  const formatMoney = (val) => {
    return universalFormatMoney(val, 0, currencySymbol, thousandsSeparator);
  };

  const formatPct = (val) => `${Math.round((val || 0) * 100)}%`;

  const cleanStr = (s) => String(s || "").toLowerCase().replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();

  // Budget metric getter
  const blkStart = selectedYearIdx === 0 ? 6 : (selectedYearIdx === 1 ? 21 : 36);
  const resolveBudRowIdx = (rawRowIdx, fallbackLabel = "", excludeTerms = []) => {
    let effectiveRowIdx = rawRowIdx;
    const matchesRow = (r) => {
      const l = cleanStr(r?.[0]);
      if (!l) return false;
      if (excludeTerms.some((term) => l.includes(cleanStr(term)))) return false;
      if (l.includes(cleanStr(fallbackLabel))) return true;
      if (cleanStr(fallbackLabel) === "total costs of sale" && l.includes("total cost of sales")) return true;
      return false;
    };
    if (fallbackLabel && (!rawVals[rawRowIdx] || !matchesRow(rawVals[rawRowIdx]))) {
      const foundIdx = rawVals.findIndex((r) => matchesRow(r));
      if (foundIdx !== -1) effectiveRowIdx = foundIdx;
    }
    return effectiveRowIdx;
  };

  const getBud = (rawRowIdx, fallbackLabel = "", excludeTerms = []) => {
    const effectiveRowIdx = resolveBudRowIdx(rawRowIdx, fallbackLabel, excludeTerms);
    const targetRow = rawVals[effectiveRowIdx];
    if (!targetRow) return new Array(12).fill(0);
    const row = [];
    for (let m = 0; m < 12; m++) {
      let val = parseFloat(mathVals?.[effectiveRowIdx]?.[blkStart + m]);
      if (isNaN(val)) {
        val = universalParseMoney(targetRow?.[blkStart + m], thousandsSeparator);
      }
      row.push(val);
    }
    return row;
  };

  const findActRow = (labelMatch, excludeTerms = []) => {
    const target = cleanStr(labelMatch);
    return activeYear?.rows?.find((row) => {
      const l = cleanStr(row.label);
      if (excludeTerms.some((term) => l.includes(cleanStr(term)))) return false;
      if (l.includes(target)) return true;
      if (target === "total costs of sale" && l.includes("total cost of sales")) return true;
      if (target === "direct costs" || target === "pass-through costs") {
        return l.includes("direct costs") || l.includes("pass-through costs");
      }
      if (target === "staff costs - delivery") {
        return l.includes("staff costs") && l.includes("delivery") && !l.includes("non");
      }
      if (target === "other expenses - delivery") {
        return (l.includes("other expenses") || l.includes("expenses")) && l.includes("delivery") && !l.includes("non");
      }
      if (target === "staff costs - non-delivery") {
        return l.includes("staff costs") && (l.includes("non-delivery") || l.includes("nondelivery") || l.includes("non delivery"));
      }
      if (target === "other expenses - non-delivery") {
        return (l.includes("other expenses") || l.includes("expenses")) && (l.includes("non-delivery") || l.includes("nondelivery") || l.includes("non delivery"));
      }
      return false;
    });
  };

  // Actual metric getter from activeYear in performanceData
  const getAct = (labelMatch, excludeTerms = []) => {
    const r = findActRow(labelMatch, excludeTerms);
    if (!r) return new Array(12).fill(0);
    return Array.from({ length: 12 }, (_, m) => {
      if (typeof r.monthlyMath?.[m] === "number") return r.monthlyMath[m];
      const v = r.monthlyValues?.[m] ?? r.monthVals?.[m];
      return universalParseMoney(v, thousandsSeparator);
    });
  };

  const isStaffRedacted = useMemo(() => {
    if (isSenior) return true;
    const actStaffDel = findActRow("staff costs - delivery");
    const actStaffNonDel = findActRow("staff costs - non-delivery");
    const actMasked = Boolean(
      actStaffDel &&
      Array.from({ length: 12 }).every((_, m) => {
        const mv = actStaffDel.monthlyValues?.[m] ?? actStaffDel.monthVals?.[m];
        return (mv === undefined || mv === "" || mv === "—") && actStaffDel.monthlyMath?.[m] == null;
      }) &&
      (!actStaffNonDel || Array.from({ length: 12 }).every((_, m) => {
        const mv = actStaffNonDel.monthlyValues?.[m] ?? actStaffNonDel.monthVals?.[m];
        return (mv === undefined || mv === "" || mv === "—") && actStaffNonDel.monthlyMath?.[m] == null;
      }))
    );
    const budDelIdx = resolveBudRowIdx(28, "staff costs - delivery");
    const budNonDelIdx = resolveBudRowIdx(39, "staff costs - non-delivery");
    const isBudRowBlank = (idx) => {
      const r = rawVals[idx];
      if (!r) return false;
      for (let m = 0; m < 12; m++) {
        const rawCell = String(r?.[blkStart + m] ?? "").trim();
        const mathCell = mathVals?.[idx]?.[blkStart + m];
        const hasMath = typeof mathCell === "number" ? Number.isFinite(mathCell) : (String(mathCell ?? "").trim() !== "" && !isNaN(parseFloat(mathCell)));
        if ((rawCell !== "" && rawCell !== "—") || hasMath) return false;
      }
      return true;
    };
    return actMasked || (isBudRowBlank(budDelIdx) && isBudRowBlank(budNonDelIdx));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSenior, activeYear, rawVals, mathVals, blkStart]);

  const mapMetrics = (arrGet, isBud) => {
    const conf = isBud
      ? getBud(isRevMode ? 4 : 20, isRevMode ? "confirmed revenue" : "confirmed income")
      : getAct(isRevMode ? "confirmed revenue" : "confirmed income");
    const pipe = isBud
      ? getBud(isRevMode ? 5 : 21, isRevMode ? "pipeline revenue" : "pipeline income")
      : getAct(isRevMode ? "pipeline revenue" : "pipeline income");
    const nb = isBud
      ? getBud(isRevMode ? 6 : 22, "new business to find")
      : getAct("new business to find");

    const hasPassThroughRow = isRevMode && directCostsMode === "Pass-through";
    const staffDel = isBud
      ? getBud(28, "staff costs - delivery")
      : getAct("staff costs - delivery");
    const dirCosts = hasPassThroughRow
      ? (isBud ? getBud(29, "pass-through costs") : getAct("pass-through costs"))
      : new Array(12).fill(0);
    const expDel = isBud
      ? getBud(hasPassThroughRow ? 30 : 29, "other expenses - delivery")
      : getAct("other expenses - delivery");

    const staffNonDel = isBud
      ? getBud(39, "staff costs - non-delivery")
      : getAct("staff costs - non-delivery");
    const expNonDel = isBud
      ? getBud(40, "other expenses - non-delivery")
      : getAct("other expenses - non-delivery");

    const totalRev = conf.map((v, i) => v + pipe[i] + nb[i]);
    const totalCoS = isStaffRedacted
      ? (isBud ? getBud(32, "total costs of sale") : getAct("total costs of sale"))
      : isRevMode
        ? staffDel.map((v, i) => v + dirCosts[i] + expDel[i])
        : staffDel.map((v, i) => v + expDel[i]);
    const gp = isStaffRedacted
      ? (isBud ? getBud(34, "gross profit", ["%", "margin"]) : getAct("gross profit", ["%", "margin"]))
      : totalRev.map((v, i) => v - totalCoS[i]);

    const totalOverheads = isStaffRedacted
      ? (isBud ? getBud(42, "total overheads") : getAct("total overheads"))
      : staffNonDel.map((v, i) => v + expNonDel[i]);
    const opProfit = isStaffRedacted
      ? (isBud ? getBud(46, "operating profit", ["%", "margin"]) : getAct("operating profit", ["%", "margin"]))
      : gp.map((v, i) => v - totalOverheads[i]);

    const gpMargin = totalRev.map((r, i) => (r ? gp[i] / r : 0));
    const overheadsPct = totalRev.map((r, i) => (r ? totalOverheads[i] / r : 0));
    const opProfitPct = totalRev.map((r, i) => (r ? opProfit[i] / r : 0));
    const staffToIncPct = isStaffRedacted
      ? new Array(12).fill(null)
      : totalRev.map((r, i) => (r ? (staffDel[i] + staffNonDel[i]) / r : 0));

    return {
      conf, pipe, nb, totalRev,
      staffDel, dirCosts, expDel, totalCoS,
      gp,
      gpMargin,
      staffNonDel, expNonDel, totalOverheads,
      overheadsPct,
      opProfit,
      opProfitPct,
      staffToIncPct,
    };
  };

  const budMetrics = mapMetrics(getBud, true);
  const actMetrics = mapMetrics(getAct, false);

  const sumArr = (arr, limit) => arr.slice(0, limit).reduce((a, b) => a + b, 0);

  const getMarginColor = (label, numVal) => {
    const t = allFYData?.thresholds || keyData?.thresholds || [];
    const parseT = (idx, def) => {
      const v = t[idx];
      if (v === undefined || v === null || v === "") return def;
      if (typeof v === "number") return v > 1 ? v / 100 : v;
      const n = parseFloat(String(v).replace(/%/g, "").trim());
      return isNaN(n) ? def : (String(v).includes("%") || n > 1 ? n / 100 : n);
    };

    const l = (label || "").toLowerCase();
    if (l.includes("gross profit margin")) {
      const z42 = parseT(0, 0.495);
      const z43 = parseT(1, 0.445);
      if (numVal < z43) return "#f4cccc";
      if (numVal <= z42) return "#fce5cd";
      return "#d9ead3";
    }
    if (l.includes("overheads as %")) {
      const z47 = parseT(5, 0.309);
      const z48 = parseT(6, 0);
      if (numVal > z47) return "#f4cccc";
      if (numVal >= z48) return "#d9ead3";
      return "#fce5cd";
    }
    if (l.includes("operating profit %")) {
      const z52 = parseT(10, 0.145);
      const z53 = parseT(11, 0.05);
      if (numVal < z53) return "#f4cccc";
      if (numVal <= z52) return "#fce5cd";
      return "#d9ead3";
    }
    if (l.includes("staff costs to") || l.includes("staff ratio")) {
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

  const getVarCells = (actVal, budVal, isCost, isMargin, hideVariance, rowBg) => {
    if (isMargin || hideVariance) {
      return [
        { v: "", bg: rowBg, color: rowBg },
        { v: "", bg: rowBg, color: rowBg },
      ];
    }

    const diffAmount = isCost ? (budVal - actVal) : (actVal - budVal);
    const isGood = diffAmount >= 0;
    const cellBg = isGood ? "#d9ead3" : "#f4cccc";

    if (budVal === 0 && actVal === 0) {
      return [
        { v: formatMoney(0), bg: "#d9ead3", color: "#0047AB" },
        { v: "0%", bg: "#d9ead3", color: "#0047AB" },
      ];
    }
    if (budVal === 0) {
      return [
        { v: formatMoney(diffAmount), bg: cellBg, color: "#cc0000" },
        { v: "!", bg: "#f4cccc", color: "#cc0000" },
      ];
    }

    const pct = diffAmount / Math.abs(budVal);
    return [
      { v: formatMoney(diffAmount), bg: cellBg, color: "#0047AB" },
      { v: `${Math.round(pct * 100)}%`, bg: cellBg, color: "#0047AB" },
    ];
  };

  if (error && (!data || rawVals.length === 0)) {
    return (
      <div style={{ background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", padding: "1.5rem", color: "#991b1b", margin: "1rem 0" }}>
        <h4 style={{ margin: "0 0 6px 0", fontWeight: 700 }}>Unable to load budget data</h4>
        <p style={{ margin: "0 0 12px 0", fontSize: "14px" }}>{error}</p>
        <button onClick={onRefresh} style={{ padding: "6px 14px", background: "#dc2626", color: "#ffffff", border: "none", borderRadius: "6px", cursor: "pointer", fontWeight: 600 }}>
          Try again
        </button>
      </div>
    );
  }

  if (data && data.hasBudget === false) {
    return (
      <div style={{ background: "#ffffff", borderRadius: "8px", padding: "3rem 2rem", boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)", border: "1px solid #e2e8f0", textAlign: "center", fontFamily: "'Kumbh Sans', sans-serif" }}>
        <h3 style={{ color: "#0047AB", fontWeight: 700, margin: "0 0 8px 0" }}>No budget configured</h3>
        <p style={{ color: "#64748b", maxWidth: "460px", margin: "0 auto" }}>This client does not have budget tracking enabled.</p>
      </div>
    );
  }

  if (!data || rawVals.length === 0) {
    return <BudgetSkeleton />;
  }

  const limit = viewMode === "month" ? 1 : viewMode === "ytd" ? selectedMonthIdx + 1 : 12;
  const displayedMonths = viewMode === "month" ? [months[selectedMonthIdx]] : months.slice(0, limit);
  const numTotalCols = viewMode === "month" ? 6 : displayedMonths.length + 7;

  const colPercents = (() => {
    if (viewMode === "month") {
      return {
        colA: "36%",
        act: "15%",
        gap1: "2%",
        bud: "15%",
        gap2: "2%",
        varAmt: "15%",
        varPct: "15%",
      };
    }
    if (viewMode === "fy") {
      // 12 months + Col A + 3 gaps + Act + Bud + Var £ + Var % = 20 columns
      // Col A: 16%, 12 months @ 5.0% = 60%, 3 gaps @ 0.6% = 1.8%, Act 5.6%, Bud 5.6%, Var £ 5.6%, Var % 5.4% -> 100%
      return {
        colA: "16%",
        month: "5.0%",
        gap: "0.6%",
        act: "5.6%",
        bud: "5.6%",
        varAmt: "5.6%",
        varPct: "5.4%",
      };
    }
    // YTD mode: clean fixed column widths that take up only as much space as they actually need
    return {
      colA: "220px",
      month: "96px",
      gap: "10px",
      act: "110px",
      bud: "110px",
      varAmt: "95px",
      varPct: "85px",
    };
  })();

  const getMonthIsAct = (mIdx) => {
    const statuses = activeYear?.statusValues || activeYear?.monthStatuses || [];
    const st = String(statuses[mIdx] || (mIdx < 6 ? "actual" : "forecast")).trim().toLowerCase();
    return st === "actual";
  };

  const getMonthStatusText = (mIdx) => {
    const statuses = activeYear?.statusValues || activeYear?.monthStatuses || [];
    const st = String(statuses[mIdx] || (mIdx < 6 ? "Actual" : "Forecast")).trim();
    return st.toLowerCase() === "actual" ? "Actual" : st.toLowerCase() === "forecast" ? "Forecast" : st;
  };

  // Build the structured rows matching renderBudgetAnalysis
  const tableRows = [];

  const addSpacer = (height = 6) => {
    tableRows.push({ type: "spacer", height });
  };

  const addSectionHeader = (label) => {
    tableRows.push({ type: "section", label, height: 22 });
  };

  const addDataRow = (label, metricKey, isCurrency, isBigTotal, isMargin, isCost, isBold = false, hideVariance = false, isRedacted = false) => {
    let accentBar = null;
    const l = String(label || "").toLowerCase();
    if (l.includes("gross profit margin") || l.includes("gross profit %")) accentBar = "#e69138";
    else if (l.includes("overheads as %") || l.includes("overheads %")) accentBar = "#45818e";
    else if (l.includes("operating profit %")) accentBar = "#1155cc";
    else if (l.includes("staff costs to") || l.includes("staff ratio")) accentBar = "#64748b";

    tableRows.push({
      type: "data",
      label,
      metricKey,
      isCurrency,
      isBigTotal,
      isMargin,
      isCost,
      isRedacted,
      accentBar,
      isBold: isBigTotal || isBold,
      hideVariance,
      bg: isBigTotal ? (label.includes("Total revenue") || label.includes("Total income") ? "#9900ff" : label.includes("Gross") ? "#e69138" : label.includes("overheads") ? "#45818e" : "#1155cc") : "#ffffff",
      color: isBigTotal ? "#ffffff" : "#0047AB",
      height: isBigTotal ? 32 : (isMargin ? 21 : 25),
      fontSize: isBigTotal ? 13 : (isMargin ? 11 : 11.5),
    });
  };

  const perfHasNB = hasNBToFindInPerformance(allFYData);
  const budHasNB = hasNBToFindInBudget(data, isRevMode);
  const showNBToFind = budHasNB === true || perfHasNB === true || (budHasNB === null && perfHasNB === null);

  addSpacer(15);
  addSectionHeader(isRevMode ? "Revenue" : "Income");
  addDataRow(isRevMode ? "Confirmed revenue" : "Confirmed income", "conf", true, false, false, false, false, true);
  addDataRow(isRevMode ? "Pipeline revenue" : "Pipeline income", "pipe", true, false, false, false, false, true);
  if (showNBToFind) {
    addDataRow(isRevMode ? "New business to find revenue" : "New business to find income", "nb", true, false, false, false, false, true);
  }
  addSpacer(6);
  addDataRow(isRevMode ? "Total revenue" : "Total income", "totalRev", true, true, false, false);
  addSpacer(20);

  addSectionHeader("Costs of sale");
  addDataRow("Staff costs - delivery", "staffDel", true, false, false, true, false, isStaffRedacted, isStaffRedacted);
  if (isRevMode && directCostsMode === "Pass-through") {
    addDataRow("Pass-through costs", "dirCosts", true, false, false, true);
  }
  addDataRow("Other expenses - delivery", "expDel", true, false, false, true);
  addSpacer(4);
  addDataRow("Total costs of sale", "totalCoS", true, false, false, true, true);
  addSpacer(12);
  addDataRow("Gross profit", "gp", true, true, false, false);
  addSpacer(10);
  addDataRow("Gross profit margin %", "gpMargin", false, false, true, false);
  addSpacer(16);

  addSectionHeader("Overheads");
  addDataRow("Staff costs - non-delivery", "staffNonDel", true, false, false, true, false, isStaffRedacted, isStaffRedacted);
  addDataRow("Other expenses - non-delivery", "expNonDel", true, false, false, true);
  addSpacer(20);
  addDataRow("Total overheads", "totalOverheads", true, true, false, true);
  addSpacer(12);
  addDataRow(isRevMode ? "Overheads as % of revenue" : "Overheads as % of income", "overheadsPct", false, false, true, true);
  addSpacer(20);

  addDataRow("Operating profit", "opProfit", true, true, false, false);
  addSpacer(12);
  addDataRow("Operating profit %", "opProfitPct", false, false, true, false);

  const showExtraRows = Boolean(activeYear?.rows?.length > 32);
  if (showExtraRows) {
    addSpacer(18);
    addDataRow(isRevMode ? "Staff costs to revenue %" : "Staff costs to income %", "staffToIncPct", false, false, true, true, false, isStaffRedacted, isStaffRedacted);
  }

  const computeRowDisplay = (r) => {
    const actArr = actMetrics[r.metricKey] || new Array(12).fill(0);
    const budArr = budMetrics[r.metricKey] || new Array(12).fill(0);
    const fmtVal = (v) => (r.isCurrency ? formatMoney(v) : formatPct(v));

    if (viewMode === "month") {
      if (r.isRedacted) {
        return {
          actDisplay: "—",
          budDisplay: "—",
          actMarginBg: null,
          varCells: [
            { v: "", bg: r.bg, color: r.bg },
            { v: "", bg: r.bg, color: r.bg },
          ],
        };
      }
      const actV = actArr[selectedMonthIdx] || 0;
      const budV = budArr[selectedMonthIdx] || 0;
      return {
        actDisplay: fmtVal(actV),
        budDisplay: fmtVal(budV),
        actMarginBg: r.isMargin ? getMarginColor(r.label, actV) : null,
        varCells: getVarCells(actV, budV, r.isCost, r.isMargin, r.hideVariance, r.bg),
      };
    }

    if (r.isRedacted) {
      return {
        monthlyDisplays: Array(limit).fill("—"),
        monthlyMarginBgs: Array(limit).fill(null),
        actSumDisplay: "—",
        budSumDisplay: "—",
        actTotalMarginBg: null,
        varCells: [
          { v: "", bg: r.bg, color: r.bg },
          { v: "", bg: r.bg, color: r.bg },
        ],
      };
    }

    let actSum = sumArr(actArr, limit);
    let budSum = sumArr(budArr, limit);
    if (r.isMargin) {
      if (r.metricKey === "gpMargin") {
        const actRev = sumArr(actMetrics.totalRev, limit);
        const budRev = sumArr(budMetrics.totalRev, limit);
        actSum = actRev ? sumArr(actMetrics.gp, limit) / actRev : 0;
        budSum = budRev ? sumArr(budMetrics.gp, limit) / budRev : 0;
      } else if (r.metricKey === "overheadsPct") {
        const actRev = sumArr(actMetrics.totalRev, limit);
        const budRev = sumArr(budMetrics.totalRev, limit);
        actSum = actRev ? sumArr(actMetrics.totalOverheads, limit) / actRev : 0;
        budSum = budRev ? sumArr(budMetrics.totalOverheads, limit) / budRev : 0;
      } else if (r.metricKey === "opProfitPct") {
        const actRev = sumArr(actMetrics.totalRev, limit);
        const budRev = sumArr(budMetrics.totalRev, limit);
        actSum = actRev ? sumArr(actMetrics.opProfit, limit) / actRev : 0;
        budSum = budRev ? sumArr(budMetrics.opProfit, limit) / budRev : 0;
      } else if (r.metricKey === "staffToIncPct") {
        const actRev = sumArr(actMetrics.totalRev, limit);
        const budRev = sumArr(budMetrics.totalRev, limit);
        actSum = actRev ? (sumArr(actMetrics.staffDel, limit) + sumArr(actMetrics.staffNonDel, limit)) / actRev : 0;
        budSum = budRev ? (sumArr(budMetrics.staffDel, limit) + sumArr(budMetrics.staffNonDel, limit)) / budRev : 0;
      }
    }

    const monthlyValues = Array.from({ length: limit }, (_, m) => actArr[m] || 0);
    return {
      monthlyDisplays: monthlyValues.map(fmtVal),
      monthlyMarginBgs: monthlyValues.map((actV) => (r.isMargin ? getMarginColor(r.label, actV) : null)),
      actSumDisplay: fmtVal(actSum),
      budSumDisplay: fmtVal(budSum),
      actTotalMarginBg: r.isMargin ? getMarginColor(r.label, actSum) : null,
      varCells: getVarCells(actSum, budSum, r.isCost, r.isMargin, r.hideVariance, r.bg),
    };
  };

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
    exportRows.push([`Budget variance analysis: ${viewMode.toUpperCase()} - ${activeFyLabel}`]);
    exportRows.push([]);
    if (viewMode === "month") {
      exportRows.push(["Metric", "Actual", "", "Budget", "", `Variance (${currencySymbol})`, "Variance (%)"]);
    } else {
      exportRows.push(["Metric", ...displayedMonths.map((m) => `${m} (Act)`), "Act Total", "", "Budget Total", "", `Var (${currencySymbol})`, "Var (%)"]);
    }
    tableRows.forEach((r) => {
      if (r.type === "section") {
        exportRows.push([r.label]);
      } else if (r.type !== "spacer") {
        const rowDisp = computeRowDisplay(r);
        if (viewMode === "month") {
          exportRows.push([r.label, rowDisp.actDisplay, "", rowDisp.budDisplay, "", rowDisp.varCells[0]?.v || "", rowDisp.varCells[1]?.v || ""]);
        } else {
          exportRows.push([r.label, ...rowDisp.monthlyDisplays, rowDisp.actSumDisplay, "", rowDisp.budSumDisplay, "", rowDisp.varCells[0]?.v || "", rowDisp.varCells[1]?.v || ""]);
        }
      }
    });

    downloadCsv(`Pulse_Budget_Variance_${viewMode}_${yearLabel}_${dateStr}.csv`, exportRows);
  };

  return (
    <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: "1rem", padding: "0.5rem 0 3rem 0" }}>
      {/* Action Bar Header */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
          <h2 style={{ fontSize: "1.4rem", fontWeight: 700, color: "#0047AB", margin: 0, fontFamily: "'Kumbh Sans', sans-serif" }}>
            Budget variance analysis
          </h2>
          <span style={{ fontSize: "11px", fontWeight: 700, color: "#0047AB", background: "rgba(0, 71, 171, 0.08)", padding: "2px 8px", borderRadius: "4px" }}>
            {activeFyLabel}
          </span>
        </div>

        {/* Controls */}
        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          {/* View Mode Toggle */}
          <div style={{ display: "flex", background: "#f1f5f9", borderRadius: "6px", padding: "2px" }}>
            {["month", "ytd", "fy"].map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setViewMode(m)}
                style={{
                  padding: "4px 12px",
                  fontSize: "12px",
                  fontWeight: 600,
                  border: "none",
                  borderRadius: "4px",
                  cursor: "pointer",
                  background: viewMode === m ? "#0047AB" : "transparent",
                  color: viewMode === m ? "#ffffff" : "#64748b",
                  textTransform: "uppercase",
                }}
              >
                {m}
              </button>
            ))}
          </div>

          {/* Month selector for 'month' or 'ytd' */}
          {viewMode !== "fy" && (
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <span style={{ fontSize: "12px", fontWeight: 600, color: "#64748b" }}>
                {viewMode === "ytd" ? "Through to:" : "Month:"}
              </span>
              <select
                value={selectedMonthIdx}
                onChange={(e) => setUserMonthIdx(parseInt(e.target.value, 10))}
                style={selectStyle}
              >
                {months.map((m, idx) => (
                  <option key={idx} value={idx}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
          )}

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
                    contextMeta: { fyLabel: activeFyLabel, subView: "budgetVariance" },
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

      {/* Main Budget Variance Table with Navigation Arrows */}
      <div style={{ position: "relative", width: viewMode === "fy" ? "100%" : "fit-content", maxWidth: "100%", display: "flex", alignItems: "center" }}>
          { canGoLeft && (
            <button
              type="button"
              className="fy-nav-arrow-left"
              onClick={handleNavLeft}
              title={viewMode === "month" ? "Previous month" : "Previous year"}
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
            width: viewMode === "fy" ? "100%" : "fit-content",
            maxWidth: "100%",
          }}
        >
          <div style={{ overflowX: "auto", width: "100%" }}>
            <table
              style={{
                width: viewMode === "fy" ? "100%" : "max-content",
                maxWidth: viewMode === "month" ? "680px" : "100%",
                margin: viewMode === "month" ? "0 auto" : "0",
                minWidth: viewMode === "month" ? "480px" : (viewMode === "ytd" ? "790px" : "1050px"),
                borderCollapse: "separate",
                borderSpacing: 0,
                tableLayout: "fixed",
                fontSize: viewMode === "fy" ? "11px" : "12px",
                fontFamily: "'Kumbh Sans', sans-serif",
              }}
            >
              <thead>
                <tr style={{ background: "#0047AB", color: "#ffffff", height: "31px" }}>
                  <th
                    style={{
                      padding: viewMode === "fy" ? "6px 6px" : "6px 12px",
                      textAlign: "left",
                      fontWeight: 700,
                      width: colPercents.colA,
                      position: "sticky",
                      left: 0,
                      background: "#0047AB",
                      zIndex: 3,
                      fontSize: viewMode === "fy" ? "12px" : "13px",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {viewMode === "month" ? formatShortMonth(months[selectedMonthIdx]) : ""}
                  </th>

                  {viewMode === "month" ? (
                    <>
                      <th style={{ padding: "6px 8px", textAlign: "right", fontWeight: 700, fontSize: "13px", width: colPercents.act, background: "#0047AB" }}>
                        Actual
                      </th>
                      <th style={{ width: colPercents.gap1, background: "#0047AB", padding: 0 }} />
                      <th style={{ padding: "6px 8px", textAlign: "right", fontWeight: 700, fontSize: "13px", fontStyle: "italic", width: colPercents.bud, background: "#0047AB" }}>
                        Budget
                      </th>
                      <th style={{ width: colPercents.gap2, background: "#0047AB", padding: 0 }} />
                      <th style={{ padding: "6px 8px", textAlign: "right", fontWeight: 700, fontSize: "13px", fontStyle: "italic", width: colPercents.varAmt, background: "#0047AB" }}>
                        Var ({currencySymbol})
                      </th>
                      <th style={{ padding: "6px 8px", textAlign: "right", fontWeight: 700, fontSize: "13px", fontStyle: "italic", width: colPercents.varPct, background: "#0047AB" }}>
                        Var %
                      </th>
                    </>
                  ) : (
                    <>
                      {displayedMonths.map((mLabel, idx) => (
                        <th
                          key={idx}
                          style={{
                            padding: viewMode === "fy" ? "6px 2px" : "6px 4px",
                            textAlign: "right",
                            fontWeight: 700,
                            fontSize: viewMode === "fy" ? "11px" : "12px",
                            width: colPercents.month,
                            background: "#0047AB",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {mLabel}
                        </th>
                      ))}
                      <th style={{ width: colPercents.gap, background: "#0047AB", padding: 0 }} />
                      <th style={{ padding: viewMode === "fy" ? "6px 3px" : "6px 6px", textAlign: "right", fontWeight: 700, fontSize: viewMode === "fy" ? "11px" : "12px", width: colPercents.act, background: "#0047AB", whiteSpace: "nowrap" }}>
                        {viewMode === "ytd" ? "YTD actual" : "FY actual"}
                      </th>
                      <th style={{ width: colPercents.gap, background: "#0047AB", padding: 0 }} />
                      <th style={{ padding: viewMode === "fy" ? "6px 3px" : "6px 6px", textAlign: "right", fontWeight: 700, fontSize: viewMode === "fy" ? "11px" : "12px", fontStyle: "italic", width: colPercents.bud, background: "#0047AB", whiteSpace: "nowrap" }}>
                        {viewMode === "ytd" ? "YTD budget" : "FY budget"}
                      </th>
                      <th style={{ width: colPercents.gap, background: "#0047AB", padding: 0 }} />
                      <th style={{ padding: viewMode === "fy" ? "6px 3px" : "6px 6px", textAlign: "right", fontWeight: 700, fontSize: viewMode === "fy" ? "11px" : "12px", fontStyle: "italic", width: colPercents.varAmt, background: "#0047AB", whiteSpace: "nowrap" }}>
                        Var ({currencySymbol})
                      </th>
                      <th style={{ padding: viewMode === "fy" ? "6px 3px" : "6px 6px", textAlign: "right", fontWeight: 700, fontSize: viewMode === "fy" ? "11px" : "12px", fontStyle: "italic", width: colPercents.varPct, background: "#0047AB", whiteSpace: "nowrap" }}>
                        Var %
                      </th>
                    </>
                  )}
                </tr>

                {/* Subheader status row for YTD/FY */}
                {viewMode !== "month" && (
                  <tr style={{ background: "#ffffff", borderBottom: "1px solid #cbd5e1", height: "18px" }}>
                    <td style={{ padding: "2px 8px", background: "#ffffff", position: "sticky", left: 0, zIndex: 3, border: "none" }} />
                    {displayedMonths.map((_, idx) => {
                      const text = getMonthStatusText(idx);
                      const isAct = getMonthIsAct(idx);
                      return (
                        <td
                          key={idx}
                          style={{
                            padding: viewMode === "fy" ? "2px 2px" : "2px 4px",
                            textAlign: "right",
                            color: "#64748b",
                            fontStyle: "italic",
                            background: isAct ? "#f4f7fa" : "#ffffff",
                            fontSize: "10px",
                            border: "none",
                          }}
                        >
                          {text}
                        </td>
                      );
                    })}
                    <td style={{ width: colPercents.gap, background: "#ffffff", border: "none", padding: 0 }} />
                    <td style={{ padding: 0, background: "#f4f7fa", border: "none" }} />
                    <td style={{ width: colPercents.gap, background: "#ffffff", border: "none", padding: 0 }} />
                    <td style={{ padding: 0, background: "#ffffff", border: "none" }} />
                    <td style={{ width: colPercents.gap, background: "#ffffff", border: "none", padding: 0 }} />
                    <td style={{ padding: 0, background: "#ffffff", border: "none" }} />
                    <td style={{ padding: 0, background: "#ffffff", border: "none" }} />
                  </tr>
                )}
              </thead>

              <tbody>
                {tableRows.map((r, rIdx) => {
                  // Detect 18px gap between Operating profit % and Staff costs ratio
                  let prevLbl = "";
                  for (let k = rIdx - 1; k >= 0; k--) {
                    if (tableRows[k]?.label) {
                      prevLbl = tableRows[k].label.toLowerCase();
                      break;
                    }
                  }
                  let nextLbl = "";
                  for (let k = rIdx + 1; k < tableRows.length; k++) {
                    if (tableRows[k]?.label) {
                      nextLbl = tableRows[k].label.toLowerCase();
                      break;
                    }
                  }
                  const isOpToStaffGap =
                    (prevLbl.includes("operating profit %") || prevLbl.includes("operating profit margin")) &&
                    (nextLbl.includes("staff costs to") || nextLbl.includes("staff ratio"));

                  if (r.type === "spacer") {
                    const spacerHeight = isOpToStaffGap ? 18 : r.height || 6;
                    return (
                      <tr key={rIdx} style={{ height: `${spacerHeight}px`, lineHeight: 0 }}>
                        <td style={{ padding: 0, border: "none", background: "#ffffff", position: "sticky", left: 0, zIndex: 2 }} />
                        {viewMode === "month" ? (
                          <>
                            <td style={{ padding: 0, border: "none", background: "#f4f7fa" }} />
                            <td style={{ width: colPercents.gap1, background: "#ffffff", border: "none", padding: 0 }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                            <td style={{ width: colPercents.gap2, background: "#ffffff", border: "none", padding: 0 }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                          </>
                        ) : (
                          <>
                            {displayedMonths.map((_, mIdx) => {
                              const isAct = getMonthIsAct(mIdx);
                              return (
                                <td key={mIdx} style={{ padding: 0, border: "none", background: isAct ? "#f4f7fa" : "#ffffff" }} />
                              );
                            })}
                            <td style={{ width: colPercents.gap, background: "#ffffff", border: "none", padding: 0 }} />
                            <td style={{ padding: 0, border: "none", background: "#f4f7fa" }} />
                            <td style={{ width: colPercents.gap, background: "#ffffff", border: "none", padding: 0 }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                            <td style={{ width: colPercents.gap, background: "#ffffff", border: "none", padding: 0 }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                          </>
                        )}
                      </tr>
                    );
                  }

                  if (r.type === "section") {
                    return (
                      <tr key={rIdx} style={{ height: "26px", borderBottom: "1px solid #f1f5f9" }}>
                        <td
                          style={{
                            padding: viewMode === "fy" ? "4px 6px" : "5px 10px",
                            textAlign: "left",
                            fontWeight: 700,
                            fontSize: "11px",
                            letterSpacing: "0.6px",
                            textTransform: "uppercase",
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
                        {viewMode === "month" ? (
                          <>
                            <td style={{ padding: 0, border: "none", background: "#f4f7fa" }} />
                            <td style={{ width: colPercents.gap1, background: "#ffffff", border: "none", padding: 0 }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                            <td style={{ width: colPercents.gap2, background: "#ffffff", border: "none", padding: 0 }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                          </>
                        ) : (
                          <>
                            {displayedMonths.map((_, mIdx) => {
                              const isAct = getMonthIsAct(mIdx);
                              return (
                                <td key={mIdx} style={{ padding: 0, border: "none", background: isAct ? "#f4f7fa" : "#ffffff" }} />
                              );
                            })}
                            <td style={{ width: colPercents.gap, background: "#ffffff", border: "none", padding: 0 }} />
                            <td style={{ padding: 0, border: "none", background: "#f4f7fa" }} />
                            <td style={{ width: colPercents.gap, background: "#ffffff", border: "none", padding: 0 }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                            <td style={{ width: colPercents.gap, background: "#ffffff", border: "none", padding: 0 }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                          </>
                        )}
                      </tr>
                    );
                  }

                  // Data row
                  const isBigTotal = r.isBigTotal;
                  const rowBg = r.bg;
                  const rowColor = r.color;
                  const isBold = r.isBold;
                  const isMargin = r.isMargin;
                  const isCost = r.isCost;
                  const rowHeight = isBigTotal ? "32px" : isMargin ? "21px" : "25px";
                  const fontSize = isBigTotal ? 13 : isMargin ? 11 : (viewMode === "fy" ? 10.5 : 11.5);
                  const borderBottom = isBigTotal ? "2px solid #cbd5e1" : "1px solid #f1f5f9";

                  const rowDisp = computeRowDisplay(r);

                  if (viewMode === "month") {
                    const cellBg = rowDisp.actMarginBg;
                    const varCells = rowDisp.varCells;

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
                        >
                          {r.label}
                        </td>

                        {/* Actual Cell */}
                        <td
                          style={{
                            padding: isMargin ? "1px 2px" : "4.5px 8px",
                            textAlign: "right",
                            background: isBigTotal ? "transparent" : "#f4f7fa",
                            color: isBigTotal ? "#ffffff" : "#0047AB",
                            fontWeight: isBold ? 700 : 400,
                            fontStyle: isMargin ? "italic" : "normal",
                            fontSize: fontSize,
                            whiteSpace: "nowrap",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          {isMargin ? (
                            <div
                              style={{
                                display: "inline-block",
                                width: "100%",
                                padding: "1.5px 4px",
                                borderRadius: "4px",
                                background: cellBg || "transparent",
                                color: "#0047AB",
                                border: cellBg ? "1.5px solid #f4f7fa" : "none",
                                fontStyle: "italic",
                                fontWeight: 700,
                                boxSizing: "border-box",
                              }}
                            >
                              {rowDisp.actDisplay}
                            </div>
                          ) : (
                            rowDisp.actDisplay
                          )}
                        </td>

                        <td style={{ width: colPercents.gap1, background: isBigTotal ? rowBg : "#ffffff", padding: 0 }} />

                        {/* Budget Cell */}
                        <td
                          style={{
                            padding: "4.5px 8px",
                            textAlign: "right",
                            background: isBigTotal ? "transparent" : "#ffffff",
                            color: isBigTotal ? "#ffffff" : rowColor,
                            fontWeight: isBold ? 700 : 400,
                            fontStyle: "italic",
                            fontSize: fontSize,
                            whiteSpace: "nowrap",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          {rowDisp.budDisplay}
                        </td>

                        <td style={{ width: colPercents.gap2, background: isBigTotal ? rowBg : "#ffffff", padding: 0 }} />

                        {/* Var (£) */}
                        <td
                          style={{
                            padding: isBigTotal || isMargin ? "4.5px 8px" : "2px 4px",
                            textAlign: "right",
                            background: isBigTotal ? "transparent" : "#ffffff",
                            whiteSpace: "nowrap",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          {!isMargin && varCells[0]?.v ? (
                            <div
                              style={{
                                display: "inline-block",
                                width: "100%",
                                padding: "1.5px 4px",
                                borderRadius: "4px",
                                background: isBigTotal ? "transparent" : varCells[0].bg,
                                color: isBigTotal ? "#ffffff" : varCells[0].color,
                                fontWeight: isBold ? 700 : 600,
                                fontStyle: "italic",
                                fontSize: fontSize,
                                boxSizing: "border-box",
                              }}
                            >
                              {varCells[0].v}
                            </div>
                          ) : isBigTotal ? (
                            varCells[0]?.v
                          ) : null}
                        </td>

                        {/* Var (%) */}
                        <td
                          style={{
                            padding: isBigTotal || isMargin ? "4.5px 8px" : "2px 4px",
                            textAlign: "right",
                            background: isBigTotal ? "transparent" : "#ffffff",
                            whiteSpace: "nowrap",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          {!isMargin && varCells[1]?.v ? (
                            <div
                              style={{
                                display: "inline-block",
                                width: "100%",
                                padding: "1.5px 4px",
                                borderRadius: "4px",
                                background: isBigTotal ? "transparent" : varCells[1].bg,
                                color: isBigTotal ? "#ffffff" : varCells[1].color,
                                fontWeight: isBold ? 700 : 600,
                                fontStyle: "italic",
                                fontSize: fontSize,
                                boxSizing: "border-box",
                              }}
                            >
                              {varCells[1].v}
                            </div>
                          ) : isBigTotal ? (
                            varCells[1]?.v
                          ) : null}
                        </td>
                      </tr>
                    );
                  }

                  // YTD or FY Mode
                  const varCells = rowDisp.varCells;
                  const actTotalBg = rowDisp.actTotalMarginBg;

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
                      <td
                        style={{
                          padding: isMargin ? "2px 10px" : viewMode === "fy" ? (isBigTotal ? "4px 6px" : "4px 8px") : (isBigTotal ? "4.5px 8px" : "4.5px 10px"),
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

                      {/* Monthly actuals */}
                      {Array.from({ length: limit }).map((_, m) => {
                        const isAct = getMonthIsAct(m);
                        const colBg = isAct ? "#f4f7fa" : "#ffffff";
                        const displayVal = rowDisp.monthlyDisplays[m];

                        if (isBigTotal) {
                          return (
                            <td
                              key={m}
                              style={{
                                padding: viewMode === "fy" ? "4.5px 2px" : "4.5px 4px",
                                textAlign: "right",
                                color: "#ffffff",
                                fontSize: fontSize,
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
                          const cellBg = rowDisp.monthlyMarginBgs[m];
                          return (
                            <td
                              key={m}
                              style={{
                                padding: "1px 2px",
                                textAlign: "right",
                                background: colBg,
                                height: "21px",
                              }}
                            >
                              <div
                                style={{
                                  display: "inline-block",
                                  width: "100%",
                                  padding: "1.5px 3px",
                                  borderRadius: "4px",
                                  background: cellBg || "transparent",
                                  color: "#0047AB",
                                  border: cellBg ? `1.5px solid ${colBg}` : "none",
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
                            key={m}
                            style={{
                              padding: viewMode === "fy" ? "4.5px 2px" : "4.5px 4px",
                              textAlign: "right",
                              background: colBg,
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

                      {/* Gap */}
                      <td style={{ width: colPercents.gap, background: isBigTotal ? rowBg : "#ffffff", padding: 0 }} />

                      {/* Actual Total */}
                      <td
                        style={{
                          padding: isMargin ? "1px 2px" : viewMode === "fy" ? "4.5px 3px" : "4.5px 6px",
                          textAlign: "right",
                          background: isBigTotal ? "transparent" : "#f4f7fa",
                          color: isBigTotal ? "#ffffff" : "#0047AB",
                          fontWeight: isBold ? 700 : 600,
                          fontStyle: isMargin ? "italic" : "normal",
                          fontSize: fontSize,
                          whiteSpace: "nowrap",
                          fontVariantNumeric: "tabular-nums",
                        }}
                      >
                        {isMargin ? (
                          <div
                            style={{
                              display: "inline-block",
                              width: "100%",
                              padding: "1.5px 4px",
                              borderRadius: "4px",
                              background: actTotalBg || "transparent",
                              color: "#0047AB",
                              border: actTotalBg ? "1.5px solid #f4f7fa" : "none",
                              fontStyle: "italic",
                              fontSize: "11px",
                              fontWeight: 700,
                              fontVariantNumeric: "tabular-nums",
                              boxSizing: "border-box",
                            }}
                          >
                            {rowDisp.actSumDisplay}
                          </div>
                        ) : (
                          rowDisp.actSumDisplay
                        )}
                      </td>

                      {/* Gap */}
                      <td style={{ width: colPercents.gap, background: isBigTotal ? rowBg : "#ffffff", padding: 0 }} />

                      {/* Budget Total */}
                      <td
                        style={{
                          padding: viewMode === "fy" ? "4.5px 3px" : "4.5px 6px",
                          textAlign: "right",
                          background: isBigTotal ? "transparent" : "#ffffff",
                          color: isBigTotal ? "#ffffff" : rowColor,
                          fontWeight: isBold ? 700 : 400,
                          fontStyle: "italic",
                          fontSize: fontSize,
                          whiteSpace: "nowrap",
                          fontVariantNumeric: "tabular-nums",
                        }}
                      >
                        {rowDisp.budSumDisplay}
                      </td>

                      {/* Gap */}
                      <td style={{ width: colPercents.gap, background: isBigTotal ? rowBg : "#ffffff", padding: 0 }} />

                      {/* Var (£) */}
                      <td
                        style={{
                          padding: isBigTotal || isMargin ? (viewMode === "fy" ? "4.5px 3px" : "4.5px 6px") : "2px 3px",
                          textAlign: "right",
                          background: isBigTotal ? "transparent" : "#ffffff",
                          whiteSpace: "nowrap",
                          fontVariantNumeric: "tabular-nums",
                        }}
                      >
                        {!isMargin && varCells[0]?.v ? (
                          <div
                            style={{
                              display: "inline-block",
                              width: "100%",
                              padding: "1.5px 4px",
                              borderRadius: "4px",
                              background: isBigTotal ? "transparent" : varCells[0].bg,
                              color: isBigTotal ? "#ffffff" : varCells[0].color,
                              fontWeight: isBold ? 700 : 600,
                              fontStyle: "italic",
                              fontSize: fontSize,
                              boxSizing: "border-box",
                            }}
                          >
                            {varCells[0].v}
                          </div>
                        ) : isBigTotal ? (
                          varCells[0]?.v
                        ) : null}
                      </td>

                      {/* Var (%) */}
                      <td
                        style={{
                          padding: isBigTotal || isMargin ? (viewMode === "fy" ? "4.5px 3px" : "4.5px 6px") : "2px 3px",
                          textAlign: "right",
                          background: isBigTotal ? "transparent" : "#ffffff",
                          whiteSpace: "nowrap",
                          fontVariantNumeric: "tabular-nums",
                        }}
                      >
                        {!isMargin && varCells[1]?.v ? (
                          <div
                            style={{
                              display: "inline-block",
                              width: "100%",
                              padding: "1.5px 4px",
                              borderRadius: "4px",
                              background: isBigTotal ? "transparent" : varCells[1].bg,
                              color: isBigTotal ? "#ffffff" : varCells[1].color,
                              fontWeight: isBold ? 700 : 600,
                              fontStyle: "italic",
                              fontSize: fontSize,
                              boxSizing: "border-box",
                            }}
                          >
                            {varCells[1].v}
                          </div>
                        ) : isBigTotal ? (
                          varCells[1]?.v
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

          { canGoRight && (
            <button
              type="button"
              className="fy-nav-arrow-right"
              onClick={handleNavRight}
              title={viewMode === "month" ? "Next month" : "Next year"}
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
