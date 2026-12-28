import React, { useState, useMemo, useEffect } from "react";
import { BudgetSkeleton } from "../Skeleton";
import PortalErrorCard from "./PortalErrorCard";
import BelowOperatingProfitToggle, {
  POST_TAX_PROFIT_BAR_BG,
  POST_TAX_PROFIT_ACCENT,
} from "./BelowOperatingProfitToggle";
import { getMarginThresholdColor } from "../../utils/marginThresholds";
import { findPerformanceRowForBudgetVariance } from "../../utils/budgetCalcHelper";
import { resolveCalendarFyLabel } from "../../utils/fyLabelHelper";
import { formatMoney as universalFormatMoney, parseMoney as universalParseMoney, hasNBToFindInPerformance, hasNBToFindInBudget } from "../../services/deepDiveHelper";
import {
  getAvailableGroupDimensions,
  buildDimensionFolderNodes,
  buildBudgetVarianceExpansionNodes,
  flattenExpandedNodesForCsv,
} from "../../services/performanceExpansionHelper";
import {
  SubtleExpansionArrow,
  VarianceExpandedRows,
} from "./PerformanceExpandedRows";
import { downloadCsv } from "../../utils/helpers";
import PulseNoteTrigger from "./PulseNoteTrigger";
import PulseCompareTrigger, { CompareSelectionBadge, getCompareCellOverlayStyle } from "./PulseCompareTrigger";
import { usePulseCompareOptional } from "../../contexts/PulseCompareContext";
import { createFigureSnapshot } from "../../services/figureComparisonHelper";
import { DeepDiveEngine } from "../../services/deepDiveHelper";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { buildScreenNoteKey } from "../../utils/pulseNotesKeys";
import {
  readPortalSearchParams,
  syncPortalViewParams,
  formatFyParam,
  findFyIndexByParam,
  formatMonthParam,
  findMonthIndexByParam,
  parseMonthLabelToYm,
  matchCaseInsensitiveOption,
  parseBoolParam,
} from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";
import { useIsMobileViewport, formatConciseMobileFinLabel } from "../../hooks/useMobilePortrait";
import { PortalHeaderMobileOverflow } from "./PortalMobileDrawer";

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
  showExpansionBreakdowns = true,
  showKpis = true,
  surface = "portal",
}) {
  const expansionsEnabled = Boolean(
    showExpansionBreakdowns &&
      allFYData?.showExpansionBreakdowns !== false &&
      data?.showExpansionBreakdowns !== false &&
      keyData?.showExpansionBreakdowns !== false
  );
  const [viewMode, setViewMode] = useState("ytd"); // 'month' | 'ytd' | 'fy'
  const [showMonthVariances, setShowMonthVariances] = useState(false);
  const [monthVarMode, setMonthVarMode] = useState("amount"); // 'amount' | 'pct' | 'columns'
  const [userMonthIdx, setUserMonthIdx] = useState(null);
  const [userYearIdx, setUserYearIdx] = useState(null);
  const [expandedRows, setExpandedRows] = useState({});
  const [expandedSubNodes, setExpandedSubNodes] = useState({});
  const [showBelowOpProfit, setShowBelowOpProfit] = useState(false);
  const [mobileShowMonthlyBreakdown, setMobileShowMonthlyBreakdown] = useState(false);
  const isMobile = useIsMobileViewport(768);
  const { openNotes, getEntitySummary } = usePulseNotes();
  const compareApi = usePulseCompareOptional();

  useEffect(() => {
    setExpandedRows({});
    setExpandedSubNodes({});
    setUserYearIdx(null);
    setUserMonthIdx(null);
  }, [clientName]);

  const years = useMemo(() => allFYData?.years || [], [allFYData?.years]);
  const maxBudgetYearIdx = Math.max(0, (data?.years?.length || (years.length > 1 ? years.length - 1 : 3)) - 1);

  const defaultYearIdx = useMemo(() => {
    if (allFYData?.currentYearIdx !== undefined && allFYData.currentYearIdx > 0) {
      return Math.min(maxBudgetYearIdx, Math.max(0, allFYData.currentYearIdx - 1));
    }
    if (data?.currentYearIdx !== undefined) {
      return Math.min(maxBudgetYearIdx, Math.max(0, data.currentYearIdx));
    }
    return 1; // Default to Year 2
  }, [allFYData?.currentYearIdx, data?.currentYearIdx, maxBudgetYearIdx]);

  const selectedYearIdx = Math.min(maxBudgetYearIdx, Math.max(0, userYearIdx !== null ? userYearIdx : defaultYearIdx));

  const rawVals = data?.rawVals || [];
  const mathVals = data?.mathVals || rawVals;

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
    const headerMonths = curYearObj?.headerMonths || allFYData?.years?.[selectedYearIdx + 1]?.headerMonths || activeYear?.headerMonths;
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
  }, [data, selectedYearIdx, allFYData, keyData, activeYear?.headerMonths]);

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

  const budgetFyLabels = useMemo(() => {
    const out = [];
    for (let idx = 0; idx <= maxBudgetYearIdx; idx++) {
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
  }, [maxBudgetYearIdx, data?.years, allFYData?.years, keyData?.outgoings?.fyLabels]);

  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const dataReady = Boolean(!isLoading && data && data.hasBudget !== false && years.length > 0);

  useEffect(() => {
    if (!dataReady || urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    const matchedMode = matchCaseInsensitiveOption(sp.get("mode"), ["month", "ytd", "fy"]);
    if (matchedMode) {
      setViewMode(matchedMode);
    } else if (popstateTick > 0) {
      setViewMode("ytd");
    }

    const rawMonthVars = sp.get("monthVars");
    if (rawMonthVars !== null) {
      setShowMonthVariances(parseBoolParam(rawMonthVars));
    } else if (popstateTick > 0) {
      setShowMonthVariances(false);
    }

    const matchedVarDisplay = matchCaseInsensitiveOption(sp.get("varDisplay"), ["amount", "pct", "columns"]);
    if (matchedVarDisplay) {
      setMonthVarMode(matchedVarDisplay);
    } else if (popstateTick > 0) {
      setMonthVarMode("amount");
    }

    const rawFy = sp.get("fy");
    const rawMonth = sp.get("month");
    let matchedYearIdx = rawFy ? findFyIndexByParam(budgetFyLabels, rawFy) : -1;

    if (matchedYearIdx === -1 && rawMonth) {
      const targetYm = parseMonthLabelToYm(rawMonth);
      if (targetYm) {
        for (let bIdx = 0; bIdx <= maxBudgetYearIdx; bIdx++) {
          const candActiveIdx = Math.min(Math.max(0, bIdx + 1), Math.max(0, years.length - 1));
          const candMonths = years[candActiveIdx]?.headerMonths || [];
          if (findMonthIndexByParam(candMonths, targetYm) !== -1) {
            matchedYearIdx = bIdx;
            break;
          }
        }
      }
    }

    const effectiveYearIdx = matchedYearIdx >= 0 ? matchedYearIdx : defaultYearIdx;
    if (matchedYearIdx >= 0) {
      setUserYearIdx(matchedYearIdx);
    } else if (popstateTick > 0 && !rawFy) {
      setUserYearIdx(null);
    }

    if (rawMonth) {
      const targetActiveIdx = Math.min(Math.max(0, effectiveYearIdx + 1), Math.max(0, years.length - 1));
      const targetMonths = years[targetActiveIdx]?.headerMonths || [];
      const mIdx = findMonthIndexByParam(targetMonths, rawMonth);
      if (mIdx >= 0) {
        setUserMonthIdx(mIdx);
      }
    } else if (popstateTick > 0) {
      setUserMonthIdx(null);
    }

    setUrlHydratedKey(hydrateKey);
  }, [dataReady, urlHydratedKey, hydrateKey, popstateTick, budgetFyLabels, maxBudgetYearIdx, years, defaultYearIdx]);

  useEffect(() => {
    if (!dataReady || urlHydratedKey !== hydrateKey) return;
    syncPortalViewParams("budgetVariance", {
      mode: viewMode,
      fy: formatFyParam(activeFyLabel),
      month: viewMode === "fy" ? null : formatMonthParam(months, selectedMonthIdx),
      monthVars: showMonthVariances ? "1" : null,
      varDisplay: showMonthVariances && monthVarMode !== "amount" ? monthVarMode : null,
    });
  }, [dataReady, urlHydratedKey, hydrateKey, viewMode, activeFyLabel, months, selectedMonthIdx, showMonthVariances, monthVarMode]);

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

  const maxYearIdx = maxBudgetYearIdx;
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
    return universalParseMoney(val, thousandsSeparator);
  };

  const formatMoney = (val) => {
    return universalFormatMoney(val, 0, currencySymbol, thousandsSeparator);
  };

  const formatPct = (val) => `${Math.round((val || 0) * 100)}%`;

  const cleanStr = (s) => String(s || "").toLowerCase().replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();

  // Budget metric getter
  const yearMonthOffset = 6 + selectedYearIdx * 15;
  const resolveLegacyBudPosition = (legacyIdx, fallbackLabel = "", excludeTerms = []) => {
    let effectiveIdx = legacyIdx;
    const matchesRow = (r) => {
      const l = cleanStr(r?.[0]);
      if (!l) return false;
      if (excludeTerms.some((term) => l.includes(cleanStr(term)))) return false;
      if (l.includes(cleanStr(fallbackLabel))) return true;
      if (cleanStr(fallbackLabel) === "total costs of sale" && l.includes("total cost of sales")) return true;
      return false;
    };
    if (fallbackLabel && (!rawVals[legacyIdx] || !matchesRow(rawVals[legacyIdx]))) {
      const foundIdx = rawVals.findIndex((r) => matchesRow(r));
      if (foundIdx !== -1) effectiveIdx = foundIdx;
    }
    return effectiveIdx;
  };

  const findTypedBudRow = (metricKey, fallbackLabel = "", excludeTerms = []) => {
    const typedRows = data?.years?.[selectedYearIdx]?.rows;
    if (!Array.isArray(typedRows) || typedRows.length === 0) return null;
    const matchesRow = (r) => {
      const l = cleanStr(r?.label);
      if (!l) return false;
      if (excludeTerms.some((term) => l.includes(cleanStr(term)))) return false;
      if (l.includes(cleanStr(fallbackLabel))) return true;
      if (cleanStr(fallbackLabel) === "total costs of sale" && l.includes("total cost of sales")) return true;
      return false;
    };
    if (metricKey) {
      const exactByKey = typedRows.find((r) => r?.metricKey === metricKey);
      if (exactByKey && (!fallbackLabel || matchesRow(exactByKey) || exactByKey.metricKey === metricKey)) {
        return exactByKey;
      }
    }
    if (fallbackLabel) return typedRows.find((r) => matchesRow(r)) || null;
    return null;
  };

  const getBud = (metricKey, legacyIdx, fallbackLabel = "", excludeTerms = []) => {
    const typedRow = findTypedBudRow(metricKey, fallbackLabel, excludeTerms);
    if (typedRow) {
      return Array.from({ length: 12 }, (_, m) => {
        const val = parseFloat(typedRow.mathValues?.[m]);
        return !isNaN(val) ? val : universalParseMoney(typedRow.values?.[m], thousandsSeparator);
      });
    }
    const effectiveIdx = resolveLegacyBudPosition(legacyIdx, fallbackLabel, excludeTerms);
    const targetRow = rawVals[effectiveIdx];
    if (!targetRow) return new Array(12).fill(0);
    const row = [];
    for (let m = 0; m < 12; m++) {
      let val = parseFloat(mathVals?.[effectiveIdx]?.[yearMonthOffset + m]);
      if (isNaN(val)) {
        val = universalParseMoney(targetRow?.[yearMonthOffset + m], thousandsSeparator);
      }
      row.push(val);
    }
    return row;
  };

  const isNoGrossProfitMode = Boolean(
    keyData?.outgoingsMeta?.useGrossProfitMethod === false ||
    String(keyData?.outgoingsMeta?.useGrossProfitMethod || "").trim().toLowerCase() === "no" ||
    data?.breakdown?.useGpMethod === false ||
    data?.years?.[selectedYearIdx]?.rows?.some((r) => String(r?.label || "").toLowerCase().trim() === "total outgoings") ||
    activeYear?.rows?.some((r) => String(r?.label || "").toLowerCase().trim() === "total outgoings") ||
    rawVals?.some((r) => String(r?.[0] || "").toLowerCase().trim() === "total outgoings")
  );

  const findActRow = (labelMatch, excludeTerms = []) => {
    return findPerformanceRowForBudgetVariance(activeYear?.rows, labelMatch, excludeTerms);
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
    const actStaffDel = isNoGrossProfitMode ? null : findActRow("staff costs - delivery");
    const actStaffNonDel = isNoGrossProfitMode
      ? findActRow("staff costs", ["staff costs - delivery", "delivery staff", "%", "ratio", "to "])
      : findActRow("staff costs - non-delivery");
    const isActRowBlank = (row) =>
      Boolean(
        row &&
        Array.from({ length: 12 }).every((_, m) => {
          const mv = row.monthlyValues?.[m] ?? row.monthVals?.[m];
          return (mv === undefined || mv === "" || mv === "—") && row.monthlyMath?.[m] == null;
        })
      );
    const actMasked = isNoGrossProfitMode
      ? isActRowBlank(actStaffNonDel)
      : Boolean(isActRowBlank(actStaffDel) && (!actStaffNonDel || isActRowBlank(actStaffNonDel)));
    const hasTypedRows = Array.isArray(data?.years?.[selectedYearIdx]?.rows) && data.years[selectedYearIdx].rows.length > 0;
    const isTypedBudRowBlank = (metricKey, fallbackLabel, excludeTerms = []) => {
      if (!hasTypedRows) return null;
      const tr = findTypedBudRow(metricKey, fallbackLabel, excludeTerms);
      if (!tr) return true;
      for (let m = 0; m < 12; m++) {
        const rawCell = String(tr.values?.[m] ?? "").trim();
        const mathCell = tr.mathValues?.[m];
        const hasMath = typeof mathCell === "number" ? Number.isFinite(mathCell) : false;
        if ((rawCell !== "" && rawCell !== "—") || hasMath) return false;
      }
      return true;
    };
    const typedDelBlank = isNoGrossProfitMode ? null : isTypedBudRowBlank("staff_costs_delivery", "staff costs - delivery");
    const typedNonDelBlank = isNoGrossProfitMode
      ? isTypedBudRowBlank("staff_costs_non_delivery", "staff costs", ["staff costs - delivery", "delivery staff", "%", "ratio", "to "])
      : isTypedBudRowBlank("staff_costs_non_delivery", "staff costs - non-delivery");
    if (typedDelBlank !== null || typedNonDelBlank !== null) {
      return actMasked || (Boolean(typedDelBlank ?? true) && Boolean(typedNonDelBlank ?? true));
    }
    const budDelIdx = resolveLegacyBudPosition(28, "staff costs - delivery");
    const budNonDelIdx = isNoGrossProfitMode
      ? resolveLegacyBudPosition(39, "staff costs", ["staff costs - delivery", "delivery staff", "%", "ratio", "to "])
      : resolveLegacyBudPosition(39, "staff costs - non-delivery");
    const isBudRowBlank = (idx) => {
      const r = rawVals[idx];
      if (!r) return false;
      for (let m = 0; m < 12; m++) {
        const rawCell = String(r?.[yearMonthOffset + m] ?? "").trim();
        const mathCell = mathVals?.[idx]?.[yearMonthOffset + m];
        const hasMath = typeof mathCell === "number" ? Number.isFinite(mathCell) : (String(mathCell ?? "").trim() !== "" && !isNaN(parseFloat(mathCell)));
        if ((rawCell !== "" && rawCell !== "—") || hasMath) return false;
      }
      return true;
    };
    return actMasked || (isNoGrossProfitMode ? isBudRowBlank(budNonDelIdx) : (isBudRowBlank(budDelIdx) && isBudRowBlank(budNonDelIdx)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSenior, isNoGrossProfitMode, activeYear, rawVals, mathVals, yearMonthOffset]);

  const mapMetrics = (arrGet, isBud) => {
    const conf = isBud
      ? getBud(isRevMode ? "confirmed_revenue" : "confirmed_income", isRevMode ? 4 : 20, isRevMode ? "confirmed revenue" : "confirmed income")
      : getAct(isRevMode ? "confirmed revenue" : "confirmed income");
    const pipe = isBud
      ? getBud(isRevMode ? "pipeline_revenue" : "pipeline_income", isRevMode ? 5 : 21, isRevMode ? "pipeline revenue" : "pipeline income")
      : getAct(isRevMode ? "pipeline revenue" : "pipeline income");
    const nb = isBud
      ? getBud(isRevMode ? "nb_to_find_revenue" : "nb_to_find_income", isRevMode ? 6 : 22, "new business to find")
      : getAct("new business to find");

    const hasPassThroughRow = isRevMode && directCostsMode === "Pass-through";
    const staffDel = isNoGrossProfitMode
      ? new Array(12).fill(0)
      : isBud
        ? getBud("staff_costs_delivery", 28, "staff costs - delivery")
        : getAct("staff costs - delivery");
    const dirCosts = !isNoGrossProfitMode && hasPassThroughRow
      ? (isBud ? getBud("direct_costs_cos", 29, "pass-through costs") : getAct("pass-through costs"))
      : new Array(12).fill(0);
    const expDel = isNoGrossProfitMode
      ? new Array(12).fill(0)
      : isBud
        ? getBud("other_expenses_delivery", hasPassThroughRow ? 30 : 29, "other expenses - delivery")
        : getAct("other expenses - delivery");

    const staffNonDel = isNoGrossProfitMode
      ? (isBud
          ? getBud("staff_costs_non_delivery", 39, "staff costs", ["staff costs - delivery", "delivery staff", "%", "ratio", "to "])
          : getAct("staff costs", ["staff costs - delivery", "delivery staff", "%", "ratio", "to "]))
      : (isBud
          ? getBud("staff_costs_non_delivery", 39, "staff costs - non-delivery")
          : getAct("staff costs - non-delivery"));
    const expNonDel = isNoGrossProfitMode
      ? (isBud
          ? getBud("other_expenses_non_delivery", 40, "other expenses", ["other expenses - delivery", "delivery expenses", "%"])
          : getAct("other expenses", ["other expenses - delivery", "delivery expenses", "%"]))
      : (isBud
          ? getBud("other_expenses_non_delivery", 40, "other expenses - non-delivery")
          : getAct("other expenses - non-delivery"));

    const totalRev = conf.map((v, i) => v + pipe[i] + nb[i]);
    const totalCoS = isStaffRedacted
      ? (isBud ? getBud("total_cos", 32, "total costs of sale") : getAct("total costs of sale"))
      : isRevMode
        ? staffDel.map((v, i) => v + dirCosts[i] + expDel[i])
        : staffDel.map((v, i) => v + expDel[i]);
    const gp = isStaffRedacted
      ? (isBud ? getBud("gross_profit", 34, "gross profit", ["%", "margin"]) : getAct("gross profit", ["%", "margin"]))
      : totalRev.map((v, i) => v - totalCoS[i]);

    const totalOverheads = isStaffRedacted
      ? (isBud ? getBud("total_overheads", 42, isNoGrossProfitMode ? "total outgoings" : "total overheads") : getAct(isNoGrossProfitMode ? "total outgoings" : "total overheads"))
      : staffNonDel.map((v, i) => v + expNonDel[i]);
    const opProfit = isStaffRedacted
      ? (isBud ? getBud("operating_profit", 46, "operating profit", ["%", "margin"]) : getAct("operating profit", ["%", "margin"]))
      : (isNoGrossProfitMode ? totalRev.map((v, i) => v - totalOverheads[i]) : gp.map((v, i) => v - totalOverheads[i]));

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

  const actBop = activeYear?.belowOperatingProfit || null;
  const budBop =
    data?.belowOperatingProfitByYear?.[selectedYearIdx] ||
    data?.breakdown?.belowOperatingProfitByFy?.[selectedYearIdx] ||
    null;

  const to12 = (arr) => Array.from({ length: 12 }, (_, m) => Number(arr?.[m]) || 0);
  actMetrics.nonOpIncome = to12(actBop?.nonOpIncomeMonths);
  budMetrics.nonOpIncome = to12(budBop?.nonOpIncomeMonths);
  actMetrics.nonOpExpense = to12(actBop?.nonOpExpenseMonths);
  budMetrics.nonOpExpense = to12(budBop?.nonOpExpenseMonths);
  actMetrics.corpTaxModelled = to12(actBop?.modelledTaxMonths);
  budMetrics.corpTaxModelled = to12(budBop?.modelledTaxMonths);
  actMetrics.corpTaxActual = to12(actBop?.actualTaxMonths);
  budMetrics.corpTaxActual = to12(budBop?.modelledTaxMonths);
  actMetrics.postTaxProfit = to12(actBop?.postTaxProfitMonths);
  budMetrics.postTaxProfit = to12(budBop?.postTaxProfitMonths);
  actMetrics.postTaxProfitPct = to12(actBop?.postTaxProfitPctMonths);
  budMetrics.postTaxProfitPct = to12(budBop?.postTaxProfitPctMonths);

  const budMakingUpCosMonthly = useMemo(() => {
    if (isStaffRedacted || isNoGrossProfitMode || !data?.breakdown?.makingUpCos) {
      return new Array(12).fill(0);
    }
    const rawDel = Number(data.breakdown.makingUpCos.delPct);
    const delPct = Number.isFinite(rawDel) ? Math.max(0, Math.min(1, rawDel)) : 1;
    const startM = selectedYearIdx * 12;
    return Array.from({ length: 12 }, (_, m) => {
      const v = Number(data.breakdown.makingUpCos.months?.[startM + m]);
      return Number.isFinite(v) ? v * delPct : 0;
    });
  }, [isStaffRedacted, isNoGrossProfitMode, data?.breakdown?.makingUpCos, selectedYearIdx]);

  const sumArr = (arr, limit) => arr.slice(0, limit).reduce((a, b) => a + b, 0);

  const getMarginColor = (label, numVal) => {
    return getMarginThresholdColor(label, numVal, allFYData?.thresholds || keyData?.thresholds || []);
  };

  const formatSignedVarMoney = (val) => {
    const formatted = formatMoney(val);
    if (val > 0 && formatted && !String(formatted).startsWith("+") && !String(formatted).startsWith("-")) {
      return `+${formatted}`;
    }
    return formatted;
  };

  const HIDDEN_VARIANCE_TOOLTIP = "Variance is measured on the section total as pipeline and new business convert into confirmed work over the year";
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
    const summaryPillBg = isGood ? "#dcfce7" : "#fee2e2";
    const summaryPillColor = isGood ? "#166534" : "#991b1b";

    if (budVal === 0 && actVal === 0) {
      return [
        { v: formatMoney(0), bg: "#d9ead3", color: "#0047AB", pillBg: "#dcfce7", pillColor: "#166534" },
        { v: "0%", bg: "#d9ead3", color: "#0047AB", pillBg: "#dcfce7", pillColor: "#166534" },
      ];
    }
    if (budVal === 0) {
      return [
        { v: formatSignedVarMoney(diffAmount), bg: cellBg, color: "#0047AB", pillBg: summaryPillBg, pillColor: summaryPillColor },
        { v: "Unbudgeted", bg: "#fef3c7", color: "#92400e", pillBg: "#fef3c7", pillColor: "#92400e" },
      ];
    }

    const pct = Math.round((diffAmount / Math.abs(budVal)) * 100);
    const pctStr = pct > 0 ? `+${pct}%` : `${pct}%`;
    return [
      { v: formatSignedVarMoney(diffAmount), bg: cellBg, color: "#0047AB", pillBg: summaryPillBg, pillColor: summaryPillColor },
      { v: pctStr, bg: cellBg, color: "#0047AB", pillBg: summaryPillBg, pillColor: summaryPillColor },
    ];
  };

  const hasTypedBudget = Array.isArray(data?.years) && data.years.some((y) => Array.isArray(y?.rows) && y.rows.length > 0);

  if (error && (!data || (!hasTypedBudget && rawVals.length === 0))) {
    return <PortalErrorCard title="Unable to load budget variance data" error={error} onRetry={onRefresh} />;
  }

  if (data && data.hasBudget === false) {
    return (
      <div style={{ background: "#ffffff", borderRadius: "8px", padding: "3rem 2rem", boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)", border: "1px solid #e2e8f0", textAlign: "center", fontFamily: "var(--font-pulse-sans)" }}>
        <h3 style={{ color: "#0047AB", fontWeight: 700, margin: "0 0 8px 0" }}>No budget configured</h3>
        <p style={{ color: "#64748b", maxWidth: "460px", margin: "0 auto" }}>This client does not have budget tracking enabled.</p>
      </div>
    );
  }

  if (!data || (!hasTypedBudget && rawVals.length === 0)) {
    return <BudgetSkeleton />;
  }

  const limit = viewMode === "month" ? 1 : viewMode === "ytd" ? selectedMonthIdx + 1 : 12;
  const displayedMonths = viewMode === "month" ? [months[selectedMonthIdx]] : months.slice(0, limit);
  const effectiveShowMonthVars = Boolean(showMonthVariances && viewMode !== "month");
  const isSummaryOnlyLayout = Boolean(
    viewMode === "month" ||
    (isMobile && !mobileShowMonthlyBreakdown && !showMonthVariances)
  );
  const isMultiColMonthVars = Boolean(effectiveShowMonthVars && monthVarMode === "columns");
  const isStackedMonthVars = Boolean(effectiveShowMonthVars && monthVarMode !== "columns");
  const numTotalCols = isSummaryOnlyLayout ? 6 : isMultiColMonthVars ? displayedMonths.length * 4 + 7 : displayedMonths.length + 7;
  const periodMakingUpCosBud = viewMode === "month" ? (budMakingUpCosMonthly[selectedMonthIdx] || 0) : sumArr(budMakingUpCosMonthly, limit);

  const colPercents = (() => {
    if (isSummaryOnlyLayout) {
      if (isMobile) {
        return {
          colA: "35%",
          act: "17%",
          gap1: "0%",
          bud: "17%",
          gap2: "0%",
          varAmt: "17%",
          varPct: "14%",
        };
      }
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
    if (isMultiColMonthVars) {
      return {
        colA: "220px",
        monthAct: "84px",
        monthBud: "84px",
        monthVarAmt: "82px",
        monthVarPct: "68px",
        gap: "12px",
        act: "102px",
        bud: "102px",
        varAmt: "92px",
        varPct: "78px",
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
    else if (l.includes("overheads as %") || l.includes("overheads %") || l.includes("outgoings as %") || l.includes("outgoings %")) accentBar = "#45818e";
    else if (l.includes("operating profit %")) accentBar = "#1155cc";
    else if (l.includes("post-tax profit %")) accentBar = POST_TAX_PROFIT_ACCENT;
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
      bg: isBigTotal ? (label.includes("Total revenue") || label.includes("Total income") ? "#9900ff" : label.includes("Gross") ? "#e69138" : (l.includes("overheads") || l.includes("outgoings")) ? "#45818e" : l.includes("post-tax profit") ? POST_TAX_PROFIT_BAR_BG : "#1155cc") : "#ffffff",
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

  if (!isNoGrossProfitMode) {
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
  } else {
    addSectionHeader("Outgoings");
    addDataRow("Staff costs", "staffNonDel", true, false, false, true, false, isStaffRedacted, isStaffRedacted);
    addDataRow("Other expenses", "expNonDel", true, false, false, true);
    addSpacer(20);
    addDataRow("Total outgoings", "totalOverheads", true, true, false, true);
    addSpacer(12);
    addDataRow(isRevMode ? "Outgoings as % of revenue" : "Outgoings as % of income", "overheadsPct", false, false, true, true);
    addSpacer(20);
  }

  addDataRow("Operating profit", "opProfit", true, true, false, false);
  addSpacer(12);
  addDataRow("Operating profit %", "opProfitPct", false, false, true, false);

  const showExtraRows = Boolean(activeYear?.rows?.length > 32);
  if (showExtraRows) {
    addSpacer(18);
    addDataRow(isRevMode ? "Staff costs to revenue %" : "Staff costs to income %", "staffToIncPct", false, false, true, true, false, isStaffRedacted, isStaffRedacted);
  }

  if (showBelowOpProfit && (actBop || budBop)) {
    addSpacer(14);
    if (actBop?.hasNonOpIncome || budBop?.hasNonOpIncome) {
      addDataRow("Non-operating income", "nonOpIncome", true, false, false, false);
    }
    if (actBop?.hasNonOpExpense || budBop?.hasNonOpExpense) {
      addDataRow("Non-operating expenses", "nonOpExpense", true, false, false, true);
    }
    addDataRow("Corporation tax (modelled)", "corpTaxModelled", true, false, false, true);
    if (actBop?.hasActualBill) {
      addDataRow("Corporation tax (actual)", "corpTaxActual", true, false, false, true, true);
    }
    addDataRow("Post-tax profit", "postTaxProfit", true, true, false, false);
    addSpacer(10);
    addDataRow("Post-tax profit %", "postTaxProfitPct", false, false, true, false);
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
        monthlyBudDisplays: Array(limit).fill("—"),
        monthlyMarginBgs: Array(limit).fill(null),
        monthlyVarCells: Array.from({ length: limit }, () => [
          { v: "", bg: r.bg, color: r.bg },
          { v: "", bg: r.bg, color: r.bg },
        ]),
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
      } else if (r.metricKey === "postTaxProfitPct") {
        const actRev = sumArr(actMetrics.totalRev, limit);
        const budRev = sumArr(budMetrics.totalRev, limit);
        actSum = actRev ? sumArr(actMetrics.postTaxProfit, limit) / actRev : 0;
        budSum = budRev ? sumArr(budMetrics.postTaxProfit, limit) / budRev : 0;
      }
    }

    const monthlyValues = Array.from({ length: limit }, (_, m) => actArr[m] || 0);
    const monthlyBudValues = Array.from({ length: limit }, (_, m) => budArr[m] || 0);
    return {
      monthlyDisplays: monthlyValues.map(fmtVal),
      monthlyBudDisplays: monthlyBudValues.map(fmtVal),
      monthlyMarginBgs: monthlyValues.map((actV) => (r.isMargin ? getMarginColor(r.label, actV) : null)),
      monthlyVarCells: Array.from({ length: limit }, (_, m) =>
        getVarCells(monthlyValues[m], monthlyBudValues[m], r.isCost, r.isMargin, r.hideVariance, r.bg)
      ),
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
    fontSize: "var(--pma-text-base, 13px)",
    color: "#1e293b",
    background: "#ffffff",
    cursor: "pointer",
    outline: "none",
    fontWeight: 600,
    fontFamily: "var(--font-pulse-sans)",
  };

  const isGroupingVarianceMetric = (metricKey) =>
    ["conf", "pipe", "totalRev", "dirCosts"].includes(metricKey);

  const canExpandVarianceRow = (r) => {
    if (!expansionsEnabled || !r || r.type !== "data" || r.isRedacted) return false;
    if (!["conf", "pipe", "totalRev", "dirCosts", "staffDel", "staffNonDel", "expDel", "expNonDel"].includes(r.metricKey)) {
      return false;
    }
    if (isStaffRedacted && (r.metricKey === "staffDel" || r.metricKey === "staffNonDel")) {
      return false;
    }
    return true;
  };

  const getVarianceRowExpNodes = (r) => {
    if (!canExpandVarianceRow(r)) return [];
    const buildForGroupBy = (dimId) =>
      buildBudgetVarianceExpansionNodes({
        metricKey: r.metricKey,
        groupBy: dimId,
        viewMode,
        limit,
        selectedMonthIdx,
        selectedYearIdx,
        headerMonths: months,
        actParentMonthly: actMetrics[r.metricKey] || [],
        budParentMonthly: budMetrics[r.metricKey] || [],
        actConfMonthly: actMetrics.conf,
        actPipeMonthly: actMetrics.pipe,
        actNbMonthly: actMetrics.nb,
        budConfMonthly: budMetrics.conf,
        budPipeMonthly: budMetrics.pipe,
        budNbMonthly: budMetrics.nb,
        keyData,
        budgetBreakdown: data?.breakdown || null,
        isIncomeMode: !isRevMode,
        directCostsMode,
        isRestricted: isStaffRedacted,
      });

    if (isGroupingVarianceMetric(r.metricKey)) {
      const jobsScope = r.metricKey === "conf" ? "confirmed" : r.metricKey === "pipe" ? "pipeline" : "all";
      const dims = getAvailableGroupDimensions(keyData, {
        includeLineOption: r.metricKey === "totalRev",
        includeLikelihoodOption: r.metricKey === "pipe",
        jobsScope,
      });
      return buildDimensionFolderNodes({
        prefix: `bv:${r.metricKey}`,
        dimensions: dims,
        openMap: expandedSubNodes,
        isVariance: true,
        buildChildrenForDim: buildForGroupBy,
      });
    }
    return buildForGroupBy(null);
  };

  const buildVarianceCompareSnapshot = (r, side = "actual", explicitMonthIdx = null) => {
    if (!r || r.type !== "data" || r.isRedacted) return null;
    const isBudgetSide = side === "budget";
    const metricsMap = isBudgetSide ? budMetrics : actMetrics;
    const arr = metricsMap[r.metricKey] || new Array(12).fill(0);
    const isSingleMonth = explicitMonthIdx !== null || viewMode === "month";
    const mIdxToUse = explicitMonthIdx !== null ? explicitMonthIdx : selectedMonthIdx;
    const spanCount = isSingleMonth ? 1 : limit;
    const startM = isSingleMonth ? mIdxToUse : 0;

    const readMetricSum = (mKey) => {
      const a = metricsMap[mKey] || [];
      if (isSingleMonth) return a[mIdxToUse] || 0;
      return sumArr(a, limit);
    };

    let rawVal = 0;
    let numeratorVal = null;
    let denominatorVal = null;
    if (r.isMargin && !isSingleMonth) {
      const revSum = readMetricSum("totalRev");
      denominatorVal = revSum;
      if (r.metricKey === "gpMargin") numeratorVal = readMetricSum("gp");
      else if (r.metricKey === "overheadsPct") numeratorVal = readMetricSum("totalOverheads");
      else if (r.metricKey === "opProfitPct") numeratorVal = readMetricSum("opProfit");
      else if (r.metricKey === "staffToIncPct") numeratorVal = readMetricSum("staffDel") + readMetricSum("staffNonDel");
      rawVal = Math.abs(revSum) >= 0.001 && numeratorVal !== null ? (numeratorVal / revSum) * 100 : 0;
    } else if (r.isMargin) {
      rawVal = (arr[mIdxToUse] || 0) * 100;
      denominatorVal = (metricsMap.totalRev?.[mIdxToUse] || 0);
      if (r.metricKey === "gpMargin") numeratorVal = metricsMap.gp?.[mIdxToUse] || 0;
      else if (r.metricKey === "overheadsPct") numeratorVal = metricsMap.totalOverheads?.[mIdxToUse] || 0;
      else if (r.metricKey === "opProfitPct") numeratorVal = metricsMap.opProfit?.[mIdxToUse] || 0;
    } else {
      rawVal = isSingleMonth ? (arr[mIdxToUse] || 0) : sumArr(arr, limit);
    }

    const periodLabel = isSingleMonth
      ? months[mIdxToUse] || `Month ${mIdxToUse + 1}`
      : viewMode === "ytd"
        ? `YTD (${months[0] || "M1"}–${months[limit - 1] || `M${limit}`})`
        : `${activeFyLabel} total`;
    const periodKey = `${activeFyLabel}::${isSingleMonth ? `m_${mIdxToUse}` : viewMode === "ytd" ? `ytd_${limit}` : "fy_total"}`;

    let periodStatus = "budget";
    if (!isBudgetSide) {
      if (isSingleMonth) {
        periodStatus = getMonthIsAct(mIdxToUse) ? "actual" : "forecast";
      } else {
        const statuses = Array.from({ length: spanCount }, (_, idx) => getMonthIsAct(idx));
        const actCount = statuses.filter(Boolean).length;
        periodStatus = actCount === spanCount ? "actual" : actCount > 0 ? "mixed" : "forecast";
      }
    }

    const targetDate = months[startM] ? DeepDiveEngine.parseHeaderDate(months[startM]) : null;
    const perfYearIdx = Math.min(Math.max(0, selectedYearIdx + 1), Math.max(0, years.length - 1));

    return createFigureSnapshot({
      sourceType: isBudgetSide ? "budget" : viewMode === "ytd" && !isSingleMonth ? "performance_ytd" : "performance_fy",
      sourceBadge: isBudgetSide ? "Budget" : viewMode === "ytd" && !isSingleMonth ? "YTD" : "Performance",
      label: r.label,
      explicitMetricKey: r.metricKey,
      fyLabel: activeFyLabel,
      periodLabel,
      periodKey,
      rawValue: rawVal,
      displayValue: r.isCurrency ? formatMoney(rawVal) : formatPct(rawVal / 100),
      periodStatus,
      yearIdx: isBudgetSide ? selectedYearIdx : perfYearIdx,
      monthIdx: startM,
      spanCount,
      currencySymbol,
      thousandsSeparator,
      isSenior: isStaffRedacted,
      isIncomeMode: !isRevMode,
      numeratorVal,
      denominatorVal,
      rowsForComposite: tableRows.filter((tr) => tr.type === "data"),
      readCompositeRowValue: (tr) => {
        const a = metricsMap[tr.metricKey] || [];
        return isSingleMonth ? (a[mIdxToUse] || 0) : sumArr(a, limit);
      },
      keyData: isBudgetSide ? null : keyData,
      budgetBreakdown: isBudgetSide ? (data?.breakdown || null) : null,
      targetDate,
      rehydrateSpec: {
        isBudget: isBudgetSide,
        isIncomeMode: !isRevMode,
        targetDateMs: targetDate ? targetDate.getTime() : null,
      },
    });
  };

  const handleExplainVariance = (e, r, explicitMonthIdx = null) => {
    if (!compareApi || !r || r.isRedacted || r.isMargin || r.hideVariance) return;
    if (compareApi.shouldInterceptCellClick?.(e)) return;
    e.stopPropagation();
    const budSnap = buildVarianceCompareSnapshot(r, "budget", explicitMonthIdx);
    const actSnap = buildVarianceCompareSnapshot(r, "actual", explicitMonthIdx);
    if (budSnap && actSnap) {
      compareApi.comparePairImmediately(budSnap, actSnap);
    }
  };

  const handleDownloadCSV = () => {
    const dateStr = new Date().toISOString().split("T")[0];
    const yearLabel = activeFyLabel.replace(/\s+/g, "_");
    const exportRows = [];
    exportRows.push([`Budget variance analysis: ${viewMode.toUpperCase()} - ${activeFyLabel}`]);
    exportRows.push([]);
    if (viewMode === "month") {
      exportRows.push(["Metric", "Actual", "", "Budget", "", `Variance (${currencySymbol})`, "Variance (%)"]);
    } else if (effectiveShowMonthVars) {
      exportRows.push([
        "Metric",
        ...displayedMonths.flatMap((m) => [
          `${m} (Act)`,
          `${m} (Bud)`,
          `${m} (Var ${currencySymbol})`,
          `${m} (Var %)`,
        ]),
        "Act Total",
        "",
        "Budget Total",
        "",
        `Var (${currencySymbol})`,
        "Var (%)",
      ]);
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
        } else if (effectiveShowMonthVars) {
          exportRows.push([
            r.label,
            ...displayedMonths.flatMap((_, mIdx) => {
              const mVar = rowDisp.monthlyVarCells?.[mIdx] || [{ v: "" }, { v: "" }];
              return [
                rowDisp.monthlyDisplays?.[mIdx] ?? "",
                rowDisp.monthlyBudDisplays?.[mIdx] ?? "",
                mVar[0]?.v || "",
                mVar[1]?.v || "",
              ];
            }),
            rowDisp.actSumDisplay,
            "",
            rowDisp.budSumDisplay,
            "",
            rowDisp.varCells[0]?.v || "",
            rowDisp.varCells[1]?.v || "",
          ]);
        } else {
          exportRows.push([r.label, ...rowDisp.monthlyDisplays, rowDisp.actSumDisplay, "", rowDisp.budSumDisplay, "", rowDisp.varCells[0]?.v || "", rowDisp.varCells[1]?.v || ""]);
        }
        if (canExpandVarianceRow(r) && expandedRows[r.metricKey]) {
          const expNodes = getVarianceRowExpNodes(r);
          flattenExpandedNodesForCsv(expNodes, expandedSubNodes, (node) => {
            const indent = "  ".repeat(node.depth || 1);
            const lbl = node.subLabel ? `${indent}${node.label} (${node.subLabel})` : `${indent}${node.label}`;
            if (node.isDimensionGroup || node.isDimensionEmpty) {
              if (viewMode === "month") return [lbl, "", "", "", "", "", ""];
              if (effectiveShowMonthVars) return [lbl, ...Array(limit * 4).fill(""), "", "", "", "", "", ""];
              return [lbl, ...Array(limit).fill(""), "", "", "", "", "", ""];
            }
            const showBud = node.budTotal !== null && node.budTotal !== undefined;
            const vc =
              showBud && !node.hideVariance
                ? getVarCells(node.actTotal, node.budTotal, node.isCost, false, false, "#ffffff")
                : [{ v: "" }, { v: "" }];
            if (viewMode === "month") {
              return [lbl, formatMoney(node.actTotal), "", showBud ? formatMoney(node.budTotal) : "", "", vc[0]?.v || "", vc[1]?.v || ""];
            }
            if (effectiveShowMonthVars) {
              const hasMonthBudArr = Array.isArray(node.budMonthlyValues);
              const monthCells = Array.from({ length: limit }).flatMap((_, mIdx) => {
                const actV = Number(node.actMonthlyValues?.[mIdx]) || 0;
                const hasMBud = hasMonthBudArr && node.budMonthlyValues[mIdx] !== null && node.budMonthlyValues[mIdx] !== undefined;
                const budV = hasMBud ? Number(node.budMonthlyValues[mIdx]) || 0 : 0;
                const mVc =
                  hasMBud && !node.hideVariance
                    ? getVarCells(actV, budV, node.isCost, false, false, "#ffffff")
                    : [{ v: "" }, { v: "" }];
                return [
                  formatMoney(actV),
                  hasMBud ? formatMoney(budV) : "",
                  mVc[0]?.v || "",
                  mVc[1]?.v || "",
                ];
              });
              return [
                lbl,
                ...monthCells,
                formatMoney(node.actTotal),
                "",
                showBud ? formatMoney(node.budTotal) : "",
                "",
                vc[0]?.v || "",
                vc[1]?.v || "",
              ];
            }
            return [
              lbl,
              ...(node.actMonthlyValues || []).map((v) => formatMoney(v)),
              formatMoney(node.actTotal),
              "",
              showBud ? formatMoney(node.budTotal) : "",
              "",
              vc[0]?.v || "",
              vc[1]?.v || "",
            ];
          }).forEach((csvRow) => exportRows.push(csvRow));
        }
      }
    });

    downloadCsv(`Pulse_Budget_Variance_${viewMode}_${yearLabel}_${dateStr}.csv`, exportRows);
  };

  return (
    <div data-show-kpis={showKpis ? undefined : "false"} style={{ width: "100%", display: "flex", flexDirection: "column", gap: "1rem", padding: "0.5rem 0 3rem 0" }}>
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
          {surface === "pma" ? (
            <div />
          ) : (
            <h2 style={{ fontSize: "1.4rem", fontWeight: 700, color: "#0047AB", margin: 0, fontFamily: "var(--font-pulse-sans)" }}>
              Budget variance analysis
            </h2>
          )}

          {/* Actions */}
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

        {/* Row 2: Period / FY Navigator, View Mode Toggle & Month Selector */}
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
              onClick={handleNavLeft}
              disabled={!canGoLeft}
              aria-label={viewMode === "month" ? "Previous month" : "Previous year"}
              title={viewMode === "month" ? "Previous month" : "Previous year"}
              style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: canGoLeft ? "#0047AB" : "#94a3b8", cursor: canGoLeft ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
            </button>
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB", padding: "0 6px", whiteSpace: "nowrap" }}>
              {viewMode === "month" ? `${formatShortMonth(months[selectedMonthIdx])} · ${activeFyLabel}` : activeFyLabel}
            </span>
            <button
              type="button"
              onClick={handleNavRight}
              disabled={!canGoRight}
              aria-label={viewMode === "month" ? "Next month" : "Next year"}
              title={viewMode === "month" ? "Next month" : "Next year"}
              style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: canGoRight ? "#0047AB" : "#94a3b8", cursor: canGoRight ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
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
                fontSize: "var(--pma-text-xs, 11.5px)",
                fontWeight: 600,
              }}
            >
              Approved
            </span>
          )}

          {/* View Mode Toggle */}
          <div style={{ display: "flex", background: "#f1f5f9", borderRadius: "6px", padding: "2px" }}>
            {["month", "ytd", "fy"].map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setViewMode(m)}
                style={{
                  padding: "4px 12px",
                  fontSize: "var(--pma-text-sm, 12px)",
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
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#64748b" }}>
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

          {viewMode !== "month" && (
            <button
              type="button"
              className="bv-mobile-monthly-toggle"
              onClick={() => setMobileShowMonthlyBreakdown((prev) => !prev)}
              style={{
                padding: "4px 10px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                borderRadius: "6px",
                border: `1px solid ${mobileShowMonthlyBreakdown || showMonthVariances ? "#0047AB" : "#cbd5e1"}`,
                background: mobileShowMonthlyBreakdown || showMonthVariances ? "#eff6ff" : "#ffffff",
                color: mobileShowMonthlyBreakdown || showMonthVariances ? "#0047AB" : "#334155",
                cursor: "pointer",
                whiteSpace: "nowrap",
                fontFamily: "inherit",
              }}
            >
              {mobileShowMonthlyBreakdown || showMonthVariances ? "Hide monthly breakdown" : "Show monthly breakdown"}
            </button>
          )}

          {/* Individual month variances checkbox & display switcher (hidden in single-month mode) */}
          {viewMode !== "month" && (
            <div
              className={
                !mobileShowMonthlyBreakdown && !showMonthVariances
                  ? "bv-desktop-month-vars bv-month-vars-hidden-mobile"
                  : "bv-desktop-month-vars"
              }
              style={{ display: "inline-flex", alignItems: "center", flexWrap: "wrap", gap: "6px" }}
            >
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  cursor: "pointer",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  color: "#0047AB",
                  userSelect: "none",
                  padding: "4px 10px",
                  borderRadius: "6px",
                  background: showMonthVariances ? "#eff6ff" : "#ffffff",
                  border: `1px solid ${showMonthVariances ? "#93c5fd" : "#cbd5e1"}`,
                  lineHeight: 1.3,
                }}
              >
                <input
                  type="checkbox"
                  checked={showMonthVariances}
                  onChange={(e) => setShowMonthVariances(e.target.checked)}
                  style={{
                    cursor: "pointer",
                    accentColor: "#0047AB",
                    width: "13px",
                    height: "13px",
                    margin: 0,
                  }}
                />
                <span>Show individual month variances</span>
              </label>

              {showMonthVariances && (
                <div
                  role="group"
                  aria-label="Individual month variance display mode"
                  style={{
                    display: "inline-flex",
                    background: "#f1f5f9",
                    borderRadius: "6px",
                    padding: "2px",
                    border: "1px solid #cbd5e1",
                  }}
                >
                  {[
                    { id: "amount", label: currencySymbol, title: `Show monthly variance in ${currencySymbol}` },
                    { id: "pct", label: "%", title: "Show monthly variance as %" },
                    { id: "columns", label: "Columns", title: "Show Actual, Budget, variance amount and variance % columns for each month" },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setMonthVarMode(opt.id)}
                      title={opt.title}
                      style={{
                        padding: "3px 9px",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        fontWeight: 600,
                        border: "none",
                        borderRadius: "4px",
                        cursor: "pointer",
                        background: monthVarMode === opt.id ? "#0047AB" : "transparent",
                        color: monthVarMode === opt.id ? "#ffffff" : "#64748b",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Mobile horizontal scroll hint */}
      {!isSummaryOnlyLayout && (
        <div className="portal-table-scroll-hint">Scroll sideways to view all columns →</div>
      )}

      {/* Main Budget Variance Table */}
      <div style={{ position: "relative", width: (isSummaryOnlyLayout || (viewMode === "fy" && !isMultiColMonthVars)) ? "100%" : "fit-content", maxWidth: "100%", display: "flex", alignItems: "center" }}>

        <div
          className="fy-table-scroll-wrapper"
          style={{
            background: "#ffffff",
            borderRadius: "8px",
            boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
            border: "1px solid #e2e8f0",
            overflow: "hidden",
            width: (isSummaryOnlyLayout || (viewMode === "fy" && !isMultiColMonthVars)) ? "100%" : "fit-content",
            maxWidth: "100%",
          }}
        >
          <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", width: "100%" }}>
            <table
              style={{
                width: (isSummaryOnlyLayout && isMobile)
                  ? "100%"
                  : (viewMode === "fy" && !isMultiColMonthVars ? "100%" : "max-content"),
                maxWidth: isSummaryOnlyLayout
                  ? (isMobile ? "100%" : "680px")
                  : "100%",
                margin: isSummaryOnlyLayout && !isMobile ? "0 auto" : "0",
                minWidth: isSummaryOnlyLayout
                  ? (isMobile ? "100%" : "480px")
                  : isMultiColMonthVars ? "900px" : (viewMode === "ytd" ? "790px" : "1050px"),
                borderCollapse: "separate",
                borderSpacing: 0,
                tableLayout: "fixed",
                fontSize: (isSummaryOnlyLayout && isMobile) ? "11px" : isMultiColMonthVars ? "11.5px" : viewMode === "fy" ? "11px" : "12px",
                fontFamily: "var(--font-pulse-sans)",
              }}
            >
              <thead>
                {isMultiColMonthVars ? (
                  <>
                    <tr style={{ background: "#0047AB", color: "#ffffff", height: "29px" }}>
                      <th
                        style={{
                          padding: "5px 12px",
                          textAlign: "left",
                          fontWeight: 700,
                          width: colPercents.colA,
                          position: "sticky",
                          left: 0,
                          background: "#0047AB",
                          zIndex: 3,
                          fontSize: "var(--pma-text-xs, 12px)",
                          whiteSpace: "nowrap",
                        }}
                      />
                      {displayedMonths.map((mLabel, idx) => (
                        <th
                          key={idx}
                          colSpan={4}
                          style={{
                            padding: "5px 4px",
                            textAlign: "center",
                            fontWeight: 700,
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            background: "#0047AB",
                            borderLeft: "1.5px solid rgba(255,255,255,0.28)",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {mLabel} · {getMonthStatusText(idx)}
                        </th>
                      ))}
                      <th style={{ width: colPercents.gap, background: "#0047AB", padding: 0 }} />
                      <th
                        colSpan={6}
                        style={{
                          padding: "5px 6px",
                          textAlign: "center",
                          fontWeight: 700,
                          fontSize: "var(--pma-text-xs, 11.5px)",
                          background: "#0047AB",
                          borderLeft: "2px solid rgba(255,255,255,0.4)",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {viewMode === "ytd" ? "YTD summary" : `${activeFyLabel} summary`}
                      </th>
                    </tr>
                    <tr style={{ background: "#f8fafc", borderBottom: "1px solid #cbd5e1", height: "22px" }}>
                      <td
                        style={{
                          padding: "2px 8px",
                          background: "#f8fafc",
                          position: "sticky",
                          left: 0,
                          zIndex: 3,
                          borderBottom: "1px solid #cbd5e1",
                        }}
                      />
                      {displayedMonths.map((_, idx) => {
                        const isAct = getMonthIsAct(idx);
                        return (
                          <React.Fragment key={idx}>
                            <td
                              style={{
                                width: colPercents.monthAct,
                                padding: "2px 4px",
                                textAlign: "right",
                                color: "#475569",
                                fontWeight: 700,
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                background: isAct ? "#f4f7fa" : "#f8fafc",
                                borderLeft: "1.5px solid #cbd5e1",
                                borderBottom: "1px solid #cbd5e1",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {isAct ? "Actual" : "Forecast"}
                            </td>
                            <td
                              style={{
                                width: colPercents.monthBud,
                                padding: "2px 4px",
                                textAlign: "right",
                                color: "#475569",
                                fontWeight: 700,
                                fontStyle: "italic",
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                background: "#f8fafc",
                                borderBottom: "1px solid #cbd5e1",
                                whiteSpace: "nowrap",
                              }}
                            >
                              Budget
                            </td>
                            <td
                              style={{
                                width: colPercents.monthVarAmt,
                                padding: "2px 4px",
                                textAlign: "right",
                                color: "#475569",
                                fontWeight: 700,
                                fontStyle: "italic",
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                background: "#f8fafc",
                                borderBottom: "1px solid #cbd5e1",
                                whiteSpace: "nowrap",
                              }}
                            >
                              Var ({currencySymbol})
                            </td>
                            <td
                              style={{
                                width: colPercents.monthVarPct,
                                padding: "2px 4px",
                                textAlign: "right",
                                color: "#475569",
                                fontWeight: 700,
                                fontStyle: "italic",
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                background: "#f8fafc",
                                borderBottom: "1px solid #cbd5e1",
                                whiteSpace: "nowrap",
                              }}
                            >
                              Var %
                            </td>
                          </React.Fragment>
                        );
                      })}
                      <td style={{ width: colPercents.gap, background: "#f8fafc", borderBottom: "1px solid #cbd5e1", padding: 0 }} />
                      <td
                        style={{
                          width: colPercents.act,
                          padding: "2px 6px",
                          textAlign: "right",
                          color: "#475569",
                          fontWeight: 700,
                          fontSize: "var(--pma-text-2xs, 10.5px)",
                          background: "#f4f7fa",
                          borderLeft: "2px solid #cbd5e1",
                          borderBottom: "1px solid #cbd5e1",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {viewMode === "ytd" ? "YTD actual" : (Array.from({ length: 12 }).every((_, mIdx) => getMonthIsAct(mIdx)) ? "FY actual" : "FY forecast")}
                      </td>
                      <td style={{ width: colPercents.gap, background: "#f8fafc", borderBottom: "1px solid #cbd5e1", padding: 0 }} />
                      <td
                        style={{
                          width: colPercents.bud,
                          padding: "2px 6px",
                          textAlign: "right",
                          color: "#475569",
                          fontWeight: 700,
                          fontStyle: "italic",
                          fontSize: "var(--pma-text-2xs, 10.5px)",
                          background: "#f8fafc",
                          borderBottom: "1px solid #cbd5e1",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {viewMode === "ytd" ? "YTD budget" : "FY budget"}
                      </td>
                      <td style={{ width: colPercents.gap, background: "#f8fafc", borderBottom: "1px solid #cbd5e1", padding: 0 }} />
                      <td
                        style={{
                          width: colPercents.varAmt,
                          padding: "2px 6px",
                          textAlign: "right",
                          color: "#475569",
                          fontWeight: 700,
                          fontStyle: "italic",
                          fontSize: "var(--pma-text-2xs, 10.5px)",
                          background: "#f8fafc",
                          borderBottom: "1px solid #cbd5e1",
                          whiteSpace: "nowrap",
                        }}
                      >
                        Var ({currencySymbol})
                      </td>
                      <td
                        style={{
                          width: colPercents.varPct,
                          padding: "2px 6px",
                          textAlign: "right",
                          color: "#475569",
                          fontWeight: 700,
                          fontStyle: "italic",
                          fontSize: "var(--pma-text-2xs, 10.5px)",
                          background: "#f8fafc",
                          borderBottom: "1px solid #cbd5e1",
                          whiteSpace: "nowrap",
                        }}
                      >
                        Var %
                      </td>
                    </tr>
                  </>
                ) : (
                  <>
                <tr style={{ background: "#0047AB", color: "#ffffff", height: "31px" }}>
                  <th
                    style={{
                      padding: (isSummaryOnlyLayout && isMobile) ? "6px 6px" : viewMode === "fy" ? "6px 6px" : "6px 12px",
                      textAlign: "left",
                      fontWeight: 700,
                      width: colPercents.colA,
                      position: "sticky",
                      left: 0,
                      background: "#0047AB",
                      zIndex: 3,
                      fontSize: (isSummaryOnlyLayout && isMobile) ? "11.5px" : viewMode === "fy" ? "12px" : "13px",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {viewMode === "month" ? formatShortMonth(months[selectedMonthIdx]) : (isSummaryOnlyLayout ? (viewMode === "ytd" ? `YTD (${formatShortMonth(months[selectedMonthIdx])})` : activeFyLabel) : "")}
                  </th>

                  {isSummaryOnlyLayout ? (
                    <>
                      <th style={{ padding: isMobile ? "6px 3px" : "6px 8px", textAlign: "right", fontWeight: 700, fontSize: isMobile ? "10.5px" : "13px", width: colPercents.act, background: "#0047AB" }}>
                        {viewMode === "month" ? "Actual" : (viewMode === "ytd" ? (isMobile ? "Actual" : "YTD actual") : (Array.from({ length: 12 }).every((_, mIdx) => getMonthIsAct(mIdx)) ? (isMobile ? "Actual" : "FY actual") : (isMobile ? "Forecast" : "FY forecast")))}
                      </th>
                      <th style={{ width: colPercents.gap1, background: "#0047AB", padding: 0 }} />
                      <th style={{ padding: isMobile ? "6px 3px" : "6px 8px", textAlign: "right", fontWeight: 700, fontSize: isMobile ? "10.5px" : "13px", fontStyle: "italic", width: colPercents.bud, background: "#0047AB" }}>
                        Budget
                      </th>
                      <th style={{ width: colPercents.gap2, background: "#0047AB", padding: 0 }} />
                      <th style={{ padding: isMobile ? "6px 3px" : "6px 8px", textAlign: "right", fontWeight: 700, fontSize: isMobile ? "10.5px" : "13px", fontStyle: "italic", width: colPercents.varAmt, background: "#0047AB" }}>
                        Var ({currencySymbol})
                      </th>
                      <th style={{ padding: isMobile ? "6px 3px" : "6px 8px", textAlign: "right", fontWeight: 700, fontSize: isMobile ? "10.5px" : "13px", fontStyle: "italic", width: colPercents.varPct, background: "#0047AB" }}>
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
                        {viewMode === "ytd" ? "YTD actual" : (Array.from({ length: 12 }).every((_, mIdx) => getMonthIsAct(mIdx)) ? "FY actual" : "FY forecast")}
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
                {!isSummaryOnlyLayout && (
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
                            fontSize: "var(--pma-text-2xs, 10px)",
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
                  </>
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
                        {isSummaryOnlyLayout ? (
                          <>
                            <td style={{ padding: 0, border: "none", background: "#f4f7fa" }} />
                            <td style={{ width: colPercents.gap1, background: "#ffffff", border: "none", padding: 0 }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                            <td style={{ width: colPercents.gap2, background: "#ffffff", border: "none", padding: 0 }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                          </>
                        ) : isMultiColMonthVars ? (
                          <>
                            {displayedMonths.map((_, mIdx) => {
                              const isAct = getMonthIsAct(mIdx);
                              return (
                                <React.Fragment key={mIdx}>
                                  <td style={{ padding: 0, border: "none", background: isAct ? "#f4f7fa" : "#ffffff", borderLeft: "1.5px solid #e2e8f0" }} />
                                  <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                                  <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                                  <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                                </React.Fragment>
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
                            fontSize: "var(--pma-text-xs, 11px)",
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
                        {isSummaryOnlyLayout ? (
                          <>
                            <td style={{ padding: 0, border: "none", background: "#f4f7fa" }} />
                            <td style={{ width: colPercents.gap1, background: "#ffffff", border: "none", padding: 0 }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                            <td style={{ width: colPercents.gap2, background: "#ffffff", border: "none", padding: 0 }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                            <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                          </>
                        ) : isMultiColMonthVars ? (
                          <>
                            {displayedMonths.map((_, mIdx) => {
                              const isAct = getMonthIsAct(mIdx);
                              return (
                                <React.Fragment key={mIdx}>
                                  <td style={{ padding: 0, border: "none", background: isAct ? "#f4f7fa" : "#ffffff", borderLeft: "1.5px solid #e2e8f0" }} />
                                  <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                                  <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                                  <td style={{ padding: 0, border: "none", background: "#ffffff" }} />
                                </React.Fragment>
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
                  const fontSize = isBigTotal ? 13 : isMargin ? 11 : (isMultiColMonthVars ? 11.5 : viewMode === "fy" ? 10.5 : 11.5);
                  const borderBottom = isBigTotal ? "2px solid #cbd5e1" : "1px solid #f1f5f9";
                  const hasPeriodCosNote = r.metricKey === "staffDel" && periodMakingUpCosBud >= 0.5;
                  const periodCosNoteText = hasPeriodCosNote
                    ? `Budget includes ${formatMoney(periodMakingUpCosBud)} of unallocated Making up CoS allowance across total costs of sale.`
                    : "";

                  const rowDisp = computeRowDisplay(r);
                  const canExpand = canExpandVarianceRow(r);
                  const isRowExpanded = Boolean(canExpand && expandedRows[r.metricKey]);
                  const toggleRow = () =>
                    setExpandedRows((prev) => ({ ...prev, [r.metricKey]: !prev[r.metricKey] }));
                  const expNodes = isRowExpanded ? getVarianceRowExpNodes(r) : [];

                  if (isSummaryOnlyLayout) {
                    const isSingleMo = viewMode === "month";
                    const isCompactMob = Boolean(isMobile);
                    const cellBg = isSingleMo ? rowDisp.actMarginBg : rowDisp.actTotalMarginBg;
                    const actValDisplay = isSingleMo ? rowDisp.actDisplay : rowDisp.actSumDisplay;
                    const budValDisplay = isSingleMo ? rowDisp.budDisplay : rowDisp.budSumDisplay;
                    const varCells = rowDisp.varCells;
                    const snapMonthArg = isSingleMo ? selectedMonthIdx : null;
                    const displayLabel = isCompactMob ? formatConciseMobileFinLabel(r.label) : r.label;
                    const compactCellPad = isCompactMob ? "4px 3px" : "4.5px 8px";
                    const compactFontSize = isCompactMob ? (isBigTotal ? 11.5 : isMargin ? 10 : 10.5) : fontSize;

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
                          <td
                            onClick={canExpand ? toggleRow : undefined}
                            title={hasPeriodCosNote ? `${r.label} — ${periodCosNoteText}` : r.label}
                            style={{
                              padding: isCompactMob ? (isMargin ? "3px 4px" : "5px 6px") : (isMargin ? "2px 10px" : "4.5px 10px"),
                              paddingLeft: isCompactMob ? (isMargin ? "12px" : isBigTotal ? "8px" : canExpand ? "14px" : "10px") : (isMargin ? "20px" : isBigTotal ? "10px" : "16px"),
                              textAlign: "left",
                              color: isBigTotal ? "#ffffff" : rowColor,
                              fontWeight: isBold ? 700 : 400,
                              fontStyle: isMargin ? "italic" : "normal",
                              fontSize: compactFontSize,
                              position: "sticky",
                              left: 0,
                              background: isBigTotal ? rowBg : "#ffffff",
                              borderLeft: isMargin && r.accentBar ? `4px solid ${r.accentBar}` : "none",
                              zIndex: 2,
                              whiteSpace: isCompactMob ? "normal" : "nowrap",
                              lineHeight: isCompactMob ? 1.2 : undefined,
                              overflow: isCompactMob ? "visible" : "hidden",
                              textOverflow: isCompactMob ? "clip" : "ellipsis",
                              cursor: canExpand ? "pointer" : "default",
                              boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                            }}
                          >
                            {canExpand && (
                              <SubtleExpansionArrow
                                isExpanded={isRowExpanded}
                                onToggle={toggleRow}
                                isMajor={isBigTotal}
                                leftPx="2px"
                                label={r.label}
                              />
                            )}
                            {displayLabel}
                            {hasPeriodCosNote && (
                              <span
                                title={periodCosNoteText}
                                aria-label={periodCosNoteText}
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  marginLeft: "4px",
                                  verticalAlign: "-1.5px",
                                  opacity: 0.72,
                                  color: isBigTotal ? "#ffffff" : "#0047AB",
                                }}
                              >
                                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                  <circle cx="12" cy="12" r="10" />
                                  <line x1="12" y1="16" x2="12" y2="12" />
                                  <line x1="12" y1="8" x2="12.01" y2="8" />
                                </svg>
                              </span>
                            )}
                          </td>

                        {/* Actual Cell */}
                        {(() => {
                          const actSnap = !r.isRedacted ? buildVarianceCompareSnapshot(r, "actual", snapMonthArg) : null;
                          const actOrder = actSnap ? compareApi?.getSelectionOrder(actSnap.id) || 0 : 0;
                          const actCompareStyle = getCompareCellOverlayStyle({
                            isSelected: actOrder > 0,
                            isMajor: Boolean(isBigTotal),
                            isCompareMode: Boolean(compareApi?.isCompareMode),
                            isSelectable: Boolean(actSnap),
                          });
                          return (
                        <td
                          onMouseDown={(e) => {
                            if (actSnap) compareApi?.handleCompareMouseDown?.(e, actSnap);
                          }}
                          onMouseEnter={(e) => {
                            if (actSnap) compareApi?.handleCompareMouseEnter?.(e, actSnap);
                          }}
                          onClick={(e) => {
                            if (actSnap && compareApi?.shouldInterceptCellClick(e)) {
                              e.stopPropagation();
                              compareApi.toggleFigure(actSnap);
                            }
                          }}
                          style={{
                            padding: isMargin ? "1px 2px" : compactCellPad,
                            textAlign: "right",
                            background: isBigTotal ? "transparent" : "#f4f7fa",
                            color: isBigTotal ? "#ffffff" : "#0047AB",
                            fontWeight: isBold ? 700 : 400,
                            fontStyle: isMargin ? "italic" : "normal",
                            fontSize: compactFontSize,
                            whiteSpace: "nowrap",
                            fontVariantNumeric: "tabular-nums",
                            ...actCompareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={actOrder} isMajor={Boolean(isBigTotal)} />
                          {isMargin ? (
                            <div
                              style={{
                                display: "inline-block",
                                width: "100%",
                                padding: "1.5px 3px",
                                borderRadius: "4px",
                                background: cellBg || "transparent",
                                color: "#0047AB",
                                border: cellBg ? "1.5px solid #f4f7fa" : "none",
                                fontStyle: "italic",
                                fontWeight: 700,
                                boxSizing: "border-box",
                              }}
                            >
                              {actValDisplay}
                            </div>
                          ) : (
                            actValDisplay
                          )}
                        </td>
                          );
                        })()}

                        <td style={{ width: colPercents.gap1, background: isBigTotal ? rowBg : "#ffffff", padding: 0 }} />

                        {/* Budget Cell */}
                        {(() => {
                          const budSnap = !r.isRedacted ? buildVarianceCompareSnapshot(r, "budget", snapMonthArg) : null;
                          const budOrder = budSnap ? compareApi?.getSelectionOrder(budSnap.id) || 0 : 0;
                          const budCompareStyle = getCompareCellOverlayStyle({
                            isSelected: budOrder > 0,
                            isMajor: Boolean(isBigTotal),
                            isCompareMode: Boolean(compareApi?.isCompareMode),
                            isSelectable: Boolean(budSnap),
                          });
                          return (
                        <td
                          title={hasPeriodCosNote ? periodCosNoteText : undefined}
                          onMouseDown={(e) => {
                            if (budSnap) compareApi?.handleCompareMouseDown?.(e, budSnap);
                          }}
                          onMouseEnter={(e) => {
                            if (budSnap) compareApi?.handleCompareMouseEnter?.(e, budSnap);
                          }}
                          onClick={(e) => {
                            if (budSnap && compareApi?.shouldInterceptCellClick(e)) {
                              e.stopPropagation();
                              compareApi.toggleFigure(budSnap);
                            }
                          }}
                          style={{
                            padding: compactCellPad,
                            textAlign: "right",
                            background: isBigTotal ? "transparent" : "#ffffff",
                            color: isBigTotal ? "#ffffff" : rowColor,
                            fontWeight: isBold ? 700 : 400,
                            fontStyle: "italic",
                            fontSize: compactFontSize,
                            whiteSpace: "nowrap",
                            fontVariantNumeric: "tabular-nums",
                            ...budCompareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={budOrder} isMajor={Boolean(isBigTotal)} />
                          {budValDisplay}
                        </td>
                          );
                        })()}

                        <td style={{ width: colPercents.gap2, background: isBigTotal ? rowBg : "#ffffff", padding: 0 }} />

                        {/* Var (£) */}
                        <td
                          onClick={(e) => !isMargin && varCells[0]?.v && handleExplainVariance(e, r)}
                          title={!isMargin && varCells[0]?.v ? (hasPeriodCosNote ? `Explain variance — ${periodCosNoteText}` : "Explain variance") : (!isMargin && !r.isRedacted && r.hideVariance ? HIDDEN_VARIANCE_TOOLTIP : undefined)}
                          style={{
                            padding: isCompactMob ? "2px 2px" : "2px 4px",
                            textAlign: "right",
                            background: isBigTotal ? "transparent" : "#ffffff",
                            whiteSpace: "nowrap",
                            fontVariantNumeric: "tabular-nums",
                            cursor: !isMargin && varCells[0]?.v ? "pointer" : "default",
                          }}
                        >
                          {!isMargin && varCells[0]?.v ? (
                            <div
                              style={{
                                display: "inline-block",
                                width: "100%",
                                padding: isCompactMob ? "1.5px 2px" : "1.5px 4px",
                                borderRadius: "4px",
                                background: isBigTotal ? (varCells[0].pillBg || "#f8fafc") : varCells[0].bg,
                                color: isBigTotal ? (varCells[0].pillColor || "#0f172a") : varCells[0].color,
                                fontWeight: 700,
                                fontStyle: "italic",
                                fontSize: compactFontSize,
                                boxSizing: "border-box",
                              }}
                            >
                              {varCells[0].v}
                            </div>
                          ) : (!isMargin && !r.isRedacted && r.hideVariance ? (
                            <span style={{ color: "#94a3b8", fontWeight: 500, paddingRight: "4px" }}>—</span>
                          ) : null)}
                        </td>

                        {/* Var (%) */}
                        <td
                          onClick={(e) => !isMargin && varCells[1]?.v && handleExplainVariance(e, r)}
                          title={!isMargin && varCells[1]?.v ? (hasPeriodCosNote ? `Explain variance — ${periodCosNoteText}` : "Explain variance") : (!isMargin && !r.isRedacted && r.hideVariance ? HIDDEN_VARIANCE_TOOLTIP : undefined)}
                          style={{
                            padding: isCompactMob ? "2px 2px" : "2px 4px",
                            textAlign: "right",
                            background: isBigTotal ? "transparent" : "#ffffff",
                            whiteSpace: "nowrap",
                            fontVariantNumeric: "tabular-nums",
                            cursor: !isMargin && varCells[1]?.v ? "pointer" : "default",
                          }}
                        >
                          {!isMargin && varCells[1]?.v ? (
                            <div
                              style={{
                                display: "inline-block",
                                width: "100%",
                                padding: isCompactMob ? "1.5px 2px" : "1.5px 4px",
                                borderRadius: "4px",
                                background: isBigTotal ? (varCells[1].pillBg || "#f8fafc") : varCells[1].bg,
                                color: isBigTotal ? (varCells[1].pillColor || "#0f172a") : varCells[1].color,
                                fontWeight: 700,
                                fontStyle: "italic",
                                fontSize: compactFontSize,
                                boxSizing: "border-box",
                              }}
                            >
                                {varCells[1].v}
                              </div>
                            ) : (!isMargin && !r.isRedacted && r.hideVariance ? (
                              <span style={{ color: "#94a3b8", fontWeight: 500, paddingRight: "4px" }}>—</span>
                            ) : null)}
                          </td>
                        </tr>
                        {isRowExpanded && (
                          <VarianceExpandedRows
                            nodes={expNodes}
                            openMap={expandedSubNodes}
                            onToggleNode={(nKey) => setExpandedSubNodes((prev) => ({ ...prev, [nKey]: !prev[nKey] }))}
                            viewMode="month"
                            limit={1}
                            getMonthIsAct={getMonthIsAct}
                            colPercents={colPercents}
                            currencySymbol={currencySymbol}
                            thousandsSeparator={thousandsSeparator}
                            getVarCells={getVarCells}
                            isLoading={!keyData && !data?.breakdown}
                          />
                        )}
                      </React.Fragment>
                    );
                  }

                  // YTD or FY Mode
                  const varCells = rowDisp.varCells;
                  const actTotalBg = rowDisp.actTotalMarginBg;
                  const hasRowMonthVar = Boolean(!r.isRedacted && !r.isMargin && !r.hideVariance);
                  const effectiveYtdFyRowHeight =
                    isStackedMonthVars && hasRowMonthVar ? (isBigTotal ? "44px" : "39px") : rowHeight;

                  return (
                    <React.Fragment key={rIdx}>
                      <tr
                        style={{
                          height: effectiveYtdFyRowHeight,
                          background: isBigTotal ? rowBg : "#ffffff",
                          borderBottom,
                          fontWeight: isBold ? 700 : 400,
                        }}
                      >
                        <td
                          onClick={canExpand ? toggleRow : undefined}
                          style={{
                            padding: isMargin ? "2px 10px" : viewMode === "fy" && !isMultiColMonthVars ? (isBigTotal ? "4px 6px" : "4px 8px") : (isBigTotal ? "4.5px 8px" : "4.5px 10px"),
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
                          title={hasPeriodCosNote ? `${r.label} — ${periodCosNoteText}` : r.label}
                        >
                          {canExpand && (
                            <SubtleExpansionArrow
                              isExpanded={isRowExpanded}
                              onToggle={toggleRow}
                              isMajor={isBigTotal}
                              leftPx="2px"
                              label={r.label}
                            />
                          )}
                          {r.label}
                          {hasPeriodCosNote && (
                            <span
                              title={periodCosNoteText}
                              aria-label={periodCosNoteText}
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                marginLeft: "5px",
                                verticalAlign: "-1.5px",
                                opacity: 0.72,
                                color: isBigTotal ? "#ffffff" : "#0047AB",
                              }}
                            >
                              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                <circle cx="12" cy="12" r="10" />
                                <line x1="12" y1="16" x2="12" y2="12" />
                                <line x1="12" y1="8" x2="12.01" y2="8" />
                              </svg>
                            </span>
                          )}
                        </td>

                      {/* Monthly actuals (and optional monthly budget/variances) */}
                      {Array.from({ length: limit }).map((_, m) => {
                        const isAct = getMonthIsAct(m);
                        const colBg = isAct ? "#f4f7fa" : "#ffffff";
                        const displayVal = rowDisp.monthlyDisplays[m];
                        const budDisplayVal = rowDisp.monthlyBudDisplays?.[m] ?? "";
                        const mVar = rowDisp.monthlyVarCells?.[m] || [
                          { v: "", bg: rowBg, color: rowBg },
                          { v: "", bg: rowBg, color: rowBg },
                        ];
                        const mCosBud = r.metricKey === "staffDel" ? (budMakingUpCosMonthly[m] || 0) : 0;
                        const mCosNote = mCosBud >= 0.5
                          ? `Budget includes ${formatMoney(mCosBud)} of unallocated Making up CoS allowance across total costs of sale.`
                          : "";
                        const mSnap = !r.isRedacted ? buildVarianceCompareSnapshot(r, "actual", m) : null;
                        const mOrder = mSnap ? compareApi?.getSelectionOrder(mSnap.id) || 0 : 0;
                        const mCompareStyle = getCompareCellOverlayStyle({
                          isSelected: mOrder > 0,
                          isMajor: Boolean(isBigTotal),
                          isCompareMode: Boolean(compareApi?.isCompareMode),
                          isSelectable: Boolean(mSnap),
                        });

                        if (isMultiColMonthVars) {
                          const budSnap = !r.isRedacted ? buildVarianceCompareSnapshot(r, "budget", m) : null;
                          const budOrder = budSnap ? compareApi?.getSelectionOrder(budSnap.id) || 0 : 0;
                          const budCompareStyle = getCompareCellOverlayStyle({
                            isSelected: budOrder > 0,
                            isMajor: Boolean(isBigTotal),
                            isCompareMode: Boolean(compareApi?.isCompareMode),
                            isSelectable: Boolean(budSnap),
                          });
                          const groupBorderLeft = isBigTotal ? "1.5px solid rgba(255,255,255,0.28)" : "1.5px solid #e2e8f0";
                          const cellBg = rowDisp.monthlyMarginBgs[m];

                          return (
                            <React.Fragment key={m}>
                              <td
                                onMouseDown={(e) => {
                                  if (mSnap) compareApi?.handleCompareMouseDown?.(e, mSnap);
                                }}
                                onMouseEnter={(e) => {
                                  if (mSnap) compareApi?.handleCompareMouseEnter?.(e, mSnap);
                                }}
                                onClick={(e) => {
                                  if (mSnap && compareApi?.shouldInterceptCellClick(e)) {
                                    e.stopPropagation();
                                    compareApi.toggleFigure(mSnap);
                                  }
                                }}
                                style={{
                                  padding: isMargin ? "1px 2px" : "4.5px 4px",
                                  textAlign: "right",
                                  background: isBigTotal ? "transparent" : colBg,
                                  borderLeft: groupBorderLeft,
                                  color: isBigTotal ? "#ffffff" : (isMargin ? "#0047AB" : rowColor),
                                  fontWeight: isBold ? 700 : 400,
                                  fontStyle: isMargin ? "italic" : "normal",
                                  fontSize: fontSize,
                                  whiteSpace: "nowrap",
                                  fontVariantNumeric: "tabular-nums",
                                  height: isMargin ? "21px" : undefined,
                                  ...mCompareStyle,
                                }}
                              >
                                <CompareSelectionBadge order={mOrder} isMajor={Boolean(isBigTotal)} />
                                {isMargin ? (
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
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      fontWeight: 700,
                                      fontVariantNumeric: "tabular-nums",
                                      boxSizing: "border-box",
                                    }}
                                  >
                                    {displayVal}
                                  </div>
                                ) : (
                                  displayVal
                                )}
                              </td>
                              <td
                                title={mCosNote || undefined}
                                onMouseDown={(e) => {
                                  if (budSnap) compareApi?.handleCompareMouseDown?.(e, budSnap);
                                }}
                                onMouseEnter={(e) => {
                                  if (budSnap) compareApi?.handleCompareMouseEnter?.(e, budSnap);
                                }}
                                onClick={(e) => {
                                  if (budSnap && compareApi?.shouldInterceptCellClick(e)) {
                                    e.stopPropagation();
                                    compareApi.toggleFigure(budSnap);
                                  }
                                }}
                                style={{
                                  padding: "4.5px 4px",
                                  textAlign: "right",
                                  background: isBigTotal ? "transparent" : "#ffffff",
                                  color: isBigTotal ? "#ffffff" : rowColor,
                                  fontWeight: isBold ? 700 : 400,
                                  fontStyle: "italic",
                                  fontSize: fontSize,
                                  whiteSpace: "nowrap",
                                  fontVariantNumeric: "tabular-nums",
                                  ...budCompareStyle,
                                }}
                              >
                                <CompareSelectionBadge order={budOrder} isMajor={Boolean(isBigTotal)} />
                                {budDisplayVal}
                              </td>
                              <td
                                onClick={(e) => !isMargin && mVar[0]?.v && handleExplainVariance(e, r, m)}
                                title={!isMargin && mVar[0]?.v ? (mCosNote ? `Explain variance — ${mCosNote}` : "Explain variance") : undefined}
                                style={{
                                  padding: "2px 3px",
                                  textAlign: "right",
                                  background: isBigTotal ? "transparent" : "#ffffff",
                                  whiteSpace: "nowrap",
                                  fontVariantNumeric: "tabular-nums",
                                  cursor: !isMargin && mVar[0]?.v ? "pointer" : "default",
                                }}
                              >
                                {!isMargin && mVar[0]?.v ? (
                                  <div
                                    style={{
                                      display: "inline-block",
                                      width: "100%",
                                      padding: "1.5px 4px",
                                      borderRadius: "4px",
                                      background: isBigTotal ? (mVar[0].pillBg || "#f8fafc") : mVar[0].bg,
                                      color: isBigTotal ? (mVar[0].pillColor || "#0f172a") : mVar[0].color,
                                      fontWeight: 700,
                                      fontStyle: "italic",
                                      fontSize: fontSize,
                                      boxSizing: "border-box",
                                    }}
                                  >
                                    {mVar[0].v}
                                  </div>
                                ) : null}
                              </td>
                              <td
                                onClick={(e) => !isMargin && mVar[1]?.v && handleExplainVariance(e, r, m)}
                                title={!isMargin && mVar[1]?.v ? (mCosNote ? `Explain variance — ${mCosNote}` : "Explain variance") : undefined}
                                style={{
                                  padding: "2px 3px",
                                  textAlign: "right",
                                  background: isBigTotal ? "transparent" : "#ffffff",
                                  whiteSpace: "nowrap",
                                  fontVariantNumeric: "tabular-nums",
                                  cursor: !isMargin && mVar[1]?.v ? "pointer" : "default",
                                }}
                              >
                                {!isMargin && mVar[1]?.v ? (
                                  <div
                                    style={{
                                      display: "inline-block",
                                      width: "100%",
                                      padding: "1.5px 4px",
                                      borderRadius: "4px",
                                      background: isBigTotal ? (mVar[1].pillBg || "#f8fafc") : mVar[1].bg,
                                      color: isBigTotal ? (mVar[1].pillColor || "#0f172a") : mVar[1].color,
                                      fontWeight: 700,
                                      fontStyle: "italic",
                                      fontSize: fontSize,
                                      boxSizing: "border-box",
                                    }}
                                  >
                                    {mVar[1].v}
                                  </div>
                                ) : null}
                              </td>
                            </React.Fragment>
                          );
                        }

                        if (isStackedMonthVars && hasRowMonthVar) {
                          const pill = monthVarMode === "pct" ? mVar[1] : mVar[0];
                          const pillText =
                            pill?.v === "Unbudgeted" && viewMode === "fy" && monthVarMode === "pct"
                              ? "Unbudg."
                              : pill?.v || "";
                          const monthLbl = months[m] || `M${m + 1}`;
                          const statusLbl = getMonthStatusText(m);
                          const stackTitle = `${monthLbl} (${statusLbl} vs budget) — ${statusLbl}: ${displayVal} · Budget: ${budDisplayVal} · Variance: ${mVar[0]?.v || formatMoney(0)} (${mVar[1]?.v || "0%"})${mCosNote ? `\n${mCosNote}` : ""}`;

                          return (
                            <td
                              key={m}
                              title={stackTitle}
                              onMouseDown={(e) => {
                                if (mSnap) compareApi?.handleCompareMouseDown?.(e, mSnap);
                              }}
                              onMouseEnter={(e) => {
                                if (mSnap) compareApi?.handleCompareMouseEnter?.(e, mSnap);
                              }}
                              onClick={(e) => {
                                if (mSnap && compareApi?.shouldInterceptCellClick(e)) {
                                  e.stopPropagation();
                                  compareApi.toggleFigure(mSnap);
                                }
                              }}
                              style={{
                                padding: viewMode === "fy" ? "2.5px 2px" : "2.5px 4px",
                                textAlign: "right",
                                background: isBigTotal ? "transparent" : colBg,
                                color: isBigTotal ? "#ffffff" : rowColor,
                                fontWeight: isBold ? 700 : 400,
                                fontSize: fontSize,
                                whiteSpace: "nowrap",
                                fontVariantNumeric: "tabular-nums",
                                verticalAlign: "middle",
                                ...mCompareStyle,
                              }}
                            >
                              <CompareSelectionBadge order={mOrder} isMajor={Boolean(isBigTotal)} />
                              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "1.5px", lineHeight: 1.15 }}>
                                <span>{displayVal}</span>
                                {pillText ? (
                                  <span
                                    role="button"
                                    tabIndex={0}
                                    onClick={(e) => handleExplainVariance(e, r, m)}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter" || e.key === " ") {
                                        e.preventDefault();
                                        handleExplainVariance(e, r, m);
                                      }
                                    }}
                                    title={`Explain ${monthLbl} variance`}
                                    style={{
                                      display: "inline-block",
                                      padding: "0.5px 4px",
                                      borderRadius: "3px",
                                      background: isBigTotal ? (pill.pillBg || "#f8fafc") : pill.bg,
                                      color: isBigTotal ? (pill.pillColor || "#0f172a") : pill.color,
                                      fontWeight: 700,
                                      fontStyle: "italic",
                                      fontSize: viewMode === "fy" ? 9 : 9.5,
                                      lineHeight: 1.25,
                                      cursor: "pointer",
                                    }}
                                  >
                                    {pillText}
                                  </span>
                                ) : null}
                              </div>
                            </td>
                          );
                        }

                        if (isBigTotal) {
                          return (
                            <td
                              key={m}
                              onMouseDown={(e) => {
                                if (mSnap) compareApi?.handleCompareMouseDown?.(e, mSnap);
                              }}
                              onMouseEnter={(e) => {
                                if (mSnap) compareApi?.handleCompareMouseEnter?.(e, mSnap);
                              }}
                              onClick={(e) => {
                                if (mSnap && compareApi?.shouldInterceptCellClick(e)) {
                                  e.stopPropagation();
                                  compareApi.toggleFigure(mSnap);
                                }
                              }}
                              style={{
                                padding: viewMode === "fy" ? "4.5px 2px" : "4.5px 4px",
                                textAlign: "right",
                                color: "#ffffff",
                                fontSize: fontSize,
                                fontWeight: 700,
                                background: "transparent",
                                whiteSpace: "nowrap",
                                fontVariantNumeric: "tabular-nums",
                                ...mCompareStyle,
                              }}
                            >
                              <CompareSelectionBadge order={mOrder} isMajor={true} />
                              {displayVal}
                            </td>
                          );
                        }

                        if (isMargin) {
                          const cellBg = rowDisp.monthlyMarginBgs[m];
                          return (
                            <td
                              key={m}
                              onMouseDown={(e) => {
                                if (mSnap) compareApi?.handleCompareMouseDown?.(e, mSnap);
                              }}
                              onMouseEnter={(e) => {
                                if (mSnap) compareApi?.handleCompareMouseEnter?.(e, mSnap);
                              }}
                              onClick={(e) => {
                                if (mSnap && compareApi?.shouldInterceptCellClick(e)) {
                                  e.stopPropagation();
                                  compareApi.toggleFigure(mSnap);
                                }
                              }}
                              style={{
                                padding: "1px 2px",
                                textAlign: "right",
                                background: colBg,
                                height: "21px",
                                ...mCompareStyle,
                              }}
                            >
                              <CompareSelectionBadge order={mOrder} isMajor={false} />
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
                                  fontSize: "var(--pma-text-xs, 11px)",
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
                            onMouseDown={(e) => {
                              if (mSnap) compareApi?.handleCompareMouseDown?.(e, mSnap);
                            }}
                            onMouseEnter={(e) => {
                              if (mSnap) compareApi?.handleCompareMouseEnter?.(e, mSnap);
                            }}
                            onClick={(e) => {
                              if (mSnap && compareApi?.shouldInterceptCellClick(e)) {
                                e.stopPropagation();
                                compareApi.toggleFigure(mSnap);
                              }
                            }}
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
                              ...mCompareStyle,
                            }}
                          >
                            <CompareSelectionBadge order={mOrder} isMajor={false} />
                            {displayVal}
                          </td>
                        );
                      })}

                      {/* Gap */}
                      <td style={{ width: colPercents.gap, background: isBigTotal ? rowBg : "#ffffff", padding: 0 }} />

                      {/* Actual Total */}
                      {(() => {
                        const actTotSnap = !r.isRedacted ? buildVarianceCompareSnapshot(r, "actual", null) : null;
                        const actTotOrder = actTotSnap ? compareApi?.getSelectionOrder(actTotSnap.id) || 0 : 0;
                        const actTotCompareStyle = getCompareCellOverlayStyle({
                          isSelected: actTotOrder > 0,
                          isMajor: Boolean(isBigTotal),
                          isCompareMode: Boolean(compareApi?.isCompareMode),
                          isSelectable: Boolean(actTotSnap),
                        });
                        return (
                      <td
                        onMouseDown={(e) => {
                          if (actTotSnap) compareApi?.handleCompareMouseDown?.(e, actTotSnap);
                        }}
                        onMouseEnter={(e) => {
                          if (actTotSnap) compareApi?.handleCompareMouseEnter?.(e, actTotSnap);
                        }}
                        onClick={(e) => {
                          if (actTotSnap && compareApi?.shouldInterceptCellClick(e)) {
                            e.stopPropagation();
                            compareApi.toggleFigure(actTotSnap);
                          }
                        }}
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
                          ...actTotCompareStyle,
                        }}
                      >
                        <CompareSelectionBadge order={actTotOrder} isMajor={Boolean(isBigTotal)} />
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
                              fontSize: "var(--pma-text-xs, 11px)",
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
                        );
                      })()}

                      {/* Gap */}
                      <td style={{ width: colPercents.gap, background: isBigTotal ? rowBg : "#ffffff", padding: 0 }} />

                      {/* Budget Total */}
                      {(() => {
                        const budTotSnap = !r.isRedacted ? buildVarianceCompareSnapshot(r, "budget", null) : null;
                        const budTotOrder = budTotSnap ? compareApi?.getSelectionOrder(budTotSnap.id) || 0 : 0;
                        const budTotCompareStyle = getCompareCellOverlayStyle({
                          isSelected: budTotOrder > 0,
                          isMajor: Boolean(isBigTotal),
                          isCompareMode: Boolean(compareApi?.isCompareMode),
                          isSelectable: Boolean(budTotSnap),
                        });
                        return (
                      <td
                        title={hasPeriodCosNote ? periodCosNoteText : undefined}
                        onMouseDown={(e) => {
                          if (budTotSnap) compareApi?.handleCompareMouseDown?.(e, budTotSnap);
                        }}
                        onMouseEnter={(e) => {
                          if (budTotSnap) compareApi?.handleCompareMouseEnter?.(e, budTotSnap);
                        }}
                        onClick={(e) => {
                          if (budTotSnap && compareApi?.shouldInterceptCellClick(e)) {
                            e.stopPropagation();
                            compareApi.toggleFigure(budTotSnap);
                          }
                        }}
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
                          ...budTotCompareStyle,
                        }}
                      >
                        <CompareSelectionBadge order={budTotOrder} isMajor={Boolean(isBigTotal)} />
                        {rowDisp.budSumDisplay}
                      </td>
                        );
                      })()}

                      {/* Gap */}
                      <td style={{ width: colPercents.gap, background: isBigTotal ? rowBg : "#ffffff", padding: 0 }} />

                      {/* Var (£) */}
                      <td
                        onClick={(e) => !isMargin && varCells[0]?.v && handleExplainVariance(e, r)}
                        title={!isMargin && varCells[0]?.v ? (hasPeriodCosNote ? `Explain variance — ${periodCosNoteText}` : "Explain variance") : (!isMargin && !r.isRedacted && r.hideVariance ? HIDDEN_VARIANCE_TOOLTIP : undefined)}
                        style={{
                          padding: isBigTotal || isMargin ? "2px 3px" : "2px 3px",
                          textAlign: "right",
                          background: isBigTotal ? "transparent" : "#ffffff",
                          whiteSpace: "nowrap",
                          fontVariantNumeric: "tabular-nums",
                          cursor: !isMargin && varCells[0]?.v ? "pointer" : "default",
                        }}
                      >
                        {!isMargin && varCells[0]?.v ? (
                          <div
                            style={{
                              display: "inline-block",
                              width: "100%",
                              padding: "1.5px 4px",
                              borderRadius: "4px",
                              background: isBigTotal ? (varCells[0].pillBg || "#f8fafc") : varCells[0].bg,
                              color: isBigTotal ? (varCells[0].pillColor || "#0f172a") : varCells[0].color,
                              fontWeight: 700,
                              fontStyle: "italic",
                              fontSize: fontSize,
                              boxSizing: "border-box",
                            }}
                          >
                            {varCells[0].v}
                          </div>
                        ) : (!isMargin && !r.isRedacted && r.hideVariance ? (
                          <span style={{ color: "#94a3b8", fontWeight: 500, paddingRight: "4px" }}>—</span>
                        ) : null)}
                      </td>

                      {/* Var (%) */}
                      <td
                        onClick={(e) => !isMargin && varCells[1]?.v && handleExplainVariance(e, r)}
                        title={!isMargin && varCells[1]?.v ? (hasPeriodCosNote ? `Explain variance — ${periodCosNoteText}` : "Explain variance") : (!isMargin && !r.isRedacted && r.hideVariance ? HIDDEN_VARIANCE_TOOLTIP : undefined)}
                        style={{
                          padding: isBigTotal || isMargin ? "2px 3px" : "2px 3px",
                          textAlign: "right",
                          background: isBigTotal ? "transparent" : "#ffffff",
                          whiteSpace: "nowrap",
                          fontVariantNumeric: "tabular-nums",
                          cursor: !isMargin && varCells[1]?.v ? "pointer" : "default",
                        }}
                      >
                        {!isMargin && varCells[1]?.v ? (
                          <div
                            style={{
                              display: "inline-block",
                              width: "100%",
                              padding: "1.5px 4px",
                              borderRadius: "4px",
                              background: isBigTotal ? (varCells[1].pillBg || "#f8fafc") : varCells[1].bg,
                              color: isBigTotal ? (varCells[1].pillColor || "#0f172a") : varCells[1].color,
                              fontWeight: 700,
                              fontStyle: "italic",
                              fontSize: fontSize,
                              boxSizing: "border-box",
                            }}
                          >
                              {varCells[1].v}
                            </div>
                          ) : (!isMargin && !r.isRedacted && r.hideVariance ? (
                            <span style={{ color: "#94a3b8", fontWeight: 500, paddingRight: "4px" }}>—</span>
                          ) : null)}
                        </td>
                      </tr>
                      {isRowExpanded && (
                        <VarianceExpandedRows
                          nodes={expNodes}
                          openMap={expandedSubNodes}
                          onToggleNode={(nKey) => setExpandedSubNodes((prev) => ({ ...prev, [nKey]: !prev[nKey] }))}
                          viewMode={viewMode}
                          limit={limit}
                          getMonthIsAct={getMonthIsAct}
                          colPercents={colPercents}
                          currencySymbol={currencySymbol}
                          thousandsSeparator={thousandsSeparator}
                          getVarCells={getVarCells}
                          isLoading={!keyData && !data?.breakdown}
                          showMonthVariances={effectiveShowMonthVars}
                          monthVarMode={monthVarMode}
                          months={displayedMonths}
                          getMonthStatusText={getMonthStatusText}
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
            hasActualBill={Boolean(actBop?.hasActualBill)}
          />
        </div>
      </div>

      <style jsx>{`
      .portal-table-scroll-hint {
        display: none;
      }
      .bv-mobile-monthly-toggle {
        display: none;
      }
      @media (max-width: 768px) {
        .portal-table-scroll-hint {
          display: block;
          font-size: 11.5px;
          color: #64748b;
          font-weight: 500;
          margin-bottom: -6px;
        }
        .bv-mobile-monthly-toggle {
          display: inline-flex;
          align-items: center;
        }
        .bv-month-vars-hidden-mobile {
          display: none !important;
        }
      }
      @media (max-width: 640px) {
        .portal-title-row h2 {
          font-size: 1.25rem !important;
          line-height: 1.25 !important;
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
