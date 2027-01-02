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
import { resolveCalendarFyLabel } from "../utils/fyLabelHelper.js";
import { NO_CLIENT_NAME_LABEL, isNoClientNamePlaceholder } from "../utils/noClientNameHelpers.js";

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
  "staff_ratio",
  "cash_salaries",
  "cash_dividends",
]);

const PNL_PROFIT_COMPOSITE_METRICS = new Set(["gross_profit", "op_profit"]);
const PNL_LINE_COMPOSITE_METRICS = new Set([
  "total_revenue",
  "total_cos",
  "total_overheads",
]);
const PNL_ALL_COMPOSITE_METRICS = new Set([
  "total_revenue",
  "total_cos",
  "gross_profit",
  "total_overheads",
  "op_profit",
]);
const PNL_SENSITIVE_LINE_KEYS = new Set(["staff_del", "staff_non_del", "dividends"]);
const PNL_INTERMEDIATE_SUBTOTAL_KEYS = new Set([
  "gross_profit",
  "total_revenue",
  "total_cos",
  "total_overheads",
]);
const PNL_LINE_ORDER = {
  confirmed_revenue: 1,
  pipeline_revenue: 2,
  nb_to_find: 3,
  total_revenue: 4,
  staff_del: 10,
  dir_costs: 11,
  exp_del: 12,
  restricted_cos: 13,
  total_cos: 14,
  staff_non_del: 20,
  exp_non_del: 21,
  dividends: 22,
  restricted_overheads: 23,
  total_overheads: 24,
};

function stripLessPrefix(label) {
  return String(label || "")
    .replace(/^less:\s*/i, "")
    .trim();
}

function isIntermediateSubtotalLabel(label) {
  const clean = normText(stripLessPrefix(label));
  return (
    clean === "gross profit" ||
    clean === "total revenue" ||
    clean === "total income" ||
    clean === "total turnover" ||
    clean === "total costs of sale" ||
    clean === "total cost of sales" ||
    clean === "total overheads" ||
    clean === "total outgoings" ||
    clean === "operating profit"
  );
}

function getPnlGroupForLineKey(lineKey, fallbackLabel = "") {
  let k = String(lineKey || "").trim();
  if (!k && fallbackLabel) {
    k = normalizeComparisonMetric(stripLessPrefix(fallbackLabel)).metricKey;
  }
  if (
    k === "confirmed_revenue" ||
    k === "pipeline_revenue" ||
    k === "nb_to_find" ||
    k === "total_revenue"
  ) {
    return "revenue";
  }
  if (
    k === "staff_del" ||
    k === "dir_costs" ||
    k === "exp_del" ||
    k === "restricted_cos" ||
    k === "total_cos"
  ) {
    return "cos";
  }
  if (
    k === "staff_non_del" ||
    k === "exp_non_del" ||
    k === "dividends" ||
    k === "restricted_overheads" ||
    k === "total_overheads"
  ) {
    return "overheads";
  }
  return "";
}

function isSensitivePnlLine(line) {
  if (!line || line.isRestrictedBucket) return false;
  const k = String(line.key || "").trim();
  if (PNL_SENSITIVE_LINE_KEYS.has(k)) return true;
  const clean = stripLessPrefix(line.label);
  const inferred = clean ? normalizeComparisonMetric(clean).metricKey : "";
  if (PNL_SENSITIVE_LINE_KEYS.has(inferred)) return true;
  const lower = clean.toLowerCase();
  return (
    lower.includes("staff costs") ||
    lower.includes("salar") ||
    lower.includes("dividend")
  );
}

function sanitizeSubLinesForSenior(subLines = [], metricKey = "", isSenior = false) {
  const safe = Array.isArray(subLines) ? subLines : [];
  const enrich = (sl) => {
    const sign = sl.sign === -1 || Number(sl.amount) < 0 && getPnlGroupForLineKey(sl.key, sl.label) !== "revenue" && PNL_PROFIT_COMPOSITE_METRICS.has(metricKey)
      ? -1
      : 1;
    const pnlGroup = sl.pnlGroup || getPnlGroupForLineKey(sl.key, sl.label);
    return {
      ...sl,
      cleanLabel: stripLessPrefix(sl.label),
      pnlGroup,
      sign,
      isRestrictedBucket: Boolean(sl.isRestrictedBucket),
    };
  };

  if (!isSenior || !PNL_ALL_COMPOSITE_METRICS.has(metricKey)) {
    return safe.map(enrich);
  }

  const out = [];
  let restrictedCosAmt = 0;
  let hasRestrictedCos = false;
  let restrictedOvhAmt = 0;
  let hasRestrictedOvh = false;

  safe.forEach((rawSl) => {
    if (!rawSl) return;
    const sl = enrich(rawSl);
    if (isSensitivePnlLine(sl)) {
      const amt = round2(Number(sl.amount) || 0);
      if (sl.pnlGroup === "cos" || sl.key === "staff_del") {
        restrictedCosAmt = round2(restrictedCosAmt + amt);
        hasRestrictedCos = true;
      } else {
        restrictedOvhAmt = round2(restrictedOvhAmt + amt);
        hasRestrictedOvh = true;
      }
      return;
    }
    if (sl.isRestrictedBucket) {
      const sanitized = { ...sl, ddType: "" };
      delete sanitized.entities;
      out.push(sanitized);
      return;
    }
    out.push(sl);
  });

  if (hasRestrictedCos && Math.abs(restrictedCosAmt) >= 0.5 && !out.some((x) => x.key === "restricted_cos")) {
    const sign = metricKey === "total_cos" ? 1 : -1;
    out.push({
      key: "restricted_cos",
      label: sign === 1 ? "Other costs of sale (restricted)" : "Less: Other costs of sale (restricted)",
      cleanLabel: "Other costs of sale (restricted)",
      amount: restrictedCosAmt,
      sign,
      ddType: "",
      pnlGroup: "cos",
      isRestrictedBucket: true,
    });
  }

  if (hasRestrictedOvh && Math.abs(restrictedOvhAmt) >= 0.5 && !out.some((x) => x.key === "restricted_overheads")) {
    const sign = metricKey === "total_overheads" ? 1 : -1;
    out.push({
      key: "restricted_overheads",
      label: sign === 1 ? "Other overhead costs (restricted)" : "Less: Other overhead costs (restricted)",
      cleanLabel: "Other overhead costs (restricted)",
      amount: restrictedOvhAmt,
      sign,
      ddType: "",
      pnlGroup: "overheads",
      isRestrictedBucket: true,
    });
  }

  return out;
}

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

function resolveCleanClientName(rawClient, rawName) {
  const cleanClient = String(rawClient || "").trim();
  if (!cleanClient) return "";
  if (isNoClientNamePlaceholder(cleanClient)) return NO_CLIENT_NAME_LABEL;
  if (normEntityName(cleanClient) === normEntityName(rawName)) return "";
  return cleanClient;
}

function stripClientPrefixFromJob(cleanClient, rawName, explicitJobName = "") {
  const expJob = String(explicitJobName || "").trim();
  if (expJob) return expJob;
  const raw = String(rawName || "").trim();
  if (!cleanClient || !raw || isNoClientNamePlaceholder(cleanClient)) return raw;
  const escaped = cleanClient.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = raw.replace(new RegExp(`^${escaped}\\s*[-–—:]\\s*`, "i"), "").trim();
  return stripped || raw;
}

function resolveStaffKind(it, sectionTitle = "", cleanClient = "") {
  if (it?.isJobDirectCost) return "";
  if (it?.staffKind === "employee" || it?.staffKind === "contractor") {
    return it.staffKind;
  }
  const secNorm = normEntityName(sectionTitle);
  const nameNorm = normEntityName(it?.name || it?.supplier || it?.title || "");
  if (!nameNorm || nameNorm.includes("adjustment")) return "";
  if (secNorm === "salaries" && nameNorm !== "employment allowance") {
    return "employee";
  }
  if (
    secNorm === "contractors" &&
    !cleanClient &&
    nameNorm !== "new business to find" &&
    !nameNorm.includes("making up cos")
  ) {
    return "contractor";
  }
  return "";
}

function formatEntityLabels(it, sectionTitle = "") {
  const rawName = String(it?.name || it?.supplier || it?.title || "").trim();
  const explicitVendor = String(it?.vendor || "").trim();
  const isDirectCostEntity = Boolean(it?.isDirectCost && explicitVendor);
  if (isDirectCostEntity) {
    const cleanClient = String(it?.client || "").trim();
    const cleanJobName = String(it?.jobName || "").trim();
    const jobLabel = String(it?.jobLabel || (cleanClient && cleanJobName ? `${cleanClient} – ${cleanJobName}` : cleanJobName)).trim();
    const staffKind = resolveStaffKind(it, sectionTitle, cleanClient);
    const displayLabel = jobLabel ? `${explicitVendor} (${jobLabel})` : explicitVendor;
    const summaryLabel =
      staffKind && displayLabel && !/\b(employee|contractor)\b/i.test(displayLabel)
        ? `${displayLabel} (${staffKind})`
        : displayLabel;
    return {
      rawName,
      vendor: explicitVendor,
      jobLabel,
      client: cleanClient,
      jobName: cleanJobName,
      staffKind,
      displayLabel,
      summaryLabel,
    };
  }
  const cleanClient = resolveCleanClientName(it?.client, rawName);
  const cleanJobName = cleanClient
    ? stripClientPrefixFromJob(cleanClient, rawName, it?.jobName)
    : "";
  const staffKind = resolveStaffKind(it, sectionTitle, cleanClient);

  const displayLabel = cleanClient
    ? cleanJobName
      ? `${cleanClient} — ${cleanJobName}`
      : cleanClient
    : rawName;

  const summaryBase = cleanClient
    ? cleanJobName
      ? `${cleanClient} – ${cleanJobName}`
      : cleanClient
    : rawName;

  const summaryLabel =
    staffKind && summaryBase && !/\b(employee|contractor)\b/i.test(summaryBase)
      ? `${summaryBase} (${staffKind})`
      : summaryBase;

  return {
    rawName,
    client: cleanClient,
    jobName: cleanJobName,
    staffKind,
    displayLabel,
    summaryLabel,
  };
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
    subClient = "",
    subStaffKind = "",
  } = options;

  const clean = normText(label);
  if (isExpandedSub && parentMetricKey) {
    const rawSubName = String(label || "Sub-item").trim();
    const cleanSubClient = resolveCleanClientName(subClient, rawSubName);
    const cleanSubJob = cleanSubClient ? stripClientPrefixFromJob(cleanSubClient, rawSubName) : "";
    let resolvedSubLabel = cleanSubClient
      ? cleanSubJob
        ? `${cleanSubClient} — ${cleanSubJob}`
        : cleanSubClient
      : rawSubName;
    if (
      (subStaffKind === "employee" || subStaffKind === "contractor") &&
      resolvedSubLabel &&
      !/\b(employee|contractor)\b/i.test(resolvedSubLabel)
    ) {
      resolvedSubLabel = `${resolvedSubLabel} (${subStaffKind})`;
    }
    return {
      metricKey: `sub::${parentMetricKey}::${normEntityName(label)}`,
      metricLabel: resolvedSubLabel,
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
    else if (clean === "tax payments" || clean === "tax transfers" || ddType === "cashTaxes") metricKey = "cash_taxes";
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
      return round2(rawVal);
    }
    // B02b-04: Do not multiply already-percentage-point values (when disp is "" on Q1-Q4 / FY totals) by 100
    return round2(rawVal);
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
  const pushItem = (it, sectionTitle = "", secMeta = null) => {
    if (!it) return;
    const rawName = String(it.name || it.supplier || it.title || "").trim();
    if (!rawName) return;
    const amt = Number(it.amount);
    if (!Number.isFinite(amt) || Math.abs(amt) < 0.005) return;
    const effectiveSecTitle = String(it.sectionTitle || sectionTitle || defaultSectionTitle || "").trim();
    const secNorm = normEntityName(effectiveSecTitle);
    const labels = formatEntityLabels(it, effectiveSecTitle);
    const nameNorm = normEntityName(labels.jobName || rawName);
    const clientPart = labels.client ? `::${normEntityName(labels.client)}` : "";
    const lineKey = String(it.lineKey || secMeta?.lineKey || "").trim();
    const lineLabel = String(it.lineLabel || secMeta?.lineLabel || "").trim();
    const pnlGroup = String(it.pnlGroup || secMeta?.pnlGroup || "").trim();
    const pnlSign = (it.pnlSign ?? secMeta?.pnlSign) === -1 ? -1 : 1;
    const rawAmount = Number.isFinite(Number(it.rawAmount)) ? round2(it.rawAmount) : round2(amt);
    const linePrefix = lineKey ? `${lineKey}::` : "";
    out.push({
      entityKey: `${linePrefix}${secNorm}::${labels.vendor ? `${normEntityName(labels.vendor)}::` : ""}${nameNorm}${clientPart}`,
      name: rawName,
      vendor: labels.vendor || "",
      jobLabel: labels.jobLabel || "",
      isDirectCost: Boolean(it.isDirectCost),
      client: labels.client,
      jobName: labels.jobName,
      staffKind: labels.staffKind,
      displayLabel: labels.displayLabel,
      summaryLabel: labels.summaryLabel,
      isJobDirectCost: Boolean(it.isJobDirectCost),
      subLabel: it.role ? String(it.role).trim() : it.payDateStr ? String(it.payDateStr).trim() : "",
      sectionTitle: effectiveSecTitle,
      pnlGroup,
      lineKey,
      lineLabel,
      pnlSign,
      rawAmount,
      amount: round2(amt),
      detail: it.detail ? String(it.detail).trim() : it.desc ? String(it.desc).trim() : "",
    });
  };

  if (Array.isArray(ddData.sections) && ddData.sections.length > 0) {
    ddData.sections.forEach((sec) => {
      if (!sec) return;
      const secTitle = String(sec.title || "").trim();
      if (secTitle.toLowerCase() === "monthly breakdown") return;
      const secMeta = sec.isCompositeLineSection
        ? {
            pnlGroup: sec.pnlGroup || "",
            lineKey: sec.lineKey || "",
            lineLabel: sec.lineLabel || stripLessPrefix(secTitle),
            pnlSign: sec.pnlSign === -1 ? -1 : 1,
          }
        : null;
      if (Array.isArray(sec.items) && sec.items.length > 0) {
        sec.items.forEach((it) => pushItem(it, secTitle, secMeta));
      } else if (!sec.isCompositeLineSection && Math.abs(Number(sec.amount) || 0) >= 0.005) {
        pushItem({ name: secTitle, amount: sec.amount }, secTitle, secMeta);
      }
    });
  } else if (Array.isArray(ddData.items)) {
    ddData.items.forEach((it) => pushItem(it, defaultSectionTitle, null));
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
  const effectiveSubLines = sanitizeSubLinesForSenior(subLines, metricKey, isSenior);
  const sections = [];

  for (const sl of effectiveSubLines) {
    if (!sl || Math.abs(Number(sl.amount) || 0) < 0.005) continue;
    const pnlGroup = sl.pnlGroup || getPnlGroupForLineKey(sl.key, sl.label);
    const lineLabel = sl.cleanLabel || stripLessPrefix(sl.label);
    const pnlSign = sl.sign === -1 ? -1 : 1;
    const lineKey = String(sl.key || "").trim();

    if (sl.isRestrictedBucket || (isSenior && isSensitivePnlLine(sl))) {
      sections.push({
        key: lineKey || sl.label,
        title: sl.label,
        amount: round2(sl.amount),
        isAccordion: false,
        items: [],
        isCompositeLineSection: true,
        isRestrictedBucket: true,
        pnlGroup,
        lineKey,
        lineLabel,
        pnlSign,
      });
      continue;
    }

    const slDdType = sl.ddType || getDeepDiveType(lineLabel) || getDeepDiveType(sl.label);
    const isRestrictedPayrollSub = Boolean(
      isSenior &&
        (slDdType === "cashSalaries" ||
          slDdType === "cashDividends" ||
          slDdType === "staffDel" ||
          slDdType === "staffNonDel")
    );
    if (isRestrictedPayrollSub) {
      sections.push({
        key: lineKey || sl.label,
        title: sl.label,
        amount: round2(sl.amount),
        isAccordion: false,
        items: [],
        isCompositeLineSection: true,
        isRestrictedBucket: true,
        pnlGroup,
        lineKey,
        lineLabel,
        pnlSign,
      });
      continue;
    }

    let rawExtracted = [];
    if (Array.isArray(sl.entities) && sl.entities.length > 0) {
      rawExtracted = sl.entities.map((it) => ({
        ...it,
        sectionTitle: it.sectionTitle || lineLabel || sl.label,
      }));
    } else if (
      isBudget &&
      budgetBreakdown &&
      (slDdType === "staffDel" || slDdType === "staffNonDel" || slDdType === "expDel" || slDdType === "expNonDel")
    ) {
      const bdd = buildBudgetDeepDiveData({
        ddType: slDdType,
        periodLabel,
        yearIndex,
        monthIndex,
        cellValue: pnlSign === -1 ? Math.abs(sl.amount) : sl.amount,
        breakdown: budgetBreakdown,
        isRestricted: Boolean(isSenior),
      });
      if (bdd) {
        rawExtracted = extractEntitiesFromDeepDive(bdd, lineLabel || sl.label);
      }
    } else if (!isBudget && keyData && yearIndex !== 0 && slDdType) {
      const dd = buildDeepDiveData({
        ddType: slDdType,
        periodLabel,
        monthIndex,
        cellValue: pnlSign === -1 ? Math.abs(sl.amount) : sl.amount,
        yearIndex,
        targetDate,
        aggregateCount,
        keyData,
        isIncomeMode,
        isRestricted: Boolean(isSenior),
        isScenarioView,
        scenariosConfig,
        cellNote: sl.cellNote || "",
        flatBreakdown: sl.flatBreakdown || null,
      });
      rawExtracted = extractEntitiesFromDeepDive(dd, lineLabel || sl.label);
    }

    const childItems = rawExtracted.map((it) => {
      const rawAmt = round2(Number(it.rawAmount ?? it.amount) || 0);
      const signedAmt = pnlSign === -1 ? round2(-rawAmt) : rawAmt;
      return {
        ...it,
        rawAmount: rawAmt,
        amount: signedAmt,
        pnlGroup,
        lineKey,
        lineLabel,
        pnlSign,
      };
    });

    sections.push({
      key: lineKey || sl.label,
      title: sl.label,
      amount: round2(sl.amount),
      isAccordion: childItems.length > 0,
      items: childItems,
      isCompositeLineSection: true,
      isRestrictedBucket: false,
      pnlGroup,
      lineKey,
      lineLabel,
      pnlSign,
    });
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

  const readMetricVal = (targetKey) => {
    const r = findByMetric(targetKey);
    if (!r || r.isRedacted) return 0;
    const v = readRowValue(r);
    return Number.isFinite(v) ? v : 0;
  };

  const pushIfRow = (arr, targetKey, sign = 1, prefix = "", pnlGroup = "", noGpMode = false) => {
    const r = findByMetric(targetKey);
    if (!r || r.isRedacted) return 0;
    const val = readRowValue(r);
    if (!Number.isFinite(val) || Math.abs(val) < 0.005) return 0;
    const ddType = r.ddType || getDeepDiveType(r.label, { isNoGrossProfitMode: noGpMode });
    const resolvedGroup = pnlGroup || getPnlGroupForLineKey(targetKey, r.label);
    arr.push({
      key: targetKey,
      label: prefix ? `${prefix}${r.label}` : r.label,
      cleanLabel: r.label,
      amount: round2(val * sign),
      sign,
      ddType,
      pnlGroup: resolvedGroup,
      isRestrictedBucket: false,
    });
    return round2(val);
  };

  const out = [];
  const pushRevenueLeaves = () => {
    const before = out.length;
    let sum = 0;
    sum += pushIfRow(out, "confirmed_revenue", 1, "", "revenue");
    sum += pushIfRow(out, "pipeline_revenue", 1, "", "revenue");
    sum += pushIfRow(out, "nb_to_find", 1, "", "revenue");
    if (out.length === before) {
      sum += pushIfRow(out, "total_revenue", 1, "", "revenue");
    }
    return round2(sum);
  };

  const pushCosLeaves = (sign = -1, prefix = "Less: ") => {
    if (isSenior) {
      const dirVal = pushIfRow(out, "dir_costs", sign, prefix, "cos");
      const expVal = pushIfRow(out, "exp_del", sign, prefix, "cos");
      const visibleAbs = round2(dirVal + expVal);
      const totalCosRowVal = readMetricVal("total_cos");
      const revTotalFallback =
        readMetricVal("total_revenue") ||
        round2(readMetricVal("confirmed_revenue") + readMetricVal("pipeline_revenue") + readMetricVal("nb_to_find"));
      const totalCosAbs =
        Math.abs(totalCosRowVal) >= 0.005
          ? totalCosRowVal
          : Math.abs(readMetricVal("gross_profit")) >= 0.005
            ? round2(revTotalFallback - readMetricVal("gross_profit"))
            : visibleAbs;
      const restrictedAbs = round2(totalCosAbs - visibleAbs);
      if (Math.abs(restrictedAbs) >= 0.5) {
        out.push({
          key: "restricted_cos",
          label: `${prefix}Other costs of sale (restricted)`,
          cleanLabel: "Other costs of sale (restricted)",
          amount: round2(restrictedAbs * sign),
          sign,
          ddType: "",
          pnlGroup: "cos",
          isRestrictedBucket: true,
        });
      }
      return;
    }

    const before = out.length;
    pushIfRow(out, "staff_del", sign, prefix, "cos");
    pushIfRow(out, "dir_costs", sign, prefix, "cos");
    pushIfRow(out, "exp_del", sign, prefix, "cos");
    if (out.length === before) {
      pushIfRow(out, "total_cos", sign, prefix, "cos");
    }
  };

  const pushOverheadLeaves = (sign = -1, prefix = "Less: ", hasGp = true) => {
    if (isSenior) {
      const expVal = pushIfRow(out, "exp_non_del", sign, prefix, "overheads");
      const totalOvhRowVal = readMetricVal("total_overheads");
      const revTotalFallback =
        readMetricVal("total_revenue") ||
        round2(readMetricVal("confirmed_revenue") + readMetricVal("pipeline_revenue") + readMetricVal("nb_to_find"));
      const preOvhProfit = hasGp ? readMetricVal("gross_profit") : revTotalFallback;
      const totalOvhAbs =
        Math.abs(totalOvhRowVal) >= 0.005
          ? totalOvhRowVal
          : Math.abs(readMetricVal("op_profit")) >= 0.005
            ? round2(preOvhProfit - readMetricVal("op_profit"))
            : expVal;
      const restrictedAbs = round2(totalOvhAbs - expVal);
      if (Math.abs(restrictedAbs) >= 0.5) {
        out.push({
          key: "restricted_overheads",
          label: `${prefix}Other overhead costs (restricted)`,
          cleanLabel: "Other overhead costs (restricted)",
          amount: round2(restrictedAbs * sign),
          sign,
          ddType: "",
          pnlGroup: "overheads",
          isRestrictedBucket: true,
        });
      }
      return;
    }

    const noGp = !hasGp;
    const before = out.length;
    pushIfRow(out, "staff_non_del", sign, prefix, "overheads", noGp);
    pushIfRow(out, "exp_non_del", sign, prefix, "overheads", noGp);
    pushIfRow(out, "dividends", sign, prefix, "overheads", noGp);
    if (out.length === before) {
      pushIfRow(out, "total_overheads", sign, prefix, "overheads", noGp);
    }
  };

  if (metricKey === "total_revenue") {
    pushIfRow(out, "confirmed_revenue", 1, "", "revenue");
    pushIfRow(out, "pipeline_revenue", 1, "", "revenue");
    pushIfRow(out, "nb_to_find", 1, "", "revenue");
  } else if (metricKey === "total_cos") {
    pushCosLeaves(1, "");
  } else if (metricKey === "gross_profit") {
    pushRevenueLeaves();
    pushCosLeaves(-1, "Less: ");
  } else if (metricKey === "total_overheads") {
    const hasGpForTotalOvh = Boolean(findByMetric("gross_profit"));
    pushOverheadLeaves(1, "", hasGpForTotalOvh);
  } else if (metricKey === "op_profit") {
    const hasGp = Boolean(findByMetric("gross_profit"));
    pushRevenueLeaves();
    if (hasGp) {
      pushCosLeaves(-1, "Less: ");
    }
    pushOverheadLeaves(-1, "Less: ", hasGp);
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
  subClient = "",
  subStaffKind = "",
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
  cashBridgeTimeline = null,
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
    subClient,
    subStaffKind,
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

  resolvedSubLines = sanitizeSubLinesForSenior(resolvedSubLines, norm.metricKey, isSenior);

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
    const isCompositePnl = PNL_ALL_COMPOSITE_METRICS.has(norm.metricKey);
    if (!isSenior || isCompositePnl || !norm.containsSensitivePayroll) {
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

  if (isSenior && norm.containsSensitivePayroll) {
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
    cashBridgeTimeline: cashBridgeTimeline || null,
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

  let nextTimeline = snapshot.cashBridgeTimeline || null;
  if (nextTimeline?.months?.length && keyData) {
    let timelineChanged = false;
    const nextMonths = nextTimeline.months.map((m) => {
      const lines = (m.lines || []).map((l) => {
        if (!l?.ddType || (l.entities && l.entities.length > 0)) return l;
        const mDate = m.targetDateMs ? new Date(m.targetDateMs) : targetDate || new Date();
        const dd = buildDeepDiveData({
          ddType: l.ddType,
          periodLabel: m.periodLabel || snapshot.periodLabel,
          monthIndex: m.monthIdx ?? snapshot.monthIdx ?? 0,
          cellValue: l.amount,
          yearIndex: 1,
          targetDate: mDate,
          keyData,
          isRestricted: Boolean(isSenior),
          cellNote: l.cellNote || "",
          flatBreakdown: l.flatBreakdown || null,
        });
        const hydratedEnts = extractEntitiesFromDeepDive(dd, l.label);
        if (hydratedEnts.length > 0) timelineChanged = true;
        return { ...l, entities: hydratedEnts };
      });
      return { ...m, lines };
    });
    if (timelineChanged) {
      nextTimeline = { ...nextTimeline, months: nextMonths };
    }
  }

  return {
    ...snapshot,
    subLines: hydrated.subLines?.length ? hydrated.subLines : snapshot.subLines,
    entities: hydrated.entities?.length ? hydrated.entities : snapshot.entities,
    cashBridgeTimeline: nextTimeline,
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
    const norm = normalizeComparisonMetric(matchingRow.label);
    if (norm.valueKind === "percent" && totalRevRow) {
      let numSum = 0;
      let revSum = 0;
      let numRow = null;
      if (norm.metricKey === "gp_margin") {
        numRow = yr.rows.find((r) => normalizeComparisonMetric(r?.label).metricKey === "gross_profit");
      } else if (norm.metricKey === "op_margin") {
        numRow = yr.rows.find((r) => normalizeComparisonMetric(r?.label).metricKey === "op_profit");
      } else if (norm.metricKey === "overheads_pct") {
        numRow = yr.rows.find((r) => normalizeComparisonMetric(r?.label).metricKey === "total_overheads");
      }
      for (let i = monthIdx; i <= endIdx; i++) {
        if (matchingRow.monthlyValues?.[i] === "—") return null;
        if (numRow) numSum += getPerformanceRowNumericValue(numRow, i, thousandsSeparator);
        revSum += getPerformanceRowNumericValue(totalRevRow, i, thousandsSeparator);
      }
      if (numRow) {
        rawVal = Math.abs(revSum) >= 0.005 ? (numSum / revSum) * 100 : 0;
      } else {
        let pctSum = 0;
        let cnt = 0;
        for (let i = monthIdx; i <= endIdx; i++) {
          pctSum += getPerformanceRowNumericValue(matchingRow, i, thousandsSeparator);
          cnt++;
        }
        rawVal = cnt > 0 ? pctSum / cnt : 0;
      }
    } else {
      for (let i = monthIdx; i <= endIdx; i++) {
        if (matchingRow.monthlyValues?.[i] === "—") return null;
        rawVal += getPerformanceRowNumericValue(matchingRow, i, thousandsSeparator);
      }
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
  const fyLabel = resolveCalendarFyLabel({
    rawHeader: typedYear?.fyLabel || performanceData?.years?.[budgetYearIdx + 1]?.fyLabel,
    months: headerMonths,
    fallback: `FY${26 + budgetYearIdx}`,
  });

  if (typedRows.length > 0) {
    const matched = typedRows.find((r) => {
      const lbl = String(r?.label || "").trim();
      if (!lbl || lbl.toLowerCase() === "hide") return false;
      return normalizeComparisonMetric(lbl, { explicitMetricKey: r.metricKey }).metricKey === metricKey;
    });
    if (!matched || matched.isRedacted) return null;
    const readVal = (r) => {
      if (!r) return 0;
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
    const matchedNorm = normalizeComparisonMetric(matched.label, { explicitMetricKey: matched.metricKey });
    let rawVal = readVal(matched);
    let numeratorVal = null;
    let denominatorVal = null;
    if (matchedNorm.valueKind === "percent") {
      const totalRevRow = typedRows.find((r) => normalizeComparisonMetric(r?.label, { explicitMetricKey: r.metricKey }).metricKey === "total_revenue");
      const numKeyMap = { gp_margin: "gross_profit", op_margin: "op_profit", overheads_pct: "total_overheads" };
      const numMetricKey = numKeyMap[matchedNorm.metricKey];
      const numRow = numMetricKey
        ? typedRows.find((r) => normalizeComparisonMetric(r?.label, { explicitMetricKey: r.metricKey }).metricKey === numMetricKey)
        : null;
      if (monthIdx === -1 && numRow && totalRevRow) {
        numeratorVal = readVal(numRow);
        denominatorVal = readVal(totalRevRow);
        rawVal = Math.abs(denominatorVal) >= 0.005 ? (numeratorVal / denominatorVal) * 100 : 0;
      } else if (numRow && totalRevRow) {
        numeratorVal = readVal(numRow);
        denominatorVal = readVal(totalRevRow);
      }
    }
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
      numeratorVal,
      denominatorVal,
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
    if (idx < 0) return 0;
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
  const legacyNorm = normalizeComparisonMetric(rowHit[0]);
  let rawVal = readLegacy(rIdx);
  let legacyNumVal = null;
  let legacyDenVal = null;
  if (legacyNorm.valueKind === "percent") {
    const revIdx = rawVals.findIndex((r) => normalizeComparisonMetric(r?.[0]).metricKey === "total_revenue");
    const numKeyMap = { gp_margin: "gross_profit", op_margin: "op_profit", overheads_pct: "total_overheads" };
    const targetNumKey = numKeyMap[legacyNorm.metricKey];
    const numIdx = targetNumKey
      ? rawVals.findIndex((r) => normalizeComparisonMetric(r?.[0]).metricKey === targetNumKey)
      : -1;
    if (monthIdx === -1 && revIdx >= 0 && numIdx >= 0) {
      legacyNumVal = readLegacy(numIdx);
      legacyDenVal = readLegacy(revIdx);
      rawVal = Math.abs(legacyDenVal) >= 0.005 ? (legacyNumVal / legacyDenVal) * 100 : 0;
    } else if (revIdx >= 0 && numIdx >= 0) {
      legacyNumVal = readLegacy(numIdx);
      legacyDenVal = readLegacy(revIdx);
    }
  }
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
    numeratorVal: legacyNumVal,
    denominatorVal: legacyDenVal,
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

function collectCashWindowAggregation(monthsSlice = [], isSenior = false) {
  const lineMap = new Map();
  const entMap = new Map();

  for (const m of monthsSlice) {
    for (const l of m.lines || []) {
      const amt = round2(l?.amount || 0);
      if (Math.abs(amt) < 0.005) continue;
      const lineKey = l.key || normEntityName(l.label);
      const prevLine = lineMap.get(lineKey) || {
        key: lineKey,
        label: l.label,
        ddType: l.ddType || "",
        amount: 0,
        taxMap: new Map(),
      };
      prevLine.amount = round2(prevLine.amount + amt);

      if (l.ddType === "cashTaxes") {
        if (Array.isArray(l.flatBreakdown?.baseItems) && l.flatBreakdown.baseItems.length > 0) {
          for (const bi of l.flatBreakdown.baseItems) {
            const biAmt = round2(bi?.amount || 0);
            if (Math.abs(biAmt) < 0.005) continue;
            const tLbl = String(bi.title || "Tax").trim();
            prevLine.taxMap.set(tLbl, round2((prevLine.taxMap.get(tLbl) || 0) + biAmt));
          }
          const adjAmt = round2(l.flatBreakdown.adjTotal || 0);
          if (Math.abs(adjAmt) >= 0.005) {
            prevLine.taxMap.set("Tax adjustment", round2((prevLine.taxMap.get("Tax adjustment") || 0) + adjAmt));
          }
        } else if (Array.isArray(l.entities) && l.entities.length > 0) {
          for (const te of l.entities) {
            const teAmt = round2(te?.amount || 0);
            if (Math.abs(teAmt) < 0.005) continue;
            const tLbl = String(te.name || "Tax").trim();
            if (normEntityName(tLbl) !== "tax payments" && normEntityName(tLbl) !== "tax transfers") {
              prevLine.taxMap.set(tLbl, round2((prevLine.taxMap.get(tLbl) || 0) + teAmt));
            }
          }
        }
      }

      lineMap.set(lineKey, prevLine);

      const isRestrictedPayrollLine = Boolean(
        isSenior &&
          (l.ddType === "cashSalaries" ||
            l.ddType === "cashDividends" ||
            normEntityName(l.label) === "salaries" ||
            normEntityName(l.label) === "dividends as salary")
      );
      if (isRestrictedPayrollLine) continue;

      const rawEnts = Array.isArray(l.entities) ? l.entities : [];
      const lineNorm = normEntityName(l.label);
      for (const ent of rawEnts) {
        const entAmt = round2(ent?.amount || 0);
        if (Math.abs(entAmt) < 0.005) continue;
        const entNorm = normEntityName(ent.displayLabel || ent.name);
        if (rawEnts.length === 1 && entNorm === lineNorm) continue;

        const ek = ent.entityKey || `${lineNorm}::${entNorm}`;
        const prevEnt = entMap.get(ek);
        if (prevEnt) {
          prevEnt.amount = round2(prevEnt.amount + entAmt);
        } else {
          const labels = formatEntityLabels(ent, ent.sectionTitle || l.label);
          entMap.set(ek, {
            ...ent,
            entityKey: ek,
            client: ent.client || labels.client,
            jobName: ent.jobName || labels.jobName,
            staffKind: ent.staffKind || labels.staffKind,
            displayLabel: ent.displayLabel || labels.displayLabel,
            summaryLabel: ent.summaryLabel || labels.summaryLabel,
            sectionTitle: ent.sectionTitle || l.label,
            amount: entAmt,
          });
        }
      }
    }
  }

  const lines = Array.from(lineMap.values())
    .filter((l) => Math.abs(l.amount) >= 0.5)
    .map((l) => ({
      key: l.key,
      label: l.label,
      ddType: l.ddType,
      amount: round2(l.amount),
      taxSubItems: Array.from(l.taxMap.entries())
        .filter(([, v]) => Math.abs(v) >= 0.5)
        .map(([label, amount]) => ({ label, amount: round2(amount) }))
        .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)),
    }));

  const entities = Array.from(entMap.values()).filter((e) => Math.abs(e.amount) >= 0.5);
  return { lines, entities };
}

function diffCashBalancePair(snapA, snapB, isSenior = false) {
  const isClosingPair = snapA.metricKey === "cash_closing" && snapB.metricKey === "cash_closing";
  const isOpeningPair = snapA.metricKey === "cash_opening" && snapB.metricKey === "cash_opening";
  if (!isClosingPair && !isOpeningPair) return null;

  const tlA = snapA.cashBridgeTimeline;
  const tlB = snapB.cashBridgeTimeline;
  const sameSeries =
    snapA.sourceType === snapB.sourceType && (snapA.scenarioKey || "base") === (snapB.scenarioKey || "base");

  // Case 1: Same cashflow series across two months -> bridge intervening cash inflows & outflows
  if (sameSeries) {
    const timeline = tlB?.months?.length ? tlB : tlA;
    if (!timeline?.months?.length || typeof snapA.monthIdx !== "number" || typeof snapB.monthIdx !== "number") {
      return null;
    }
    if (snapA.monthIdx === snapB.monthIdx) return null;

    const rawDelta = round2(snapB.rawValue - snapA.rawValue);
    const lowM = Math.min(snapA.monthIdx, snapB.monthIdx);
    const highM = Math.max(snapA.monthIdx, snapB.monthIdx);
    const startM = isOpeningPair ? lowM : lowM + 1;
    const endM = isOpeningPair ? highM - 1 : highM;
    const direction = snapB.monthIdx > snapA.monthIdx ? 1 : -1;
    const chronologicalDelta = direction === 1 ? rawDelta : -rawDelta;

    const windowMonths = timeline.months.slice(Math.max(0, startM), endM + 1);
    if (windowMonths.length === 0) return null;

    const windowLabel =
      windowMonths.length === 1
        ? windowMonths[0].periodLabel
        : `${windowMonths[0].periodLabel} – ${windowMonths[windowMonths.length - 1].periodLabel}`;

    const { lines, entities } = collectCashWindowAggregation(windowMonths, isSenior);

    const inflowLines = lines.filter((l) => l.amount > 0).sort((a, b) => b.amount - a.amount);
    const outflowLines = lines.filter((l) => l.amount < 0).sort((a, b) => a.amount - b.amount);

    let totalInflows = round2(inflowLines.reduce((s, l) => s + l.amount, 0));
    let totalOutflows = round2(outflowLines.reduce((s, l) => s + l.amount, 0));
    let windowNet = round2(totalInflows + totalOutflows);

    const reconResidual = round2(chronologicalDelta - windowNet);
    if (Math.abs(reconResidual) >= 2) {
      const adjLine = {
        key: "balance_recon_adj",
        label: "Opening/actual balance adjustment",
        ddType: "",
        amount: reconResidual,
        taxSubItems: [],
      };
      if (reconResidual > 0) {
        inflowLines.push(adjLine);
        inflowLines.sort((a, b) => b.amount - a.amount);
      } else {
        outflowLines.push(adjLine);
        outflowLines.sort((a, b) => a.amount - b.amount);
      }
      totalInflows = round2(inflowLines.reduce((s, l) => s + l.amount, 0));
      totalOutflows = round2(outflowLines.reduce((s, l) => s + l.amount, 0));
      windowNet = round2(totalInflows + totalOutflows);
    }

    const cashInflows = entities.filter((e) => e.amount > 0).sort((a, b) => b.amount - a.amount);
    const cashOutflows = entities.filter((e) => e.amount < 0).sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));

    return {
      rawDelta,
      bridgeMode: "cash_balance_window",
      bridgeDirection: direction,
      windowLabel,
      startBalance: direction === 1 ? snapA.rawValue : snapB.rawValue,
      endBalance: direction === 1 ? snapB.rawValue : snapA.rawValue,
      startPeriodLabel: direction === 1 ? snapA.periodLabel : snapB.periodLabel,
      endPeriodLabel: direction === 1 ? snapB.periodLabel : snapA.periodLabel,
      totalInflows,
      totalOutflows,
      windowNet,
      bridgeLines: [...inflowLines, ...outflowLines],
      cashOutflows,
      cashInflows,
      blockSensitiveDrivers: false,
      subLineDiffs: [],
      added: [],
      removed: [],
      changed: [],
      unchanged: [],
      unchangedTotal: 0,
      residualDelta: round2(chronologicalDelta - windowNet),
      residualReason: "",
    };
  }

  // Case 2: Different series or scenarios (e.g. Excl pipeline vs Incl pipeline, Baseline vs Scenario)
  if (!tlA?.months?.length || !tlB?.months?.length) return null;
  if (typeof snapA.monthIdx !== "number" || typeof snapB.monthIdx !== "number") return null;

  const endIdxA = isOpeningPair ? snapA.monthIdx - 1 : snapA.monthIdx;
  const endIdxB = isOpeningPair ? snapB.monthIdx - 1 : snapB.monthIdx;
  const aggA = collectCashWindowAggregation(endIdxA >= 0 ? tlA.months.slice(0, endIdxA + 1) : [], isSenior);
  const aggB = collectCashWindowAggregation(endIdxB >= 0 ? tlB.months.slice(0, endIdxB + 1) : [], isSenior);

  const open0A = round2(tlA.months[0]?.opening || 0);
  const open0B = round2(tlB.months[0]?.opening || 0);
  if (Math.abs(open0B - open0A) >= 1) {
    /** @type {any[]} */ (aggA.lines).push({ key: "initial_opening_balance", label: "Starting opening balance", amount: open0A });
    /** @type {any[]} */ (aggB.lines).push({ key: "initial_opening_balance", label: "Starting opening balance", amount: open0B });
  }

  return {
    bridgeMode: "cash_cumulative_diff",
    virtualSubLinesA: aggA.lines,
    virtualSubLinesB: aggB.lines,
    virtualEntitiesA: aggA.entities,
    virtualEntitiesB: aggB.entities,
  };
}

/**
 * Diffs constituent sub-lines and entity lists between two snapshots of a compatible metric.
 */
function diffPairDrivers(snapA, snapB, isSenior = false) {
  const cashBridge = diffCashBalancePair(snapA, snapB, isSenior);
  if (cashBridge && cashBridge.bridgeMode === "cash_balance_window") {
    return cashBridge;
  }

  const effSnapA =
    cashBridge?.bridgeMode === "cash_cumulative_diff"
      ? { ...snapA, subLines: cashBridge.virtualSubLinesA, entities: cashBridge.virtualEntitiesA }
      : snapA;
  const effSnapB =
    cashBridge?.bridgeMode === "cash_cumulative_diff"
      ? { ...snapB, subLines: cashBridge.virtualSubLinesB, entities: cashBridge.virtualEntitiesB }
      : snapB;

  const sameMetric = effSnapA.metricKey === effSnapB.metricKey;
  const isProfitComposite = Boolean(sameMetric && PNL_PROFIT_COMPOSITE_METRICS.has(effSnapA.metricKey));
  const isLineComposite = Boolean(sameMetric && PNL_LINE_COMPOSITE_METRICS.has(effSnapA.metricKey));
  const isPnlComposite = isProfitComposite || isLineComposite;

  const rawDelta = round2(effSnapB.rawValue - effSnapA.rawValue);
  const blockSensitiveDrivers = Boolean(
    isSenior &&
      !isPnlComposite &&
      (effSnapA.containsSensitivePayroll || effSnapB.containsSensitivePayroll)
  );

  // 1. Constituent sub-line diff (sanitized for Senior & stripped of redundant intermediate subtotals)
  const subLineDiffs = [];
  const rawSubA = sanitizeSubLinesForSenior(effSnapA.subLines || [], effSnapA.metricKey, isSenior);
  const rawSubB = sanitizeSubLinesForSenior(effSnapB.subLines || [], effSnapB.metricKey, isSenior);

  const dropRedundantIntermediateLines = (list) => {
    if (!isPnlComposite || list.length === 0) return list;
    const keysPresent = new Set(list.map((s) => s.key));
    const hasRevLeaves = keysPresent.has("confirmed_revenue") || keysPresent.has("pipeline_revenue") || keysPresent.has("nb_to_find");
    const hasCosLeaves = keysPresent.has("staff_del") || keysPresent.has("dir_costs") || keysPresent.has("exp_del") || keysPresent.has("restricted_cos");
    const hasOvhLeaves = keysPresent.has("staff_non_del") || keysPresent.has("exp_non_del") || keysPresent.has("dividends") || keysPresent.has("restricted_overheads");
    return list.filter((s) => {
      if (s.key === "gross_profit" && (hasRevLeaves || hasCosLeaves)) return false;
      if (s.key === "total_revenue" && hasRevLeaves) return false;
      if (s.key === "total_cos" && hasCosLeaves) return false;
      if (s.key === "total_overheads" && hasOvhLeaves) return false;
      return true;
    });
  };

  const cleanSubA = dropRedundantIntermediateLines(rawSubA);
  const cleanSubB = dropRedundantIntermediateLines(rawSubB);

  if (cleanSubA.length > 0 || cleanSubB.length > 0) {
    const mapA = new Map();
    const mapB = new Map();
    cleanSubA.forEach((s) => mapA.set(s.key || normEntityName(s.cleanLabel || s.label), s));
    cleanSubB.forEach((s) => mapB.set(s.key || normEntityName(s.cleanLabel || s.label), s));
    const allKeys = new Set([...mapA.keys(), ...mapB.keys()]);
    allKeys.forEach((k) => {
      const sa = mapA.get(k);
      const sb = mapB.get(k);
      const valA = round2(sa?.amount || 0);
      const valB = round2(sb?.amount || 0);
      const d = round2(valB - valA);
      const rawLabel = sb?.cleanLabel || sa?.cleanLabel || stripLessPrefix(sb?.label || sa?.label || k);
      const pnlGroup = sb?.pnlGroup || sa?.pnlGroup || getPnlGroupForLineKey(k, rawLabel);
      const sign = isProfitComposite && (sb?.sign === -1 || sa?.sign === -1 || pnlGroup === "cos" || pnlGroup === "overheads") ? -1 : 1;
      const lineAmountA = sign === -1 ? round2(-valA) : valA;
      const lineAmountB = sign === -1 ? round2(-valB) : valB;
      const lineDelta = round2(lineAmountB - lineAmountA);
      subLineDiffs.push({
        key: k,
        label: rawLabel,
        displayLabel: sb?.label || sa?.label || rawLabel,
        pnlGroup,
        sign,
        isRestrictedBucket: Boolean(sb?.isRestrictedBucket || sa?.isRestrictedBucket),
        amountA: valA,
        amountB: valB,
        delta: d,
        lineAmountA,
        lineAmountB,
        lineDelta,
        profitDelta: isProfitComposite ? d : null,
      });
    });
    if (isPnlComposite) {
      subLineDiffs.sort((x, y) => {
        const ox = PNL_LINE_ORDER[x.key] ?? 99;
        const oy = PNL_LINE_ORDER[y.key] ?? 99;
        return ox !== oy ? ox - oy : Math.abs(y.delta) - Math.abs(x.delta);
      });
    } else {
      subLineDiffs.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
    }
  }

  // 2. Entity diff
  const added = [];
  const removed = [];
  const changed = [];
  const unchanged = [];

  const filterEntityForComparison = (it) => {
    if (!it) return false;
    if (isPnlComposite && isIntermediateSubtotalLabel(it.displayLabel || it.name)) {
      return false;
    }
    if (isSenior) {
      const k = String(it.lineKey || "").trim();
      if (PNL_SENSITIVE_LINE_KEYS.has(k)) return false;
      const secN = normEntityName(it.sectionTitle || it.lineLabel || "");
      if (secN === "salaries" || secN.includes("dividend") || secN.includes("staff costs")) return false;
    }
    return true;
  };

  if (!blockSensitiveDrivers && ((effSnapA.entities?.length || 0) > 0 || (effSnapB.entities?.length || 0) > 0)) {
    const aggregateEntities = (list = []) => {
      const m = new Map();
      list.forEach((it) => {
        if (!filterEntityForComparison(it)) return;
        const k = it.entityKey || `${normEntityName(it.sectionTitle)}::${normEntityName(it.name)}`;
        const prev = m.get(k);
        if (prev) {
          prev.amount = round2(prev.amount + (Number(it.amount) || 0));
          prev.rawAmount = round2((Number(prev.rawAmount) || 0) + (Number(it.rawAmount ?? it.amount) || 0));
        } else {
          m.set(k, {
            ...it,
            entityKey: k,
            amount: round2(it.amount),
            rawAmount: round2(it.rawAmount ?? it.amount),
          });
        }
      });
      return m;
    };

    const entA = aggregateEntities(effSnapA.entities);
    const entB = aggregateEntities(effSnapB.entities);
    const allEntKeys = new Set([...entA.keys(), ...entB.keys()]);

    allEntKeys.forEach((k) => {
      const aItem = entA.get(k);
      const bItem = entB.get(k);
      const valA = round2(aItem?.amount || 0);
      const valB = round2(bItem?.amount || 0);
      const d = round2(valB - valA);
      const meta = {
        ...(aItem || {}),
        ...(bItem || {}),
        client: bItem?.client || aItem?.client || "",
        jobName: bItem?.jobName || aItem?.jobName || "",
        staffKind: bItem?.staffKind || aItem?.staffKind || "",
        sectionTitle: bItem?.sectionTitle || aItem?.sectionTitle || "",
        lineKey: bItem?.lineKey || aItem?.lineKey || "",
        lineLabel: bItem?.lineLabel || aItem?.lineLabel || "",
        pnlGroup:
          bItem?.pnlGroup ||
          aItem?.pnlGroup ||
          getPnlGroupForLineKey(bItem?.lineKey || aItem?.lineKey, bItem?.sectionTitle || aItem?.sectionTitle),
        pnlSign: (bItem?.pnlSign ?? aItem?.pnlSign) === -1 ? -1 : 1,
      };
      const labels = formatEntityLabels(meta, meta.sectionTitle);
      const lineAmountA = meta.pnlSign === -1 ? round2(-valA) : valA;
      const lineAmountB = meta.pnlSign === -1 ? round2(-valB) : valB;
      const lineDelta = round2(lineAmountB - lineAmountA);

      let changeStatus = "unchanged";
      if (Math.abs(valA) < 0.01 && Math.abs(valB) >= 0.5) changeStatus = "added";
      else if (Math.abs(valB) < 0.01 && Math.abs(valA) >= 0.5) changeStatus = "removed";
      else if (Math.abs(d) >= 0.5) changeStatus = "changed";

      const baseObj = {
        entityKey: k,
        name: meta.name,
        client: labels.client,
        jobName: labels.jobName,
        staffKind: labels.staffKind,
        displayLabel: meta.displayLabel || labels.displayLabel,
        summaryLabel: meta.summaryLabel || labels.summaryLabel,
        subLabel: meta.subLabel || "",
        sectionTitle: meta.sectionTitle || "",
        lineKey: meta.lineKey,
        lineLabel: meta.lineLabel || stripLessPrefix(meta.sectionTitle),
        pnlGroup: meta.pnlGroup,
        pnlSign: meta.pnlSign,
        detailA: aItem?.detail || "",
        detailB: bItem?.detail || "",
        amountA: valA,
        amountB: valB,
        delta: d,
        lineAmountA,
        lineAmountB,
        lineDelta,
        profitDelta: isProfitComposite ? d : null,
        changeStatus,
      };

      if (changeStatus === "added") added.push(baseObj);
      else if (changeStatus === "removed") removed.push(baseObj);
      else if (changeStatus === "changed") changed.push(baseObj);
      else unchanged.push(baseObj);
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
  const allMovers = [...added, ...removed, ...changed];

  let bridgeMode = null;
  let pnlGroups = [];
  let unitemizedLineLabels = [];
  let unitemizedNote = "";
  const hasRestrictedComponent = subLineDiffs.some((s) => s.isRestrictedBucket);

  if (isProfitComposite && (subLineDiffs.length > 0 || hasAnyEntities)) {
    bridgeMode = "pnl_profit_bridge";
    const groupDefs = [
      { key: "revenue", groupLabel: "Revenue", moversTitle: "Revenue movers", sign: 1 },
      { key: "cos", groupLabel: "Costs of sale", moversTitle: "Costs of sale movers", sign: -1 },
      { key: "overheads", groupLabel: "Overheads", moversTitle: "Overhead movers", sign: -1 },
    ];
    groupDefs.forEach((gd) => {
      const lines = subLineDiffs.filter((s) => s.pnlGroup === gd.key);
      const movers = allMovers
        .filter((it) => it.pnlGroup === gd.key)
        .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
      if (lines.length === 0 && movers.length === 0) return;

      const moversByLine = new Set(movers.map((m) => m.lineKey).filter(Boolean));
      const unitemized = lines
        .filter((l) => !l.isRestrictedBucket && Math.abs(l.delta) >= 1 && !moversByLine.has(l.key))
        .map((l) => l.label);
      unitemizedLineLabels.push(...unitemized);

      pnlGroups.push({
        groupKey: gd.key,
        groupLabel: gd.groupLabel,
        moversTitle: gd.moversTitle,
        sign: gd.sign,
        lines,
        lineAmountA: round2(lines.reduce((s, l) => s + l.lineAmountA, 0)),
        lineAmountB: round2(lines.reduce((s, l) => s + l.lineAmountB, 0)),
        lineDelta: round2(lines.reduce((s, l) => s + l.lineDelta, 0)),
        profitDelta: round2(lines.reduce((s, l) => s + l.delta, 0)),
        movers,
        unitemizedLineLabels: unitemized,
      });
    });
  } else if (isLineComposite && (subLineDiffs.length > 0 || hasAnyEntities)) {
    bridgeMode = "pnl_line_composite";
    const moversByLine = new Set(allMovers.map((m) => m.lineKey).filter(Boolean));
    unitemizedLineLabels = subLineDiffs
      .filter((l) => !l.isRestrictedBucket && Math.abs(l.delta) >= 1 && !moversByLine.has(l.key))
      .map((l) => l.label);
  }

  if (unitemizedLineLabels.length > 0) {
    unitemizedNote = `${unitemizedLineLabels.join(", ")} ${unitemizedLineLabels.length === 1 ? "is" : "are"} tracked at line level without itemised entries.`;
  }

  const subLineSumDelta = round2(subLineDiffs.reduce((s, x) => s + x.delta, 0));
  const residualDelta = isPnlComposite && subLineDiffs.length > 0
    ? round2(rawDelta - subLineSumDelta)
    : hasAnyEntities
      ? round2(rawDelta - explainedEntityDelta)
      : 0;

  let residualReason = "";
  if (unitemizedNote) {
    residualReason = unitemizedNote;
  } else if (hasAnyEntities && Math.abs(residualDelta) >= 1) {
    if (snapA.yearIdx === 0 || snapB.yearIdx === 0) {
      residualReason = "Historical accounting actuals are summarized at line level without item-level detail.";
    } else if (snapA.sourceType === "budget" || snapB.sourceType === "budget") {
      residualReason = "Remaining difference reflects line-level budget targets where individual items are not itemized.";
    } else {
      residualReason = "Unitemized baseline adjustment or rounding difference.";
    }
  } else if (!hasAnyEntities && Math.abs(rawDelta) >= 1 && !blockSensitiveDrivers && !hasRestrictedComponent) {
    if (snapA.yearIdx === 0 || snapB.yearIdx === 0) {
      residualReason = "Historical year figures are summarized at line level.";
    } else if (snapA.sourceType === "budget" || snapB.sourceType === "budget") {
      residualReason = "Budget figures for this line are entered as monthly targets rather than individual items.";
    }
  }

  return {
    rawDelta,
    bridgeMode,
    pnlGroups,
    hasRestrictedComponent,
    unitemizedLineLabels,
    unitemizedNote,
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

function formatJoinNatural(parts) {
  if (!parts || parts.length === 0) return "";
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

function getReadableLineSubject(sl) {
  if (!sl) return "";
  if (sl.isRestrictedBucket) {
    return sl.pnlGroup === "cos" ? "restricted costs of sale" : "restricted overhead costs";
  }
  return sl.label;
}

function formatPnlBridgeClause(subLineDiffs, netDelta, isProfitComposite, fmt, metricKey = "") {
  const moving = (subLineDiffs || []).filter((sl) => Math.abs(sl.delta) >= 0.5);
  if (moving.length === 0) {
    const hasRestricted = (subLineDiffs || []).some((sl) => sl.isRestrictedBucket);
    if (hasRestricted) {
      return metricKey === "total_cos"
        ? "Visible costs of sale lines were unchanged; detailed payroll sub-drivers are hidden for your access level"
        : "Visible overhead expenses were unchanged; detailed payroll and dividend sub-drivers are hidden for your access level";
    }
    return "";
  }

  const sameDir = [];
  const offsetDir = [];
  moving.forEach((sl) => {
    const helpsHeadline = Math.abs(netDelta) < 0.5 || (sl.delta >= 0) === (netDelta >= 0);
    if (helpsHeadline) sameDir.push(sl);
    else offsetDir.push(sl);
  });

  sameDir.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  offsetDir.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

  const formatPrimary = (sl) => {
    const subj = getReadableLineSubject(sl);
    const ld = Number.isFinite(sl.lineDelta) ? sl.lineDelta : sl.delta;
    const verb = ld > 0 ? "rose by" : "fell by";
    return `${subj} ${verb} ${fmt(Math.abs(ld))}`;
  };

  const formatOffset = (sl) => {
    const subj = getReadableLineSubject(sl);
    const ld = Number.isFinite(sl.lineDelta) ? sl.lineDelta : sl.delta;
    const adj = ld > 0 ? "higher" : "lower";
    return `${fmt(Math.abs(ld))} ${adj} ${subj}`;
  };

  const primaryList = sameDir.slice(0, isProfitComposite ? 3 : 2);
  const materialOffset = offsetDir.filter((sl) => Math.abs(sl.delta) >= Math.max(1, Math.abs(netDelta) * 0.08)).slice(0, 2);

  if (primaryList.length > 0) {
    const mainStr = formatJoinNatural(primaryList.map(formatPrimary));
    if (materialOffset.length > 0) {
      return `${mainStr}, partially offset by ${formatJoinNatural(materialOffset.map(formatOffset))}`;
    }
    return mainStr;
  }

  return formatJoinNatural(offsetDir.slice(0, 3).map(formatPrimary));
}

function formatProfitMoverPhrase(it, periodA, periodB, fmt, fmtSigned) {
  const label = it.summaryLabel || it.displayLabel || it.name;
  const grp = it.pnlGroup || getPnlGroupForLineKey(it.lineKey, it.sectionTitle);
  const status = it.changeStatus || (Math.abs(it.amountA) < 0.01 ? "added" : Math.abs(it.amountB) < 0.01 ? "removed" : "changed");

  if (grp === "revenue") {
    if (status === "added") return `${label} added in ${periodB} (+${fmt(Math.abs(it.lineAmountB))} revenue)`;
    if (status === "removed") return `${label} absent in ${periodB} (-${fmt(Math.abs(it.lineAmountA))} revenue)`;
    const signStr = it.lineDelta >= 0 ? `+${fmt(it.lineDelta)}` : `-${fmt(Math.abs(it.lineDelta))}`;
    return `${label} (${signStr} revenue)`;
  }

  const tag =
    grp === "cos"
      ? it.lineKey === "dir_costs"
        ? "direct cost"
        : "delivery cost"
      : it.lineKey === "dividends"
        ? "dividend"
        : "overhead";

  if (status === "added") {
    const amtStr = it.lineAmountB >= 0 ? `+${fmt(it.lineAmountB)}` : `-${fmt(Math.abs(it.lineAmountB))}`;
    return `${label} added in ${periodB} (${amtStr} ${tag})`;
  }
  if (status === "removed") {
    const amtStr = it.lineAmountA >= 0 ? `-${fmt(it.lineAmountA)}` : `+${fmt(Math.abs(it.lineAmountA))}`;
    return `${label} ended after ${periodA} (${amtStr} ${tag})`;
  }
  const dirWord = it.lineDelta >= 0 ? "higher" : "lower";
  const ldStr = it.lineDelta >= 0 ? `+${fmt(it.lineDelta)}` : `-${fmt(Math.abs(it.lineDelta))}`;
  return `${dirWord} ${label} (${ldStr} ${tag})`;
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
  let s3 = "";
  const formatBridgeLinePhrase = (line) => {
    if (line.taxSubItems?.length === 1) {
      return `${line.label} – ${line.taxSubItems[0].label} (${fmtSigned(line.amount)})`;
    }
    if (line.taxSubItems?.length > 1) {
      const detail = line.taxSubItems
        .slice(0, 2)
        .map((t) => `${t.label} ${fmtSigned(t.amount)}`)
        .join(", ");
      return `${line.label} (${fmtSigned(line.amount)}: ${detail})`;
    }
    return `${line.label} (${fmtSigned(line.amount)})`;
  };

  if (drivers.bridgeMode === "cash_balance_window") {
    const inflowLines = (drivers.bridgeLines || []).filter((l) => l.amount > 0.5);
    const outflowLines = (drivers.bridgeLines || []).filter((l) => l.amount < -0.5).sort((a, b) => a.amount - b.amount);
    const netNegative = drivers.windowNet < -0.5;
    const netPositive = drivers.windowNet > 0.5;

    if (netNegative) {
      const topOutPhrases = outflowLines.slice(0, 3).map(formatBridgeLinePhrase);
      if (drivers.totalInflows < 0.5) {
        s2 = `In ${drivers.windowLabel}, ${fmt(0)} of cash inflows are scheduled against ${fmt(Math.abs(drivers.totalOutflows))} of cash outflows${topOutPhrases.length ? `, led by ${topOutPhrases.join(", ")}` : ""}.`;
      } else {
        s2 = `In ${drivers.windowLabel}, cash outflows of ${fmt(Math.abs(drivers.totalOutflows))} exceeded cash inflows of ${fmt(drivers.totalInflows)} (net ${fmtSigned(drivers.windowNet)})${topOutPhrases.length ? `, with the largest outflows in ${topOutPhrases.join(", ")}` : ""}.`;
      }
      const lineAndTaxNames = new Set();
      outflowLines.slice(0, 3).forEach((l) => {
        lineAndTaxNames.add(normEntityName(l.label));
        (l.taxSubItems || []).forEach((t) => lineAndTaxNames.add(normEntityName(t.label)));
      });
      const specificOut = (drivers.cashOutflows || [])
        .filter((e) => !lineAndTaxNames.has(normEntityName(e.displayLabel || e.name)))
        .slice(0, 3)
        .map((e) => `${e.summaryLabel || e.displayLabel || e.name} (${fmtSigned(e.amount)})`);
      if (specificOut.length > 0) {
        s3 = `Specific largest outflows included ${specificOut.join(", ")}.`;
      }
    } else if (netPositive) {
      const topInPhrases = inflowLines.slice(0, 3).map(formatBridgeLinePhrase);
      if (Math.abs(drivers.totalOutflows) < 0.5) {
        s2 = `In ${drivers.windowLabel}, cash inflows totalled ${fmt(drivers.totalInflows)} with no scheduled cash outflows${topInPhrases.length ? `, led by ${topInPhrases.join(", ")}` : ""}.`;
      } else {
        s2 = `In ${drivers.windowLabel}, cash inflows of ${fmt(drivers.totalInflows)} exceeded cash outflows of ${fmt(Math.abs(drivers.totalOutflows))} (net ${fmtSigned(drivers.windowNet)})${topInPhrases.length ? `, led by ${topInPhrases.join(", ")}` : ""}.`;
      }
      const lineNames = new Set(inflowLines.slice(0, 3).map((l) => normEntityName(l.label)));
      const specificIn = (drivers.cashInflows || [])
        .filter((e) => !lineNames.has(normEntityName(e.displayLabel || e.name)))
        .slice(0, 3)
        .map((e) => `${e.summaryLabel || e.displayLabel || e.name} (${fmtSigned(e.amount)})`);
      if (specificIn.length > 0) {
        s3 = `Key incoming receipts included ${specificIn.join(", ")}.`;
      }
    } else {
      s2 = `In ${drivers.windowLabel}, cash inflows and outflows offset each other (${fmt(drivers.totalInflows)} in vs ${fmt(Math.abs(drivers.totalOutflows))} out).`;
    }
  } else if (drivers.bridgeMode === "pnl_profit_bridge") {
    const bridgeClause = formatPnlBridgeClause(drivers.subLineDiffs, movement.delta, true, fmt, snapA.metricKey);
    if (bridgeClause) {
      s2 = `${bridgeClause.charAt(0).toUpperCase()}${bridgeClause.slice(1)}.`;
    }
    const allGroupMovers = [...drivers.added, ...drivers.removed, ...drivers.changed]
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
      .slice(0, 3)
      .map((it) => formatProfitMoverPhrase(it, snapA.periodLabel, snapB.periodLabel, fmt, fmtSigned));
    if (allGroupMovers.length > 0) {
      s3 = `Key item movements were ${allGroupMovers.join(", ")}.`;
    }
  } else if (drivers.bridgeMode === "pnl_line_composite") {
    const bridgeClause = formatPnlBridgeClause(drivers.subLineDiffs, movement.delta, false, fmt, snapA.metricKey);
    if (bridgeClause) {
      s2 = `${bridgeClause.charAt(0).toUpperCase()}${bridgeClause.slice(1)}.`;
    }
    const labelOf = (x) => x.summaryLabel || x.displayLabel || x.name;
    const allMovers = [
      ...drivers.added.map((x) => ({
        phrase: `${labelOf(x)} added in ${snapB.periodLabel} (${fmtSigned(x.amountB)})`,
        abs: Math.abs(x.amountB),
      })),
      ...drivers.removed.map((x) => ({
        phrase: `${labelOf(x)} absent in ${snapB.periodLabel} (${fmtSigned(-x.amountA)})`,
        abs: Math.abs(x.amountA),
      })),
      ...drivers.changed.map((x) => ({
        phrase: `${labelOf(x)} (${fmtSigned(x.delta)})`,
        abs: Math.abs(x.delta),
      })),
    ].sort((a, b) => b.abs - a.abs);
    if (allMovers.length > 0) {
      s3 = `The largest item changes were ${allMovers.slice(0, 3).map((m) => m.phrase).join(", ")}.`;
    }
  } else if (snapA.valueKind === "percent" && snapA.numeratorVal !== null && snapB.numeratorVal !== null && snapA.denominatorVal !== null && snapB.denominatorVal !== null) {
    const revDiff = round2(snapB.denominatorVal - snapA.denominatorVal);
    const numDiff = round2(snapB.numeratorVal - snapA.numeratorVal);
    s2 = `The numerator changed by ${universalFormatMoney(numDiff, 0, currencySymbol, thousandsSeparator)} while total revenue moved by ${universalFormatMoney(revDiff, 0, currencySymbol, thousandsSeparator)}.`;
  } else if (drivers.blockSensitiveDrivers && isSenior) {
    s2 = "Detailed payroll and dividend sub-drivers are hidden for your access level.";
  } else {
    const labelOf = (x) => x.summaryLabel || x.displayLabel || x.name;
    const allMovers = [
      ...drivers.added.map((x) => ({
        phrase: `${labelOf(x)} added in ${snapB.periodLabel} (${fmtSigned(x.amountB)})`,
        abs: Math.abs(x.amountB),
      })),
      ...drivers.removed.map((x) => ({
        phrase: `${labelOf(x)} absent in ${snapB.periodLabel} (${fmtSigned(-x.amountA)})`,
        abs: Math.abs(x.amountA),
      })),
      ...drivers.changed.map((x) => ({
        phrase: `${labelOf(x)} (${fmtSigned(x.delta)})`,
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

  let s4 = "";
  const stA = snapA.periodStatus;
  const stB = snapB.periodStatus;
  if (stA !== stB) {
    if ((stA === "actual" && stB === "forecast") || (stA === "forecast" && stB === "actual")) {
      s4 = `Note that ${stA === "actual" ? lblA : lblB} reflects reconciled actuals while ${stA === "forecast" ? lblA : lblB} is a forecast.`;
    } else if (stA === "budget" || stB === "budget") {
      s4 = "This compares budgeted targets against live performance.";
    } else if (stA === "scenario" || stB === "scenario") {
      s4 = "This highlights the impact of scenario toggles and adjustments.";
    }
  } else if (drivers.unitemizedNote) {
    s4 = drivers.unitemizedNote;
  } else if (
    isSenior &&
    drivers.hasRestrictedComponent &&
    !s2.toLowerCase().includes("hidden for your access level")
  ) {
    s4 = "Detailed payroll and dividend sub-drivers are hidden for your access level.";
  } else if (drivers.bridgeMode !== "cash_balance_window" && drivers.residualReason && Math.abs(drivers.residualDelta) >= 1) {
    s4 = drivers.residualReason;
  }

  return [s1, s2, s3, s4].filter(Boolean).join(" ");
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
      metricKey: snapA.metricKey,
      polarity: snapA.polarity,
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
    const isProfitComposite = PNL_PROFIT_COMPOSITE_METRICS.has(first.metricKey);
    const isLineComposite = PNL_LINE_COMPOSITE_METRICS.has(first.metricKey);
    const isPnlComposite = isProfitComposite || isLineComposite;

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
    const peakTroughMove = describePairMovement(minSnap, maxSnap, currencySymbol, thousandsSeparator);
    const stepTransitions = [];
    let biggestStep = null;

    for (let i = 1; i < snapshots.length; i++) {
      const prev = snapshots[i - 1];
      const curr = snapshots[i];
      const stepMove = describePairMovement(prev, curr, currencySymbol, thousandsSeparator);
      const stepDrivers = diffPairDrivers(prev, curr, isSenior);
      const stepLabelOf = (x) => x.summaryLabel || x.displayLabel || x.name;
      const topMovers =
        stepDrivers.bridgeMode === "cash_balance_window"
          ? (stepDrivers.bridgeLines || [])
              .map((l) => ({
                name: `${l.label} (${stepDrivers.windowLabel})`,
                delta: round2(l.amount * (stepDrivers.bridgeDirection || 1)),
                lineDelta: round2(l.amount * (stepDrivers.bridgeDirection || 1)),
                tag: l.amount >= 0 ? "Inflow" : "Outflow",
              }))
              .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
              .slice(0, 6)
          : [
              ...stepDrivers.added.map((x) => ({
                name: stepLabelOf(x),
                client: x.client,
                jobName: x.jobName,
                staffKind: x.staffKind,
                pnlGroup: x.pnlGroup,
                lineDelta: x.lineAmountB,
                delta: x.amountB,
                tag: "Added",
              })),
              ...stepDrivers.removed.map((x) => ({
                name: stepLabelOf(x),
                client: x.client,
                jobName: x.jobName,
                staffKind: x.staffKind,
                pnlGroup: x.pnlGroup,
                lineDelta: round2(-x.lineAmountA),
                delta: round2(-x.amountA),
                tag: "Ended",
              })),
              ...stepDrivers.changed.map((x) => ({
                name: stepLabelOf(x),
                client: x.client,
                jobName: x.jobName,
                staffKind: x.staffKind,
                pnlGroup: x.pnlGroup,
                lineDelta: x.lineDelta,
                delta: x.delta,
                tag: "Changed",
              })),
            ]
              .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
              .slice(0, 5);

      const stepObj = {
        fromLabel: prev.periodLabel,
        toLabel: curr.periodLabel,
        fromValue: prev.rawValue,
        toValue: curr.rawValue,
        delta: stepMove.delta,
        pctChange: stepMove.pctChange,
        magnitudePhrase: stepMove.magnitudePhrase,
        isFavorable: stepMove.isFavorable,
        bridgeMode: stepDrivers.bridgeMode || null,
        subLineDiffs: stepDrivers.subLineDiffs.filter((sl) => Math.abs(sl.delta) >= 0.5).slice(0, 5),
        topMovers,
      };
      stepTransitions.push(stepObj);
      if (!biggestStep || Math.abs(stepObj.delta) > Math.abs(biggestStep.delta)) {
        biggestStep = stepObj;
      }
    }

    // Constituent P&L line trends across selection
    let multiSubLineSummary = [];
    if (isPnlComposite) {
      const sanitizedPerSnap = snapshots.map((s) => {
        const list = sanitizeSubLinesForSenior(s.subLines || [], s.metricKey, isSenior);
        const keysPresent = new Set(list.map((sl) => sl.key));
        const hasRevLeaves = keysPresent.has("confirmed_revenue") || keysPresent.has("pipeline_revenue") || keysPresent.has("nb_to_find");
        const hasCosLeaves = keysPresent.has("staff_del") || keysPresent.has("dir_costs") || keysPresent.has("exp_del") || keysPresent.has("restricted_cos");
        const hasOvhLeaves = keysPresent.has("staff_non_del") || keysPresent.has("exp_non_del") || keysPresent.has("dividends") || keysPresent.has("restricted_overheads");
        return list.filter((sl) => {
          if (sl.key === "gross_profit" && (hasRevLeaves || hasCosLeaves)) return false;
          if (sl.key === "total_revenue" && hasRevLeaves) return false;
          if (sl.key === "total_cos" && hasCosLeaves) return false;
          if (sl.key === "total_overheads" && hasOvhLeaves) return false;
          return true;
        });
      });

      const lineMetaMap = new Map();
      sanitizedPerSnap.forEach((list) => {
        list.forEach((sl) => {
          const k = sl.key || normEntityName(sl.cleanLabel || sl.label);
          if (!lineMetaMap.has(k)) {
            const cleanLabel = sl.cleanLabel || stripLessPrefix(sl.label);
            const pnlGroup = sl.pnlGroup || getPnlGroupForLineKey(k, cleanLabel);
            const sign = isProfitComposite && (sl.sign === -1 || pnlGroup === "cos" || pnlGroup === "overheads") ? -1 : 1;
            lineMetaMap.set(k, {
              key: k,
              label: cleanLabel,
              pnlGroup,
              sign,
              isRestrictedBucket: Boolean(sl.isRestrictedBucket),
            });
          }
        });
      });

      multiSubLineSummary = Array.from(lineMetaMap.values())
        .map((meta) => {
          const profitSeries = sanitizedPerSnap.map((list) => {
            const hit = list.find((sl) => (sl.key || normEntityName(sl.cleanLabel || sl.label)) === meta.key);
            return hit ? round2(hit.amount) : 0;
          });
          const lineSeries = profitSeries.map((v) => (meta.sign === -1 ? round2(-v) : v));
          const firstProfit = profitSeries[0] ?? 0;
          const lastProfit = profitSeries[profitSeries.length - 1] ?? 0;
          const firstLine = lineSeries[0] ?? 0;
          const lastLine = lineSeries[lineSeries.length - 1] ?? 0;
          const avgLine = round2(lineSeries.reduce((s, v) => s + v, 0) / Math.max(1, lineSeries.length));
          const minLine = Math.min(...lineSeries);
          const maxLine = Math.max(...lineSeries);
          return {
            ...meta,
            firstLineAmount: firstLine,
            lastLineAmount: lastLine,
            lineFirstToLastDelta: round2(lastLine - firstLine),
            profitFirstToLastDelta: isProfitComposite ? round2(lastProfit - firstProfit) : null,
            averageLineAmount: avgLine,
            minLineAmount: minLine,
            maxLineAmount: maxLine,
            spread: round2(maxLine - minLine),
          };
        })
        .sort((a, b) => (PNL_LINE_ORDER[a.key] ?? 99) - (PNL_LINE_ORDER[b.key] ?? 99));
    }

    // Contributors & biggest swings across the selected sequence
    const contributorMap = new Map();
    if (!isSenior || isPnlComposite || !first.containsSensitivePayroll) {
      snapshots.forEach((s) => {
        (s.entities || []).forEach((it) => {
          if (isPnlComposite && isIntermediateSubtotalLabel(it.displayLabel || it.name)) return;
          if (isSenior) {
            const kLine = String(it.lineKey || "").trim();
            const secN = normEntityName(it.sectionTitle || it.lineLabel || "");
            if (PNL_SENSITIVE_LINE_KEYS.has(kLine) || secN === "salaries" || secN.includes("dividend") || secN.includes("staff costs")) {
              return;
            }
          }
          const labels = formatEntityLabels(it, it.sectionTitle);
          const k = it.entityKey || normEntityName(it.name);
          const rawAmt = round2(Number(it.rawAmount ?? it.amount) || 0);
          const pnlGroup = it.pnlGroup || getPnlGroupForLineKey(it.lineKey, it.sectionTitle);
          const entry = contributorMap.get(k) || {
            name: it.summaryLabel || it.displayLabel || labels.summaryLabel || it.name,
            client: it.client || labels.client,
            jobName: it.jobName || labels.jobName,
            staffKind: it.staffKind || labels.staffKind,
            displayLabel: it.displayLabel || labels.displayLabel,
            summaryLabel: it.summaryLabel || labels.summaryLabel,
            sectionTitle: it.sectionTitle,
            lineKey: it.lineKey || "",
            lineLabel: it.lineLabel || stripLessPrefix(it.sectionTitle),
            pnlGroup,
            total: 0,
            rawTotal: 0,
            min: it.amount,
            max: it.amount,
            rawMin: rawAmt,
            rawMax: rawAmt,
            count: 0,
          };
          entry.total = round2(entry.total + it.amount);
          entry.rawTotal = round2(entry.rawTotal + rawAmt);
          entry.min = Math.min(entry.min, it.amount);
          entry.max = Math.max(entry.max, it.amount);
          entry.rawMin = Math.min(entry.rawMin, rawAmt);
          entry.rawMax = Math.max(entry.rawMax, rawAmt);
          entry.count += 1;
          contributorMap.set(k, entry);
        });
      });
    }

    const enrichedContributors = Array.from(contributorMap.values()).map((c) => {
      const adjMin = c.count < snapshots.length ? Math.min(c.min, 0) : c.min;
      const adjMax = c.count < snapshots.length ? Math.max(c.max, 0) : c.max;
      const adjRawMin = c.count < snapshots.length ? Math.min(c.rawMin, 0) : c.rawMin;
      const adjRawMax = c.count < snapshots.length ? Math.max(c.rawMax, 0) : c.rawMax;
      return {
        ...c,
        min: adjMin,
        max: adjMax,
        rawMin: adjRawMin,
        rawMax: adjRawMax,
        spread: round2(adjRawMax - adjRawMin),
      };
    });

    const biggestSwings = enrichedContributors
      .filter((c) => c.spread >= 1)
      .sort((a, b) => b.spread - a.spread)
      .slice(0, 6);

    let topContributors = [];
    let topRevenueContributors = [];
    let topCostContributors = [];

    if (isProfitComposite) {
      topRevenueContributors = enrichedContributors
        .filter((c) => c.pnlGroup === "revenue")
        .sort((a, b) => Math.abs(b.rawTotal) - Math.abs(a.rawTotal))
        .slice(0, 6);
      topCostContributors = enrichedContributors
        .filter((c) => c.pnlGroup === "cos" || c.pnlGroup === "overheads")
        .map((c) => ({ ...c, total: round2(Math.abs(c.rawTotal)) }))
        .sort((a, b) => Math.abs(b.total) - Math.abs(a.total))
        .slice(0, 6);
    } else {
      topContributors = enrichedContributors
        .sort((a, b) => Math.abs(b.total) - Math.abs(a.total))
        .slice(0, 8);
    }

    const fmtVal = (v) => formatComparisonValue(v, first.valueKind, currencySymbol, thousandsSeparator);
    const fmtSignedVal = (v) => {
      const absStr = formatComparisonValue(Math.abs(v), first.valueKind, currencySymbol, thousandsSeparator);
      return v >= 0 ? `+${absStr}` : `-${absStr}`;
    };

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

    // Causal driver sentence across first->last or trough->peak
    let sCause = "";
    const useFirstLastAnchor =
      Math.abs(netMovement.delta) >= Math.max(1, Math.abs(peakTroughMove.delta) * 0.35);
    const anchorA = useFirstLastAnchor ? first : minSnap;
    const anchorB = useFirstLastAnchor ? last : maxSnap;
    const anchorMove = useFirstLastAnchor ? netMovement : peakTroughMove;

    if (anchorA && anchorB && anchorA.id !== anchorB.id && Math.abs(anchorMove.delta) >= 1) {
      const anchorDrivers = diffPairDrivers(anchorA, anchorB, isSenior);
      if (anchorDrivers.bridgeMode === "pnl_profit_bridge" || anchorDrivers.bridgeMode === "pnl_line_composite") {
        const bridgeClause = formatPnlBridgeClause(
          anchorDrivers.subLineDiffs,
          anchorMove.delta,
          anchorDrivers.bridgeMode === "pnl_profit_bridge",
          fmtVal,
          first.metricKey
        );
        const topItemPhrases = [
          ...anchorDrivers.added,
          ...anchorDrivers.removed,
          ...anchorDrivers.changed,
        ]
          .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
          .slice(0, 2)
          .map((it) =>
            anchorDrivers.bridgeMode === "pnl_profit_bridge"
              ? formatProfitMoverPhrase(it, anchorA.periodLabel, anchorB.periodLabel, fmtVal, fmtSignedVal)
              : `${it.summaryLabel || it.displayLabel || it.name} (${fmtSignedVal(it.delta)})`
          );

        if (bridgeClause) {
          const shiftVerb = useFirstLastAnchor
            ? "Overall shift was driven by"
            : `The ${minSnap.periodLabel} to ${maxSnap.periodLabel} spread reflected`;
          sCause = `${shiftVerb} ${bridgeClause.charAt(0).toLowerCase()}${bridgeClause.slice(1)}${topItemPhrases.length ? `, led by ${topItemPhrases.join(", ")}` : ""}.`;
        } else if (topItemPhrases.length > 0) {
          sCause = `Key movers between ${anchorA.periodLabel} and ${anchorB.periodLabel} included ${topItemPhrases.join(", ")}.`;
        }
      } else if (anchorDrivers.bridgeMode === "cash_balance_window") {
        const cashLines = (anchorDrivers.bridgeLines || [])
          .slice()
          .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))
          .slice(0, 3)
          .map((l) => `${l.label} (${fmtSignedVal(l.amount)})`);
        if (cashLines.length > 0) {
          sCause = `Cashflow across ${anchorDrivers.windowLabel} was shaped by ${cashLines.join(", ")}.`;
        }
      } else if (!anchorDrivers.blockSensitiveDrivers) {
        const topItemPhrases = [
          ...anchorDrivers.added.map((x) => ({
            phrase: `${x.summaryLabel || x.displayLabel || x.name} (${fmtSignedVal(x.amountB)})`,
            abs: Math.abs(x.amountB),
          })),
          ...anchorDrivers.removed.map((x) => ({
            phrase: `${x.summaryLabel || x.displayLabel || x.name} (${fmtSignedVal(-x.amountA)})`,
            abs: Math.abs(x.amountA),
          })),
          ...anchorDrivers.changed.map((x) => ({
            phrase: `${x.summaryLabel || x.displayLabel || x.name} (${fmtSignedVal(x.delta)})`,
            abs: Math.abs(x.delta),
          })),
        ]
          .sort((a, b) => b.abs - a.abs)
          .slice(0, 2)
          .map((x) => x.phrase);
        if (topItemPhrases.length > 0) {
          sCause = `Key movers between ${anchorA.periodLabel} and ${anchorB.periodLabel} were ${topItemPhrases.join(", ")}.`;
        }
      }
    }

    return {
      mode: "multi_same_metric",
      metricKey: first.metricKey,
      polarity: first.polarity,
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
      multiSubLineSummary,
      biggestSwings,
      topContributors,
      topRevenueContributors,
      topCostContributors,
      narrative: [s1, s2, s3, sCause].filter(Boolean).join(" "),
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
    const { bridgeMode, windowLabel, bridgeLines, cashOutflows, cashInflows, pnlGroups, subLineDiffs, added, removed, changed } = analysis.drivers;
    if (bridgeMode === "cash_balance_window") {
      if (bridgeLines?.length) {
        lines.push("");
        lines.push(`Cashflow movements (${windowLabel}):`);
        bridgeLines.forEach((l) => {
          lines.push(`- ${l.label}: ${fmt(l.amount)}`);
        });
      }
      if (cashOutflows?.length) {
        lines.push("");
        lines.push("Largest cash outflows:");
        cashOutflows.slice(0, 6).forEach((x) => {
          lines.push(`- ${x.summaryLabel || x.displayLabel || x.name} (${fmt(x.amount)})`);
        });
      }
      if (cashInflows?.length) {
        lines.push("");
        lines.push("Largest cash inflows:");
        cashInflows.slice(0, 6).forEach((x) => {
          lines.push(`- ${x.summaryLabel || x.displayLabel || x.name} (${fmt(x.amount)})`);
        });
      }
    } else if (bridgeMode === "pnl_profit_bridge") {
      if (pnlGroups?.length) {
        lines.push("");
        lines.push(`${analysis.metricLabel} bridge:`);
        pnlGroups.forEach((grp) => {
          lines.push(`${grp.groupLabel} (${fmt(grp.profitDelta)} profit impact):`);
          grp.lines.forEach((sl) => {
            if (Math.abs(sl.delta) >= 0.5) {
              lines.push(`- ${sl.label}: ${fmt(sl.lineDelta)} line change (${fmt(sl.delta)} profit impact)`);
            }
          });
        });
      }
      const periodA = analysis.snapshots?.[0]?.periodLabel || "Baseline";
      const periodB = analysis.snapshots?.[1]?.periodLabel || "Compared";
      const fmtPlain = (v) => formatComparisonValue(v, analysis.valueKind, currencySymbol, thousandsSeparator);
      const topMovers = [...(added || []), ...(removed || []), ...(changed || [])]
        .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
        .slice(0, 8);
      if (topMovers.length > 0) {
        lines.push("");
        lines.push("Top item movements:");
        topMovers.forEach((x) => {
          lines.push(`- ${formatProfitMoverPhrase(x, periodA, periodB, fmtPlain, fmt)} (${fmt(x.delta)} profit impact)`);
        });
      }
    } else {
      if (subLineDiffs?.length) {
        lines.push("");
        lines.push("Line breakdown:");
        subLineDiffs.forEach((sl) => {
          if (Math.abs(sl.delta) >= 0.5) {
            lines.push(`- ${sl.label}: ${fmt(sl.delta)}`);
          }
        });
      }
      const sumLabel = (x) => x.summaryLabel || x.displayLabel || x.name;
      const topItems = [
        ...added.map((x) => `- Added: ${sumLabel(x)} (${fmt(x.amountB)})`),
        ...removed.map((x) => `- Ended: ${sumLabel(x)} (${fmt(-x.amountA)})`),
        ...changed.map((x) => `- Changed: ${sumLabel(x)} (${fmt(x.delta)})`),
      ].slice(0, 8);
      if (topItems.length > 0) {
        lines.push("");
        lines.push("Top drivers:");
        lines.push(...topItems);
      }
    }
  } else if (analysis.mode === "multi_same_metric") {
    const fmtSigned = (v) => {
      const absStr = formatComparisonValue(Math.abs(v), analysis.valueKind, currencySymbol, thousandsSeparator);
      return v >= 0 ? `+${absStr}` : `-${absStr}`;
    };
    const fmtPlain = (v) => formatComparisonValue(v, analysis.valueKind, currencySymbol, thousandsSeparator);
    if (analysis.multiSubLineSummary?.length) {
      lines.push("");
      lines.push("P&L line trends:");
      analysis.multiSubLineSummary.forEach((sl) => {
        lines.push(`- ${sl.label}: avg ${fmtPlain(sl.averageLineAmount)}, first to last ${fmtSigned(sl.lineFirstToLastDelta)}`);
      });
    }
    if (analysis.biggestSwings?.length) {
      lines.push("");
      lines.push("Biggest swings across periods:");
      analysis.biggestSwings.slice(0, 5).forEach((sw) => {
        lines.push(`- ${sw.summaryLabel || sw.displayLabel || sw.name}: ${fmtPlain(sw.rawMin)} to ${fmtPlain(sw.rawMax)} (${fmtPlain(sw.spread)} swing)`);
      });
    }
  }

  return lines.join("\n");
}
