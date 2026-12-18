/**
 * Semantic Budget & Performance Row Identifiers
 *
 * Maps canonical Budget/Performance line items to semantic `metricKey` and
 * `sensitivity` metadata so UI components and Senior (Restricted) redaction
 * operate without spreadsheet row numbers.
 */

export const BUDGET_PAYROLL_DIVIDEND_METRIC_KEYS = new Set([
  "staff_costs_delivery",
  "staff_costs_non_delivery",
  "dividends",
  "retained_profit",
]);

const SENSITIVE_BUDGET_LABEL_RE =
  /dividend|director|salar|wages|remuneration|paye|\bnic\b|pension|payroll|net\s*pay|staff\s*cost|staff\s*ratio|retained\s*profit/i;

const BUDGET_SEMANTIC_BY_ROW = new Map([
  [3, { metricKey: "revenue_header", sensitivity: null }],
  [5, { metricKey: "confirmed_revenue", sensitivity: null }],
  [6, { metricKey: "pipeline_revenue", sensitivity: null }],
  [7, { metricKey: "nb_to_find_revenue", sensitivity: null }],
  [8, { metricKey: "other_revenue_1", sensitivity: null }],
  [9, { metricKey: "other_revenue_2", sensitivity: null }],
  [11, { metricKey: "total_revenue", sensitivity: null }],
  [13, { metricKey: "direct_costs_revenue", sensitivity: null }],
  [15, { metricKey: "gross_revenue_after_direct_costs", sensitivity: null }],
  [21, { metricKey: "confirmed_income", sensitivity: null }],
  [22, { metricKey: "pipeline_income", sensitivity: null }],
  [23, { metricKey: "nb_to_find_income", sensitivity: null }],
  [24, { metricKey: "other_income_1", sensitivity: null }],
  [25, { metricKey: "other_income_2", sensitivity: null }],
  [27, { metricKey: "total_income", sensitivity: null }],
  [29, { metricKey: "staff_costs_delivery", sensitivity: "payroll_or_dividends" }],
  [30, { metricKey: "direct_costs_cos", sensitivity: null }],
  [31, { metricKey: "other_expenses_delivery", sensitivity: null }],
  [32, { metricKey: "other_cos", sensitivity: null }],
  [33, { metricKey: "making_up_cos", sensitivity: null }],
  [35, { metricKey: "total_cos", sensitivity: null }],
  [36, { metricKey: "gross_profit", sensitivity: null }],
  [37, { metricKey: "gross_profit_margin", sensitivity: null }],
  [39, { metricKey: "overheads_header", sensitivity: null }],
  [40, { metricKey: "staff_costs_non_delivery", sensitivity: "payroll_or_dividends" }],
  [41, { metricKey: "other_expenses_non_delivery", sensitivity: null }],
  [42, { metricKey: "other_overheads", sensitivity: null }],
  [44, { metricKey: "total_overheads", sensitivity: null }],
  [45, { metricKey: "overheads_pct_revenue", sensitivity: null }],
  [47, { metricKey: "operating_profit", sensitivity: null }],
  [49, { metricKey: "operating_profit_pct", sensitivity: null }],
]);

/**
 * Resolves semantic metadata (`metricKey`, `sensitivity`) for a Budget/Performance row.
 */
export function getBudgetLineSemanticMeta(rowNum, label = "") {
  const n = parseInt(rowNum, 10);
  const labelStr = String(label || "").trim();
  const isSensitiveLabel = SENSITIVE_BUDGET_LABEL_RE.test(labelStr);
  if (Number.isInteger(n) && BUDGET_SEMANTIC_BY_ROW.has(n)) {
    const base = BUDGET_SEMANTIC_BY_ROW.get(n);
    return {
      metricKey: base.metricKey,
      sensitivity: isSensitiveLabel ? "payroll_or_dividends" : base.sensitivity,
    };
  }
  const l = labelStr.toLowerCase().replace(/[–—]/g, "-").replace(/\s+/g, " ");
  if (l.includes("confirmed revenue")) return { metricKey: "confirmed_revenue", sensitivity: null };
  if (l.includes("pipeline revenue")) return { metricKey: "pipeline_revenue", sensitivity: null };
  if (l.includes("new business to find") || l.includes("nb to find")) {
    return { metricKey: l.includes("income") ? "nb_to_find_income" : "nb_to_find_revenue", sensitivity: null };
  }
  if (l.includes("total revenue")) return { metricKey: "total_revenue", sensitivity: null };
  if (l.includes("gross revenue after direct")) return { metricKey: "gross_revenue_after_direct_costs", sensitivity: null };
  if (l.includes("confirmed income")) return { metricKey: "confirmed_income", sensitivity: null };
  if (l.includes("pipeline income")) return { metricKey: "pipeline_income", sensitivity: null };
  if (l.includes("total income")) return { metricKey: "total_income", sensitivity: null };
  if (l.includes("staff costs") && l.includes("delivery") && !l.includes("non")) {
    return { metricKey: "staff_costs_delivery", sensitivity: "payroll_or_dividends" };
  }
  if (l.includes("staff costs") && l.includes("non-delivery")) {
    return { metricKey: "staff_costs_non_delivery", sensitivity: "payroll_or_dividends" };
  }
  if (l.includes("other expenses") && l.includes("delivery") && !l.includes("non")) {
    return { metricKey: "other_expenses_delivery", sensitivity: null };
  }
  if (l.includes("other expenses") && l.includes("non-delivery")) {
    return { metricKey: "other_expenses_non_delivery", sensitivity: null };
  }
  if (l.includes("other cos") || l.includes("other costs of sale")) return { metricKey: "other_cos", sensitivity: null };
  if (l.includes("making up cos")) return { metricKey: "making_up_cos", sensitivity: null };
  if (l.includes("total costs of sale") || l.includes("total cost of sales")) return { metricKey: "total_cos", sensitivity: null };
  if (l.includes("gross profit margin")) return { metricKey: "gross_profit_margin", sensitivity: null };
  if (l.includes("gross profit")) return { metricKey: "gross_profit", sensitivity: null };
  if (l.includes("other overheads")) return { metricKey: "other_overheads", sensitivity: null };
  if (l.includes("total overheads")) return { metricKey: "total_overheads", sensitivity: null };
  if (l.includes("overheads as %") || l.includes("overheads %")) return { metricKey: "overheads_pct_revenue", sensitivity: null };
  if (l.includes("operating profit %")) return { metricKey: "operating_profit_pct", sensitivity: null };
  if (l.includes("operating profit")) return { metricKey: "operating_profit", sensitivity: null };
  if (l.includes("non-operating income")) return { metricKey: "non_operating_income", sensitivity: null };
  if (l.includes("non-operating expenses")) return { metricKey: "non_operating_expenses", sensitivity: null };
  if (l.includes("corporation tax (modelled)")) return { metricKey: "corporation_tax_modelled", sensitivity: null };
  if (l.includes("corporation tax")) return { metricKey: "corporation_tax_actual", sensitivity: null };
  if (l.includes("post-tax profit %")) return { metricKey: "post_tax_profit_pct", sensitivity: null };
  if (l.includes("post-tax profit")) return { metricKey: "post_tax_profit", sensitivity: null };
  if (l.includes("dividend")) return { metricKey: "dividends", sensitivity: "payroll_or_dividends" };
  if (l.includes("retained profit")) return { metricKey: "retained_profit", sensitivity: "payroll_or_dividends" };
  return { metricKey: "", sensitivity: isSensitiveLabel ? "payroll_or_dividends" : null };
}
