import { sanitizeCsvCell, downloadCsv } from "./csvDownload.js";
export { sanitizeCsvCell, downloadCsv };
import { toPositiveRowNum, toOptionalInt, toNonNegativeColIdx } from "./rowNumHelpers.js";
export { toPositiveRowNum, toOptionalInt, toNonNegativeColIdx };

/**
 * Strictly returns a trimmed string if `val` is a primitive string, otherwise `""`.
 * Rejects arrays (`["victim-uuid"]`), objects, numbers, and booleans to prevent
 * JSON type-confusion across auth/tenant-binding boundaries.
 * @param {any} val
 * @returns {string}
 */
export function asCleanString(val) {
  return typeof val === "string" ? val.trim() : "";
}
import { stripRowInfo, cleanUserFacingText, sanitizeSpreadsheetTerms } from "./sanitizeSpreadsheetTerms.js";
export { stripRowInfo, cleanUserFacingText, sanitizeSpreadsheetTerms };
import { isNoEndDateSentinel, parseSheetDate, toSheetDateFormat } from "./helpersJobsAndAlerts.js";
import { resolveEffectiveRetainerMatchCase } from "./retainerPossibleMatchHelpers.js";
import {
  RETIRED_ALERT_TYPES,
  isRetiredAlertType,
  CRM_DEMOTED_TO_PIPELINE_LABEL,
  CRM_CONFIRMED_REMOVED_LABEL,
  CRM_PIPELINE_REMOVED_LABEL,
  CRM_MIXED_REMOVED_LABEL,
  detectCrmCopiedDeleteSourceTab,
  resolveCrmCopiedDeleteLabel,
} from "./alertRetirementAndLabels.js";
export {
  RETIRED_ALERT_TYPES,
  isRetiredAlertType,
  CRM_DEMOTED_TO_PIPELINE_LABEL,
  CRM_CONFIRMED_REMOVED_LABEL,
  CRM_PIPELINE_REMOVED_LABEL,
  CRM_MIXED_REMOVED_LABEL,
  detectCrmCopiedDeleteSourceTab,
  resolveCrmCopiedDeleteLabel,
};

import { redactBelowOperatingProfitForRestrictedUser } from "./corpTaxCalcHelper.js";
import { isSupportedAccountingTool } from "./accountingProviderRegistry.js";

export const DEFAULT_STALE_PUSH_DAYS = 10;
export const DEFAULT_STALE_ROLL_GRACE_DAYS = 5;

export function parseStalePushDays(raw, fallback = DEFAULT_STALE_PUSH_DAYS) {
  if (raw === undefined || raw === null) return fallback;
  const s = String(raw).trim().toLowerCase();
  if (s === "") return fallback;
  if (s === "0" || s === "off" || s === "none" || s === "no" || s === "disabled") return 0;
  const n = parseInt(s, 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(90, Math.max(0, n));
}

export const DEFAULT_POST_MONTH_END_ALERT_DAYS = 5;

export function parsePostMonthEndAlertDays(raw, fallback = DEFAULT_POST_MONTH_END_ALERT_DAYS) {
  if (raw === undefined || raw === null) return fallback;
  const s = String(raw).trim();
  if (s === "") return fallback;
  const n = parseInt(s, 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(90, Math.max(0, n));
}

export const DEFAULT_AUTO_MATCH_DRAFTS = "Yes";
export const AUTO_MATCH_DRAFTS_OPTIONS = ["Yes", "Exact match only", "No"];

/**
 * Normalizes the per-tenant draft invoice auto-matching policy.
 */
export function parseAutoMatchDrafts(raw, fallback = DEFAULT_AUTO_MATCH_DRAFTS) {
  if (raw === undefined || raw === null) return fallback;
  const s = String(raw).trim().toLowerCase();
  if (!s) return fallback;
  if (s === "yes" || s === "true" || s === "1") return "Yes";
  if (s === "exact match only" || s === "exact" || s === "exact_only" || s === "exact match") {
    return "Exact match only";
  }
  if (s === "no" || s === "false" || s === "off" || s === "none" || s === "0") return "No";
  return fallback;
}

export const DEFAULT_DIRECT_COST_VAT = "Match job VAT";
export const DEFAULT_DIRECT_COST_VAT_OPTIONS = ["Match job VAT", "Yes", "No"];

/**
 * Normalizes the per-tenant default direct cost placeholder VAT setting.
 */
export function parseDefaultDirectCostVat(raw, fallback = DEFAULT_DIRECT_COST_VAT) {
  if (raw === undefined || raw === null) return fallback;
  const s = String(raw).trim().toLowerCase();
  if (!s) return fallback;
  if (s === "yes" || s === "true" || s === "1") return "Yes";
  if (s === "no" || s === "false" || s === "0") return "No";
  if (s === "match" || s === "match job vat" || s === "match_job_vat" || s === "job" || s === "same") {
    return "Match job VAT";
  }
  return fallback;
}

/**
 * Resolves the VAT applicability ("Yes" | "No") for a placeholder direct cost.
 * Priority: explicit override (e.g. inherited from source job) > tenant default > job sales VAT.
 */
export function resolveDirectCostPlaceholderVat({
  directCostVatOverride = "",
  defaultDirectCostVat = DEFAULT_DIRECT_COST_VAT,
  jobVat = "Yes",
} = {}) {
  const ov = String(directCostVatOverride ?? "").trim().toLowerCase();
  if (ov === "yes") return "Yes";
  if (ov === "no") return "No";
  const policy = parseDefaultDirectCostVat(defaultDirectCostVat, DEFAULT_DIRECT_COST_VAT);
  if (policy === "Yes") return "Yes";
  if (policy === "No") return "No";
  return String(jobVat ?? "").trim().toLowerCase() === "no" ? "No" : "Yes";
}

const PERIOD_OVERRIDE_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function round2PeriodDc_(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

/**
 * Normalizes a `_periodDirectCostOverrides` map into a plain prototype-safe object
 * keyed by 0-based `String(periodIndex)` -> `{ amount, ym, rowOffset }`.
 */
export function normalizePeriodDirectCostOverridesMap(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return out;
  for (const [rawKey, rawVal] of Object.entries(rawMap)) {
    if (PERIOD_OVERRIDE_PROTO_KEYS.has(rawKey)) continue;
    if (!/^\d+$/.test(String(rawKey).trim())) continue;
    const pIdx = parseInt(String(rawKey).trim(), 10);
    if (!Number.isInteger(pIdx) || pIdx < 0) continue;
    let amountRaw;
    let ym = "";
    let rowOffset = pIdx + 1;
    if (rawVal && typeof rawVal === "object" && !Array.isArray(rawVal)) {
      amountRaw = rawVal.amount;
      const candYm = String(rawVal.ym ?? rawVal.periodYm ?? "").trim();
      if (/^\d{4}-\d{2}$/.test(candYm)) ym = candYm;
      const candOff = Number(rawVal.rowOffset);
      if (Number.isInteger(candOff) && candOff >= 0) rowOffset = candOff;
    } else {
      amountRaw = rawVal;
    }
    const parsedNum =
      typeof amountRaw === "number"
        ? amountRaw
        : parseFloat(String(amountRaw ?? "").replace(/[£$€,\s]/g, ""));
    if (!Number.isFinite(parsedNum) || parsedNum < 0) continue;
    out[String(pIdx)] = {
      amount: round2PeriodDc_(parsedNum),
      ym,
      rowOffset,
    };
  }
  return out;
}

/**
 * Resolves whether a fixed-retainer billing period has an explicit direct cost override,
 * checking `pulse_retainer_periods` (`metadata.directCostOverridden === true`) first,
 * then `pulse_jobs.extra_fields._periodDirectCostOverrides`.
 */
export function resolveFixedRetainerPeriodDirectCostOverride({
  period = null,
  jobExtraFields = null,
  periodIndex = null,
  rowOffset = null,
  periodYm = "",
} = {}) {
  const cleanYm = /^\d{4}-\d{2}$/.test(String(periodYm || "").trim())
    ? String(periodYm).trim()
    : (/^\d{4}-\d{2}$/.test(String(period?.period_ym || "").trim()) ? String(period.period_ym).trim() : "");

  if (period && (period.metadata?.directCostOverridden === true || Boolean(period.metadata?._externalLinks?.directCosts?.spreadsheetId) || period.period_status === "closed_pin")) {
    const rawDc = period.direct_costs;
    const parsedDc = typeof rawDc === "number" ? rawDc : parseFloat(String(rawDc ?? "").replace(/[£$€,\s]/g, ""));
    if (Number.isFinite(parsedDc) && parsedDc >= 0) {
      return { overridden: true, amount: round2PeriodDc_(parsedDc) };
    }
  }

  const normalized = normalizePeriodDirectCostOverridesMap(jobExtraFields?._periodDirectCostOverrides);
  const keys = Object.keys(normalized);
  if (keys.length === 0) return { overridden: false, amount: null };

  let effPeriodIdx = null;
  if (periodIndex !== null && periodIndex !== undefined && periodIndex !== "" && Number.isInteger(Number(periodIndex)) && Number(periodIndex) >= 0) {
    effPeriodIdx = Number(periodIndex);
  } else if (period && period.period_index !== null && period.period_index !== undefined && Number.isInteger(Number(period.period_index)) && Number(period.period_index) >= 0) {
    effPeriodIdx = Number(period.period_index);
  } else if (rowOffset !== null && rowOffset !== undefined && rowOffset !== "" && Number.isInteger(Number(rowOffset)) && Number(rowOffset) >= 1) {
    effPeriodIdx = Number(rowOffset) - 1;
  }

  if (effPeriodIdx !== null && Object.prototype.hasOwnProperty.call(normalized, String(effPeriodIdx))) {
    const entry = normalized[String(effPeriodIdx)];
    if (!entry.ym || !cleanYm || entry.ym === cleanYm) {
      return { overridden: true, amount: entry.amount };
    }
  }

  if (cleanYm) {
    for (const k of keys) {
      const entry = normalized[k];
      if (entry.ym && entry.ym === cleanYm) {
        return { overridden: true, amount: entry.amount };
      }
    }
  }

  return { overridden: false, amount: null };
}

/**
 * Resolves the effective direct cost target for a fixed-retainer period, honoring any
 * per-period override before falling back to `baseMonthlyDirectCosts * rowInterval`.
 */
export function resolveFixedRetainerPeriodTargetDirectCosts({
  baseMonthlyDirectCosts = 0,
  rowInterval = 1,
  hasActivePeriodInvoice = true,
  period = null,
  jobExtraFields = null,
  periodIndex = null,
  rowOffset = null,
  periodYm = "",
} = {}) {
  const baseNum =
    typeof baseMonthlyDirectCosts === "number"
      ? baseMonthlyDirectCosts
      : parseFloat(String(baseMonthlyDirectCosts ?? "").replace(/[£$€,\s]/g, ""));
  const safeBase = Number.isFinite(baseNum) && baseNum > 0 ? baseNum : 0;
  const mult = Math.max(1, Number(rowInterval) || 1);
  const baseTarget =
    Number(rowOffset) === 0
      ? round2PeriodDc_(safeBase)
      : (hasActivePeriodInvoice ? round2PeriodDc_(safeBase * mult) : 0);

  const ov = resolveFixedRetainerPeriodDirectCostOverride({
    period,
    jobExtraFields,
    periodIndex,
    rowOffset,
    periodYm,
  });

  if (ov.overridden) return { targetDirectCosts: ov.amount, isOverridden: true, baseTargetDirectCosts: baseTarget };
  if (period && period.is_manual_override === true && period.metadata?.unifiedPeriodAnchor === true && period.metadata?.revenueOverridden !== true && period.metadata?.directCostOverridden !== false) {
    const pDc = typeof period.direct_costs === "number" ? period.direct_costs : parseFloat(stripCurrency(period.direct_costs));
    if (Number.isFinite(pDc) && pDc >= 0 && Math.abs(pDc - safeBase) > 0.005) {
      return { targetDirectCosts: round2PeriodDc_(pDc), isOverridden: true, baseTargetDirectCosts: baseTarget };
    }
  }
  return { targetDirectCosts: baseTarget, isOverridden: false, baseTargetDirectCosts: baseTarget };
}

/**
 * Normalizes a `_periodRevenueOverrides` map into a plain prototype-safe object
 * keyed by 0-based `String(periodIndex)` -> `{ amount, ym, rowOffset }`.
 */
export function normalizePeriodRevenueOverridesMap(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return out;
  for (const [rawKey, rawVal] of Object.entries(rawMap)) {
    if (PERIOD_OVERRIDE_PROTO_KEYS.has(rawKey)) continue;
    if (!/^\d+$/.test(String(rawKey).trim())) continue;
    const pIdx = parseInt(String(rawKey).trim(), 10);
    if (!Number.isInteger(pIdx) || pIdx < 0) continue;
    let amountRaw;
    let ym = "";
    let rowOffset = pIdx + 1;
    if (rawVal && typeof rawVal === "object" && !Array.isArray(rawVal)) {
      amountRaw = rawVal.amount;
      const candYm = String(rawVal.ym ?? rawVal.periodYm ?? "").trim();
      if (/^\d{4}-\d{2}$/.test(candYm)) ym = candYm;
      const candOff = Number(rawVal.rowOffset);
      if (Number.isInteger(candOff) && candOff >= 0) rowOffset = candOff;
    } else {
      amountRaw = rawVal;
    }
    const parsedNum =
      typeof amountRaw === "number"
        ? amountRaw
        : parseFloat(String(amountRaw ?? "").replace(/[£$€,\s]/g, ""));
    if (!Number.isFinite(parsedNum) || parsedNum < 0) continue;
    out[String(pIdx)] = {
      amount: round2PeriodDc_(parsedNum),
      ym,
      rowOffset,
    };
  }
  return out;
}

/**
 * Resolves whether a fixed-retainer billing period has an explicit pre-billing revenue override,
 * checking `pulse_retainer_periods` (`metadata.revenueOverridden === true`) first,
 * then `pulse_jobs.extra_fields._periodRevenueOverrides`.
 */
export function resolveFixedRetainerPeriodRevenueOverride({
  period = null,
  jobExtraFields = null,
  periodIndex = null,
  rowOffset = null,
  periodYm = "",
} = {}) {
  const cleanYm = /^\d{4}-\d{2}$/.test(String(periodYm || "").trim())
    ? String(periodYm).trim()
    : (/^\d{4}-\d{2}$/.test(String(period?.period_ym || "").trim()) ? String(period.period_ym).trim() : "");

  if (period && (period.metadata?.revenueOverridden === true || Boolean(period.metadata?._externalLinks?.revenue?.spreadsheetId) || period.period_status === "closed_pin")) {
    const rawRev = period.revenue;
    const parsedRev = typeof rawRev === "number" ? rawRev : parseFloat(String(rawRev ?? "").replace(/[£$€,\s]/g, ""));
    if (Number.isFinite(parsedRev) && parsedRev >= 0) {
      return { overridden: true, amount: round2PeriodDc_(parsedRev) };
    }
  }

  const normalized = normalizePeriodRevenueOverridesMap(jobExtraFields?._periodRevenueOverrides);
  const keys = Object.keys(normalized);
  if (keys.length === 0) return { overridden: false, amount: null };

  let effPeriodIdx = null;
  if (periodIndex !== null && periodIndex !== undefined && periodIndex !== "" && Number.isInteger(Number(periodIndex)) && Number(periodIndex) >= 0) {
    effPeriodIdx = Number(periodIndex);
  } else if (period && period.period_index !== null && period.period_index !== undefined && Number.isInteger(Number(period.period_index)) && Number(period.period_index) >= 0) {
    effPeriodIdx = Number(period.period_index);
  } else if (rowOffset !== null && rowOffset !== undefined && rowOffset !== "" && Number.isInteger(Number(rowOffset)) && Number(rowOffset) >= 1) {
    effPeriodIdx = Number(rowOffset) - 1;
  }

  if (effPeriodIdx !== null && Object.prototype.hasOwnProperty.call(normalized, String(effPeriodIdx))) {
    const entry = normalized[String(effPeriodIdx)];
    if (!entry.ym || !cleanYm || entry.ym === cleanYm) {
      return { overridden: true, amount: entry.amount };
    }
  }

  if (rowOffset !== null && rowOffset !== undefined && rowOffset !== "" && Number.isInteger(Number(rowOffset)) && Number(rowOffset) >= 0) {
    const targetOff = Number(rowOffset);
    for (const k of keys) {
      const entry = normalized[k];
      if (entry.rowOffset === targetOff && (!entry.ym || !cleanYm || entry.ym === cleanYm)) {
        return { overridden: true, amount: entry.amount };
      }
    }
  }

  if (cleanYm) {
    for (const k of keys) {
      const entry = normalized[k];
      if (entry.ym && entry.ym === cleanYm) {
        return { overridden: true, amount: entry.amount };
      }
    }
  }

  return { overridden: false, amount: null };
}

/**
 * Resolves the effective expected fee (revenue) for a fixed-retainer period, honoring any
 * per-period override before falling back to `baseMonthlyRevenue * rowInterval`.
 */
export function resolveFixedRetainerPeriodTargetRevenue({
  baseMonthlyRevenue = 0,
  rowInterval = 1,
  period = null,
  jobExtraFields = null,
  periodIndex = null,
  rowOffset = null,
  periodYm = "",
} = {}) {
  const baseNum =
    typeof baseMonthlyRevenue === "number"
      ? baseMonthlyRevenue
      : parseFloat(String(baseMonthlyRevenue ?? "").replace(/[£$€,\s]/g, ""));
  const safeBase = Number.isFinite(baseNum) && baseNum > 0 ? baseNum : 0;
  const mult = Math.max(1, Number(rowInterval) || 1);
  const baseTargetRevenue = round2PeriodDc_(safeBase * mult);

  const ov = resolveFixedRetainerPeriodRevenueOverride({
    period,
    jobExtraFields,
    periodIndex,
    rowOffset,
    periodYm,
  });

  if (ov.overridden) {
    return {
      targetRevenue: ov.amount,
      baseTargetRevenue,
      isOverridden: true,
    };
  }
  if (period && period.is_manual_override === true && period.metadata?.unifiedPeriodAnchor === true && period.metadata?.directCostOverridden !== true && period.metadata?.revenueOverridden !== false) {
    const pRev = typeof period.revenue === "number" ? period.revenue : parseFloat(stripCurrency(period.revenue));
    if (Number.isFinite(pRev) && pRev >= 0 && Math.abs(pRev - safeBase) > 0.005) return { targetRevenue: round2PeriodDc_(pRev), baseTargetRevenue, isOverridden: true };
  }
  return {
    targetRevenue: baseTargetRevenue,
    baseTargetRevenue,
    isOverridden: false,
  };
}

/**
 * Checks whether proposed per-period net fees stay aligned with physical Google Sheet
 * `ConfCalcs` / `jobVectors.js` half-away-from-zero cumulative month rounding.
 */
export function checkFixedRetainerInPlaceRevenueAlignment({
  baseMonthlyRevenue = 0,
  periodEntries = [],
} = {}) {
  const base = Number(baseMonthlyRevenue);
  if (!(base > 0) || !Array.isArray(periodEntries) || periodEntries.length === 0) {
    return { aligned: false, reason: "non_positive_base_revenue" };
  }
  const roundHalfAway = (x) => (x < 0 ? -Math.round(-x) : Math.round(x));
  let cumPrevNet = 0;
  let expectedPrevMonths = 0;
  for (const entry of periodEntries) {
    const netFee = Number(entry?.netFee);
    const interval = Math.max(1, Number(entry?.rowInterval) || 1);
    if (!(netFee > 0)) {
      return { aligned: false, reason: "zero_period_fee" };
    }
    const prevM = roundHalfAway(cumPrevNet / base);
    if (prevM !== expectedPrevMonths) {
      return { aligned: false, reason: "cumulative_month_shift" };
    }
    const es = Math.max(1, roundHalfAway(netFee / base));
    if (es !== interval) {
      return { aligned: false, reason: "period_span_shift" };
    }
    cumPrevNet += netFee;
    expectedPrevMonths += interval;
  }
  return { aligned: true, reason: "" };
}

function readExplicitExpenseVatChoice_(exp) {
  const raw = String(exp?.vat_applicable ?? exp?.vat ?? "").trim().toLowerCase();
  if (raw === "yes") return "Yes";
  if (raw === "no") return "No";
  return "";
}

function isNonEmptyExpenseForVat_(exp) {
  if (!exp) return false;
  const amtRaw = exp.amount;
  const amt = typeof amtRaw === "number" ? amtRaw : parseFloat(String(amtRaw ?? "").replace(/[£$€,\s]/g, ""));
  const id = String(exp.external_app_id ?? exp.appId ?? exp.transactionId ?? "").trim();
  const desc = String(exp.description ?? exp.desc ?? "").trim();
  return (Number.isFinite(amt) && Math.abs(amt) >= 0.005) || Boolean(id) || Boolean(desc);
}

function isPlaceholderLikeForVat_(exp) {
  if (!exp) return true;
  if (exp.is_placeholder === true || exp.isPlaceholder === true) return true;
  const id = String(exp.external_app_id ?? exp.appId ?? exp.transactionId ?? "").trim();
  const desc = String(exp.description ?? exp.desc ?? "").trim();
  const st = String(exp.status ?? "").trim();
  return isPlaceholderExpense(id, desc, st);
}

/**
 * Infers a uniform explicit VAT choice ("Yes" | "No" | "") for a fixed-retainer
 * auto-placeholder direct cost from existing bills on the same period or sibling periods.
 */
export function inferRetainerDirectCostVatOverride({
  periodExpenses = [],
  allJobExpenses = [],
} = {}) {
  const findUniformVat = (list, filterFn) => {
    const vals = new Set();
    for (const exp of Array.isArray(list) ? list : []) {
      if (!isNonEmptyExpenseForVat_(exp) || !filterFn(exp)) continue;
      const v = readExplicitExpenseVatChoice_(exp);
      if (v) vals.add(v);
    }
    if (vals.size === 1) return [...vals][0];
    return "";
  };

  // Tier 1: non-auto (real or manual placeholder) bills in the same period
  const tier1 = findUniformVat(periodExpenses, (e) => !isPlaceholderLikeForVat_(e));
  if (tier1) return tier1;

  // Tier 2: non-auto bills across the whole retainer job
  const tier2 = findUniformVat(allJobExpenses, (e) => !isPlaceholderLikeForVat_(e));
  if (tier2) return tier2;

  // Tier 3: existing placeholder bills across the whole retainer job if uniformly "No"
  const tier3 = findUniformVat(allJobExpenses, (e) => isPlaceholderLikeForVat_(e));
  if (tier3 === "No") return "No";

  return "";
}

export function stripCurrency(v, thousandsSeparator = ",") {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  const s = String(v).trim();
  if (s.toLowerCase() === "undefined" || s.toLowerCase() === "null") return "";
  const isParenNeg = /^\(.*\)$/.test(s) && !s.includes("-");
  let normalized = s.replace(/[^\d.,-]/g, "").trim();
  if (!normalized) return "";
  if (thousandsSeparator === ".") {
    if (normalized.includes(".") && normalized.includes(",")) {
      if (normalized.lastIndexOf(",") > normalized.lastIndexOf(".")) {
        normalized = normalized.replace(/\./g, "").replace(/,/g, ".");
      } else {
        normalized = normalized.replace(/,/g, "");
      }
    } else if (normalized.includes(",")) {
      const commaCount = (normalized.match(/,/g) || []).length;
      normalized = commaCount === 1
        ? normalized.replace(",", ".")
        : normalized.replace(/,/g, "");
    } else if (/^-?\d{1,3}(?:\.\d{3})+$/.test(normalized)) {
      normalized = normalized.replace(/\./g, "");
    }
  } else {
    normalized = normalized.replace(/,/g, "");
  }
  let clean = normalized.replace(/[^\d.-]/g, "").trim();
  if (isParenNeg && clean && !clean.startsWith("-")) {
    clean = `-${clean}`;
  }
  return isNaN(Number(clean)) || clean === "" ? "" : clean;
}

export function parseLocaleNumberInput(raw, thousandsSeparator = ",") {
  if (raw === null || raw === undefined) return NaN;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : NaN;
  const str = String(raw).trim();
  if (!str) return NaN;
  const isParenNeg = str.startsWith("(") && str.endsWith(")");
  let cleaned = stripCurrency(str.replace(/[()]/g, ""), thousandsSeparator);
  if (!cleaned || cleaned === "-") return NaN;
  if (isParenNeg && !cleaned.startsWith("-")) cleaned = `-${cleaned}`;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : NaN;
}

export function formatCurrency(val) {
  const s = String(val || "").trim();
  if (!s) return "";
  const hasSymbol = /^[£$€]/.test(s);
  const symbol = hasSymbol ? s.charAt(0) : "£";
  const num = parseFloat(s.replace(/[£$€,\s]/g, ""));
  if (isNaN(num)) return s;
  return symbol + num.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function isPlaceholderInvoice(ref, status) {
  const s = String(typeof ref === "object" ? (ref?.ref || "") : ref || "").trim().toUpperCase();
  const st = String(typeof ref === "object" ? (ref?.status || "") : status || "").trim().toUpperCase();
  // A blank, missing, or fallback reference makes the invoice a placeholder
  if (!s || s === "NO REF" || s === "REF" || s === "-") return true;
  return (
    s.startsWith("PLACE") ||
    s.includes("PLACE-INV") ||
    s.includes("MANUAL-INV") ||
    s.startsWith("MANUAL") ||
    s.includes("PLACEHOLDER") ||
    st.includes("PLACEHOLDER")
  );
}

/**
 * Builds a Set of normalized reference variants for matching accounting invoice
 * numbers (e.g. "INV-1542", "#1542", "001542") against Pulse slot refs.
 */
export function buildAllocatedInvoiceRefVariants(allocatedInvoiceNumbers = []) {
  const out = new Set();
  const list = Array.isArray(allocatedInvoiceNumbers)
    ? allocatedInvoiceNumbers
    : allocatedInvoiceNumbers
      ? [allocatedInvoiceNumbers]
      : [];
  for (const raw of list) {
    const exact = String(raw ?? "").replace(/^'/, "").trim().replace(/^#/, "").toLowerCase();
    if (!exact) continue;
    out.add(exact);
    const stripped = exact.replace(/^(?:inv|si)[-\s#/_]*/i, "");
    if (stripped.length >= 2) {
      out.add(stripped);
      const noZero = stripped.replace(/^0+(?=\d)/, "");
      if (noZero.length >= 2) out.add(noZero);
    }
  }
  return out;
}

/**
 * Returns true when a non-placeholder Pulse invoice slot ref matches any variant
 * in an `allocatedRefVariantSet` built by `buildAllocatedInvoiceRefVariants`.
 */
export function matchesAllocatedInvoiceRef(slotRef, allocatedRefVariantSet) {
  if (!slotRef || !allocatedRefVariantSet || allocatedRefVariantSet.size === 0) return false;
  if (isPlaceholderInvoice(slotRef)) return false;
  const exact = String(slotRef).replace(/^'/, "").trim().replace(/^#/, "").toLowerCase();
  if (!exact) return false;
  if (allocatedRefVariantSet.has(exact)) return true;
  const stripped = exact.replace(/^(?:inv|si)[-\s#/_]*/i, "");
  if (stripped.length >= 2 && allocatedRefVariantSet.has(stripped)) return true;
  const noZero = stripped.replace(/^0+(?=\d)/, "");
  if (noZero.length >= 2 && allocatedRefVariantSet.has(noZero)) return true;
  return false;
}

/**
 * Classifies an invoice slot for `revenue_mismatch` calculations into:
 * - real/actual invoice (including drafts with real numbers & credit notes)
 * - automatic placeholder (`PLACE-INV-...`)
 * - manual placeholder (blank ref without Sent/Paid/Overdue status, `MANUAL-INV-...`, `NO REF`, `REF`, `-`, `PLACEHOLDER`, etc.)
 */
export function classifyRevenueMismatchInvoiceSlot(ref, status) {
  const refStr = String(
    typeof ref === "object" && ref !== null ? (ref.ref ?? ref.invoice_ref ?? "") : (ref ?? "")
  ).trim();
  const statusStr = String(
    typeof ref === "object" && ref !== null ? (ref.status ?? "") : (status ?? "")
  ).trim();
  const stLow = statusStr.toLowerCase();
  const isSentOrPaid = stLow.includes("sent") || stLow.includes("paid") || stLow.includes("overdue");
  // A blank-ref invoice explicitly marked Sent/Paid/Overdue is treated as real, not a manual placeholder
  const isPlaceholder = isPlaceholderInvoice(refStr, statusStr) && !(refStr === "" && isSentOrPaid);
  const isAutoPlaceholder = isPlaceholder && /^PLACE-INV/i.test(refStr);
  const isManualPlaceholder = isPlaceholder && !isAutoPlaceholder;
  return { isPlaceholder, isAutoPlaceholder, isManualPlaceholder };
}

export function isPlaceholderExpense(appId, description, status) {
  const id = String(typeof appId === "object" ? (appId?.transactionId || appId?.appId || appId?.id || appId?.ref || "") : appId || "").trim().toUpperCase();
  const desc = String(typeof appId === "object" ? (appId?.description || appId?.desc || appId?.rawDesc || "") : description || "").trim().toUpperCase();
  const st = String(typeof appId === "object" ? (appId?.status || "") : status || "").trim().toUpperCase();

  // A blank, missing, or fallback reference makes the expense a placeholder / manual entry
  if (!id || id === "NO REF" || id === "REF" || id === "-") return true;

  const tags = ["PLACE-EXP", "PLACE-COMM", "MANUAL-EXP", "MANUAL-ENTRY", "UNRECON-GAP", "PLACE-GAP", "MANUAL-GAP", "PLACEHOLDER"];
  return (
    tags.some((t) => id.includes(t) || desc.includes(t) || st.includes(t)) ||
    id.startsWith("PLACE") ||
    desc.startsWith("PLACE") ||
    id.startsWith("MANUAL") ||
    desc.startsWith("MANUAL")
  );
}

const GAP_PROMOTE_MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function isUnreconGapExpenseId(appId) {
  const id = String(appId || "").trim().toUpperCase();
  return id.startsWith("UNRECON-GAP") || id.startsWith("PLACE-GAP") || id.startsWith("MANUAL-GAP");
}

export function promoteEditedGapPlaceholderBlock(
  block,
  { contractorName = "", monthLabel = "", periodYm = "", generateId = null } = {}
) {
  if (!block || !isUnreconGapExpenseId(block.appId)) return block;

  let dateStr = "Entry";
  const mMatch = String(monthLabel || "").match(/([a-zA-Z]{3})[\s'\-]*(\d{2,4})/);
  if (mMatch) {
    dateStr = `${mMatch[1]}-${mMatch[2].slice(-2)}`;
  } else {
    const ymMatch = String(periodYm || "").trim().match(/^(\d{4})-(\d{2})$/);
    if (ymMatch) {
      const mIdx = parseInt(ymMatch[2], 10) - 1;
      if (mIdx >= 0 && mIdx < 12) {
        dateStr = `${GAP_PROMOTE_MONTH_NAMES[mIdx]}-${ymMatch[1].slice(-2)}`;
      }
    }
  }

  const nextAppId =
    typeof generateId === "function"
      ? generateId(contractorName, dateStr)
      : (() => {
          const cleanName = String(contractorName || "Row").trim().replace(/[^a-zA-Z0-9]/g, "");
          const shortCode = cleanName.slice(0, 5) || "Vend";
          const rand = Math.floor(1000 + Math.random() * 9000);
          return `PLACE-EXP-${dateStr}-${shortCode}-${rand}`;
        })();

  const rawDesc = String(block.description || "").trim();
  const cleanContractor = String(contractorName || "Contractor").trim() || "Contractor";
  const nextDesc =
    !rawDesc || /^manual\/unaccounted balance\s*\(gap\)$/i.test(rawDesc)
      ? `Placeholder Entry - ${cleanContractor}`
      : rawDesc;

  return {
    ...block,
    appId: nextAppId,
    description: nextDesc,
  };
}

export function prepareBlockForMonthMove(
  block,
  {
    contractorName = "",
    destMonthLabel = "",
    destPeriodYm = "",
    destRecDate = "",
    destPayDate = "",
    randomFn = Math.random,
  } = {}
) {
  if (!block || typeof block !== "object") return block;
  const rawAppId = String(block.appId || "").trim();
  const idUpper = rawAppId.toUpperCase();
  if (idUpper.startsWith("PLACE-COMM-")) return block;
  if (!isPlaceholderExpense(rawAppId, block.description, block.status)) {
    return { ...block };
  }

  let destDateStr = "";
  const mMatch = String(destMonthLabel || "").match(/([a-zA-Z]{3})[\s'\-]*(\d{2,4})/);
  if (mMatch) {
    const mIdx = GAP_PROMOTE_MONTH_NAMES.findIndex((x) => x.toLowerCase() === mMatch[1].toLowerCase());
    if (mIdx >= 0) {
      destDateStr = `${GAP_PROMOTE_MONTH_NAMES[mIdx]}-${mMatch[2].slice(-2)}`;
    } else {
      destDateStr = `${mMatch[1]}-${mMatch[2].slice(-2)}`;
    }
  } else {
    const ymMatch = String(destPeriodYm || "").trim().match(/^(\d{4})-(\d{2})$/);
    if (ymMatch) {
      const mIdx = parseInt(ymMatch[2], 10) - 1;
      if (mIdx >= 0 && mIdx < 12) {
        destDateStr = `${GAP_PROMOTE_MONTH_NAMES[mIdx]}-${ymMatch[1].slice(-2)}`;
      }
    }
  }

  const nextRecDate = destRecDate || block.recDate || "";
  const nextPayDate = destPayDate || block.payDate || "";

  if (isUnreconGapExpenseId(rawAppId)) {
    const promoted = promoteEditedGapPlaceholderBlock(block, {
      contractorName,
      monthLabel: destMonthLabel,
      periodYm: destPeriodYm,
      generateId: (cName, dStr) => {
        const cleanName = String(cName || "Row").trim().replace(/[^a-zA-Z0-9]/g, "");
        const shortCode = cleanName.slice(0, 5) || "Vend";
        const rand = Math.floor(1000 + randomFn() * 9000);
        return `PLACE-EXP-${dStr || destDateStr || "Entry"}-${shortCode}-${rand}`;
      },
    });
    return {
      ...promoted,
      recDate: nextRecDate,
      payDate: nextPayDate,
    };
  }

  let nextAppId = rawAppId;
  if (destDateStr) {
    const stampMatch = rawAppId.match(/^(PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY)-([A-Za-z]{3})-?(\d{2})([-_].*)?$/i);
    if (stampMatch) {
      nextAppId = `${stampMatch[1].toUpperCase()}-${destDateStr}${stampMatch[4] || ""}`;
    }
  }

  return {
    ...block,
    appId: nextAppId,
    recDate: nextRecDate,
    payDate: nextPayDate,
  };
}

const RECONCILE_EXCLUDED_STATUSES = new Set([
  "paid",
  "complete",
  "received",
  "part-paid (paid)",
  "void",
  "voided",
  "deleted",
  "cancelled",
  "canceled",
]);

export function reconcileDestPlaceholdersWithMovedBill(
  destBlocks,
  movedBillAmount,
  { targetAlertAppId = "" } = {}
) {
  const safeDest = Array.isArray(destBlocks) ? destBlocks : [];
  const billAmt = Math.round((parseFloat(String(movedBillAmount ?? "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
  if (safeDest.length === 0 || billAmt <= 0.005) {
    return {
      reconciledBlocks: [...safeDest],
      removedAppIds: [],
      reducedEntries: [],
      absorbedAmount: 0,
      remainingPlaceholderTotal: 0,
      alertedPlaceholderCleared: false,
    };
  }

  const cleanTargetId = String(targetAlertAppId || "").trim();
  const isCandidate = (b) => {
    const appId = String(b?.appId || "").trim();
    const idUpper = appId.toUpperCase();
    if (idUpper.startsWith("PLACE-COMM-")) return false;
    const stLower = String(b?.status || "").trim().toLowerCase();
    if (RECONCILE_EXCLUDED_STATUSES.has(stLower)) return false;
    const isPh = isPlaceholderExpense(appId, b?.description, b?.status) || isUnreconGapExpenseId(appId);
    if (!isPh) return false;
    const amt = Math.round((parseFloat(String(b?.amount ?? "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
    return amt > 0.005;
  };

  const isAlertTargetMatch = (b) => {
    if (!cleanTargetId) return false;
    const appId = String(b?.appId || "").trim();
    if (cleanTargetId === "UNRECON-GAP") return isUnreconGapExpenseId(appId);
    return appId === cleanTargetId;
  };

  const candidates = [];
  for (let i = 0; i < safeDest.length; i++) {
    const b = safeDest[i];
    if (!isCandidate(b)) continue;
    const amt = Math.round((parseFloat(String(b?.amount ?? "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
    const targetMatch = isAlertTargetMatch(b);
    const exactAmtMatch = Math.abs(amt - billAmt) < 0.01;
    candidates.push({ idx: i, amt, targetMatch, exactAmtMatch });
  }

  if (candidates.length === 0) {
    return {
      reconciledBlocks: [...safeDest],
      removedAppIds: [],
      reducedEntries: [],
      absorbedAmount: 0,
      remainingPlaceholderTotal: 0,
      alertedPlaceholderCleared: false,
    };
  }

  candidates.sort((a, b) => {
    if (a.targetMatch !== b.targetMatch) return a.targetMatch ? -1 : 1;
    if (a.exactAmtMatch !== b.exactAmtMatch) return a.exactAmtMatch ? -1 : 1;
    return a.idx - b.idx;
  });

  const matchedAlertIdx = candidates.find((c) => c.targetMatch)?.idx ?? -1;
  const removedIndices = new Set();
  const updatedAmounts = new Map();
  const removedAppIds = [];
  const reducedEntries = [];
  let remaining = billAmt;
  let absorbedAmount = 0;

  for (const c of candidates) {
    if (remaining <= 0.005) break;
    const b = safeDest[c.idx];
    if (c.amt <= remaining + 0.005) {
      removedIndices.add(c.idx);
      removedAppIds.push(String(b?.appId || "").trim());
      absorbedAmount += c.amt;
      remaining = Math.round(Math.max(0, remaining - c.amt) * 100) / 100;
    } else {
      const nextAmt = Math.round((c.amt - remaining) * 100) / 100;
      updatedAmounts.set(c.idx, nextAmt);
      reducedEntries.push({
        appId: String(b?.appId || "").trim(),
        previousAmount: c.amt,
        newAmount: nextAmt,
      });
      absorbedAmount += remaining;
      remaining = 0;
    }
  }

  const reconciledBlocks = [];
  let remainingPlaceholderTotal = 0;
  for (let i = 0; i < safeDest.length; i++) {
    if (removedIndices.has(i)) continue;
    const orig = safeDest[i];
    const nextBlk = updatedAmounts.has(i) ? { ...orig, amount: updatedAmounts.get(i) } : orig;
    reconciledBlocks.push(nextBlk);
    if (isCandidate(nextBlk)) {
      const amt = Math.round((parseFloat(String(nextBlk?.amount ?? "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
      remainingPlaceholderTotal += amt;
    }
  }
  remainingPlaceholderTotal = Math.round(remainingPlaceholderTotal * 100) / 100;

  const alertedPlaceholderCleared =
    matchedAlertIdx >= 0
      ? removedIndices.has(matchedAlertIdx)
      : removedAppIds.length > 0 && remainingPlaceholderTotal <= 0.005;

  return {
    reconciledBlocks,
    removedAppIds,
    reducedEntries,
    absorbedAmount: Math.round(absorbedAmount * 100) / 100,
    remainingPlaceholderTotal,
    alertedPlaceholderCleared,
  };
}

export function isStaleOutgoingsAlertResolvedBySave({
  alertType = "",
  updatedBlock = null,
  isAlertedEntry = false,
  nowDate = new Date(),
} = {}) {
  if (!isAlertedEntry || !updatedBlock) return { resolved: false, resolution: "" };
  if (alertType && alertType !== "stale_unrecon_gap") return { resolved: false, resolution: "" };

  const amt = parseFloat(String(updatedBlock.amount ?? "").replace(/[£$€,\s]/g, ""));
  if (Number.isFinite(amt) && amt <= 0.005) {
    return { resolved: true, resolution: "Set contractor placeholder amount to £0.00" };
  }

  if (updatedBlock.recDate) {
    const parsed = parseSheetDate(updatedBlock.recDate);
    if (parsed && !Number.isNaN(parsed.getTime())) {
      const refNow = nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate : new Date();
      const todayEnd = new Date(refNow.getFullYear(), refNow.getMonth(), refNow.getDate(), 23, 59, 59, 999);
      if (parsed.getTime() > todayEnd.getTime()) {
        return {
          resolved: true,
          resolution: `Updated expected received date to ${toSheetDateFormat(updatedBlock.recDate)}`,
        };
      }
    }
  }

  return { resolved: false, resolution: "" };
}

export function isDraftInvoice(ref, status) {
  let st = "";
  if (typeof ref === "object" && ref !== null) {
    st = String(ref.status || "").trim().toLowerCase();
  } else if (status !== undefined) {
    st = String(status || "").trim().toLowerCase();
  } else {
    st = String(ref || "").trim().toLowerCase();
  }
  return st === "draft" || st.includes("draft") || st.includes("awaiting") || st.includes("submitted");
}

export function isDraftExpense(item, status) {
  let st = "";
  if (typeof item === "object" && item !== null) {
    st = String(item.status || "").trim().toLowerCase();
  } else if (status !== undefined) {
    st = String(status || "").trim().toLowerCase();
  } else {
    st = String(item || "").trim().toLowerCase();
  }
  return st === "draft" || st.includes("draft");
}

export const INVOICE_STATUS_OPTIONS = [
  "Draft",
  "Sent",
  "Paid",
  "Part-paid (received)",
  "Part-paid (balance)",
];

export const EXPENSE_STATUS_OPTIONS = [
  "Received",
  "Paid",
  "Part-paid (paid)",
  "Part-paid (balance)",
];

export function canonicalizeInvoiceStatus(st) {
  if (!st) return "";
  const s = String(st).trim();
  const lower = s.toLowerCase();
  if (lower === "draft") return "Draft";
  if (lower === "sent") return "Sent";
  if (lower === "paid") return "Paid";
  if (lower.includes("balance")) return "Part-paid (balance)";
  if (lower.includes("part-paid") || lower.includes("part paid") || lower.includes("partpaid")) {
    if (lower.includes("balance")) return "Part-paid (balance)";
    return "Part-paid (received)";
  }
  return s;
}

export function canonicalizeExpenseStatus(st) {
  if (!st) return "";
  const s = String(st).trim();
  const lower = s.toLowerCase();
  if (lower === "received") return "Received";
  if (lower === "paid") return "Paid";
  if (lower.includes("balance")) return "Part-paid (balance)";
  if (lower.includes("part-paid") || lower.includes("part paid") || lower.includes("partpaid")) {
    if (lower.includes("balance")) return "Part-paid (balance)";
    return "Part-paid (paid)";
  }
  return s;
}

export function getStatusPill(status) {
  const s = String(status || "").trim();
  const lower = s.toLowerCase();
  if (lower === "paid") return { background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" };
  if (lower === "draft") return { background: "#ffedd5", color: "#9a3412", border: "1px solid #fed7aa" };
  if (lower === "sent" || lower === "received") return { background: "#e0f2fe", color: "#0369a1", border: "1px solid #bae6fd" };
  if (lower.includes("part-paid") || lower.includes("part paid") || lower.includes("partpaid")) {
    return { background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" };
  }
  return { background: "#f1f5f9", color: "#475569", border: "1px solid #e2e8f0" };
}

/**
 * Groups raw invoice slots for display on Job views/modals.
 * Invoices sharing the same non-placeholder reference where at least one tranche
 * is part-paid (or one is received/paid and one is balance) are collapsed into a
 * single composite object. The underlying array indices are preserved so that edits
 * (e.g. days to pay on the balance tranche) can update the exact slot in editingJob.invoices.
 */
export function groupInvoicesForDisplay(invoices, thousandsSeparator = ",") {
  if (!Array.isArray(invoices) || invoices.length === 0) return [];

  // 1. Identify companion groups by normalized reference
  const groupsByRef = new Map();
  invoices.forEach((inv, idx) => {
    const rawRef = String(inv?.ref || "").trim();
    const isPlaceholder = isPlaceholderInvoice(rawRef, inv?.status);
    if (rawRef && !isPlaceholder) {
      const key = rawRef.toUpperCase();
      if (!groupsByRef.has(key)) {
        groupsByRef.set(key, []);
      }
      groupsByRef.get(key).push({ ...inv, originalIndex: idx });
    }
  });

  const processedIndices = new Set();
  const result = [];

  invoices.forEach((inv, idx) => {
    if (processedIndices.has(idx)) return;

    const rawRef = String(inv?.ref || "").trim();
    const isPlaceholder = isPlaceholderInvoice(rawRef, inv?.status);
    const key = rawRef ? rawRef.toUpperCase() : null;
    const group = key ? groupsByRef.get(key) : null;
    // Check if this invoice is part of a multi-slot part-paid or multi-tranche group
    const isMultiTranche = group && group.length > 1;

    if (isMultiTranche) {
      group.forEach((item) => processedIndices.add(item.originalIndex));

      const receivedTranches = [];
      /** @type {any} */
      let balanceTranche = null;

      group.forEach((item) => {
        const st = String(item.status || "").toLowerCase();
        if (st.includes("balance")) {
          if (!balanceTranche) {
            balanceTranche = item;
          } else {
            receivedTranches.push(item);
          }
        } else {
          receivedTranches.push(item);
        }
      });

      let totalAmount = 0;
      let receivedAmount = 0;
      let balanceAmount = 0;

      group.forEach((item) => {
        const amt = parseFloat(stripCurrency(item.amount, thousandsSeparator)) || 0;
        totalAmount += amt;
        const st = String(item.status || "").toLowerCase();
        if (st.includes("balance")) {
          balanceAmount += amt;
        } else {
          receivedAmount += amt;
        }
      });

      const allMarkedPaid = group.every((item) => {
        const st = String(item.status || "").toLowerCase();
        return st === "paid" || st.includes("paid in full");
      });

      if (allMarkedPaid || (!balanceTranche && balanceAmount <= 0.005)) {
        receivedAmount = totalAmount;
        balanceAmount = 0;
        balanceTranche = null;
      } else if (balanceAmount === 0 && balanceTranche) {
        balanceAmount = Math.max(0, totalAmount - receivedAmount);
      }

      const percentPaid = totalAmount > 0 ? Math.min(100, Math.max(0, (receivedAmount / totalAmount) * 100)) : (allMarkedPaid ? 100 : 0);
      const isFullyPaid = allMarkedPaid || balanceAmount <= 0.005 || !balanceTranche || String(balanceTranche.status || "").toLowerCase() === "paid";
      const primaryTranche = balanceTranche || receivedTranches[0] || group[0];

      result.push({
        ...primaryTranche,
        isComposite: true,
        ref: group[0].ref,
        totalAmount,
        receivedAmount,
        balanceAmount,
        percentPaid,
        isFullyPaid,
        status: isFullyPaid ? "Paid" : "Part-paid",
        receivedTranches,
        balanceTranche,
        allTranches: group,
        originalIndex: primaryTranche.originalIndex,
        originalIndices: group.map((g) => g.originalIndex),
      });
    } else {
      processedIndices.add(idx);
      result.push({
        ...inv,
        originalIndex: idx,
        isComposite: false,
      });
    }
  });

  return result;
}

/**
 * Groups raw expense slots for display on Job views/modals.
 */
export function groupExpensesForDisplay(expenses, thousandsSeparator = ",") {
  if (!Array.isArray(expenses) || expenses.length === 0) return [];

  const groupsByKey = new Map();
  expenses.forEach((exp, idx) => {
    const rawId = String(exp?.appId || exp?.transactionId || exp?.id || exp?.ref || "").trim();
    const isPlaceholder = isPlaceholderExpense(rawId, exp?.desc || exp?.description, exp?.status);
    if (rawId && !isPlaceholder) {
      const key = rawId.toUpperCase();
      if (!groupsByKey.has(key)) {
        groupsByKey.set(key, []);
      }
      groupsByKey.get(key).push({ ...exp, originalIndex: idx });
    }
  });

  const processedIndices = new Set();
  const result = [];

  expenses.forEach((exp, idx) => {
    if (processedIndices.has(idx)) return;

    const rawId = String(exp?.appId || exp?.transactionId || exp?.id || exp?.ref || "").trim();
    const isPlaceholder = isPlaceholderExpense(rawId, exp?.desc || exp?.description, exp?.status);
    const key = (rawId && !isPlaceholder) ? rawId.toUpperCase() : null;
    const group = key ? groupsByKey.get(key) : null;

    const isMultiTranche = group && group.length > 1;

    if (isMultiTranche) {
      group.forEach((item) => processedIndices.add(item.originalIndex));

      const paidTranches = [];
      /** @type {any} */
      let balanceTranche = null;

      group.forEach((item) => {
        const st = String(item.status || "").toLowerCase();
        if (st.includes("balance")) {
          if (!balanceTranche) balanceTranche = item;
          else paidTranches.push(item);
        } else {
          paidTranches.push(item);
        }
      });

      let totalAmount = 0;
      let paidAmount = 0;
      let balanceAmount = 0;

      group.forEach((item) => {
        const amt = parseFloat(stripCurrency(item.amount, thousandsSeparator)) || 0;
        totalAmount += amt;
        const st = String(item.status || "").toLowerCase();
        if (st.includes("balance")) {
          balanceAmount += amt;
        } else {
          paidAmount += amt;
        }
      });

      const allMarkedPaid = group.every((item) => {
        const st = String(item.status || "").toLowerCase();
        return st === "paid" || st === "complete" || st.includes("paid in full");
      });

      if (allMarkedPaid || (!balanceTranche && balanceAmount <= 0.005)) {
        paidAmount = totalAmount;
        balanceAmount = 0;
        balanceTranche = null;
      } else if (balanceAmount === 0 && balanceTranche) {
        balanceAmount = Math.max(0, totalAmount - paidAmount);
      }

      const percentPaid = totalAmount > 0 ? Math.min(100, Math.max(0, (paidAmount / totalAmount) * 100)) : (allMarkedPaid ? 100 : 0);
      const isFullyPaid = allMarkedPaid || balanceAmount <= 0.005 || !balanceTranche || String(balanceTranche.status || "").toLowerCase() === "paid";
      const primaryTranche = balanceTranche || paidTranches[0] || group[0];

      result.push({
        ...primaryTranche,
        isComposite: true,
        desc: group[0].desc,
        appId: group[0].appId,
        totalAmount,
        paidAmount,
        balanceAmount,
        percentPaid,
        isFullyPaid,
        status: isFullyPaid ? "Paid" : "Part-paid",
        paidTranches,
        balanceTranche,
        allTranches: group,
        originalIndex: primaryTranche.originalIndex,
        originalIndices: group.map((g) => g.originalIndex),
      });
    } else {
      processedIndices.add(idx);
      result.push({
        ...exp,
        originalIndex: idx,
        isComposite: false,
      });
    }
  });

  return result;
}

/**
 * Groups slot items for JobDetailModal and JobsView.
 * Takes the output array of getJobInvoiceItems() or getJobExpenseItems()
 * (where each item is { id, rowNum, slotNum, slot, row, label, subLabel })
 * and groups multi-tranche part-paid companion slots into a unified composite item.
 */
export function groupSlotItemsForDisplay(items, type = "invoice", thousandsSeparator = ",") {
  if (!Array.isArray(items) || items.length === 0) return [];

  const groupsByKey = new Map();
  items.forEach((item, idx) => {
    const slot = item.slot || {};
    let key = null;
    if (type === "invoice") {
      const ref = String(slot.ref || "").trim();
      if (ref && !isPlaceholderInvoice(ref, slot.status)) {
        key = ref.toUpperCase();
      }
    } else {
      const id = String(slot.transactionId || slot.id || slot.appId || slot.ref || "").trim();
      const desc = String(slot.description || slot.desc || "").trim();
      if (id && !isPlaceholderExpense(id, desc, slot.status)) {
        key = id.toUpperCase();
      }
    }

    if (key) {
      if (!groupsByKey.has(key)) groupsByKey.set(key, []);
      groupsByKey.get(key).push({ ...item, itemIndex: idx });
    }
  });

  const processedIndices = new Set();
  const result = [];

  items.forEach((item, idx) => {
    if (processedIndices.has(idx)) return;

    const slot = item.slot || {};
    let key = null;
    if (type === "invoice") {
      const ref = String(slot.ref || "").trim();
      if (ref && !isPlaceholderInvoice(ref, slot.status)) {
        key = ref.toUpperCase();
      }
    } else {
      const id = String(slot.transactionId || slot.id || slot.appId || slot.ref || "").trim();
      const desc = String(slot.description || slot.desc || "").trim();
      if (id && !isPlaceholderExpense(id, desc, slot.status)) {
        key = id.toUpperCase();
      }
    }

    const group = key ? groupsByKey.get(key) : null;
    const isMultiTranche = group && group.length > 1;

    if (isMultiTranche) {
      group.forEach((g) => processedIndices.add(g.itemIndex));

      const receivedTranches = [];
      /** @type {any} */
      let balanceTranche = null;

      let totalAmount = 0;
      let receivedAmount = 0;
      let balanceAmount = 0;

      group.forEach((g) => {
        const s = g.slot || {};
        const amt = parseFloat(stripCurrency(s.amount, thousandsSeparator)) || 0;
        totalAmount += amt;
        const st = String(s.status || "").toLowerCase();
        if (st.includes("balance")) {
          balanceAmount += amt;
          if (!balanceTranche) balanceTranche = g;
          else receivedTranches.push(g);
        } else {
          receivedAmount += amt;
          receivedTranches.push(g);
        }
      });

      const allMarkedPaid = group.every((g) => {
        const st = String(g.slot?.status || "").toLowerCase();
        return st === "paid" || st === "complete" || st.includes("paid in full");
      });

      if (allMarkedPaid || (!balanceTranche && balanceAmount <= 0.005)) {
        receivedAmount = totalAmount;
        balanceAmount = 0;
        balanceTranche = null;
      } else if (balanceAmount === 0 && balanceTranche) {
        balanceAmount = Math.max(0, totalAmount - receivedAmount);
      }

      const percentPaid = totalAmount > 0 ? Math.min(100, Math.max(0, (receivedAmount / totalAmount) * 100)) : (allMarkedPaid ? 100 : 0);
      const isFullyPaid = allMarkedPaid || balanceAmount <= 0.005 || !balanceTranche || String(balanceTranche.slot?.status || "").toLowerCase() === "paid";
      const primaryItem = balanceTranche || receivedTranches[0] || group[0];

      // Reference by invoice number (e.g. #0844) or expense description/ref without sequential slot numbers
      const refStr = primaryItem.slot?.ref ? `#${primaryItem.slot.ref}` : null;
      const descStr = primaryItem.slot?.description || (primaryItem.slot?.transactionId ? `#${primaryItem.slot.transactionId}` : null);
      const combinedLabel = type === "invoice"
        ? (refStr || primaryItem.label)
        : (descStr || primaryItem.label || "Direct cost");

      result.push({
        ...primaryItem,
        id: `composite_${primaryItem.id}`,
        isComposite: true,
        type,
        label: combinedLabel,
        totalAmount,
        receivedAmount,
        balanceAmount,
        percentPaid,
        isFullyPaid,
        receivedTranches,
        balanceTranche,
        allTranches: group,
        slot: {
          ...primaryItem.slot,
          amount: totalAmount,
          status: isFullyPaid ? "Paid" : "Part-paid",
        },
      });
    } else {
      processedIndices.add(idx);
      result.push({
        ...item,
        isComposite: false,
      });
    }
  });

  return result;
}

export function hasActiveAccountingIntegration(accountingTool, integrations) {
  if (isSupportedAccountingTool(accountingTool)) return true;
  if (integrations?.xero?.connected || integrations?.quickbooks?.connected || integrations?.freeagent?.connected || integrations?.sage?.connected) return true;
  return false;
}

export function hasActiveCrmIntegration(crmTool) {
  if (!crmTool) return false;
  const s = String(crmTool).trim().toLowerCase();
  return s !== "none" && s !== "" && s !== "false";
}

export function isCrmDrivenTab(currentTab, crmDrives) {
  const tab = String(currentTab || "").trim().toLowerCase();
  const drives = String(crmDrives || "")
    .trim()
    .toLowerCase()
    .replace(/\s*&\s*/g, "and")
    .replace(/\s+/g, "");
  if (drives === "pipeandconf") return true;
  if (drives === "pipeline" && tab === "pipeline") return true;
  if (drives === "confirmed" && tab === "confirmed") return true;
  return false;
}

export function isCrmDeal(job, crmTool, crmDrives) {
  if (!hasActiveCrmIntegration(crmTool)) return false;
  const tab = String(job?.tabName || job?.status || job?.type || job?.rows?.[0]?.tabName || "").trim().toLowerCase();
  if (!isCrmDrivenTab(tab, crmDrives)) return false;
  const code = String(job?.projectCode || job?.rows?.[0]?.projectCode || "").trim();
  return code !== "";
}

export function getCrmDisplayName(crmTool) {
  if (!crmTool || String(crmTool).trim().toLowerCase() === "none") return "CRM";
  const s = String(crmTool).trim().toLowerCase();
  if (s.includes("hubspot")) return "HubSpot";
  if (s.includes("pipedrive")) return "Pipedrive";
  if (s.includes("monday")) return "Monday";
  if (s.includes("close")) return "Close";
  if (s.includes("capsule")) return "Capsule";
  if (s.includes("clickup")) return "ClickUp";
  if (s.includes("attio")) return "Attio";
  if (s.includes("zoho")) return "Zoho CRM";
  if (s.includes("notion")) return "Notion";
  if (s.includes("airtable")) return "Airtable";
  if (s.includes("asana")) return "Asana";
  if (s.includes("harvest")) return "Harvest";
  if (s.includes("clockify")) return "Clockify";
  if (s.includes("workamajig")) return "Workamajig";
  if (s.includes("sheet")) return "Google Sheet";
  if (s.includes("excel")) return "Excel";
  return "CRM";
}


export function parseYearMonth(val) {
  if (!val) return null;
  if (val instanceof Date && !isNaN(val.getTime())) {
    return { year: val.getFullYear(), month: val.getMonth() + 1 };
  }
  const s = String(val).trim();
  // 1. ISO format: YYYY-MM or YYYY-MM-DD
  const isoMatch = s.match(/^(\d{4})[-/](\d{1,2})/);
  if (isoMatch) {
    return { year: parseInt(isoMatch[1], 10), month: parseInt(isoMatch[2], 10) };
  }
  // 2. Month name and year: e.g. "Oct-26", "16-Oct-26", "Oct 2026", "October-2026"
  const monthMap = {
    jan: 1, january: 1,
    feb: 2, february: 2,
    mar: 3, march: 3,
    apr: 4, april: 4,
    may: 5,
    jun: 6, june: 6,
    jul: 7, july: 7,
    aug: 8, august: 8,
    sep: 9, sept: 9, september: 9,
    oct: 10, october: 10,
    nov: 11, november: 11,
    dec: 12, december: 12
  };
  const mMatch = s.match(/(?:^|\b|\d{1,2}[-/ ])([a-zA-Z]{3,9})[-/ ]?(\d{2,4})(?:$|\b)/i);
  if (mMatch) {
    const mStr = mMatch[1].toLowerCase();
    const mNum = monthMap[mStr];
    let yr = parseInt(mMatch[2], 10);
    if (yr < 100) yr += 2000;
    if (mNum && yr) return { year: yr, month: mNum };
  }
  const revMatch = s.match(/(?:^|\b)(\d{2,4})[-/ ]([a-zA-Z]{3,9})(?:$|\b)/i);
  if (revMatch) {
    const mStr = revMatch[2].toLowerCase();
    const mNum = monthMap[mStr];
    let yr = parseInt(revMatch[1], 10);
    if (yr < 100) yr += 2000;
    if (mNum && yr) return { year: yr, month: mNum };
  }
  const d = new Date(s);
  if (!isNaN(d.getTime()) && d.getFullYear() > 2000) {
    return { year: d.getFullYear(), month: d.getMonth() + 1 };
  }
  return null;
}

const EXPENSE_MONTH_SHORT_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Formats the target assignment month (e.g. "Dec 2026") for an Outgoings/contractor
 * triage option using the exact same precedence as writeOutgoingsExpense /
 * writeOutgoingsExpenseDirect: parseYearMonth(outgoingsData.expenseMonth || outgoingsData.recDate || fallbackDate).
 */
export function formatOutgoingsAssignmentMonth(outgoingsData, fallbackDate = "") {
  if (!outgoingsData || typeof outgoingsData !== "object") return "";
  const raw = outgoingsData.expenseMonth || outgoingsData.recDate || fallbackDate || "";
  const ym = parseYearMonth(raw);
  if (ym && ym.month >= 1 && ym.month <= 12 && ym.year) {
    return `${EXPENSE_MONTH_SHORT_NAMES[ym.month - 1]} ${ym.year}`;
  }
  const trimmed = String(outgoingsData.expenseMonth || "").trim();
  return trimmed || "";
}

export function getAlertSummary(alert) {
  if (alert.type === "invoice" || alert.flagType === "invoiceDashboardDiscr") {
    const inv = alert.summary;
    const vatLabel = inv?.vatIncluded && inv.vatIncluded > 0 ? " +VAT" : " (no VAT)";
    return `Invoice #${inv?.invoiceNo || inv?.reference || "?"} - £${inv?.amount?.toFixed(2) || "?"}${vatLabel}`;
  } else if (alert.type === "expense" || alert.flagType === "expenseDashboardDiscr" || alert.flagType === "contractorsDashboardDiscr" || alert.flagType === "passThroughDashboardDiscr") {
    const exp = alert.summary;
    const vat = parseFloat(String(exp?.vatAmount || "0").replace(/[£$€,\s]/g, "")) || 0;
    const vatLabel = vat > 0 ? " +VAT" : " (no VAT)";
    return `${exp?.description || "Expense"} - £${exp?.amount?.toFixed(2) || "?"}${vatLabel}`;
  } else if (alert.type === "crm" || alert.flagType?.includes("crm")) {
    const crm = alert.data;
    const flagType = alert.alertType || alert.flagType || "";

    const isAppDiscr = flagType === "crmConfAppDiscr" || flagType === "crmPipeAppDiscr";
    const isDashDiscr = flagType === "crmPipeDashDiscr" || flagType === "crmConfDashDiscr";
    const src = isAppDiscr ? crm?.sheetData : crm?.crmData;
    const client = src?.[0] || "";
    const job = src?.[1] || "";
    const code = src?.[2] || "";
    const base = `${client}${job ? " - " + job : ""}${code ? " (" + code + ")" : ""}` || "CRM alert";
    if (isDashDiscr && alert.subType === "field_mismatch" && alert.mismatchFields?.length) {
      return `${base} - ⚠ ${alert.mismatchFields.join(", ")} mismatch`;
    }
    return base;
  }
  return "Alert";
}

export function eomWorkMonthToTargetMonth(workMonthKey) {
  const [y, m] = String(workMonthKey || "").split("-").map(Number);
  if (!y || !m) return null;
  const d = new Date(y, m - 1 - 1, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function eomTargetMonthToWorkMonth(targetMonthKey) {
  const [y, m] = String(targetMonthKey || "").split("-").map(Number);
  if (!y || !m) return null;
  const d = new Date(y, m - 1 + 1, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export const PROACTIVE_TYPE_LABELS = {
  retainer_invoice: "Retainer invoice",
  retainer_credit_adjusted_invoice: "Retainer invoice matched with credit adjustment",
  crm_wipe: "CRM data wipe",
  crm_sync_blocked: "CRM sync paused",
  crm_data_auto_corrected: "CRM data auto-corrected",
  crm_override_conflict: "CRM override conflict",
  crm_override_superseded: "CRM updated overridden field",
  crm_override_stale: "Manual CRM override overdue",
  revenue_mismatch: "Revenue / invoiced mismatch",
  direct_costs_mismatch: "Direct costs / expenses mismatch",
  pipeline_confirmed_overlap: "Pipeline / Confirmed overlap",
  retainer_shrink_blocked: "Retainer row blocked from trimming",
  retainer_schedule_anomaly: "Retainer billing schedule anomaly",
  sheet_bridge_retainer_edit: "Direct sheet edit on retainer invoice",
  duplicate_confirmed_job: "Duplicate confirmed job",
  uninvoiced_new_job: "Uninvoiced new job",
  uninvoiced_revenue: "Uninvoiced revenue",
  deleted_invoice: "Deleted invoice",
  job_structure_error: "Job structure error",
  deleted_expense: "Deleted expense",
  unreceived_expenses: "Unreceived expenses",
  autolog_error: "Automation error",
  infinite_loop: "Infinite loop / automation conflict",
  stale_unrecon_gap: "Stale placeholder expenses",
  retroactive_outgoings_update: "Retroactive P&L outgoings update",
  unmapped_pl_category: "Unmapped P&L category",
  ye_journal_review: "Year-end journal review",
  fixed_depreciation_actuals_detected: "Actual depreciation vs fixed monthly setting",
  closed_month_date_change: "Closed-month project date change",
  part_paid_balance: "Part-paid balance",
  salary_forecast_in_actual_month: "Payroll forecast in actual month",
  external_sheet_sync_error: "External Google Sheet sync error",
  accounting_cross_check_drift: "Accounting cross-check discrepancy",
  unallocated_credit_note: "Unallocated credit note",
  unlinked_commission_payee: "Unlinked commission payee",
  commission_payable_on_payment: "Commission now payable",
  stale_cash_recon_carryover: "Cleared cash recon carry-over",
  unconfigured_initial_tax_placeholder: "Initial tax estimate unconfirmed",
  sub_zero_cash_dip: "Projected sub-zero cash balance",
  tax_pot_shortfall: "Tax savings pot shortfall",
};

export const KNOWN_PROACTIVE_ALERT_TYPES = new Set(Object.keys(PROACTIVE_TYPE_LABELS));

export const ACTIONABLE_ALERT_TYPE_ORDER = [
  "invoiceDashboardDiscr",
  "contractorsDashboardDiscr",
  "passThroughDashboardDiscr",
  "expenseDashboardDiscr",
  "crmPipeDashDiscr",
  "crmPipeAppDiscr",
  "crmConfDashDiscr",
  "crmConfAppDiscr",
];

export const PROACTIVE_ALERT_TYPE_ORDER = Object.keys(PROACTIVE_TYPE_LABELS);

export function compareAlertTypesByOrder(typeA, typeB, canonicalOrder = []) {
  const a = String(typeA || "");
  const b = String(typeB || "");
  const idxA = canonicalOrder.indexOf(a);
  const idxB = canonicalOrder.indexOf(b);
  if (idxA !== -1 && idxB !== -1) return idxA - idxB;
  if (idxA !== -1) return -1;
  if (idxB !== -1) return 1;
  return a.localeCompare(b);
}

export function getProactiveAlertBulkKey(alert) {
  return alert?.alertKey || alert?.fingerprintHash || (alert?.rowIndex != null ? `row-${alert.rowIndex}` : "");
}

function getAlertSortTuple_(item) {
  const m = item?.metadata || {};
  const primary = String(
    m.endClientName ||
    item?.endClientName ||
    m.jobClient ||
    item?.jobClient ||
    m.contractor ||
    item?.contractor ||
    m.employeeName ||
    item?.employeeName ||
    m.categoryName ||
    m.cleanName ||
    item?.categoryName ||
    item?.summary?.client ||
    item?.summary?.description ||
    item?.data?.crmData?.[0] ||
    item?.data?.sheetData?.[0] ||
    item?.data?.accounting?.[0] ||
    item?.flagDetail ||
    item?.detail ||
    item?.alertSummary ||
    ""
  ).trim().toLowerCase();
  const secondary = String(
    m.jobName ||
    item?.jobName ||
    m.projectCode ||
    item?.projectCode ||
    m.ref ||
    item?.ref ||
    m.invoiceRef ||
    item?.invoiceRef ||
    m.invoiceNo ||
    item?.invoiceNo ||
    m.expRef ||
    item?.expRef ||
    m.appId ||
    item?.appId ||
    m.monthLabel ||
    item?.monthLabel ||
    m.month ||
    item?.month ||
    item?.summary?.job ||
    item?.summary?.jobName ||
    item?.summary?.invoiceNo ||
    item?.summary?.reference ||
    item?.data?.crmData?.[1] ||
    item?.data?.sheetData?.[1] ||
    item?.heading ||
    item?.detail ||
    ""
  ).trim().toLowerCase();
  const tiebreaker = String(
    item?.alertKey ||
    item?.fingerprintHash ||
    item?.id ||
    (item?.sheetName && item?.rowNumber != null
      ? `${item.sheetName}:${String(item.rowNumber).padStart(6, "0")}`
      : "") ||
    (item?.rowIndex != null ? String(item.rowIndex).padStart(6, "0") : "")
  );
  return [primary, secondary, tiebreaker];
}

export function compareAlertsDeterministically(a, b) {
  const [a0, a1, a2] = getAlertSortTuple_(a);
  const [b0, b1, b2] = getAlertSortTuple_(b);
  const cmp0 = a0.localeCompare(b0);
  if (cmp0 !== 0) return cmp0;
  const cmp1 = a1.localeCompare(b1);
  if (cmp1 !== 0) return cmp1;
  return a2.localeCompare(b2);
}

export function groupAlertsDeterministically(
  items,
  getType,
  canonicalOrder = [],
  compareItems = compareAlertsDeterministically
) {
  const buckets = new Map();
  for (const item of items || []) {
    const type =
      (typeof getType === "function"
        ? getType(item)
        : item?.alertType || item?.flagType || item?.type) || "unknown";
    if (!buckets.has(type)) buckets.set(type, []);
    buckets.get(type).push(item);
  }
  const sortedTypes = Array.from(buckets.keys()).sort((a, b) =>
    compareAlertTypesByOrder(a, b, canonicalOrder)
  );
  const grouped = {};
  for (const type of sortedTypes) {
    const list = buckets.get(type).slice();
    if (typeof compareItems === "function") {
      list.sort(compareItems);
    }
    grouped[type] = list;
  }
  return grouped;
}

export const ADMIN_ONLY_FLAG_KEYS = new Set([
  "crmCopiedConfChecked",
  "crmCopiedConfUnchecked",
  "crmCopiedConfDelete",
  "retainerInvoicesCreated",
  "retainerInvoicesDeleted",
  "expenseAdded",
]);

export const ADMIN_ONLY_PROACTIVE_TYPES = new Set([
  "crm_wipe",
  "pipeline_confirmed_overlap",
  "retainer_shrink_blocked",
  "sheet_bridge_retainer_edit",
  "job_structure_error",
  "autolog_error",
  "infinite_loop",
  "accounting_cross_check_drift",
  "external_sheet_sync_error",
]);

export const ADMIN_ONLY_ALERT_TYPES = new Set([
  ...ADMIN_ONLY_FLAG_KEYS,
  ...ADMIN_ONLY_PROACTIVE_TYPES,
]);

const HELPER_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Clones and scrubs human-readable triage option fields for non-admin users (Rule 13),
 * leaving machine execution fields (recommendedActions, cellUpdates, tabName, jobRow, jobUuid) intact.
 */
export function sanitizeTriageOptionsForNonAdmin_(options) {
  if (!Array.isArray(options)) return options;
  return options.map((opt) => {
    if (!opt || typeof opt !== "object") return opt;
    const copy = { ...opt };
    for (const k of ["title", "explanation", "warning", "actionButtonText"]) {
      if (typeof copy[k] === "string" && copy[k]) {
        copy[k] = sanitizeSpreadsheetTerms(copy[k]);
      }
    }
    if (copy.diagnosis && typeof copy.diagnosis === "object") {
      copy.diagnosis = {
        ...copy.diagnosis,
        ...(typeof copy.diagnosis.summary === "string" ? { summary: sanitizeSpreadsheetTerms(copy.diagnosis.summary) } : {}),
        ...(typeof copy.diagnosis.details === "string" ? { details: sanitizeSpreadsheetTerms(copy.diagnosis.details) } : {}),
      };
    }
    if (copy.matchAnalysis && typeof copy.matchAnalysis === "object") {
      copy.matchAnalysis = {
        ...copy.matchAnalysis,
        ...(typeof copy.matchAnalysis.reasonForChoice === "string"
          ? { reasonForChoice: sanitizeSpreadsheetTerms(copy.matchAnalysis.reasonForChoice) }
          : {}),
        ...(typeof copy.matchAnalysis.discrepancyExplanation === "string"
          ? { discrepancyExplanation: sanitizeSpreadsheetTerms(copy.matchAnalysis.discrepancyExplanation) }
          : {}),
        ...(typeof copy.matchAnalysis.amountMatch === "string"
          ? { amountMatch: sanitizeSpreadsheetTerms(copy.matchAnalysis.amountMatch) }
          : {}),
        ...(typeof copy.matchAnalysis.whyItDidntAutoMatch === "string"
          ? { whyItDidntAutoMatch: sanitizeSpreadsheetTerms(copy.matchAnalysis.whyItDidntAutoMatch) }
          : {}),
      };
    }
    if (copy.matchingDetails && typeof copy.matchingDetails === "object") {
      copy.matchingDetails = {
        ...copy.matchingDetails,
        ...(typeof copy.matchingDetails.reason === "string" ? { reason: sanitizeSpreadsheetTerms(copy.matchingDetails.reason) } : {}),
        ...(typeof copy.matchingDetails.explanation === "string" ? { explanation: sanitizeSpreadsheetTerms(copy.matchingDetails.explanation) } : {}),
      };
    }
    return copy;
  });
}

/**
 * Clones and scrubs no-action analysis results for non-admin users without mutating cached objects.
 */
export function sanitizeNoActionResultForNonAdmin_(result) {
  if (!result || typeof result !== "object") return result;
  const scrubItem = (item) => {
    if (!item || typeof item !== "object") return typeof item === "string" ? sanitizeSpreadsheetTerms(item) : item;
    const next = { ...item };
    for (const k of ["summary", "message", "detail", "heading", "reason", "title"]) {
      if (typeof next[k] === "string" && next[k]) {
        next[k] = sanitizeSpreadsheetTerms(next[k]);
      }
    }
    if (Array.isArray(next.issues)) {
      next.issues = next.issues.map(scrubItem);
    }
    return next;
  };
  const copy = scrubItem(result);
  if (Array.isArray(copy.results)) {
    copy.results = copy.results.map(scrubItem);
  }
  return copy;
}

export function sanitizeNoActionResultsMapForNonAdmin_(resultsMap) {
  if (!resultsMap || typeof resultsMap !== "object") return resultsMap;
  const out = {};
  for (const [k, v] of Object.entries(resultsMap)) {
    out[k] = sanitizeNoActionResultForNonAdmin_(v);
  }
  return out;
}

/**
 * Clones alert arrays and removes sheet IDs + spreadsheet terminology for non-admin responses (Rule 13 & Rule 15).
 */
export function sanitizeTriageAlertCollectionForNonAdmin_(alerts) {
  if (!Array.isArray(alerts)) return alerts;
  return alerts.map((a) => {
    if (!a || typeof a !== "object") return a;
    const copy = { ...a };
    delete copy.clientSheetId;
    delete copy.masterSheetId;
    delete copy.masterId;
    delete copy.reconSheetId;
    delete copy.reconId;
    delete copy.cellRef;
    if (copy.clientId && !HELPER_UUID_REGEX.test(String(copy.clientId).trim())) {
      if (copy.pulseClientId) copy.clientId = copy.pulseClientId;
      else delete copy.clientId;
    }
    for (const k of ["title", "heading", "detail", "message", "flagDetail", "alertSummary"]) {
      if (typeof copy[k] === "string" && copy[k]) {
        copy[k] = sanitizeSpreadsheetTerms(copy[k]);
      }
    }
    if (typeof copy.summary === "string" && copy.summary) {
      copy.summary = sanitizeSpreadsheetTerms(copy.summary);
    } else if (copy.summary && typeof copy.summary === "object") {
      copy.summary = {
        ...copy.summary,
        ...(typeof copy.summary.summary === "string" ? { summary: sanitizeSpreadsheetTerms(copy.summary.summary) } : {}),
        ...(typeof copy.summary.detail === "string" ? { detail: sanitizeSpreadsheetTerms(copy.summary.detail) } : {}),
        ...(typeof copy.summary.heading === "string" ? { heading: sanitizeSpreadsheetTerms(copy.summary.heading) } : {}),
      };
    }
    if (copy.analysisResult && typeof copy.analysisResult === "object") {
      copy.analysisResult = sanitizeNoActionResultForNonAdmin_(copy.analysisResult);
    }
    if (copy.previousAckInfo && typeof copy.previousAckInfo === "object") {
      copy.previousAckInfo = {
        ...copy.previousAckInfo,
        ...(typeof copy.previousAckInfo.changeReason === "string"
          ? { changeReason: sanitizeSpreadsheetTerms(copy.previousAckInfo.changeReason) }
          : {}),
      };
    }
    if (copy.metadata && typeof copy.metadata === "object" && copy.metadata.previousAckInfo && typeof copy.metadata.previousAckInfo === "object") {
      copy.metadata = {
        ...copy.metadata,
        previousAckInfo: {
          ...copy.metadata.previousAckInfo,
          ...(typeof copy.metadata.previousAckInfo.changeReason === "string"
            ? { changeReason: sanitizeSpreadsheetTerms(copy.metadata.previousAckInfo.changeReason) }
            : {}),
        },
      };
    }
    return copy;
  });
}

/**
 * Clones clientsWithFlags entries and omits sheet IDs for non-admin sessions.
 */
export function sanitizeClientsWithFlagsForNonAdmin_(clients) {
  if (!Array.isArray(clients)) return clients;
  return clients.map((c) => {
    if (!c || typeof c !== "object") return c;
    const copy = { ...c };
    delete copy.clientSheetId;
    delete copy.masterSheetId;
    delete copy.masterId;
    delete copy.reconSheetId;
    delete copy.reconId;
    if (copy.clientId && !HELPER_UUID_REGEX.test(String(copy.clientId).trim())) {
      delete copy.clientId;
    }
    return copy;
  });
}

export function formatSignedGbp(val, { currencySymbol = "£", showPlus = false, useCommas = true } = {}) {
  if (val === null || val === undefined || val === "") return `${currencySymbol}0.00`;
  const num =
    typeof val === "number"
      ? val
      : parseFloat(String(val).replace(/[£$€,\s]/g, ""));
  if (!Number.isFinite(num) || Number.isNaN(num)) return `${currencySymbol}0.00`;
  const rounded = Math.round(num * 100) / 100;
  if (Math.abs(rounded) < 0.005) return `${currencySymbol}0.00`;
  const absStr = useCommas
    ? Math.abs(rounded).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : Math.abs(rounded).toFixed(2);
  if (rounded < 0) return `-${currencySymbol}${absStr}`;
  return `${showPlus ? "+" : ""}${currencySymbol}${absStr}`;
}

export function isCreditNoteAlert(alertOrObj) {
  if (!alertOrObj || typeof alertOrObj !== "object") return false;
  const s = alertOrObj.summary && typeof alertOrObj.summary === "object" ? alertOrObj.summary : {};
  const m = alertOrObj.metadata && typeof alertOrObj.metadata === "object" ? alertOrObj.metadata : {};

  if (alertOrObj.isCreditNote === true || s.isCreditNote === true || m.isCreditNote === true) {
    return true;
  }

  const rawType = String(
    alertOrObj.invoiceType ?? s.invoiceType ?? m.invoiceType ?? ""
  ).trim().toUpperCase();
  if (rawType === "ACCRECCREDIT" || rawType === "CREDITMEMO") {
    return true;
  }

  const invRef = String(
    alertOrObj.invoiceNo ??
      alertOrObj.invoiceRef ??
      s.invoiceNo ??
      m.invoiceRef ??
      m.invoiceNo ??
      alertOrObj.data?.accounting?.[5] ??
      alertOrObj.data?.confirmed?.[0] ??
      ""
  ).trim();
  if (/^(?:CN|CR)(?:[-_\s#]|\d)/i.test(invRef)) {
    return true;
  }

  const candidateAmts = [
    alertOrObj.amount,
    s.amount,
    s.grossAmount,
    m.amount,
    m.grossAmount,
    alertOrObj.data?.accounting?.[2],
    alertOrObj.data?.accounting?.[3],
    alertOrObj.data?.confirmed?.[2],
  ];
  for (const raw of candidateAmts) {
    if (raw === null || raw === undefined || raw === "") continue;
    const n = parseFloat(String(raw).replace(/[£$€,\s]/g, ""));
    if (Number.isFinite(n) && n < -0.005) return true;
  }

  const summaryText = typeof alertOrObj.summary === "string" ? alertOrObj.summary : (s.summary || "");
  if (typeof summaryText === "string" && /^credit note\b/i.test(summaryText.trim())) {
    return true;
  }
  const headingText = String(alertOrObj.heading || "");
  if (/^credit note\b/i.test(headingText.trim())) {
    return true;
  }

  return false;
}

/**
 * Normalizes an accounting direct-cost transaction type (`source_type` / `entityType`)
 * into display labels, non-bill status, and a provider-aware lookup hint.
 */
export function getExpenseSourceTypeInfo(rawSourceTypeOrObj, accountingTool = "") {
  let rawVal = "";
  let resolvedTool = String(accountingTool || "").trim();
  if (rawSourceTypeOrObj && typeof rawSourceTypeOrObj === "object") {
    rawVal = String(
      rawSourceTypeOrObj.sourceType ??
        rawSourceTypeOrObj.source_type ??
        rawSourceTypeOrObj.entityType ??
        rawSourceTypeOrObj.summary?.sourceType ??
        rawSourceTypeOrObj.summary?.entityType ??
        rawSourceTypeOrObj.metadata?.sourceType ??
        rawSourceTypeOrObj.metadata?.entityType ??
        ""
    ).trim();
    if (!resolvedTool) {
      resolvedTool = String(
        rawSourceTypeOrObj.accountingTool ??
          rawSourceTypeOrObj.provider ??
          rawSourceTypeOrObj.summary?.accountingTool ??
          rawSourceTypeOrObj.metadata?.accountingTool ??
          ""
      ).trim();
    }
  } else {
    rawVal = String(rawSourceTypeOrObj ?? "").trim();
  }

  const normalized = rawVal.toUpperCase();
  const toolLow = resolvedTool.toLowerCase();
  const isXero = toolLow.includes("xero");
  const isQb = toolLow.includes("quickbooks") || toolLow === "qb";
  const isFreeAgent = toolLow.includes("freeagent");
  const isSage = toolLow.includes("sage");

  if (!normalized) {
    const fallbackLabel = isXero || isQb || isFreeAgent || isSage ? "Bill" : "";
    return {
      raw: "",
      normalized: "",
      label: fallbackLabel,
      badgeLabel: "",
      isNonBill: false,
      isBill: isXero || isQb || isFreeAgent || isSage,
      whereToFindHint: "",
    };
  }

  if (normalized === "ACCPAY" || normalized === "BILL" || normalized === "FA_BILL" || normalized === "SAGE_BILL") {
    return {
      raw: rawVal,
      normalized,
      label: "Bill",
      badgeLabel: "",
      isNonBill: false,
      isBill: true,
      whereToFindHint: "",
    };
  }

  if (normalized === "SAGE_PCN") {
    return {
      raw: rawVal,
      normalized,
      label: "Supplier credit note",
      badgeLabel: "Credit note",
      isNonBill: true,
      isBill: false,
      whereToFindHint: "Recorded under Purchase Credit Notes in Sage.",
    };
  }

  if (normalized === "SAGE_BANK_SPEND") {
    return {
      raw: rawVal,
      normalized,
      label: "Bank transaction",
      badgeLabel: "Bank spend",
      isNonBill: true,
      isBill: false,
      whereToFindHint: "Recorded under Other Payments in Sage (not Purchase Invoices).",
    };
  }

  if (normalized === "SAGE_JOURNAL") {
    return {
      raw: rawVal,
      normalized,
      label: "Manual journal",
      badgeLabel: "Journal",
      isNonBill: true,
      isBill: false,
      whereToFindHint: "Posted via Journals in Sage.",
    };
  }

  if (normalized === "FA_EXPENSE") {
    return {
      raw: rawVal,
      normalized,
      label: "Out-of-pocket expense",
      badgeLabel: "Expense claim",
      isNonBill: true,
      isBill: false,
      whereToFindHint: "Recorded under Expenses in FreeAgent (not Bills).",
    };
  }

  if (normalized === "FA_BANK_SPEND") {
    return {
      raw: rawVal,
      normalized,
      label: "Bank transaction",
      badgeLabel: "Bank spend",
      isNonBill: true,
      isBill: false,
      whereToFindHint: "Explained directly on a bank/card account in FreeAgent (not Bills).",
    };
  }

  if (normalized === "FA_JOURNAL") {
    return {
      raw: rawVal,
      normalized,
      label: "Manual journal",
      badgeLabel: "Journal",
      isNonBill: true,
      isBill: false,
      whereToFindHint: "Posted via Journal Sets in FreeAgent.",
    };
  }

  if (normalized === "SPEND-OVERPAYMENT" || normalized === "OVERPAYMENT") {
    return {
      raw: rawVal,
      normalized,
      label: "Overpayment",
      badgeLabel: "Overpayment · not a bill",
      isNonBill: true,
      isBill: false,
      whereToFindHint: isXero
        ? "Recorded as an Overpayment bank transaction in Xero — check Bank accounts rather than Bills to pay."
        : "Recorded as a direct overpayment bank transaction rather than a supplier bill — check Bank transactions in your accounting software.",
    };
  }

  if (normalized === "SPEND-PREPAYMENT" || normalized === "PREPAYMENT") {
    return {
      raw: rawVal,
      normalized,
      label: "Prepayment",
      badgeLabel: "Prepayment · not a bill",
      isNonBill: true,
      isBill: false,
      whereToFindHint: isXero
        ? "Recorded as a Prepayment bank transaction in Xero — check Bank accounts rather than Bills to pay."
        : "Recorded as a direct prepayment bank transaction rather than a supplier bill — check Bank transactions in your accounting software.",
    };
  }

  if (normalized === "SPEND" || normalized.startsWith("SPEND")) {
    return {
      raw: rawVal,
      normalized,
      label: "Spend money",
      badgeLabel: "Spend money · not a bill",
      isNonBill: true,
      isBill: false,
      whereToFindHint: isXero
        ? "Recorded as a Spend money bank transaction in Xero — check Bank accounts rather than Bills to pay."
        : "Recorded as a direct bank transaction rather than a supplier bill — check Bank transactions in your accounting software.",
    };
  }

  if (normalized === "PURCHASE") {
    return {
      raw: rawVal,
      normalized,
      label: "Purchase",
      badgeLabel: "",
      isNonBill: false,
      isBill: false,
      whereToFindHint: "",
    };
  }

  if (normalized === "MANUALJOURNAL" || normalized === "JOURNALENTRY" || normalized === "JOURNAL") {
    return {
      raw: rawVal,
      normalized,
      label: "Manual journal",
      badgeLabel: "Manual journal · not a bill",
      isNonBill: true,
      isBill: false,
      whereToFindHint: isXero
        ? "Recorded as a Manual journal in Xero — check Accounting → Manual journals rather than Bills to pay."
        : isQb
          ? "Recorded as a Journal entry in QuickBooks rather than a Bill."
          : "Recorded as a manual journal entry rather than a supplier bill.",
    };
  }

  if (normalized === "DEPOSIT") {
    return {
      raw: rawVal,
      normalized,
      label: "Bank deposit",
      badgeLabel: "Bank deposit · not a bill",
      isNonBill: true,
      isBill: false,
      whereToFindHint: isQb
        ? "Recorded as a Bank deposit / refund coded to this expense account in QuickBooks rather than a Bill."
        : "Recorded as a bank deposit / refund rather than a supplier bill.",
    };
  }

  if (normalized === "ACCPAYCREDIT" || normalized === "VENDORCREDIT" || normalized.includes("CREDIT")) {
    return {
      raw: rawVal,
      normalized,
      label: "Supplier credit note",
      badgeLabel: "Supplier credit note",
      isNonBill: true,
      isBill: false,
      whereToFindHint: "Recorded as a supplier credit note rather than a standard bill.",
    };
  }

  return {
    raw: rawVal,
    normalized,
    label: rawVal,
    badgeLabel: `${rawVal} · not a bill`,
    isNonBill: true,
    isBill: false,
    whereToFindHint: `Recorded as a ${rawVal} transaction rather than a standard supplier bill.`,
  };
}

export const getFlagName = (flagKey, alertOrSubType = null) => {
  if (flagKey === "invoiceDashboardDiscr" && alertOrSubType && typeof alertOrSubType === "object" && isCreditNoteAlert(alertOrSubType)) {
    return "Credit note discrepancy";
  }
  if (flagKey === "crmCopiedConfDelete") return resolveCrmCopiedDeleteLabel(alertOrSubType);
  if ((flagKey === "crmPipeAppDiscr" || flagKey === "crmConfAppDiscr") && alertOrSubType) {
    const tab = flagKey === "crmPipeAppDiscr" ? "Pipeline" : "Confirmed";
    if (typeof alertOrSubType === "string") {
      if (alertOrSubType === "field_mismatch") {
        return `Job discrepancy - details in Pulse do not match those in CRM (${tab})`;
      }
    } else if (typeof alertOrSubType === "object") {
      if (alertOrSubType.subType === "field_mismatch") {
        return `Job discrepancy - details in Pulse do not match those in CRM (${tab})`;
      }
      const nf = Number(alertOrSubType.notFound || 0);
      const fm = Number(alertOrSubType.fieldMismatch || 0);
      if (fm > 0 && nf === 0) {
        return `Job discrepancy - details in Pulse do not match those in CRM (${tab})`;
      }
      if (fm > 0 && nf > 0) {
        return `Job discrepancy - Pulse-CRM (${tab})`;
      }
    }
  }
  const flagNames = {
    "invoiceDashboardDiscr": "Invoice discrepancy",
    "crmPipeDashDiscr": "Job discrepancy - Pulse-CRM (Pipeline)",
    "crmPipeAppDiscr": "Job discrepancy - in Pulse but not in CRM (Pipeline)",
    "crmConfDashDiscr": "Job discrepancy - Pulse-CRM (Confirmed)",
    "crmConfAppDiscr": "Job discrepancy - in Pulse but not in CRM (Confirmed)",
    "crmCopiedConfChecked": "Pipeline job promoted to confirmed",
    "crmCopiedConfUnchecked": CRM_DEMOTED_TO_PIPELINE_LABEL,
    "crmCopiedConfDelete": CRM_CONFIRMED_REMOVED_LABEL,
    "retainerInvoicesCreated": "Retainer invoices created",
    "retainerInvoicesDeleted": "Retainer invoices deleted",
    "contractorsDashboardDiscr": "Contractors discrepancies",
    "passThroughDashboardDiscr": "Pass-through discrepancies",
    "expenseDashboardDiscr": "Contractors discrepancies",
    "expenseAdded": "Expense added",
    "expenseUnreconGaps": "Stale unreceived expense date changed",
    "invoiceStaleUnsentChanges": "Stale unsent invoice send date changed",
  };
  return flagNames[flagKey] || flagKey;
};

export function matchesExpenseCategoryEntry(rawAcct, categoryEntry) {
  const acct = String(rawAcct || "").trim().toLowerCase();
  const entry = String(categoryEntry || "").trim().toLowerCase();
  if (!acct || !entry) return false;
  if (acct === entry) return true;
  const acctParts = acct.split(" - ");
  const entryParts = entry.split(" - ");
  const acctCode = acctParts.length > 1 ? acctParts[0].trim() : "";
  const acctName = acctParts.length > 1 ? acctParts.slice(1).join(" - ").trim() : acct;
  const entryCode = entryParts.length > 1 ? entryParts[0].trim() : "";
  const entryName = entryParts.length > 1 ? entryParts.slice(1).join(" - ").trim() : entry;
  if (acctCode && entryCode && acctCode === entryCode) return true;
  if (acctName && entryName && acctName === entryName) return true;
  return false;
}

export function classifyExpenseCategory(accountName, contractorsList = [], passThroughList = [], directCostsMode = "Contractors") {
  const mode = String(directCostsMode || "Contractors").trim() === "Pass-through" ? "Pass-through" : "Contractors";
  if (mode !== "Pass-through") {
    return { flagType: "contractorsDashboardDiscr", expenseCategoryType: "contractor" };
  }
  const isPassThrough = (passThroughList || []).some(entry => matchesExpenseCategoryEntry(accountName, entry));
  if (isPassThrough) {
    return { flagType: "passThroughDashboardDiscr", expenseCategoryType: "passthrough" };
  }
  const isContractor = (contractorsList || []).some(entry => matchesExpenseCategoryEntry(accountName, entry));
  if (isContractor) {
    return { flagType: "contractorsDashboardDiscr", expenseCategoryType: "contractor" };
  }
  if ((contractorsList || []).filter(Boolean).length === 0 && (passThroughList || []).filter(Boolean).length > 0) {
    return { flagType: "passThroughDashboardDiscr", expenseCategoryType: "passthrough" };
  }
  return { flagType: "contractorsDashboardDiscr", expenseCategoryType: "contractor" };
}

export const RICH_NOACTION_FLAG_GROUP = {
  crmCopiedConfChecked: "crm",
  crmCopiedConfUnchecked: "crm",
  crmCopiedConfDelete: "crm",
  retainerInvoicesCreated: "invoice",
  retainerInvoicesDeleted: "invoice",
  invoiceStaleUnsentChanges: "invoice",
  expenseUnreconGaps: "expense",
};

export const ALERT_CATEGORY_FLAGS = {
  invoice: ["invoiceDashboardDiscr", "invoiceStaleUnsentChanges"],
  expense: ["contractorsDashboardDiscr", "passThroughDashboardDiscr", "expenseDashboardDiscr", "expenseAdded", "expenseUnreconGaps"],
  crm: ["crmPipeDashDiscr", "crmPipeAppDiscr", "crmConfDashDiscr", "crmConfAppDiscr"],
};

export const EXPENSE_SUPPRESSIBLE = new Set(["contractorsDashboardDiscr", "passThroughDashboardDiscr", "expenseDashboardDiscr"]);

/**
 * Match assigned client identifier against an actual client name.
 * Strictly requires an exact match (case-insensitive and trimmed of whitespace).
 * Wildcard "*" grants access to all clients.
 */
export function matchesClientName(assignedIdentifier, actualClientName) {
  if (!assignedIdentifier || !actualClientName) return false;
  const sa = String(assignedIdentifier).trim().toLowerCase();
  const sb = String(actualClientName).trim().toLowerCase();
  if (sa === "*") return true;
  if (sa === sb) return true;
  const advisorAliases = ["advisor", "advisor account", "advisor_account", "central advisor", "central advisor account"];
  if (advisorAliases.includes(sa) && advisorAliases.includes(sb)) return true;
  return false;
}

/**
 * Check if a user is authorized to view or edit data for a given client
 */
export function isUserAuthorizedForClient(user, clientName) {
  if (!user) return false;
  // Only Admin is an internal staff role able to see all clients
  if (user.role === "Admin" || user.isAdmin) return true;
  if (!clientName) return false;

  const assignedList = Array.isArray(user.assignedClients) ? user.assignedClients : [];
  return assignedList.some(assigned => matchesClientName(assigned, clientName));
}

/**
 * Filter an array of client objects so non-admins only see assigned clients.
 * Expects client objects to have a `name` or `clientName` property.
 */
export function filterClientsForUser(allClients, user) {
  if (!allClients || !Array.isArray(allClients)) return [];
  if (!user) return [];
  // Only Admin is an internal staff role able to see all clients
  if (user.role === "Admin" || user.isAdmin) return allClients;

  const assignedList = Array.isArray(user.assignedClients) ? user.assignedClients : [];
  return allClients.filter(c => {
    const name = String(c.name || c.clientName || "").trim();
    return assignedList.some(assigned => matchesClientName(assigned, name));
  });
}

export function normalizeLocalizedNumericString_(trimmed, thousandsSeparator = null) {
  if (typeof trimmed !== "string") return "";
  let s = trimmed.trim();
  if (!s) return "";
  if (thousandsSeparator !== ".") return s;
  const isParen = /^\([^)]+\)$/.test(s);
  const inner = isParen ? s.slice(1, -1).trim() : s;
  const hasComma = inner.includes(",");
  const hasDot = inner.includes(".");
  if (hasComma && hasDot) {
    if (inner.lastIndexOf(",") > inner.lastIndexOf(".")) {
      const conv = inner.replace(/\./g, "").replace(",", ".");
      return isParen ? `(${conv})` : conv;
    }
    return s;
  }
  if (hasComma) {
    const commaCount = (inner.match(/,/g) || []).length;
    if (commaCount === 1) {
      const parts = inner.split(",");
      const digitsAfter = parts[1]?.replace(/[^0-9]/g, "") || "";
      if (digitsAfter.length === 1 || digitsAfter.length === 2 || parts[0].replace(/[^0-9]/g, "").length > 0) {
        const conv = inner.replace(",", ".");
        return isParen ? `(${conv})` : conv;
      }
    }
    const conv = inner.replace(/,/g, "");
    return isParen ? `(${conv})` : conv;
  }
  if (hasDot) {
    const dotCount = (inner.match(/\./g) || []).length;
    if (dotCount > 1) {
      const conv = inner.replace(/\./g, "");
      return isParen ? `(${conv})` : conv;
    }
    const lastDot = inner.lastIndexOf(".");
    const beforeDotDigits = inner.slice(0, lastDot).replace(/[^0-9]/g, "");
    const afterDotDigits = inner.slice(lastDot + 1).replace(/[^0-9]/g, "");
    if (afterDotDigits.length === 3 && /^[1-9]\d{0,2}$/.test(beforeDotDigits)) {
      const conv = inner.replace(/\./g, "");
      return isParen ? `(${conv})` : conv;
    }
  }
  return s;
}

const FORMATTED_NUM_MANTISSA =
  "(?:0(?:\\.\\d+)?|[1-9]\\d{0,2}(?:,\\d{3})+(?:\\.\\d+)?|[1-9]\\d*(?:\\.\\d+)?|\\.\\d+)";
const FORMATTED_PAREN_NUM_RE = new RegExp(
  `^\\(\\s*(?:[£$€]\\s*)?${FORMATTED_NUM_MANTISSA}\\s*\\)$`
);
const FORMATTED_CURRENCY_NUM_RE = new RegExp(
  `^(?:([+-])\\s*[£$€]\\s*|[£$€]\\s*([+-])?\\s*)${FORMATTED_NUM_MANTISSA}$`
);
const FORMATTED_COMMA_NUM_RE = /^([+-])?\s*([1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?)$/;
const FORMATTED_PLAIN_NUM_RE = /^([+-])?(?:0(?:\.\d+)?|[1-9]\d*(?:\.\d+)?|\.\d+)$/;

/**
 * Strictly parses currency-formatted, comma-grouped, accounting-parenthesized,
 * or signed numeric strings into a finite JS number (or null if invalid).
 * Rejects leading-zero codes (e.g. "0012"), double signs, formulas, and text.
 */
export function parseFormattedNumericInput(val, { allowPlain = false, allowParens = true, thousandsSeparator = null } = {}) {
  if (typeof val === "number") return Number.isFinite(val) ? (val === 0 ? 0 : val) : null;
  if (typeof val !== "string") return null;
  const rawTrimmed = val.trim();
  if (!rawTrimmed || rawTrimmed.startsWith("'") || rawTrimmed.startsWith("=")) return null;
  const trimmed = normalizeLocalizedNumericString_(rawTrimmed, thousandsSeparator);

  if (allowParens && FORMATTED_PAREN_NUM_RE.test(trimmed)) {
    const cleaned = trimmed.replace(/[()£$€,\s]/g, "");
    const n = Number(cleaned);
    if (Number.isFinite(n)) return n === 0 ? 0 : -Math.abs(n);
    return null;
  }

  const curMatch = FORMATTED_CURRENCY_NUM_RE.exec(trimmed);
  if (curMatch) {
    const sign = curMatch[1] || curMatch[2] || "";
    const cleaned = trimmed.replace(/[£$€,\s+-]/g, "");
    const n = Number(cleaned);
    if (Number.isFinite(n)) {
      const signed = sign === "-" ? -Math.abs(n) : Math.abs(n);
      return signed === 0 ? 0 : signed;
    }
    return null;
  }

  const commaMatch = FORMATTED_COMMA_NUM_RE.exec(trimmed);
  if (commaMatch) {
    const sign = commaMatch[1] || "";
    const n = Number(commaMatch[2].replace(/,/g, ""));
    if (Number.isFinite(n)) {
      const signed = sign === "-" ? -Math.abs(n) : Math.abs(n);
      return signed === 0 ? 0 : signed;
    }
    return null;
  }

  if (allowPlain && FORMATTED_PLAIN_NUM_RE.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n === 0 ? 0 : n;
  }

  return null;
}

/**
 * Parses numeric strings with optional currency symbols (£/$/€), comma grouping,
 * percentages, and accounting parentheses (e.g. "(£500)" -> -500).
 */
export function parseAccountingFloat(val, { stripPercent = false, strict = false, thousandsSeparator = null } = {}) {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (val === null || val === undefined || val === "" || typeof val === "boolean") return null;
  const rawS = String(val).trim();
  if (!rawS || rawS === "-" || rawS.startsWith("#") || rawS.startsWith("=")) return null;
  const s = normalizeLocalizedNumericString_(rawS, thousandsSeparator);
  const isParen = /^\([^)]+\)$/.test(s);
  const inner = isParen ? s.slice(1, -1).trim() : s;
  if (isParen && inner.includes("-")) return null;
  const pct = stripPercent && inner.endsWith("%");
  const cleaned = inner.replace(stripPercent ? /[£$€,\s%]/g : /[£$€,\s]/g, "");
  if (!cleaned || cleaned === "-" || cleaned === "+") return null;
  const n = strict ? Number(cleaned) : parseFloat(cleaned);
  if (!Number.isFinite(n)) return null;
  const signed = isParen ? (n === 0 ? 0 : -Math.abs(n)) : n;
  return pct ? signed / 100 : signed;
}

/**
 * Normalizes localized currency/numeric strings (e.g. "€1.250,50", "€10.000") on a
 * job payload into canonical dot-decimal finite numbers/strings before save processing.
 */
export function normalizeJobMoneyFieldsForSave(job, thousandsSeparator = null) {
  if (!job || typeof job !== "object" || thousandsSeparator !== ".") return job;
  const normScalar = (v) => {
    if (v === undefined || v === null || v === "" || typeof v === "number") return v;
    const s = String(v).trim();
    if (!s || s.startsWith("=")) return v;
    const n = parseAccountingFloat(s, { stripPercent: false, strict: true, thousandsSeparator });
    return n !== null && Number.isFinite(n) ? n : v;
  };
  const next = { ...job };
  for (const k of ["revenue", "directCosts", "jobRevenue", "contractorCosts", "externalCosts", "rechargedExpenses"]) {
    if (k in next) next[k] = normScalar(next[k]);
  }
  if (Array.isArray(next.invoices)) {
    next.invoices = next.invoices.map((inv) =>
      inv && typeof inv === "object"
        ? { ...inv, amount: normScalar(inv.amount), ofWhichRechgd: normScalar(inv.ofWhichRechgd) }
        : inv
    );
  }
  if (Array.isArray(next.directExpenses)) {
    next.directExpenses = next.directExpenses.map((exp) =>
      exp && typeof exp === "object" ? { ...exp, amount: normScalar(exp.amount) } : exp
    );
  }
  if (Array.isArray(next.varMonthForecasts)) {
    next.varMonthForecasts = next.varMonthForecasts.map((mf) =>
      mf && typeof mf === "object"
        ? { ...mf, revenue: normScalar(mf.revenue), directCosts: normScalar(mf.directCosts) }
        : mf
    );
  }
  return next;
}

/**
 * Sanitize user inputs to prevent CSV / Spreadsheet formula injection (CWE-1236).
 * Neutralizes strings starting with =, +, -, @ by prefixing with a single quote ',
 * unless the string is a valid finite numeric value.
 */
export function sanitizeFormulaInput(val, thousandsSeparator = null) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed) {
    return /^[\t\r\n]/.test(val) ? `'${val}` : val;
  }
  // If it's a valid finite number (and doesn't start with \t, \r, or \n), it is safe (e.g. "-500", "+25.5")
  if (!/^[\t\r\n]/.test(val) && Number.isFinite(Number(trimmed))) return val;
  // If it's a signed currency/comma-formatted number (e.g. "-£974", "-1,500", "+£500", "-€1.250,50"),
  // normalize to a clean finite numeric string instead of escaping as forced text.
  if (/^[+-]/.test(trimmed)) {
    const parsed = parseFormattedNumericInput(trimmed, { allowPlain: true, allowParens: false, thousandsSeparator });
    if (parsed !== null) return String(parsed);
  }
  // If it starts with formula trigger characters (including after leading whitespace or quotes), neutralize it
  if (/^[\s'’]*[=+\-@]/.test(val)) {
    return `'${val.replace(/^[\s'’]+/, "")}`;
  }
  // Neutralize leading tab/CR/LF control characters (CWE-1236)
  if (/^[\t\r\n]/.test(val)) {
    return `'${val}`;
  }
  return val;
}

/**
 * Strips at most one leading Google Sheets literal-text escape apostrophe (`'`).
 * Use when mapping sheet-wire strings back into clean domain, SQL, FK, UI, or log values.
 */
export function stripSheetTextEscape(val) {
  if (val === null || val === undefined) return "";
  return String(val).trim().replace(/^'/, "");
}

/**
 * Formats a string value for Google Sheets `valueInputOption: "USER_ENTERED"` on text-only columns.
 * Always prefixes non-empty strings with a leading single quote (`'`) so Google Sheets never
 * parses values such as "6577-1", "12-3", "1/2", "Apr-26", "1E4", "TRUE", "0008", or "=..."
 * as dates, numbers, scientific notation, booleans, or formulas.
 */
export function formatTextForSheetUserEntered(val, { preserveWhitespace = false } = {}) {
  if (val === null || val === undefined) return "";
  const raw = preserveWhitespace ? String(val) : String(val).trim();
  if (!raw || (!preserveWhitespace && !raw.trim())) return "";
  if (raw.startsWith("'")) return raw;
  const sanitized = sanitizeFormulaInput(raw);
  if (typeof sanitized === "string" && sanitized.startsWith("'")) return sanitized;
  return `'${sanitized}`;
}

/**
 * Formats an invoice reference / code for spreadsheet entry.
 * Prevents Google Sheets from stripping leading zeroes or parsing refs as numbers/dates
 * when written with valueInputOption: "USER_ENTERED".
 */
export function formatInvoiceRefForSheet(ref) {
  return formatTextForSheetUserEntered(ref);
}

/**
 * Parse structured fields from an unreceived_expenses alert detail string
 * in case metadata was not populated or when reading from older cached alerts.
 */
export function parseUnreceivedExpensesDetail(detail = "") {
  const result = {};
  if (!detail || typeof detail !== "string") return result;

  const pipeIdx = detail.indexOf(" | ");
  if (pipeIdx !== -1) {
    result.endClientName = detail.slice(0, pipeIdx).trim();
    const afterPipe = detail.slice(pipeIdx + 3);
    const colonIdx = afterPipe.indexOf(":");
    if (colonIdx !== -1) {
      const jobPart = afterPipe.slice(0, colonIdx).trim();
      const codeMatch = jobPart.match(/\[([^\]]+)\]/);
      if (codeMatch) result.projectCode = codeMatch[1];
      const rowMatch = jobPart.match(/\(Row\s*(\d+)\)/i);
      if (rowMatch) result.confirmedRow = rowMatch[1];
      result.jobName = jobPart.replace(/\[([^\]]+)\]/, "").replace(/\(Row\s*(\d+)\)/i, "").trim();
    }
  }

  const dateMatch = detail.match(/job ended\s*([^,]+)/i);
  if (dateMatch) result.endDate = dateMatch[1].trim();

  const budgetMatch = detail.match(/direct cost budget\s*=\s*£?([\d,.]+)/i);
  if (budgetMatch) result.directCosts = budgetMatch[1].replace(/,/g, "");

  const unrecMatch = detail.match(/[-\u2014]\s*£?([\d,.]+)\s*unreceived/i);
  if (unrecMatch) result.unreceivedAmount = unrecMatch[1].replace(/,/g, "");

  const noteMatch = detail.match(/Note:\s*(\d+)\s*expense\(s\)\s*totalling\s*£?([\d,.]+)/i);
  if (noteMatch) {
    result.placeholderCount = noteMatch[1];
    result.placeholderTotal = noteMatch[2].replace(/,/g, "");
  }

  return result;
}

export function parseRevenueMismatchDetail(detail = "") {
  const result = {};
  if (!detail || typeof detail !== "string") return result;

  const pipeIdx = detail.indexOf(" | ");
  if (pipeIdx !== -1) {
    result.endClientName = detail.slice(0, pipeIdx).trim();
    const afterPipe = detail.slice(pipeIdx + 3);
    const colonIdx = afterPipe.indexOf(":");
    const jobPart = colonIdx !== -1 ? afterPipe.slice(0, colonIdx).trim() : afterPipe;
    const codeMatch = jobPart.match(/\[([^\]]+)\]/);
    if (codeMatch && !codeMatch[1].includes("tab") && !codeMatch[1].includes("retainer")) {
      result.projectCode = codeMatch[1].trim();
    }
    const rowMatch = jobPart.match(/\(Row\s*(\d+)\)/i);
    if (rowMatch) {
      result.confirmedRow = rowMatch[1];
      result.rowNum = rowMatch[1];
    }
    result.jobName = jobPart.replace(/\[([^\]]+)\]/g, "").replace(/\(Row\s*(\d+)\)/i, "").trim();
  }

  const dateMatch = detail.match(/job ended\s*([^,]+)/i);
  if (dateMatch) result.endDate = dateMatch[1].trim();

  const revMatch = detail.match(/(?:billable budget|revenue)\s*(?:=\s*£?|\(£?)([\d,.]+)/i);
  if (revMatch) result.revenue = revMatch[1].replace(/,/g, "");

  const revBreakdownMatch = detail.match(/billable budget\s*=\s*£?([\d,.]+)\s*\(£?([\d,.]+)\s*fee\s*\+\s*£?([\d,.]+)\s*recharged\)/i);
  if (revBreakdownMatch) {
    result.revenue = revBreakdownMatch[1].replace(/,/g, "");
    result.billableBudget = result.revenue;
    result.feeRevenue = revBreakdownMatch[2].replace(/,/g, "");
    result.rechargedExpenses = revBreakdownMatch[3].replace(/,/g, "");
  }

  const invMatch = detail.match(/total invoiced[^\d]*£?([\d,.]+)/i);
  if (invMatch) result.totalInvoiced = invMatch[1].replace(/,/g, "");

  const invBreakdownMatch = detail.match(/total invoiced[^=]*=\s*£?([\d,.]+)\s*\(£?([\d,.]+)\s*fee\s*\+\s*£?([\d,.]+)\s*recharged\)/i);
  if (invBreakdownMatch) {
    result.totalInvoiced = invBreakdownMatch[1].replace(/,/g, "");
    result.feeInvoiced = invBreakdownMatch[2].replace(/,/g, "");
    result.rechargedInvoiced = invBreakdownMatch[3].replace(/,/g, "");
  }

  const rechargedOnlyMatch = detail.match(/invoiced recharged expenses\s*\(£?([\d,.]+)\)\s*do not match job recharged expenses\s*\(£?([\d,.]+)\)/i);
  if (rechargedOnlyMatch) {
    result.rechargedInvoiced = rechargedOnlyMatch[1].replace(/,/g, "");
    result.rechargedExpenses = rechargedOnlyMatch[2].replace(/,/g, "");
    const budMatch = detail.match(/matches billable budget\s*\(£?([\d,.]+)\)/i);
    if (budMatch && !result.revenue) result.revenue = budMatch[1].replace(/,/g, "");
  }

  const diffMatch = detail.match(/difference of £?([\d,.]+)/i);
  if (diffMatch) result.diff = diffMatch[1].replace(/,/g, "");

  return result;
}

export function parseDirectCostsMismatchDetail(detail = "") {
  const result = {};
  if (!detail || typeof detail !== "string") return result;

  const pipeIdx = detail.indexOf(" | ");
  if (pipeIdx !== -1) {
    result.endClientName = detail.slice(0, pipeIdx).trim();
    const afterPipe = detail.slice(pipeIdx + 3);
    const colonIdx = afterPipe.indexOf(":");
    const jobPart = colonIdx !== -1 ? afterPipe.slice(0, colonIdx).trim() : afterPipe;
    const codeMatch = jobPart.match(/\[([A-Za-z0-9_-]+)\]/);
    if (codeMatch && !codeMatch[1].includes("tab") && !codeMatch[1].includes("retainer")) {
      result.projectCode = codeMatch[1].trim();
    }
    const rowMatch = jobPart.match(/\(Row\s*(\d+)\)/i);
    if (rowMatch) {
      result.rowNum = rowMatch[1];
    }
    result.jobName = jobPart.replace(/\[([^\]]+)\]/g, "").replace(/\(Row\s*(\d+)\)/i, "").trim();
  }

  const tabMatch = detail.match(/\[(Pipeline|Confirmed)(?:\s+(?:tab|jobs))?\]/i);
  if (tabMatch) result.tab = tabMatch[1];

  if (result.rowNum) {
    if (!result.tab || result.tab === "Confirmed") result.confirmedRow = result.rowNum;
    else if (result.tab === "Pipeline") result.pipelineRow = result.rowNum;
  }

  const dateMatch = detail.match(/job ended\s*([^,]+)/i);
  if (dateMatch) result.endDate = dateMatch[1].trim();

  const budgetMatch = detail.match(/(?:direct cost budget|monthly budget of)\s*=\s*£?([\d,.]+)/i) || detail.match(/monthly budget of £?([\d,.]+)/i);
  if (budgetMatch) result.directCosts = budgetMatch[1].replace(/,/g, "");

  const expMatch = detail.match(/(?:total expenses(?: on parent)?|expenses)\s*(?:=\s*)?£?([\d,.]+)/i) || detail.match(/£([\d,.]+)\s*expenses/i);
  if (expMatch) result.totalExpenses = expMatch[1].replace(/,/g, "");

  const diffMatch = detail.match(/(?:difference of|diff)\s*£?([\d,.]+)/i);
  if (diffMatch) result.diff = diffMatch[1].replace(/,/g, "");

  return result;
}

const RETRO_MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatRetroYmLabel_(ym) {
  const parts = String(ym || "").split("-");
  const yr = parseInt(parts[0], 10);
  const mo = parseInt(parts[1], 10);
  if (!yr || !mo || mo < 1 || mo > 12) return String(ym || "");
  return `${RETRO_MONTH_SHORT[mo - 1]} ${yr}`;
}

function normalizeRetroOutgoingsLine_(line) {
  const rawLine = String(line || "");
  const trimmed = rawLine.trim();
  if (trimmed.startsWith("•") && (rawLine.includes("→") || rawLine.includes("->"))) {
    const bulletMatch = rawLine.match(
      /^(\s*•\s*[^:\r\n]+:\s*)([+-]?£-?[\d,]+(?:\.\d+)?)\s*(?:→|->)\s*([+-]?£-?[\d,]+(?:\.\d+)?)\s*\((?:Δ\s*)?([+-]?£-?[\d,]+(?:\.\d+)?)\)\s*$/
    );
    if (bulletMatch) {
      return `${bulletMatch[1]}${formatSignedGbp(bulletMatch[2])} → ${formatSignedGbp(bulletMatch[3])} (${formatSignedGbp(bulletMatch[4], { showPlus: true })})`;
    }
  }
  return rawLine
    .replace(/\(\s*Δ\s*([+-]?£-?[\d,]+(?:\.\d+)?)\s*\)/g, (_, amt) => `(${formatSignedGbp(amt, { showPlus: true })})`)
    .replace(/,\s*Δ\s*([+-]?£-?[\d,]+(?:\.\d+)?)/g, (_, amt) => `, ${formatSignedGbp(amt, { showPlus: true })}`);
}

/**
 * Parse structured basic vs. detailed lines from a retroactive_outgoings_update alert detail.
 * Returns basic lines (intro + category deltas) and flags whether extra transaction-level
 * attribution details are available for inline expansion / modal view.
 */
export function parseRetroactiveOutgoingsDetail(detail = "", fallbackSummary = "") {
  const raw = String(detail || "").trim();
  if (!raw) {
    return {
      basicLines: [],
      basicText: "",
      fullText: "",
      hasMoreDetails: false,
    };
  }

  const lines = raw.split(/\r?\n/);
  const normalizedAllLines = [];
  const basicLines = [];
  let firstNonEmptyAllIdx = -1;
  let foundSubDetails = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const trimmed = line.trim();
    if (!trimmed) {
      normalizedAllLines.push(line);
      continue;
    }

    const normLine = normalizeRetroOutgoingsLine_(line);
    normalizedAllLines.push(normLine);
    if (firstNonEmptyAllIdx === -1) {
      firstNonEmptyAllIdx = idx;
    }

    // Detect indented transaction-level sub-details (e.g. "  - Added new transaction...", "  - ...", "\t- ...")
    const isSubDetail = /^\s{2,}-|^\t+-|^\s+-\s+/i.test(line);

    if (isSubDetail) {
      foundSubDetails = true;
    } else {
      basicLines.push(normLine);
    }
  }

  // Normalize legacy persisted alert headers ("...Outgoings for finalized month YYYY-MM...") into the current display format.
  if (basicLines.length > 0) {
    const headerLine = basicLines[0];
    const legacyV2Match = headerLine.match(
      /^Automated P&L sync updated Outgoings for finali[sz]ed month (\d{4}-\d{2})\s*[-–—:]\s*([+-]?£-?[\d,]+(?:\.\d+)?)\s*(?:→|->)\s*([+-]?£-?[\d,]+(?:\.\d+)?)\s*\((?:Δ\s*)?([+-]?£-?[\d,]+(?:\.\d+)?)\):?\s*$/i
    );
    if (legacyV2Match) {
      const rewrittenHeader = `${formatRetroYmLabel_(legacyV2Match[1])}: Automated P&L sync updated expenses for finalised month: ${formatSignedGbp(legacyV2Match[2])} → ${formatSignedGbp(legacyV2Match[3])} (${formatSignedGbp(legacyV2Match[4], { showPlus: true })}):`;
      basicLines[0] = rewrittenHeader;
      if (firstNonEmptyAllIdx !== -1) {
        normalizedAllLines[firstNonEmptyAllIdx] = rewrittenHeader;
      }
    } else {
      const legacyV1Match = headerLine.match(
        /^Automated P&L sync updated Outgoings for finali[sz]ed month (\d{4}-\d{2})(?:\s*\((?:Δ\s*)?([+-]?£-?[\d,]+(?:\.\d+)?)\))?:\s*$/i
      );
      if (legacyV1Match) {
        let overallDeltaText = "";
        if (legacyV1Match[2]) {
          overallDeltaText = formatSignedGbp(legacyV1Match[2], { showPlus: true });
        } else {
          const sumDeltaMatch = String(fallbackSummary || "").match(/\((?:Δ\s*)?([+-]?£-?[\d,]+(?:\.\d+)?)\)/i);
          if (sumDeltaMatch) {
            overallDeltaText = formatSignedGbp(sumDeltaMatch[1], { showPlus: true });
          } else {
            let summedDelta = 0;
            let bulletCount = 0;
            for (let i = 1; i < basicLines.length; i++) {
              const lineStr = basicLines[i];
              if (!/^\s*[•\-]\s+/.test(lineStr)) continue;
              const bMatch = lineStr.match(/\((?:Δ\s*)?([+-]?)£([\d,]+(?:\.\d+)?)\)\s*$/);
              if (bMatch) {
                const sign = bMatch[1] === "-" ? -1 : 1;
                const num = parseFloat(String(bMatch[2]).replace(/,/g, ""));
                if (Number.isFinite(num)) {
                  summedDelta += sign * num;
                  bulletCount++;
                }
              }
            }
            if (bulletCount > 0) {
              const rounded = Math.round(summedDelta * 100) / 100;
              overallDeltaText = formatSignedGbp(rounded, { showPlus: true });
            }
          }
        }
        const monthLbl = formatRetroYmLabel_(legacyV1Match[1]);
        const rewrittenHeader = overallDeltaText
          ? `${monthLbl}: Automated P&L sync updated expenses for finalised month (${overallDeltaText}):`
          : `${monthLbl}: Automated P&L sync updated expenses for finalised month:`;
        basicLines[0] = rewrittenHeader;
        if (firstNonEmptyAllIdx !== -1) {
          normalizedAllLines[firstNonEmptyAllIdx] = rewrittenHeader;
        }
      }
    }
  }

  const hasMoreDetails = foundSubDetails || lines.length > basicLines.length;

  return {
    basicLines,
    basicText: basicLines.join("\n"),
    fullText: normalizedAllLines.join("\n"),
    hasMoreDetails,
  };
}


export function resolveInfoAlertClientJob(parsed, primaryResult) {
  const parsedClient = String(parsed?.client || "").trim();
  const parsedJob = String(parsed?.job || "").trim();
  const rawResClient = String(primaryResult?.clientName || "").trim();
  const rawResJob = String(primaryResult?.jobName || "").trim();
  const resultClient = rawResClient;
  const resultJob = rawResJob && rawResJob !== "-" ? rawResJob : "";

  if (parsedClient && parsedJob && resultClient && resultJob) {
    const normJoin = (c, j) => `${c} | ${j}`.replace(/\s+/g, " ").trim().toLowerCase();
    if (normJoin(parsedClient, parsedJob) === normJoin(resultClient, resultJob)) {
      return { client: resultClient, job: resultJob };
    }
  }

  return {
    client: parsedClient || resultClient,
    job: parsedJob || resultJob,
  };
}

export function filterAnalysisResultsForAlert(results, flagDetail) {
  if (!Array.isArray(results) || results.length <= 1 || !flagDetail) {
    return results || [];
  }

  const detailLower = flagDetail.toLowerCase();

  // Try extracting client and job directly from standard log patterns
  // Pattern 1: "... for ClientName | JobName"
  const forMatch = flagDetail.match(/for\s+([^|]+)\s*\|\s*([^\[\n]+)/i);
  // Pattern 2: "Row N, ClientName, JobName:"
  const rowMatch = !forMatch ? flagDetail.match(/Row\s+\d+,\s*([^,]+),\s*([^:]+):/i) : null;

  const targetClient = (forMatch ? forMatch[1] : rowMatch ? rowMatch[1] : "").trim().toLowerCase();
  const targetJob = (forMatch ? forMatch[2] : rowMatch ? rowMatch[2] : "").trim().toLowerCase();

  // Exact pipe-joined match handles multi-pipe client/job names cleanly (prefer longest match)
  const exactPipeMatches = results.filter(r => {
    const job = String(r.jobName || "").trim().toLowerCase();
    const client = String(r.clientName || "").trim().toLowerCase();
    if (!client || !job || job === "-") return false;
    const joined = `${client} | ${job}`;
    let pos = 0;
    while (true) {
      const idx = detailLower.indexOf(joined, pos);
      if (idx === -1) return false;
      const after = detailLower.charAt(idx + joined.length);
      if (!after || /[\s,;)\]\n]/.test(after) && after !== " ") return true;
      if (after === " ") {
        const rest = detailLower.slice(idx + joined.length).trimStart();
        if (!rest || /^[\[()\n,]/.test(rest)) return true;
      }
      pos = idx + 1;
    }
  });
  if (exactPipeMatches.length > 0) {
    const maxLen = Math.max(
      ...exactPipeMatches.map(r => `${String(r.clientName || "").trim()} | ${String(r.jobName || "").trim()}`.length)
    );
    return exactPipeMatches.filter(
      r => `${String(r.clientName || "").trim()} | ${String(r.jobName || "").trim()}`.length === maxLen
    );
  }

  const matched = results.filter(r => {
    const job = String(r.jobName || "").trim().toLowerCase();
    const client = String(r.clientName || "").trim().toLowerCase();
    const code = String(r.projectCode || "").trim().toLowerCase();

    // If we extracted targetClient and targetJob from log line:
    if (targetJob && job) {
      const jobMatches = job === targetJob || targetJob.includes(job) || job.includes(targetJob);
      const clientMatches = !targetClient || !client || client === targetClient || targetClient.includes(client) || client.includes(targetClient);
      if (jobMatches && clientMatches) return true;
    }

    // Secondary check: project code in detail
    if (code && detailLower.includes(code)) return true;

    // Fallback: check if both client and job appear in flagDetail
    if (client && job && job !== "-") {
      if (detailLower.includes(client) && detailLower.includes(job)) return true;
    }

    // Fallback: job alone if distinctive and client is blank
    if (job && job !== "-" && !client && detailLower.includes(job)) return true;

    return false;
  });

  return matched.length > 0 ? matched : results;
}

export function parseStaleExpenseDetail(detail = "") {
  if (!detail || typeof detail !== "string") return null;
  const clean = detail.trim();

  // 1. Outgoings check:
  // e.g. "[Outgoings] Aug 26 - Toby Stickland (Row 13): Updated stale placeholder date - Pay: 28-Sep-26->28-Oct-26"
  // or non-admin: "[Outgoings] Aug 26 - Toby Stickland: Updated stale placeholder date - Pay: 28-Sep-26->28-Oct-26"
  // or legacy: "[Outgoings] Row 13, Toby Stickland: Updated stale Placeholder/Gap date (Rec: ...)"
  if (clean.includes("[Outgoings]") || clean.toLowerCase().includes("updated stale placeholder") || clean.toLowerCase().includes("placeholder/gap date") || clean.toLowerCase().includes("unrecon-gap")) {
    const res = { tab: "Outgoings" };
    const newMatch = clean.match(/(?:\[Outgoings\]\s*)?(?:([A-Za-z]{3}\s*\d{2,4})\s*[-–]\s*)?(.+?)(?:\s*\((?:Row\s*)?(\d+)\))?:\s*(?:£([0-9.,]+)\s*[-–]\s*)?Updated stale placeholder date(?:\s*[-–]\s*(.*))?$/i);
    if (newMatch) {
      res.month = newMatch[1] ? newMatch[1].trim() : null;
      res.contractor = newMatch[2] ? newMatch[2].trim() : "";
      res.rowNum = newMatch[3] ? parseInt(newMatch[3], 10) : null;
      res.amount = newMatch[4] ? `£${newMatch[4].trim()}` : null;
      res.changeText = newMatch[5] ? newMatch[5].trim() : "";
    } else {
      const legMatch = clean.match(/(?:\[Outgoings\]\s*)?(?:Row\s*(\d+),\s*)?(.+?):\s*Updated stale Placeholder\/Gap date\s*(?:\((.*)\))?/i);
      if (legMatch) {
        res.rowNum = legMatch[1] ? parseInt(legMatch[1], 10) : null;
        res.contractor = legMatch[2] ? legMatch[2].trim() : "";
        res.changeText = legMatch[3] ? legMatch[3].trim() : "";
      } else {
        res.rawText = clean.replace(/\[Outgoings\]\s*/i, "");
      }
    }

    // Fallback extraction for any missing fields:
    if (!res.month) {
      const mMatch = clean.match(/\b([A-Za-z]{3}\s*\d{2})\b/);
      if (mMatch) res.month = mMatch[1].trim();
    }
    if (!res.rowNum) {
      const rMatch = clean.match(/\bRow\s*(\d+)\b/i);
      if (rMatch) res.rowNum = parseInt(rMatch[1], 10);
    }
    if (!res.amount) {
      const aMatch = clean.match(/£([0-9.,]+)/);
      if (aMatch) res.amount = `£${aMatch[1].trim()}`;
    }
    if (!res.contractor) {
      const cMatch = clean.match(/(?:(?:[A-Za-z]{3}\s*\d{2}\s*[-–]\s*)|(?:\[Outgoings\]\s*))([^(:]+?)(?:\s*\(Row|\s*:)/i);
      if (cMatch) res.contractor = cMatch[1].trim();
    }

    if (res.changeText) {
      const parts = res.changeText.split(/,\s*/);
      res.changes = parts.map(p => {
        const arrowMatch = p.match(/(Rec(?:\s*Date)?|Pay(?:\s*Date)?):\s*([A-Za-z0-9-\/]+)\s*(?:->|→)\s*([A-Za-z0-9-\/]+)/i);
        if (arrowMatch) {
          const rawType = arrowMatch[1].trim();
          const isPay = rawType.toLowerCase().startsWith("pay");
          const type = isPay ? "Pay" : "Rec";
          const from = arrowMatch[2];
          const to = arrowMatch[3];
          if (!isPay) res.recDate = to;
          if (isPay) res.payDate = to;
          return {
            type,
            from,
            to,
            label: `${isPay ? "Pay date" : "Receive date"}: ${from} → ${to}`
          };
        }
        return { label: p.replace(/->/g, " → ") };
      }).filter(c => Boolean(c.label && c.label.trim()));
    }

    if (!res.rawText) {
      res.rawText = clean.replace(/^\[Outgoings\]\s*/i, "").replace(/\s*[-–]\s*$/, "").trim();
    }
    return res;
  }

  // 2. Confirmed check:
  // e.g. "[Confirmed] Row 202, Jenki Drinks LTD | Development - Jan, Slot 1: £1,050 - Rec Date updated 05-Sep-26 -> 05-Oct-26"
  // or non-admin: "[Confirmed] Jenki Drinks LTD | Development - Jan, Slot 1: £1,050 - Rec Date updated 05-Sep-26 -> 05-Oct-26"
  // or legacy: "[Confirmed] Stale Expense - Row 202, Jenki Drinks LTD | Development - Jan, Slot 1: Rec Date updated 05-Sep-26 -> 05-Oct-26"
  if (clean.includes("[Confirmed]")) {
    const res = { tab: "Confirmed" };
    const confMatch = clean.match(/\[Confirmed\]\s*(?:Stale Expense\s*[-–]\s*)?(?:Row\s*(\d+),\s*)?([^|]+)\|\s*(.+?),\s*Slot\s*(\d+):\s*(?:£([0-9.,]+)\s*[-–]\s*)?Rec Date updated\s*([\d\-A-Za-z]+)\s*->\s*([\d\-A-Za-z]+)/i);
    if (confMatch) {
      res.rowNum = confMatch[1] ? parseInt(confMatch[1], 10) : null;
      res.client = confMatch[2] ? confMatch[2].trim() : "";
      res.job = confMatch[3] ? confMatch[3].trim() : "";
      res.slot = confMatch[4] ? parseInt(confMatch[4], 10) : null;
      res.amount = confMatch[5] ? `£${confMatch[5].trim()}` : null;
      res.oldRec = confMatch[6] ? confMatch[6].trim() : "";
      res.newRec = confMatch[7] ? confMatch[7].trim() : "";
      res.changes = [{
        type: "Rec",
        from: res.oldRec,
        to: res.newRec,
        label: `Receive date: ${res.oldRec} → ${res.newRec}`
      }];
    } else {
      res.rawText = clean.replace(/\[Confirmed\]\s*/i, "");
    }
    return res;
  }

  return null;
}

/**
 * Parses any informational alert detail string into a structured summary card object.
 * Returns consistent fields: tab, client, job, projectCode, contractor, rowNum,
 * confirmedRow, pipelineRow, outgoingsRow, month, amount, changes, highlight, rawText.
 */
export function parseInfoAlertDetail(flagType, detail = "") {
  if (!detail || typeof detail !== "string") return { rawText: String(detail || "") };
  const clean = detail.trim();

  // 1. Stale Invoices
  if (flagType === "invoiceStaleUnsentChanges" || clean.includes("Stale Invoice")) {
    const res = { tab: "Confirmed" };
    const confMatch = clean.match(/\[([A-Za-z]+)\]\s*(?:Stale Invoice\s*[-–:]\s*)?(?:Row\s*(\d+),\s*)?([^|]+)\|\s*(.+?),\s*Slot\s*(\d+):\s*(?:£([0-9.,]+)\s*[-–,]\s*)?Date moved\s*([\d\-A-Za-z]+)\s*->\s*([\d\-A-Za-z]+)/i);
    if (confMatch) {
      res.tab = confMatch[1] || "Confirmed";
      res.rowNum = confMatch[2] ? parseInt(confMatch[2], 10) : null;
      res.confirmedRow = res.rowNum;
      res.client = confMatch[3] ? confMatch[3].trim() : "";
      let rawJob = confMatch[4] ? confMatch[4].trim() : "";
      const jobTypeMatch = rawJob.match(/\((Project|Retainer)\)\s*$/i);
      if (jobTypeMatch) {
        res.jobType = jobTypeMatch[1].charAt(0).toUpperCase() + jobTypeMatch[1].slice(1).toLowerCase();
        rawJob = rawJob.replace(/\((Project|Retainer)\)\s*$/i, "").trim();
      }
      const pCodeMatch = rawJob.match(/\[([A-Za-z0-9_-]+)\]/);
      if (pCodeMatch) {
        res.projectCode = pCodeMatch[1];
        rawJob = rawJob.replace(/\[[A-Za-z0-9_-]+\]/, "").trim();
      }
      res.job = rawJob;
      res.slot = confMatch[5] ? parseInt(confMatch[5], 10) : null;
      if (confMatch[6]) {
        const amtNum = parseFloat(String(confMatch[6]).replace(/,/g, ""));
        res.invoiceAmount = !isNaN(amtNum) ? `£${amtNum.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `£${confMatch[6].trim()}`;
      }
      res.changes = [{
        type: "Send",
        from: confMatch[7] ? confMatch[7].trim() : "",
        to: confMatch[8] ? confMatch[8].trim() : "",
        label: `Send Date: ${confMatch[7] ? confMatch[7].trim() : ""} → ${confMatch[8] ? confMatch[8].trim() : ""}`
      }];
      res.highlight = "Stale unsent invoice send date moved forward.";
      return res;
    }
  }

  // 2. Stale Expenses / Unrecon Gaps
  if (flagType === "expenseUnreconGaps" || clean.includes("Updated stale placeholder") || clean.includes("Rec Date updated")) {
    const exp = parseStaleExpenseDetail(clean);
    if (exp) {
      return {
        tab: exp.tab || (clean.includes("[Outgoings]") || clean.toLowerCase().includes("updated stale placeholder") ? "Outgoings" : "Confirmed"),
        month: exp.month,
        contractor: exp.contractor,
        rowNum: exp.rowNum,
        confirmedRow: exp.tab === "Confirmed" ? exp.rowNum : null,
        outgoingsRow: exp.tab === "Outgoings" ? exp.rowNum : null,
        client: exp.client,
        job: exp.job,
        slot: exp.slot,
        amount: exp.amount,
        recDate: exp.recDate,
        payDate: exp.payDate,
        changes: exp.changes,
        highlight: exp.tab === "Outgoings"
          ? "Stale unreceived expense dates moved forward."
          : "Stale unreceived expense receive date moved forward.",
        rawText: exp.rawText || clean.replace(/^\[[^\]]+\]\s*/, "")
      };
    }
  }

  // 3. Retainer Invoices Created
  if (flagType === "retainerInvoicesCreated" || (clean.includes("Added") && clean.includes("child row"))) {
    const m = clean.match(/(?:\[Retainers\s*-\s*(Confirmed|Pipeline)\]\s*)?Added\s+(\d+)\s+child\s+rows?\(s?\)\s*(?:\(Parent\s+Row:\s*(\d+)\)\s*)?(?:for\s+([^|]+)\|\s*([^\n]+))?/i);
    if (m) {
      const tab = m[1] || "Confirmed";
      const rowNum = m[3] ? parseInt(m[3], 10) : null;
      return {
        tab,
        rowNum,
        confirmedRow: tab === "Confirmed" ? rowNum : null,
        pipelineRow: tab === "Pipeline" ? rowNum : null,
        client: m[4] ? m[4].trim() : "",
        job: m[5] ? m[5].trim() : "",
        highlight: `Added ${m[2]} future monthly billing period${parseInt(m[2], 10) > 1 ? "s" : ""} for retainer contract.`
      };
    }
    const mOld = clean.match(/(?:Row\s*(\d+),\s*)?([^,]+),\s*([^:]+):\s*Added\s+(\d+)\s+invoice rows/i);
    if (mOld) {
      const rowNum = mOld[1] ? parseInt(mOld[1], 10) : null;
      return {
        tab: "Confirmed",
        rowNum,
        confirmedRow: rowNum,
        client: mOld[2] ? mOld[2].trim() : "",
        job: mOld[3] ? mOld[3].trim() : "",
        highlight: `Added ${mOld[4]} future monthly billing period${parseInt(mOld[4], 10) > 1 ? "s" : ""} for retainer contract.`
      };
    }
  }

  // 4. Retainer Invoices Deleted / Trimmed
  if (flagType === "retainerInvoicesDeleted" || (clean.includes("Trimmed") && clean.includes("child row"))) {
    const m = clean.match(/(?:\[Retainers\s*-\s*(Confirmed|Pipeline)\]\s*)?Trimmed\s+(\d+)\s+(?:excess\s+)?child\s+rows?\(s?\)\s*(?:\(Parent\s+Row:\s*(\d+)\)\s*)?(?:for\s+([^|]+)\|\s*([^\n]+))?/i);
    if (m) {
      const tab = m[1] || "Confirmed";
      const rowNum = m[3] ? parseInt(m[3], 10) : null;
      return {
        tab,
        rowNum,
        confirmedRow: tab === "Confirmed" ? rowNum : null,
        pipelineRow: tab === "Pipeline" ? rowNum : null,
        client: m[4] ? m[4].trim() : "",
        job: m[5] ? m[5].trim() : "",
        highlight: `Trimmed ${m[2]} excess billing period${parseInt(m[2], 10) > 1 ? "s" : ""} after retainer contract end date.`
      };
    }
  }

  // 5. CRM Copied to Confirmed (Checked)
  if (flagType === "crmCopiedConfChecked" || clean.includes("Copied Pipeline Project") || clean.includes("Converted Pipeline Job") || clean.includes("Converted Pipeline Variable Retainer")) {
    const m = clean.match(/(?:Copied Pipeline Project(?:\s*\(with[^)]*\))?(?:\s+to Confirmed)?|Converted Pipeline (?:Job to Confirmed Retainer|Variable Retainer(?:\s*\([^)]*\))?(?:\s+to Confirmed)?)):\s*([^|]+)\|\s*([\s\S]*?)(?:\s*\[([^\]]+)\])?(?:\s*\(Pipeline\s+row\s+(\d+)\s*->\s*Confirmed\s+row\s+(\d+)\))?\s*$/i);
    if (m) {
      const revMatch = clean.match(/Revenue:\s*([^|,;\n]+)/i);
      const dcMatch = clean.match(/Direct\s+costs:\s*([^|,;\n]+)/i);
      const startMatch = clean.match(/Start(?:\s+date)?:\s*([^|,;\n]+)/i);
      const endMatch = clean.match(/End(?:\s+date)?:\s*([^|,;\n]+)/i);
      return {
        client: m[1] ? m[1].trim() : "",
        job: m[2] ? m[2].trim() : "",
        projectCode: m[3] ? m[3].trim() : "",
        pipelineRow: m[4] ? parseInt(m[4], 10) : null,
        confirmedRow: m[5] ? parseInt(m[5], 10) : null,
        revenue: revMatch ? revMatch[1].trim() : "",
        directCosts: dcMatch ? dcMatch[1].trim() : "",
        startDate: startMatch ? startMatch[1].trim() : "",
        endDate: endMatch ? endMatch[1].trim() : "",
        highlight: clean.includes("Converted")
          ? "Converted pipeline job to confirmed retainer."
          : "Pipeline job promoted to confirmed jobs."
      };
    }
    if (flagType === "crmCopiedConfChecked") {
      const upd = clean.match(/(?:Updated\s+Pipeline:|\[Pipeline\]\s*Updated:)\s*Row\s*(\d+),\s*([^|]+)\|\s*([\s\S]+)$/i);
      if (upd) {
        const afterPipe = upd[3].trim();
        const fieldStart = afterPipe.match(/\s+-\s+(?:Start\s*date|End\s*date|Job\s*name|Date\s+originally|Direct\s*costs?|Prod\.?\s*line|%?\s*likel\.?|Copied\s*Status|Revenue|Type|VAT|[a-z][a-z0-9_.%\s]*:\s*')/i);
        const knownFields = [
          "Start date:", "End date:", "Job name:", "Date originally",
          "Direct costs:", "Prod. line:", "% likel.", "Copied Status:", "Revenue:", "Type:", "VAT",
          "startdate:", "enddate:", "jobname:", "directcosts", "prodline:", "likelihood",
        ];
        let firstFieldPos = fieldStart ? fieldStart.index : afterPipe.length;
        const afterPipeLower = afterPipe.toLowerCase();
        for (const field of knownFields) {
          const idx = afterPipeLower.indexOf(field.toLowerCase());
          if (idx !== -1 && idx < firstFieldPos) firstFieldPos = idx;
        }
        const chunk = afterPipe.slice(0, firstFieldPos).trim();
        const lastSep = chunk.lastIndexOf(" - ");
        let rawJob = (lastSep !== -1 ? chunk.slice(0, lastSep) : chunk).trim();
        let projectCode = "";
        const codeMatch = rawJob.match(/^(.*?)\s*\[([^\]]+)\]\s*$/);
        if (codeMatch) {
          rawJob = codeMatch[1].trim();
          projectCode = codeMatch[2].trim();
        }
        return {
          client: upd[2] ? upd[2].trim() : "",
          job: rawJob,
          projectCode,
          pipelineRow: upd[1] ? parseInt(upd[1], 10) : null,
          confirmedRow: null,
          highlight: "Pipeline job promoted to confirmed jobs."
        };
      }
    }
  }

  // 6. CRM Copied Unchecked
  if (flagType === "crmCopiedConfUnchecked" || clean.includes("Copied Status: 'Yes' -> 'No'") || clean.includes('Copied Status: "Yes" -> "No"')) {
    const m = clean.match(/Copied Status:\s*['"]Yes['"]\s*->\s*['"]No['"]\s*\(Reverted by Source\):\s*([^|]+)\|\s*([^[\n]*)(?:\s*\[([^\]]+)\])?(?:\s*\(Pipeline\s+row\s+(\d+)\))?/i);
    if (m) {
      return {
        tab: "Pipeline",
        client: m[1] ? m[1].trim() : "",
        job: m[2] ? m[2].trim() : "",
        projectCode: m[3] ? m[3].trim() : "",
        pipelineRow: m[4] ? parseInt(m[4], 10) : null,
        highlight: `${CRM_DEMOTED_TO_PIPELINE_LABEL}.`
      };
    }
    const upd = clean.match(/(?:Updated\s+Pipeline:|\[Pipeline\]\s*Updated:)\s*Row\s*(\d+),\s*([^|]+)\|\s*([\s\S]+)$/i);
    if (upd) {
      const afterPipe = upd[3].trim();
      const fieldStart = afterPipe.match(/\s+-\s+(?:Start\s*date|End\s*date|Job\s*name|Date\s+originally|Direct\s*costs?|Prod\.?\s*line|%?\s*likel\.?|Copied\s*Status|Revenue|Type|VAT|[a-z][a-z0-9_.%\s]*:\s*')/i);
      let rawJob = afterPipe.slice(0, fieldStart ? fieldStart.index : afterPipe.length).trim();
      const lastSep = rawJob.lastIndexOf(" - ");
      if (lastSep !== -1) rawJob = rawJob.slice(0, lastSep).trim();
      let projectCode = "";
      const codeMatch = rawJob.match(/^(.*?)\s*\[([^\]]+)\]\s*$/);
      if (codeMatch) {
        rawJob = codeMatch[1].trim();
        projectCode = codeMatch[2].trim();
      }
      return {
        tab: "Pipeline",
        client: upd[2] ? upd[2].trim() : "",
        job: rawJob,
        projectCode,
        pipelineRow: upd[1] ? parseInt(upd[1], 10) : null,
        highlight: `${CRM_DEMOTED_TO_PIPELINE_LABEL}.`
      };
    }
  }

  // 7. CRM Copied Delete / Missing-from-CRM Auto-Remove
  if (flagType === "crmCopiedConfDelete" || clean.includes("Deleted Confirmed Job") || clean.includes("Deleted Job")) {
    const mPipe = clean.match(/\[Pipeline\]\s*Deleted Job(?:\s*\(Missing from CRM\))?:\s*(?:Row\s*(\d+),\s*)?(?:([^|\n]+?)\s*\|\s*)?(.+?)\s*\(ID:\s*([^)]+)\)/i);
    if (mPipe) {
      const hasPipe = Boolean(mPipe[2]);
      return {
        tab: "Pipeline",
        pipelineRow: mPipe[1] ? parseInt(mPipe[1], 10) : null,
        client: (hasPipe ? mPipe[2] : mPipe[3]).trim(),
        job: hasPipe ? mPipe[3].trim() : "",
        projectCode: mPipe[4] ? mPipe[4].trim() : "",
        highlight: `${CRM_PIPELINE_REMOVED_LABEL}.`
      };
    }
    const mId = clean.match(/(?:\[Confirmed\]\s*Deleted Job(?:\s*\(Missing from CRM\))?:|Deleted Confirmed Job:)\s*(?:Row\s*(\d+),\s*)?(?:([^|\n]+?)\s*\|\s*)?(.+?)\s*\(ID:\s*([^)]+)\)/i);
    if (mId) {
      const hasPipe = Boolean(mId[2]);
      return {
        tab: "Confirmed",
        confirmedRow: mId[1] ? parseInt(mId[1], 10) : null,
        client: (hasPipe ? mId[2] : mId[3]).trim(),
        job: hasPipe ? mId[3].trim() : "",
        projectCode: mId[4] ? mId[4].trim() : "",
        highlight: `${CRM_CONFIRMED_REMOVED_LABEL}.`
      };
    }
    const m = clean.match(/Deleted Confirmed Job:\s*(?:Row\s*(\d+),\s*)?([^|]+)\|\s*([^[\n]+)(?:\s*\[([^\]]+)\])?/i);
    if (m) {
      return {
        tab: "Confirmed",
        confirmedRow: m[1] ? parseInt(m[1], 10) : null,
        client: m[2] ? m[2].trim() : "",
        job: m[3] ? m[3].trim() : "",
        projectCode: m[4] ? m[4].trim() : "",
        highlight: `${CRM_CONFIRMED_REMOVED_LABEL}.`
      };
    }
  }

  // 8. Expense Added
  if (flagType === "expenseAdded" || clean.includes("Created New Row")) {
    const mParen = clean.match(/(?:\[([^\]]+)\]\s*)?Created New Row:\s*(.+?)\s*\(£([0-9.,]+)\)/i);
    if (mParen) {
      return {
        tab: mParen[1] || "Outgoings",
        month: null,
        contractor: mParen[2] ? mParen[2].trim() : "",
        amount: mParen[3] ? `£${mParen[3].trim()}` : null,
        highlight: "New expense entry created in Pulse."
      };
    }
    const m = clean.match(/Created New Row:\s*(?:\[([^\]]+)\]\s*)?(?:([A-Za-z]{3}\s*\d{2})\s*[-–]\s*)?([^:]+)(?::\s*£?([0-9.,]+))?/i);
    if (m) {
      return {
        tab: m[1] || "Outgoings",
        month: m[2] ? m[2].trim() : null,
        contractor: m[3] ? m[3].trim() : "",
        amount: m[4] ? `£${m[4].trim()}` : null,
        highlight: "New expense entry created in Pulse."
      };
    }
  }

  // 9. Generic Fallback
  const res = {};
  if (flagType !== "crmCopiedConfChecked") {
    if (clean.includes("[Confirmed]")) res.tab = "Confirmed";
    else if (clean.includes("[Pipeline]")) res.tab = "Pipeline";
    else if (clean.includes("[Outgoings]")) res.tab = "Outgoings";
  }

  const pipeIdx = clean.indexOf("|");
  if (pipeIdx > 0) {
    const before = clean.substring(0, pipeIdx).replace(/\[[^\]]+\]/g, "").replace(/Row\s*\d+,?/gi, "").trim();
    const after = clean.substring(pipeIdx + 1).split(/,|\(|\[/)[0].trim();
    if (before && before.length < 50) res.client = before;
    if (after && after.length < 60) res.job = after;
  }

  const rowMatch = clean.match(/\bRow\s+(\d+)\b/i);
  if (rowMatch) res.rowNum = parseInt(rowMatch[1], 10);

  const DEFAULT_INFO_HIGHLIGHTS = {
    crmCopiedConfChecked: "Pipeline job promoted to confirmed jobs.",
    crmCopiedConfUnchecked: `${CRM_DEMOTED_TO_PIPELINE_LABEL}.`,
    crmCopiedConfDelete: `${CRM_CONFIRMED_REMOVED_LABEL}.`,
    retainerInvoicesCreated: "Added future monthly billing periods for retainer contract.",
    retainerInvoicesDeleted: "Trimmed excess billing periods after retainer contract end date.",
    expenseAdded: "New expense entry created in Pulse.",
    invoiceStaleUnsentChanges: "Stale unsent invoice send date moved forward.",
    expenseUnreconGaps: "Stale unreceived expense dates moved forward.",
  };
  if (DEFAULT_INFO_HIGHLIGHTS[flagType]) {
    res.highlight = DEFAULT_INFO_HIGHLIGHTS[flagType];
  }

  res.rawText = clean.replace(/^\[[^\]]+\]\s*/, "");
  return res;
}

/**
 * Checks whether a "Stale unsent invoice send date changed" (invoiceStaleUnsentChanges) alert
 * should be blocked/suppressed because an active "Expected retainer invoice not found at current retainer amount"
 * (retainer_invoice) alert exists for the same job. Once the expected retainer alert is cleared,
 * this returns false so the stale unsent alert appears if still present.
 */
export function isStaleInvoiceSuppressedByRetainerAlert(na, proactiveAlerts = []) {
  if (!na || na.flagType !== "invoiceStaleUnsentChanges") return false;
  if (!Array.isArray(proactiveAlerts) || proactiveAlerts.length === 0) return false;

  const parsed = parseInfoAlertDetail(na.flagType, na.flagDetail || na.alertSummary || "");
  const naTenant = String(na.clientName || "").trim().toLowerCase();
  const naEndClient = String(parsed.client || na.analysisResult?.results?.[0]?.jobClient || na.analysisResult?.results?.[0]?.clientName || "").trim().toLowerCase();
  const naJob = String(parsed.job || na.analysisResult?.results?.[0]?.jobName || "").trim().toLowerCase();
  const naRow = parsed.confirmedRow || parsed.rowNum || na.analysisResult?.results?.[0]?.rowNum;

  return proactiveAlerts.some((pa) => {
    if (!pa || pa.alertType !== "retainer_invoice") return false;
    const m = pa.metadata || {};
    // Match expected retainer invoice not found at current retainer amount (or any active expected retainer invoice alert for this job)
    const paTenant = String(pa.clientName || "").trim().toLowerCase();
    if (naTenant && paTenant && naTenant !== paTenant) return false;

    const paEndClient = String(m.endClientName || pa.endClientName || "").trim().toLowerCase();
    const paJob = String(m.jobName || pa.jobName || "").trim().toLowerCase();
    const paRow = m.confirmedRow || pa.confirmedRow;

    if (naJob && paJob && naJob === paJob) {
      if (!naEndClient || !paEndClient || naEndClient === paEndClient) {
        return true;
      }
    }
    if (naRow && paRow && Number(naRow) === Number(paRow)) {
      return true;
    }
    return false;
  });
}

/**
 * Returns the human-readable event/action summary sentence for an informational alert card header (Option 3),
 * avoiding duplication with the blue section header above the group.
 */
export function getInfoCardTitle(na, parsed, getFlagName, isAdmin = true) {
  const rawHighlight = parsed?.highlight ? String(parsed.highlight).trim().replace(/\.$/, "") : "";
  if (rawHighlight) {
    return isAdmin ? rawHighlight : sanitizeSpreadsheetTerms(rawHighlight);
  }
  const fallback = (typeof getFlagName === "function" ? getFlagName(na?.flagType) : "") || na?.flagName || "Alert";
  return isAdmin ? fallback : sanitizeSpreadsheetTerms(fallback);
}

/**
 * Returns the human-readable problem/event summary sentence for a proactive alert card header (Option 3),
 * avoiding duplication with the blue PROACTIVE_TYPE_LABELS section header above the group.
 */
export function getProactiveCardTitle(alert, isAdmin = true) {
  if (!alert) return "Alert";
  const m = alert.metadata || {};
  const type = alert.alertType || "";
  switch (type) {
    case "retainer_invoice": {
      const effCase = resolveEffectiveRetainerMatchCase(alert, m);
      if (effCase === "draft") return "Draft retainer invoice found but not yet sent";
      if (effCase === "credit_adjusted") return "Expected retainer invoice includes a credit or discount";
      if (effCase === "mixed_extra") return "Expected retainer invoice includes additional charges";
      if (effCase === "changed") return "Expected retainer invoice not found at current retainer amount";
      return "Expected recurring retainer invoice has not been sent";
    }
    case "uninvoiced_new_job":
      return "Job started over a month ago with no invoices sent";
    case "uninvoiced_revenue": {
      if (m.isOverdueProjectMilestone || alert.isOverdueProjectMilestone) return "Job has an overdue unbilled milestone invoice";
      if (m.isOpenEndedProject || alert.isOpenEndedProject) return "Open-ended job has uninvoiced revenue remaining";
      if (m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) { const p = m.periodLabel || alert.periodLabel || ""; return p ? `Completed retainer billing period (${p}) has uninvoiced revenue remaining` : "Completed retainer billing period has uninvoiced revenue remaining"; }
      if (m.isVariableRetainer || alert.isVariableRetainer) return "Completed retainer month has uninvoiced revenue remaining";
      return "Completed job has uninvoiced revenue remaining";
    }
    case "unreceived_expenses": {
      if (m.isOverdueProjectMilestone || alert.isOverdueProjectMilestone) return "Job has an overdue expected direct cost";
      if (m.isOpenEndedProject || alert.isOpenEndedProject) return "Open-ended job has unreceived direct cost budget remaining";
      if (m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) { const p = m.periodLabel || alert.periodLabel || ""; return p ? `Completed retainer billing period (${p}) has unreceived direct cost budget remaining` : "Completed retainer billing period has unreceived direct cost budget remaining"; }
      if (m.isVariableRetainer || alert.isVariableRetainer) return "Completed retainer month has unreceived direct cost budget remaining";
      return "Completed job has unreceived direct cost budget remaining";
    }
    case "stale_unrecon_gap":
      return "Placeholder expense received date is overdue and has not been reconciled";
    case "retroactive_outgoings_update":
      return "Actual expenses were added to a past month";
    case "ye_journal_review":
      return m.monthLabel
        ? `Manual journal held for review (${m.monthLabel})`
        : "Manual journal held for review";
    case "fixed_depreciation_actuals_detected": {
      const tool = m.accountingTool || "accounting";
      const cnt = Number(m.consecutiveMonths) || 2;
      return `Actual monthly depreciation recorded in ${tool} (${cnt} consecutive months) while fixed monthly setting is active`;
    }
    case "unmapped_pl_category": {
      const catName = getCleanPLCategoryName(alert);
      return catName && catName !== "Unknown Category"
        ? `New accounting category "${catName}" requires P&L mapping`
        : "New accounting category requires P&L mapping";
    }
    case "crm_wipe":
      return "Large drop in CRM deals detected during sync";
    case "crm_sync_blocked": {
      const tool = m.crmTool || alert.crmTool || "CRM";
      const ex = m.existingCount ?? alert.existingCount;
      const inc = m.incomingCount ?? alert.incomingCount;
      if (ex !== undefined && ex !== null && inc !== undefined && inc !== null) {
        return `${tool} sync paused — job count changed from ${ex} to ${inc}`;
      }
      return "CRM sync paused due to large change in job count";
    }
    case "crm_data_auto_corrected": {
      const jobLabel = [m.endClientName, m.jobName].filter(Boolean).join(" — ");
      if (m.status === "paused_closed_month") {
        return jobLabel
          ? `Confirmed date change paused (closed month) — ${jobLabel}`
          : "Confirmed date change paused — closed month";
      }
      if (m.confidence === "low") {
        return jobLabel
          ? `CRM job details auto-corrected (low confidence) — ${jobLabel}`
          : "CRM job details auto-corrected (low confidence)";
      }
      return jobLabel
        ? `CRM job details auto-corrected — ${jobLabel}`
        : "CRM job details auto-corrected";
    }
    case "crm_override_conflict": {
      const jobLabel = [m.endClientName, m.jobName].filter(Boolean).join(" — ");
      const toolLabel = m.crmTool || "CRM";
      if (m.conflict?.kind === "delete_blocked_actuals") {
        return jobLabel
          ? `Confirmed job protected from deletion — ${jobLabel}`
          : "Confirmed job protected from deletion";
      }
      if (
        m.conflict?.kind === "crm_not_found" ||
        (m.conflict?.kind === "crm_removed" && m.conflict?.wasPresentAtOverride === false)
      ) {
        return jobLabel
          ? `No matching ${toolLabel} deal for forced job — ${jobLabel}`
          : `No matching ${toolLabel} deal for forced job`;
      }
      if (m.conflict?.kind === "crm_removed") {
        return jobLabel
          ? `${toolLabel} deal missing for forced job — ${jobLabel}`
          : `${toolLabel} deal missing for forced job`;
      }
      return jobLabel
        ? `${toolLabel} status conflict — ${jobLabel}`
        : `${toolLabel} status conflict`;
    }
    case "crm_override_superseded": {
      const jobLabel = [m.endClientName, m.jobName].filter(Boolean).join(" — ");
      const fieldLabel = String(m.event?.fieldLabel || "field").toLowerCase();
      return jobLabel
        ? `${m.crmTool || "CRM"} updated ${fieldLabel} — ${jobLabel}`
        : `${m.crmTool || "CRM"} updated overridden ${fieldLabel}`;
    }
    case "crm_override_stale": {
      const jobLabel = [m.endClientName, m.jobName].filter(Boolean).join(" — ");
      return jobLabel
        ? `Manual CRM override overdue — ${jobLabel}`
        : "Manual CRM override overdue";
    }
    case "revenue_mismatch":
      return m.mixedRetainerSplit?.isMixedRetainerInvoice
        ? "Retainer invoice includes extra ad-hoc items"
        : "Total invoiced does not match confirmed job revenue budget";
    case "direct_costs_mismatch":
      return "Total expenses do not match job direct cost budget";
    case "pipeline_confirmed_overlap":
      return isAdmin
        ? "Job exists in both Confirmed and Pipeline tabs but Pipeline is not closed out"
        : "Job exists in both Confirmed and Pipeline jobs but Pipeline is not closed out";
    case "retainer_shrink_blocked":
      return isAdmin
        ? "Retainer contract shrunk - excess child row could not be removed automatically"
        : "Retainer contract shrunk - excess billing period could not be removed automatically";
    case "retainer_schedule_anomaly": {
      const rawTitle = alert.heading || m.heading || "Retainer billing schedule anomaly";
      return isAdmin ? rawTitle : sanitizeSpreadsheetTerms(rawTitle);
    }
    case "retainer_credit_adjusted_invoice": {
      const invRef = m.invoiceRef || alert.invoiceRef || "";
      const pLbl = m.periodLabel || alert.periodLabel || "";
      if (invRef && pLbl) return `Retainer invoice #${invRef} matched with credit adjustment (${pLbl})`;
      if (invRef) return `Retainer invoice #${invRef} matched with credit adjustment`;
      return "Retainer invoice matched with credit adjustment";
    }
    case "closed_month_date_change": {
      const jobLabel = [m.endClientName, m.jobName].filter(Boolean).join(" — ");
      return jobLabel
        ? `Project dates changed across closed months — ${jobLabel}`
        : "Project dates changed across closed months";
    }
    case "sheet_bridge_retainer_edit":
      return isAdmin ? "Direct sheet edit on retainer invoice" : "Direct edit on retainer invoice";
    case "duplicate_confirmed_job":
      return "Duplicate confirmed job entry is double-counting revenue";
    case "autolog_error": {
      const cleanSummary = String(m.summary || alert.heading || "")
        .replace(/^AutoLog\s+error:\s*/i, "")
        .trim();
      const title = cleanSummary || "Error recorded during automated background sync";
      return isAdmin ? title : sanitizeSpreadsheetTerms(title);
    }
    case "infinite_loop": {
      const cleanSummary = String(m.summary || alert.heading || "")
        .replace(/^Sync\s+conflict\s*(?:\(possible\s+infinite\s+loop\))?:\s*/i, "")
        .trim();
      const title = cleanSummary
        ? `Repeated field oscillation detected: ${cleanSummary}`
        : "Repeated field oscillation detected between sync runs";
      return isAdmin ? title : sanitizeSpreadsheetTerms(title);
    }
    case "deleted_invoice":
      return isCreditNoteAlert(alert)
        ? "Credit note reference in Pulse was not found in accounting"
        : "Invoice reference in Pulse was not found in accounting";
    case "deleted_expense":
      return "Expense reference in Pulse was not found in accounting";
    case "job_structure_error":
      return isAdmin
        ? "Confirmed job has an invalid parent or child row structure"
        : "Confirmed job has an invalid billing structure";
    case "part_paid_balance": {
      const isExp = (m.itemType || alert.itemType) === "expense";
      return isExp
        ? "Remaining balance on part-paid expense needs an expected payment date"
        : "Remaining balance on part-paid invoice needs an expected payment date";
    }
    case "salary_forecast_in_actual_month": {
      const empName = m.employeeName || alert.employeeName;
      const monthLbl = m.monthLabel || alert.monthLabel;
      return empName && monthLbl
        ? `${empName} has no salary actuals and is still on forecast in ${monthLbl}`
        : "Employee still on salary forecast in an actuals month";
    }
    case "external_sheet_sync_error": {
      const cust = m.endClientName || m.customerName || alert.endClientName || alert.customerName || "";
      const jName = m.jobName || alert.jobName || "";
      const fLbl = m.fieldLabel || alert.fieldLabel || "amount";
      const jobDesc = [cust, jName].filter(Boolean).join(" — ");
      return jobDesc
        ? `External Google Sheet sync failed for ${jobDesc} (${fLbl})`
        : `External Google Sheet sync failed (${fLbl})`;
    }
    case "accounting_cross_check_drift": {
      const monthLbl = m.monthLabel || alert.monthLabel || m.periodYm || alert.periodYm || "";
      const issueCount = Number(m.issueCount || (Array.isArray(m.issues) ? m.issues.length : 0)) || 0;
      const maxAbs = Number(m.maxAbsVariance || 0);
      const amtStr = Number.isFinite(maxAbs) && maxAbs > 0
        ? ` (max £${maxAbs.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`
        : "";
      const prefix = monthLbl ? `${monthLbl}: ` : "";
      return issueCount > 0
        ? `${prefix}${issueCount} unexplained accounting ${issueCount === 1 ? "discrepancy" : "discrepancies"}${amtStr}`
        : `${prefix}Accounting cross-check discrepancy detected`;
    }
    case "unallocated_credit_note": {
      const invNo = m.invoiceNo || alert.invoiceNo || "";
      const contact = m.contactName || alert.contactName || "";
      const rem = parseFloat(m.remainingCredit ?? alert.remainingCredit ?? 0) || 0;
      const numPart = invNo ? ` #${String(invNo).replace(/^#/, "")}` : "";
      const remPart = rem > 0.005 ? ` (£${rem.toFixed(2)} remaining)` : "";
      return contact
        ? `${contact} — unallocated credit note${numPart}${remPart}`
        : `Unallocated credit note${numPart}${remPart}`;
    }
    case "unlinked_commission_payee": {
      const aliasRaw = m.aliasRaw || alert.aliasRaw || "";
      const cnt = Number(m.agreementCount ?? alert.agreementCount ?? 0);
      const cntPart = cnt > 1 ? ` (${cnt} agreements)` : "";
      return aliasRaw
        ? `Unlinked commission payee "${aliasRaw}" needs linking${cntPart}`
        : `Unlinked commission payee needs linking${cntPart}`;
    }
    case "commission_payable_on_payment": {
      const payee = m.payeeName || alert.payeeName || "payee";
      const amtNum = parseFloat(m.commissionAmount ?? alert.commissionAmount ?? 0);
      const amtPart = Number.isFinite(amtNum) && amtNum > 0
        ? ` — £${amtNum.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
        : "";
      const invRef = String(m.clientInvoiceRef || alert.clientInvoiceRef || "").trim().replace(/^#/, "");
      const invPart = invRef ? ` (invoice #${invRef} paid)` : " (client invoice paid)";
      return `Commission payable to ${payee}${amtPart}${invPart}`;
    }
    case "stale_cash_recon_carryover": {
      const catLbl = m.categoryLabel || alert.categoryLabel || "cashflow";
      const ym = m.periodYm || alert.periodYm || "";
      const allCleared = Boolean(m.allCleared ?? alert.allCleared);
      return allCleared
        ? `Reconciled carry-over ready to retire (${catLbl}${ym ? `, ${ym}` : ""})`
        : `Part-reconciled carry-over review (${catLbl}${ym ? `, ${ym}` : ""})`;
    }
    case "unconfigured_initial_tax_placeholder": {
      const kinds = Array.isArray(m.taxKinds) && m.taxKinds.length > 0
        ? m.taxKinds.join(" and ")
        : "tax";
      return `Initial ${kinds} estimate needs confirmation`;
    }
    case "sub_zero_cash_dip": {
      const worstVal = Number(m.worstBalance ?? alert.worstBalance);
      const whenLbl = m.worstWhenLabel || alert.worstWhenLabel || "";
      const exclOnly = !(m.dipsEvenWithPipeline ?? alert.dipsEvenWithPipeline);
      const amtStr = Number.isFinite(worstVal)
        ? `${worstVal < 0 ? "-" : ""}£${Math.abs(Math.round(worstVal)).toLocaleString("en-GB")}`
        : "below £0";
      return `Projected cash balance dips below zero${exclOnly ? " excluding pipeline" : ""} (${amtStr}${whenLbl ? ` on ${whenLbl}` : ""})`;
    }
    case "tax_pot_shortfall": {
      const shortfallVal = Math.abs(Number(m.shortfall ?? alert.shortfall ?? m.surplusOrShortfall ?? alert.surplusOrShortfall));
      const sym = String(m.currencySymbol || alert.currencySymbol || "£").trim() || "£";
      const asOfYm = String(m.asOfYm || alert.asOfYm || "").trim();
      const shortStr = Number.isFinite(shortfallVal)
        ? `${sym}${Math.round(shortfallVal).toLocaleString("en-GB")}`
        : "";
      const asOfMatch = /^(\d{4})-(\d{2})$/.exec(asOfYm);
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const asOfLbl = asOfMatch
        ? `${months[Math.max(0, Math.min(11, parseInt(asOfMatch[2], 10) - 1))]} ${asOfMatch[1].slice(-2)}`
        : "";
      return `Tax savings pot shortfall${shortStr ? ` (${shortStr} short${asOfLbl ? ` as of ${asOfLbl}` : ""})` : ""}`;
    }
    default:
      return isAdmin ? (alert.heading || "Proactive alert") : sanitizeSpreadsheetTerms(alert.heading || "Proactive alert");
  }
}

/**
 * Safely downloads a CSV file on the client with UTF-8 BOM (\uFEFF)
 * so that Excel / Windows opens the file without showing weird characters (e.g. Â£ instead of £).


/**
 * Extracts a clean P&L category/account name from an alert object or raw title,
 * safely unwrapping any heading prefix or quotes.
 */
export function getCleanPLCategoryName(alertOrRaw) {
  let name = "";
  if (typeof alertOrRaw === "string") {
    name = alertOrRaw;
  } else if (alertOrRaw && typeof alertOrRaw === "object") {
    name = alertOrRaw.metadata?.categoryName ||
      alertOrRaw.metadata?.cleanName ||
      alertOrRaw.categoryName ||
      alertOrRaw.cleanName ||
      alertOrRaw.heading ||
      "";
  }
  name = String(name || "").trim();
  const match = name.match(/Unmapped P&L (?:category|Account):\s*["“]?([^"”]+)["”]?/i);
  if (match) {
    name = match[1].trim();
  }
  return name.replace(/^["“]+|["”]+$/g, "").trim();
}

export const MIN_VALID_DATE_YEAR = 1900;
export const MAX_VALID_DATE_YEAR = 2099;
export const MIN_INPUT_DATE = "1900-01-01";
export const MAX_INPUT_DATE = "2099-12-31";
export const MIN_INPUT_MONTH = "1900-01";
export const MAX_INPUT_MONTH = "2099-12";

function buildValidatedDate_(yr, mIdx, day) {
  if (!Number.isInteger(yr) || yr < MIN_VALID_DATE_YEAR || yr > MAX_VALID_DATE_YEAR) return null;
  if (!Number.isInteger(mIdx) || mIdx < 0 || mIdx > 11) return null;
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  const d = new Date(yr, mIdx, day);
  if (
    isNaN(d.getTime()) ||
    d.getFullYear() !== yr ||
    d.getMonth() !== mIdx ||
    d.getDate() !== day
  ) {
    return null;
  }
  return d;
}

/**
 * Validates that a string is a strict YYYY-MM-DD calendar date within [minYear, maxYear].
 */
export function isValidCalendarIsoDate(str, { minYear = MIN_VALID_DATE_YEAR, maxYear = MAX_VALID_DATE_YEAR } = {}) {
  if (typeof str !== "string") return false;
  const match = str.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const yr = parseInt(match[1], 10);
  const mo = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);
  if (yr < minYear || yr > maxYear || mo < 1 || mo > 12 || day < 1 || day > 31) return false;
  const d = new Date(yr, mo - 1, day);
  return (
    !isNaN(d.getTime()) &&
    d.getFullYear() === yr &&
    d.getMonth() === mo - 1 &&
    d.getDate() === day
  );
}

/**
 * Checks whether a date input value (ISO, d-Mmm-yy, DD/MM/YYYY, or sentinel) is valid.
 */
export function isValidDateInputValue(val, { allowEmpty = true, minYear = MIN_VALID_DATE_YEAR, maxYear = MAX_VALID_DATE_YEAR } = {}) {
  if (val === undefined || val === null || String(val).trim() === "") {
    return allowEmpty;
  }
  if (isNoEndDateSentinel(val)) return true;
  const d = parseSheetDate(val);
  return Boolean(d && d.getFullYear() >= minYear && d.getFullYear() <= maxYear);
}

/**
 * Validates start/end dates and ensures end date is not earlier than start date.
 */

export { buildValidatedDate_ };

export {
  ALERT_PRIORITY_META,
  ALERT_PRIORITY_TIERS,
  ALLOWED_CLIENT_JOB_CREATION_ORIGINS,
  ALLOWED_JOB_ADDED_SOURCES,
  AUTOMATION_FREQUENCY_OPTIONS,
  INVOICE_NUMBER_FORMATTING_OPTIONS,
  JOB_NEW_BADGE_DAYS,
  MAX_RECENT_CUSTOM_SNOOZES,
  NO_END_DATE_DISPLAY_LABEL,
  NO_END_DATE_SHEET_VALUE,
  RECENT_CUSTOM_SNOOZES_STORAGE_PREFIX,
  VAR_RETAINER_PREFIX,
  assertTrustedOAuthConnectNavigation,
  assertTrustedOrigin,
  buildConnectionEmailContent,
  buildJobAddedMeta,
  buildJobRowClearAndRestorePlan,
  buildLineNewJobDefaults,
  buildPipelineRetainerRecurrenceLabel,
  calculatePaymentDate,
  calculateRenewalDates,
  calculateUkTieredCorpTax,
  computeClientVisibleAlertCount,
  computeInclusiveRetainerMonths,
  computeSnoozePresetIso,
  countAssignedActiveIds,
  escapeIlikeExact,
  evaluateInvoicePlacementDateMismatch,
  evaluateSafeArithmetic,
  evaluateVariableRetainerConversionEligibility,
  extractCopiedJobPlaceholderDefaults,
  extractJobRawSlotsForEligibility,
  extractProjectCodeFromLineText,
  formatAccountingToolDisplay,
  formatAlertNoteDate,
  formatCompactDateDdMmmYy,
  formatConnectionToolLabel,
  formatInvoiceNumber,
  formatInvoiceRefForDisplay,
  formatJobEndDateDisplay,
  formatLikelihood,
  formatRecentCustomSnoozeLabel,
  formatSafeApiError,
  formatSeenTimestamp,
  formatSnoozePresetShortDate,
  formatVarRetainerMonthJobName,
  formatVariableRetainerTag,
  generateDuplicateJobName,
  generateRenewalJobName,
  getAlertJobTarget,
  getAlertPriorityTier,
  getAlertSnoozePresets,
  getJobCostingRowFormulasLetterMap,
  getJobCostingRowFormulasMap,
  getNoActionAnalysisBanner,
  getReadableAlertTypeLabel,
  getRecentCustomSnoozes,
  getRecentCustomSnoozesStorageKey,
  getRetainerDurationMonths,
  getRetainerRowMonthLabel,
  getTodayLocalIsoDate,
  groupVariableRetainerSeries,
  INFO_ALERT_TYPE_ORDER,
  isActiveClientRow,
  isAssignedIdForClient,
  isBuiltInSnoozePresetDate,
  isCashCellEditable,
  isContiguousJobChildRow,
  isCopiedToConfYes,
  isFixedScheduleRetainer,
  isJobCostingColJLikelihoodFormula,
  isJobCostingStyle,
  isLikelihoodHundred,
  isLikelihoodZero,
  isNoEndDateSentinel,
  isPipelineJobSuppressed,
  isValidGoogleScriptUrl,
  isVariableRetainerRow,
  mapWithConcurrency,
  normalizeAlertNotesFromSnapshot,
  normalizeClientJobCreationOrigin,
  normalizeLikelihoodInput,
  normalizeMissingInvoiceLineItems,
  normalizeRecentCustomSnoozes,
  parseSheetDate,
  parseVariableRetainerTag,
  postGasWebAppLocked,
  recordRecentCustomSnooze,
  redactIntegrationsStatusForUser,
  redactPortalPayloadForUser,
  redactPortalPerformanceForUser,
  resolveCanonicalOAuthHost,
  resolveEditableJobSheetMeta,
  resolveEffectiveAlertRechargedAmount,
  resolveJobAddedBadgeInfo,
  rewriteRowFormulasToTargetRow,
  rowHasJobSlotData,
  sanitizeInheritedPlaceholderDefaults,
  sanitizeNonAdminServerErrorMessage,
  sanitizeRedirectUrl,
  toInputDateFormat,
  toSafeExternalHref,
  toSheetDateFormat,
  validateDateRange,
} from "./helpersJobsAndAlerts.js";

export const ZOHO_REGION_OPTIONS = Object.freeze([
  Object.freeze({ code: "uk", label: "United Kingdom (zoho.uk)" }),
  Object.freeze({ code: "eu", label: "Europe (zoho.eu)" }),
  Object.freeze({ code: "us", label: "United States / global (zoho.com)" }),
  Object.freeze({ code: "au", label: "Australia (zoho.com.au)" }),
  Object.freeze({ code: "ca", label: "Canada (zohocloud.ca)" }),
  Object.freeze({ code: "in", label: "India (zoho.in)" }),
  Object.freeze({ code: "ae", label: "UAE (zoho.ae)" }),
  Object.freeze({ code: "sg", label: "Singapore (zoho.sg)" }),
  Object.freeze({ code: "jp", label: "Japan (zoho.jp)" }),
  Object.freeze({ code: "sa", label: "Saudi Arabia (zoho.sa)" }),
]);

export function inferZohoRegionCode(accountsServer = "") {
  const s = String(accountsServer || "").trim().toLowerCase();
  if (!s) return "uk";
  if (s.includes("zoho.uk")) return "uk";
  if (s.includes("zoho.eu")) return "eu";
  if (s.includes("zoho.com.au")) return "au";
  if (s.includes("zohocloud.ca") || s.includes("zoho.ca")) return "ca";
  if (s.includes("zoho.in")) return "in";
  if (s.includes("zoho.ae")) return "ae";
  if (s.includes("zoho.sg")) return "sg";
  if (s.includes("zoho.jp")) return "jp";
  if (s.includes("zoho.sa")) return "sa";
  if (s.includes("zoho.com")) return "us";
  return "uk";
}

const AUTOLOG_MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * Parses AutoLog / sheet / UK `DD/MM/YYYY` / Excel serial / ISO timestamps into UTC ms.
 * Mirrors `parseAutoLogTimestampMs_` verbatim without server-only imports.
 * @param {any} ts
 * @returns {number | null}
 */
export function parseAutoLogTimestampMs(ts) {
  if (!ts) return null;
  if (ts instanceof Date) {
    const t = ts.getTime();
    return Number.isNaN(t) ? null : t;
  }
  if (typeof ts === "number" && Number.isFinite(ts) && ts > 20000 && ts < 90000) {
    return Math.round((ts - 25569) * 86400000);
  }
  const str = String(ts).trim();
  if (!str) return null;
  if (/^\d{5}(?:\.\d+)?$/.test(str)) {
    const num = parseFloat(str);
    if (Number.isFinite(num) && num > 20000 && num < 90000) {
      return Math.round((num - 25569) * 86400000);
    }
  }
  const mSheet = str.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (mSheet) {
    const mon = AUTOLOG_MONTHS[mSheet[2].toLowerCase()];
    if (mon !== undefined) {
      const yr = mSheet[3].length === 2 ? 2000 + parseInt(mSheet[3], 10) : parseInt(mSheet[3], 10);
      const dd = parseInt(mSheet[1], 10);
      const hh = mSheet[4] ? parseInt(mSheet[4], 10) : 0;
      const mm = mSheet[5] ? parseInt(mSheet[5], 10) : 0;
      const ss = mSheet[6] ? parseInt(mSheet[6], 10) : 0;
      return Date.UTC(yr, mon, dd, hh, mm, ss);
    }
  }
  const mUk = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (mUk) {
    const yr = mUk[3].length === 2 ? 2000 + parseInt(mUk[3], 10) : parseInt(mUk[3], 10);
    const mon = parseInt(mUk[2], 10) - 1;
    const dd = parseInt(mUk[1], 10);
    const hh = mUk[4] ? parseInt(mUk[4], 10) : 0;
    const mm = mUk[5] ? parseInt(mUk[5], 10) : 0;
    const ss = mUk[6] ? parseInt(mUk[6], 10) : 0;
    return Date.UTC(yr, mon, dd, hh, mm, ss);
  }
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Returns true when `newTs` represents a strictly newer AutoLog timestamp than `oldTs`.
 * Mirrors `isAutoLogTimestampNewer_` verbatim.
 * @param {any} newTs
 * @param {any} oldTs
 * @returns {boolean}
 */
export function isAutoLogTimestampNewer(newTs, oldTs) {
  if (!newTs || !oldTs) return false;
  const newStr = String(newTs).trim();
  const oldStr = String(oldTs).trim();
  if (!newStr || !oldStr || newStr === oldStr) return false;
  const newMs = parseAutoLogTimestampMs(newTs);
  const oldMs = parseAutoLogTimestampMs(oldTs);
  if (newMs !== null && oldMs !== null) {
    return newMs > oldMs;
  }
  return newStr !== oldStr;
}
