import React, { useState, useMemo, useEffect } from "react";
import Spinner from "../Spinner";
import { BudgetSkeleton } from "../Skeleton";
import PortalErrorCard from "./PortalErrorCard";
import DeepDivePopover from "./DeepDivePopover";
import BelowOperatingProfitToggle, {
  POST_TAX_PROFIT_BAR_BG,
  POST_TAX_PROFIT_ACCENT,
} from "./BelowOperatingProfitToggle";
import { buildCorpTaxDeepDiveData } from "../../utils/corpTaxCalcHelper";
import { getMarginThresholdColor } from "../../utils/marginThresholds";
import { computePortalBudgetDefaultFyIndex } from "../../utils/budgetCalcHelper";
import { resolveCalendarFyLabel } from "../../utils/fyLabelHelper";
import { formatMoney as universalFormatMoney, parseMoney, hasNBToFindInPerformance, hasNBToFindInBudget, buildBudgetDeepDiveData } from "../../services/deepDiveHelper";
import {
  buildBudgetExpansionNodes,
  flattenExpandedNodesForCsv,
  buildNodeCellPopoverData,
} from "../../services/performanceExpansionHelper";
import { SubtleExpansionArrow, PerformanceExpandedRows } from "./PerformanceExpandedRows";
import { downloadCsv } from "../../utils/helpers";
import PulseNoteTrigger from "./PulseNoteTrigger";
import PulseCompareTrigger, { CompareSelectionBadge, getCompareCellOverlayStyle } from "./PulseCompareTrigger";
import { usePulseCompareOptional } from "../../contexts/PulseCompareContext";
import {
  createFigureSnapshot,
  buildCompositeRowDeepDiveData,
  normalizeComparisonMetric,
} from "../../services/figureComparisonHelper";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { buildScreenNoteKey } from "../../utils/pulseNotesKeys";
import {
  readPortalSearchParams,
  syncPortalViewParams,
  formatFyParam,
  findFyIndexByParam,
} from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";
import { formatConciseMobileFinLabel } from "../../hooks/useMobilePortrait";
import { PortalHeaderMobileOverflow } from "./PortalMobileDrawer";

function renderResponsiveFinLabel(label) {
  const concise = formatConciseMobileFinLabel(label);
  if (!concise || concise === label) return label;
  return (
    <>
      <span className="perf-lbl-desktop">{label}</span>
      <span className="perf-lbl-mobile">{concise}</span>
    </>
  );
}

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
  showExpansionBreakdowns = true,
  showKpis = true,
}) {
  const expansionsEnabled = Boolean(
    showExpansionBreakdowns &&
      allFYData?.showExpansionBreakdowns !== false &&
      data?.showExpansionBreakdowns !== false &&
      keyData?.showExpansionBreakdowns !== false
  );
  const defaultYearIdx = useMemo(() => {
    const portalDefault = computePortalBudgetDefaultFyIndex(data?.years);
    if (portalDefault !== null) {
      return portalDefault;
    }
    if (allFYData?.currentYearIdx !== undefined && allFYData.currentYearIdx > 0) {
      return Math.max(0, allFYData.currentYearIdx - 1);
    }
    if (data?.currentYearIdx !== undefined) {
      return data.currentYearIdx;
    }
    return 1;
  }, [data?.years, allFYData?.currentYearIdx, data?.currentYearIdx]);

  const [userYearIdx, setUserYearIdx] = useState(null);
  const selectedYearIdx = userYearIdx !== null ? userYearIdx : defaultYearIdx;
  const { openNotes, getEntitySummary } = usePulseNotes();
  const compareApi = usePulseCompareOptional();
  const [activePopover, setActivePopover] = useState(null);
  const [expandedRows, setExpandedRows] = useState({});
  const [expandedSubNodes, setExpandedSubNodes] = useState({});
  const [showBelowOpProfit, setShowBelowOpProfit] = useState(false);

  useEffect(() => {
    setActivePopover(null);
  }, [selectedYearIdx, clientName]);

  useEffect(() => {
    setExpandedRows({});
    setExpandedSubNodes({});
  }, [clientName]);

  useEffect(() => {
    if (activePopover?.isOpen && activePopover._clickParams && data?.breakdown) {
      const p = activePopover._clickParams;
      if (p.isComposite && p.compareSnapshot) {
        const ddData = buildCompositeRowDeepDiveData({
          metricKey: p.metricKey,
          rowLabel: p.rowLabel,
          periodLabel: p.periodLabel,
          cellVal: p.val,
          subLines: p.compareSnapshot.subLines,
          budgetBreakdown: data.breakdown,
          yearIndex: p.yearIndex,
          monthIndex: p.mIdx,
          isIncomeMode: !isRevMode,
          isSenior: isStaffRedacted,
          isBudget: true,
        });
        setActivePopover((prev) =>
          prev
            ? {
                ...prev,
                title: ddData.title,
                period: ddData.period,
                total: ddData.total,
                items: ddData.items || [],
                sections: ddData.sections || null,
                isLoading: false,
              }
            : null
        );
        return;
      }
      const ddData = buildBudgetDeepDiveData({
        ddType: p.ddType,
        periodLabel: p.periodLabel,
        yearIndex: p.yearIndex,
        monthIndex: p.mIdx,
        cellValue: p.val,
        breakdown: data.breakdown,
        isRestricted: p.isRestricted,
      });
      if (ddData) {
        setActivePopover((prev) =>
          prev
            ? {
                ...prev,
                title: ddData.title,
                period: ddData.period,
                total: ddData.total,
                items: ddData.items || [],
                sections: ddData.sections || null,
                isLoading: false,
              }
            : null
        );
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.breakdown]);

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
    const headerMonths = curYearObj?.headerMonths || allFYData?.years?.[selectedYearIdx + 1]?.headerMonths;
    const rawCandidate =
      curYearObj?.fyLabel ||
      (curYearObj?.fyTotalLabel ? curYearObj.fyTotalLabel.replace(/\s*total/i, "").trim() : "") ||
      allFYData?.years?.[selectedYearIdx + 1]?.fyLabel ||
      allFYData?.years?.[selectedYearIdx]?.fyLabel ||
      keyData?.outgoings?.fyLabels?.[selectedYearIdx + 1] ||
      "";
    return resolveCalendarFyLabel({
      rawHeader: rawCandidate,
      months: headerMonths,
      fallback: `FY${26 + selectedYearIdx}`,
    });
  }, [data, selectedYearIdx, allFYData, keyData]);

  const currencySymbol = propCurrencySymbol || keyData?.currencySymbol || "£";
  const thousandsSeparator = propThousandsSeparator || keyData?.thousandsSeparator || ",";

  const cleanStr = (s) => String(s || "").toLowerCase().replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();

  // Year blocks: Year 1 = cols 6..17, Year 2 = 21..32, Year 3 = 36..47, Year 4+ = 6 + idx*15
  const yearMonthOffset = 6 + selectedYearIdx * 15;
  const maxYearIdx = Math.max(0, (data?.years?.length || 3) - 1);

  const budgetFyLabels = useMemo(() => {
    const out = [];
    for (let idx = 0; idx <= maxYearIdx; idx++) {
      const curYearObj = data?.years?.[idx];
      const headerMonths = curYearObj?.headerMonths || allFYData?.years?.[idx + 1]?.headerMonths;
      const rawCandidate =
        curYearObj?.fyLabel ||
        (curYearObj?.fyTotalLabel ? curYearObj.fyTotalLabel.replace(/\s*total/i, "").trim() : "") ||
        allFYData?.years?.[idx + 1]?.fyLabel ||
        allFYData?.years?.[idx]?.fyLabel ||
        keyData?.outgoings?.fyLabels?.[idx + 1] ||
        "";
      out.push(
        resolveCalendarFyLabel({
          rawHeader: rawCandidate,
          months: headerMonths,
          fallback: `FY${26 + idx}`,
        })
      );
    }
    return out;
  }, [maxYearIdx, data?.years, allFYData?.years, keyData?.outgoings?.fyLabels]);

  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const dataReady = Boolean(!isLoading && data && data.hasBudget !== false && (data?.years?.length > 0 || allFYData?.years?.length > 0));

  useEffect(() => {
    if (!dataReady || urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    const rawFy = sp.get("fy");
    if (rawFy) {
      const idx = findFyIndexByParam(budgetFyLabels, rawFy);
      if (idx >= 0) {
        setUserYearIdx(idx);
      }
    } else if (popstateTick > 0) {
      setUserYearIdx(null);
    }
    setUrlHydratedKey(hydrateKey);
  }, [dataReady, urlHydratedKey, hydrateKey, popstateTick, budgetFyLabels]);

  useEffect(() => {
    if (!dataReady || urlHydratedKey !== hydrateKey) return;
    syncPortalViewParams("viewBudget", {
      fy: formatFyParam(activeFyLabel),
    });
  }, [dataReady, urlHydratedKey, hydrateKey, activeFyLabel]);

  const resolveLegacyRowPosition = (legacyIdx, fallbackLabel = "", excludeTerms = []) => {
    let effectiveIdx = legacyIdx;
    const matchesRow = (r) => {
      const lbl = cleanStr(r?.[0]);
      if (!lbl) return false;
      if (excludeTerms.some((term) => lbl.includes(cleanStr(term)))) return false;
      if (lbl.includes(cleanStr(fallbackLabel))) return true;
      if (cleanStr(fallbackLabel) === "total costs of sale" && lbl.includes("total cost of sales")) return true;
      return false;
    };
    if (fallbackLabel && (!rawVals[legacyIdx] || !matchesRow(rawVals[legacyIdx]))) {
      const foundIdx = rawVals.findIndex((r) => matchesRow(r));
      if (foundIdx !== -1) effectiveIdx = foundIdx;
    }
    return effectiveIdx;
  };

  const findTypedBudgetRow = (metricKey, fallbackLabel = "", excludeTerms = []) => {
    const typedRows = data?.years?.[selectedYearIdx]?.rows;
    if (!Array.isArray(typedRows) || typedRows.length === 0) return null;
    const matchesTyped = (r) => {
      const lbl = cleanStr(r?.label);
      if (!lbl) return false;
      if (excludeTerms.some((term) => lbl.includes(cleanStr(term)))) return false;
      if (lbl.includes(cleanStr(fallbackLabel))) return true;
      if (cleanStr(fallbackLabel) === "total costs of sale" && lbl.includes("total cost of sales")) return true;
      return false;
    };
    if (metricKey) {
      const exactByKey = typedRows.find((r) => r?.metricKey === metricKey);
      if (exactByKey && (!fallbackLabel || matchesTyped(exactByKey) || exactByKey.metricKey === metricKey)) {
        return exactByKey;
      }
    }
    if (fallbackLabel) {
      return typedRows.find((r) => matchesTyped(r)) || null;
    }
    return null;
  };

  const isBudgetRowMasked = (metricKey, legacyIdx, fallbackLabel = "") => {
    const typedRow = findTypedBudgetRow(metricKey, fallbackLabel);
    if (typedRow) {
      if (typedRow.isRedacted) return true;
      for (let m = 0; m < 12; m++) {
        const rawCell = String(typedRow.values?.[m] ?? "").trim();
        const mathCell = typedRow.mathValues?.[m];
        const hasMath = typeof mathCell === "number" ? Number.isFinite(mathCell) : false;
        if ((rawCell !== "" && rawCell !== "—") || hasMath) return false;
      }
      return true;
    }
    const idx = resolveLegacyRowPosition(legacyIdx, fallbackLabel);
    const r = rawVals[idx];
    if (!r) return Boolean(isSenior);
    for (let m = 0; m < 12; m++) {
      const rawCell = String(r?.[yearMonthOffset + m] ?? "").trim();
      const mathCell = mathVals?.[idx]?.[yearMonthOffset + m];
      const hasMath = typeof mathCell === "number" ? Number.isFinite(mathCell) : (String(mathCell ?? "").trim() !== "" && !isNaN(parseFloat(mathCell)));
      if ((rawCell !== "" && rawCell !== "—") || hasMath) return false;
    }
    return true;
  };

  const getRowData = (metricKey, legacyIdx, fallbackLabel = "", excludeTerms = []) => {
    const typedRow = findTypedBudgetRow(metricKey, fallbackLabel, excludeTerms);
    if (typedRow) {
      const row = [];
      let total = 0;
      for (let m = 0; m < 12; m++) {
        let val = parseFloat(typedRow.mathValues?.[m]);
        if (isNaN(val)) val = parseMoney(typedRow.values?.[m], thousandsSeparator);
        row.push(val);
        total += val;
      }
      row.push(total);
      return row;
    }
    const effectiveIdx = resolveLegacyRowPosition(legacyIdx, fallbackLabel, excludeTerms);
    if (effectiveIdx === null || !rawVals[effectiveIdx]) return new Array(13).fill(0);
    const row = [];
    let total = 0;
    for (let m = 0; m < 12; m++) {
      let val = parseFloat(mathVals?.[effectiveIdx]?.[yearMonthOffset + m]);
      if (isNaN(val)) {
        val = parseMoney(rawVals?.[effectiveIdx]?.[yearMonthOffset + m], thousandsSeparator);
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
    return getMarginThresholdColor(label, numVal, allFYData?.thresholds || keyData?.thresholds || []);
  };

  const hasTypedBudget = Array.isArray(data?.years) && data.years.some((y) => Array.isArray(y?.rows) && y.rows.length > 0);

  if (error && (!data || (!hasTypedBudget && rawVals.length === 0))) {
    return <PortalErrorCard title="Unable to load budget data" error={error} onRetry={onRefresh} />;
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
          fontFamily: "var(--font-pulse-sans)",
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

  if (!data || (!hasTypedBudget && rawVals.length === 0)) {
    if (!showKpis) return <BudgetSkeleton showKpis={false} />;
    return <BudgetSkeleton />;
  }

  // Semantic row extraction matching relational & legacy budget metrics
  const conf = getRowData(
    isRevMode ? "confirmed_revenue" : "confirmed_income",
    isRevMode ? 4 : 20,
    isRevMode ? "confirmed revenue" : "confirmed income"
  );
  const pipe = getRowData(
    isRevMode ? "pipeline_revenue" : "pipeline_income",
    isRevMode ? 5 : 21,
    isRevMode ? "pipeline revenue" : "pipeline income"
  );
  const nb = getRowData(
    isRevMode ? "nb_to_find_revenue" : "nb_to_find_income",
    isRevMode ? 6 : 22,
    "new business to find"
  );

  const hasPassThroughRow = isRevMode && directCostsMode === "Pass-through";
  const staffDel = getRowData("staff_costs_delivery", 28, "staff costs - delivery");
  const dirCosts = hasPassThroughRow
    ? getRowData("direct_costs_cos", 29, "pass-through costs")
    : new Array(13).fill(0);
  const expDel = getRowData("other_expenses_delivery", hasPassThroughRow ? 30 : 29, "other expenses - delivery");

  const isNoGrossProfitMode = Boolean(
    keyData?.outgoingsMeta?.useGrossProfitMethod === false ||
    String(keyData?.outgoingsMeta?.useGrossProfitMethod || "").trim().toLowerCase() === "no" ||
    data?.breakdown?.useGpMethod === false ||
    data?.years?.[selectedYearIdx]?.rows?.some((r) => String(r?.label || "").toLowerCase().trim() === "total outgoings") ||
    allFYData?.years?.some((y) => y?.rows?.some((r) => String(r?.label || "").toLowerCase().trim() === "total outgoings")) ||
    rawVals?.some((r) => String(r?.[0] || "").toLowerCase().trim() === "total outgoings")
  );

  const staffNonDel = getRowData("staff_costs_non_delivery", 39, isNoGrossProfitMode ? "staff costs" : "staff costs - non-delivery");
  const expNonDel = getRowData("other_expenses_non_delivery", 40, isNoGrossProfitMode ? "other expenses" : "other expenses - non-delivery");

  const preTotalCoS = getRowData("total_cos", 32, "total costs of sale");
  const preGp = getRowData("gross_profit", 34, "gross profit", ["%", "margin"]);
  const preTotalOverheads = getRowData("total_overheads", 42, isNoGrossProfitMode ? "total outgoings" : "total overheads");
  const preOpProfit = getRowData("operating_profit", 46, "operating profit", ["%", "margin"]);
  const isStaffRedacted = Boolean(
    isSenior ||
    (isBudgetRowMasked("staff_costs_delivery", 28, "staff costs - delivery") &&
      isBudgetRowMasked("staff_costs_non_delivery", 39, isNoGrossProfitMode ? "staff costs" : "staff costs - non-delivery") &&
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
  const opProfit = isStaffRedacted ? preOpProfit : (isNoGrossProfitMode ? totalRev.map((v, i) => v - totalOverheads[i]) : gp.map((v, i) => v - totalOverheads[i]));
  const opProfitPct = opProfit.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));
  const staffToIncPct = isStaffRedacted
    ? new Array(13).fill(null)
    : totalRev.map((v, i) => (totalRev[i] ? (staffDel[i] + staffNonDel[i]) / totalRev[i] : 0));

  const showExtraRows = Boolean(allFYData?.years?.[0]?.rows?.length > 32);

  // Month header labels
  const monthHeaders = [];
  for (let m = 0; m < 12; m++) {
    const rawH =
      data?.years?.[selectedYearIdx]?.headerMonths?.[m] ||
      allFYData?.years?.[selectedYearIdx + 1]?.headerMonths?.[m] ||
      rawVals[0]?.[yearMonthOffset + m];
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

  const addDataRow = (label, dataArr, isCurrency, isBigTotal, isMargin, bg, color, isBold = false, isRedacted = false, ddType = null) => {
    let accentBar = null;
    const l = String(label || "").toLowerCase();
    if (l.includes("gross profit margin") || l.includes("gross profit %")) accentBar = "#e69138";
    else if (l.includes("overheads as %") || l.includes("overheads %") || l.includes("outgoings as %") || l.includes("outgoings %")) accentBar = "#45818e";
    else if (l.includes("operating profit %")) accentBar = "#1155cc";
    else if (l.includes("post-tax profit %")) accentBar = POST_TAX_PROFIT_ACCENT;
    else if (l.includes("staff costs to") || l.includes("staff ratio")) accentBar = "#64748b";

    tableRows.push({
      type: "data",
      label,
      data: dataArr,
      isCurrency,
      isBigTotal,
      isMargin,
      isRedacted,
      ddType,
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

  if (!isNoGrossProfitMode) {
    addSectionHeader("Costs of sale");
    addDataRow("Staff costs - delivery", staffDel, true, false, false, "#ffffff", "#0047AB", false, isStaffRedacted, "staffDel");
    if (isRevMode && directCostsMode === "Pass-through") {
      addDataRow("Pass-through costs", dirCosts, true, false, false, "#ffffff", "#0047AB");
    }
    addDataRow("Other expenses - delivery", expDel, true, false, false, "#ffffff", "#0047AB", false, false, "expDel");
    addSpacer(4);
    addDataRow("Total costs of sale", totalCoS, true, false, false, "#ffffff", "#0047AB", true);
    addSpacer(12);
    addDataRow("Gross profit", gp, true, true, false, "#e69138", "#ffffff");
    addSpacer(10);
    addDataRow("Gross profit margin %", gpMargin, false, false, true, "#ffffff", "#0047AB");
    addSpacer(16);

    addSectionHeader("Overheads");
    addDataRow("Staff costs - non-delivery", staffNonDel, true, false, false, "#ffffff", "#0047AB", false, isStaffRedacted, "staffNonDel");
    addDataRow("Other expenses - non-delivery", expNonDel, true, false, false, "#ffffff", "#0047AB", false, false, "expNonDel");
    addSpacer(20);
    addDataRow("Total overheads", totalOverheads, true, true, false, "#45818e", "#ffffff");
    addSpacer(12);
    addDataRow(isRevMode ? "Overheads as % of revenue" : "Overheads as % of income", overheadsPct, false, false, true, "#ffffff", "#0047AB");
    addSpacer(20);
  } else {
    addSectionHeader("Outgoings");
    addDataRow("Staff costs", staffNonDel, true, false, false, "#ffffff", "#0047AB", false, isStaffRedacted, "staffNonDel");
    addDataRow("Other expenses", expNonDel, true, false, false, "#ffffff", "#0047AB", false, false, "expNonDel");
    addSpacer(20);
    addDataRow("Total outgoings", totalOverheads, true, true, false, "#45818e", "#ffffff");
    addSpacer(12);
    addDataRow(isRevMode ? "Outgoings as % of revenue" : "Outgoings as % of income", overheadsPct, false, false, true, "#ffffff", "#0047AB");
    addSpacer(20);
  }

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

  const activeBop =
    data?.belowOperatingProfitByYear?.[selectedYearIdx] ||
    data?.breakdown?.belowOperatingProfitByFy?.[selectedYearIdx] ||
    null;

  if (showBelowOpProfit && activeBop) {
    const to13 = (arr, tot) => [
      ...Array.from({ length: 12 }, (_, m) => Number(arr?.[m]) || 0),
      Number(tot) || 0,
    ];
    addSpacer(14);
    if (activeBop.hasNonOpIncome) {
      addDataRow(
        "Non-operating income",
        to13(activeBop.nonOpIncomeMonths, activeBop.nonOpIncomeTotal),
        true,
        false,
        false,
        "#ffffff",
        "#0047AB"
      );
    }
    if (activeBop.hasNonOpExpense) {
      addDataRow(
        "Non-operating expenses",
        to13(activeBop.nonOpExpenseMonths, activeBop.nonOpExpenseTotal),
        true,
        false,
        false,
        "#ffffff",
        "#0047AB"
      );
    }
    addDataRow(
      "Corporation tax (modelled)",
      to13(activeBop.modelledTaxMonths, activeBop.modelledTaxTotal),
      true,
      false,
      false,
      "#ffffff",
      "#0047AB",
      false,
      false,
      "corpTax"
    );
    addDataRow(
      "Post-tax profit",
      to13(activeBop.postTaxProfitMonths, activeBop.postTaxProfitTotal),
      true,
      true,
      false,
      POST_TAX_PROFIT_BAR_BG,
      "#ffffff"
    );
    addSpacer(10);
    addDataRow(
      "Post-tax profit %",
      to13(activeBop.postTaxProfitPctMonths, activeBop.postTaxProfitPctTotal),
      false,
      false,
      true,
      "#ffffff",
      "#0047AB"
    );
  }

  const COMPOSITE_METRIC_KEYS = new Set([
    "total_revenue",
    "total_cos",
    "gross_profit",
    "total_overheads",
    "op_profit",
  ]);

  const buildBudgetCellCompareSnapshot = (row, mIdx, customPeriodLabel = "") => {
    if (!row || row.type !== "data" || row.isRedacted) return null;
    const valIdx = mIdx === -1 ? 12 : mIdx;
    const rawVal = row.data?.[valIdx];
    const norm = normalizeComparisonMetric(row.label, { ddType: row.ddType || "" });
    const periodLabel = customPeriodLabel || (mIdx === -1 ? `${activeFyLabel} total` : monthHeaders[mIdx] || `Month ${mIdx + 1}`);
    const periodKey = `${activeFyLabel}::${mIdx === -1 ? "fy_total" : `m_${mIdx}`}`;
    const dispVal = row.isCurrency ? formatMoney(rawVal) : formatPct(rawVal);

    let numeratorVal = null;
    let denominatorVal = null;
    if (!row.isCurrency) {
      denominatorVal = totalRev[valIdx] ?? 0;
      if (norm.metricKey === "gp_margin") numeratorVal = gp[valIdx] ?? 0;
      else if (norm.metricKey === "op_margin") numeratorVal = opProfit[valIdx] ?? 0;
      else if (norm.metricKey === "overheads_pct") numeratorVal = totalOverheads[valIdx] ?? 0;
    }

    return createFigureSnapshot({
      sourceType: "budget",
      sourceBadge: "Budget",
      label: row.label,
      ddType: row.ddType || "",
      fyLabel: activeFyLabel,
      periodLabel,
      periodKey,
      rawValue: norm.valueKind === "percent" ? (Number(rawVal) || 0) * 100 : rawVal,
      displayValue: dispVal,
      periodStatus: "budget",
      yearIdx: selectedYearIdx,
      monthIdx: mIdx,
      currencySymbol,
      thousandsSeparator,
      isSenior: isStaffRedacted,
      isIncomeMode: !isRevMode,
      numeratorVal,
      denominatorVal,
      rowsForComposite: tableRows.filter((tr) => tr.type === "data"),
      readCompositeRowValue: (tr) => tr.data?.[valIdx] ?? 0,
      budgetBreakdown: data?.breakdown || null,
      rehydrateSpec: { isBudget: true },
    });
  };

  const buildBudgetSubCompareSnapshot = (parentLabel, node, mIdx, rawVal, periodLabel) => {
    if (!node || !parentLabel) return null;
    const parentNorm = normalizeComparisonMetric(parentLabel);
    return createFigureSnapshot({
      sourceType: "budget",
      sourceBadge: "Budget",
      label: node.label,
      isExpandedSub: true,
      parentMetricKey: parentNorm.metricKey,
      subClient: node.clientLabel || "",
      subStaffKind: node.staffKind || "",
      fyLabel: activeFyLabel,
      periodLabel,
      periodKey: `${activeFyLabel}::${mIdx === -1 ? "fy_total" : `m_${mIdx}`}`,
      rawValue: rawVal,
      periodStatus: "budget",
      yearIdx: selectedYearIdx,
      monthIdx: mIdx,
      currencySymbol,
      thousandsSeparator,
      isSenior: isStaffRedacted,
      isIncomeMode: !isRevMode,
    });
  };

  const handleCellClick = (e, row, val, mIdx, periodLabel) => {
    if (!row || row.isRedacted) return;
    if (compareApi?.shouldInterceptCellClick(e)) {
      e.stopPropagation();
      const snap = buildBudgetCellCompareSnapshot(row, mIdx, periodLabel);
      if (snap) compareApi.toggleFigure(snap);
      return;
    }

    const norm = normalizeComparisonMetric(row.label, { ddType: row.ddType || "" });
    const isComposite = COMPOSITE_METRIC_KEYS.has(norm.metricKey);
    if ((!row.ddType && !isComposite) || (row.ddType !== "corpTax" && Math.abs(Number(val) || 0) < 0.001)) return;

    const isStaffType = row.ddType === "staffDel" || row.ddType === "staffNonDel";
    const isRestricted = Boolean(isStaffRedacted && isStaffType);
    const compareSnapshot = row.ddType === "corpTax" ? null : buildBudgetCellCompareSnapshot(row, mIdx, periodLabel);

    let ddData = null;
    if (row.ddType === "corpTax") {
      ddData = buildCorpTaxDeepDiveData({
        bop: activeBop,
        monthIndex: mIdx,
        periodLabel,
        taxKind: "modelled",
        isRestricted: Boolean(isStaffRedacted),
      });
    } else if (isComposite && compareSnapshot) {
      ddData = buildCompositeRowDeepDiveData({
        metricKey: norm.metricKey,
        rowLabel: row.label,
        periodLabel,
        cellVal: val,
        subLines: compareSnapshot.subLines,
        budgetBreakdown: data?.breakdown || null,
        yearIndex: selectedYearIdx,
        monthIndex: mIdx,
        isIncomeMode: !isRevMode,
        isSenior: isStaffRedacted,
        isBudget: true,
      });
    } else if (row.ddType) {
      ddData = buildBudgetDeepDiveData({
        ddType: row.ddType,
        periodLabel,
        yearIndex: selectedYearIdx,
        monthIndex: mIdx,
        cellValue: val,
        breakdown: data?.breakdown || null,
        isRestricted,
      });
    }
    if (!ddData) return;

    setActivePopover({
      isOpen: true,
      targetRect: e.currentTarget.getBoundingClientRect(),
      title: ddData.title,
      period: ddData.period,
      total: ddData.total,
      items: ddData.items || [],
      sections: ddData.sections || null,
      isLoading: row.ddType === "corpTax" ? false : Boolean(isLoading && !data?.breakdown),
      compareSnapshot,
      _clickParams: row.ddType === "corpTax" ? null : {
        ddType: row.ddType,
        periodLabel,
        yearIndex: selectedYearIdx,
        mIdx,
        val,
        isRestricted,
        isComposite,
        metricKey: norm.metricKey,
        rowLabel: row.label,
        compareSnapshot,
      },
    });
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
    fontFamily: "var(--font-pulse-sans)",
  };

  const getBudgetRowExpNodes = (r) => {
    if (!expansionsEnabled || !r?.ddType || r.isRedacted || !data?.breakdown) return [];
    const isStaffType = r.ddType === "staffDel" || r.ddType === "staffNonDel";
    const isRestricted = Boolean(isStaffRedacted && isStaffType);
    return buildBudgetExpansionNodes({
      ddType: r.ddType,
      selectedYearIdx,
      parentMonthlyValues: (r.data || []).slice(0, 12),
      parentTotalValue: r.data?.[12] ?? 0,
      breakdown: data.breakdown,
      isRestricted,
    });
  };

  const handleExpandedCellPopover = (e, node, mIdx, rawVal, periodLabel) => {
    const ddData = buildNodeCellPopoverData({ node, mIdx, periodLabel, cellVal: rawVal, currencySymbol, thousandsSeparator });
    if (!ddData) return;
    setActivePopover({
      isOpen: true,
      targetRect: e.currentTarget.getBoundingClientRect(),
      title: ddData.title,
      period: ddData.period,
      total: ddData.total,
      items: ddData.items || [],
      sections: ddData.sections || null,
      isLoading: false,
      _clickParams: null,
    });
  };

  const handleDownloadCSV = () => {
    const dateStr = new Date().toISOString().split("T")[0];
    const yearLabel = activeFyLabel.replace(/\s+/g, "_");
    const exportRows = [];
    exportRows.push([`Budget overview: ${activeFyLabel}`]);
    exportRows.push([]);
    exportRows.push(["Metric", ...monthHeaders, "", "Total"]);
    tableRows.forEach((r, rIdx) => {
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

        const expKey = r.ddType || String(rIdx);
        if (expansionsEnabled && r.ddType && expandedRows[expKey]) {
          const nodes = getBudgetRowExpNodes(r);
          const subCsvRows = flattenExpandedNodesForCsv(nodes, expandedSubNodes, (node) => [
            `${"  ".repeat(node.depth || 1)}${node.label}${node.subLabel ? ` (${node.subLabel})` : ""}`,
            ...(node.monthlyValues || []).map((v) => formatMoney(v)),
            "",
            formatMoney(node.totalValue),
          ]);
          exportRows.push(...subCsvRows);
        }
      }
    });

    downloadCsv(`Pulse_Budget_Overview_${yearLabel}_${dateStr}.csv`, exportRows);
  };

  return (
    <div
      className="bud-ov-view-root"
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
          <h2
            style={{
              fontSize: "1.4rem",
              fontWeight: 700,
              color: "#0047AB",
              margin: 0,
              fontFamily: "var(--font-pulse-sans)",
            }}
          >
            Budget overview
          </h2>

          {/* Controls */}
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
              <PulseCompareTrigger variant="toolbar" />
            </span>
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

            <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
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
            </span>
            <PortalHeaderMobileOverflow showCompare={true} onDownloadCsv={handleDownloadCSV} />
          </div>
        </div>

        {/* Row 2: Financial Year Selector */}
        <div
          className="portal-subbar-row"
          style={{
            display: "flex",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "8px 10px",
            width: "100%",
          }}
        >
          <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "2px 4px" }}>
            <button
              type="button"
              onClick={() => setUserYearIdx(Math.max(0, selectedYearIdx - 1))}
              disabled={selectedYearIdx <= 0}
              aria-label="Previous year"
              title="Previous year"
              style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: selectedYearIdx > 0 ? "#0047AB" : "#94a3b8", cursor: selectedYearIdx > 0 ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
            </button>
            <span style={{ fontSize: "12px", fontWeight: 700, color: "#0047AB", padding: "0 6px", whiteSpace: "nowrap" }}>
              {activeFyLabel}
            </span>
            <button
              type="button"
              onClick={() => setUserYearIdx(Math.min(maxYearIdx, selectedYearIdx + 1))}
              disabled={selectedYearIdx >= maxYearIdx}
              aria-label="Next year"
              title="Next year"
              style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: selectedYearIdx < maxYearIdx ? "#0047AB" : "#94a3b8", cursor: selectedYearIdx < maxYearIdx ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg>
            </button>
          </div>
          {Boolean(data?.approvedByFy?.[String(selectedYearIdx)] ?? (selectedYearIdx === 0 && data?.isApproved)) && (
            <span
              title="Approved budget"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                padding: "3px 9px",
                borderRadius: "999px",
                background: "#ecfdf5",
                border: "1px solid #a7f3d0",
                color: "#065f46",
                fontSize: "11.5px",
                fontWeight: 600,
              }}
            >
              Approved
            </span>
          )}
        </div>
      </div>

      {/* Mobile horizontal scroll hint */}
      <div className="portal-table-scroll-hint">Scroll sideways to view all months →</div>

      {/* Main Budget Table */}
      <div className="bud-ov-matrix-scope" style={{ position: "relative", width: "100%", display: "flex", alignItems: "center" }}>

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
          <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", width: "100%" }}>
            <table
              className="fy-main-table"
              style={{
                width: "100%",
                minWidth: "980px",
                tableLayout: "fixed",
                borderCollapse: "separate",
                borderSpacing: 0,
                fontSize: "11.5px",
                fontFamily: "var(--font-pulse-sans)",
              }}
            >
              <thead>
                <tr style={{ background: "#0047AB", color: "#ffffff", height: "31px" }}>
                  <th
                    className="fy-col-first"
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
                      className="fy-col-month"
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
                    className="fy-col-total"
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
                          {renderResponsiveFinLabel(r.label)}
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
                  const canExpand = Boolean(expansionsEnabled && r.ddType && r.ddType !== "corpTax" && !r.isRedacted && data?.breakdown);
                  const expKey = r.ddType || String(rIdx);
                  const isRowExpanded = Boolean(canExpand && expandedRows[expKey]);
                  const toggleBudgetRow = () => {
                    if (!canExpand) return;
                    setExpandedRows((prev) => ({ ...prev, [expKey]: !prev[expKey] }));
                  };
                  const expNodes = isRowExpanded ? getBudgetRowExpNodes(r) : [];

                  return (
                    <React.Fragment key={rIdx}>
                    <tr
                      style={{
                        height: rowHeight,
                        background: isBigTotal ? rowBg : "#ffffff",
                        borderBottom,
                        fontWeight: isBold ? 700 : 400,
                      }}
                    >
                      {/* Line item label (Col A) */}
                      <td
                        onClick={canExpand ? toggleBudgetRow : undefined}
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
                          cursor: canExpand ? "pointer" : "default",
                          boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                        }}
                        title={r.label}
                      >
                        {canExpand && (
                          <SubtleExpansionArrow
                            isExpanded={isRowExpanded}
                            onToggle={toggleBudgetRow}
                            isMajor={Boolean(isBigTotal)}
                            label={r.label}
                          />
                        )}
                        {renderResponsiveFinLabel(r.label)}
                      </td>

                      {/* 12 Month values */}
                      {Array.from({ length: 12 }).map((_, mIdx) => {
                        const val = r.data[mIdx];
                        const displayVal = r.isRedacted ? "—" : (r.isCurrency ? formatMoney(val) : formatPct(val));
                        const monthLabel = monthHeaders[mIdx] || `Month ${mIdx + 1}`;
                        const normMetric = normalizeComparisonMetric(r.label, { ddType: r.ddType || "" });
                        const isComposite = COMPOSITE_METRIC_KEYS.has(normMetric.metricKey);
                        const isClickable = Boolean((r.ddType || isComposite) && !r.isRedacted && (r.ddType === "corpTax" || Math.abs(Number(val) || 0) >= 0.001));
                        const cellSnap = !r.isRedacted ? buildBudgetCellCompareSnapshot(r, mIdx, monthLabel) : null;
                        const selOrder = cellSnap ? compareApi?.getSelectionOrder(cellSnap.id) || 0 : 0;
                        const canCompare = Boolean(compareApi?.isCompareMode && cellSnap);
                        const compareStyle = getCompareCellOverlayStyle({
                          isSelected: selOrder > 0,
                          isMajor: Boolean(isBigTotal),
                          isCompareMode: Boolean(compareApi?.isCompareMode),
                          isSelectable: Boolean(cellSnap),
                        });

                        if (isBigTotal) {
                          return (
                            <td
                              key={mIdx}
                              onMouseDown={(e) => {
                                if (cellSnap) compareApi?.handleCompareMouseDown?.(e, cellSnap);
                              }}
                              onMouseEnter={(e) => {
                                if (cellSnap) compareApi?.handleCompareMouseEnter?.(e, cellSnap);
                              }}
                              onClick={(e) => handleCellClick(e, r, val, mIdx, monthLabel)}
                              style={{
                                padding: "4.5px 4px",
                                textAlign: "right",
                                color: "#ffffff",
                                fontSize: "13px",
                                fontWeight: 700,
                                background: "transparent",
                                whiteSpace: "nowrap",
                                fontVariantNumeric: "tabular-nums",
                                cursor: isClickable || canCompare ? "pointer" : "default",
                                textDecoration: isClickable && !compareApi?.isCompareMode ? "underline dashed rgba(255,255,255,0.6) 1px" : "none",
                                textUnderlineOffset: "2px",
                                ...compareStyle,
                              }}
                            >
                              <CompareSelectionBadge order={selOrder} isMajor={true} />
                              {displayVal}
                            </td>
                          );
                        }

                        if (isMargin) {
                          const threshBg = r.isRedacted ? null : getMarginColor(r.label, val);
                          return (
                            <td
                              key={mIdx}
                              onMouseDown={(e) => {
                                if (cellSnap) compareApi?.handleCompareMouseDown?.(e, cellSnap);
                              }}
                              onMouseEnter={(e) => {
                                if (cellSnap) compareApi?.handleCompareMouseEnter?.(e, cellSnap);
                              }}
                              onClick={(e) => {
                                if (cellSnap && compareApi?.shouldInterceptCellClick(e)) {
                                  e.stopPropagation();
                                  compareApi.toggleFigure(cellSnap);
                                }
                              }}
                              style={{
                                padding: "1px 2px",
                                background: "#ffffff",
                                textAlign: "right",
                                height: "21px",
                                cursor: canCompare ? "pointer" : "default",
                                ...compareStyle,
                              }}
                            >
                              <CompareSelectionBadge order={selOrder} isMajor={false} />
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
                            onMouseDown={(e) => {
                              if (cellSnap) compareApi?.handleCompareMouseDown?.(e, cellSnap);
                            }}
                            onClick={(e) => handleCellClick(e, r, val, mIdx, monthLabel)}
                            style={{
                              padding: "4.5px 4px",
                              textAlign: "right",
                              background: "#ffffff",
                              color: rowColor,
                              fontWeight: isBold ? 700 : 400,
                              fontStyle: isMargin ? "italic" : "normal",
                              fontSize: fontSize,
                              cursor: isClickable || canCompare ? "pointer" : "default",
                              textDecoration: isClickable && !compareApi?.isCompareMode ? "underline dashed #94a3b8 1px" : "none",
                              textUnderlineOffset: "2px",
                              whiteSpace: "nowrap",
                              fontVariantNumeric: "tabular-nums",
                              transition: "background-color 0.15s ease",
                              ...compareStyle,
                            }}
                            onMouseEnter={(e) => {
                              if (cellSnap) compareApi?.handleCompareMouseEnter?.(e, cellSnap);
                              if (isClickable || canCompare) e.currentTarget.style.filter = "brightness(0.92)";
                            }}
                            onMouseLeave={(e) => {
                              if (isClickable || canCompare) e.currentTarget.style.filter = "none";
                            }}
                          >
                            <CompareSelectionBadge order={selOrder} isMajor={false} />
                            {displayVal}
                          </td>
                        );
                      })}

                      {/* Total cell (Continuous unbroken Total column shading) */}
                      {(() => {
                        const totalVal = r.data[12];
                        const displayTotal = r.isRedacted ? "—" : (r.isCurrency ? formatMoney(totalVal) : formatPct(totalVal));
                        const totalColBg = "rgba(0, 71, 171, 0.04)";
                        const totalPeriodLabel = `${activeFyLabel} total`;
                        const normMetric = normalizeComparisonMetric(r.label, { ddType: r.ddType || "" });
                        const isComposite = COMPOSITE_METRIC_KEYS.has(normMetric.metricKey);
                        const isClickable = Boolean((r.ddType || isComposite) && !r.isRedacted && (r.ddType === "corpTax" || Math.abs(Number(totalVal) || 0) >= 0.001));
                        const totalSnap = !r.isRedacted ? buildBudgetCellCompareSnapshot(r, -1, totalPeriodLabel) : null;
                        const totalSelOrder = totalSnap ? compareApi?.getSelectionOrder(totalSnap.id) || 0 : 0;
                        const canCompareTotal = Boolean(compareApi?.isCompareMode && totalSnap);
                        const totalCompareStyle = getCompareCellOverlayStyle({
                          isSelected: totalSelOrder > 0,
                          isMajor: Boolean(isBigTotal),
                          isCompareMode: Boolean(compareApi?.isCompareMode),
                          isSelectable: Boolean(totalSnap),
                        });

                        if (isBigTotal) {
                          return (
                            <td
                              onMouseDown={(e) => {
                                if (totalSnap) compareApi?.handleCompareMouseDown?.(e, totalSnap);
                              }}
                              onMouseEnter={(e) => {
                                if (totalSnap) compareApi?.handleCompareMouseEnter?.(e, totalSnap);
                              }}
                              onClick={(e) => handleCellClick(e, r, totalVal, -1, totalPeriodLabel)}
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
                                cursor: isClickable || canCompareTotal ? "pointer" : "default",
                                textDecoration: isClickable && !compareApi?.isCompareMode ? "underline dashed rgba(255,255,255,0.6) 1px" : "none",
                                textUnderlineOffset: "2px",
                                ...totalCompareStyle,
                              }}
                            >
                              <CompareSelectionBadge order={totalSelOrder} isMajor={true} />
                              {displayTotal}
                            </td>
                          );
                        }

                        if (isMargin) {
                          const totalThreshBg = r.isRedacted ? null : getMarginColor(r.label, totalVal);
                          return (
                            <td
                              onMouseDown={(e) => {
                                if (totalSnap) compareApi?.handleCompareMouseDown?.(e, totalSnap);
                              }}
                              onMouseEnter={(e) => {
                                if (totalSnap) compareApi?.handleCompareMouseEnter?.(e, totalSnap);
                              }}
                              onClick={(e) => {
                                if (totalSnap && compareApi?.shouldInterceptCellClick(e)) {
                                  e.stopPropagation();
                                  compareApi.toggleFigure(totalSnap);
                                }
                              }}
                              style={{
                                padding: "1px 2px",
                                background: totalColBg,
                                borderLeft: "1px solid #cbd5e1",
                                textAlign: "right",
                                height: "21px",
                                cursor: canCompareTotal ? "pointer" : "default",
                                ...totalCompareStyle,
                              }}
                            >
                              <CompareSelectionBadge order={totalSelOrder} isMajor={false} />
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
                            onMouseDown={(e) => {
                              if (totalSnap) compareApi?.handleCompareMouseDown?.(e, totalSnap);
                            }}
                            onClick={(e) => handleCellClick(e, r, totalVal, -1, totalPeriodLabel)}
                            style={{
                              padding: "4.5px 10px",
                              textAlign: "right",
                              background: totalColBg,
                              borderLeft: "1px solid #cbd5e1",
                              color: "#0047AB",
                              fontWeight: isBold ? 700 : 600,
                              fontStyle: isMargin ? "italic" : "normal",
                              fontSize: fontSize,
                              cursor: isClickable || canCompareTotal ? "pointer" : "default",
                              textDecoration: isClickable && !compareApi?.isCompareMode ? "underline dashed #0047AB 1px" : "none",
                              textUnderlineOffset: "2px",
                              whiteSpace: "nowrap",
                              fontVariantNumeric: "tabular-nums",
                              transition: "background-color 0.15s ease",
                              ...totalCompareStyle,
                            }}
                            onMouseEnter={(e) => {
                              if (totalSnap) compareApi?.handleCompareMouseEnter?.(e, totalSnap);
                              if (isClickable || canCompareTotal) e.currentTarget.style.filter = "brightness(0.92)";
                            }}
                            onMouseLeave={(e) => {
                              if (isClickable || canCompareTotal) e.currentTarget.style.filter = "none";
                            }}
                          >
                            <CompareSelectionBadge order={totalSelOrder} isMajor={false} />
                            {displayTotal}
                          </td>
                        );
                      })()}
                    </tr>
                    {isRowExpanded && (
                      <PerformanceExpandedRows
                        nodes={expNodes}
                        openMap={expandedSubNodes}
                        onToggleNode={(nKey) =>
                          setExpandedSubNodes((prev) => ({ ...prev, [nKey]: !prev[nKey] }))
                        }
                        monthStatuses={[]}
                        colCount={12}
                        hasTotalCol={true}
                        currencySymbol={currencySymbol}
                        thousandsSeparator={thousandsSeparator}
                        isLoading={Boolean(isLoading && !data?.breakdown)}
                        compareApi={compareApi}
                        disableJobLinks={true}
                        buildSubCompareSnapshot={(node, mIdx, rawVal) => {
                          const pLbl =
                            mIdx === -1
                              ? `${activeFyLabel} total`
                              : monthHeaders[mIdx] || `Month ${mIdx + 1}`;
                          return buildBudgetSubCompareSnapshot(r.label, node, mIdx, rawVal, pLbl);
                        }}
                        onCellPopoverClick={(e, node, mIdx, rawVal) => {
                          const pLbl =
                            mIdx === -1
                              ? `${activeFyLabel} total`
                              : monthHeaders[mIdx] || `Month ${mIdx + 1}`;
                          handleExpandedCellPopover(e, node, mIdx, rawVal, pLbl);
                        }}
                      />
                    )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          <BelowOperatingProfitToggle
            expanded={showBelowOpProfit}
            onToggle={() => setShowBelowOpProfit((prev) => !prev)}
          />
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
        onClose={() => setActivePopover(null)}
        isLoading={Boolean(activePopover?.isLoading)}
        noteTarget={null}
        compareSnapshot={activePopover?.compareSnapshot || null}
        disableJobLinks={true}
      />

      <style jsx>{`
      .portal-table-scroll-hint {
        display: none;
      }
      .bud-ov-view-root :global(.perf-lbl-mobile) {
        display: none;
      }
      @media (max-width: 768px) {
        .portal-table-scroll-hint {
          display: none !important;
        }
      }
      @media (max-width: 640px) {
        .portal-title-row h2 {
          font-size: 1.25rem !important;
          line-height: 1.25 !important;
        }
        .bud-ov-view-root :global(.perf-lbl-desktop) {
          display: none !important;
        }
        .bud-ov-view-root :global(.perf-lbl-mobile) {
          display: inline !important;
        }
        .bud-ov-matrix-scope {
          container-type: inline-size;
        }
        .bud-ov-matrix-scope > * {
          --bud-sticky-w: 135px;
          --bud-month-w: calc((100vw - 34px - 135px) / 3);
          --bud-total-w: calc((100vw - 34px - 135px) / 3);
        }
        @supports (width: 100cqi) {
          .bud-ov-matrix-scope > * {
            --bud-month-w: calc((100cqi - 2px - 135px) / 3);
            --bud-total-w: calc((100cqi - 2px - 135px) / 3);
          }
        }
        .bud-ov-view-root :global(.fy-main-table) {
          width: calc(var(--bud-sticky-w, 135px) + 12 * var(--bud-month-w, 76px) + var(--bud-total-w, 76px)) !important;
          min-width: calc(var(--bud-sticky-w, 135px) + 12 * var(--bud-month-w, 76px) + var(--bud-total-w, 76px)) !important;
          max-width: calc(var(--bud-sticky-w, 135px) + 12 * var(--bud-month-w, 76px) + var(--bud-total-w, 76px)) !important;
        }
        .bud-ov-view-root :global(.fy-col-first),
        .bud-ov-view-root :global(.fy-main-table tr > th:first-child),
        .bud-ov-view-root :global(.fy-main-table tr > td:first-child) {
          width: var(--bud-sticky-w, 135px) !important;
          min-width: var(--bud-sticky-w, 135px) !important;
          max-width: var(--bud-sticky-w, 135px) !important;
          white-space: normal !important;
          line-height: 1.2 !important;
          overflow: visible !important;
          text-overflow: clip !important;
        }
        .bud-ov-view-root :global(.fy-col-month),
        .bud-ov-view-root :global(.fy-main-table tr > td:not(:first-child):not(:last-child)) {
          width: var(--bud-month-w, 76px) !important;
          min-width: var(--bud-month-w, 76px) !important;
          max-width: var(--bud-month-w, 76px) !important;
        }
        .bud-ov-view-root :global(.fy-col-total),
        .bud-ov-view-root :global(.fy-main-table tr > th:last-child),
        .bud-ov-view-root :global(.fy-main-table tr > td:last-child) {
          width: var(--bud-total-w, 76px) !important;
          min-width: var(--bud-total-w, 76px) !important;
          max-width: var(--bud-total-w, 76px) !important;
        }
      }
      @media (orientation: landscape) and (max-height: 600px) {
        .fy-table-scroll-wrapper {
          margin: 0 !important;
          width: 100% !important;
        }
      }
      @media (max-width: 768px) and (orientation: portrait) {
        .fy-table-scroll-wrapper {
          margin: 0 !important;
          width: 100% !important;
        }
      }
    `}</style>
    </div>
  );
}
