import { redactBelowOperatingProfitForRestrictedUser } from "./corpTaxCalcHelper.js";

export const DEFAULT_STALE_PUSH_DAYS = 10;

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

  if (period && period.metadata && period.metadata.directCostOverridden === true) {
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

  if (ov.overridden) {
    return {
      targetDirectCosts: ov.amount,
      isOverridden: true,
      baseTargetDirectCosts: baseTarget,
    };
  }
  return {
    targetDirectCosts: baseTarget,
    isOverridden: false,
    baseTargetDirectCosts: baseTarget,
  };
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

  if (period && period.metadata && period.metadata.revenueOverridden === true) {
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
  const s = String(v).trim();
  if (s.toLowerCase() === "undefined" || s.toLowerCase() === "null") return "";
  let normalized = s.replace(/[^\d.,-]/g, "").trim();
  if (!normalized) return "";
  if (thousandsSeparator === ".") {
    // European formatting: dots separate thousands, comma marks decimal
    normalized = normalized.replace(/\./g, "").replace(",", ".");
  } else {
    normalized = normalized.replace(/,/g, "");
  }
  const clean = normalized.replace(/[^\d.-]/g, "").trim();
  return isNaN(Number(clean)) || clean === "" ? "" : clean;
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
export function groupInvoicesForDisplay(invoices) {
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
        const amt = parseFloat(stripCurrency(item.amount)) || 0;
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
export function groupExpensesForDisplay(expenses) {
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
        const amt = parseFloat(stripCurrency(item.amount)) || 0;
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
export function groupSlotItemsForDisplay(items, type = "invoice") {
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
      let balanceTranche = null;

      let totalAmount = 0;
      let receivedAmount = 0;
      let balanceAmount = 0;

      group.forEach((g) => {
        const s = g.slot || {};
        const amt = parseFloat(stripCurrency(s.amount)) || 0;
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
  const s = String(accountingTool || "").toLowerCase().trim();
  if (s.includes("xero") || s.includes("quickbooks") || s.includes("qb")) return true;
  if (integrations?.xero?.connected || integrations?.quickbooks?.connected) return true;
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

export const INFO_ALERT_TYPE_ORDER = [
  "invoiceStaleUnsentChanges",
  "retainerInvoicesCreated",
  "retainerInvoicesDeleted",
  "expenseUnreconGaps",
  "expenseAdded",
  "crmCopiedConfChecked",
  "crmCopiedConfUnchecked",
  "crmCopiedConfDelete",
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
]);

export const ADMIN_ONLY_ALERT_TYPES = new Set([
  ...ADMIN_ONLY_FLAG_KEYS,
  ...ADMIN_ONLY_PROACTIVE_TYPES,
]);

export function stripRowInfo(text) {
  if (!text || typeof text !== "string") return text;
  return text
    // Strip parenthesized combined row/slot/cell references: (Row 362, slot 1), (slot 1, Row 362), (Sheet Row 362, Slot 1), (Row 14, Cell D14), (Confirmed row 12, expense slot3)
    .replace(/\s*\(\s*(?:Confirmed|Pipeline|Outgoings)?\s*(?:sheet\s+|tab\s+)?rows?\s+\d+(?:\s*[-–—]\s*\d+)?(?:,\s*(?:(?:(?:exp(?:ense)?|inv(?:oice)?)\s*)?slots?\s*\d+|cells?\s+[A-Z]{1,3}\d+|cols?\s+[A-Z]{1,3}))?\s*\)/gi, "")
    .replace(/\s*\(\s*(?:(?:exp(?:ense)?|inv(?:oice)?)\s*)?slots?\s*\d+,\s*(?:Confirmed|Pipeline|Outgoings)?\s*(?:sheet\s+|tab\s+)?rows?\s+\d+\s*\)/gi, "")
    // Strip parenthesized row with description: (Row 42 — Hosting) -> (Hosting)
    .replace(/\(\s*(?:Confirmed|Pipeline|Outgoings)?\s*(?:sheet\s+|tab\s+)?rows?\s+\d+\s*[-–—:]\s*/gi, "(")
    // Strip standalone parenthesized slot, row, or cell: (slot 1), (Slot3), (ExpSlot1), (Row 362), (Confirmed row 14), (Cell D14)
    .replace(/\s*\(\s*(?:(?:exp(?:ense)?|inv(?:oice)?)\s*)?slots?\s*\d+\s*\)/gi, "")
    .replace(/\s*\(\s*cells?\s+[A-Z]{1,3}\d+\s*\)/gi, "")
    .replace(/\s*\(\s*(?:Confirmed|Pipeline|Outgoings)?\s*(?:sheet\s+|tab\s+)?rows?\s+\d+(?:\s*[-–—]\s*\d+)?\s*\)/gi, "")
    .replace(/\(\s*(?:sheet\s+)?rows?\s+\d+,\s*/gi, "(")
    .replace(/\(\s*(?:Confirmed|Pipeline|Outgoings)?\s*(?:sheet\s+|tab\s+)?rows?\s+\d+,\s*/gi, "(")
    // Strip inline Row / Slot / Cell references: "slot 1", "Slot3", "ExpSlot1", "Row 362,", "Cell D14"
    .replace(/\b(?:Confirmed|Pipeline|Outgoings)?\s*(?:Sheet\s+|Tab\s+)?Row\s+\d+\s*\((?:parent|child)\)\s*:?\s*/gi, "")
    .replace(/\b(?:Confirmed|Pipeline|Outgoings)?\s*(?:Sheet\s+|Tab\s+)?Row\s+\d+,\s*/gi, "")
    .replace(/\b(Confirmed|Pipeline|Outgoings)\s+(?:sheet\s+|tab\s+)?rows?\s+\d+\b/gi, "$1")
    .replace(/\bchild\s+rows?\s+\d+\b/gi, "child entry")
    .replace(/\bchild\s+rows?\b/gi, "child entries")
    .replace(/\bparent\s+rows?\b/gi, "parent job")
    .replace(/\s*-\s*(?:sheet\s+)?rows?\s+\d+:\s*/gi, ": ")
    .replace(/\b(?:sheet\s+)?rows?\s+\d+:\s*/gi, "")
    .replace(/\b(?:in|into|on|at)\s+cells?\s+[A-Z]{1,3}\d+(?:\s*,\s*[A-Z]{1,3}\d+)*\b/gi, "")
    .replace(/,\s*cells?\s+[A-Z]{1,3}\d+\b/gi, "")
    .replace(/\bcells?\s+[A-Z]{1,3}\d+\b/gi, "")
    .replace(/\b(?:in|into|on|at)\s+(?:(?:exp(?:ense)?|inv(?:oice)?)\s*)?slots?\s*\d+\b/gi, "")
    .replace(/\b(?:in|into|on|at)\s+(?:sheet\s+)?rows?\s+\d+\b/gi, "")
    .replace(/\s*-\s*(?:sheet\s+)?rows?\s+\d+\b/gi, "")
    .replace(/\b(?:sheet\s+)?rows?\s+\d+\b/gi, "this entry")
    .replace(/\b(?:(?:exp(?:ense)?|inv(?:oice)?)\s*)?slots?\s*\d+\b/gi, "")
    .replace(/\bslot\s+amount\b/gi, "expected amount")
    .replace(/\b(?:invoice|expense)\s+slots?\b/gi, "entry")
    .replace(/\bslots?\b/gi, "entries")
    .replace(/\bmulti-row\b/gi, "recurring")
    .replace(/\bnew\s+row\b/gi, "new entry")
    .replace(/\bempty\s+slots?\b/gi, "unbilled entries")
    .replace(/Mismatched rows:/gi, "Mismatched entries:")
    // Replace internal tab / sheet terminology with Pulse domain terms
    .replace(/\bConfirmed\s+(?:tab|sheet)\b/gi, "Confirmed jobs")
    .replace(/\bPipeline\s+(?:tab|sheet)\b/gi, "Pipeline jobs")
    .replace(/\bOutgoings\s+(?:tab|sheet)\b/gi, "Outgoings")
    .replace(/\bBudget\s+(?:tab|sheet)\b/gi, "Budget")
    .replace(/\bNBtoFind\s+(?:tab|sheet)\b/gi, "NB to Find")
    .replace(/\bPerformance\s+(?:tab|sheet)\b/gi, "Performance")
    .replace(/\bDashboard\s+(?:tab|sheet)\b/gi, "Dashboard")
    .replace(/\bCash\s+(?:tab|sheet)\b/gi, "Cashflow")
    .replace(/\b(?:in|on)\s+the\s+(?:live\s+)?(?:client\s+|master\s+)?(?:spreadsheet|sheet)\b/gi, "in Pulse")
    .replace(/\bfrom\s+the\s+(?:live\s+)?(?:client\s+|master\s+)?(?:spreadsheet|sheet)\b/gi, "from Pulse")
    .replace(/\b(?:in|on)\s+(?:the\s+)?sheet\b/gi, "in Pulse")
    .replace(/\b(?:client|master)\s+(?:spreadsheet|sheet)\b/gi, "Pulse")
    .replace(/\bspreadsheet\b/gi, "Pulse")
    // Clean up trailing/dangling prepositions or punctuation: e.g. "Place in Job - Name - " -> "Place in Job - Name"
    .replace(/\s*-\s*-\s*/g, " - ")
    .replace(/\s*,\s*,/g, ",")
    .replace(/,\s*-\s*/g, " - ")
    .replace(/\b(?:on|in|at)\s*$/gi, "")
    .replace(/\b(?:on|in|at)\s+([.,;:!?])/gi, "$1")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/\(\s*\)/g, "")
    .trim();
}

export function cleanUserFacingText(text) {
  return stripRowInfo(text);
}

/**
 * Sanitizes any internal spreadsheet/tab/cell terminology from dynamic text before displaying to non-admin users (Rule 13).
 */
export function sanitizeSpreadsheetTerms(text) {
  if (!text || typeof text !== "string") return text || "";
  return stripRowInfo(text)
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.iam\.gserviceaccount\.com/gi, "system service")
    .replace(/\bMaster\s+Sheet\s+bridge\b/gi, "Pulse data sync")
    .replace(/\bstatic\s+(?:spreadsheet|sheet|workbook)s?\b/gi, "cloud snapshot")
    .replace(/\b(?:Master|Client|Recon|Backup)\s+(?:spreadsheet|sheet|workbook|tab)s?\b/gi, "Pulse")
    .replace(/\b(?:Confirmed|Pipeline|Outgoings|Salaries|Performance|Dashboard|Budget|Cash|Delivered|Monthly|Calcs|ErrorCheck)\s+(?:tab|sheet)s?\b/gi, (m) =>
      m.replace(/\s+(?:tab|sheet)s?$/i, "")
    )
    .replace(/\bNBtoFind(?:\s+(?:tab|sheet))?\b/gi, "NB to Find")
    .replace(/\bStarterPL(?:\s+(?:tab|sheet))?\b/gi, "Opening P&L")
    .replace(/\b(?:KeyInfo|PLComp|InvComp|DirComp|CRMComp|TimeComp|DataFromCRM|CRMList|DataChgAlert|AutoUpdates|OutgNotes|ConfCalcs|PipeCalcs|AppData|PLAdds|Year0Data|GPbyPL|RevenueConf|RevenuePipe|InvoicesSent|CashIncomingConf|CashIncomingPipe|ContrPayments|DataFromTime|ProjectsFromTime|InvFromApp|InvAppList|InvDashList|JnlsFromApp|JnlAppList|DirDashList|PLFromApp|Year0PLFromApp|RevComp|MgmtRep|StarterInv|GasExecLogs|AutoLog)(?:!\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d*)?)?\b/g, "Pulse configuration")
    .replace(/\b(?:master_sheet_grids|pulse_client_tab_blueprints|pulse_master_sync_configs|pulse_recon_configs|pulse_financial_configs)\b/g, "Pulse data store")
    .replace(/!\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d*)?/g, "")
    .replace(/\bStale UNRECON-GAP expense(?:s)?\b/gi, "Stale placeholder expenses")
    .replace(/\bUNRECON-GAP\b/gi, "unreconciled balance")
    .replace(/\bIMPORTRANGE\b/gi, "data link")
    .replace(/\b(?:spreadsheet|workbook)s?\b/gi, "Pulse")
    .replace(/\s{2,}/g, " ")
    .trim();
}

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
    delete copy.reconId;
    if (copy.clientId && !HELPER_UUID_REGEX.test(String(copy.clientId).trim())) {
      if (copy.pulseClientId) copy.clientId = copy.pulseClientId;
      else delete copy.clientId;
    }
    for (const k of ["heading", "detail", "message"]) {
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

  if (!normalized) {
    const fallbackLabel = isXero || isQb ? "Bill" : "";
    return {
      raw: "",
      normalized: "",
      label: fallbackLabel,
      badgeLabel: "",
      isNonBill: false,
      isBill: isXero || isQb,
      whereToFindHint: "",
    };
  }

  if (normalized === "ACCPAY" || normalized === "BILL") {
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
    "crmCopiedConfChecked": "CRM copied to conf box checked",
    "crmCopiedConfUnchecked": "CRM copied to conf box UNchecked",
    "crmCopiedConfDelete": "CRM copied to conf box DELETE",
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
  if (!trimmed) return val;
  // If it's a valid finite number, it is safe (e.g. "-500", "+25.5")
  if (!isNaN(Number(trimmed))) return val;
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
          : "Pipeline project promoted to confirmed jobs (copied box checked)."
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
          highlight: "Pipeline project promoted to Confirmed jobs (Copied box checked)."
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
        highlight: "Copied status reverted back from Yes to No by CRM source."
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
        highlight: "Copied status changed from Yes to No on pipeline job."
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
        highlight: "Pipeline job auto-removed because deal is no longer in CRM."
      };
    }
    const mId = clean.match(/(?:\[Confirmed\]\s*Deleted Job(?:\s*\(Missing from CRM\))?:|Deleted Confirmed Job:)\s*(?:Row\s*(\d+),\s*)?(?:([^|\n]+?)\s*\|\s*)?(.+?)\s*\(ID:\s*([^)]+)\)/i);
    if (mId) {
      const hasPipe = Boolean(mId[2]);
      const isMissingFromCrm = /\(Missing from CRM\)/i.test(clean);
      return {
        tab: "Confirmed",
        confirmedRow: mId[1] ? parseInt(mId[1], 10) : null,
        client: (hasPipe ? mId[2] : mId[3]).trim(),
        job: hasPipe ? mId[3].trim() : "",
        projectCode: mId[4] ? mId[4].trim() : "",
        highlight: isMissingFromCrm
          ? "Confirmed job auto-removed because deal is no longer in CRM."
          : "Confirmed job removed because CRM deal was deleted or moved."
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
        highlight: "Confirmed job removed because CRM deal was deleted or moved."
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
    crmCopiedConfChecked: "Pipeline project promoted to Confirmed jobs (Copied box checked).",
    crmCopiedConfUnchecked: "Copied status reverted back from Yes to No by CRM source.",
    crmCopiedConfDelete: "Confirmed job removed because CRM deal was deleted or moved.",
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
      const effCase = m.possibleMatchCase || (
        m.possibleMatchInvoiceNo
          ? ((m.possibleMatchAmount && m.revenue && Math.abs(parseFloat(m.possibleMatchAmount || 0) - parseFloat(m.revenue || 0)) > 0.01) ? "changed" : (m.possibleMatchStatus && !["sent", "paid"].includes(String(m.possibleMatchStatus).toLowerCase()) ? "draft" : "matches"))
          : ""
      );
      if (effCase === "draft") return "Draft retainer invoice found but not yet sent";
      if (effCase === "changed") return "Expected retainer invoice not found at current retainer amount";
      return "Expected recurring retainer invoice has not been sent";
    }
    case "uninvoiced_new_job":
      return "Job started over a month ago with no invoices sent";
    case "uninvoiced_revenue":
      return "Completed job has uninvoiced revenue remaining";
    case "unreceived_expenses":
      if (m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) {
        const pLbl = m.periodLabel || alert.periodLabel || "";
        return pLbl
          ? `Completed retainer billing period (${pLbl}) has unreceived direct cost budget remaining`
          : "Completed retainer billing period has unreceived direct cost budget remaining";
      }
      return "Completed job has unreceived direct cost budget remaining";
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
    case "retainer_schedule_anomaly":
      return alert.heading || m.heading || "Retainer billing schedule anomaly";
    case "sheet_bridge_retainer_edit":
      return "Direct sheet edit on retainer invoice";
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
 * Escapes leading spreadsheet formula prefixes inside CSV cell values.
 */
export function sanitizeCsvCell(raw) {
  const str = String(raw);
  const trimmed = str.trimStart();
  if (!trimmed) return str;
  const first = trimmed[0];
  if (first === "=" || first === "+" || first === "@" || first === "\t" || first === "\r") {
    return `'${str}`;
  }
  if (first === "-" && !/^-[£$€]?[\d,]+(?:\.\d+)?%?$/.test(trimmed)) {
    return `'${str}`;
  }
  return str;
}

/**
 * Triggers an authenticated browser download of tabular CSV data.
 * Accepts either a pre-formatted CSV string or a 2D array of rows.
 */
export function downloadCsv(filename, content) {
  let csvText = "";
  if (Array.isArray(content)) {
    csvText = content
      .map((row) =>
        (row || [])
          .map((val) => {
            if (val === null || val === undefined) return '""';
            const str = sanitizeCsvCell(val);
            return `"${str.replace(/"/g, '""')}"`;
          })
          .join(",")
      )
      .join("\r\n");
  } else {
    csvText = String(content || "");
  }

  // Prepend UTF-8 BOM so Excel / Windows correctly identifies UTF-8 and displays currency symbols like £ without Â
  const blob = new Blob(["\uFEFF" + csvText], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.setAttribute("href", url);
  link.setAttribute("download", filename.endsWith(".csv") ? filename : `${filename}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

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
export function validateDateRange(startVal, endVal, { allowNoEndDate = false, requireStart = false, requireEnd = false } = {}) {
  const startEmpty = startVal === undefined || startVal === null || String(startVal).trim() === "";
  const endIsSentinel = isNoEndDateSentinel(endVal);
  const endEmpty = endVal === undefined || endVal === null || String(endVal).trim() === "";

  if (requireStart && startEmpty) {
    return { valid: false, error: "Please enter a valid start date." };
  }
  if (!startEmpty && !isValidDateInputValue(startVal, { allowEmpty: false })) {
    return { valid: false, error: "Please enter a valid start date." };
  }

  if (!allowNoEndDate && !endIsSentinel) {
    if (requireEnd && endEmpty) {
      return { valid: false, error: "Please enter a valid end date." };
    }
    if (!endEmpty && !isValidDateInputValue(endVal, { allowEmpty: false })) {
      return { valid: false, error: "Please enter a valid end date." };
    }
  }

  if (!startEmpty && !endEmpty && !allowNoEndDate && !endIsSentinel) {
    const startDate = parseSheetDate(startVal);
    const endDate = parseSheetDate(endVal);
    if (startDate && endDate && endDate.getTime() < startDate.getTime()) {
      return { valid: false, error: "End date cannot be earlier than start date." };
    }
  }

  return { valid: true };
}

/**
 * Parses any date format (ISO YYYY-MM-DD, d-Mmm-yy, DD/MM/YYYY, etc.) into a Date object.
 */
export function parseSheetDate(dStr) {
  if (dStr === null || dStr === undefined || dStr === "") return null;
  if (dStr instanceof Date) {
    if (isNaN(dStr.getTime())) return null;
    const yr = dStr.getFullYear();
    return yr >= MIN_VALID_DATE_YEAR && yr <= MAX_VALID_DATE_YEAR ? dStr : null;
  }

  // 0. Google Sheets / Excel numeric serial date (e.g. 46326 for 31-Oct-2026)
  if (typeof dStr === "number" && Number.isFinite(dStr) && dStr > 20000 && dStr < 90000) {
    const utc = new Date(Math.round((dStr - 25569) * 86400 * 1000));
    return buildValidatedDate_(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
  }

  const s = String(dStr).trim();
  if (!s || s === "-" || s === "(blank)") return null;

  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const num = parseFloat(s);
    if (num > 20000 && num < 90000) {
      const utc = new Date(Math.round((num - 25569) * 86400 * 1000));
      return buildValidatedDate_(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
    }
  }

  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

  // 1. ISO format: YYYY-MM-DD (optionally with timestamp e.g. 2026-11-05T00:00:00.000Z)
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/);
  if (isoMatch) {
    const yr = parseInt(isoMatch[1], 10);
    const mIdx = parseInt(isoMatch[2], 10) - 1;
    const day = parseInt(isoMatch[3], 10);
    return buildValidatedDate_(yr, mIdx, day);
  }

  // 1b. Xero JSON date format: /Date(1763164800000+0000)/
  const xeroMatch = s.match(/^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/);
  if (xeroMatch) {
    const ms = parseInt(xeroMatch[1], 10);
    if (Number.isFinite(ms)) {
      const utc = new Date(ms);
      if (!isNaN(utc.getTime())) {
        return buildValidatedDate_(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
      }
    }
  }

  // 2. DD-Mon-YY or DD-Mon-YYYY (e.g. 15-Oct-26 or 1-Jan-2025)
  const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (m) {
    const mIdx = months[m[2].toLowerCase()];
    if (mIdx !== undefined) {
      let yr = parseInt(m[3], 10);
      if (yr < 100) yr += (yr <= 69 ? 2000 : 1900);
      else if (m[3].length !== 4) return null;
      return buildValidatedDate_(yr, mIdx, parseInt(m[1], 10));
    }
  }

  // 3. Mon-YY or Mon-YYYY
  const myMatch = s.match(/^([A-Za-z]{3})[-/\s](\d{2,4})$/);
  if (myMatch) {
    const mIdx = months[myMatch[1].toLowerCase()];
    if (mIdx !== undefined) {
      let yr = parseInt(myMatch[2], 10);
      if (yr < 100) yr += (yr <= 69 ? 2000 : 1900);
      else if (myMatch[2].length !== 4) return null;
      return buildValidatedDate_(yr, mIdx, 1);
    }
  }

  // 4. DD/MM/YYYY, DD-MM-YYYY, or DD.MM.YYYY
  const slashMatch = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (slashMatch) {
    let yr = parseInt(slashMatch[3], 10);
    if (yr < 100) yr += (yr <= 69 ? 2000 : 1900);
    else if (slashMatch[3].length !== 4) return null;
    return buildValidatedDate_(yr, parseInt(slashMatch[2], 10) - 1, parseInt(slashMatch[1], 10));
  }

  // Prevent pure integer strings from being parsed by V8 as a year (e.g. new Date("46326") -> 1-Jan-46326)
  if (/^\d+$/.test(s)) return null;

  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  const yr = d.getFullYear();
  return yr >= MIN_VALID_DATE_YEAR && yr <= MAX_VALID_DATE_YEAR ? d : null;
}

/**
 * Converts any date representation to ISO "YYYY-MM-DD" for calendar inputs.
 */
export function toInputDateFormat(dStr) {
  if (!dStr) return "";
  const d = parseSheetDate(dStr);
  if (!d) return "";
  const y = d.getFullYear();
  if (y < MIN_VALID_DATE_YEAR || y > MAX_VALID_DATE_YEAR) return "";
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${String(y).padStart(4, "0")}-${m}-${day}`;
}

/**
 * Converts any date representation to "d-Mmm-yy" (e.g. "1-Jan-25", "15-Oct-26").
 */
export function toSheetDateFormat(dStr) {
  if (!dStr) return "";
  const d = parseSheetDate(dStr);
  if (!d) {
    const raw = String(dStr).trim();
    return sanitizeFormulaInput(raw);
  }
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const day = d.getDate();
  const mmm = months[d.getMonth()];
  const yy = String(d.getFullYear()).slice(-2);
  return `${day}-${mmm}-${yy}`;
}

/**
 * Calculates payment date given a base date string and number of days to pay.
 * Returns formatted date as "d-Mmm-yy" (e.g. "24-Nov-26") or null if invalid.
 */
export function calculatePaymentDate(baseDateStr, daysToPay) {
  if (!baseDateStr && baseDateStr !== 0) return null;
  const d = parseSheetDate(baseDateStr);
  if (!d || isNaN(d.getTime())) return null;
  const days = parseInt(daysToPay, 10);
  if (isNaN(days)) return null;
  const target = new Date(d.getTime());
  target.setDate(target.getDate() + days);
  return toSheetDateFormat(target);
}

/**
 * Generates an incremented job name for duplicated jobs.
 * E.g.:
 * - "Website Redesign" -> "Website Redesign 2"
 * - "Website Redesign 2" -> "Website Redesign 3"
 * - "Website Redesign (2)" -> "Website Redesign 3"
 */
export function generateDuplicateJobName(jobName) {
  const trimmed = (jobName || "").trim();
  if (!trimmed) return "New job 2";

  // Check if ends with a space and a number: e.g. "Acme Project 2" -> "Acme Project 3"
  const spaceNumMatch = trimmed.match(/^(.*?)\s+(\d+)$/);
  if (spaceNumMatch) {
    const prefix = spaceNumMatch[1];
    const num = parseInt(spaceNumMatch[2], 10);
    return `${prefix} ${num + 1}`;
  }

  // Check if ends with "(number)": e.g. "Acme Project (2)" -> "Acme Project 3"
  const parenNumMatch = trimmed.match(/^(.*?)\s*\((\d+)\)$/);
  if (parenNumMatch) {
    const prefix = parenNumMatch[1];
    const num = parseInt(parenNumMatch[2], 10);
    return `${prefix} ${num + 1}`;
  }

  return `${trimmed} 2`;
}

/**
 * Generates a renewal job name with "(Mmm yyyy-)" appended or replacing an existing date appendage.
 * E.g.:
 * - "SEO Retainer (Jan 2025-)" -> "SEO Retainer (Jan 2026-)"
 * - "SEO Retainer (Jan 25-)" -> "SEO Retainer (Jan 2026-)"
 * - "SEO Retainer (Jan 25-Dec 25)" -> "SEO Retainer (Jan 2026-)"
 * - "SEO Retainer" -> "SEO Retainer (Jan 2026-)"
 */
export function generateRenewalJobName(jobName, renewalStartDate) {
  const baseName = (jobName || "").trim() || "Retainer";
  const d = renewalStartDate instanceof Date ? renewalStartDate : parseSheetDate(renewalStartDate);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mmm = d && !isNaN(d.getTime()) ? months[d.getMonth()] : months[new Date().getMonth()];
  const yyyy = d && !isNaN(d.getTime()) ? d.getFullYear() : new Date().getFullYear();
  const renewalTag = `(${mmm} ${yyyy}-)`;

  // Match existing date appendages:
  // e.g. (Jan 2025-), (Jan 25-), (Jan 25 - Dec 25), (Jan 25-Dec 25), (Jan 2025 - Dec 2025), (January 2025-), (Jan 2025 to Dec 2025)
  const dateAppendageRegex = /\s*\((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[-/\s]*\d{2,4}(?:[-/\s]*(?:to|-|–)?[-/\s]*(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[-/\s]*\d{2,4})?)?[-/\s]*\)\s*$/i;

  if (dateAppendageRegex.test(baseName)) {
    return baseName.replace(dateAppendageRegex, ` ${renewalTag}`);
  }
  return `${baseName} ${renewalTag}`;
}

/**
 * Calculates start and end dates for a pipeline contract renewal.
 * - Start date: The day after the origin job ends.
 * - End date: Based on the duration of the origin job.
 * Returns null if origin has no end date or is a sentinel value.
 */
export function calculateRenewalDates(startDateStr, endDateStr) {
  if (!endDateStr || isNoEndDateSentinel(endDateStr)) {
    return null;
  }
  const dEnd = parseSheetDate(endDateStr);
  if (!dEnd || isNaN(dEnd.getTime())) return null;

  // Start date of renewal is the day after the origin job ends
  const renewalStartDate = new Date(dEnd.getFullYear(), dEnd.getMonth(), dEnd.getDate() + 1);

  // Calculate duration of the origin job
  let durationMonths = 12;
  const dStart = parseSheetDate(startDateStr);
  if (dStart && !isNaN(dStart.getTime()) && dEnd >= dStart) {
    const yearDiff = dEnd.getFullYear() - dStart.getFullYear();
    const monthDiff = dEnd.getMonth() - dStart.getMonth();
    const dayDiff = dEnd.getDate() - dStart.getDate();
    const rawMonths = yearDiff * 12 + monthDiff + (dayDiff >= 20 ? 1 : 0);
    if (rawMonths > 0) {
      durationMonths = rawMonths;
    }
  }

  // End date is renewalStartDate + durationMonths - 1 day
  const targetMonth = renewalStartDate.getMonth() + durationMonths;
  const targetYear = renewalStartDate.getFullYear() + Math.floor(targetMonth / 12);
  const normalizedMonth = ((targetMonth % 12) + 12) % 12;
  const maxDays = new Date(targetYear, normalizedMonth + 1, 0).getDate();
  const nextStart = new Date(targetYear, normalizedMonth, Math.min(renewalStartDate.getDate(), maxDays));
  const renewalEndDate = new Date(nextStart.getFullYear(), nextStart.getMonth(), nextStart.getDate() - 1);

  return {
    startDateISO: toInputDateFormat(renewalStartDate),
    endDateISO: toInputDateFormat(renewalEndDate),
    startDateSheet: toSheetDateFormat(renewalStartDate),
    endDateSheet: toSheetDateFormat(renewalEndDate),
    durationMonths,
    renewalStartDate,
    renewalEndDate,
  };
}

/**
 * Validates and normalizes inherited placeholder forecasting settings passed from
 * Duplicate / Add renewal flows into job creation APIs.
 */
export function sanitizeInheritedPlaceholderDefaults(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};

  const vatNorm = String(raw.directCostVat ?? "").trim().toLowerCase();
  if (vatNorm === "yes") out.directCostVat = "Yes";
  else if (vatNorm === "no") out.directCostVat = "No";

  const parseClampedInt = (val, min, max) => {
    if (val === null || val === undefined || val === "") return null;
    const n = parseInt(String(val).trim(), 10);
    if (!Number.isFinite(n) || n < min || n > max) return null;
    return n;
  };

  const invSendDay = parseClampedInt(raw.invoiceSendDay, 1, 31);
  if (invSendDay !== null) out.invoiceSendDay = invSendDay;

  const invDays = parseClampedInt(raw.invoiceDaysToPay, 0, 365);
  if (invDays !== null) out.invoiceDaysToPay = invDays;

  const expRecDay = parseClampedInt(raw.expenseRecDay, 1, 31);
  if (expRecDay !== null) out.expenseRecDay = expRecDay;

  const expDays = parseClampedInt(raw.expenseDaysToPay, 0, 365);
  if (expDays !== null) out.expenseDaysToPay = expDays;

  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Extracts placeholder forecasting defaults (direct cost VAT, invoice/expense day-of-month,
 * and payment terms) from an existing Portal or PMA job so Duplicate / Add renewal
 * preserves the source job's setup.
 */
export function extractCopiedJobPlaceholderDefaults(sourceJob) {
  if (!sourceJob || typeof sourceJob !== "object") return null;

  const rawInvs = [];
  const rawExps = [];

  if (Array.isArray(sourceJob.invoices)) {
    rawInvs.push(...sourceJob.invoices);
  }
  if (Array.isArray(sourceJob.invoiceSlots)) {
    rawInvs.push(...sourceJob.invoiceSlots);
  }
  if (Array.isArray(sourceJob.directExpenses)) {
    rawExps.push(...sourceJob.directExpenses);
  }
  if (Array.isArray(sourceJob.expenseSlots)) {
    rawExps.push(...sourceJob.expenseSlots);
  }
  const collectRowSlots = (rows) => {
    for (const r of rows || []) {
      if (Array.isArray(r?.invoiceSlots)) rawInvs.push(...r.invoiceSlots);
      if (Array.isArray(r?.invoices)) rawInvs.push(...r.invoices);
      if (Array.isArray(r?.expenseSlots)) rawExps.push(...r.expenseSlots);
      if (Array.isArray(r?.directExpenses)) rawExps.push(...r.directExpenses);
    }
  };
  collectRowSlots(sourceJob.rows);
  collectRowSlots(sourceJob.varSeriesMonths);

  const nonEmptyInvs = rawInvs.filter(
    (inv) =>
      inv &&
      ((inv.ref && String(inv.ref).trim() !== "") ||
        (inv.sendDate && String(inv.sendDate).trim() !== "") ||
        (inv.sentDate && String(inv.sentDate).trim() !== "") ||
        (inv.amount !== undefined && inv.amount !== "" && Number(String(inv.amount).replace(/[£$€,\s]/g, "")) > 0))
  );
  // Prefer placeholder invoices (most representative of recurring forecast template), fallback to any
  const orderedInvs = [
    ...nonEmptyInvs.filter((inv) => isPlaceholderInvoice(inv.ref, inv.status)),
    ...nonEmptyInvs.filter((inv) => !isPlaceholderInvoice(inv.ref, inv.status)),
  ];

  let invoiceSendDay = null;
  let invoiceDaysToPay = null;
  for (const inv of orderedInvs) {
    if (invoiceSendDay === null) {
      const sd = parseSheetDate(inv.sendDate || inv.sentDate);
      if (sd instanceof Date && !Number.isNaN(sd.getTime())) {
        invoiceSendDay = sd.getDate();
      }
    }
    if (invoiceDaysToPay === null) {
      const rawDays = inv.days ?? inv.daysToPay;
      if (rawDays !== undefined && rawDays !== null && String(rawDays).trim() !== "") {
        const parsed = parseInt(String(rawDays).replace(/[^\d-]/g, ""), 10);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 365) {
          invoiceDaysToPay = parsed;
        }
      }
    }
    if (invoiceSendDay !== null && invoiceDaysToPay !== null) break;
  }

  const nonEmptyExps = rawExps.filter(
    (exp) =>
      exp &&
      ((exp.appId && String(exp.appId).trim() !== "") ||
        (exp.transactionId && String(exp.transactionId).trim() !== "") ||
        (exp.desc && String(exp.desc).trim() !== "") ||
        (exp.description && String(exp.description).trim() !== "") ||
        (exp.recDate && String(exp.recDate).trim() !== "") ||
        (exp.date && String(exp.date).trim() !== "") ||
        (exp.vat && String(exp.vat).trim() !== "") ||
        (exp.vat_applicable && String(exp.vat_applicable).trim() !== "") ||
        (exp.amount !== undefined && exp.amount !== "" && Number(String(exp.amount).replace(/[£$€,\s]/g, "")) > 0))
  );
  const orderedExps = [
    ...nonEmptyExps.filter((exp) =>
      isPlaceholderExpense(exp.appId || exp.transactionId, exp.desc || exp.description, exp.status)
    ),
    ...nonEmptyExps.filter(
      (exp) => !isPlaceholderExpense(exp.appId || exp.transactionId, exp.desc || exp.description, exp.status)
    ),
  ];

  let directCostVat = "";
  let expenseRecDay = null;
  let expenseDaysToPay = null;
  for (const exp of orderedExps) {
    if (!directCostVat) {
      const v = String(exp.vat ?? exp.vat_applicable ?? "").trim().toLowerCase();
      if (v === "yes") directCostVat = "Yes";
      else if (v === "no") directCostVat = "No";
    }
    if (expenseRecDay === null) {
      const rd = parseSheetDate(exp.recDate || exp.date || exp.received_date);
      if (rd instanceof Date && !Number.isNaN(rd.getTime())) {
        expenseRecDay = rd.getDate();
      }
    }
    if (expenseDaysToPay === null) {
      const rawDays = exp.days ?? exp.daysToPay;
      if (rawDays !== undefined && rawDays !== null && String(rawDays).trim() !== "") {
        const parsed = parseInt(String(rawDays).replace(/[^\d-]/g, ""), 10);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 365) {
          expenseDaysToPay = parsed;
        }
      }
    }
    if (directCostVat && expenseRecDay !== null && expenseDaysToPay !== null) break;
  }

  return sanitizeInheritedPlaceholderDefaults({
    directCostVat,
    invoiceSendDay,
    invoiceDaysToPay,
    expenseRecDay,
    expenseDaysToPay,
  });
}

/**
 * Formats a human-readable recurrence summary for a Pipeline fixed retainer.
 * E.g. "Repeats monthly from Jun 27 to Sep 27 (4 months) · weighted by 75% likelihood".
 */
export function buildPipelineRetainerRecurrenceLabel({ startDate, endDate, noEndDate, likelihood } = {}) {
  const dStart = parseSheetDate(startDate);
  if (!(dStart instanceof Date) || Number.isNaN(dStart.getTime())) {
    return "Repeats monthly across the contract dates";
  }
  const monthsShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const fmtMmmYy = (d) => `${monthsShort[d.getMonth()]} ${String(d.getFullYear()).slice(-2)}`;

  const startLabel = fmtMmmYy(dStart);
  const isOngoing = Boolean(noEndDate || !endDate || isNoEndDateSentinel(endDate));
  const dEnd = !isOngoing ? parseSheetDate(endDate) : null;

  let baseText;
  if (isOngoing || !(dEnd instanceof Date) || Number.isNaN(dEnd.getTime())) {
    baseText = `Repeats monthly from ${startLabel} (ongoing)`;
  } else {
    const endLabel = fmtMmmYy(dEnd);
    const monthsCount = Math.max(1, computeInclusiveRetainerMonths(dStart, dEnd));
    baseText = `Repeats monthly from ${startLabel} to ${endLabel} (${monthsCount} ${monthsCount === 1 ? "month" : "months"})`;
  }

  const likStr = formatLikelihood(likelihood);
  const likNum = parseFloat(String(likStr || "").replace(/[%\s]/g, ""));
  if (likStr && Number.isFinite(likNum) && likNum >= 0 && likNum < 100) {
    return `${baseText} · weighted by ${likStr} likelihood`;
  }
  return baseText;
}

/**
 * Extracts target job or outgoings expense information for supported alert types:
 * - expenseUnreconGaps
 * - invoiceStaleUnsentChanges
 * - crmCopiedConfChecked
 * - uninvoiced_new_job
 * - uninvoiced_revenue
 * - unreceived_expenses
 * - revenue_mismatch
 * - direct_costs_mismatch
 * - stale_unrecon_gap
 */
function getAlertJobTargetInternal_(alertOrNa, isInfo = false, clientInfo = null) {
  if (!alertOrNa) return null;

  const m = alertOrNa.metadata || {};
  const cName = alertOrNa.clientName || clientInfo?.clientName || m.clientName || "";
  const cSheetId =
    alertOrNa.clientSheetId ||
    clientInfo?.clientSheetId ||
    clientInfo?.sheetId ||
    (alertOrNa.clientId && alertOrNa.clientId !== clientInfo?.masterSheetId ? alertOrNa.clientId : null) ||
    null;
  const effectiveClient = clientInfo
    ? { ...clientInfo, clientSheetId: cSheetId || clientInfo.clientSheetId }
    : (cName ? { clientName: cName, clientSheetId: cSheetId } : null);

  if (isInfo) {
    const flagType = alertOrNa.flagType;
    if (
      flagType !== "expenseUnreconGaps" &&
      flagType !== "invoiceStaleUnsentChanges" &&
      flagType !== "crmCopiedConfChecked"
    ) {
      return null;
    }
    const parsed = parseInfoAlertDetail(flagType, alertOrNa.flagDetail);

    if (flagType === "crmCopiedConfChecked") {
      const primaryResult =
        filterAnalysisResultsForAlert(alertOrNa.analysisResult?.results, alertOrNa.flagDetail)?.[0] || null;
      const confirmedRow = parsed?.confirmedRow || primaryResult?.confirmedRow || null;
      const pipelineRow = parsed?.pipelineRow || primaryResult?.pipelineRow || null;
      const jobName =
        parsed?.job ||
        (primaryResult?.jobName && primaryResult.jobName !== "-" ? primaryResult.jobName : "") ||
        "";
      const endClientName = parsed?.client || primaryResult?.clientName || "";
      const projectCode = parsed?.projectCode || primaryResult?.projectCode || "";

      if (!confirmedRow && !pipelineRow && !jobName && !endClientName && !projectCode) {
        return null;
      }

      const usePipelineFallback = Boolean(!confirmedRow && !jobName && !projectCode && pipelineRow);
      return {
        isOutgoings: false,
        client: effectiveClient,
        clientName: cName,
        clientSheetId: cSheetId,
        rowNum: usePipelineFallback ? pipelineRow : (confirmedRow || null),
        tabName: usePipelineFallback ? "Pipeline" : "Confirmed",
        jobName,
        endClientName,
        projectCode,
      };
    }

    if (!parsed) return null;

    if (flagType === "expenseUnreconGaps" && (parsed.tab === "Outgoings" || (!parsed.tab && (parsed.contractor || parsed.outgoingsRow)))) {
      return {
        isOutgoings: true,
        client: effectiveClient,
        clientName: cName,
        clientSheetId: cSheetId,
        contractor: parsed.contractor,
        month: parsed.month,
        rowNum: parsed.rowNum || parsed.outgoingsRow,
        amount: parsed.amount,
        recDate: parsed.recDate,
        payDate: parsed.payDate,
        changes: parsed.changes,
        rawText: parsed.rawText,
        appId: parsed.appId || "UNRECON-GAP"
      };
    }

    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum: parsed.confirmedRow || parsed.rowNum,
      tabName: "Confirmed",
      jobName: parsed.job,
      endClientName: parsed.client,
      projectCode: parsed.projectCode
    };
  }

  // Proactive alert
  const alertType = alertOrNa.alertType;

  if (alertType === "stale_unrecon_gap") {
    const parsedFromDetail = alertOrNa.detail ? parseStaleExpenseDetail(alertOrNa.detail) : null;
    return {
      isOutgoings: true,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      contractor: m.contractor || alertOrNa.contractor || parsedFromDetail?.contractor,
      cellCoord: m.cellCoord || alertOrNa.cellCoord,
      month: m.month || alertOrNa.month || parsedFromDetail?.month,
      amount: m.amount || alertOrNa.amount || parsedFromDetail?.amount,
      recDate: m.recDate || alertOrNa.recDate || parsedFromDetail?.recDate,
      payDate: m.payDate || alertOrNa.payDate || parsedFromDetail?.payDate,
      weeksAgo: m.weeksAgo || alertOrNa.weeksAgo,
      appId: m.appId || alertOrNa.appId || "UNRECON-GAP",
      description: m.description || alertOrNa.description,
      rowNum: m.rowNum || alertOrNa.rowNum || parsedFromDetail?.rowNum
    };
  }

  if (alertType === "retainer_invoice" || alertType === "retainer_shrink_blocked" || alertType === "retainer_schedule_anomaly" || alertType === "sheet_bridge_retainer_edit" || alertType === "duplicate_confirmed_job") {
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow || (alertOrNa.detail && alertOrNa.detail.match(/Row\s*(\d+)/i)?.[1]);
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum,
      tabName: "Confirmed",
      jobName: m.jobName || alertOrNa.jobName,
      endClientName: m.endClientName || alertOrNa.endClientName,
      projectCode: m.projectCode || alertOrNa.projectCode
    };
  }

  if (alertType === "uninvoiced_new_job" || alertType === "uninvoiced_revenue") {
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow || (alertOrNa.detail && alertOrNa.detail.match(/Row\s*(\d+)/i)?.[1]);
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum,
      tabName: "Confirmed",
      jobName: m.jobName || alertOrNa.jobName,
      endClientName: m.endClientName || alertOrNa.endClientName,
      projectCode: m.projectCode || alertOrNa.projectCode
    };
  }

  if (alertType === "unreceived_expenses") {
    const parsed = (!m.directCosts && !alertOrNa.directCosts && alertOrNa.detail) ? parseUnreceivedExpensesDetail(alertOrNa.detail) : {};
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow || parsed.confirmedRow || (alertOrNa.detail && alertOrNa.detail.match(/Row\s*(\d+)/i)?.[1]);
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum,
      tabName: "Confirmed",
      jobName: m.jobName || alertOrNa.jobName || parsed.jobName,
      endClientName: m.endClientName || alertOrNa.endClientName || parsed.endClientName,
      projectCode: m.projectCode || alertOrNa.projectCode || parsed.projectCode
    };
  }

  if (alertType === "revenue_mismatch") {
    const parsed = (!m.revenue && !alertOrNa.revenue && alertOrNa.detail) ? parseRevenueMismatchDetail(alertOrNa.detail) : {};
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow || parsed.confirmedRow || (alertOrNa.detail && alertOrNa.detail.match(/Row\s*(\d+)/i)?.[1]);
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum,
      tabName: "Confirmed",
      jobName: m.jobName || alertOrNa.jobName || parsed.jobName,
      endClientName: m.endClientName || alertOrNa.endClientName || parsed.endClientName,
      projectCode: m.projectCode || alertOrNa.projectCode || parsed.projectCode
    };
  }

  if (alertType === "direct_costs_mismatch") {
    const parsed = (!m.directCosts && !alertOrNa.directCosts && alertOrNa.detail) ? parseDirectCostsMismatchDetail(alertOrNa.detail) : {};
    const tabName = m.tab || alertOrNa.tab || parsed.tab || (alertOrNa.detail && /Pipeline\s+(?:tab|jobs)/i.test(alertOrNa.detail) ? "Pipeline" : "Confirmed");
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow || alertOrNa.sheetRow || parsed.rowNum || (alertOrNa.detail && alertOrNa.detail.match(/Row\s*(\d+)/i)?.[1]);
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum,
      tabName,
      jobName: m.jobName || alertOrNa.jobName || parsed.jobName,
      endClientName: m.endClientName || alertOrNa.endClientName || parsed.endClientName,
      projectCode: m.projectCode || alertOrNa.projectCode || parsed.projectCode
    };
  }

  if (alertType === "deleted_invoice") {
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow || (alertOrNa.detail && alertOrNa.detail.match(/row\s*(\d+)/i)?.[1]);
    const slotNum = m.slotNum || alertOrNa.slotNum || (alertOrNa.detail && alertOrNa.detail.match(/invoice slot\s*(\d+)/i)?.[1]);
    const invoiceRef = m.stableJobKey || alertOrNa.stableJobKey || m.invoiceRef || alertOrNa.invoiceRef || (alertOrNa.detail && alertOrNa.detail.match(/Invoice\s+([^\s(]+)/i)?.[1]);
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum: rowNum ? Number(rowNum) : null,
      tabName: "Confirmed",
      jobName: m.jobName || alertOrNa.jobName,
      endClientName: m.endClientName || alertOrNa.endClientName,
      projectCode: m.projectCode || alertOrNa.projectCode,
      slotNum: slotNum ? Number(slotNum) : null,
      invoiceRef: invoiceRef ? String(invoiceRef).trim() : "",
      amount: m.amount || alertOrNa.amount,
      sentDate: m.sentDate || alertOrNa.sentDate,
    };
  }

  if (alertType === "deleted_expense") {
    const endClientName = String(m.endClientName || alertOrNa.endClientName || "").trim();
    const jobName = String(m.jobName || alertOrNa.jobName || "").trim();
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow || (alertOrNa.detail && alertOrNa.detail.match(/row\s*(\d+)/i)?.[1]);
    const slotNum = m.slotNum || alertOrNa.slotNum || (alertOrNa.detail && alertOrNa.detail.match(/expense slot\s*(\d+)/i)?.[1]);
    const expRef = String(m.expRef || m.stableJobKey || alertOrNa.stableJobKey || (alertOrNa.detail && alertOrNa.detail.match(/Expense\s+([^\s(]+)/i)?.[1]) || "").trim();
    const isOutgoings = Boolean(m.isOutgoings || alertOrNa.isOutgoings || (!rowNum && endClientName.toLowerCase() === "outgoings"));

    if (isOutgoings) {
      return {
        isOutgoings: true,
        client: effectiveClient,
        clientName: cName,
        clientSheetId: cSheetId,
        contractor: jobName || endClientName,
        amount: m.amount || alertOrNa.amount,
        recDate: m.recDate || alertOrNa.recDate,
        appId: expRef,
        description: m.description || alertOrNa.description,
      };
    }

    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum: rowNum ? Number(rowNum) : null,
      tabName: "Confirmed",
      jobName,
      endClientName,
      projectCode: m.projectCode || alertOrNa.projectCode,
      slotNum: slotNum ? Number(slotNum) : null,
      expRef,
      description: m.description || alertOrNa.description,
      amount: m.amount || alertOrNa.amount,
      recDate: m.recDate || alertOrNa.recDate,
    };
  }

  if (alertType === "part_paid_balance") {
    const isExp = (m.itemType || alertOrNa.itemType) === "expense";
    if (isExp) {
      return {
        isOutgoings: true,
        client: effectiveClient,
        clientName: cName,
        clientSheetId: cSheetId,
        contractor: m.contractor || alertOrNa.contractor || m.endClientName || alertOrNa.endClientName,
        rowNum: m.rowNum || alertOrNa.rowNum,
        cellCoord: m.cellCoord || alertOrNa.cellCoord,
        amount: m.balanceAmount || alertOrNa.balanceAmount,
        recDate: m.recDate || alertOrNa.recDate,
        payDate: m.targetDate || alertOrNa.targetDate,
        appId: m.appId || alertOrNa.appId
      };
    }
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow;
    const slotNum = m.slot || alertOrNa.slot;
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum: rowNum ? Number(rowNum) : null,
      tabName: "Confirmed",
      jobName: m.jobName || alertOrNa.jobName,
      endClientName: m.endClientName || alertOrNa.endClientName,
      slotNum: slotNum ? Number(slotNum) : null,
      invoiceRef: m.ref || alertOrNa.ref,
      amount: m.balanceAmount || alertOrNa.balanceAmount,
      sentDate: m.sendDate || alertOrNa.sendDate,
    };
  }

  if (alertType === "crm_data_auto_corrected" || alertType === "crm_override_conflict" || alertType === "crm_override_superseded" || alertType === "crm_override_stale") {
    const projectCode = String(m.projectCode || alertOrNa.projectCode || "").trim();
    const jobName = String(m.jobName || alertOrNa.jobName || "").trim();
    const endClientName = String(m.endClientName || alertOrNa.endClientName || "").trim();
    if (alertType === "crm_data_auto_corrected") {
      const status = String(m.status || alertOrNa.status || "").trim();
      const existingValues = m.existingValues || alertOrNa.existingValues || null;
      if (status === "paused_closed_month" && !existingValues) return null;
    }
    if (!projectCode && !jobName) return null;
    const rawStage = String(m.tabName || m.stage || alertOrNa.stage || "").trim();
    const tabName = rawStage === "Pipeline" ? "Pipeline" : (rawStage === "Confirmed" ? "Confirmed" : (alertType === "crm_override_conflict" ? "Confirmed" : "Pipeline"));
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum: null,
      tabName,
      jobName,
      endClientName,
      projectCode,
    };
  }

  if (alertType === "commission_payable_on_payment") {
    const jobUuid = String(m.jobId || alertOrNa.jobId || m.jobUuid || alertOrNa.jobUuid || "").trim();
    const retainerSeriesId = String(m.retainerSeriesId || alertOrNa.retainerSeriesId || "").trim();
    const projectCode = String(m.projectCode || alertOrNa.projectCode || "").trim();
    const jobName = String(m.jobName || alertOrNa.jobName || "").trim();
    const endClientName = String(m.endClientName || alertOrNa.endClientName || "").trim();
    if (!jobUuid && !retainerSeriesId && !projectCode && !jobName) {
      return null;
    }
    const resolvedClientId =
      effectiveClient?.clientId ||
      alertOrNa.pulseClientId ||
      m.clientId ||
      alertOrNa.clientId ||
      "";
    return {
      isOutgoings: false,
      client: effectiveClient,
      ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum: null,
      tabName: "Confirmed",
      ...(jobUuid ? { jobUuid } : {}),
      ...(retainerSeriesId ? { retainerSeriesId } : {}),
      jobName,
      endClientName,
      projectCode,
    };
  }

  if (alertType === "crm_sync_blocked" || alertType === "crm_wipe") {
    return null;
  }

  // CRM Alerts
  const ft = alertOrNa.flagType || alertOrNa.alertType || alertOrNa.type || "";
  if (ft.startsWith("crm") || alertOrNa.type === "crm" || alertOrNa.sheetName === "CRMComp") {
    const isPipeline = ft.includes("Pipe") || alertOrNa.mode === "Pipeline";
    const tabName = isPipeline ? "Pipeline" : "Confirmed";
    const isDash = ft.includes("Dash");
    const cd = alertOrNa.data?.crmData || [];
    const sd = alertOrNa.data?.sheetData || [];
    const crmClient = isDash ? cd[0] : cd[1];
    const crmJob = isDash ? cd[1] : cd[2];
    const crmCode = isDash ? cd[2] : cd[0];
    const shtClient = isDash ? sd[1] : sd[0];
    const shtJob = isDash ? sd[2] : sd[1];
    const shtCode = isDash ? sd[0] : sd[2];
    const clientName = shtClient || crmClient || cName;
    const jobName = shtJob || crmJob;
    const projectCode = shtCode || crmCode;
    const rowNum = (!isDash && alertOrNa.rowNumber) ? Number(alertOrNa.rowNumber) : (alertOrNa.jobRow ? Number(alertOrNa.jobRow) : undefined);

    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName,
      clientSheetId: cSheetId,
      rowNum,
      tabName,
      jobName,
      endClientName: clientName,
      projectCode
    };
  }

  return null;
}

export function getAlertJobTarget(alertOrNa, isInfo = false, clientInfo = null) {
  if (!alertOrNa) return null;
  const target = getAlertJobTargetInternal_(alertOrNa, isInfo, clientInfo);
  if (!target) return null;
  target.sourceAlert = alertOrNa;
  return target;
}

const RET_MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const RET_MONTH_INDEX = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

function formatSingleDateToMonYy_(val) {
  if (!val) return "";
  const s = String(val).trim();
  const m = s.match(/^(\d{1,2})[-/ ]([A-Za-z]{3})[-/ ](\d{2,4})$/);
  if (m) {
    const monStr = m[2];
    const yrStr = m[3].length === 4 ? m[3].slice(-2) : m[3];
    return `${monStr.charAt(0).toUpperCase() + monStr.slice(1).toLowerCase()}-${yrStr}`;
  }
  const d = parseSheetDate(s);
  if (d && !isNaN(d.getTime())) {
    const monStr = RET_MONTH_NAMES[d.getMonth()];
    const yrStr = String(d.getFullYear()).slice(-2);
    return `${monStr}-${yrStr}`;
  }
  return "";
}

function isSameMonthSinglePeriodRow_(r) {
  if (!r?.startDate || !r?.endDate) return false;
  const ds = parseSheetDate(r.startDate);
  const de = parseSheetDate(r.endDate);
  if (!ds || !de || isNaN(ds.getTime()) || isNaN(de.getTime())) return false;
  return ds.getFullYear() === de.getFullYear() && ds.getMonth() === de.getMonth();
}

export function getRetainerRowMonthLabel(r, rIdx = 0, job = null) {
  // Defensive swap if called as (job, r, rIdx) or (job, r)
  if (r && typeof rIdx === "object" && rIdx !== null) {
    const tempJob = r;
    r = rIdx;
    rIdx = typeof job === "number" ? job : (typeof job === "string" ? parseInt(job, 10) || 0 : 0);
    job = tempJob;
  }
  const safeRIdx = typeof rIdx === "number" ? rIdx : (parseInt(rIdx, 10) || 0);

  // For variable retainer monthly rows and single-month retainer rows, derive period identity
  // from the row's own startDate first so stale-date shifts or mismatched invoices never relabel it.
  const preferStartDateFirst = Boolean(
    r?.startDate && (
      isVariableRetainerRow(r) ||
      Boolean(job?.isVariableRetainerSeries) ||
      Boolean(job?.isVariableRetainer) ||
      Boolean(r?.varRetainerMeta) ||
      isSameMonthSinglePeriodRow_(r)
    )
  );
  if (preferStartDateFirst) {
    const fromStart = formatSingleDateToMonYy_(r.startDate);
    if (fromStart) return fromStart;
  }

  // 1. Check if the row has an explicit date in slots or row fields
  const slotDate = r?.invoiceSlots?.[0]?.sentDate || r?.expenseSlots?.[0]?.date || r?.startDate || r?.date;
  const fromSlot = formatSingleDateToMonYy_(slotDate);
  if (fromSlot) return fromSlot;

  // 2. Derive by projecting from the retainer job's startDate + safeRIdx months
  const parentStart = job?.startDate || job?.rows?.[0]?.startDate || r?.startDate;
  if (parentStart) {
    const s = String(parentStart).trim();
    const m = s.match(/^(\d{1,2})[-/ ]([A-Za-z]{3})[-/ ](\d{2,4})$/);
    if (m) {
      const mIdx = RET_MONTH_INDEX[m[2].toLowerCase()];
      if (mIdx !== undefined) {
        const fullYr = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
        const day = Math.min(parseInt(m[1], 10) || 1, 28);
        const projectedDate = new Date(fullYr, mIdx + safeRIdx, day);
        const monStr = RET_MONTH_NAMES[projectedDate.getMonth()];
        const yrStr = String(projectedDate.getFullYear()).slice(-2);
        return `${monStr}-${yrStr}`;
      }
    }
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      const projectedDate = new Date(d.getFullYear(), d.getMonth() + safeRIdx, Math.min(d.getDate(), 28));
      const monStr = RET_MONTH_NAMES[projectedDate.getMonth()];
      const yrStr = String(projectedDate.getFullYear()).slice(-2);
      return `${monStr}-${yrStr}`;
    }
  }

  return `Month ${safeRIdx + 1}`;
}

export function computeInclusiveRetainerMonths(startInput, endInput, retainerDurMode = "Raw date rounding") {
  if (!startInput || !endInput) return 1;
  const dStart = parseSheetDate(startInput);
  const dEnd = parseSheetDate(endInput);
  if (!dStart || !dEnd || dEnd < dStart) return 1;
  if (isNoEndDateSentinel(dEnd) || dEnd.getFullYear() >= 2035) return 1;

  // Match ConfCalcs!ES / PipeCalcs!ES for Retainer rows (DATEDIF "m" / "md" + KeyInfo!F18)
  const y1 = dStart.getFullYear();
  const m1 = dStart.getMonth();
  const day1 = dStart.getDate();
  const y2 = dEnd.getFullYear();
  const m2 = dEnd.getMonth();
  const day2 = dEnd.getDate();

  let m = (y2 - y1) * 12 + (m2 - m1);
  if (day2 < day1) m -= 1;

  let d = 0;
  if (day2 >= day1) {
    d = day2 - day1;
  } else {
    const daysInPrevMonth = new Date(y2, m2, 0).getDate();
    const anchorPrev = new Date(Date.UTC(y2, m2 - 1, Math.min(day1, daysInPrevMonth)));
    const endUtc = new Date(Date.UTC(y2, m2, day2));
    d = Math.max(0, Math.round((endUtc.getTime() - anchorPrev.getTime()) / 86400000));
  }

  const mode = String(retainerDurMode || "Raw date rounding").trim().toLowerCase();
  let val = m;
  if (mode === "raw date rounding" || mode === "") val = Math.round(m + d / 30.4167);
  else if (mode === "any day down bias") val = m;
  else if (mode === "25-day down bias") val = m + (d > 25 ? 1 : 0);
  else if (mode === "20-day down bias") val = m + (d > 20 ? 1 : 0);
  else if (mode === "10-day up bias") val = m + (d >= 10 ? 1 : 0);
  else if (mode === "5-day up bias") val = m + (d >= 5 ? 1 : 0);
  else if (mode === "any day up bias") val = m + (d > 0 ? 1 : 0);
  return Math.max(1, val);
}

export function getRetainerDurationMonths(job, retainerDurMode) {
  if (!job) return 1;
  const startStr = job.startDate || job.rows?.[0]?.startDate;
  const endStr = job.endDate || job.rows?.[0]?.endDate;
  const durSetting = retainerDurMode || job.retainerDur || job.retainerDurationMode;

  if (startStr && endStr) {
    const dStart = parseSheetDate(startStr);
    const dEnd = parseSheetDate(endStr);
    if (dStart && dEnd && dEnd >= dStart) {
      if (dEnd.getFullYear() < 2035) {
        const months = computeInclusiveRetainerMonths(dStart, dEnd, durSetting);
        if (months > 0) return months;
      }
    }
  }

  if (job.rows && job.rows.length > 1) {
    return job.rows.length - 1;
  }
  return 1;
}

const SEEN_MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SEEN_MONTH_MAP = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

function formatSeenDatePart_(d) {
  return `${d.getDate()}-${SEEN_MONTH_NAMES[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
}

function formatSeenTimePart_(d) {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function isWithinValidDateYear_(d) {
  const yr = d.getFullYear();
  return yr >= MIN_VALID_DATE_YEAR && yr <= MAX_VALID_DATE_YEAR;
}

export function formatSeenTimestamp(ts) {
  if (!ts) return "";
  if (ts instanceof Date) {
    if (!Number.isNaN(ts.getTime()) && isWithinValidDateYear_(ts)) {
      return `${formatSeenDatePart_(ts)} ${formatSeenTimePart_(ts)}`;
    }
    return "";
  }
  const str = String(ts).trim();
  if (!str) return "";

  if (str.includes("T")) {
    try {
      const d = new Date(str);
      if (!Number.isNaN(d.getTime()) && isWithinValidDateYear_(d)) {
        return `${formatSeenDatePart_(d)} ${formatSeenTimePart_(d)}`;
      }
    } catch (e) { }
    const [datePart, timePart] = str.split("T");
    const dp = parseSheetDate(datePart);
    const formattedDate = dp ? formatSeenDatePart_(dp) : datePart;
    const timeMatch = String(timePart || "").match(/^(\d{2}:\d{2})/);
    return timeMatch ? `${formattedDate} ${timeMatch[1]}` : formattedDate;
  }

  const spaceIsoMatch = str.match(
    /^(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:\s*(Z|[+-]\d{2}(?::?\d{2})?))?$/i
  );
  if (spaceIsoMatch) {
    const yr = Number(spaceIsoMatch[1]);
    const mIdx = Number(spaceIsoMatch[2]) - 1;
    const day = Number(spaceIsoMatch[3]);
    const hh = Number(spaceIsoMatch[4]);
    const mm = Number(spaceIsoMatch[5]);
    const ss = spaceIsoMatch[6] !== undefined ? Number(spaceIsoMatch[6]) : 0;
    const localDate = buildValidatedDate_(yr, mIdx, day);
    if (!localDate || hh > 23 || mm > 59 || ss > 59) return str;
    const tzRaw = spaceIsoMatch[8];
    if (tzRaw) {
      let tzNorm = tzRaw.toUpperCase();
      if (/^[+-]\d{2}$/.test(tzNorm)) tzNorm = `${tzNorm}:00`;
      else if (/^[+-]\d{4}$/.test(tzNorm)) tzNorm = `${tzNorm.slice(0, 3)}:${tzNorm.slice(3)}`;
      const msPart = spaceIsoMatch[7] ? `.${spaceIsoMatch[7]}` : "";
      const isoStr = `${String(yr).padStart(4, "0")}-${String(mIdx + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}${msPart}${tzNorm}`;
      const d = new Date(isoStr);
      if (!Number.isNaN(d.getTime()) && isWithinValidDateYear_(d)) {
        return `${formatSeenDatePart_(d)} ${formatSeenTimePart_(d)}`;
      }
      return str;
    }
    return `${formatSeenDatePart_(localDate)} ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }

  const ukDtMatch = str.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (ukDtMatch) {
    let yr = parseInt(ukDtMatch[3], 10);
    if (ukDtMatch[3].length === 2) yr += yr <= 69 ? 2000 : 1900;
    else if (ukDtMatch[3].length !== 4) return str;
    const d = buildValidatedDate_(yr, parseInt(ukDtMatch[2], 10) - 1, parseInt(ukDtMatch[1], 10));
    const hh = Number(ukDtMatch[4]);
    const mm = Number(ukDtMatch[5]);
    const ss = ukDtMatch[6] !== undefined ? Number(ukDtMatch[6]) : 0;
    if (!d || hh > 23 || mm > 59 || ss > 59) return str;
    return `${formatSeenDatePart_(d)} ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }

  const monDtMatch = str.match(/^(\d{1,2})[-\s]([A-Za-z]{3})[-\s](\d{2,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (monDtMatch) {
    const mIdx = SEEN_MONTH_MAP[monDtMatch[2].toLowerCase()];
    if (mIdx === undefined) return str;
    let yr = parseInt(monDtMatch[3], 10);
    if (monDtMatch[3].length === 2) yr += yr <= 69 ? 2000 : 1900;
    else if (monDtMatch[3].length !== 4) return str;
    const d = buildValidatedDate_(yr, mIdx, parseInt(monDtMatch[1], 10));
    const hh = Number(monDtMatch[4]);
    const mm = Number(monDtMatch[5]);
    const ss = monDtMatch[6] !== undefined ? Number(monDtMatch[6]) : 0;
    if (!d || hh > 23 || mm > 59 || ss > 59) return str;
    return `${formatSeenDatePart_(d)} ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }

  if (!/\d{1,2}:\d{2}/.test(str)) {
    const d = parseSheetDate(str);
    if (d && isWithinValidDateYear_(d)) {
      return formatSeenDatePart_(d);
    }
    return str;
  }

  const d = new Date(str);
  if (!Number.isNaN(d.getTime()) && isWithinValidDateYear_(d)) {
    return `${formatSeenDatePart_(d)} ${formatSeenTimePart_(d)}`;
  }

  return str;
}

export function formatLikelihood(val) {
  if (val === null || val === undefined || String(val).trim() === "") return "";
  const s = String(val).trim();
  if (s.endsWith("%")) return s;
  const num = parseFloat(s);
  if (isNaN(num)) return s;
  const pct = num <= 1 ? num * 100 : num;
  const rounded = Math.round(pct * 100) / 100;
  return `${rounded}%`;
}

export function normalizeLikelihoodInput(val) {
  if (val === null || val === undefined) return "";
  const s = String(val).trim();
  if (!s) return "";
  if (s.startsWith("=")) return s;
  const hasPct = s.includes("%");
  const clean = s.replace(/[%,\s]/g, "");
  const num = parseFloat(clean);
  if (isNaN(num)) return s;
  const pct = !hasPct && num > 0 && num < 1 && clean.includes(".") ? num * 100 : num;
  const rounded = Math.round(pct * 100) / 100;
  return `${rounded}%`;
}

export function isLikelihoodZero(val) {
  if (val === null || val === undefined) return false;
  const s = String(val).trim();
  if (!s || s === "-" || s === "(blank)") return false;
  const num = parseFloat(s.replace(/[%,\s]/g, ""));
  return !isNaN(num) && num === 0;
}

export function isLikelihoodHundred(val) {
  if (val === null || val === undefined) return false;
  const s = String(val).trim();
  if (!s) return false;
  if (s.includes("%")) {
    const num = parseFloat(s.replace(/[%,\s]/g, ""));
    return !isNaN(num) && Math.round(num) === 100;
  }
  const num = parseFloat(s);
  return !isNaN(num) && (num === 100 || num === 1);
}

export function isCopiedToConfYes(val) {
  return String(val || "").trim().toLowerCase() === "yes";
}

/**
 * Returns true when a Pipeline job should be suppressed from Pipeline CRM discrepancy alerts:
 * either % likelihood is 0%, or "Copied to confirmed tab?" is "Yes" (regardless of % likelihood).
 */
export function isPipelineJobSuppressed(likelihood, copiedToConf) {
  if (isLikelihoodZero(likelihood)) return true;
  if (isCopiedToConfYes(copiedToConf)) return true;
  return false;
}

/**
 * Sanitize redirect targets to prevent Open Redirect vulnerabilities (CWE-601).
 * Restricts redirects to relative internal paths (starting with / but not // or /\)
 * or explicitly trusted pulse domains.
 */
export function sanitizeRedirectUrl(url, defaultTarget = "/pma") {
  if (!url || typeof url !== "string") return defaultTarget;
  const trimmed = url.trim();
  const normalizeRootToPma_ = (pathStr) => {
    if (pathStr === "/") return "/pma";
    if (pathStr.startsWith("/?")) return `/pma${pathStr.slice(1)}`;
    return pathStr;
  };
  // Valid relative internal path: starts with / and not // or /\
  if (trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.startsWith("/\\")) {
    return normalizeRootToPma_(trimmed);
  }
  // Explicit trusted domains
  try {
    const parsed = new URL(trimmed);
    const isProd = process.env.NODE_ENV === "production";
    const isLocalhost = !isProd && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
    const isValidScheme = parsed.protocol === "https:" || (isLocalhost && parsed.protocol === "http:");
    if (!isValidScheme) return defaultTarget;
    const trustedHosts = [
      "app.pulsedashboard.co.uk",
      "pma.pulsedashboard.co.uk",
      "pulsedashboard.co.uk",
    ];
    if (!isProd) {
      trustedHosts.push("localhost", "127.0.0.1");
    }
    if (trustedHosts.includes(parsed.hostname)) {
      if (parsed.pathname === "/") {
        parsed.pathname = "/pma";
      }
      return parsed.toString();
    }
  } catch (_) { }
  return defaultTarget;
}

/**
 * Validates that a URL is strictly a deployed Google Apps Script Web App (/exec).
 */
export function isValidGoogleScriptUrl(url) {
  if (!url || typeof url !== "string") return false;
  return /^https:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]+\/exec$/.test(url.trim());
}

export const NO_END_DATE_SHEET_VALUE = "31-Dec-2050";
export const NO_END_DATE_DISPLAY_LABEL = "No end date";

/**
 * Checks whether an end-date value represents the canonical "No end date" sentinel (31-Dec-2050).
 * Only 31-Dec-2050 (in its various formatted representations) or "No end date" matches.
 */
export function isNoEndDateSentinel(val) {
  if (!val) return false;
  if (typeof val === "number") {
    return Number.isFinite(val) && Math.abs(val - 55153) < 1e-6;
  }
  if (val instanceof Date && !isNaN(val.getTime())) {
    return val.getFullYear() === 2050 && val.getMonth() === 11 && val.getDate() === 31;
  }
  const s = String(val).trim().toLowerCase();
  if (!s) return false;
  if (s === "no end date" || s === "55153") return true;
  if (
    s === "31-dec-2050" ||
    s === "31-dec-50" ||
    s === "31 dec 2050" ||
    s === "31 dec 50" ||
    s === "31 december 2050" ||
    s === "2050-12-31" ||
    s === "2050/12/31" ||
    s === "31/12/2050" ||
    s === "31/12/50" ||
    s === "12/31/2050" ||
    s.startsWith("2050-12-31t")
  ) {
    return true;
  }
  return false;
}

/**
 * Formats a job end date for UI display, masking 31-Dec-2050 as "No end date".
 */
export function formatJobEndDateDisplay(val, fallback = "—") {
  if (isNoEndDateSentinel(val)) return NO_END_DATE_DISPLAY_LABEL;
  const s = String(val ?? "").trim();
  return s || fallback;
}

/**
 * Validates Origin / Sec-Fetch-Site headers on cookie-authenticated state-mutating requests to prevent CSRF.
 */
export function assertTrustedOrigin(req, res) {
  if (!req || !req.headers) return true;
  const origin = req.headers.origin;
  const secFetchSite = req.headers["sec-fetch-site"];
  const isProd = process.env.NODE_ENV === "production";
  const allowLocalLoopback =
    !isProd ||
    (!process.env.VERCEL &&
      /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(String(req.headers.host || "").trim().toLowerCase()));
  const previewHostname =
    process.env.VERCEL_ENV === "preview" && process.env.VERCEL_URL
      ? String(process.env.VERCEL_URL).trim().toLowerCase().split(":")[0]
      : "";

  const isTrustedHostname = (h) => {
    if (!h) return false;
    const lower = h.toLowerCase();
    return (
      lower === "app.pulsedashboard.co.uk" ||
      lower === "pma.pulsedashboard.co.uk" ||
      lower === "pulsedashboard.co.uk" ||
      (allowLocalLoopback && (lower === "localhost" || lower === "127.0.0.1")) ||
      (previewHostname && lower === previewHostname)
    );
  };

  if (origin) {
    if (origin === "null") {
      if (res && typeof res.status === "function") {
        res.status(403).json({ success: false, error: "Forbidden: Untrusted request origin." });
      }
      return false;
    }
    try {
      const parsed = new URL(origin);
      if (!isTrustedHostname(parsed.hostname)) {
        if (res && typeof res.status === "function") {
          res.status(403).json({ success: false, error: "Forbidden: Untrusted request origin." });
        }
        return false;
      }
    } catch (_) {
      if (res && typeof res.status === "function") {
        res.status(403).json({ success: false, error: "Forbidden: Invalid request origin." });
      }
      return false;
    }
  } else if (req.headers.referer) {
    try {
      const refParsed = new URL(req.headers.referer);
      if (!isTrustedHostname(refParsed.hostname)) {
        if (res && typeof res.status === "function") {
          res.status(403).json({ success: false, error: "Forbidden: Untrusted request referer." });
        }
        return false;
      }
    } catch (_) {
      if (res && typeof res.status === "function") {
        res.status(403).json({ success: false, error: "Forbidden: Invalid request referer." });
      }
      return false;
    }
  } else if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    if (res && typeof res.status === "function") {
      res.status(403).json({ success: false, error: "Forbidden: Cross-site request blocked." });
    }
    return false;
  } else if (
    process.env.VERCEL === "1" &&
    req.headers.cookie &&
    !req.headers.authorization &&
    !req.headers["x-cron-secret"] &&
    !req.headers["x-internal-secret"] &&
    !secFetchSite
  ) {
    if (res && typeof res.status === "function") {
      res.status(403).json({ success: false, error: "Forbidden: Missing origin header on cookie-authenticated request." });
    }
    return false;
  }

  return true;
}

/**
 * Guards OAuth /connect entrypoints for both POST mutations and cross-site top-level GET navigations.
 */
export function assertTrustedOAuthConnectNavigation(req, res = null) {
  if (!req || !req.headers) return false;
  if (req.method === "POST") {
    return assertTrustedOrigin(req, res);
  }
  const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    if (res && typeof res.status === "function") {
      res.status(403).json({ error: "Forbidden: Cross-site OAuth initiation blocked." });
    }
    return false;
  }
  if (req.headers.origin || req.headers.referer) {
    return assertTrustedOrigin(req, res);
  }
  return true;
}

/**
 * Detects whether a Confirmed or Pipeline sheet uses the Extended JobCosting setup style.
 */
export function isJobCostingStyle({ headers, keyInfoD11, d11Val, keyInfoStyle } = {}) {
  const rawStyle = keyInfoD11 ?? d11Val ?? keyInfoStyle ?? "";
  if (String(rawStyle).trim().toLowerCase() === "jobcosting") return true;
  if (Array.isArray(headers)) {
    const h10 = String(headers[10] || "").trim().toLowerCase();
    const h12 = String(headers[12] || "").trim().toLowerCase();
    const h16 = String(headers[16] || "").trim().toLowerCase();
    if (h10 === "contractor costs" || h12.startsWith("equiv no of days") || h16 === "external costs") {
      return true;
    }
    const h5 = String(headers[5] || "").trim().toLowerCase();
    const h8 = String(headers[8] || "").trim().toLowerCase();
    if (h5 === "date job will start" || h8 === "job revenue") return true;
  }
  return false;
}

/**
 * Returns 0-indexed column -> formula map for a JobCosting row on Confirmed or Pipeline.
 */
export function getJobCostingRowFormulasMap(sheetNameOrRowNum, maybeRowNumOrOpts, maybeOpts = {}) {
  let rowNum = sheetNameOrRowNum;
  if (typeof sheetNameOrRowNum === "string") {
    rowNum = maybeRowNumOrOpts;
  }
  return {
    10: `=M${rowNum}*KeyInfo!$D$13`,
    12: `=AG${rowNum}/KeyInfo!$D$12`,
    13: `=M${rowNum}*KeyInfo!$D$13`,
    14: `=N${rowNum}-K${rowNum}`,
    33: `=if(K${rowNum}+Q${rowNum}=0,"",K${rowNum}+Q${rowNum})`,
    40: `=if(AL${rowNum}>AM${rowNum},"Err","")`,
  };
}

const JOB_COSTING_COL_INDEX_TO_LETTER = {
  10: "K",
  12: "M",
  13: "N",
  14: "O",
  33: "AH",
  40: "AO",
};

/**
 * Returns true if a cell holds the JobCosting Pipeline likelihood formula `=J<row>`.
 */
export function isJobCostingColJLikelihoodFormula(val) {
  return typeof val === "string" && /^=\s*\$?J\$?\d+\s*$/i.test(val.trim());
}

/**
 * Returns the job-costing formula map keyed by A1 column letters instead of 0-based indices.
 */
export function getJobCostingRowFormulasLetterMap(sheetNameOrRowNum, maybeRowNumOrOpts, maybeOpts = {}) {
  let sheetName = "Confirmed";
  let rowNum = sheetNameOrRowNum;
  let opts = (typeof maybeRowNumOrOpts === "object" && maybeRowNumOrOpts !== null) ? maybeRowNumOrOpts : maybeOpts;
  if (typeof sheetNameOrRowNum === "string") {
    sheetName = sheetNameOrRowNum;
    rowNum = maybeRowNumOrOpts;
    opts = (typeof maybeOpts === "object" && maybeOpts !== null) ? maybeOpts : {};
  }
  const indexMap = getJobCostingRowFormulasMap(sheetName, rowNum, {
    commissionsEnabled: Boolean(opts?.commissionsEnabled),
  });
  const letterMap = {};
  for (const [colIdxStr, formula] of Object.entries(indexMap)) {
    const colIdx = Number(colIdxStr);
    if (opts?.hasExplicitContractorCosts && colIdx === 10) continue;
    const letter = JOB_COSTING_COL_INDEX_TO_LETTER[colIdx];
    if (letter) letterMap[letter] = formula;
  }
  return letterMap;
}

/**
 * Builds a safe clearRanges + restoreData plan for clearing/deleting job rows on Confirmed or Pipeline.
 * On JobCosting sheets, preserves active formula columns (K, M:O, AH, AO) and resets row formulas cleanly.
 */
export function buildJobRowClearAndRestorePlan({
  sheetName,
  rowNums = [],
  isJobCosting = false,
  includeCopiedCol = false,
  commissionsEnabled = false,
}) {
  const clearRanges = [];
  const restoreData = [];
  const shouldClearDD = includeCopiedCol || sheetName === "Pipeline";

  const isConfirmed = sheetName === "Confirmed";
  const invRangeSuffix = isConfirmed ? "BJ" : "BH";

  for (const r of rowNums) {
    if (!r || r < 2) continue;
    if (!isJobCosting) {
      clearRanges.push(
        `${sheetName}!A${r}:AN${r}`,
        `${sheetName}!AP${r}:${invRangeSuffix}${r}`,
        `${sheetName}!BX${r}:CR${r}`
      );
      if (shouldClearDD) clearRanges.push(`${sheetName}!DD${r}`);
    } else {
      clearRanges.push(
        `${sheetName}!A${r}:J${r}`,
        `${sheetName}!L${r}`,
        `${sheetName}!P${r}:AG${r}`,
        `${sheetName}!AI${r}:AN${r}`,
        `${sheetName}!AP${r}:${invRangeSuffix}${r}`,
        `${sheetName}!BX${r}:CR${r}`
      );
      if (shouldClearDD) clearRanges.push(`${sheetName}!DD${r}`);

      restoreData.push(
        { range: `${sheetName}!K${r}`, values: [[`=M${r}*KeyInfo!$D$13`]] },
        {
          range: `${sheetName}!M${r}:O${r}`,
          values: [[`=AG${r}/KeyInfo!$D$12`, `=M${r}*KeyInfo!$D$13`, `=N${r}-K${r}`]],
        },
        {
          range: `${sheetName}!AH${r}`,
          values: [[`=if(K${r}+Q${r}=0,"",K${r}+Q${r})`]],
        },
        { range: `${sheetName}!AO${r}`, values: [[`=if(AL${r}>AM${r},"Err","")`]] }
      );
    }
  }

  return { clearRanges, restoreData };
}

/**
 * Rewrites relative row references in a 0-indexed row array when moving a row from sourceRowNum to targetRowNum.
 */
export function rewriteRowFormulasToTargetRow(
  rowArr,
  sourceRowNum,
  targetRowNum,
  targetSheetName = null,
  isJobCosting = false,
  isParentRow = true,
  options = {}
) {
  const commissionsEnabled = Boolean(options?.commissionsEnabled);
  const out = Array.isArray(rowArr) ? [...rowArr] : [];
  if (sourceRowNum && targetRowNum && sourceRowNum !== targetRowNum) {
    for (let c = 0; c < out.length; c++) {
      const val = out[c];
      if (typeof val === "string" && val.startsWith("=")) {
        out[c] = val.replace(
          /(?<![A-Za-z0-9_])(\$?[A-Za-z]{1,3})(\$?)(\d+)(?![0-9(])/g,
          (match, colPart, dollarRow, rowStr) => {
            if (dollarRow === "$") return match;
            const rNum = parseInt(rowStr, 10);
            if (rNum === sourceRowNum) return `${colPart}${targetRowNum}`;
            return match;
          }
        );
      }
    }
  }
  if (isJobCosting && targetSheetName) {
    const hasCoreFields =
      (out[32] !== "" && out[32] !== null && out[32] !== undefined) ||
      (out[37] !== "" && out[37] !== null && out[37] !== undefined) ||
      (out[38] !== "" && out[38] !== null && out[38] !== undefined) ||
      (out[5] !== "" && out[5] !== null && out[5] !== undefined) ||
      (out[6] !== "" && out[6] !== null && out[6] !== undefined) ||
      (out[8] !== "" && out[8] !== null && out[8] !== undefined);
    if (hasCoreFields || !isParentRow) {
      const fMap = getJobCostingRowFormulasMap(targetSheetName, targetRowNum, { commissionsEnabled });
      for (const [colStr, formula] of Object.entries(fMap)) {
        const c = Number(colStr);
        // Keep custom formula or explicit numeric override in K (col 10) on parent rows
        if (c === 10 && isParentRow && out[10] !== "" && out[10] !== null && out[10] !== undefined) continue;
        if (c === 10 && typeof out[10] === "string" && out[10].startsWith("=")) continue;
        out[c] = formula;
      }
    }
  }
  return out;
}

/**
 * Escapes PostgreSQL ILIKE wildcard characters (%, _, \) for exact case-insensitive matches.
 */
export function escapeIlikeExact(val) {
  return String(val ?? "").replace(/[\\%_]/g, "\\$&");
}

/**
 * Deterministic recursive-descent arithmetic evaluator (never uses eval or Function).
 * Evaluates simple numeric formulas like "=100+25.50*2" safely with bounded length and depth.
 */
export function evaluateSafeArithmetic(rawExpr) {
  if (typeof rawExpr !== "string") return null;
  const stripped = rawExpr.trim().replace(/^=+/, "").trim();
  if (!stripped || stripped.length > 256 || !/^[0-9+\-*/().\s]+$/.test(stripped)) {
    return null;
  }

  let pos = 0;
  const skipWs = () => {
    while (pos < stripped.length && /\s/.test(stripped[pos])) pos++;
  };

  const parseExpr = (depth) => {
    if (depth > 16) throw new Error("Depth exceeded");
    let left = parseTerm(depth + 1);
    while (true) {
      skipWs();
      const ch = stripped[pos];
      if (ch === "+" || ch === "-") {
        pos++;
        const right = parseTerm(depth + 1);
        left = ch === "+" ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  };

  const parseTerm = (depth) => {
    if (depth > 16) throw new Error("Depth exceeded");
    let left = parseFactor(depth + 1);
    while (true) {
      skipWs();
      const ch = stripped[pos];
      if (ch === "*" || ch === "/") {
        pos++;
        const right = parseFactor(depth + 1);
        if (ch === "/") {
          if (right === 0) throw new Error("Division by zero");
          left = left / right;
        } else {
          left = left * right;
        }
      } else {
        break;
      }
    }
    return left;
  };

  const parseFactor = (depth) => {
    if (depth > 16) throw new Error("Depth exceeded");
    skipWs();
    const ch = stripped[pos];
    if (ch === "+" || ch === "-") {
      pos++;
      const inner = parseFactor(depth + 1);
      return ch === "-" ? -inner : inner;
    }
    if (ch === "(") {
      pos++;
      const inner = parseExpr(depth + 1);
      skipWs();
      if (stripped[pos] !== ")") throw new Error("Missing closing parenthesis");
      pos++;
      return inner;
    }
    const start = pos;
    let seenDot = false;
    let seenDigit = false;
    while (pos < stripped.length) {
      const c = stripped[pos];
      if (c >= "0" && c <= "9") {
        seenDigit = true;
        pos++;
      } else if (c === "." && !seenDot) {
        seenDot = true;
        pos++;
      } else {
        break;
      }
    }
    if (!seenDigit) throw new Error("Unexpected token");
    const num = Number(stripped.slice(start, pos));
    if (!Number.isFinite(num)) throw new Error("Invalid number");
    return num;
  };

  try {
    const val = parseExpr(0);
    skipWs();
    if (pos !== stripped.length || typeof val !== "number" || !Number.isFinite(val)) {
      return null;
    }
    return Math.round(val * 100) / 100;
  } catch {
    return null;
  }
}

const CANONICAL_OAUTH_HOSTS = new Set([
  "pulsedashboard.co.uk",
  "app.pulsedashboard.co.uk",
  "pma.pulsedashboard.co.uk",
]);

/**
 * Resolves the canonical Pulse host and protocol for OAuth redirect_uri generation.
 * Never trusts arbitrary x-forwarded-host values outside canonical Pulse hosts.
 */
export function resolveCanonicalOAuthHost(req) {
  const reqHostRaw = String(req?.headers?.["x-forwarded-host"] || req?.headers?.host || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const isPulseHost = CANONICAL_OAUTH_HOSTS.has(reqHostRaw);
  const isLocalHost = !process.env.VERCEL && /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqHostRaw);
  const previewHost =
    process.env.VERCEL_ENV === "preview" && process.env.VERCEL_URL
      ? String(process.env.VERCEL_URL).trim().toLowerCase()
      : "";
  const isPreviewHost = Boolean(previewHost && reqHostRaw === previewHost);
  let prodHost = "";
  try {
    const rawAppBase = String(process.env.APP_BASE_URL || "").trim();
    const normalizedAppBase = rawAppBase && !/^https?:\/\//i.test(rawAppBase) ? `https://${rawAppBase}` : rawAppBase;
    prodHost =
      (normalizedAppBase ? new URL(normalizedAppBase).host : "") ||
      process.env.VERCEL_PROJECT_PRODUCTION_URL ||
      process.env.VERCEL_URL ||
      "";
  } catch { }
  const isProd = process.env.NODE_ENV === "production";
  const isConfiguredProdHost = Boolean(prodHost && reqHostRaw === String(prodHost).trim().toLowerCase());
  const host =
    isPulseHost || isPreviewHost || isLocalHost || isConfiguredProdHost
      ? reqHostRaw
      : prodHost || "app.pulsedashboard.co.uk";
  const isLocal = isLocalHost || (!isProd && (host.startsWith("localhost") || host.startsWith("127.0.0.1")));
  const proto = isLocal ? (req?.headers?.["x-forwarded-proto"] || "http") : "https";
  return { host, proto };
}

/**
 * Ensures an external anchor URL uses strictly an http:// or https:// scheme
 * (prevents javascript: / data: / vbscript: URI execution in React 18 href bindings).
 */
export function toSafeExternalHref(url) {
  if (!url || typeof url !== "string") return "#";
  const trimmed = url.trim();
  if (!trimmed) return "#";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return "#";
}

/**
 * Validates that a target URL is a canonical Google Apps Script Web App (/exec)
 * and executes POST without following arbitrary external redirects with secret payloads.
 */
export async function postGasWebAppLocked(targetUrl, payload, { timeoutMs = 60000 } = {}) {
  const cleanUrl = String(targetUrl || "").trim();
  if (!isValidGoogleScriptUrl(cleanUrl)) {
    throw new Error("Blocked invalid GAS Web App URL.");
  }
  const resp = await fetch(cleanUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload || {}),
    redirect: "manual",
    signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  if (resp.status >= 300 && resp.status < 400) {
    const loc = String(resp.headers.get("location") || "").trim();
    let parsedLoc = null;
    try {
      parsedLoc = new URL(loc);
    } catch (_) { }
    if (
      parsedLoc &&
      parsedLoc.protocol === "https:" &&
      (parsedLoc.hostname === "script.googleusercontent.com" || parsedLoc.hostname === "script.google.com")
    ) {
      return await fetch(parsedLoc.toString(), {
        method: "GET",
        redirect: "manual",
        signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined,
      });
    }
    throw new Error(`Blocked unexpected Web App redirect target (HTTP ${resp.status}).`);
  }
  return resp;
}

const PORTAL_SENSITIVE_SALARY_DIV_RE =
  /salar|staff\s*cost|staff\s*ratio|staff.*%|divid|retained\s*profit|payroll|wages|director|remuneration|net\s*pay|pension|paye|\bnic\b/i;

function isRestrictedPortalSalaryUser_(user) {
  if (!user) return true;
  if (user.isAdmin || user.role === "Admin") return false;
  return Boolean(
    user.isSenior ||
    user.role === "Senior (Restricted)" ||
    String(user.role || "").toLowerCase().includes("senior")
  );
}

function redactPortalMonthBlock_(monthBlock) {
  if (!monthBlock || typeof monthBlock !== "object") return monthBlock;
  const redactRows = (arr) =>
    Array.isArray(arr)
      ? arr.map((r) =>
        r && typeof r === "object" && PORTAL_SENSITIVE_SALARY_DIV_RE.test(String(r.label || ""))
          ? { ...r, value: "—" }
          : r
      )
      : arr;
  return {
    ...monthBlock,
    ...(Array.isArray(monthBlock.rows) ? { rows: redactRows(monthBlock.rows) } : {}),
    ...(Array.isArray(monthBlock.tableRows) ? { tableRows: redactRows(monthBlock.tableRows) } : {}),
    ...(monthBlock.belowOperatingProfit
      ? { belowOperatingProfit: redactBelowOperatingProfitForRestrictedUser(monthBlock.belowOperatingProfit) }
      : {}),
  };
}

/**
 * Redacts confidential salary, staff-cost, staff-ratio, and dividend fields from
 * the Portal Home payload for Senior (Restricted) sessions.
 */
export function redactPortalPayloadForUser(payload, user) {
  if (!payload || typeof payload !== "object" || !isRestrictedPortalSalaryUser_(user)) {
    return payload;
  }
  const cloned = { ...payload };
  if (cloned.currMonth && typeof cloned.currMonth === "object") {
    cloned.currMonth = {
      ...redactPortalMonthBlock_(cloned.currMonth),
      ...(cloned.currMonth.kpis && typeof cloned.currMonth.kpis === "object"
        ? {
          kpis: {
            ...cloned.currMonth.kpis,
            staffCostsDelivery: "—",
            staffCostsNonDelivery: "—",
            staffRatio: "—",
          },
        }
        : {}),
    };
  }
  if (cloned.months && typeof cloned.months === "object") {
    cloned.months = {
      ...(cloned.months.curr ? { curr: redactPortalMonthBlock_(cloned.months.curr) } : {}),
      ...(cloned.months.prev ? { prev: redactPortalMonthBlock_(cloned.months.prev) } : {}),
      ...(cloned.months.next ? { next: redactPortalMonthBlock_(cloned.months.next) } : {}),
    };
  }
  return cloned;
}

/**
 * Redacts confidential salary, staff-cost, staff-ratio, and dividend rows from
 * the Portal Performance payload for Senior (Restricted) sessions.
 */
export function redactPortalPerformanceForUser(perfData, user) {
  if (!perfData || typeof perfData !== "object" || !isRestrictedPortalSalaryUser_(user)) {
    return perfData;
  }
  const isRestrictedPerfRow = (row) =>
    Boolean(
      row?.sensitivity === "payroll_or_dividends" ||
      PORTAL_SENSITIVE_SALARY_DIV_RE.test(String(row?.label || ""))
    );
  const years = Array.isArray(perfData.years)
    ? perfData.years.map((yr) => {
      if (!yr || typeof yr !== "object" || !Array.isArray(yr.rows)) return yr;
      return {
        ...yr,
        ...(yr.belowOperatingProfit
          ? { belowOperatingProfit: redactBelowOperatingProfitForRestrictedUser(yr.belowOperatingProfit) }
          : {}),
        rows: yr.rows.map((row) => {
          if (!row || typeof row !== "object") return row;
          if (!isRestrictedPerfRow(row)) return row;
          return {
            ...row,
            monthlyValues: Array.isArray(row.monthlyValues) ? row.monthlyValues.map(() => "—") : row.monthlyValues,
            monthlyMath: Array.isArray(row.monthlyMath) ? row.monthlyMath.map(() => null) : row.monthlyMath,
            totalVal: "—",
            totalMath: null,
          };
        }),
      };
    })
    : perfData.years;
  return {
    ...perfData,
    years,
  };
}

export const AUTOMATION_FREQUENCY_OPTIONS = [
  "1 min",
  "2 mins",
  "5 mins",
  "10 mins",
  "15 mins",
  "30 mins",
  "1 hr",
  "2 hrs",
  "4 hrs",
  "8 hrs",
  "12 hrs",
  "24 hrs",
  "Week",
  "2 weeks",
  "4 weeks",
  "Month on 1st",
  "Month on 5th",
  "Month on 10th",
];

export const INVOICE_NUMBER_FORMATTING_OPTIONS = [
  { value: "StripPre", label: "Strip prefix (StripPre)" },
  { value: "Full", label: "Full reference (Full)" },
  { value: "Right5", label: "Right-hand 5 digits (Right5)" },
  { value: "Right4", label: "Right-hand 4 digits (Right4)" },
  { value: "Right3", label: "Right-hand 3 digits (Right3)" },
];

export function formatInvoiceNumber(raw, setting) {
  if (!raw && raw !== 0) return "";
  const str = String(raw).trim();
  if (!str) return "";
  const rule = String(setting || "Full").trim().toLowerCase();
  switch (rule) {
    case "full":
      return str;
    case "strippre":
      return str.replace(/^[^-]+-/, "");
    case "right5":
      return str.slice(-5);
    case "right4": {
      const m = str.match(/(\d+)/);
      return m ? m[1].slice(-4) : "";
    }
    case "right3": {
      const m = str.match(/(\d+)/);
      return m ? m[1].slice(-3) : "";
    }
    default:
      return str;
  }
}

/**
 * Computes UK tiered Corporation Tax for a given taxable profit using editable
 * small-profits / main rates and marginal-relief thresholds.
 */
export function calculateUkTieredCorpTax(
  profit,
  {
    smallRatePct = 19,
    mainRatePct = 25,
    lowerLimit = 50000,
    upperLimit = 250000,
  } = {}
) {
  const p = Number(profit) || 0;
  const rSmall = Math.max(0, Number(smallRatePct) || 0) / 100;
  const rMain = Math.max(0, Number(mainRatePct) || 0) / 100;
  const lower = Math.max(0, Number(lowerLimit) || 0);
  const upper = Math.max(lower, Number(upperLimit) || 0);
  const round2Val = (n) => Math.round((Number(n) || 0) * 100) / 100;

  if (p <= 0) {
    return {
      taxableProfit: round2Val(p),
      tax: 0,
      effectiveRatePct: 0,
      marginalRelief: 0,
      bandLabel: "No taxable profit (loss)",
    };
  }
  if (lower > 0 && p <= lower) {
    const tax = round2Val(p * rSmall);
    return {
      taxableProfit: round2Val(p),
      tax,
      effectiveRatePct: round2Val(rSmall * 100),
      marginalRelief: 0,
      bandLabel: `Small profits rate (${round2Val(rSmall * 100)}%)`,
    };
  }
  if (upper <= lower || p >= upper) {
    const tax = round2Val(p * rMain);
    return {
      taxableProfit: round2Val(p),
      tax,
      effectiveRatePct: round2Val(rMain * 100),
      marginalRelief: 0,
      bandLabel: `Main rate (${round2Val(rMain * 100)}%)`,
    };
  }

  // Continuous marginal relief fraction bridging small profits rate at `lower` to main rate at `upper`
  const mrf = ((rMain - rSmall) * lower) / (upper - lower);
  const mainTax = p * rMain;
  const marginalRelief = round2Val(mrf * (upper - p));
  const tax = round2Val(Math.max(0, mainTax - marginalRelief));
  const effectiveRatePct = p > 0 ? round2Val((tax / p) * 100) : 0;

  return {
    taxableProfit: round2Val(p),
    tax,
    effectiveRatePct,
    marginalRelief,
    bandLabel: `Marginal relief (${effectiveRatePct}% effective)`,
  };
}

/**
 * Formats an accounting/CRM tool identifier into a human-friendly display label.
 */
export function formatConnectionToolLabel(tool) {
  if (!tool || tool === "None") return "";
  if (tool === "Quickbooks") return "QuickBooks Online";
  if (tool === "Monday") return "Monday.com";
  return tool;
}

/**
 * Builds the default email requesting a client user to log into Pulse and connect their tools.
 */
export function buildConnectionEmailContent({ contactName, accountingTool, crmTool }) {
  const firstName = String(contactName || "").trim().split(/\s+/)[0] || "there";
  const accLabel = formatConnectionToolLabel(accountingTool);
  const crmLabel = formatConnectionToolLabel(crmTool);

  let toolSentence = "";
  if (accLabel && crmLabel) {
    toolSentence = `We're setting up Pulse for you, and need to create a link to your accounting (${accLabel}) and CRM (${crmLabel}) tools.`;
  } else if (accLabel) {
    toolSentence = `We're setting up Pulse for you, and need to create a link to your accounting tool (${accLabel}).`;
  } else if (crmLabel) {
    toolSentence = `We're setting up Pulse for you, and need to create a link to your CRM tool (${crmLabel}).`;
  } else {
    toolSentence = "We're setting up Pulse for you, and need to create a link to your tools.";
  }

  const subject = "Pulse setup: Please connect your tools";
  const body = [
    `Dear ${firstName},`,
    "",
    toolSentence,
    "",
    "To do this, please log in to Pulse by following this link:",
    "",
    "https://app.pulsedashboard.co.uk/pulse",
    "",
    "Then choose the service that drives your email account (eg Google or Microsoft), and approve the connection to Pulse.",
    "",
    "Once this is done, just follow the on-screen instructions to authorise the connections to the tools you use.",
    "",
    "Please reply to this email with any questions.",
    "",
    "Thanks,",
    "The Pulse Team",
  ].join("\n");

  return { subject, body };
}

export const VAR_RETAINER_PREFIX = "[VarRetainer]";

const VAR_RET_MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const VAR_RET_MONTHS_MAP = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function parseVarRetSheetDate_(val) {
  if (!val && val !== 0) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
  const s = String(val).trim();
  if (!s || s === "-" || s === "(blank)") return null;
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const num = parseFloat(s);
    if (num > 20000 && num < 90000) {
      const utc = new Date(Math.round((num - 25569) * 86400 * 1000));
      return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
    }
  }
  const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (m) {
    const mi = VAR_RET_MONTHS_MAP[m[2].toLowerCase()];
    if (mi === undefined) return null;
    let yr = parseInt(m[3], 10);
    if (m[3].length === 2) yr += yr <= 69 ? 2000 : 1900;
    return new Date(yr, mi, parseInt(m[1], 10));
  }
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return new Date(parseInt(iso[1], 10), parseInt(iso[2], 10) - 1, parseInt(iso[3], 10));
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function fmtVarRetSheetDate_(d) {
  if (!(d instanceof Date) || isNaN(d.getTime())) return "";
  return `${d.getDate()}-${VAR_RET_MONTHS_SHORT[d.getMonth()]}-${d.getFullYear()}`;
}

/**
 * Parses a Confirmed!AE / Pipeline!AE `[VarRetainer]` metadata tag using linear-time string splitting.
 * Format: `[VarRetainer] <SeriesName> | baseRev:<num> | baseDC:<num> | end:<DD-MMM-YYYY> | day:<1-31> | override:<rev|dc|both>`
 */
export function parseVariableRetainerTag(aeVal) {
  if (aeVal === null || aeVal === undefined) return null;
  let raw = String(aeVal).trim();
  if (!raw) return null;
  if (raw.startsWith("'")) raw = raw.slice(1).trim();
  if (!raw.toLowerCase().startsWith(VAR_RETAINER_PREFIX.toLowerCase())) return null;

  const rest = raw.slice(VAR_RETAINER_PREFIX.length).trim();
  const segments = rest.split("|").map((s) => s.trim()).filter(Boolean);
  const seriesName = segments[0] && !segments[0].includes(":") ? segments[0] : "";

  let baseRev = 0;
  let baseDC = 0;
  let endDate = "31-Dec-2050";
  let sendDay = 28;
  let overrideRev = false;
  let overrideDc = false;

  const startIdx = seriesName ? 1 : 0;
  for (let i = startIdx; i < segments.length; i++) {
    const seg = segments[i];
    const colonIdx = seg.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = seg.slice(0, colonIdx).trim().toLowerCase();
    const val = seg.slice(colonIdx + 1).trim();
    if (key === "baserev") {
      const n = parseFloat(val.replace(/[£$€,\s]/g, ""));
      if (!isNaN(n) && n >= 0) baseRev = Math.round(n * 100) / 100;
    } else if (key === "basedc") {
      const n = parseFloat(val.replace(/[£$€,\s]/g, ""));
      if (!isNaN(n) && n >= 0) baseDC = Math.round(n * 100) / 100;
    } else if (key === "end") {
      if (val) {
        const parsed = parseVarRetSheetDate_(val);
        endDate = parsed ? fmtVarRetSheetDate_(parsed) : val;
      }
    } else if (key === "day") {
      const d = parseInt(val, 10);
      if (!isNaN(d) && d >= 1 && d <= 31) sendDay = d;
    } else if (key === "override") {
      const ov = val.toLowerCase();
      if (ov === "both") {
        overrideRev = true;
        overrideDc = true;
      } else if (ov === "rev") {
        overrideRev = true;
      } else if (ov === "dc") {
        overrideDc = true;
      }
    }
  }

  const parsedEnd = parseVarRetSheetDate_(endDate);
  const noEndDate = !endDate || String(endDate).includes("2050") || (parsedEnd ? parsedEnd.getFullYear() >= 2050 : false);

  return {
    seriesName,
    baseRev,
    baseDC,
    endDate: noEndDate ? "31-Dec-2050" : endDate,
    noEndDate,
    sendDay,
    overrideRev,
    overrideDc,
    raw,
  };
}

/**
 * Formats a `[VarRetainer]` tag for Confirmed!AE / Pipeline!AE and sanitizes against formula injection.
 */
export function formatVariableRetainerTag({
  seriesName = "",
  baseRev = 0,
  baseDC = 0,
  endDate = "31-Dec-2050",
  noEndDate = false,
  sendDay = 28,
  overrideRev = false,
  overrideDc = false,
} = {}) {
  const cleanName = String(seriesName || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\|/g, "-")
    .trim();
  const revNum = Math.round((parseFloat(String(baseRev ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
  const dcNum = Math.round((parseFloat(String(baseDC ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
  const parsedEnd = noEndDate ? null : parseVarRetSheetDate_(endDate);
  const endStr = (noEndDate || !endDate || (parsedEnd && parsedEnd.getFullYear() >= 2050))
    ? "31-Dec-2050"
    : (parsedEnd ? fmtVarRetSheetDate_(parsedEnd) : String(endDate).replace(/\|/g, "-").trim());
  const dayInt = parseInt(sendDay, 10);
  const safeDay = !isNaN(dayInt) && dayInt >= 1 && dayInt <= 31 ? dayInt : 28;

  const parts = [
    `${VAR_RETAINER_PREFIX} ${cleanName}`.trim(),
    `baseRev:${revNum}`,
    `baseDC:${dcNum}`,
    `end:${endStr}`,
    `day:${safeDay}`,
  ];
  if (overrideRev && overrideDc) parts.push("override:both");
  else if (overrideRev) parts.push("override:rev");
  else if (overrideDc) parts.push("override:dc");

  return sanitizeFormulaInput(parts.join(" | "));
}

/**
 * Returns true if a sheet row array or parsed job object represents a Variable Retainer monthly row.
 */
export function isVariableRetainerRow(rowOrJob) {
  if (!rowOrJob) return false;
  if (Array.isArray(rowOrJob)) {
    const typeStr = String(rowOrJob[35] || "").trim().toLowerCase();
    if (!typeStr.includes("retainer")) return false;
    return parseVariableRetainerTag(rowOrJob[30]) !== null;
  }
  if (rowOrJob.isVariableRetainer === true) return true;
  const typeStr = String(rowOrJob.projectRetainer || rowOrJob.type || "").trim().toLowerCase();
  if (!typeStr.includes("retainer")) return false;
  if (rowOrJob.varRetainerMeta && rowOrJob.varRetainerMeta.seriesName !== undefined) return true;
  const aeVal = rowOrJob.splitStr ?? rowOrJob.unevenSplit ?? "";
  return parseVariableRetainerTag(aeVal) !== null;
}

/**
 * Returns true ONLY for standard fixed-schedule Retainer rows (excludes Variable Retainer rows).
 */
export function isFixedScheduleRetainer(rowOrJob) {
  if (!rowOrJob) return false;
  const typeStr = Array.isArray(rowOrJob)
    ? String(rowOrJob[35] || "").trim().toLowerCase()
    : String(rowOrJob.projectRetainer || rowOrJob.type || "").trim().toLowerCase();
  if (!typeStr.includes("retainer")) return false;
  return !isVariableRetainerRow(rowOrJob);
}

/**
 * Formats a variable retainer month's Job Name: `<SeriesName> - MMM YYYY`.
 */
export function formatVarRetainerMonthJobName(seriesName, dateObj) {
  const cleanSeries = String(seriesName || "").trim();
  const d = dateObj instanceof Date ? dateObj : parseVarRetSheetDate_(dateObj);
  if (!d || isNaN(d.getTime())) return cleanSeries;
  const label = `${VAR_RET_MONTHS_SHORT[d.getMonth()]} ${d.getFullYear()}`;
  return cleanSeries ? `${cleanSeries} - ${label}` : label;
}

/**
 * Groups variable retainer monthly items by `(norm(client), norm(seriesName))` chronologically.
 * Returns `{ seriesList, nonVariableItems }`.
 */
export function groupVariableRetainerSeries(items = []) {
  const map = Object.create(null);
  const nonVariableItems = [];

  for (const item of items) {
    if (!item) continue;
    const tag = item.varRetainerMeta || parseVariableRetainerTag(item.splitStr ?? item.unevenSplit ?? "");
    const isVar = Boolean(item.isVariableRetainer || (String(item.projectRetainer || "").toLowerCase().includes("retainer") && tag));
    if (!isVar || !tag) {
      nonVariableItems.push(item);
      continue;
    }
    const client = String(item.client || "").trim();
    const seriesName = tag.seriesName || String(item.jobName || "").replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim();
    const cKey = client.toLowerCase();
    const sKey = seriesName.toLowerCase();
    if (!cKey || !sKey || cKey === "__proto__" || sKey === "__proto__") {
      nonVariableItems.push(item);
      continue;
    }
    const mapKey = `${cKey}|||${sKey}`;
    if (!Object.prototype.hasOwnProperty.call(map, mapKey)) {
      map[mapKey] = {
        key: mapKey,
        client,
        seriesName,
        items: [],
      };
    }
    map[mapKey].items.push({ ...item, varRetainerMeta: tag });
  }

  const seriesList = Object.values(map).map((group) => {
    group.items.sort((a, b) => {
      const da = parseVarRetSheetDate_(a.startDate);
      const db = parseVarRetSheetDate_(b.startDate);
      const ta = da ? da.getTime() : 0;
      const tb = db ? db.getTime() : 0;
      if (ta !== tb) return ta - tb;
      return (a.rowNumber || a.rowNum || 0) - (b.rowNumber || b.rowNum || 0);
    });
    const latest = group.items[group.items.length - 1];
    const first = group.items[0];
    const meta = latest?.varRetainerMeta || {};
    return {
      ...group,
      baseRev: meta.baseRev ?? 0,
      baseDC: meta.baseDC ?? 0,
      endDate: meta.endDate || "31-Dec-2050",
      noEndDate: Boolean(meta.noEndDate),
      sendDay: meta.sendDay || 28,
      startDate: first?.startDate || "",
      latestItem: latest,
      firstItem: first,
    };
  });

  return { seriesList, nonVariableItems };
}

/**
 * Extracts flat invoice and expense slot arrays from either a PMA job (`job.rows`)
 * or a Portal job (`job.invoices` / `job.directExpenses`).
 */
export function extractJobRawSlotsForEligibility(job) {
  if (!job || typeof job !== "object") return { invoices: [], expenses: [] };
  if (Array.isArray(job.rows) && job.rows.length > 0) {
    const invoices = [];
    const expenses = [];
    for (const r of job.rows) {
      if (!r || typeof r !== "object") continue;
      if (Array.isArray(r.invoiceSlots)) invoices.push(...r.invoiceSlots);
      else if (Array.isArray(r.invoices)) invoices.push(...r.invoices);
      if (Array.isArray(r.expenseSlots)) expenses.push(...r.expenseSlots);
      else if (Array.isArray(r.directExpenses)) expenses.push(...r.directExpenses);
    }
    return { invoices, expenses };
  }
  return {
    invoices: Array.isArray(job.invoices) ? job.invoices : [],
    expenses: Array.isArray(job.directExpenses) ? job.directExpenses : [],
  };
}

/**
 * Evaluates whether an existing Confirmed or Pipeline job can be converted into a
 * Variable-Rate Retainer, enforcing the single-month actuals limit (max 1 calendar
 * month of real invoices and expenses, grouping part-paid companion tranches by ref).
 */
export function evaluateVariableRetainerConversionEligibility({
  isVariableRetainer = false,
  isVariableRetainerSeries = false,
  isPipeline = false,
  isReadOnly = false,
  isCrmDeal = false,
  copiedToConf = false,
  hasExternalSheetLinks = false,
  invoices = [],
  expenses = [],
  isAdmin = true,
} = {}) {
  const parseMoneyLocal_ = (v) => {
    const n = parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  };
  const toYm_ = (d) => {
    if (!(d instanceof Date) || isNaN(d.getTime())) return null;
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  };
  const formatYmLabel_ = (ym) => {
    const parts = String(ym || "").split("-");
    const yr = parseInt(parts[0], 10);
    const mo = parseInt(parts[1], 10);
    if (!yr || !mo || mo < 1 || mo > 12) return String(ym || "");
    return `${VAR_RET_MONTHS_SHORT[mo - 1]} ${yr}`;
  };

  const realInvoices = [];
  const invGroupsByRef = new Map();
  const ungroupedInvs = [];

  for (const rawInv of Array.isArray(invoices) ? invoices : []) {
    if (!rawInv || rawInv.isDeleted) continue;
    const ref = stripSheetTextEscape(String(rawInv.ref ?? rawInv.invoice_ref ?? rawInv.invoiceNo ?? "").trim());
    const amt = parseMoneyLocal_(rawInv.amount);
    const dateRaw = rawInv.sendDate ?? rawInv.sentDate ?? rawInv.send_date ?? "";
    const dateStr = String(dateRaw ?? "").trim();
    const status = String(rawInv.status ?? "").trim();
    const statusLower = status.toLowerCase();
    const rech = parseMoneyLocal_(rawInv.ofWhichRechgd ?? rawInv.of_which_recharged);
    const days = String(rawInv.days ?? rawInv.daysToPay ?? rawInv.days_to_pay ?? "").trim();
    const costMonth = String(rawInv.costMonth ?? rawInv.cost_month ?? "").trim();

    if (!ref && amt === 0 && !dateStr && !status && rech === 0) continue;

    const isReal = Boolean(
      (ref && !isPlaceholderInvoice(ref, status)) ||
      statusLower.includes("sent") ||
      statusLower.includes("paid")
    );
    if (!isReal) continue;

    const parsedDate = parseVarRetSheetDate_(dateRaw);
    const normInv = {
      amount: amt,
      ref,
      sendDate: parsedDate ? fmtVarRetSheetDate_(parsedDate) : dateStr,
      sentDate: parsedDate ? fmtVarRetSheetDate_(parsedDate) : dateStr,
      days: days || "30",
      daysToPay: days || "30",
      status,
      ofWhichRechgd: rech,
      costMonth,
      ...(rawInv.accounting_invoice_id ? { accounting_invoice_id: rawInv.accounting_invoice_id } : {}),
      ...(rawInv.cell_notes ? { cell_notes: rawInv.cell_notes } : {}),
      ...(rawInv.field_notes ? { field_notes: rawInv.field_notes } : {}),
    };
    realInvoices.push(normInv);

    const entry = { parsedDate, statusLower };
    if (ref && !isPlaceholderInvoice(ref, status)) {
      const refKey = ref.toUpperCase();
      if (!invGroupsByRef.has(refKey)) invGroupsByRef.set(refKey, []);
      invGroupsByRef.get(refKey).push(entry);
    } else {
      ungroupedInvs.push(entry);
    }
  }

  const monthSet = new Set();
  for (const entries of invGroupsByRef.values()) {
    const nonBalanceDates = entries
      .filter((e) => !e.statusLower.includes("balance") && e.parsedDate)
      .map((e) => e.parsedDate);
    const candidateDates = nonBalanceDates.length > 0
      ? nonBalanceDates
      : entries.filter((e) => e.parsedDate).map((e) => e.parsedDate);
    if (candidateDates.length > 0) {
      candidateDates.sort((a, b) => a.getTime() - b.getTime());
      const ym = toYm_(candidateDates[0]);
      if (ym) monthSet.add(ym);
    }
  }
  for (const entry of ungroupedInvs) {
    const ym = toYm_(entry.parsedDate);
    if (ym) monthSet.add(ym);
  }

  const realExpenses = [];
  for (const rawExp of Array.isArray(expenses) ? expenses : []) {
    if (!rawExp || rawExp.isDeleted) continue;
    const desc = stripSheetTextEscape(String(rawExp.desc ?? rawExp.description ?? "").trim());
    const amt = parseMoneyLocal_(rawExp.amount);
    const dateRaw = rawExp.recDate ?? rawExp.date ?? rawExp.received_date ?? "";
    const dateStr = String(dateRaw ?? "").trim();
    const status = String(rawExp.status ?? "").trim();
    const statusLower = status.toLowerCase();
    const id = stripSheetTextEscape(String(rawExp.appId ?? rawExp.transactionId ?? rawExp.external_app_id ?? "").trim());
    const vat = String(rawExp.vat ?? rawExp.vat_applicable ?? "Yes").trim() || "Yes";
    const days = String(rawExp.days ?? rawExp.daysToPay ?? rawExp.days_to_pay ?? "").trim();

    if (!desc && amt === 0 && !dateStr && !status && !id) continue;

    const isReal = Boolean(
      (id && !isPlaceholderExpense(id, desc, status)) ||
      statusLower === "paid" ||
      statusLower === "received" ||
      statusLower.includes("part-paid")
    );
    if (!isReal) continue;

    const parsedDate = parseVarRetSheetDate_(dateRaw);
    const ym = toYm_(parsedDate);
    if (ym) monthSet.add(ym);

    const formattedDate = parsedDate ? fmtVarRetSheetDate_(parsedDate) : dateStr;
    realExpenses.push({
      desc,
      description: desc,
      amount: amt,
      vat,
      recDate: formattedDate,
      date: formattedDate,
      days: days || "30",
      daysToPay: days || "30",
      status,
      appId: id,
      transactionId: id,
      ...(rawExp.accounting_direct_cost_id ? { accounting_direct_cost_id: rawExp.accounting_direct_cost_id } : {}),
      ...(rawExp.cell_notes ? { cell_notes: rawExp.cell_notes } : {}),
      ...(rawExp.field_notes ? { field_notes: rawExp.field_notes } : {}),
    });
  }

  const actualMonths = Array.from(monthSet).sort();
  const actualMonthLabels = actualMonths.map(formatYmLabel_);
  const realInvoiceCount = invGroupsByRef.size + ungroupedInvs.length;
  const realExpenseCount = realExpenses.length;

  let eligible = true;
  let code = null;
  let reason = "";

  if (isReadOnly) {
    eligible = false;
    code = "READ_ONLY";
    reason = "Read-only sessions cannot modify jobs.";
  } else if (isVariableRetainer || isVariableRetainerSeries) {
    eligible = false;
    code = "ALREADY_VARIABLE";
    reason = "This job is already a variable-rate retainer.";
  } else if (isCrmDeal) {
    eligible = false;
    code = "CRM_SYNCED";
    reason = "CRM-synced jobs cannot be converted to a variable-rate retainer.";
  } else if (isPipeline && (copiedToConf === true || String(copiedToConf || "").trim().toLowerCase() === "yes")) {
    eligible = false;
    code = "ALREADY_CONFIRMED";
    reason = "Cannot convert a pipeline job that has already been confirmed.";
  } else if (hasExternalSheetLinks) {
    eligible = false;
    code = "EXTERNAL_LINKS";
    reason = isAdmin
      ? "Remove external Google Sheet links from this job before converting it to a variable retainer."
      : "Remove external links from this job before converting it to a variable-rate retainer.";
  } else if (actualMonths.length > 1) {
    eligible = false;
    code = "MULTIPLE_MONTHS";
    reason = `Cannot convert to a variable-rate retainer because assigned invoices and expenses span multiple months (${actualMonthLabels.join(", ")}). Only jobs with up to one month of assigned invoices and expenses can be converted.`;
  }

  return {
    eligible,
    code,
    reason,
    realInvoices,
    realExpenses,
    realInvoiceCount,
    realExpenseCount,
    actualMonths,
    actualMonthLabels,
    actualMonthYm: actualMonths[0] || null,
    actualMonthLabel: actualMonthLabels[0] || null,
  };
}

/**
 * Strict whitelist determining whether a cell is editable in the Cash tab.
 * @param {number} rowNum 1-based sheet row number (e.g. 4, 7, 36)
 * @param {number} colIdx 0-based column index (0 = A, 1 = B, 9 = J, etc.)
 */
export function isCashCellEditable(rowNum, colIdx) {
  if (isNaN(colIdx) || colIdx < 1 || colIdx > 240) return false;
  if (rowNum === 4 && colIdx === 1) return true;
  if (rowNum === 6 && colIdx === 1) return true;
  if (rowNum === 8 && colIdx === 1) return true;
  if (rowNum === 12 && colIdx === 1) return true;
  if (rowNum === 16 && colIdx === 1) return true;
  if (rowNum === 19 && colIdx === 1) return true;
  if (rowNum === 21 && colIdx === 1) return true;
  if (rowNum === 19 && colIdx === 9) return true;
  if (rowNum === 45 && colIdx === 1) return true;
  if (rowNum === 54 && colIdx === 1) return true;
  if (rowNum === 61 && colIdx === 1) return true;
  if (rowNum === 63 && colIdx === 1) return true;
  if (rowNum === 61 && colIdx === 9) return true;
  const adjustmentRows = [7, 9, 11, 13, 14, 15, 17, 19, 20, 21, 22, 25, 27, 29, 30];
  if (adjustmentRows.includes(rowNum)) return true;
  if (rowNum === 36) return true;
  return false;
}

/**
 * Resolves the editable primary sheet metadata for Confirmed or Pipeline jobs,
 * strictly preferring the canonical editable tab before formula-mirror tabs.
 */
export function resolveEditableJobSheetMeta(sheetMetaList, tabType) {
  const list = Array.isArray(sheetMetaList) ? sheetMetaList : [];
  const isConf = String(tabType || "").trim().toLowerCase() === "confirmed";
  if (isConf) {
    return (
      list.find((s) => s?.properties?.title === "Confirmed") ||
      list.find((s) => s?.properties?.title === "ConfCalcs") ||
      null
    );
  }
  return (
    list.find((s) => s?.properties?.title === "Pipeline") ||
    list.find((s) => s?.properties?.title === "PipeCalcs") ||
    null
  );
}

/**
 * Checks whether a job row contains any non-empty invoice or direct expense slot cells,
 * excluding separator columns (AO=40, BW=74) and formula columns (BK:BV=62..73).
 */
export function rowHasJobSlotData(row, isConfirmedTab = true) {
  if (!Array.isArray(row)) return false;
  const invEndCol = isConfirmedTab ? 61 : 59;
  for (let c = 41; c <= invEndCol; c++) {
    if (String(row[c] ?? "").trim() !== "") return true;
  }
  for (let c = 75; c <= 95; c++) {
    if (String(row[c] ?? "").trim() !== "") return true;
  }
  return false;
}

/**
 * Determines whether a candidate row directly beneath a parent job is a contiguous
 * overflow/retainer child row (matching either parent identity or unnamed slot/anchor data)
 * with blank job-level revenue/direct-cost/start-date fields.
 */
export function isContiguousJobChildRow({
  row,
  candidateRowNum = null,
  parentClient = "",
  parentJobName = "",
  altParentClient = "",
  altParentJobName = "",
  isConfirmedTab = true,
  isJobCosting = false,
  anchorRowSet = null,
  cols = null,
}) {
  if (!Array.isArray(row)) return false;
  const clientIdx = cols?.client ?? 0;
  const jobNameIdx = cols?.jobName ?? 1;
  const revIdx = cols?.revenue ?? 32;
  const dcIdx = cols?.directCosts ?? 33;
  const startIdx = cols?.startDate ?? 37;
  const jobRevIdx = cols?.jobRevenue ?? 8;
  const jobStartIdx = cols?.jobStartDate ?? 5;
  const rechIdx = 17;

  const rClient = String(row[clientIdx] ?? "").trim();
  const rJobName = String(row[jobNameIdx] ?? "").trim();
  const isBlankIdentity = rClient === "" && rJobName === "";
  const hasSlotContent = rowHasJobSlotData(row, isConfirmedTab);
  const isAnchorChild = Boolean(
    anchorRowSet && Number.isFinite(candidateRowNum) && anchorRowSet.has(candidateRowNum)
  );
  const norm = (v) => String(v ?? "").trim().toLowerCase();
  const hasNonBlankIdentity = !isBlankIdentity;
  const matchesPrimary =
    hasNonBlankIdentity &&
    norm(rClient) === norm(parentClient) &&
    norm(rJobName) === norm(parentJobName);
  const matchesAlt =
    hasNonBlankIdentity &&
    Boolean(altParentClient || altParentJobName) &&
    norm(rClient) === norm(altParentClient || parentClient) &&
    norm(rJobName) === norm(altParentJobName || parentJobName);

  const isNamedSameJob = matchesPrimary || matchesAlt;
  const isUnnamedOverflowChild = isBlankIdentity && (hasSlotContent || isAnchorChild);
  if (!isNamedSameJob && !isUnnamedOverflowChild) return false;

  const rRev = String(row[revIdx] ?? "").trim();
  const rDc = String(row[dcIdx] ?? "").trim();
  const rStart = String(row[startIdx] ?? "").trim();
  const rRech = isConfirmedTab ? String(row[rechIdx] ?? "").trim() : "";
  const rechEmptyOrZero =
    rRech === "" || Math.abs(parseFloat(rRech.replace(/[£$€,\s]/g, "")) || 0) <= 0.001;

  if (isJobCosting) {
    const revOk = rRev === "" || (rRev.startsWith("=") && String(row[jobRevIdx] ?? "").trim() === "");
    const dcOk = rDc === "" || rDc.startsWith("=");
    const startOk = rStart === "" || (rStart.startsWith("=") && String(row[jobStartIdx] ?? "").trim() === "");
    return revOk && dcOk && startOk && rechEmptyOrZero;
  }
  return rRev === "" && rDc === "" && rStart === "" && rechEmptyOrZero;
}

/**
 * Determine whether a `clients` table row represents an active (non-archived, non-inactive, non-suspended) tenant.
 * Respects `metadata.statusOverride` and treats empty/missing status as `"live"` to match existing parity checks.
 * @param {object} clientRow
 * @returns {boolean}
 */
export function isActiveClientRow(clientRow) {
  const effStatus = String(clientRow?.metadata?.statusOverride || clientRow?.status || "live")
    .trim()
    .toLowerCase();
  return !["inactive", "archived", "suspended"].includes(effStatus);
}

/**
 * Execute an async mapper over `items` with bounded concurrency, preserving index order.
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, concurrency, fn) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const workerCount = Math.max(1, Math.min(Number(concurrency) || 1, list.length));
  const results = new Array(list.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= list.length) return;
      results[idx] = await fn(list[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

const ACTIONABLE_CLIENT_ALERT_KEYS = new Set([
  "invoiceDashboardDiscr",
  "contractorsDashboardDiscr",
  "passThroughDashboardDiscr",
  "expenseDashboardDiscr",
  "crmPipeDashDiscr",
  "crmPipeAppDiscr",
  "crmConfDashDiscr",
  "crmConfAppDiscr",
]);

function getClientAssignedSet_(assignedByClient, normClient) {
  if (!normClient || !assignedByClient || typeof assignedByClient !== "object") return null;
  for (const [k, s] of Object.entries(assignedByClient)) {
    if (String(k || "").trim().toLowerCase() === normClient) return s;
  }
  return null;
}

/**
 * Checks whether an invoice/expense ID has been optimistically assigned for a specific client,
 * strictly enforcing tenant isolation and normalizing leading "#" prefixes.
 */
export function isAssignedIdForClient(id, clientName, assignedByClient, assignedAppIds) {
  if (id === null || id === undefined || id === "") return false;
  const s = String(id).trim();
  const clean = s.replace(/^#/, "");
  if (!clean && !s) return false;
  const normClient = String(clientName || "").trim().toLowerCase();

  if (normClient) {
    const clientSet = getClientAssignedSet_(assignedByClient, normClient);
    if (clientSet instanceof Set) {
      if (clientSet.has(id) || clientSet.has(s) || clientSet.has(clean)) return true;
      if (!isNaN(Number(clean)) && clean !== "" && clientSet.has(Number(clean))) return true;
    }
    if (assignedAppIds instanceof Set) {
      if (assignedAppIds.has(`${normClient}::${clean}`) || assignedAppIds.has(`${normClient}::${s}`)) return true;
    }
    return false;
  }

  if (assignedAppIds instanceof Set) {
    if (assignedAppIds.has(id) || assignedAppIds.has(s) || assignedAppIds.has(clean)) return true;
    if (!isNaN(Number(clean)) && clean !== "" && assignedAppIds.has(Number(clean))) return true;
  }
  return false;
}

/**
 * Counts unique normalized IDs in `idList` that have been optimistically assigned for `clientName`.
 */
export function countAssignedActiveIds(idList, clientName, assignedByClient, assignedAppIds) {
  if (!Array.isArray(idList) || idList.length === 0) return 0;
  const seen = new Set();
  let matched = 0;
  for (const rawId of idList) {
    if (rawId === null || rawId === undefined || rawId === "") continue;
    const norm = String(rawId).trim().replace(/^#/, "").toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    if (isAssignedIdForClient(rawId, clientName, assignedByClient, assignedAppIds)) {
      matched++;
    }
  }
  return matched;
}

/**
 * Canonical client badge / total discrepancy counter shared across UI views.
 * Uses category-scoped expense IDs so contractor placements never deduct from pass-through flags.
 */
export function computeClientVisibleAlertCount(
  client,
  {
    assignedByClient = {},
    assignedAppIds = null,
    isAdmin = false,
    adminOnlyFlagKeys = ADMIN_ONLY_FLAG_KEYS,
  } = {}
) {
  if (!client || typeof client !== "object") return 0;
  const cName = client.clientName || "";
  const hasScopedExpenses =
    Array.isArray(client.activeContractorExpenseIds) || Array.isArray(client.activePassThroughExpenseIds);

  const validContrExp = countAssignedActiveIds(
    client.activeContractorExpenseIds || [],
    cName,
    assignedByClient,
    assignedAppIds
  );
  const validPtExp = countAssignedActiveIds(
    client.activePassThroughExpenseIds || [],
    cName,
    assignedByClient,
    assignedAppIds
  );
  let remLegacyExp = countAssignedActiveIds(
    client.activeExpenseIds || [],
    cName,
    assignedByClient,
    assignedAppIds
  );
  const validInv = countAssignedActiveIds(
    client.activeInvoiceIds || [],
    cName,
    assignedByClient,
    assignedAppIds
  );

  let clientTotal = 0;
  for (const [flagKey, isSet] of Object.entries(client.flags || {})) {
    if (!isSet) continue;
    if (!isAdmin && adminOnlyFlagKeys?.has?.(flagKey)) continue;
    let count = client.alertCounts?.[flagKey] || 0;
    if (ACTIONABLE_CLIENT_ALERT_KEYS.has(flagKey)) {
      if (flagKey === "contractorsDashboardDiscr") {
        const deduct = hasScopedExpenses
          ? Math.min(count, validContrExp)
          : Math.min(count, remLegacyExp);
        count -= deduct;
        if (!hasScopedExpenses) remLegacyExp -= deduct;
      } else if (flagKey === "passThroughDashboardDiscr") {
        const deduct = hasScopedExpenses
          ? Math.min(count, validPtExp)
          : Math.min(count, remLegacyExp);
        count -= deduct;
        if (!hasScopedExpenses) remLegacyExp -= deduct;
      } else if (flagKey === "expenseDashboardDiscr") {
        const deduct = Math.min(count, remLegacyExp);
        count -= deduct;
        remLegacyExp -= deduct;
      } else if (flagKey === "invoiceDashboardDiscr") {
        count = Math.max(0, count - validInv);
      }
      clientTotal += count;
    } else {
      clientTotal += count > 0 ? count : 0;
    }
  }
  return clientTotal;
}

/**
 * Computes the 3-state banner presentation for non-actionable ("info") alert analysis panels.
 * Separates true verification failures ("issue") from normal active alerts ("awaiting_action")
 * and resolved/passing checks ("ok"). Follows Rule 11 (sentence case) & Rule 13 (non-admin opacity).
 */
export function getNoActionAnalysisBanner(flagType, displayedResults = [], rawAnalysis = null, isAdmin = true) {
  const results = Array.isArray(displayedResults) ? displayedResults : [];
  const hasIssue = results.length > 0
    ? results.some(r => r?.status === "issue")
    : (rawAnalysis?.overallOk === false);
  const hasAwaitingAction = !hasIssue && (
    results.length > 0
      ? results.some(r => r?.status === "awaiting_action")
      : Boolean(rawAnalysis?.hasAwaitingAction)
  );

  if (hasIssue) {
    return {
      tone: "issue",
      overallOk: false,
      bg: "#fbe9e7",
      color: "#bf360c",
      border: "#ffccbc",
      text: "⚠ Issues found – review below",
    };
  }
  if (hasAwaitingAction) {
    let text = "Verified – awaiting follow-up action";
    if (flagType === "invoiceStaleUnsentChanges") {
      text = "Date updated – placeholder still awaiting invoice";
    } else if (flagType === "expenseUnreconGaps") {
      text = "Date updated – placeholder still awaiting expense";
    } else if (flagType === "expenseAdded") {
      text = isAdmin
        ? "New vendor added to Outgoings – review if expected"
        : "New vendor added to Expenses – review if expected";
    }
    return {
      tone: "awaiting_action",
      overallOk: true,
      bg: "#eff6ff",
      color: "#1d4ed8",
      border: "#bfdbfe",
      text,
    };
  }
  return {
    tone: "ok",
    overallOk: true,
    bg: "#e8f5e9",
    color: "#2e7d32",
    border: "#c8e6c9",
    text: "✓ Everything looks correct",
  };
}

export const JOB_NEW_BADGE_DAYS = 7;

export const ALLOWED_CLIENT_JOB_CREATION_ORIGINS = new Set(["manual", "duplicate", "renewal"]);

export const ALLOWED_JOB_ADDED_SOURCES = new Set([
  "manual",
  "promoted",
  "crm",
  "crm_promoted",
  "invoice",
  "duplicate",
  "renewal",
  "unconfirmed",
]);

/**
 * Returns today's local calendar date in ISO "YYYY-MM-DD" format.
 */
export function getTodayLocalIsoDate(now = new Date()) {
  const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const y = String(d.getFullYear()).padStart(4, "0");
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Formats any date representation as compact zero-padded "dd-Mmm-yy" (e.g. "04-Dec-26"),
 * or "—" when blank/sentinel.
 */
export function formatCompactDateDdMmmYy(dateVal) {
  if (dateVal === null || dateVal === undefined || dateVal === "") return "—";
  if (isNoEndDateSentinel(dateVal)) return "—";
  const d = parseSheetDate(dateVal);
  if (!d) {
    const s = String(dateVal).trim();
    return s && s !== "-" ? s : "—";
  }
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const dd = String(d.getDate()).padStart(2, "0");
  const mmm = months[d.getMonth()];
  const yy = String(d.getFullYear()).slice(-2);
  return `${dd}-${mmm}-${yy}`;
}

/**
 * Validates client-supplied job creation origin against the safe allowlist
 * (server-only origins such as "promoted", "crm", "invoice" are rejected).
 */
export function normalizeClientJobCreationOrigin(raw, fallback = "manual") {
  const normFallback = ALLOWED_CLIENT_JOB_CREATION_ORIGINS.has(String(fallback || "").trim().toLowerCase())
    ? String(fallback).trim().toLowerCase()
    : "manual";
  const norm = String(raw || "").trim().toLowerCase();
  return ALLOWED_CLIENT_JOB_CREATION_ORIGINS.has(norm) ? norm : normFallback;
}

/**
 * Builds canonical `_addedMeta` payload for `pulse_jobs.extra_fields._addedMeta`.
 */
export function buildJobAddedMeta(source = "manual", at = new Date()) {
  const norm = String(source || "").trim().toLowerCase();
  const safeSource = ALLOWED_JOB_ADDED_SOURCES.has(norm) ? norm : "manual";
  const dt = at instanceof Date ? at : new Date(at);
  const safeIso = !Number.isNaN(dt.getTime()) ? dt.toISOString() : new Date().toISOString();
  return { source: safeSource, at: safeIso };
}

/**
 * Computes "New" badge visibility, concise origin label ("how"), and tooltip
 * for a job row in both PMA and Pulse Portal. Never relies on raw `createdAt` alone
 * so historical backfilled rows are not falsely marked as new.
 */
export function resolveJobAddedBadgeInfo(
  job,
  { isCrmDeal = false, crmDisplayName = "CRM", now = new Date(), newWindowDays = JOB_NEW_BADGE_DAYS, formatDate = formatCompactDateDdMmmYy } = {}
) {
  const statusStr = String(job?.tabName || job?.type || job?.status || job?.rows?.[0]?.tabName || "Confirmed").toLowerCase();
  const isConfirmed = !statusStr.includes("pipe");
  const rawDate = job?.dateConfirmed || job?.dateConf || job?.rows?.[0]?.dateConf || "";
  const formatted = typeof formatDate === "function" ? formatDate(rawDate) : formatCompactDateDdMmmYy(rawDate);
  const formattedDate = formatted === "—" ? "" : formatted;

  const refNow = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  let isNew = false;
  const addedTs = job?.addedAt ? Date.parse(job.addedAt) : NaN;
  if (Number.isFinite(addedTs)) {
    const diffMs = refNow.getTime() - addedTs;
    isNew = diffMs >= -86400000 && diffMs <= newWindowDays * 86400000;
  } else if (rawDate) {
    const parsedDate = parseSheetDate(rawDate);
    if (parsedDate) {
      const todayStart = new Date(refNow.getFullYear(), refNow.getMonth(), refNow.getDate()).getTime();
      const dateStart = new Date(parsedDate.getFullYear(), parsedDate.getMonth(), parsedDate.getDate()).getTime();
      const diffDays = Math.round((todayStart - dateStart) / 86400000);
      isNew = diffDays >= 0 && diffDays <= newWindowDays;
    }
  }

  const rawSrc = String(job?.addedSource || "").trim().toLowerCase();
  const sourceCode = ALLOWED_JOB_ADDED_SOURCES.has(rawSrc) ? rawSrc : (isCrmDeal ? "crm" : "");
  const crmName = crmDisplayName || "CRM";

  let sourceLabel = "";
  let howTooltip = "";
  switch (sourceCode) {
    case "manual":
      sourceLabel = "Manual";
      howTooltip = "Added manually";
      break;
    case "promoted":
      sourceLabel = "From pipeline";
      howTooltip = "Promoted from pipeline";
      break;
    case "crm":
      sourceLabel = crmName;
      howTooltip = `Synced from ${crmName}`;
      break;
    case "crm_promoted":
      sourceLabel = `${crmName} · pipeline`;
      howTooltip = `Promoted from pipeline via ${crmName}`;
      break;
    case "invoice":
      sourceLabel = "From invoice";
      howTooltip = "Created from invoice";
      break;
    case "duplicate":
      sourceLabel = "Duplicated";
      howTooltip = "Duplicated from existing job";
      break;
    case "renewal":
      sourceLabel = "Renewal";
      howTooltip = "Created as renewal";
      break;
    case "unconfirmed":
      sourceLabel = "From confirmed";
      howTooltip = "Moved back from confirmed";
      break;
    default:
      sourceLabel = "";
      howTooltip = "";
      break;
  }

  const datePrefix = isConfirmed
    ? (formattedDate ? `Confirmed on ${formattedDate}` : "Date confirmed")
    : (formattedDate ? `Added to pipeline on ${formattedDate}` : "Date added to pipeline");

  const tooltip = howTooltip ? `${datePrefix} · ${howTooltip}` : datePrefix;

  return {
    isNew,
    sourceCode,
    sourceLabel,
    tooltip,
  };
}

const INTERNAL_ERROR_LEAK_RE =
  /\b(?:pulse_[a-z0-9_]+|tenant_key_info|accounting_balance_sheet_snapshots|bank_recon_[a-z0-9_]+|master_sheet_grids|client_setup_state|system_config|ai_usage_logs|pgrst\d+|violates\s+(?:unique|foreign\s+key|check|not-null)\s+constraint|relation\s+["']?[a-z0-9_.]+["']?\s+does\s+not\s+exist|column\s+["']?[a-z0-9_.]+["']?\s+(?:of\s+relation|does\s+not\s+exist)|syntax\s+error\s+at\s+or\s+near|duplicate\s+key\s+value|supabase|postgrest|gaxios|econnrefused|etimedout)\b/i;

/**
 * Masks database schema/PostgREST/stack strings and Google spreadsheet jargon from error text
 * returned to non-admin callers.
 */
export function sanitizeNonAdminServerErrorMessage(rawMessage, fallbackMsg = "An unexpected error occurred.") {
  const msg = String(rawMessage || "").trim();
  if (!msg) return fallbackMsg;
  if (INTERNAL_ERROR_LEAK_RE.test(msg)) {
    return fallbackMsg;
  }
  return sanitizeSpreadsheetTerms(msg) || fallbackMsg;
}

/**
 * Formats caught API error messages strictly separating System Admin diagnostics from non-admin users.
 */
export function formatSafeApiError(err, sessionUser, fallbackMsg = "An unexpected error occurred.") {
  const isSysAdmin = Boolean(sessionUser && !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
  if (isSysAdmin) {
    return err?.message || fallbackMsg;
  }
  if (err?.isPublicClientError === true && typeof err?.message === "string" && err.message.trim()) {
    return sanitizeNonAdminServerErrorMessage(err.message, fallbackMsg);
  }
  return fallbackMsg;
}

/**
 * Redacts cached integration status payloads consistently across both `/api/integrations/status`
 * and SSR `__NEXT_DATA__` hydration for non-admin sessions.
 */
export function redactIntegrationsStatusForUser(rawIntegrations, sessionUser, {
  allowPmaDetails = false,
  matchesClientFn = null,
} = {}) {
  if (!rawIntegrations || typeof rawIntegrations !== "object") return rawIntegrations;
  const isAdmin = Boolean(sessionUser && !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
  const assignedList = Array.isArray(sessionUser?.assignedClients) ? sessionUser.assignedClients : [];

  const redactMetaObj = (meta, isXeroTool) => {
    if (!meta || typeof meta !== "object") return meta;
    const {
      availableTenants: _at,
      suggestedTenant: _st,
      azureTenantId: _azT,
      azureClientId: _azC,
      lastError: _le,
      ...rest
    } = meta;
    if (!allowPmaDetails) {
      delete rest.url;
      delete rest.driveId;
      delete rest.fileId;
      delete rest.siteUrl;
      delete rest.userEmail;
      delete rest.authorizedByPulseEmail;
    }
    return isXeroTool ? { ...rest, availableTenants: [] } : rest;
  };

  let allClients = Array.isArray(rawIntegrations.allClients) ? rawIntegrations.allClients : [];
  if (!isAdmin) {
    const matchName = typeof matchesClientFn === "function"
      ? matchesClientFn
      : (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

    allClients = allClients
      .filter((c) => assignedList.some((assigned) => matchName(assigned, c?.clientName)))
      .map((c) => {
        const copy = { ...c };
        delete copy.autoUpdatesRow;
        delete copy.rowNumber;
        delete copy.clientSheetId;
        delete copy.masterSheetId;
        delete copy.lastError;
        if (copy.integrations && typeof copy.integrations === "object") {
          const nextInts = { ...copy.integrations };
          for (const [tKey, tVal] of Object.entries(nextInts)) {
            if (!tVal || typeof tVal !== "object") continue;
            const { availableTenants: _at, suggestedTenant: _st, lastError: _le, metadata: tMeta, ...tRest } = tVal;
            const nextMeta = redactMetaObj(tMeta, tKey === "xero");
            nextInts[tKey] = {
              ...tRest,
              ...(tKey === "xero" ? { availableTenants: [] } : {}),
              ...(nextMeta !== undefined ? { metadata: nextMeta } : {}),
            };
          }
          copy.integrations = nextInts;
        }
        if (copy.accountingStatus) {
          const { availableTenants: _aat, suggestedTenant: _ast, lastError: _ale, metadata: aMeta, ...aRest } = copy.accountingStatus;
          copy.accountingStatus = {
            ...aRest,
            availableTenants: [],
            metadata: redactMetaObj(aMeta, true),
          };
        }
        if (copy.automationHealth) {
          copy.automationHealth = {
            crm: copy.automationHealth.crm ? {
              ...copy.automationHealth.crm,
              ...(typeof copy.automationHealth.crm.summary === "string"
                ? { summary: sanitizeSpreadsheetTerms(copy.automationHealth.crm.summary) }
                : {}),
              ...(typeof copy.automationHealth.crm.signalFeedback === "string"
                ? { signalFeedback: sanitizeSpreadsheetTerms(copy.automationHealth.crm.signalFeedback) }
                : {}),
            } : copy.automationHealth.crm,
            accounting: copy.automationHealth.accounting ? {
              ...copy.automationHealth.accounting,
              ...(typeof copy.automationHealth.accounting.summary === "string"
                ? { summary: sanitizeSpreadsheetTerms(copy.automationHealth.accounting.summary) }
                : {}),
              ...(typeof copy.automationHealth.accounting.signalFeedback === "string"
                ? { signalFeedback: sanitizeSpreadsheetTerms(copy.automationHealth.accounting.signalFeedback) }
                : {}),
            } : copy.automationHealth.accounting,
          };
        }
        if (typeof copy.error === "string") {
          copy.error = "Failed to load configuration.";
        }
        return copy;
      });
  }

  const sharedXero = isAdmin && rawIntegrations.sharedXero
    ? {
      ...rawIntegrations.sharedXero,
      availableTenants: rawIntegrations.sharedXero.availableTenants || [],
    }
    : null;

  return {
    ...rawIntegrations,
    allClients,
    sharedXero,
  };
}

export const ALERT_PRIORITY_TIERS = Object.freeze(["action_required", "financial_check", "info"]);

export const ALERT_PRIORITY_META = Object.freeze({
  action_required: {
    key: "action_required",
    label: "Action required",
    rank: 0,
    bg: "#fef2f2",
    color: "#b91c1c",
    border: "#fecaca",
  },
  financial_check: {
    key: "financial_check",
    label: "Financial check",
    rank: 1,
    bg: "#fffbeb",
    color: "#b45309",
    border: "#fde68a",
  },
  info: {
    key: "info",
    label: "Info",
    rank: 2,
    bg: "#eff6ff",
    color: "#1d4ed8",
    border: "#bfdbfe",
  },
});

const ACTION_REQUIRED_ALERT_TYPES = new Set([
  "autolog_error",
  "infinite_loop",
  "crm_wipe",
  "crm_sync_blocked",
  "external_sheet_sync_error",
  "accounting_cross_check_drift",
  "job_structure_error",
  "deleted_invoice",
  "deleted_expense",
  "retainer_shrink_blocked",
  "sheet_bridge_retainer_edit",
  "unmapped_pl_category",
  "ye_journal_review",
  "unlinked_commission_payee",
  "commission_payable_on_payment",
  "unconfigured_initial_tax_placeholder",
  "sub_zero_cash_dip",
  "tax_pot_shortfall",
  "invoiceDashboardDiscr",
  "contractorsDashboardDiscr",
  "passThroughDashboardDiscr",
  "expenseDashboardDiscr",
  "crmPipeDashDiscr",
  "crmPipeAppDiscr",
  "crmConfDashDiscr",
  "crmConfAppDiscr",
]);

const FINANCIAL_CHECK_ALERT_TYPES = new Set([
  "uninvoiced_revenue",
  "uninvoiced_new_job",
  "unreceived_expenses",
  "revenue_mismatch",
  "direct_costs_mismatch",
  "retainer_invoice",
  "part_paid_balance",
  "salary_forecast_in_actual_month",
  "stale_unrecon_gap",
  "stale_cash_recon_carryover",
  "fixed_depreciation_actuals_detected",
  "pipeline_confirmed_overlap",
  "unallocated_credit_note",
  "crm_override_conflict",
  "crm_override_stale",
]);

const INFO_PRIORITY_ALERT_TYPES = new Set([
  "retroactive_outgoings_update",
  "crm_data_auto_corrected",
  "crm_override_superseded",
  ...INFO_ALERT_TYPE_ORDER,
]);

export function getAlertPriorityTier(alertOrType) {
  const rawType = typeof alertOrType === "string"
    ? alertOrType
    : (alertOrType?.flagType || alertOrType?.alertType || alertOrType?.type || "");
  const cleanType = String(rawType || "").trim();
  if (ACTION_REQUIRED_ALERT_TYPES.has(cleanType)) return "action_required";
  if (FINANCIAL_CHECK_ALERT_TYPES.has(cleanType)) return "financial_check";
  if (INFO_PRIORITY_ALERT_TYPES.has(cleanType)) return "info";
  if (typeof alertOrType === "object" && alertOrType) {
    if (alertOrType.isInfo || alertOrType.category === "informational") return "info";
    if (alertOrType.category === "discrepancy") return "action_required";
  }
  return "financial_check";
}

export function computeSnoozePresetIso(preset, now = new Date()) {
  const base = now instanceof Date && !isNaN(now.getTime()) ? new Date(now.getTime()) : new Date();
  let targetYear = base.getFullYear();
  let targetMonth = base.getMonth();
  let targetDay = base.getDate();

  if (preset === "tomorrow") {
    const d = new Date(targetYear, targetMonth, targetDay + 1);
    targetYear = d.getFullYear();
    targetMonth = d.getMonth();
    targetDay = d.getDate();
  } else if (preset === "2_days") {
    const d = new Date(targetYear, targetMonth, targetDay + 2);
    targetYear = d.getFullYear();
    targetMonth = d.getMonth();
    targetDay = d.getDate();
  } else if (preset === "next_week") {
    const daysUntilMonday = ((8 - base.getDay()) % 7) || 7;
    const d = new Date(targetYear, targetMonth, targetDay + daysUntilMonday);
    targetYear = d.getFullYear();
    targetMonth = d.getMonth();
    targetDay = d.getDate();
  } else if (preset === "1_week") {
    const d = new Date(targetYear, targetMonth, targetDay + 7);
    targetYear = d.getFullYear();
    targetMonth = d.getMonth();
    targetDay = d.getDate();
  } else if (preset === "month_end") {
    const lastDayThisMonth = new Date(targetYear, targetMonth + 1, 0).getDate();
    if (targetDay >= lastDayThisMonth) {
      const nextMonthLast = new Date(targetYear, targetMonth + 2, 0);
      targetYear = nextMonthLast.getFullYear();
      targetMonth = nextMonthLast.getMonth();
      targetDay = nextMonthLast.getDate();
    } else {
      targetDay = lastDayThisMonth;
    }
  } else if (preset === "next_month") {
    const firstNext = new Date(targetYear, targetMonth + 1, 1);
    const dow = firstNext.getDay();
    if (dow === 6) {
      firstNext.setDate(3);
    } else if (dow === 0) {
      firstNext.setDate(2);
    }
    targetYear = firstNext.getFullYear();
    targetMonth = firstNext.getMonth();
    targetDay = firstNext.getDate();
  } else {
    return "";
  }

  return `${targetYear}-${String(targetMonth + 1).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}T07:00:00`;
}

export function formatSnoozePresetShortDate(isoStr) {
  const s = String(isoStr || "").trim();
  if (!s) return "";
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return "";
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

export function getAlertSnoozePresets(now = new Date()) {
  const definitions = [
    { key: "tomorrow", title: "Tomorrow" },
    { key: "2_days", title: "In two days" },
    { key: "next_week", title: "Next week" },
    { key: "1_week", title: "One week's time" },
    { key: "next_month", title: "Next month" },
  ];
  return definitions.map(({ key, title }) => {
    const iso = computeSnoozePresetIso(key, now);
    const shortDate = formatSnoozePresetShortDate(iso);
    return {
      key,
      title,
      iso,
      shortDate,
      label: shortDate ? `${title} (${shortDate})` : title,
    };
  });
}

export const RECENT_CUSTOM_SNOOZES_STORAGE_PREFIX = "pma_recent_custom_snoozes";
export const MAX_RECENT_CUSTOM_SNOOZES = 2;

export function getRecentCustomSnoozesStorageKey(userEmail = "") {
  const email = String(userEmail || "").trim().toLowerCase();
  return email
    ? `${RECENT_CUSTOM_SNOOZES_STORAGE_PREFIX}:${email}`
    : RECENT_CUSTOM_SNOOZES_STORAGE_PREFIX;
}

function resolveRecentSnoozeEmail_(userEmail, storage) {
  const email = String(userEmail || "").trim().toLowerCase();
  if (email) return email;
  if (!storage && typeof window !== "undefined") {
    return String(window.__PULSE_SESSION_USER__?.email || "").trim().toLowerCase();
  }
  return "";
}

export function isBuiltInSnoozePresetDate(dateOrIso, now = new Date()) {
  const ts =
    dateOrIso instanceof Date
      ? dateOrIso.getTime()
      : Date.parse(String(dateOrIso || "").trim());
  if (!Number.isFinite(ts)) return false;
  const targetBucket = Math.floor(ts / 60000);
  const presets = getAlertSnoozePresets(now);
  return presets.some((p) => {
    const presetTs = new Date(p.iso).getTime();
    return Number.isFinite(presetTs) && Math.floor(presetTs / 60000) === targetBucket;
  });
}

export function formatRecentCustomSnoozeLabel(isoStr, now = new Date()) {
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "";
  const nowDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const datePart = d.toLocaleDateString(
    "en-GB",
    d.getFullYear() === nowDate.getFullYear()
      ? { day: "numeric", month: "short" }
      : { day: "numeric", month: "short", year: "numeric" }
  );
  const timePart = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${datePart}, ${timePart}`;
}

export function normalizeRecentCustomSnoozes(entries, now = new Date(), limit = MAX_RECENT_CUSTOM_SNOOZES) {
  const nowDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const nowMs = nowDate.getTime();
  const list = Array.isArray(entries) ? entries : [];
  const seenBuckets = new Set();
  const results = [];

  for (const item of list) {
    if (results.length >= limit) break;
    const rawIso = typeof item === "string" ? item : item?.iso;
    if (!rawIso) continue;
    const d = new Date(rawIso);
    if (Number.isNaN(d.getTime())) continue;
    if (d.getTime() <= nowMs) continue;
    const minuteBucket = Math.floor(d.getTime() / 60000);
    if (seenBuckets.has(minuteBucket)) continue;
    seenBuckets.add(minuteBucket);
    const canonicalIso = new Date(minuteBucket * 60000).toISOString();
    results.push({
      key: `recent_${canonicalIso}`,
      iso: canonicalIso,
      label: formatRecentCustomSnoozeLabel(canonicalIso, nowDate),
    });
  }

  return results;
}

export function getRecentCustomSnoozes({ userEmail = "", now = new Date(), storage = null } = {}) {
  const store = storage || (typeof window !== "undefined" ? window.localStorage : null);
  if (!store) return [];
  const key = getRecentCustomSnoozesStorageKey(resolveRecentSnoozeEmail_(userEmail, storage));
  let raw = null;
  try {
    raw = store.getItem(key);
  } catch {
    return [];
  }
  if (!raw) return [];

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      store.removeItem(key);
    } catch {}
    return [];
  }

  const normalized = normalizeRecentCustomSnoozes(parsed, now, MAX_RECENT_CUSTOM_SNOOZES);
  const nextIsos = normalized.map((x) => x.iso);
  const exactMatch =
    Array.isArray(parsed) &&
    parsed.length === nextIsos.length &&
    parsed.every((val, idx) => val === nextIsos[idx]);

  if (!exactMatch) {
    try {
      if (nextIsos.length === 0) {
        store.removeItem(key);
      } else {
        store.setItem(key, JSON.stringify(nextIsos));
      }
    } catch {}
  }

  return normalized;
}

export function recordRecentCustomSnooze(
  isoStr,
  { userEmail = "", now = new Date(), storage = null, skipBuiltInPresets = true } = {}
) {
  const nowDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const d = new Date(isoStr);
  if (
    Number.isNaN(d.getTime()) ||
    d.getTime() <= nowDate.getTime() ||
    (skipBuiltInPresets && isBuiltInSnoozePresetDate(d, nowDate))
  ) {
    return getRecentCustomSnoozes({ userEmail, now: nowDate, storage });
  }

  const canonicalIso = new Date(Math.floor(d.getTime() / 60000) * 60000).toISOString();
  const existing = getRecentCustomSnoozes({ userEmail, now: nowDate, storage });
  const next = normalizeRecentCustomSnoozes(
    [canonicalIso, ...existing.map((x) => x.iso)],
    nowDate,
    MAX_RECENT_CUSTOM_SNOOZES
  );

  const store = storage || (typeof window !== "undefined" ? window.localStorage : null);
  if (store) {
    const key = getRecentCustomSnoozesStorageKey(resolveRecentSnoozeEmail_(userEmail, storage));
    try {
      store.setItem(key, JSON.stringify(next.map((x) => x.iso)));
    } catch {}
  }

  return next;
}

export function formatAlertNoteDate(note, includeTime = true) {
  const rawTs =
    note && typeof note === "object" && !(note instanceof Date)
      ? note.timestamp || note.date || note.createdAt
      : note;
  if (!rawTs) return "-";
  const d = new Date(rawTs);
  if (Number.isNaN(d.getTime())) return "-";
  return includeTime
    ? d.toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

export function normalizeAlertNotesFromSnapshot(snap, { isAdmin = true } = {}) {
  if (!snap || typeof snap !== "object") return [];
  const out = [];
  const seen = new Set();
  const cleanText = (raw) => {
    const str = String(raw ?? "").trim();
    if (!str) return "";
    return isAdmin ? str : sanitizeSpreadsheetTerms(stripRowInfo(str));
  };

  const legacyInitial = String(snap.taskNote || "").trim();
  if (legacyInitial && !/^Snoozed\s*\(/i.test(legacyInitial)) {
    const text = cleanText(legacyInitial);
    if (text) {
      const ts = snap.taskCreatedAt || snap.snoozedAt || "";
      const key = `${ts}:::${text}`;
      seen.add(key);
      out.push({
        text,
        timestamp: ts,
        authorName: String(snap.createdByName || snap.snoozedByName || "").trim(),
        authorEmail: String(snap.createdByEmail || snap.snoozedByEmail || "").trim(),
        system: false,
      });
    }
  }

  const further = Array.isArray(snap.furtherNotes) ? snap.furtherNotes : [];
  for (const item of further) {
    if (!item || typeof item !== "object") continue;
    const text = cleanText(item.text || item.note || "");
    if (!text) continue;
    const ts = String(item.timestamp || item.date || item.createdAt || "").trim();
    const key = `${ts}:::${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      text,
      timestamp: ts,
      authorName: String(item.authorName || item.createdByName || "").trim(),
      authorEmail: String(item.authorEmail || item.createdByEmail || "").trim(),
      system: Boolean(item.system),
    });
  }

  return out;
}

export function getReadableAlertTypeLabel(rawType, alertOrSubType = null) {
  const key = String(rawType || "").trim();
  if (!key) return "Alert";
  if (PROACTIVE_TYPE_LABELS[key]) return PROACTIVE_TYPE_LABELS[key];
  const flagLabel = getFlagName(key, alertOrSubType);
  if (flagLabel && flagLabel !== key) return flagLabel;
  if (key === "overdue_invoice") return "Overdue invoice";
  if (key === "stale_pipeline_job") return "Stale pipeline job";
  if (key === "proactive") return "Proactive alert";
  return key.replace(/_/g, " ");
}

const LINE_NON_JOB_CODE_PREFIXES = new Set([
  "PO", "INV", "REF", "NO", "FY",
  "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
  "Q1", "Q2", "Q3", "Q4",
]);

function parseLineMoney_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const cleaned = String(v ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!cleaned || cleaned === "-") return 0;
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Browser-safe extractor for project/ticket codes (e.g. `CRM-256`, `RSC-2698`) from
 * an invoice line description while rejecting 3-segment PO numbers (e.g. `GCG-2025-0017`),
 * `PO ...` prefixes, and calendar years.
 */
export function extractProjectCodeFromLineText(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return "";
  const codeRe = /\b([A-Za-z]{2,5})-(\d{2,6})\b/g;
  let match;
  while ((match = codeRe.exec(raw)) !== null) {
    const full = match[0];
    const prefix = match[1].toUpperCase();
    const digits = match[2];
    const startIdx = match.index;
    const endIdx = startIdx + full.length;

    const afterSlice = raw.slice(endIdx);
    if (/^-\d/.test(afterSlice)) continue;
    const beforeSlice = raw.slice(Math.max(0, startIdx - 12), startIdx);
    if (/\d-$/.test(beforeSlice)) continue;
    if (/(?:^|[\s(])p\.?\s*o\.?[\s:#-]*$/i.test(beforeSlice)) continue;
    if (LINE_NON_JOB_CODE_PREFIXES.has(prefix)) continue;
    if (/^20\d{2}$/.test(digits)) continue;

    return full.toUpperCase();
  }
  return "";
}

/**
 * Normalizes raw invoice line items (compact `{ d, a, r, ac, an }` or detail format)
 * and filters to non-zero items (`|amount| > 0.005`) while preserving original `index`.
 */
export function normalizeMissingInvoiceLineItems(rawLineItems) {
  let arr = rawLineItems;
  if (typeof arr === "string") {
    try {
      const parsed = JSON.parse(arr);
      arr = Array.isArray(parsed) ? parsed : [];
    } catch {
      arr = [];
    }
  }
  if (!Array.isArray(arr) || arr.length === 0) return [];

  const out = [];
  for (let idx = 0; idx < arr.length; idx++) {
    const item = arr[idx];
    const obj = item && typeof item === "object" ? item : {};
    const description = String(obj.description ?? obj.d ?? obj.Description ?? "").trim();
    const rawAmt = obj.amountGbp ?? obj.amount ?? obj.a ?? obj.LineAmount ?? 0;
    const amount = Math.round(parseLineMoney_(rawAmt) * 100) / 100;
    if (Math.abs(amount) <= 0.005) continue;
    const isRecharged =
      obj.isRecharged !== undefined
        ? Boolean(obj.isRecharged)
        : Boolean(obj.r === 1 || obj.r === true || obj.r === "1");
    const accountCode = String(obj.accountCode ?? obj.ac ?? obj.AccountCode ?? "").trim();
    const accountName = String(obj.accountName ?? obj.an ?? "").trim();
    out.push({
      index: idx,
      rawIndex: idx,
      description,
      amount,
      isRecharged,
      accountCode,
      accountName,
    });
  }
  return out;
}

/**
 * Builds pre-fill defaults for `InvoicesNewJobModal` from a single invoice line item.
 */
export function buildLineNewJobDefaults(line, parentInvoice = {}) {
  const descRaw = String(line?.description ?? line?.d ?? "");
  const projectCode = extractProjectCodeFromLineText(descRaw);
  const firstLine = descRaw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean) || "";

  let cleanedName = firstLine;
  if (projectCode && cleanedName) {
    const escaped = projectCode.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const leadingRe = new RegExp(`^(?:\\[|\\()?\\s*${escaped}\\s*(?:\\]|\\))?\\s*(?:[:\\-–—]\\s*)?`, "i");
    const trailingRe = new RegExp(`(?:\\s*[:\\-–—]\\s*)?(?:\\[|\\()?\\s*${escaped}\\s*(?:\\]|\\))?\\s*$`, "i");
    cleanedName = cleanedName.replace(leadingRe, "").replace(trailingRe, "");
  }
  cleanedName = cleanedName.replace(/\s+/g, " ").trim();
  const jobName = cleanedName || String(parentInvoice?.job || "").trim();

  const amount = Math.round(parseLineMoney_(line?.amount ?? line?.amountGbp ?? line?.a) * 100) / 100;
  const detectedRechargedAmount = line?.isRecharged ? Math.abs(amount) : 0;
  const parentVat = parseLineMoney_(parentInvoice?.vatAmount ?? parentInvoice?.vatIncluded);
  const hasVat = Math.abs(parentVat) > 0.005;
  const vatAmount = hasVat
    ? (Math.abs(amount) > 0.005 ? Math.round(Math.abs(amount) * 0.2 * 100) / 100 : Math.abs(parentVat))
    : 0;

  return {
    jobName,
    projectCode,
    amount,
    detectedRechargedAmount,
    vatAmount,
  };
}

const parsePlacementDate_ = (val) => {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
  const parsed = parseSheetDate(val);
  if (parsed && !isNaN(parsed.getTime())) return parsed;
  const d = new Date(val);
  return isNaN(d.getTime()) ? null : d;
};

const formatPlacementDateShort_ = (d) => {
  if (!d || isNaN(d.getTime())) return "";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getDate()}-${months[d.getMonth()]}-${d.getFullYear()}`;
};

/**
 * Evaluates whether an invoice's sentDate falls materially outside a target job or retainer month's date window.
 */
export function evaluateInvoicePlacementDateMismatch({
  invoiceList = [],
  job = null,
  isRetainer = false,
  isVarRetainer = false,
} = {}) {
  const parentRow = job?.rows?.[0] || null;
  const effectiveVarRet = Boolean(
    isVarRetainer ||
    job?.isVariableRetainer ||
    parentRow?.isVariableRetainer ||
    isVariableRetainerRow(parentRow || job)
  );
  const typeStr = String(
    parentRow?.projectRetainer || job?.projectRetainer || job?.type || ""
  ).trim().toLowerCase();
  const effectiveIsRetainer = Boolean(isRetainer || effectiveVarRet || typeStr.includes("retainer"));

  const rawStart = parentRow?.startDate || job?.startDate || "";
  const rawEnd = parentRow?.endDate || job?.endDate || "";
  const jobStart = parsePlacementDate_(rawStart);
  const jobEnd = isNoEndDateSentinel(rawEnd) ? null : parsePlacementDate_(rawEnd);
  if (!jobStart && !jobEnd) return null;

  const isSingleMonthRetainerWindow = Boolean(
    effectiveVarRet ||
    (effectiveIsRetainer &&
      jobStart &&
      jobEnd &&
      jobStart.getFullYear() === jobEnd.getFullYear() &&
      jobStart.getMonth() === jobEnd.getMonth())
  );

  let worst = null;
  const list = Array.isArray(invoiceList) ? invoiceList : [];
  for (const inv of list) {
    const invDate = parsePlacementDate_(inv?.sentDate);
    if (!invDate) continue;
    if (isSingleMonthRetainerWindow && jobStart) {
      const monthDiff = (invDate.getFullYear() - jobStart.getFullYear()) * 12 + (invDate.getMonth() - jobStart.getMonth());
      const absMonths = Math.abs(monthDiff);
      if (absMonths >= 2) {
        const diffYear = invDate.getFullYear() !== jobStart.getFullYear();
        const requireAck = absMonths >= 3 || diffYear;
        const candidate = {
          invNo: inv?.invoiceNo || "",
          invDateStr: formatPlacementDateShort_(invDate),
          jobWindowStr: rawEnd ? `${rawStart} to ${rawEnd}` : rawStart,
          absMonths,
          diffYear,
          requireAck,
          isRetainerMonth: true,
          message: `Invoice #${inv?.invoiceNo || "N/A"} is dated ${formatPlacementDateShort_(invDate)}, which is ${absMonths} month${absMonths === 1 ? "" : "s"} ${monthDiff > 0 ? "after" : "before"} this retainer month (${rawStart}${rawEnd ? ` to ${rawEnd}` : ""}).`,
        };
        if (!worst || candidate.absMonths > worst.absMonths) worst = candidate;
      }
    } else {
      const msPerDay = 86400000;
      if (jobStart && invDate.getTime() < jobStart.getTime() - 60 * msPerDay) {
        const daysBefore = Math.round((jobStart.getTime() - invDate.getTime()) / msPerDay);
        const requireAck = daysBefore > 90;
        const candidate = {
          invNo: inv?.invoiceNo || "",
          invDateStr: formatPlacementDateShort_(invDate),
          jobWindowStr: rawEnd ? `${rawStart} to ${rawEnd}` : rawStart,
          absMonths: Math.max(2, Math.round(daysBefore / 30)),
          requireAck,
          isRetainerMonth: false,
          message: `Invoice #${inv?.invoiceNo || "N/A"} is dated ${formatPlacementDateShort_(invDate)}, which is ${daysBefore} days before the job start date (${rawStart}).`,
        };
        if (!worst || candidate.absMonths > worst.absMonths) worst = candidate;
      } else if (jobEnd && invDate.getTime() > jobEnd.getTime() + 90 * msPerDay) {
        const daysAfter = Math.round((invDate.getTime() - jobEnd.getTime()) / msPerDay);
        const requireAck = daysAfter > 120;
        const candidate = {
          invNo: inv?.invoiceNo || "",
          invDateStr: formatPlacementDateShort_(invDate),
          jobWindowStr: rawStart ? `${rawStart} to ${rawEnd}` : rawEnd,
          absMonths: Math.max(3, Math.round(daysAfter / 30)),
          requireAck,
          isRetainerMonth: false,
          message: `Invoice #${inv?.invoiceNo || "N/A"} is dated ${formatPlacementDateShort_(invDate)}, which is ${daysAfter} days after the job end date (${rawEnd}).`,
        };
        if (!worst || candidate.absMonths > worst.absMonths) worst = candidate;
      }
    }
  }
  return worst;
}




