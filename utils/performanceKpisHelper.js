import { parseMoney, formatMoney, isNBToFindLabel, hasNBToFindInPerformance } from "../services/deepDiveHelper.js";
import { getMarginThresholdStyle } from "./marginThresholds.js";

const MONTHS_MAP = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

function parseHeaderMonthDate(label) {
  const match = String(label || "")
    .trim()
    .match(/^([a-zA-Z]{3})[\s\-]+(\d{2,4})$/);
  if (!match) return null;
  const m = MONTHS_MAP[match[1].toLowerCase()];
  if (m === undefined) return null;
  let yr = parseInt(match[2], 10);
  if (!Number.isFinite(yr)) return null;
  if (yr < 100) yr += 2000;
  return new Date(yr, m, 1);
}

function formatMonthRangeShort(startStr, endStr) {
  const s = String(startStr || "").trim();
  const e = String(endStr || "").trim();
  if (!s || !e) return s || e || "";
  if (s === e) return s;
  const m1 = s.match(/^([A-Za-z]{3})[\s\-]+(\d{2,4})$/);
  const m2 = e.match(/^([A-Za-z]{3})[\s\-]+(\d{2,4})$/);
  if (m1 && m2 && m1[2] === m2[2]) {
    return `${m1[1]}–${m2[1]} ${m1[2]}`;
  }
  return `${s}–${e}`;
}

function isYear0Block(activeYear, activeYearIdx = 0) {
  if (!activeYear) return false;
  return Boolean(
    activeYear?.id === "hist" ||
      activeYear?.id === "year0" ||
      activeYear?.yearIndex === 0 ||
      String(activeYear?.name || "").toLowerCase().includes("historical") ||
      String(activeYear?.name || "").toLowerCase().includes("year 0") ||
      String(activeYear?.fyLabel || "").toLowerCase().includes("year 0") ||
      (activeYearIdx === 0 && (!activeYear?.yearIndex || activeYear.yearIndex === 0) && activeYear?.id !== "year1")
  );
}

function getMonthMath(row, mIdx, thousandsSeparator = ",") {
  if (!row) return 0;
  const rawMath = row.monthlyMath?.[mIdx];
  if (typeof rawMath === "number" && Number.isFinite(rawMath)) return rawMath;
  const rawVal = row.monthlyValues?.[mIdx];
  if (rawVal === "—" || rawVal === "" || rawVal === null || rawVal === undefined) return 0;
  return parseMoney(rawVal, thousandsSeparator);
}

function sumMonths(row, startIdx, endIdxExclusive, thousandsSeparator = ",") {
  if (!row) return 0;
  let total = 0;
  for (let i = startIdx; i < endIdxExclusive; i++) {
    total += getMonthMath(row, i, thousandsSeparator);
  }
  return total;
}

function isActualStatus(statusVal) {
  return String(statusVal || "").trim().toLowerCase() === "actual";
}

function getYearRows(yr) {
  return Array.isArray(yr?.rows) ? yr.rows : [];
}

function findRow(yr, exactNames = [], startsWithNames = [], excludes = []) {
  const rows = getYearRows(yr);
  const exclLower = excludes.map((e) => e.toLowerCase());
  const isExcluded = (lbl) => exclLower.some((ex) => lbl.includes(ex));

  for (const name of exactNames) {
    const target = name.toLowerCase().trim();
    const match = rows.find((r) => String(r?.label || "").toLowerCase().trim() === target);
    if (match) return match;
  }

  for (const prefix of startsWithNames) {
    const target = prefix.toLowerCase().trim();
    const match = rows.find((r) => {
      const lbl = String(r?.label || "").toLowerCase().trim();
      if (!lbl || isExcluded(lbl)) return false;
      return lbl.startsWith(target);
    });
    if (match) return match;
  }

  return null;
}

function extractCoreRows(yr) {
  const totalRevRow = findRow(
    yr,
    ["total income", "total revenue", "total turnover"],
    ["total income", "total revenue", "total turnover", "income", "revenue"],
    ["confirmed", "pipeline", "%", "margin", "ratio", "as %", "to "]
  );
  const confirmedRow = findRow(
    yr,
    ["confirmed income", "confirmed revenue", "confirmed turnover"],
    ["confirmed income", "confirmed revenue", "confirmed"],
    ["%", "margin", "ratio"]
  );
  const pipelineRow = findRow(
    yr,
    ["pipeline income", "pipeline revenue", "pipeline turnover"],
    ["pipeline income", "pipeline revenue", "pipeline"],
    ["%", "margin", "ratio"]
  );
  const nbRow = getYearRows(yr).find((r) => isNBToFindLabel(r?.label)) || null;
  const totalCosRow = findRow(
    yr,
    ["total costs of sale", "total cost of sales"],
    ["total costs of sale", "total cost of sales"],
    ["%", "margin", "ratio"]
  );
  const grossProfitRow = findRow(yr, ["gross profit"], [], ["%", "margin", "ratio"]);
  const gpMarginRow = findRow(
    yr,
    ["gross profit margin", "gross profit margin %", "gross profit %"],
    ["gross profit margin", "gross profit %"]
  );
  const overheadsRow = findRow(
    yr,
    ["total outgoings", "total overheads"],
    ["total outgoings", "total overheads", "overheads"],
    ["%", "margin", "ratio", "as %"]
  );
  const overheadsPctRow = findRow(
    yr,
    [],
    ["outgoings as %", "outgoings %", "overheads as %", "overheads %"]
  );
  const opProfitRow = findRow(yr, ["operating profit"], [], ["%", "margin", "ratio"]);
  const opMarginRow = findRow(
    yr,
    ["operating profit %", "operating profit margin"],
    ["operating profit %", "operating profit margin"]
  );
  const isNoGrossProfitMode = Boolean(
    getYearRows(yr).some((r) => String(r?.label || "").toLowerCase().trim() === "total outgoings")
  );
  return {
    totalRevRow,
    confirmedRow,
    pipelineRow,
    nbRow,
    totalCosRow,
    grossProfitRow,
    gpMarginRow,
    overheadsRow,
    overheadsPctRow,
    opProfitRow,
    opMarginRow,
    isNoGrossProfitMode,
  };
}

function getIsIncomeMode(activeYear, totalRevRow, keyData, data) {
  if (String(data?.mode || "").trim().toLowerCase() === "income") return true;
  if (String(keyData?.outgoingsMeta?.mode || "").trim().toLowerCase() === "income") return true;
  if (totalRevRow?.label && String(totalRevRow.label).toLowerCase().includes("income")) return true;
  return Boolean(getYearRows(activeYear).some((r) => String(r?.label || "").toLowerCase().includes("confirmed income")));
}

function formatYoySnippet(curr, prior, priorLabel, fmtMoneyFn) {
  if (typeof prior !== "number" || !Number.isFinite(prior) || Math.abs(prior) <= 0.005) {
    return "";
  }
  const suffix = priorLabel ? ` vs ${priorLabel}` : " YoY";
  if (prior > 0) {
    const pct = Math.round(((curr - prior) / prior) * 100);
    return `${pct >= 0 ? "+" : ""}${pct}%${suffix}`;
  }
  return `vs ${fmtMoneyFn(prior)}${priorLabel ? ` (${priorLabel})` : ""}`;
}

function formatMarginPpSnippet(currMargin, priorMargin, currRev, priorRev, priorLabel) {
  if (currRev <= 0.005 || priorRev <= 0.005) return "";
  const diffPp = Math.round(currMargin * 100) - Math.round(priorMargin * 100);
  const sign = diffPp > 0 ? "+" : "";
  return `${sign}${diffPp}pp vs ${priorLabel}`;
}

function makeRagPill(label, ratio, thresholds) {
  const pctText = `${Math.round(ratio * 100)}%`;
  const style = getMarginThresholdStyle(label, ratio, thresholds);
  return {
    text: pctText,
    bg: style ? style.bg : "#f1f5f9",
    color: style ? style.color : "#0f172a",
  };
}

function getProfitValueColor(val) {
  const rounded = Math.round(Number(val) || 0);
  if (rounded < 0) return "#dc2626";
  if (rounded > 0) return "#15803d";
  return "#0f172a";
}

function joinParts(parts) {
  return parts.filter(Boolean).join(" · ");
}

/**
 * Matches PerformanceYTDView.jsx default cutoff logic verbatim:
 * 1-based count of months up to and including the previous calendar month,
 * falling back to 1 during the first month of a new FY.
 */
export function computeDefaultYtdMonthCount(activeYear, now = new Date()) {
  if (!activeYear || !Array.isArray(activeYear.headerMonths) || activeYear.headerMonths.length === 0) {
    return 6;
  }
  const currMonthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  let prevCalMonthIdx = -1;
  for (let i = 0; i < activeYear.headerMonths.length; i++) {
    const d = parseHeaderMonthDate(activeYear.headerMonths[i]);
    if (d && d.getTime() < currMonthStart) {
      prevCalMonthIdx = i;
    }
  }
  if (prevCalMonthIdx !== -1) {
    return prevCalMonthIdx + 1;
  }
  return 1;
}

/**
 * Classifies an FY block as "past", "current", or "future" relative to `now`.
 */
export function classifyPerformanceFyPhase(activeYear, now = new Date(), activeYearIdx = -1) {
  const headerMonths = Array.isArray(activeYear?.headerMonths) ? activeYear.headerMonths : [];
  const statuses = activeYear?.statusValues || activeYear?.monthStatuses || [];
  const actualMonthsCount = statuses.filter(isActualStatus).length;
  const isYear0 = isYear0Block(activeYear, activeYearIdx >= 0 ? activeYearIdx : activeYear?.yearIndex ?? -1);

  const currMonthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  let firstMonthMs = null;
  let lastMonthMs = null;
  let currentMonthIdx0 = -1;

  for (let i = 0; i < headerMonths.length; i++) {
    const d = parseHeaderMonthDate(headerMonths[i]);
    if (!d) continue;
    const ms = d.getTime();
    if (firstMonthMs === null) firstMonthMs = ms;
    lastMonthMs = ms;
    if (ms === currMonthStart) currentMonthIdx0 = i;
  }

  let phase = "current";
  if (
    isYear0 ||
    (lastMonthMs !== null && lastMonthMs < currMonthStart) ||
    (statuses.length >= 12 && actualMonthsCount === statuses.length)
  ) {
    phase = "past";
  } else if (!isYear0 && firstMonthMs !== null && firstMonthMs > currMonthStart && actualMonthsCount === 0) {
    phase = "future";
  }

  const isFinalQuarter =
    phase === "current" && (currentMonthIdx0 >= 9 || (currentMonthIdx0 === -1 && actualMonthsCount >= 9));

  return {
    phase,
    currentMonthIdx0,
    actualMonthsCount,
    isFinalQuarter,
  };
}

/**
 * Returns true when this FY uses target-based NB to find ("budget" or "custom")
 * AND has active targets configured for open/forecast months.
 */
export function isTargetBasedNbActiveForFy(activeYear) {
  const meta = activeYear?.nbToFindMeta;
  if (!meta || typeof meta !== "object") return false;
  const mode = String(meta.mode || "").trim().toLowerCase();
  return (
    (mode === "budget" || mode === "custom") &&
    meta.usesTargets !== false &&
    meta.hasActiveTargets === true
  );
}

/**
 * Resolves which KPI strip mode Performance FY should display:
 *   1. Completed past FY / Year 0 -> "fy_option1"
 *   2. Condition (a): Active target-based NB to find (budget or custom) -> "fy_option2"
 *   3. Condition (b): Current FY in final quarter (months 10–12) -> "fy_option1"
 *   4. Condition (c): Current FY in Q1–Q3 -> "fy_ytd_option1"
 *   5. Future FY without active targets -> "future_booked" (Option ii)
 */
export function resolvePerformanceFyKpiMode(activeYear, now = new Date(), activeYearIdx = -1) {
  const { phase, isFinalQuarter } = classifyPerformanceFyPhase(activeYear, now, activeYearIdx);
  if (phase === "past") return "fy_option1";
  if (isTargetBasedNbActiveForFy(activeYear)) return "fy_option2";
  if (phase === "current" && isFinalQuarter) return "fy_option1";
  if (phase === "current") return "fy_ytd_option1";
  return "future_booked";
}

function getPriorFyContext(years, activeYearIdx) {
  if (!Array.isArray(years) || activeYearIdx <= 0) return null;
  const priorYear = years[activeYearIdx - 1];
  if (!priorYear || !Array.isArray(priorYear.rows) || priorYear.rows.length === 0) return null;
  return {
    year: priorYear,
    label: priorYear.fyLabel || priorYear.name || "prior FY",
    rows: extractCoreRows(priorYear),
  };
}

/**
 * Computes the 4 Option 1 KPI cards for Performance YTD (also reused by Performance FY Condition c).
 */
export function computePerformanceYtdKpis({
  years = [],
  activeYearIdx = 0,
  endMonthIdx = null,
  data = null,
  keyData = null,
  thresholds = [],
  currencySymbol = "£",
  thousandsSeparator = ",",
  now = new Date(),
  forceNoFyPct = false,
} = {}) {
  const activeYear = years[activeYearIdx];
  if (!activeYear) return null;

  const headerMonths = Array.isArray(activeYear.headerMonths) ? activeYear.headerMonths : [];
  const maxMonths = headerMonths.length || 12;
  const rawEnd = endMonthIdx !== null && endMonthIdx !== undefined ? endMonthIdx : computeDefaultYtdMonthCount(activeYear, now);
  const count = Math.min(Math.max(1, Math.floor(rawEnd)), maxMonths);

  const fmtMoney = (v) => formatMoney(v, 0, currencySymbol, thousandsSeparator);
  const core = extractCoreRows(activeYear);
  const isIncomeMode = getIsIncomeMode(activeYear, core.totalRevRow, keyData, data);
  const revTermLower = isIncomeMode ? "income" : "revenue";
  const ovhTermLower = core.isNoGrossProfitMode ? "outgoings" : "overheads";

  const ytdRev = sumMonths(core.totalRevRow, 0, count, thousandsSeparator);
  const ytdGp = sumMonths(core.grossProfitRow, 0, count, thousandsSeparator);
  const ytdOvh = sumMonths(core.overheadsRow, 0, count, thousandsSeparator);
  const ytdOp = sumMonths(core.opProfitRow, 0, count, thousandsSeparator);

  const fyRev = sumMonths(core.totalRevRow, 0, maxMonths, thousandsSeparator);
  const hasRev = Math.abs(ytdRev) > 0.005;
  const ytdGpMargin = hasRev ? ytdGp / ytdRev : 0;
  const ytdOvhPct = hasRev ? ytdOvh / ytdRev : 0;
  const ytdOpMargin = hasRev ? ytdOp / ytdRev : 0;

  const firstLabel = headerMonths[0] || "M1";
  const lastLabel = headerMonths[count - 1] || `M${count}`;
  const periodBadge = count === 1 ? `YTD · ${firstLabel}` : `YTD · ${formatMonthRangeShort(firstLabel, lastLabel)}`;

  const { phase, isFinalQuarter } = classifyPerformanceFyPhase(activeYear, now, activeYearIdx);
  const isFyTotalMeaningful = !forceNoFyPct && (phase === "past" || isTargetBasedNbActiveForFy(activeYear) || isFinalQuarter);

  const priorCtx = getPriorFyContext(years, activeYearIdx);
  const priorLabel = priorCtx ? `prior YTD` : "";
  const priorRev = priorCtx ? sumMonths(priorCtx.rows.totalRevRow, 0, count, thousandsSeparator) : 0;
  const priorGp = priorCtx ? sumMonths(priorCtx.rows.grossProfitRow, 0, count, thousandsSeparator) : 0;
  const priorOvh = priorCtx ? sumMonths(priorCtx.rows.overheadsRow, 0, count, thousandsSeparator) : 0;
  const priorOp = priorCtx ? sumMonths(priorCtx.rows.opProfitRow, 0, count, thousandsSeparator) : 0;
  const priorGpMargin = priorRev > 0.005 ? priorGp / priorRev : 0;
  const priorOpMargin = priorRev > 0.005 ? priorOp / priorRev : 0;

  const effectiveThresholds = Array.isArray(thresholds) && thresholds.length > 0 ? thresholds : data?.thresholds || [];

  const revYoy = priorCtx ? formatYoySnippet(ytdRev, priorRev, priorLabel, fmtMoney) : "";
  const revSub = isFyTotalMeaningful && fyRev > 0.005
    ? joinParts([`${Math.round((ytdRev / fyRev) * 100)}% of FY`, revYoy])
    : joinParts([`Avg ${fmtMoney(ytdRev / count)} / mo`, revYoy]);

  const card1 = {
    key: "ytd_rev",
    title: `YTD ${revTermLower}`,
    periodBadge,
    value: fmtMoney(ytdRev),
    valueColor: "#0047AB",
    inlineSuffix: null,
    inlinePill: null,
    subtitle: revSub,
    subtitleTitle: revSub,
  };

  let card2;
  if (core.isNoGrossProfitMode) {
    const avgRev = ytdRev / count;
    const avgOp = ytdOp / count;
    const avgSubParts = [`Avg ${fmtMoney(avgOp)} / mo operating profit`];
    if (priorCtx && priorRev > 0.005) {
      avgSubParts.push(`Prior avg ${fmtMoney(priorRev / count)} / mo`);
    }
    const avgSub = joinParts(avgSubParts);
    card2 = {
      key: "ytd_monthly_avg",
      title: "Monthly average",
      periodBadge: `${count} ${count === 1 ? "month" : "months"}`,
      value: fmtMoney(avgRev),
      valueColor: "#0f172a",
      inlineSuffix: "/ mo",
      inlinePill: null,
      subtitle: avgSub,
      subtitleTitle: avgSub,
    };
  } else {
    const gpYoy = priorCtx ? formatYoySnippet(ytdGp, priorGp, priorLabel, fmtMoney) : "";
    const gpPp = priorCtx ? formatMarginPpSnippet(ytdGpMargin, priorGpMargin, ytdRev, priorRev, priorLabel) : "";
    const gpSub = joinParts([gpYoy, gpPp]) || `Avg ${fmtMoney(ytdGp / count)} / mo`;
    card2 = {
      key: "ytd_gp",
      title: "YTD gross profit",
      periodBadge,
      value: fmtMoney(ytdGp),
      valueColor: "#0f172a",
      inlineSuffix: null,
      inlinePill: hasRev
        ? makeRagPill(core.gpMarginRow?.label || "gross profit margin", ytdGpMargin, effectiveThresholds)
        : null,
      subtitle: gpSub,
      subtitleTitle: gpSub,
    };
  }

  const ovhYoy = priorCtx ? formatYoySnippet(ytdOvh, priorOvh, priorLabel, fmtMoney) : "";
  const ovhSub = joinParts([`Avg ${fmtMoney(ytdOvh / count)} / mo`, ovhYoy]);
  const card3 = {
    key: "ytd_ovh",
    title: `YTD ${ovhTermLower}`,
    periodBadge,
    value: fmtMoney(ytdOvh),
    valueColor: "#0f172a",
    inlineSuffix: null,
    inlinePill: hasRev
      ? makeRagPill(core.overheadsPctRow?.label || `${ovhTermLower} as %`, ytdOvhPct, effectiveThresholds)
      : null,
    subtitle: ovhSub,
    subtitleTitle: ovhSub,
  };

  const opYoy = priorCtx ? formatYoySnippet(ytdOp, priorOp, priorLabel, fmtMoney) : "";
  const opPp = priorCtx ? formatMarginPpSnippet(ytdOpMargin, priorOpMargin, ytdRev, priorRev, priorLabel) : "";
  const opSub = joinParts([opYoy, opPp]) || `Avg ${fmtMoney(ytdOp / count)} / mo`;
  const card4 = {
    key: "ytd_op",
    title: "YTD operating profit",
    periodBadge,
    value: fmtMoney(ytdOp),
    valueColor: getProfitValueColor(ytdOp),
    inlineSuffix: null,
    inlinePill: hasRev
      ? makeRagPill(core.opMarginRow?.label || "operating profit %", ytdOpMargin, effectiveThresholds)
      : null,
    subtitle: opSub,
    subtitleTitle: opSub,
  };

  return {
    mode: "ytd_option1",
    endMonthIdx: count,
    cutoffLabel: lastLabel,
    periodBadge,
    cards: [card1, card2, card3, card4],
  };
}

/**
 * Computes the conditional 4-card KPI strip for Performance FY.
 */
export function computePerformanceFyKpis({
  years = [],
  activeYearIdx = 0,
  data = null,
  keyData = null,
  thresholds = [],
  currencySymbol = "£",
  thousandsSeparator = ",",
  now = new Date(),
} = {}) {
  const activeYear = years[activeYearIdx];
  if (!activeYear) return null;

  const headerMonths = Array.isArray(activeYear.headerMonths) ? activeYear.headerMonths : [];
  const monthCount = headerMonths.length || 12;
  const statuses = activeYear.statusValues || activeYear.monthStatuses || [];
  const actualCount = statuses.filter(isActualStatus).length;
  const forecastCount = Math.max(0, monthCount - actualCount);
  const fyLabel = activeYear.fyLabel || activeYear.displayTitle || "FY";

  const fmtMoney = (v) => formatMoney(v, 0, currencySymbol, thousandsSeparator);
  const core = extractCoreRows(activeYear);
  const isIncomeMode = getIsIncomeMode(activeYear, core.totalRevRow, keyData, data);
  const revTermLower = isIncomeMode ? "income" : "revenue";
  const ovhTermLower = core.isNoGrossProfitMode ? "outgoings" : "overheads";
  const effectiveThresholds = Array.isArray(thresholds) && thresholds.length > 0 ? thresholds : data?.thresholds || [];

  const mode = resolvePerformanceFyKpiMode(activeYear, now, activeYearIdx);

  // Condition (c): Current FY Q1–Q3 without active targets -> YTD Option 1
  if (mode === "fy_ytd_option1") {
    const ytdCount = computeDefaultYtdMonthCount(activeYear, now);
    const ytdRes = computePerformanceYtdKpis({
      years,
      activeYearIdx,
      endMonthIdx: ytdCount,
      data,
      keyData,
      thresholds: effectiveThresholds,
      currencySymbol,
      thousandsSeparator,
      now,
      forceNoFyPct: true,
    });
    if (!ytdRes) return null;
    const monthWord = monthCount === 1 ? "month" : "months";
    return {
      mode,
      contextNote: `Showing year-to-date summary (${ytdRes.endMonthIdx} of ${monthCount} ${monthWord} through ${ytdRes.cutoffLabel}) while full-year bookings are still building.`,
      cards: ytdRes.cards,
    };
  }

  const fyRev = sumMonths(core.totalRevRow, 0, monthCount, thousandsSeparator);
  const fyCos = sumMonths(core.totalCosRow, 0, monthCount, thousandsSeparator);
  const fyGp = sumMonths(core.grossProfitRow, 0, monthCount, thousandsSeparator);
  const fyOvh = sumMonths(core.overheadsRow, 0, monthCount, thousandsSeparator);
  const fyOp = sumMonths(core.opProfitRow, 0, monthCount, thousandsSeparator);
  const hasRev = fyRev > 0.005;
  const fyGpMargin = hasRev ? fyGp / fyRev : 0;
  const fyOvhPct = hasRev ? fyOvh / fyRev : 0;
  const fyOpMargin = hasRev ? fyOp / fyRev : 0;

  const priorCtx = getPriorFyContext(years, activeYearIdx);
  const priorLabel = priorCtx ? priorCtx.label : "";
  const priorRev = priorCtx ? sumMonths(priorCtx.rows.totalRevRow, 0, monthCount, thousandsSeparator) : 0;
  const priorGp = priorCtx ? sumMonths(priorCtx.rows.grossProfitRow, 0, monthCount, thousandsSeparator) : 0;
  const priorOvh = priorCtx ? sumMonths(priorCtx.rows.overheadsRow, 0, monthCount, thousandsSeparator) : 0;
  const priorOp = priorCtx ? sumMonths(priorCtx.rows.opProfitRow, 0, monthCount, thousandsSeparator) : 0;
  const priorGpMargin = priorRev > 0.005 ? priorGp / priorRev : 0;
  const priorOpMargin = priorRev > 0.005 ? priorOp / priorRev : 0;

  // Option ii: Future FY without active targets -> Booked so far
  if (mode === "future_booked") {
    let confirmedTotal = 0;
    let pipelineTotal = 0;
    let confirmedMonthsCount = 0;
    for (let m = 0; m < monthCount; m++) {
      const cVal = getMonthMath(core.confirmedRow, m, thousandsSeparator);
      const pVal = getMonthMath(core.pipelineRow, m, thousandsSeparator);
      confirmedTotal += cVal;
      pipelineTotal += pVal;
      if (cVal > 0.005) confirmedMonthsCount++;
    }
    const bookedTotal = confirmedTotal + pipelineTotal;
    const forecastCosts = core.isNoGrossProfitMode
      ? fyOvh
      : core.totalCosRow
        ? fyCos + fyOvh
        : Math.max(0, fyRev - fyOp);
    const coverPct = forecastCosts > 0.005 ? Math.round((bookedTotal / forecastCosts) * 100) : 0;
    const breakEvenGap = Math.max(0, forecastCosts - bookedTotal);

    const confSub = confirmedMonthsCount > 0
      ? joinParts([`${confirmedMonthsCount} of ${monthCount} months with bookings`, `Avg ${fmtMoney(confirmedTotal / monthCount)} / mo`])
      : `No confirmed ${revTermLower} booked yet`;

    const pipeSub = `${fmtMoney(bookedTotal)} confirmed & pipeline combined`;

    const costsSub = core.isNoGrossProfitMode
      ? `Avg ${fmtMoney(forecastCosts / monthCount)} / mo outgoings`
      : `${fmtMoney(fyCos)} costs of sale · ${fmtMoney(fyOvh)} overheads`;

    let coverSub;
    let coverColor = "#0f172a";
    let coverBorder;
    if (forecastCosts <= 0.005) {
      coverSub = "No forecast costs scheduled yet";
      coverColor = "#64748b";
    } else if (breakEvenGap <= 0.005) {
      coverSub = `${fmtMoney(bookedTotal - forecastCosts)} above break-even`;
      coverColor = "#15803d";
    } else {
      coverSub = `${fmtMoney(breakEvenGap)} more needed to break even`;
      if (coverPct < 50) {
        coverColor = "#b45309";
        coverBorder = "#fde68a";
      }
    }

    return {
      mode,
      contextNote: `Showing forward bookings for ${fyLabel} (no full-year ${revTermLower} target set).`,
      cards: [
        {
          key: "future_confirmed",
          title: `Confirmed ${revTermLower}`,
          periodBadge: fyLabel,
          value: fmtMoney(confirmedTotal),
          valueColor: "#0047AB",
          inlineSuffix: null,
          inlinePill: null,
          subtitle: confSub,
          subtitleTitle: confSub,
        },
        {
          key: "future_pipeline",
          title: "Weighted pipeline",
          periodBadge: fyLabel,
          value: fmtMoney(pipelineTotal),
          valueColor: "#0369a1",
          inlineSuffix: null,
          inlinePill: null,
          subtitle: pipeSub,
          subtitleTitle: pipeSub,
        },
        {
          key: "future_costs",
          title: "Forecast costs",
          periodBadge: fyLabel,
          value: fmtMoney(forecastCosts),
          valueColor: "#0f172a",
          inlineSuffix: null,
          inlinePill: null,
          subtitle: costsSub,
          subtitleTitle: costsSub,
        },
        {
          key: "future_cover",
          title: "Cost cover",
          periodBadge: fyLabel,
          value: forecastCosts > 0.005 ? `${coverPct}%` : "—",
          valueColor: coverColor,
          inlineSuffix: forecastCosts > 0.005 ? "of forecast costs" : null,
          inlinePill: null,
          subtitle: coverSub,
          subtitleTitle: coverSub,
          borderColor: coverBorder,
        },
      ],
    };
  }

  // Condition (a): Target-based NB to find (budget or custom) -> Option 2
  if (mode === "fy_option2") {
    const showNb = hasNBToFindInPerformance(data) !== false;
    let securedAmount = 0;
    let pipelineAmount = 0;
    let nbAmount = 0;
    let actualOp = 0;
    let forecastOp = 0;

    for (let m = 0; m < monthCount; m++) {
      const isAct = isActualStatus(statuses[m]);
      const opM = getMonthMath(core.opProfitRow, m, thousandsSeparator);
      if (isAct) {
        securedAmount += getMonthMath(core.totalRevRow, m, thousandsSeparator);
        actualOp += opM;
      } else {
        securedAmount += getMonthMath(core.confirmedRow, m, thousandsSeparator);
        pipelineAmount += getMonthMath(core.pipelineRow, m, thousandsSeparator);
        nbAmount += showNb ? getMonthMath(core.nbRow, m, thousandsSeparator) : 0;
        forecastOp += opM;
      }
    }

    const securedPct = hasRev ? Math.min(100, Math.max(0, Math.round((securedAmount / fyRev) * 100))) : 0;
    const targetModeLabel = activeYear?.nbToFindMeta?.mode === "budget" ? "budget" : "custom";
    const securedSub =
      nbAmount <= 0.005
        ? pipelineAmount > 0.005
          ? `${fmtMoney(pipelineAmount)} pipeline · target met`
          : "Fully secured"
        : joinParts([
            `${fmtMoney(pipelineAmount)} pipeline`,
            showNb ? `${fmtMoney(nbAmount)} to find` : "",
          ]);

    const revYoy = priorCtx ? formatYoySnippet(fyRev, priorRev, priorLabel, fmtMoney) : "";
    const revSub = joinParts([revYoy, `Avg ${fmtMoney(fyRev / monthCount)} / mo`]);

    let card3;
    if (core.isNoGrossProfitMode) {
      const ovhYoy = priorCtx ? formatYoySnippet(fyOvh, priorOvh, priorLabel, fmtMoney) : "";
      const ovhSub = joinParts([`Avg ${fmtMoney(fyOvh / monthCount)} / mo`, ovhYoy]);
      card3 = {
        key: "fy2_outgoings",
        title: "Total outgoings",
        periodBadge: fyLabel,
        value: fmtMoney(fyOvh),
        valueColor: "#0f172a",
        inlineSuffix: null,
        inlinePill: hasRev
          ? makeRagPill(core.overheadsPctRow?.label || "outgoings as %", fyOvhPct, effectiveThresholds)
          : null,
        subtitle: ovhSub,
        subtitleTitle: ovhSub,
      };
    } else {
      const gpSub = `Overheads ${Math.round(fyOvhPct * 100)}% of ${revTermLower} (${fmtMoney(fyOvh)})`;
      card3 = {
        key: "fy2_gp",
        title: "Gross profit",
        periodBadge: fyLabel,
        value: fmtMoney(fyGp),
        valueColor: "#0f172a",
        inlineSuffix: null,
        inlinePill: hasRev
          ? makeRagPill(core.gpMarginRow?.label || "gross profit margin", fyGpMargin, effectiveThresholds)
          : null,
        subtitle: gpSub,
        subtitleTitle: gpSub,
      };
    }

    let opSub;
    if (actualCount > 0 && forecastCount > 0) {
      opSub = `${fmtMoney(actualOp)} actual (${actualCount} mo) · ${fmtMoney(forecastOp)} forecast (${forecastCount} mo)`;
    } else {
      const opYoy = priorCtx ? formatYoySnippet(fyOp, priorOp, priorLabel, fmtMoney) : "";
      const opPp = priorCtx ? formatMarginPpSnippet(fyOpMargin, priorOpMargin, fyRev, priorRev, priorLabel) : "";
      opSub = joinParts([opYoy, opPp]) || `Avg ${fmtMoney(fyOp / monthCount)} / mo`;
    }

    return {
      mode,
      contextNote: null,
      cards: [
        {
          key: "fy2_rev",
          title: `Total ${revTermLower}`,
          periodBadge: fyLabel,
          value: fmtMoney(fyRev),
          valueColor: "#0047AB",
          inlineSuffix: null,
          inlinePill: null,
          subtitle: revSub,
          subtitleTitle: revSub,
        },
        {
          key: "fy2_secured",
          title: `${isIncomeMode ? "Income" : "Revenue"} secured`,
          periodBadge: `Target: ${targetModeLabel}`,
          value: `${securedPct}%`,
          valueColor: securedPct >= 100 ? "#15803d" : "#0369a1",
          inlineSuffix: fmtMoney(securedAmount),
          inlinePill: null,
          subtitle: securedSub,
          subtitleTitle: securedSub,
        },
        card3,
        {
          key: "fy2_op",
          title: "Operating profit",
          periodBadge: fyLabel,
          value: fmtMoney(fyOp),
          valueColor: getProfitValueColor(fyOp),
          inlineSuffix: null,
          inlinePill: hasRev
            ? makeRagPill(core.opMarginRow?.label || "operating profit %", fyOpMargin, effectiveThresholds)
            : null,
          subtitle: opSub,
          subtitleTitle: opSub,
        },
      ],
    };
  }

  // Full-FY Option 1: Completed past FY / Year 0 / Current FY Q4
  const revYoy = priorCtx ? formatYoySnippet(fyRev, priorRev, priorLabel, fmtMoney) : "";
  const revSub = joinParts([revYoy, `Avg ${fmtMoney(fyRev / monthCount)} / mo`]);

  let card2;
  if (core.isNoGrossProfitMode) {
    const avgRev = fyRev / monthCount;
    const avgOp = fyOp / monthCount;
    const avgSubParts = [`Avg ${fmtMoney(avgOp)} / mo operating profit`];
    if (priorCtx && priorRev > 0.005) {
      avgSubParts.push(`Prior avg ${fmtMoney(priorRev / monthCount)} / mo`);
    }
    const avgSub = joinParts(avgSubParts);
    card2 = {
      key: "fy1_monthly_avg",
      title: "Monthly average",
      periodBadge: `${monthCount} months`,
      value: fmtMoney(avgRev),
      valueColor: "#0f172a",
      inlineSuffix: "/ mo",
      inlinePill: null,
      subtitle: avgSub,
      subtitleTitle: avgSub,
    };
  } else {
    const gpYoy = priorCtx ? formatYoySnippet(fyGp, priorGp, priorLabel, fmtMoney) : "";
    const gpPp = priorCtx ? formatMarginPpSnippet(fyGpMargin, priorGpMargin, fyRev, priorRev, priorLabel) : "";
    const gpSub = joinParts([gpYoy, gpPp]) || `Avg ${fmtMoney(fyGp / monthCount)} / mo`;
    card2 = {
      key: "fy1_gp",
      title: "Gross profit",
      periodBadge: fyLabel,
      value: fmtMoney(fyGp),
      valueColor: "#0f172a",
      inlineSuffix: null,
      inlinePill: hasRev
        ? makeRagPill(core.gpMarginRow?.label || "gross profit margin", fyGpMargin, effectiveThresholds)
        : null,
      subtitle: gpSub,
      subtitleTitle: gpSub,
    };
  }

  const ovhYoy = priorCtx ? formatYoySnippet(fyOvh, priorOvh, priorLabel, fmtMoney) : "";
  const ovhSub = joinParts([`Avg ${fmtMoney(fyOvh / monthCount)} / mo`, ovhYoy]);
  const opYoy = priorCtx ? formatYoySnippet(fyOp, priorOp, priorLabel, fmtMoney) : "";
  const opPp = priorCtx ? formatMarginPpSnippet(fyOpMargin, priorOpMargin, fyRev, priorRev, priorLabel) : "";
  const opSub =
    joinParts([opYoy, opPp]) ||
    (forecastCount > 0 && actualCount > 0
      ? `${actualCount} mo actual · ${forecastCount} mo forecast`
      : `Avg ${fmtMoney(fyOp / monthCount)} / mo`);

  return {
    mode: "fy_option1",
    contextNote: null,
    cards: [
      {
        key: "fy1_rev",
        title: `Total ${revTermLower}`,
        periodBadge: fyLabel,
        value: fmtMoney(fyRev),
        valueColor: "#0047AB",
        inlineSuffix: null,
        inlinePill: null,
        subtitle: revSub,
        subtitleTitle: revSub,
      },
      card2,
      {
        key: "fy1_ovh",
        title: `Total ${ovhTermLower}`,
        periodBadge: fyLabel,
        value: fmtMoney(fyOvh),
        valueColor: "#0f172a",
        inlineSuffix: null,
        inlinePill: hasRev
          ? makeRagPill(core.overheadsPctRow?.label || `${ovhTermLower} as %`, fyOvhPct, effectiveThresholds)
          : null,
        subtitle: ovhSub,
        subtitleTitle: ovhSub,
      },
      {
        key: "fy1_op",
        title: "Operating profit",
        periodBadge: fyLabel,
        value: fmtMoney(fyOp),
        valueColor: getProfitValueColor(fyOp),
        inlineSuffix: null,
        inlinePill: hasRev
          ? makeRagPill(core.opMarginRow?.label || "operating profit %", fyOpMargin, effectiveThresholds)
          : null,
        subtitle: opSub,
        subtitleTitle: opSub,
      },
    ],
  };
}
