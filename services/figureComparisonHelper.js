/**
 * figureComparisonHelper.js
 * Pure deterministic comparison, snapshot, preset, and rule-based explanation engine
 * for Pulse Portal tables (Performance, Cashflow, Budget, and Scenarios).
 */

import {
  parseMoney,
  formatMoney as universalFormatMoney,
  buildDeepDiveData,
  buildBudgetDeepDiveData,
  getDeepDiveType,
  DeepDiveEngine,
  isNBToFindLabel,
} from "./deepDiveHelper.js";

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

const SENSITIVE_PAYROLL_METRICS = new Set([
  "staff_del",
  "staff_non_del",
  "dividends",
  "total_cos",
  "total_overheads",
  "staff_ratio",
  "cash_salaries",
  "cash_dividends",
  "cash_net",
  "cash_closing",
]);

const COST_SUBLINE_MASKED_FOR_SENIOR = new Set([
  "total_cos",
  "total_overheads",
]);

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

function normEntityName(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/^\d+\s*[-–]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function parsePeriodSortTimestamp(periodLabel) {
  const s = String(periodLabel || "").trim();
  if (!s) return null;
  const mMatch = s.match(/\b([a-zA-Z]{3})[\s\-](\d{2,4})\b/);
  if (mMatch) {
    const mon = MONTHS_MAP[mMatch[1].toLowerCase()];
    let yr = parseInt(mMatch[2], 10);
    if (yr < 100) yr += 2000;
    if (mon !== undefined && Number.isFinite(yr)) {
      return Date.UTC(yr, mon, 1);
    }
  }
  const d = DeepDiveEngine.parseHeaderDate(s);
  return d ? d.getTime() : null;
}

/**
 * Maps any Portal display label or internal identifier into a canonical semantic metric descriptor.
 */
export function normalizeComparisonMetric(label, options = {}) {
  const {
    explicitMetricKey = "",
    ddType = "",
    isCash = false,
    isExpandedSub = false,
    parentMetricKey = "",
  } = options;

  const clean = normText(label);
  if (isExpandedSub && parentMetricKey) {
    return {
      metricKey: `sub::${parentMetricKey}::${normEntityName(label)}`,
      metricLabel: String(label || "Sub-item").trim(),
      valueKind: "currency",
      aggregationKind: "flow",
      polarity:
        parentMetricKey.startsWith("cash_") &&
        ["cash_salaries", "cash_dividends", "cash_contractors", "cash_dir_costs", "cash_outgoings", "cash_taxes", "cash_non_op_exp"].includes(parentMetricKey)
          ? "cash_outflow_negative"
          : ["staff_del", "dir_costs", "exp_del", "total_cos", "staff_non_del", "exp_non_del", "dividends", "total_overheads"].includes(parentMetricKey)
            ? "cost_positive"
            : "favorable_up",
      containsSensitivePayroll: SENSITIVE_PAYROLL_METRICS.has(parentMetricKey),
      ddType: ddType || null,
    };
  }

  const fromExplicit = () => {
    switch (explicitMetricKey) {
      case "conf":
      case "confirmed_revenue":
      case "confirmed_income":
        return "confirmed_revenue";
      case "pipe":
      case "pipeline_revenue":
      case "pipeline_income":
        return "pipeline_revenue";
      case "nb":
      case "nb_to_find_revenue":
      case "nb_to_find_income":
        return "nb_to_find";
      case "totalRev":
      case "total_revenue":
      case "total_income":
        return "total_revenue";
      case "staffDel":
      case "staff_costs_delivery":
        return "staff_del";
      case "dirCosts":
      case "direct_costs_cos":
        return "dir_costs";
      case "expDel":
      case "other_expenses_delivery":
        return "exp_del";
      case "totalCoS":
      case "totalCos":
      case "total_cos":
        return "total_cos";
      case "gp":
      case "grossProfit":
      case "gross_profit":
        return "gross_profit";
      case "gpMargin":
      case "gp_margin":
        return "gp_margin";
      case "staffNonDel":
      case "staff_costs_non_delivery":
        return "staff_non_del";
      case "expNonDel":
      case "other_expenses_non_delivery":
        return "exp_non_del";
      case "dividends":
        return "dividends";
      case "totalOverheads":
      case "total_overheads":
        return "total_overheads";
      case "overheadsPct":
      case "overheads_pct":
        return "overheads_pct";
      case "opProfit":
      case "operating_profit":
        return "op_profit";
      case "opProfitPct":
      case "opMargin":
      case "op_margin":
        return "op_margin";
      case "staffToIncPct":
      case "staffRatio":
      case "staff_ratio":
        return "staff_ratio";
      default:
        return "";
    }
  };

  let metricKey = fromExplicit();

  if (!metricKey && isCash) {
    if (clean === "opening balance") metricKey = "cash_opening";
    else if (clean === "net cash movement") metricKey = "cash_net";
    else if (clean === "closing balance" || clean.includes("scenario closing") || clean.includes("baseline closing")) metricKey = "cash_closing";
    else if (clean.includes("confirmed cash incoming") || ddType === "cashConfInflow") metricKey = "cash_conf_in";
    else if (clean.includes("pipeline cash incoming") || ddType === "cashPipeInflow") metricKey = "cash_pipe_in";
    else if (clean === "salaries" || ddType === "cashSalaries") metricKey = "cash_salaries";
    else if (clean === "dividends as salary" || ddType === "cashDividends") metricKey = "cash_dividends";
    else if (clean === "contractors" || ddType === "conCash_excl" || ddType === "cashContractors") metricKey = "cash_contractors";
    else if (clean.includes("direct cost") || clean.includes("pass-through") || ddType === "dirCash_excl" || ddType === "cashDirCosts") metricKey = "cash_dir_costs";
    else if (clean === "other expenses" || ddType === "cashOutgoings") metricKey = "cash_outgoings";
    else if (clean === "tax payments" || ddType === "cashTaxes") metricKey = "cash_taxes";
    else if (clean === "non-operating income" || ddType === "nonOpIncCash") metricKey = "cash_non_op_inc";
    else if (clean === "non-operating expenses" || ddType === "nonOpExpCash") metricKey = "cash_non_op_exp";
    else if (clean === "other cash movements" || ddType === "otherMoveCash") metricKey = "cash_other";
    else if (clean.includes("rev cash delta")) metricKey = "cash_rev_delta";
    else if (clean.includes("staff & exp delta")) metricKey = "cash_cost_delta";
    else if (clean.includes("tax & vat delta")) metricKey = "cash_tax_delta";
  }

  if (!metricKey) {
    if (clean.includes("confirmed revenue") || clean.includes("confirmed income")) metricKey = "confirmed_revenue";
    else if (clean.includes("pipeline revenue") || clean.includes("pipeline income")) metricKey = "pipeline_revenue";
    else if (isNBToFindLabel(clean)) metricKey = "nb_to_find";
    else if (clean === "total revenue" || clean === "total income" || clean === "total turnover" || clean === "revenue" || clean === "income") {
      metricKey = "total_revenue";
    } else if (clean.includes("staff costs - delivery") || clean.includes("delivery staff")) metricKey = "staff_del";
    else if (clean.includes("direct cost") || clean.includes("pass-through cost")) metricKey = "dir_costs";
    else if (clean.includes("other expenses - delivery") || clean.includes("delivery expenses")) metricKey = "exp_del";
    else if (clean.includes("total costs of sale") || clean.includes("total cost of sales")) metricKey = "total_cos";
    else if (clean === "gross profit") metricKey = "gross_profit";
    else if (clean.includes("gross profit margin") || clean.includes("gross profit %")) metricKey = "gp_margin";
    else if (clean.includes("staff costs - non-delivery") || clean.includes("non-delivery staff") || clean === "staff costs") metricKey = "staff_non_del";
    else if (clean.includes("other expenses - non-delivery") || clean.includes("non-delivery expenses") || clean === "other expenses") metricKey = "exp_non_del";
    else if (clean.includes("dividends")) metricKey = "dividends";
    else if (clean.includes("total overheads") || clean.includes("total outgoings") || clean === "overheads") metricKey = "total_overheads";
    else if (clean.includes("overheads as %") || clean.includes("overheads %")) metricKey = "overheads_pct";
    else if (clean === "operating profit") metricKey = "op_profit";
    else if (clean.includes("operating profit %") || clean.includes("operating profit margin")) metricKey = "op_margin";
    else if (clean.includes("staff costs to") || clean.includes("staff ratio")) metricKey = "staff_ratio";
    else metricKey = clean.replace(/[^a-z0-9]+/g, "_") || "metric";
  }

  const isPercent =
    metricKey === "gp_margin" ||
    metricKey === "overheads_pct" ||
    metricKey === "op_margin" ||
    metricKey === "staff_ratio" ||
    clean.includes("%") ||
    clean.includes("margin") ||
    clean.includes("ratio");

  const isPointInTime = metricKey === "cash_opening" || metricKey === "cash_closing";

  let polarity = "favorable_up";
  if (
    [
      "staff_del",
      "dir_costs",
      "exp_del",
      "total_cos",
      "staff_non_del",
      "exp_non_del",
      "dividends",
      "total_overheads",
      "overheads_pct",
      "staff_ratio",
    ].includes(metricKey)
  ) {
    polarity = "cost_positive";
  } else if (
    [
      "cash_salaries",
      "cash_dividends",
      "cash_contractors",
      "cash_dir_costs",
      "cash_outgoings",
      "cash_taxes",
      "cash_non_op_exp",
    ].includes(metricKey)
  ) {
    polarity = "cash_outflow_negative";
  }

  return {
    metricKey,
    metricLabel: String(label || "Metric").trim(),
    valueKind: isPercent ? "percent" : "currency",
    aggregationKind: isPercent ? "ratio" : isPointInTime ? "point_in_time" : "flow",
    polarity,
    containsSensitivePayroll: SENSITIVE_PAYROLL_METRICS.has(metricKey),
    ddType: ddType || getDeepDiveType(label) || null,
  };
}

/**
 * Normalizes a percent value into percentage points (e.g., 54.2 for 54.2%).
 */
export function normalizePercentPoints(rawVal, displayVal = "") {
  const disp = String(displayVal || "").trim();
  if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
    if (disp.includes("%")) {
      const dispNum = parseFloat(disp.replace(/[%,\s]/g, ""));
      if (Number.isFinite(dispNum) && Math.abs(rawVal) <= 2 && Math.abs(dispNum) > 2) {
        return round2(rawVal * 100);
      }
      if (Number.isFinite(dispNum) && Math.abs(rawVal * 100 - dispNum) < Math.abs(rawVal - dispNum)) {
        return round2(rawVal * 100);
      }
    }
    return Math.abs(rawVal) <= 1.5 && !disp ? round2(rawVal * 100) : round2(rawVal);
  }
  const parsed = parseFloat(String(rawVal || disp).replace(/[%,\s]/g, ""));
  return Number.isFinite(parsed) ? round2(parsed) : 0;
}

export function formatComparisonValue(val, valueKind, currencySymbol = "£", thousandsSeparator = ",", decimals = 0) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  if (valueKind === "percent") {
    const abs = Math.abs(Number(val));
    const hasFraction = Math.abs(abs - Math.round(abs)) >= 0.05;
    return `${Number(val).toFixed(hasFraction ? 1 : 0)}%`;
  }
  return universalFormatMoney(Number(val), decimals, currencySymbol, thousandsSeparator);
}

/**
 * Extracts flattened entity items from a DeepDivePopover payload (items + sections).
 */
export function extractEntitiesFromDeepDive(ddData, defaultSectionTitle = "") {
  if (!ddData) return [];
  const out = [];
  const pushItem = (it, sectionTitle = "") => {
    if (!it) return;
    const rawName = String(it.name || it.supplier || it.title || "").trim();
    if (!rawName) return;
    const amt = Number(it.amount);
    if (!Number.isFinite(amt) || Math.abs(amt) < 0.005) return;
    const secNorm = normEntityName(sectionTitle);
    const nameNorm = normEntityName(rawName);
    const clientPart = it.client ? `::${normEntityName(it.client)}` : "";
    out.push({
      entityKey: `${secNorm}::${nameNorm}${clientPart}`,
      name: rawName,
      client: it.client ? String(it.client).trim() : "",
      subLabel: it.role ? String(it.role).trim() : it.payDateStr ? String(it.payDateStr).trim() : "",
      sectionTitle: sectionTitle || defaultSectionTitle || "",
      amount: round2(amt),
      detail: it.detail ? String(it.detail).trim() : it.desc ? String(it.desc).trim() : "",
    });
  };

  if (Array.isArray(ddData.sections) && ddData.sections.length > 0) {
    ddData.sections.forEach((sec) => {
      if (!sec) return;
      const secTitle = String(sec.title || "").trim();
      if (secTitle.toLowerCase() === "monthly breakdown") return;
      if (Array.isArray(sec.items) && sec.items.length > 0) {
        sec.items.forEach((it) => pushItem(it, secTitle));
      } else if (Math.abs(Number(sec.amount) || 0) >= 0.005) {
        pushItem({ name: secTitle, amount: sec.amount }, secTitle);
      }
    });
  } else if (Array.isArray(ddData.items)) {
    ddData.items.forEach((it) => pushItem(it, defaultSectionTitle));
  }

  return out;
}

/**
 * Builds constituent DeepDivePopover data (`sections` + `items`) for composite P&L, Budget,
 * and Cashflow summary rows so users can click major lines directly.
 */
export function buildCompositeRowDeepDiveData({
  metricKey,
  rowLabel,
  periodLabel,
  cellVal,
  subLines = [],
  keyData = null,
  budgetBreakdown = null,
  yearIndex = 1,
  monthIndex = 0,
  targetDate = null,
  aggregateCount = 1,
  isIncomeMode = false,
  isSenior = false,
  isBudget = false,
  isScenarioView = false,
  scenariosConfig = null,
  monthlyItems = null,
}) {
  const safeSubLines = Array.isArray(subLines) ? subLines : [];
  const sections = [];

  const isSensitiveCostComposite = isSenior && COST_SUBLINE_MASKED_FOR_SENIOR.has(metricKey);
  const isSensitiveProfitComposite = isSenior && (metricKey === "gross_profit" || metricKey === "op_profit");

  if (!isSensitiveCostComposite) {
    for (const sl of safeSubLines) {
      if (!sl || Math.abs(Number(sl.amount) || 0) < 0.005) continue;
      // Under Senior restriction, Gross profit / Operating profit only show top-level visible sub-lines
      // (Total revenue, Total costs of sale, Total overheads) without deeper cost drill-down.
      if (isSensitiveProfitComposite) {
        sections.push({
          key: sl.key || sl.label,
          title: sl.label,
          amount: round2(sl.amount),
          isAccordion: false,
        });
        continue;
      }

      const slDdType = sl.ddType || getDeepDiveType(sl.label);
      let childItems = [];
      if (isBudget && budgetBreakdown && (slDdType === "staffDel" || slDdType === "staffNonDel" || slDdType === "expDel" || slDdType === "expNonDel")) {
        const bdd = buildBudgetDeepDiveData({
          ddType: slDdType,
          periodLabel,
          yearIndex,
          monthIndex,
          cellValue: Math.abs(sl.amount),
          breakdown: budgetBreakdown,
          isRestricted: Boolean(isSenior),
        });
        if (bdd) {
          childItems = extractEntitiesFromDeepDive(bdd, sl.label);
        }
      } else if (!isBudget && keyData && yearIndex !== 0 && slDdType) {
        const dd = buildDeepDiveData({
          ddType: slDdType,
          periodLabel,
          monthIndex,
          cellValue: Math.abs(sl.amount),
          yearIndex,
          targetDate,
          aggregateCount,
          keyData,
          isIncomeMode,
          isRestricted: Boolean(isSenior),
          isScenarioView,
          scenariosConfig,
        });
        childItems = extractEntitiesFromDeepDive(dd, sl.label);
        if (sl.sign === -1) {
          childItems = childItems.map((it) => ({ ...it, amount: -Math.abs(it.amount) }));
        }
      }

      sections.push({
        key: sl.key || sl.label,
        title: sl.label,
        amount: round2(sl.amount),
        isAccordion: childItems.length > 0,
        items: childItems,
      });
    }
  }

  if (Array.isArray(monthlyItems) && monthlyItems.length > 0) {
    sections.push({
      key: "monthly_breakdown",
      title: "Monthly breakdown",
      amount: round2(parseMoney(cellVal)),
      isAccordion: true,
      items: monthlyItems,
    });
  }

  return {
    title: rowLabel,
    period: periodLabel,
    total: cellVal,
    items: [],
    sections: sections.length > 0 ? sections : null,
  };
}

function resolvePeriodStatus(rawStatus, sourceType) {
  if (sourceType === "budget" || sourceType === "budget_variance_budget") return "budget";
  const s = String(rawStatus || "").trim().toLowerCase();
  if (s === "actual") return "actual";
  if (s === "mixed") return "mixed";
  if (sourceType === "scenario") return "scenario";
  return "forecast";
}

function buildCompositeSubLinesFromDataset({
  metricKey,
  rows = [],
  readRowValue,
  isSenior = false,
  isIncomeMode = false,
}) {
  if (!Array.isArray(rows) || rows.length === 0 || typeof readRowValue !== "function") return [];

  const findByMetric = (targetKey) =>
    rows.find((r) => {
      const lbl = String(r?.label || "").trim();
      if (!lbl || lbl.toLowerCase() === "hide") return false;
      return normalizeComparisonMetric(lbl, { explicitMetricKey: r.metricKey }).metricKey === targetKey;
    });

  const pushIfRow = (arr, targetKey, sign = 1, prefix = "") => {
    const r = findByMetric(targetKey);
    if (!r) return;
    const val = readRowValue(r);
    if (!Number.isFinite(val) || Math.abs(val) < 0.005) return;
    const ddType = r.ddType || getDeepDiveType(r.label);
    arr.push({
      key: targetKey,
      label: prefix ? `${prefix}${r.label}` : r.label,
      amount: round2(val * sign),
      sign,
      ddType,
    });
  };

  const out = [];
  if (metricKey === "total_revenue") {
    pushIfRow(out, "confirmed_revenue", 1);
    pushIfRow(out, "pipeline_revenue", 1);
    pushIfRow(out, "nb_to_find", 1);
  } else if (metricKey === "total_cos") {
    if (isSenior) return [];
    pushIfRow(out, "staff_del", 1);
    pushIfRow(out, "dir_costs", 1);
    pushIfRow(out, "exp_del", 1);
  } else if (metricKey === "gross_profit") {
    pushIfRow(out, "total_revenue", 1);
    pushIfRow(out, "total_cos", -1, "Less: ");
  } else if (metricKey === "total_overheads") {
    if (isSenior) return [];
    pushIfRow(out, "staff_non_del", 1);
    pushIfRow(out, "exp_non_del", 1);
    pushIfRow(out, "dividends", 1);
  } else if (metricKey === "op_profit") {
    const hasGp = Boolean(findByMetric("gross_profit"));
    if (hasGp) {
      pushIfRow(out, "gross_profit", 1);
      pushIfRow(out, "total_overheads", -1, "Less: ");
    } else {
      pushIfRow(out, "total_revenue", 1);
      pushIfRow(out, "total_overheads", -1, "Less: ");
    }
  } else if (metricKey === "gp_margin" || metricKey === "op_margin" || metricKey === "overheads_pct" || metricKey === "staff_ratio") {
    // Margin rows return empty subLines; numerator/denominator handled directly.
    return [];
  } else if (isIncomeMode && metricKey === "confirmed_revenue") {
    return [];
  }
  return out;
}

/**
 * Creates a self-contained FigureSnapshot suitable for cross-view pinning and comparison.
 */
export function createFigureSnapshot({
  sourceType,
  sourceBadge,
  scenarioKey = "base",
  scenarioName = "",
  label,
  explicitMetricKey = "",
  ddType = "",
  isCash = false,
  isExpandedSub = false,
  parentMetricKey = "",
  fyLabel = "",
  periodLabel = "",
  periodKey = "",
  rawValue = 0,
  displayValue = "",
  periodStatus = "",
  yearIdx = null,
  monthIdx = null,
  spanCount = 1,
  currencySymbol = "£",
  thousandsSeparator = ",",
  isSenior = false,
  isIncomeMode = false,
  subLines = null,
  entities = null,
  numeratorVal = null,
  denominatorVal = null,
  deepDiveData = null,
  rehydrateSpec = null,
  rowsForComposite = null,
  readCompositeRowValue = null,
  keyData = null,
  budgetBreakdown = null,
  targetDate = null,
  isScenarioView = false,
  scenariosConfig = null,
}) {
  const norm = normalizeComparisonMetric(label, {
    explicitMetricKey,
    ddType,
    isCash,
    isExpandedSub,
    parentMetricKey,
  });

  const numericRaw =
    norm.valueKind === "percent"
      ? normalizePercentPoints(rawValue, displayValue)
      : round2(typeof rawValue === "number" ? rawValue : parseMoney(rawValue, thousandsSeparator));

  const resolvedDisplay =
    displayValue ||
    formatComparisonValue(numericRaw, norm.valueKind, currencySymbol, thousandsSeparator);

  const resolvedSourceBadge =
    sourceBadge ||
    (sourceType === "budget" || sourceType === "budget_variance_budget"
      ? "Budget"
      : sourceType === "scenario"
        ? scenarioName
          ? `Scenario: ${scenarioName}`
          : "Scenario"
        : sourceType === "cash_excl"
          ? "Cashflow (excl. pipeline)"
          : sourceType === "cash_incl"
            ? "Cashflow (incl. pipeline)"
            : sourceType === "performance_ytd"
              ? "YTD"
              : "Performance");

  let resolvedSubLines = Array.isArray(subLines) ? subLines : [];
  if (
    resolvedSubLines.length === 0 &&
    Array.isArray(rowsForComposite) &&
    typeof readCompositeRowValue === "function"
  ) {
    resolvedSubLines = buildCompositeSubLinesFromDataset({
      metricKey: norm.metricKey,
      rows: rowsForComposite,
      readRowValue: readCompositeRowValue,
      isSenior,
      isIncomeMode,
    });
  }

  // Respect Senior restriction on composite cost lines
  if (isSenior && COST_SUBLINE_MASKED_FOR_SENIOR.has(norm.metricKey)) {
    resolvedSubLines = [];
  }

  let resolvedEntities = Array.isArray(entities) ? entities : [];

  if (resolvedEntities.length === 0 && deepDiveData) {
    if (isSenior && norm.containsSensitivePayroll) {
      resolvedEntities = [];
    } else {
      resolvedEntities = extractEntitiesFromDeepDive(deepDiveData, norm.metricLabel);
    }
  }

  if (resolvedEntities.length === 0 && !isExpandedSub) {
    const isBudgetSource = sourceType === "budget" || sourceType === "budget_variance_budget";
    if (
      !isSenior ||
      (!norm.containsSensitivePayroll && norm.metricKey !== "gross_profit" && norm.metricKey !== "op_profit")
    ) {
      if (resolvedSubLines.length > 0 && (keyData || (isBudgetSource && budgetBreakdown))) {
        const compDd = buildCompositeRowDeepDiveData({
          metricKey: norm.metricKey,
          rowLabel: norm.metricLabel,
          periodLabel,
          cellVal: numericRaw,
          subLines: resolvedSubLines,
          keyData,
          budgetBreakdown,
          yearIndex: isBudgetSource ? yearIdx : yearIdx ?? 1,
          monthIndex: monthIdx ?? 0,
          targetDate,
          aggregateCount: spanCount,
          isIncomeMode,
          isSenior,
          isBudget: isBudgetSource,
          isScenarioView,
          scenariosConfig,
        });
        resolvedEntities = extractEntitiesFromDeepDive(compDd, norm.metricLabel);
      } else if (norm.ddType && !isBudgetSource && keyData && yearIdx !== 0) {
        const dd = buildDeepDiveData({
          ddType: norm.ddType,
          periodLabel,
          monthIndex: monthIdx ?? 0,
          cellValue: numericRaw,
          yearIndex: yearIdx ?? 1,
          targetDate,
          aggregateCount: spanCount,
          keyData,
          isIncomeMode,
          isRestricted: Boolean(isSenior),
          isScenarioView,
          scenariosConfig,
        });
        resolvedEntities = extractEntitiesFromDeepDive(dd, norm.metricLabel);
      } else if (norm.ddType && isBudgetSource && budgetBreakdown) {
        const bdd = buildBudgetDeepDiveData({
          ddType: norm.ddType,
          periodLabel,
          yearIndex: yearIdx ?? 0,
          monthIndex: monthIdx ?? 0,
          cellValue: numericRaw,
          breakdown: budgetBreakdown,
          isRestricted: Boolean(isSenior),
        });
        if (bdd) {
          resolvedEntities = extractEntitiesFromDeepDive(bdd, norm.metricLabel);
        }
      }
    }
  }

  if (isSenior && COST_SUBLINE_MASKED_FOR_SENIOR.has(norm.metricKey)) {
    resolvedEntities = [];
  }

  const resolvedPeriodKey = periodKey || `${fyLabel || "fy"}::${periodLabel || "period"}`;
  const id = `${sourceType}::${scenarioKey || "base"}::${fyLabel || ""}::${norm.metricKey}::${resolvedPeriodKey}`;

  return {
    id,
    sourceType,
    sourceBadge: resolvedSourceBadge,
    scenarioKey,
    scenarioName,
    metricKey: norm.metricKey,
    metricLabel: norm.metricLabel,
    valueKind: norm.valueKind,
    aggregationKind: norm.aggregationKind,
    polarity: norm.polarity,
    containsSensitivePayroll: norm.containsSensitivePayroll,
    ddType: norm.ddType,
    rawValue: numericRaw,
    displayValue: resolvedDisplay,
    fyLabel: fyLabel || "",
    periodLabel: periodLabel || "",
    periodKey: resolvedPeriodKey,
    periodStatus: resolvePeriodStatus(periodStatus, sourceType),
    sortOrderTs: parsePeriodSortTimestamp(periodLabel),
    yearIdx,
    monthIdx,
    spanCount,
    numeratorVal: Number.isFinite(Number(numeratorVal)) ? round2(numeratorVal) : null,
    denominatorVal: Number.isFinite(Number(denominatorVal)) ? round2(denominatorVal) : null,
    subLines: resolvedSubLines,
    entities: resolvedEntities,
    rehydrateSpec: rehydrateSpec || null,
  };
}

/**
 * Re-populates breakdown entities/subLines on a pinned snapshot after `keyData` or `budgetData` arrives.
 */
export function rehydrateFigureSnapshot(snapshot, { keyData = null, budgetData = null, isSenior = false } = {}) {
  if (!snapshot || !snapshot.rehydrateSpec) return snapshot;
  const spec = snapshot.rehydrateSpec;
  const isBudgetSource = snapshot.sourceType === "budget" || snapshot.sourceType === "budget_variance_budget";
  if (isBudgetSource && !budgetData?.breakdown) return snapshot;
  if (!isBudgetSource && !keyData) return snapshot;

  const targetDate = spec.targetDateMs ? new Date(spec.targetDateMs) : null;
  const hydrated = createFigureSnapshot({
    ...snapshot,
    explicitMetricKey: snapshot.metricKey,
    label: snapshot.metricLabel,
    isCash: snapshot.metricKey.startsWith("cash_"),
    isSenior,
    isIncomeMode: Boolean(spec.isIncomeMode),
    keyData,
    budgetBreakdown: budgetData?.breakdown || null,
    targetDate,
    isScenarioView: Boolean(spec.isScenarioView),
    scenariosConfig: spec.scenariosConfig || null,
    entities: [],
    subLines: snapshot.subLines,
  });

  return {
    ...snapshot,
    subLines: hydrated.subLines?.length ? hydrated.subLines : snapshot.subLines,
    entities: hydrated.entities?.length ? hydrated.entities : snapshot.entities,
  };
}

function isSnapshotYear0(yr, idx) {
  if (!yr) return false;
  return Boolean(
    yr.id === "hist" ||
      yr.id === "year0" ||
      yr.yearIndex === 0 ||
      String(yr.name || "").toLowerCase().includes("historical") ||
      String(yr.name || "").toLowerCase().includes("year 0") ||
      String(yr.fyLabel || "").toLowerCase().includes("year 0") ||
      (idx === 0 && (!yr.yearIndex || yr.yearIndex === 0) && yr.id !== "year1")
  );
}

function getPerformanceRowNumericValue(row, mIdx, thousandsSeparator = ",") {
  if (!row) return 0;
  if (mIdx === -1) {
    if (typeof row.totalMath === "number" && Number.isFinite(row.totalMath)) return row.totalMath;
    return parseMoney(row.totalVal, thousandsSeparator);
  }
  const rawM = row.monthlyMath?.[mIdx];
  if (typeof rawM === "number" && Number.isFinite(rawM)) return rawM;
  return parseMoney(row.monthlyValues?.[mIdx], thousandsSeparator);
}

function buildPerformanceSnapshotAt({
  performanceData,
  yearIdx,
  monthIdx,
  spanCount = 1,
  metricKey,
  metricLabel,
  keyData,
  isSenior,
  currencySymbol,
  thousandsSeparator,
  sourceType = "performance_fy",
  sourceBadge = "Performance",
}) {
  const years = performanceData?.years || [];
  const yr = years[yearIdx];
  if (!yr || !Array.isArray(yr.rows)) return null;

  const isYear0 = isSnapshotYear0(yr, yearIdx);
  const matchingRow = yr.rows.find((r) => {
    const lbl = String(r?.label || "").trim();
    if (!lbl || lbl.toLowerCase() === "hide") return false;
    return normalizeComparisonMetric(lbl).metricKey === metricKey;
  });
  if (!matchingRow) return null;

  const isIncomeMode = Boolean(
    String(keyData?.outgoingsMeta?.mode || "").toLowerCase() === "income" ||
      yr.rows.some((r) => String(r?.label || "").toLowerCase().includes("confirmed income"))
  );

  const headerMonths = yr.headerMonths || [];
  const statuses = yr.statusValues || yr.monthStatuses || [];
  const isPeriodSummary = spanCount > 1 && monthIdx >= 0;

  let rawVal = 0;
  let dispVal = "";
  let periodLabel = "";
  let periodStatus = "forecast";
  let periodKey = "";

  const totalRevRow = yr.rows.find((r) => normalizeComparisonMetric(r?.label).metricKey === "total_revenue");

  if (monthIdx === -1) {
    if (matchingRow.totalVal === "—") return null;
    rawVal = getPerformanceRowNumericValue(matchingRow, -1, thousandsSeparator);
    dispVal = matchingRow.totalVal || "";
    periodLabel = `${yr.fyLabel || yr.displayTitle || "FY"} total`;
    periodKey = `${yr.fyLabel || yearIdx}::fy_total`;
    const actCount = statuses.filter((s) => String(s || "").toLowerCase() === "actual").length;
    periodStatus = actCount === statuses.length && statuses.length > 0 ? "actual" : actCount > 0 ? "mixed" : "forecast";
  } else if (isPeriodSummary) {
    const endIdx = Math.min(headerMonths.length - 1, monthIdx + spanCount - 1);
    for (let i = monthIdx; i <= endIdx; i++) {
      if (matchingRow.monthlyValues?.[i] === "—") return null;
      rawVal += getPerformanceRowNumericValue(matchingRow, i, thousandsSeparator);
    }
    const norm = normalizeComparisonMetric(matchingRow.label);
    if (norm.valueKind === "percent" && totalRevRow) {
      let revSum = 0;
      for (let i = monthIdx; i <= endIdx; i++) {
        revSum += getPerformanceRowNumericValue(totalRevRow, i, thousandsSeparator);
      }
      rawVal = Math.abs(revSum) >= 0.005 ? (rawVal / revSum) * 100 : 0;
    }
    const pPrefix = spanCount === 3 ? `Q${Math.floor(monthIdx / 3) + 1}` : spanCount === 6 ? `H${Math.floor(monthIdx / 6) + 1}` : "";
    const rangeStr = headerMonths[monthIdx] && headerMonths[endIdx] ? `${headerMonths[monthIdx]} – ${headerMonths[endIdx]}` : "";
    periodLabel = pPrefix && rangeStr ? `${pPrefix} (${rangeStr})` : rangeStr || pPrefix;
    periodKey = `${yr.fyLabel || yearIdx}::${pPrefix || `span_${monthIdx}_${spanCount}`}`;
    const sliceSt = statuses.slice(monthIdx, endIdx + 1).map((s) => String(s || "").toLowerCase());
    const actCount = sliceSt.filter((s) => s === "actual").length;
    periodStatus = actCount === sliceSt.length ? "actual" : actCount > 0 ? "mixed" : "forecast";
  } else {
    if (matchingRow.monthlyValues?.[monthIdx] === "—") return null;
    rawVal = getPerformanceRowNumericValue(matchingRow, monthIdx, thousandsSeparator);
    dispVal = matchingRow.monthlyValues?.[monthIdx] || "";
    periodLabel = headerMonths[monthIdx] || `Month ${monthIdx + 1}`;
    periodKey = `${yr.fyLabel || yearIdx}::m_${monthIdx}`;
    periodStatus = String(statuses[monthIdx] || "").toLowerCase() === "actual" ? "actual" : "forecast";
  }

  let numeratorVal = null;
  let denominatorVal = null;
  const norm = normalizeComparisonMetric(matchingRow.label);
  if (norm.valueKind === "percent" && totalRevRow) {
    const readSpan = (r) => {
      if (!r) return 0;
      if (monthIdx === -1) return getPerformanceRowNumericValue(r, -1, thousandsSeparator);
      let s = 0;
      for (let i = monthIdx; i < monthIdx + spanCount; i++) {
        s += getPerformanceRowNumericValue(r, i, thousandsSeparator);
      }
      return s;
    };
    denominatorVal = readSpan(totalRevRow);
    if (norm.metricKey === "gp_margin") {
      numeratorVal = readSpan(yr.rows.find((r) => normalizeComparisonMetric(r?.label).metricKey === "gross_profit"));
    } else if (norm.metricKey === "op_margin") {
      numeratorVal = readSpan(yr.rows.find((r) => normalizeComparisonMetric(r?.label).metricKey === "op_profit"));
    } else if (norm.metricKey === "overheads_pct") {
      numeratorVal = readSpan(yr.rows.find((r) => normalizeComparisonMetric(r?.label).metricKey === "total_overheads"));
    }
  }

  const targetDate = monthIdx >= 0 && headerMonths[monthIdx] ? DeepDiveEngine.parseHeaderDate(headerMonths[monthIdx]) : null;
  const effectiveYearIndex = isYear0 ? 0 : yearIdx;

  return createFigureSnapshot({
    sourceType,
    sourceBadge,
    label: metricLabel || matchingRow.label,
    explicitMetricKey: metricKey,
    fyLabel: yr.fyLabel || yr.displayTitle || "",
    periodLabel,
    periodKey,
    rawValue: rawVal,
    displayValue: dispVal,
    periodStatus,
    yearIdx: effectiveYearIndex,
    monthIdx,
    spanCount,
    currencySymbol,
    thousandsSeparator,
    isSenior,
    isIncomeMode,
    numeratorVal,
    denominatorVal,
    rowsForComposite: yr.rows,
    readCompositeRowValue: (r) => {
      if (monthIdx === -1) return getPerformanceRowNumericValue(r, -1, thousandsSeparator);
      let s = 0;
      for (let i = monthIdx; i < monthIdx + spanCount; i++) {
        s += getPerformanceRowNumericValue(r, i, thousandsSeparator);
      }
      return s;
    },
    keyData: isYear0 ? null : keyData,
    targetDate,
    rehydrateSpec: {
      isIncomeMode,
      targetDateMs: targetDate ? targetDate.getTime() : null,
    },
  });
}

function buildBudgetSnapshotAt({
  budgetData,
  performanceData,
  keyData,
  budgetYearIdx,
  monthIdx,
  metricKey,
  metricLabel,
  isSenior,
  currencySymbol,
  thousandsSeparator,
}) {
  if (!budgetData || budgetData.hasBudget === false) return null;
  const typedYear = budgetData?.years?.[budgetYearIdx];
  const typedRows = Array.isArray(typedYear?.rows) ? typedYear.rows : [];
  const rawVals = budgetData?.rawVals || [];
  const mathVals = budgetData?.mathVals || rawVals;
  const headerMonths =
    typedYear?.headerMonths ||
    performanceData?.years?.[budgetYearIdx + 1]?.headerMonths ||
    [];
  const fyLabel =
    typedYear?.fyLabel ||
    performanceData?.years?.[budgetYearIdx + 1]?.fyLabel ||
    `FY${26 + budgetYearIdx}`;

  if (typedRows.length > 0) {
    const matched = typedRows.find((r) => {
      const lbl = String(r?.label || "").trim();
      if (!lbl || lbl.toLowerCase() === "hide") return false;
      return normalizeComparisonMetric(lbl, { explicitMetricKey: r.metricKey }).metricKey === metricKey;
    });
    if (!matched || matched.isRedacted) return null;
    const readVal = (r) => {
      if (monthIdx === -1) {
        let sum = 0;
        for (let m = 0; m < 12; m++) {
          const mv = r.mathValues?.[m];
          sum += typeof mv === "number" && Number.isFinite(mv) ? mv : parseMoney(r.values?.[m], thousandsSeparator);
        }
        return sum;
      }
      const mv = r.mathValues?.[monthIdx];
      return typeof mv === "number" && Number.isFinite(mv) ? mv : parseMoney(r.values?.[monthIdx], thousandsSeparator);
    };
    const rawVal = readVal(matched);
    const periodLabel = monthIdx === -1 ? `${fyLabel} total` : headerMonths[monthIdx] || `Month ${monthIdx + 1}`;
    return createFigureSnapshot({
      sourceType: "budget",
      sourceBadge: "Budget",
      label: metricLabel || matched.label,
      explicitMetricKey: metricKey,
      fyLabel,
      periodLabel,
      periodKey: `${fyLabel}::${monthIdx === -1 ? "fy_total" : `m_${monthIdx}`}`,
      rawValue: rawVal,
      periodStatus: "budget",
      yearIdx: budgetYearIdx,
      monthIdx,
      currencySymbol,
      thousandsSeparator,
      isSenior,
      rowsForComposite: typedRows,
      readCompositeRowValue: readVal,
      budgetBreakdown: budgetData?.breakdown || null,
      rehydrateSpec: { isBudget: true },
    });
  }

  // Fallback to rawVals matrix if typedRows absent
  const yearMonthOffset = 6 + budgetYearIdx * 15;
  const rowHit = rawVals.find((r) => {
    const lbl = String(r?.[0] || "").trim();
    if (!lbl) return false;
    return normalizeComparisonMetric(lbl).metricKey === metricKey;
  });
  if (!rowHit) return null;
  const rIdx = rawVals.indexOf(rowHit);
  const readLegacy = (idx) => {
    if (monthIdx === -1) {
      let s = 0;
      for (let m = 0; m < 12; m++) {
        const mv = parseFloat(mathVals?.[idx]?.[yearMonthOffset + m]);
        s += Number.isFinite(mv) ? mv : parseMoney(rawVals?.[idx]?.[yearMonthOffset + m], thousandsSeparator);
      }
      return s;
    }
    const mv = parseFloat(mathVals?.[idx]?.[yearMonthOffset + monthIdx]);
    return Number.isFinite(mv) ? mv : parseMoney(rawVals?.[idx]?.[yearMonthOffset + monthIdx], thousandsSeparator);
  };
  const rawVal = readLegacy(rIdx);
  const periodLabel = monthIdx === -1 ? `${fyLabel} total` : headerMonths[monthIdx] || `Month ${monthIdx + 1}`;
  return createFigureSnapshot({
    sourceType: "budget",
    sourceBadge: "Budget",
    label: metricLabel || rowHit[0],
    explicitMetricKey: metricKey,
    fyLabel,
    periodLabel,
    periodKey: `${fyLabel}::${monthIdx === -1 ? "fy_total" : `m_${monthIdx}`}`,
    rawValue: rawVal,
    periodStatus: "budget",
    yearIdx: budgetYearIdx,
    monthIdx,
    currencySymbol,
    thousandsSeparator,
    isSenior,
    budgetBreakdown: budgetData?.breakdown || null,
    rehydrateSpec: { isBudget: true },
  });
}

/**
 * Generates contextual 1-click quick-compare presets for DeepDivePopover.
 */
export function buildQuickComparePresets(anchor, datasets = {}) {
  if (!anchor) return [];
  const {
    performanceData = null,
    budgetData = null,
    keyData = null,
    hasBudget = false,
    isSenior = false,
    currencySymbol = "£",
    thousandsSeparator = ",",
  } = datasets;

  const presets = [];
  const isPerfLike =
    anchor.sourceType === "performance_fy" ||
    anchor.sourceType === "performance_ytd" ||
    anchor.sourceType === "scenario";

  // 1. Baseline (unadjusted) when in Scenarios
  if (anchor.sourceType === "scenario" && performanceData?.years?.length && anchor.yearIdx !== null && anchor.yearIdx !== undefined) {
    const baseSnap = buildPerformanceSnapshotAt({
      performanceData,
      yearIdx: anchor.yearIdx,
      monthIdx: anchor.monthIdx ?? -1,
      spanCount: anchor.spanCount || 1,
      metricKey: anchor.metricKey,
      metricLabel: anchor.metricLabel,
      keyData,
      isSenior,
      currencySymbol,
      thousandsSeparator,
      sourceType: "performance_fy",
      sourceBadge: "Baseline forecast",
    });
    if (baseSnap && Math.abs(baseSnap.rawValue - anchor.rawValue) >= 0.01) {
      presets.push({
        id: "baseline",
        label: `Baseline (${anchor.periodLabel})`,
        targetSnapshot: baseSnap,
      });
    }
  }

  // 2. Previous period (Performance or Budget)
  if (isPerfLike && performanceData?.years?.length && typeof anchor.monthIdx === "number" && anchor.monthIdx >= 0) {
    const years = performanceData.years;
    const span = anchor.spanCount || 1;
    let prevY = anchor.yearIdx;
    let prevM = anchor.monthIdx - span;
    if (prevM < 0) {
      prevY = (anchor.yearIdx ?? 0) - 1;
      prevM = Math.max(0, 12 - span);
    }
    if (prevY >= 0 && years[prevY] && anchor.sourceType !== "scenario") {
      const prevSnap = buildPerformanceSnapshotAt({
        performanceData,
        yearIdx: prevY,
        monthIdx: prevM,
        spanCount: span,
        metricKey: anchor.metricKey,
        metricLabel: anchor.metricLabel,
        keyData,
        isSenior,
        currencySymbol,
        thousandsSeparator,
        sourceType: anchor.sourceType,
        sourceBadge: anchor.sourceBadge,
      });
      if (prevSnap) {
        presets.push({
          id: "prev_period",
          label: `Previous period (${prevSnap.periodLabel})`,
          targetSnapshot: prevSnap,
        });
      }
    }
  } else if (anchor.sourceType === "budget" && budgetData && typeof anchor.monthIdx === "number" && anchor.monthIdx >= 0) {
    let prevY = anchor.yearIdx ?? 0;
    let prevM = anchor.monthIdx - 1;
    if (prevM < 0) {
      prevY -= 1;
      prevM = 11;
    }
    if (prevY >= 0) {
      const prevSnap = buildBudgetSnapshotAt({
        budgetData,
        performanceData,
        keyData,
        budgetYearIdx: prevY,
        monthIdx: prevM,
        metricKey: anchor.metricKey,
        metricLabel: anchor.metricLabel,
        isSenior,
        currencySymbol,
        thousandsSeparator,
      });
      if (prevSnap) {
        presets.push({
          id: "prev_period",
          label: `Previous period (${prevSnap.periodLabel})`,
          targetSnapshot: prevSnap,
        });
      }
    }
  }

  // 3. Same period last year
  if (isPerfLike && performanceData?.years?.length && (anchor.yearIdx ?? 0) > 0 && anchor.sourceType !== "scenario") {
    const prevYrSnap = buildPerformanceSnapshotAt({
      performanceData,
      yearIdx: anchor.yearIdx - 1,
      monthIdx: anchor.monthIdx ?? -1,
      spanCount: anchor.spanCount || 1,
      metricKey: anchor.metricKey,
      metricLabel: anchor.metricLabel,
      keyData,
      isSenior,
      currencySymbol,
      thousandsSeparator,
      sourceType: anchor.sourceType,
      sourceBadge: anchor.sourceBadge,
    });
    if (prevYrSnap) {
      presets.push({
        id: "prior_year",
        label: `Same period last year (${prevYrSnap.periodLabel})`,
        targetSnapshot: prevYrSnap,
      });
    }
  } else if (anchor.sourceType === "budget" && budgetData && (anchor.yearIdx ?? 0) > 0) {
    const prevYrSnap = buildBudgetSnapshotAt({
      budgetData,
      performanceData,
      keyData,
      budgetYearIdx: anchor.yearIdx - 1,
      monthIdx: anchor.monthIdx ?? -1,
      metricKey: anchor.metricKey,
      metricLabel: anchor.metricLabel,
      isSenior,
      currencySymbol,
      thousandsSeparator,
    });
    if (prevYrSnap) {
      presets.push({
        id: "prior_year",
        label: `Same period last year (${prevYrSnap.periodLabel})`,
        targetSnapshot: prevYrSnap,
      });
    }
  }

  // 4. Budget vs Performance (or Live forecast vs Budget)
  if (isPerfLike && hasBudget && (anchor.yearIdx ?? 0) >= 1 && (anchor.spanCount || 1) === 1) {
    const budgetYearIdx = anchor.yearIdx - 1;
    if (budgetData) {
      const budSnap = buildBudgetSnapshotAt({
        budgetData,
        performanceData,
        keyData,
        budgetYearIdx,
        monthIdx: anchor.monthIdx ?? -1,
        metricKey: anchor.metricKey,
        metricLabel: anchor.metricLabel,
        isSenior,
        currencySymbol,
        thousandsSeparator,
      });
      if (budSnap) {
        presets.push({
          id: "vs_budget",
          label: `Budget (${budSnap.periodLabel})`,
          targetSnapshot: budSnap,
        });
      }
    } else {
      presets.push({
        id: "vs_budget_lazy",
        label: `Budget (${anchor.periodLabel})`,
        requiresBudgetFetch: true,
        budgetYearIdx,
      });
    }
  } else if (anchor.sourceType === "budget" && performanceData?.years?.length) {
    const perfYearIdx = (anchor.yearIdx ?? 0) + 1;
    const perfSnap = buildPerformanceSnapshotAt({
      performanceData,
      yearIdx: perfYearIdx,
      monthIdx: anchor.monthIdx ?? -1,
      spanCount: 1,
      metricKey: anchor.metricKey,
      metricLabel: anchor.metricLabel,
      keyData,
      isSenior,
      currencySymbol,
      thousandsSeparator,
      sourceType: "performance_fy",
      sourceBadge: "Performance",
    });
    if (perfSnap) {
      presets.push({
        id: "vs_forecast",
        label: `Live performance (${perfSnap.periodLabel})`,
        targetSnapshot: perfSnap,
      });
    }
  }

  return presets;
}

/**
 * Diffs constituent sub-lines and entity lists between two snapshots of a compatible metric.
 */
function diffPairDrivers(snapA, snapB, isSenior = false) {
  const rawDelta = round2(snapB.rawValue - snapA.rawValue);
  const blockSensitiveDrivers = Boolean(
    isSenior &&
      (COST_SUBLINE_MASKED_FOR_SENIOR.has(snapA.metricKey) ||
        COST_SUBLINE_MASKED_FOR_SENIOR.has(snapB.metricKey) ||
        snapA.containsSensitivePayroll ||
        snapB.containsSensitivePayroll)
  );

  // 1. Constituent sub-line diff
  const subLineDiffs = [];
  const allowSubLines =
    !isSenior ||
    (!COST_SUBLINE_MASKED_FOR_SENIOR.has(snapA.metricKey) && !COST_SUBLINE_MASKED_FOR_SENIOR.has(snapB.metricKey));

  if (allowSubLines && ((snapA.subLines?.length || 0) > 0 || (snapB.subLines?.length || 0) > 0)) {
    const mapA = new Map();
    const mapB = new Map();
    (snapA.subLines || []).forEach((s) => mapA.set(s.key || normEntityName(s.label), s));
    (snapB.subLines || []).forEach((s) => mapB.set(s.key || normEntityName(s.label), s));
    const allKeys = new Set([...mapA.keys(), ...mapB.keys()]);
    allKeys.forEach((k) => {
      const sa = mapA.get(k);
      const sb = mapB.get(k);
      const valA = round2(sa?.amount || 0);
      const valB = round2(sb?.amount || 0);
      const d = round2(valB - valA);
      subLineDiffs.push({
        key: k,
        label: sb?.label || sa?.label || k,
        amountA: valA,
        amountB: valB,
        delta: d,
      });
    });
    subLineDiffs.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
  }

  // 2. Entity diff
  const added = [];
  const removed = [];
  const changed = [];
  const unchanged = [];

  if (!blockSensitiveDrivers && ((snapA.entities?.length || 0) > 0 || (snapB.entities?.length || 0) > 0)) {
    const aggregateEntities = (list = []) => {
      const m = new Map();
      list.forEach((it) => {
        const k = it.entityKey || `${normEntityName(it.sectionTitle)}::${normEntityName(it.name)}`;
        const prev = m.get(k);
        if (prev) {
          prev.amount = round2(prev.amount + (Number(it.amount) || 0));
        } else {
          m.set(k, { ...it, entityKey: k, amount: round2(it.amount) });
        }
      });
      return m;
    };

    const entA = aggregateEntities(snapA.entities);
    const entB = aggregateEntities(snapB.entities);
    const allEntKeys = new Set([...entA.keys(), ...entB.keys()]);

    allEntKeys.forEach((k) => {
      const aItem = entA.get(k);
      const bItem = entB.get(k);
      const valA = round2(aItem?.amount || 0);
      const valB = round2(bItem?.amount || 0);
      const d = round2(valB - valA);
      const meta = bItem || aItem;
      const baseObj = {
        entityKey: k,
        name: meta.name,
        client: meta.client || "",
        subLabel: meta.subLabel || "",
        sectionTitle: meta.sectionTitle || "",
        detailA: aItem?.detail || "",
        detailB: bItem?.detail || "",
        amountA: valA,
        amountB: valB,
        delta: d,
      };

      if (Math.abs(valA) < 0.01 && Math.abs(valB) >= 0.5) {
        added.push(baseObj);
      } else if (Math.abs(valB) < 0.01 && Math.abs(valA) >= 0.5) {
        removed.push(baseObj);
      } else if (Math.abs(d) >= 0.5) {
        changed.push(baseObj);
      } else {
        unchanged.push(baseObj);
      }
    });

    added.sort((x, y) => Math.abs(y.amountB) - Math.abs(x.amountB));
    removed.sort((x, y) => Math.abs(y.amountA) - Math.abs(x.amountA));
    changed.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
    unchanged.sort((x, y) => Math.abs(y.amountB) - Math.abs(x.amountB));
  }

  const explainedEntityDelta = round2(
    added.reduce((s, x) => s + x.amountB, 0) -
      removed.reduce((s, x) => s + x.amountA, 0) +
      changed.reduce((s, x) => s + x.delta, 0)
  );
  const hasAnyEntities = added.length + removed.length + changed.length + unchanged.length > 0;
  const residualDelta = hasAnyEntities ? round2(rawDelta - explainedEntityDelta) : 0;

  let residualReason = "";
  if (hasAnyEntities && Math.abs(residualDelta) >= 1) {
    if (snapA.yearIdx === 0 || snapB.yearIdx === 0) {
      residualReason = "Historical accounting actuals are summarized at line level without item-level detail.";
    } else if (snapA.sourceType === "budget" || snapB.sourceType === "budget") {
      residualReason = "Remaining difference reflects line-level budget targets where individual items are not itemized.";
    } else {
      residualReason = "Unitemized baseline adjustment or rounding difference.";
    }
  } else if (!hasAnyEntities && Math.abs(rawDelta) >= 1 && !blockSensitiveDrivers) {
    if (snapA.yearIdx === 0 || snapB.yearIdx === 0) {
      residualReason = "Historical year figures are summarized at line level.";
    } else if (snapA.sourceType === "budget" || snapB.sourceType === "budget") {
      residualReason = "Budget figures for this line are entered as monthly targets rather than individual items.";
    }
  }

  return {
    rawDelta,
    blockSensitiveDrivers,
    subLineDiffs,
    added,
    removed,
    changed,
    unchanged,
    unchangedTotal: round2(unchanged.reduce((s, x) => s + x.amountB, 0)),
    residualDelta,
    residualReason,
  };
}

function describePairMovement(snapA, snapB, currencySymbol, thousandsSeparator) {
  const fmt = (v) => formatComparisonValue(v, snapA.valueKind, currencySymbol, thousandsSeparator);
  const delta = round2(snapB.rawValue - snapA.rawValue);
  if (Math.abs(delta) < 0.005) {
    return { delta: 0, pctChange: 0, magnitudePhrase: "unchanged", isFavorable: true };
  }

  if (snapA.valueKind === "percent") {
    const absPp = Math.abs(delta).toFixed(1);
    const dir = delta > 0 ? "higher" : "lower";
    const isFav = snapA.polarity === "cost_positive" ? delta < 0 : delta > 0;
    return {
      delta,
      pctChange: null,
      ppDelta: delta,
      magnitudePhrase: `${absPp} pp ${dir}`,
      isFavorable: isFav,
    };
  }

  if (snapA.polarity === "cash_outflow_negative") {
    // Outflows are negative numbers (e.g. -45,000 vs -40,000 => 5,000 larger outflow)
    const absA = Math.abs(snapA.rawValue);
    const absB = Math.abs(snapB.rawValue);
    const magDiff = round2(absB - absA);
    const pct = absA >= 0.01 ? round2((magDiff / absA) * 100) : null;
    const pctStr = pct !== null ? ` (${pct > 0 ? "+" : ""}${pct.toFixed(1)}%)` : "";
    const word = magDiff > 0 ? "larger outflow" : "smaller outflow";
    return {
      delta,
      pctChange: pct,
      magnitudePhrase: `${fmt(Math.abs(magDiff))}${pctStr} ${word}`,
      isFavorable: magDiff <= 0,
    };
  }

  const absA = Math.abs(snapA.rawValue);
  const pct = absA >= 0.01 ? round2((delta / absA) * 100) : null;
  const pctStr = pct !== null ? ` (${pct > 0 ? "+" : ""}${pct.toFixed(1)}%)` : "";
  const dir = delta > 0 ? "higher" : "lower";
  const isFav = snapA.polarity === "cost_positive" ? delta < 0 : delta > 0;

  return {
    delta,
    pctChange: pct,
    magnitudePhrase: `${fmt(Math.abs(delta))}${pctStr} ${dir}`,
    isFavorable: isFav,
  };
}

function buildPairLabel(snap, otherSnap) {
  const includeSource = snap.sourceBadge && otherSnap.sourceBadge && snap.sourceBadge !== otherSnap.sourceBadge;
  return includeSource ? `${snap.periodLabel} (${snap.sourceBadge})` : snap.periodLabel;
}

function buildPairNarrative(snapA, snapB, movement, drivers, currencySymbol, thousandsSeparator, isSenior) {
  const fmt = (v) => formatComparisonValue(v, snapA.valueKind, currencySymbol, thousandsSeparator);
  const fmtSigned = (v) => {
    const absStr = formatComparisonValue(Math.abs(v), snapA.valueKind, currencySymbol, thousandsSeparator);
    return v >= 0 ? `+${absStr}` : `-${absStr}`;
  };
  const lblA = buildPairLabel(snapA, snapB);
  const lblB = buildPairLabel(snapB, snapA);

  if (Math.abs(movement.delta) < 0.005) {
    return `${snapA.metricLabel} is unchanged between ${lblA} and ${lblB} at ${snapA.displayValue}.`;
  }

  let s1 = `${snapA.metricLabel} is ${movement.magnitudePhrase} in ${lblB} (${snapB.displayValue}) compared with ${lblA} (${snapA.displayValue}).`;

  let s2 = "";
  if (snapA.valueKind === "percent" && snapA.numeratorVal !== null && snapB.numeratorVal !== null && snapA.denominatorVal !== null && snapB.denominatorVal !== null) {
    const revDiff = round2(snapB.denominatorVal - snapA.denominatorVal);
    const numDiff = round2(snapB.numeratorVal - snapA.numeratorVal);
    s2 = `The numerator changed by ${universalFormatMoney(numDiff, 0, currencySymbol, thousandsSeparator)} while total revenue moved by ${universalFormatMoney(revDiff, 0, currencySymbol, thousandsSeparator)}.`;
  } else if (drivers.blockSensitiveDrivers && isSenior) {
    s2 = "Detailed payroll and dividend sub-drivers are hidden for your access level.";
  } else {
    const allMovers = [
      ...drivers.added.map((x) => ({
        phrase: `${x.name} added in ${snapB.periodLabel} (${fmtSigned(x.amountB)})`,
        abs: Math.abs(x.amountB),
      })),
      ...drivers.removed.map((x) => ({
        phrase: `${x.name} absent in ${snapB.periodLabel} (${fmtSigned(-x.amountA)})`,
        abs: Math.abs(x.amountA),
      })),
      ...drivers.changed.map((x) => ({
        phrase: `${x.name} (${fmtSigned(x.delta)})`,
        abs: Math.abs(x.delta),
      })),
    ].sort((a, b) => b.abs - a.abs);

    if (drivers.subLineDiffs.length > 0 && allMovers.length === 0) {
      const topSubs = drivers.subLineDiffs
        .filter((sl) => Math.abs(sl.delta) >= 0.5)
        .slice(0, 3)
        .map((sl) => `${sl.label} (${fmtSigned(sl.delta)})`);
      if (topSubs.length > 0) {
        s2 = `Key line movements: ${topSubs.join(", ")}.`;
      }
    } else if (allMovers.length > 0) {
      const topPhrases = allMovers.slice(0, 3).map((m) => m.phrase);
      s2 = `The largest drivers were ${topPhrases.join(", ")}.`;
    } else if (drivers.subLineDiffs.length > 0) {
      const topSub = drivers.subLineDiffs[0];
      if (topSub && Math.abs(topSub.delta) >= 0.5) {
        s2 = `Primary line movement came from ${topSub.label} (${fmtSigned(topSub.delta)}).`;
      }
    }
  }

  let s3 = "";
  const stA = snapA.periodStatus;
  const stB = snapB.periodStatus;
  if (stA !== stB) {
    if ((stA === "actual" && stB === "forecast") || (stA === "forecast" && stB === "actual")) {
      s3 = `Note that ${stA === "actual" ? lblA : lblB} reflects reconciled actuals while ${stA === "forecast" ? lblA : lblB} is a forecast.`;
    } else if (stA === "budget" || stB === "budget") {
      s3 = "This compares budgeted targets against live performance.";
    } else if (stA === "scenario" || stB === "scenario") {
      s3 = "This highlights the impact of scenario toggles and adjustments.";
    }
  } else if (drivers.residualReason && Math.abs(drivers.residualDelta) >= 1) {
    s3 = drivers.residualReason;
  }

  return [s1, s2, s3].filter(Boolean).join(" ");
}

/**
 * Main deterministic comparison analyzer for 2 to 12 selected FigureSnapshots.
 */
export function analyzeFigureComparison(
  snapshots = [],
  { currencySymbol = "£", thousandsSeparator = ",", isSenior = false } = {}
) {
  if (!Array.isArray(snapshots) || snapshots.length < 2) {
    return null;
  }

  const uniqueMetricKeys = Array.from(new Set(snapshots.map((s) => s.metricKey)));
  const isSameMetric = uniqueMetricKeys.length === 1;
  const isMixedKinds = new Set(snapshots.map((s) => s.valueKind)).size > 1;

  // Case A: 2 figures, same metric
  if (snapshots.length === 2 && isSameMetric) {
    const [snapA, snapB] = snapshots;
    const movement = describePairMovement(snapA, snapB, currencySymbol, thousandsSeparator);
    const drivers = diffPairDrivers(snapA, snapB, isSenior);
    const narrative = buildPairNarrative(
      snapA,
      snapB,
      movement,
      drivers,
      currencySymbol,
      thousandsSeparator,
      isSenior
    );

    return {
      mode: "pair_same_metric",
      snapshots,
      valueKind: snapA.valueKind,
      metricLabel: snapA.metricLabel,
      delta: movement.delta,
      pctChange: movement.pctChange,
      ppDelta: movement.ppDelta ?? null,
      magnitudePhrase: movement.magnitudePhrase,
      isFavorable: movement.isFavorable,
      narrative,
      drivers,
    };
  }

  // Case B: 3 to 12 figures, same metric
  if (snapshots.length >= 3 && isSameMetric) {
    const first = snapshots[0];
    const last = snapshots[snapshots.length - 1];
    const vals = snapshots.map((s) => s.rawValue);
    const sumTotal =
      first.aggregationKind === "flow" ? round2(vals.reduce((acc, v) => acc + v, 0)) : null;
    const average = round2(vals.reduce((acc, v) => acc + v, 0) / snapshots.length);
    let minSnap = snapshots[0];
    let maxSnap = snapshots[0];
    snapshots.forEach((s) => {
      if (s.rawValue < minSnap.rawValue) minSnap = s;
      if (s.rawValue > maxSnap.rawValue) maxSnap = s;
    });

    const netMovement = describePairMovement(first, last, currencySymbol, thousandsSeparator);
    const stepTransitions = [];
    let biggestStep = null;

    for (let i = 1; i < snapshots.length; i++) {
      const prev = snapshots[i - 1];
      const curr = snapshots[i];
      const stepMove = describePairMovement(prev, curr, currencySymbol, thousandsSeparator);
      const stepDrivers = diffPairDrivers(prev, curr, isSenior);
      const topMovers = [
        ...stepDrivers.added.map((x) => ({ name: x.name, delta: x.amountB, tag: "Added" })),
        ...stepDrivers.removed.map((x) => ({ name: x.name, delta: -x.amountA, tag: "Ended" })),
        ...stepDrivers.changed.map((x) => ({ name: x.name, delta: x.delta, tag: "Changed" })),
      ]
        .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
        .slice(0, 4);

      const stepObj = {
        fromLabel: prev.periodLabel,
        toLabel: curr.periodLabel,
        fromValue: prev.rawValue,
        toValue: curr.rawValue,
        delta: stepMove.delta,
        pctChange: stepMove.pctChange,
        magnitudePhrase: stepMove.magnitudePhrase,
        isFavorable: stepMove.isFavorable,
        subLineDiffs: stepDrivers.subLineDiffs.slice(0, 4),
        topMovers,
      };
      stepTransitions.push(stepObj);
      if (!biggestStep || Math.abs(stepObj.delta) > Math.abs(biggestStep.delta)) {
        biggestStep = stepObj;
      }
    }

    // Top contributors across the selected sequence (when entity detail is permitted)
    const contributorMap = new Map();
    if (!isSenior || !first.containsSensitivePayroll) {
      snapshots.forEach((s) => {
        (s.entities || []).forEach((it) => {
          const k = it.entityKey || normEntityName(it.name);
          const entry = contributorMap.get(k) || {
            name: it.name,
            sectionTitle: it.sectionTitle,
            total: 0,
            min: it.amount,
            max: it.amount,
            count: 0,
          };
          entry.total = round2(entry.total + it.amount);
          entry.min = Math.min(entry.min, it.amount);
          entry.max = Math.max(entry.max, it.amount);
          entry.count += 1;
          contributorMap.set(k, entry);
        });
      });
    }
    const topContributors = Array.from(contributorMap.values())
      .map((c) => ({ ...c, spread: round2(c.max - c.min) }))
      .sort((a, b) => Math.abs(b.total) - Math.abs(a.total))
      .slice(0, 8);

    const fmtVal = (v) => formatComparisonValue(v, first.valueKind, currencySymbol, thousandsSeparator);
    const totalPart = sumTotal !== null ? ` totalling ${fmtVal(sumTotal)}` : "";
    const s1 = `Across ${snapshots.length} selected ${first.metricLabel.toLowerCase()} figures${totalPart}, the average is ${fmtVal(average)}, ranging from ${minSnap.displayValue} (${minSnap.periodLabel}) to ${maxSnap.displayValue} (${maxSnap.periodLabel}).`;
    const s2 =
      Math.abs(netMovement.delta) < 0.005
        ? `${first.periodLabel} and ${last.periodLabel} sit at the same level (${first.displayValue}).`
        : `From ${first.periodLabel} to ${last.periodLabel}, ${first.metricLabel.toLowerCase()} is ${netMovement.magnitudePhrase}.`;
    const s3 =
      biggestStep && Math.abs(biggestStep.delta) >= 0.5
        ? `The largest single movement was from ${biggestStep.fromLabel} to ${biggestStep.toLabel} (${biggestStep.magnitudePhrase}).`
        : "";

    return {
      mode: "multi_same_metric",
      snapshots,
      valueKind: first.valueKind,
      aggregationKind: first.aggregationKind,
      metricLabel: first.metricLabel,
      sumTotal,
      average,
      minSnap,
      maxSnap,
      firstToLastDelta: netMovement.delta,
      firstToLastPct: netMovement.pctChange,
      stepTransitions,
      topContributors,
      narrative: [s1, s2, s3].filter(Boolean).join(" "),
    };
  }

  // Case C: Different metrics compared (2+ figures)
  const fmtMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);
  let narrative = "";
  let pairGap = null;
  let pairSharePct = null;

  if (snapshots.length === 2 && !isMixedKinds && snapshots[0].valueKind === "currency") {
    const [a, b] = snapshots;
    pairGap = round2(b.rawValue - a.rawValue);
    if (Math.abs(b.rawValue) >= 0.01 && Math.abs(a.rawValue) >= 0.01) {
      const absA = Math.abs(a.rawValue);
      const absB = Math.abs(b.rawValue);
      if (absA <= absB) {
        pairSharePct = round2((absA / absB) * 100);
        narrative = `${a.metricLabel} in ${a.periodLabel} (${a.displayValue}) represents ${pairSharePct.toFixed(1)}% of ${b.metricLabel} in ${b.periodLabel} (${b.displayValue}), a difference of ${fmtMoney(Math.abs(pairGap))}.`;
      } else {
        pairSharePct = round2((absB / absA) * 100);
        narrative = `${b.metricLabel} in ${b.periodLabel} (${b.displayValue}) represents ${pairSharePct.toFixed(1)}% of ${a.metricLabel} in ${a.periodLabel} (${a.displayValue}), a difference of ${fmtMoney(Math.abs(pairGap))}.`;
      }
    } else {
      narrative = `Comparing ${a.metricLabel} (${a.periodLabel}: ${a.displayValue}) against ${b.metricLabel} (${b.periodLabel}: ${b.displayValue}) shows a gap of ${fmtMoney(Math.abs(pairGap))}.`;
    }
  } else {
    const parts = snapshots.map((s) => `${s.metricLabel} (${s.periodLabel}: ${s.displayValue})`);
    narrative = `Side-by-side summary across ${snapshots.length} different metrics: ${parts.join("; ")}.`;
  }

  return {
    mode: "mixed_metrics",
    snapshots,
    pairGap,
    pairSharePct,
    narrative,
  };
}

/**
 * Formats an analyzed comparison into clean plain text for clipboard copy.
 */
export function formatComparisonSummaryText(
  analysis,
  { currencySymbol = "£", thousandsSeparator = "," } = {}
) {
  if (!analysis) return "";
  const lines = [];
  lines.push(`Pulse figure comparison: ${analysis.metricLabel || "Multiple metrics"}`);
  lines.push("");
  if (analysis.narrative) {
    lines.push(analysis.narrative);
    lines.push("");
  }

  (analysis.snapshots || []).forEach((s, idx) => {
    lines.push(`${idx + 1}. ${s.metricLabel} — ${s.periodLabel} (${s.sourceBadge}): ${s.displayValue}`);
  });

  if (analysis.mode === "pair_same_metric" && analysis.drivers) {
    const fmt = (v) => {
      const absStr = formatComparisonValue(Math.abs(v), analysis.valueKind, currencySymbol, thousandsSeparator);
      return v >= 0 ? `+${absStr}` : `-${absStr}`;
    };
    const { subLineDiffs, added, removed, changed } = analysis.drivers;
    if (subLineDiffs?.length) {
      lines.push("");
      lines.push("Line breakdown:");
      subLineDiffs.forEach((sl) => {
        if (Math.abs(sl.delta) >= 0.5) {
          lines.push(`- ${sl.label}: ${fmt(sl.delta)}`);
        }
      });
    }
    const topItems = [
      ...added.map((x) => `- Added: ${x.name} (${fmt(x.amountB)})`),
      ...removed.map((x) => `- Ended: ${x.name} (${fmt(-x.amountA)})`),
      ...changed.map((x) => `- Changed: ${x.name} (${fmt(x.delta)})`),
    ].slice(0, 8);
    if (topItems.length > 0) {
      lines.push("");
      lines.push("Top drivers:");
      lines.push(...topItems);
    }
  }

  return lines.join("\n");
}
