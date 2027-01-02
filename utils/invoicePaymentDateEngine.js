/**
 * ============================================================================
 * PURE DETERMINISTIC INVOICE PAYMENT DATE ENGINE
 * (`utils/invoicePaymentDateEngine.js`)
 * ============================================================================
 * Shared pure-JS module (safe for both Node server services and React browser
 * components — zero server-only imports).
 *
 * Implements the 3-tier invoice payment timing precedence model:
 *   0. Actual paid date (`status === 'Paid'`)
 *   1. User override date (+ optional note, Mon-Thu +1d / Fri-Sun -> Mon grace)
 *   2. Predicted payment date (client median slippage vs contractual terms,
 *      requiring >= 3 paid sales invoices in trailing 18 months)
 *   3. Invoice terms due date (strictly governs credit-control "Overdue")
 *
 * Passed-date transitions:
 *   - Active override inside grace window -> stays active, clamped to todayYmd
 *     for cashflow so it never drops out of open forecasts.
 *   - Override past grace window unpaid -> `overrideStatus = "lapsed"`
 *     (preserving `overridePaymentDateYmd` & `overrideNote` as a missed
 *     promise signal) and rolls cashflow to `todayYmd + stalePushDays`
 *     (`paymentDateSource = "lapsed_override_rolled"`).
 *   - Predicted mode:
 *       * `predicted < today <= terms` -> fall back to `terms` (`"terms"`)
 *       * `terms < today <= predicted` -> overdue vs terms, keep `predicted`
 *       * `today > max(terms, predicted)`:
 *           - if `p75 >= today` -> step to `p75` (`"predicted"`)
 *           - else roll to `today + stalePushDays` (`"rolled"`)
 *   - Terms mode:
 *       * `terms < today` -> roll to `today + stalePushDays` (`"rolled"`)
 * ============================================================================
 */

import { isNoClientNamePlaceholder } from "./noClientNameHelpers.js";

export const MIN_PREDICTION_SAMPLE_COUNT = 3;
export const DEFAULT_EXPECTED_PAYMENT_DATE_MODE = "predicted";
const MS_PER_DAY = 86_400_000;
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CORPORATE_SUFFIX_TOKENS = new Set([
  "limited",
  "ltd",
  "llp",
  "plc",
  "inc",
  "incorporated",
  "corp",
  "corporation",
  "co",
  "company",
  "llc",
  "gmbh",
  "pty",
]);

function clampInt(val, min, max) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function toUtcMs(ymd) {
  const m = YMD_RE.exec(String(ymd || "").trim());
  if (!m) return NaN;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 1990 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return NaN;
  return Date.UTC(y, mo - 1, d);
}

function msToYmd(ms) {
  if (!Number.isFinite(ms)) return "";
  const dt = new Date(ms);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

export function normalizePaymentDateYmd(raw) {
  if (raw === null || raw === undefined || raw === "") return "";
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return "";
    return `${raw.getFullYear()}-${String(raw.getMonth() + 1).padStart(2, "0")}-${String(raw.getDate()).padStart(2, "0")}`;
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 25000 && raw <= 95000) {
    return msToYmd(Math.round((Math.floor(raw) - 25569) * MS_PER_DAY));
  }
  const s = String(raw).replace(/^'/, "").trim();
  if (!s || s === "-" || s === "—") return "";

  const msJson = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(s);
  if (msJson) {
    const epochMs = Number(msJson[1]);
    if (!Number.isFinite(epochMs)) return "";
    const d = new Date(epochMs);
    if (Number.isNaN(d.getTime())) return "";
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  }

  if (/^\d{4,5}(?:\.\d+)?$/.test(s)) {
    const serial = Number(s);
    if (Number.isFinite(serial) && serial >= 25000 && serial <= 95000) {
      return msToYmd(Math.round((Math.floor(serial) - 25569) * MS_PER_DAY));
    }
    return "";
  }

  const formatValidYmd_ = (y, mo, d) => {
    if (!(y >= 1990 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return "";
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mo || dt.getUTCDate() !== d) return "";
    return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  };

  const iso = /^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/.exec(s);
  if (iso) {
    return formatValidYmd_(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  }

  const uk = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s);
  if (uk) {
    let y = Number(uk[3]);
    if (y < 100) y += 2000;
    return formatValidYmd_(y, Number(uk[2]), Number(uk[1]));
  }

  const dmy = /^(\d{1,2})[\s\-\/]([a-zA-Z]{3,9})[\s\-\/](\d{2,4})$/.exec(s);
  if (dmy) {
    const months = {
      jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
      jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11,
    };
    const mo = months[dmy[2].toLowerCase()];
    let y = Number(dmy[3]);
    if (y < 100) y += 2000;
    return mo !== undefined ? formatValidYmd_(y, mo + 1, Number(dmy[1])) : "";
  }

  const parsed = Date.parse(s);
  if (!Number.isFinite(parsed)) return "";
  const dt = new Date(parsed);
  const hasExplicitTz = /T\d{2}:\d{2}|Z$|[+-]\d{2}:?\d{2}$/i.test(s);
  const y = hasExplicitTz ? dt.getUTCFullYear() : dt.getFullYear();
  const m = (hasExplicitTz ? dt.getUTCMonth() : dt.getMonth()) + 1;
  const d = hasExplicitTz ? dt.getUTCDate() : dt.getDate();
  if (y < 1990 || y > 2100) return "";
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function addDaysYmd(ymd, days) {
  const ms = toUtcMs(ymd);
  const dNum = Number(days);
  if (!Number.isFinite(ms) || !Number.isFinite(dNum)) return "";
  return msToYmd(ms + Math.round(dNum) * MS_PER_DAY);
}

export function diffDaysYmd(startYmd, endYmd) {
  const sMs = toUtcMs(startYmd);
  const eMs = toUtcMs(endYmd);
  if (!Number.isFinite(sMs) || !Number.isFinite(eMs)) return null;
  return Math.round((eMs - sMs) / MS_PER_DAY);
}

function normalizeCustomerKeyLocal(name) {
  const cleaned = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/\((?:uk|us|usa|eu|gb|group|holdings)\)/gi, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!cleaned) return "";
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  while (tokens.length > 1 && CORPORATE_SUFFIX_TOKENS.has(tokens[tokens.length - 1])) {
    tokens.pop();
  }
  return tokens.join(" ");
}

export function lookupCustomerPaymentStatPure(statsByCustomer, customerName) {
  if (!statsByCustomer || typeof statsByCustomer !== "object" || isNoClientNamePlaceholder(customerName)) return null;
  const key = normalizeCustomerKeyLocal(customerName);
  if (key && Object.prototype.hasOwnProperty.call(statsByCustomer, key)) {
    return statsByCustomer[key];
  }
  const rawKey = String(customerName || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (rawKey && rawKey !== key && Object.prototype.hasOwnProperty.call(statsByCustomer, rawKey)) {
    return statsByCustomer[rawKey];
  }
  return null;
}

function parseModeToken(val) {
  const s = String(val ?? "").trim().toLowerCase();
  if (s === "terms" || s === "invoice_terms" || s === "contractual") return "terms";
  if (s === "predicted" || s === "historical" || s === "client_avg" || s === "history") return "predicted";
  return "";
}

/**
 * Resolves the per-client expected payment date mode (`"predicted"` default
 * or `"terms"`).
 *
 * Precedence:
 *   1. Explicit `expectedPaymentDateMode` / `expected_payment_date_mode` on
 *      the root object, `automation_config.invoices`, `automation.invoices`,
 *      `key_info_extra`, or `keyInfoExtra`.
 *   2. Backwards compatibility for legacy callers/tests passing an explicit
 *      boolean `useHistoricalCustomerDaysOnPlaceholders: false` with no
 *      `expectedPaymentDateMode` anywhere.
 *   3. Default: `"predicted"`.
 */
export function resolveExpectedPaymentDateMode(source) {
  if (!source || typeof source !== "object") return DEFAULT_EXPECTED_PAYMENT_DATE_MODE;

  const candidates = [
    source.expectedPaymentDateMode,
    source.expected_payment_date_mode,
    source.automation_config?.invoices?.expectedPaymentDateMode,
    source.automation_config?.invoices?.expected_payment_date_mode,
    source.automation?.invoices?.expectedPaymentDateMode,
    source.automation?.invoices?.expected_payment_date_mode,
    source.key_info_extra?.expectedPaymentDateMode,
    source.key_info_extra?.expected_payment_date_mode,
    source.keyInfoExtra?.expectedPaymentDateMode,
    source.keyInfoExtra?.expected_payment_date_mode,
  ];
  for (const c of candidates) {
    const parsed = parseModeToken(c);
    if (parsed) return parsed;
  }

  // Legacy opt-in boolean fallback (preserves explicit `false` in older unit tests)
  const legacyFlags = [
    source.useHistoricalCustomerDaysOnPlaceholders,
    source.key_info_extra?.useHistoricalCustomerDaysOnPlaceholders,
    source.keyInfoExtra?.useHistoricalCustomerDaysOnPlaceholders,
  ];
  for (const flag of legacyFlags) {
    if (typeof flag === "boolean") {
      return flag ? "predicted" : "terms";
    }
  }

  return DEFAULT_EXPECTED_PAYMENT_DATE_MODE;
}

/**
 * Computes the bank-reconciliation grace deadline for a user-promised payment
 * date:
 *   - Mon–Thu: `D + 1` calendar day
 *   - Fri:     `D + 3` (through end of Monday)
 *   - Sat:     `D + 2` (through end of Monday)
 *   - Sun:     `D + 1` (through end of Monday)
 */
export function computeOverrideGraceDeadlineYmd(overrideDateYmd) {
  const ymd = normalizePaymentDateYmd(overrideDateYmd);
  if (!ymd) return "";
  const ms = toUtcMs(ymd);
  if (!Number.isFinite(ms)) return "";
  const dow = new Date(ms).getUTCDay(); // 0=Sun..6=Sat
  const graceDays = dow === 5 ? 3 : dow === 6 ? 2 : 1;
  return msToYmd(ms + graceDays * MS_PER_DAY);
}

/**
 * Returns true once `todayYmd` is strictly past the override's reconciliation
 * grace deadline.
 */
export function hasOverrideDateLapsed(overrideDateYmd, todayYmd) {
  const ov = normalizePaymentDateYmd(overrideDateYmd);
  const td = normalizePaymentDateYmd(todayYmd);
  if (!ov || !td) return false;
  const deadline = computeOverrideGraceDeadlineYmd(ov);
  if (!deadline) return false;
  return td > deadline;
}

/**
 * Computes predicted payment timing from customer historical stats using
 * median slippage vs contractual terms when `slippageSampleCount >= 3`,
 * falling back to `medianDaysToPay` / `p75DaysToPay` when prior due dates
 * were unavailable.
 */
export function computePredictedInvoiceTiming({
  sendDateYmd = "",
  termsDays = 30,
  termsDueDateYmd = "",
  customerStat = null,
  isCreditNote = false,
} = {}) {
  const empty = {
    hasPrediction: false,
    sampleCount: 0,
    predictedDaysToPay: null,
    predictedPaymentDateYmd: "",
    p75DaysToPay: null,
    p75PaymentDateYmd: "",
    usedSlippage: false,
    medianSlippageDays: null,
    medianDaysToPay: null,
  };
  if (isCreditNote || !customerStat || typeof customerStat !== "object") return empty;
  const sampleCount = Number(customerStat.sampleCount) || 0;
  if (sampleCount < MIN_PREDICTION_SAMPLE_COUNT) {
    return {
      ...empty,
      sampleCount,
      medianDaysToPay: Number.isFinite(Number(customerStat.medianDaysToPay))
        ? Math.round(Number(customerStat.medianDaysToPay))
        : null,
    };
  }

  const cleanSend = normalizePaymentDateYmd(sendDateYmd);
  const cleanTermsDue = normalizePaymentDateYmd(termsDueDateYmd);
  const diffContractual =
    cleanSend && cleanTermsDue ? diffDaysYmd(cleanSend, cleanTermsDue) : null;
  const contractualDays =
    diffContractual !== null && diffContractual >= 0 && diffContractual <= 365
      ? diffContractual
      : Number.isFinite(Number(termsDays)) && Number(termsDays) >= 0
        ? Math.min(365, Math.round(Number(termsDays)))
        : 30;

  const slipCount = Number(customerStat.slippageSampleCount) || 0;
  const medSlipRaw = customerStat.medianSlippageDays;
  const hasSlippage =
    slipCount >= MIN_PREDICTION_SAMPLE_COUNT &&
    medSlipRaw !== null &&
    medSlipRaw !== undefined &&
    Number.isFinite(Number(medSlipRaw));

  let predictedDays;
  let p75Raw;
  if (hasSlippage) {
    predictedDays = clampInt(contractualDays + Number(medSlipRaw), 0, 365);
    const p75SlipRaw = customerStat.p75SlippageDays;
    p75Raw =
      p75SlipRaw !== null && p75SlipRaw !== undefined && Number.isFinite(Number(p75SlipRaw))
        ? contractualDays + Number(p75SlipRaw)
        : Number(customerStat.p75DaysToPay);
  } else {
    const medRaw = Number(customerStat.medianDaysToPay);
    if (!Number.isFinite(medRaw)) return empty;
    predictedDays = clampInt(medRaw, 0, 365);
    p75Raw = Number(customerStat.p75DaysToPay);
  }

  const p75Days = clampInt(
    Number.isFinite(p75Raw) ? p75Raw : predictedDays,
    predictedDays,
    365
  );

  return {
    hasPrediction: true,
    sampleCount,
    predictedDaysToPay: predictedDays,
    predictedPaymentDateYmd: cleanSend ? addDaysYmd(cleanSend, predictedDays) : "",
    p75DaysToPay: p75Days,
    p75PaymentDateYmd: cleanSend ? addDaysYmd(cleanSend, p75Days) : "",
    usedSlippage: hasSlippage,
    medianSlippageDays: hasSlippage ? Math.round(Number(medSlipRaw)) : null,
    medianDaysToPay: Number.isFinite(Number(customerStat.medianDaysToPay))
      ? Math.round(Number(customerStat.medianDaysToPay))
      : predictedDays,
  };
}

/**
 * Resolves the per-client default days-to-pay setting (`automation_config.invoices.defaultDaysToPay`
 * with fallbacks to `default_days_to_pay`, `defaultDaysToPay`, `automation.invoices`, and
 * `key_info_extra`). Returns `fallback` (30) when unset or invalid.
 */
export function resolveTenantDefaultDaysToPay(source, fallback = 30) {
  const safeFallback =
    Number.isFinite(Number(fallback)) && Number(fallback) >= 0
      ? clampInt(fallback, 0, 365)
      : 30;
  if (!source || typeof source !== "object") return safeFallback;
  const candidates = [
    source.default_days_to_pay,
    source.defaultDaysToPay,
    source.automation_config?.invoices?.defaultDaysToPay,
    source.automation_config?.invoices?.default_days_to_pay,
    source.automation?.invoices?.defaultDaysToPay,
    source.automation?.invoices?.default_days_to_pay,
    source.key_info_extra?.defaultDaysToPay,
    source.keyInfoExtra?.defaultDaysToPay,
  ];
  for (const c of candidates) {
    if (c === null || c === undefined || c === "") continue;
    const cleaned = typeof c === "number" ? c : Number(String(c).replace(/[^\d.-]/g, ""));
    if (Number.isFinite(cleaned) && cleaned >= 0) {
      return clampInt(cleaned, 0, 365);
    }
  }
  return safeFallback;
}

/**
 * Returns true ONLY for unbilled automatic placeholder slots (`PLACE-*` /
 * `UNRECON-GAP-*`) with no linked accounting invoice and non-sent/non-paid status.
 * Manual placeholders (`""` / `MANUAL-INV-*`) return false so user-entered custom
 * `days_to_pay` values remain protected.
 */
export function isAutoPlaceholderInvoiceSlot(inv) {
  if (!inv || typeof inv !== "object") return false;
  if (inv.accounting_invoice_id || inv.accountingInvoiceId) return false;
  const st = String(inv.status || "").trim().toLowerCase();
  if (st === "sent" || st === "paid" || st.includes("part-paid") || st.includes("part paid")) {
    return false;
  }
  const ref = String(inv.invoice_ref ?? inv.invoiceRef ?? "").trim();
  return /^(?:PLACE-INV|UNRECON-GAP)/i.test(ref);
}

/**
 * Deterministic resolver computing the winning effective payment date,
 * provenance source, overdue state (strictly vs terms), and lapsed-override
 * status for any invoice or placeholder.
 */
export function resolveInvoicePaymentDates({
  status = "",
  isCreditNote = false,
  isPlaceholder = false,
  sendDateYmd = "",
  termsDueDateYmd = "",
  termsDays = null,
  acctDueDateYmd = "",
  acctPaidDateYmd = "",
  defaultDaysToPay = 30,
  expectedPaymentDateMode = DEFAULT_EXPECTED_PAYMENT_DATE_MODE,
  customerStat = null,
  overridePaymentDateYmd = "",
  overrideNote = "",
  overrideStatus = "",
  todayYmd = "",
  stalePushDays = 7,
  rollPastDueToFuture = true,
  existingDaysToPay = null,
  storedPredictedDateYmd = "",
  storedPredictedDaysToPay = null,
  storedPaymentDateSource = "",
  hasAttachedJobSlot = false,
} = {}) {
  const cleanStatus = String(status || "").trim();
  const statusLower = cleanStatus.toLowerCase();
  const isPartPaidSettled =
    (statusLower.includes("part-paid") || statusLower.includes("part paid")) &&
    !statusLower.includes("balance") &&
    (statusLower.includes("received") || /\(\s*paid\s*\)/.test(statusLower));
  const isPaid = statusLower === "paid" || isPartPaidSettled;
  const isSentOrPartPaid =
    !isPaid && (statusLower === "sent" || statusLower.includes("part-paid") || statusLower.includes("part paid"));
  const isDraftOrBlank =
    statusLower === "" || statusLower === "none" || statusLower === "draft";

  const cleanSend = normalizePaymentDateYmd(sendDateYmd);
  const cleanToday = normalizePaymentDateYmd(todayYmd);
  const cleanAcctDue = normalizePaymentDateYmd(acctDueDateYmd);
  const cleanTermsDueIn = normalizePaymentDateYmd(termsDueDateYmd);
  const cleanPaid = normalizePaymentDateYmd(acctPaidDateYmd);
  const cleanOverride = normalizePaymentDateYmd(overridePaymentDateYmd);
  const cleanOverrideNote = String(overrideNote || "").trim().slice(0, 240);
  const safeDefaultDays =
    Number.isFinite(Number(defaultDaysToPay)) && Number(defaultDaysToPay) >= 0
      ? clampInt(defaultDaysToPay, 0, 365)
      : 30;
  const safePushDays =
    Number.isFinite(Number(stalePushDays)) && Number(stalePushDays) >= 0
      ? clampInt(stalePushDays, 0, 120)
      : 7;
  const mode = parseModeToken(expectedPaymentDateMode) || DEFAULT_EXPECTED_PAYMENT_DATE_MODE;

  // 1) Resolve contractual Terms due date & termsDaysToPay
  let resolvedTermsDue = cleanAcctDue || cleanTermsDueIn || "";
  let resolvedTermsDays = null;

  if (termsDays !== null && termsDays !== undefined && termsDays !== "" && Number.isFinite(Number(termsDays))) {
    const tNum = Number(termsDays);
    if (tNum >= 0 && tNum <= 3650) resolvedTermsDays = Math.round(tNum);
  }

  if (cleanSend && resolvedTermsDue) {
    const diff = diffDaysYmd(cleanSend, resolvedTermsDue);
    if (diff !== null && diff >= 0 && diff <= 3650) {
      resolvedTermsDays = diff;
    }
  } else if (resolvedTermsDue && resolvedTermsDays === null) {
    resolvedTermsDays = safeDefaultDays;
  } else if (cleanSend && !resolvedTermsDue) {
    if (resolvedTermsDays === null) {
      const isManualStored = String(storedPaymentDateSource || "").trim().toLowerCase() === "manual";
      if (Boolean(isPlaceholder) && !isManualStored) {
        resolvedTermsDays = safeDefaultDays;
      } else if (
        existingDaysToPay !== null &&
        existingDaysToPay !== undefined &&
        existingDaysToPay !== "" &&
        Number.isFinite(Number(existingDaysToPay)) &&
        Number(existingDaysToPay) >= 0 &&
        Number(existingDaysToPay) <= 3650
      ) {
        resolvedTermsDays = Math.round(Number(existingDaysToPay));
      } else {
        resolvedTermsDays = safeDefaultDays;
      }
    }
    resolvedTermsDue = addDaysYmd(cleanSend, resolvedTermsDays);
  }

  if (resolvedTermsDays === null) resolvedTermsDays = safeDefaultDays;

  // 2) Compute live Predicted timing (or fall back to stored prediction snapshot)
  const pred = computePredictedInvoiceTiming({
    sendDateYmd: cleanSend,
    termsDays: resolvedTermsDays,
    termsDueDateYmd: resolvedTermsDue,
    customerStat,
    isCreditNote,
  });

  const cleanStoredPredDate = normalizePaymentDateYmd(storedPredictedDateYmd);
  const storedPredDaysNum =
    storedPredictedDaysToPay !== null &&
    storedPredictedDaysToPay !== undefined &&
    storedPredictedDaysToPay !== "" &&
    Number.isFinite(Number(storedPredictedDaysToPay))
      ? clampInt(storedPredictedDaysToPay, 0, 365)
      : null;

  const predictedDaysToPay = pred.hasPrediction
    ? pred.predictedDaysToPay
    : storedPredDaysNum;
  const predictedPaymentDateYmd = pred.hasPrediction
    ? pred.predictedPaymentDateYmd
    : cleanStoredPredDate ||
      (cleanSend && storedPredDaysNum !== null ? addDaysYmd(cleanSend, storedPredDaysNum) : "");
  const p75PaymentDateYmd = pred.hasPrediction ? pred.p75PaymentDateYmd : "";
  const p75DaysToPay = pred.hasPrediction ? pred.p75DaysToPay : null;
  const hasPrediction = Boolean(pred.hasPrediction || predictedPaymentDateYmd);

  // 3) Credit-control overdue check — strictly anchored to Terms due date
  let isOverdue = false;
  let overdueDays = 0;
  if (!isCreditNote && isSentOrPartPaid && resolvedTermsDue && cleanToday && resolvedTermsDue < cleanToday) {
    const diff = diffDaysYmd(resolvedTermsDue, cleanToday);
    if (diff !== null && diff > 0) {
      isOverdue = true;
      overdueDays = diff;
    }
  }

  // 4) Settled (Paid) invoice — actual paid date wins while preserving history
  if (isPaid) {
    let actualDate = cleanPaid;
    let actualDays = resolvedTermsDays;
    if (
      isPartPaidSettled &&
      cleanSend &&
      existingDaysToPay !== null &&
      existingDaysToPay !== undefined &&
      existingDaysToPay !== "" &&
      Number.isFinite(Number(existingDaysToPay))
    ) {
      actualDays = Math.max(0, Math.round(Number(existingDaysToPay)));
      actualDate = addDaysYmd(cleanSend, actualDays);
    } else if (cleanPaid && cleanSend) {
      const diff = diffDaysYmd(cleanSend, cleanPaid);
      if (diff !== null && diff >= 0) actualDays = diff;
    } else if (!actualDate && cleanSend) {
      const fallbackDays =
        existingDaysToPay !== null &&
        existingDaysToPay !== undefined &&
        existingDaysToPay !== "" &&
        Number.isFinite(Number(existingDaysToPay))
          ? Math.max(0, Math.round(Number(existingDaysToPay)))
          : resolvedTermsDays;
      actualDate = addDaysYmd(cleanSend, fallbackDays);
      actualDays = fallbackDays;
    }
    return {
      effectivePaymentDateYmd: actualDate,
      effectiveDaysToPay: actualDays,
      paymentDateKind: "actual",
      paymentDateSource: "actual",
      termsDueDateYmd: resolvedTermsDue,
      termsDaysToPay: resolvedTermsDays,
      predictedPaymentDateYmd,
      predictedDaysToPay,
      p75PaymentDateYmd,
      p75DaysToPay,
      hasPrediction,
      usedSlippage: pred.usedSlippage,
      customerSampleCount: pred.sampleCount,
      customerMedianDaysToPay: pred.medianDaysToPay,
      customerMedianSlippageDays: pred.medianSlippageDays,
      overridePaymentDateYmd: cleanOverride,
      overrideNote: cleanOverrideNote,
      overrideStatus: cleanOverride ? (overrideStatus === "lapsed" ? "lapsed" : "active") : "",
      hasActiveOverride: false,
      hasLapsedOverride: false,
      graceDeadlineYmd: cleanOverride ? computeOverrideGraceDeadlineYmd(cleanOverride) : "",
      isOverdue: false,
      overdueDays: 0,
    };
  }

  // 5) Unpaid invoice — resolve effective cashflow date & source
  const rolledDateYmd =
    cleanToday && rollPastDueToFuture
      ? addDaysYmd(cleanToday, safePushDays)
      : "";

  let effectiveDateYmd = "";
  let paymentDateSource = "terms";
  let resolvedOverrideStatus = "";
  let hasActiveOverride = false;
  let hasLapsedOverride = false;
  const graceDeadlineYmd = cleanOverride ? computeOverrideGraceDeadlineYmd(cleanOverride) : "";

  const slotDaysNum =
    existingDaysToPay !== null &&
    existingDaysToPay !== undefined &&
    existingDaysToPay !== "" &&
    Number.isFinite(Number(existingDaysToPay)) &&
    Number(existingDaysToPay) >= 0 &&
    Number(existingDaysToPay) <= 3650
      ? Math.round(Number(existingDaysToPay))
      : null;
  const cleanStoredSource = String(storedPaymentDateSource || "").trim().toLowerCase();

  if (cleanOverride) {
    const lapsedNow =
      !isCreditNote &&
      Boolean(cleanToday) &&
      (overrideStatus === "lapsed" || hasOverrideDateLapsed(cleanOverride, cleanToday));

    if (lapsedNow && rollPastDueToFuture && cleanToday) {
      resolvedOverrideStatus = "lapsed";
      hasLapsedOverride = true;
      paymentDateSource = "lapsed_override_rolled";
      effectiveDateYmd = rolledDateYmd || cleanToday;
    } else if (lapsedNow) {
      resolvedOverrideStatus = "lapsed";
      hasLapsedOverride = true;
      paymentDateSource = "lapsed_override_rolled";
      effectiveDateYmd =
        hasAttachedJobSlot && cleanSend && slotDaysNum !== null && cleanStoredSource === "lapsed_override_rolled"
          ? addDaysYmd(cleanSend, slotDaysNum)
          : cleanOverride;
    } else {
      resolvedOverrideStatus = "active";
      hasActiveOverride = true;
      paymentDateSource = "override";
      // During reconciliation grace day (override < today <= graceDeadline), clamp to todayYmd
      // so open 13-week cashflow keeps the expected inflow visible in Day 0.
      effectiveDateYmd =
        rollPastDueToFuture && cleanToday && cleanOverride < cleanToday
          ? cleanToday
          : cleanOverride;
    }
  } else if (isCreditNote) {
    effectiveDateYmd = resolvedTermsDue || cleanSend;
    paymentDateSource = "terms";
  } else if (
    hasAttachedJobSlot &&
    cleanSend &&
    slotDaysNum !== null &&
    (cleanStoredSource === "rolled" || cleanStoredSource === "lapsed_override_rolled") &&
    !rollPastDueToFuture
  ) {
    effectiveDateYmd = addDaysYmd(cleanSend, slotDaysNum);
    paymentDateSource = cleanStoredSource;
  } else if (
    hasAttachedJobSlot &&
    cleanSend &&
    slotDaysNum !== null &&
    cleanStoredSource === "manual" &&
    slotDaysNum !== resolvedTermsDays
  ) {
    // Only treat slotDaysNum as a deliberate override when explicitly tracked (B02b-13)
    effectiveDateYmd = addDaysYmd(cleanSend, slotDaysNum);
    paymentDateSource = "manual";
  } else {
    // Non-override baseline resolution
    const usePredictedBaseline = mode === "predicted" && hasPrediction && Boolean(predictedPaymentDateYmd);
    if (usePredictedBaseline) {
      const predInFuture = !cleanToday || predictedPaymentDateYmd >= cleanToday;
      const termsInFuture = Boolean(resolvedTermsDue && cleanToday && resolvedTermsDue >= cleanToday);

      if (predInFuture) {
        effectiveDateYmd = predictedPaymentDateYmd;
        paymentDateSource = "predicted";
      } else if (termsInFuture) {
        // Predicted date (early payer) passed, but contractual terms are still in the future
        effectiveDateYmd = resolvedTermsDue;
        paymentDateSource = "terms";
      } else if (p75PaymentDateYmd && cleanToday && p75PaymentDateYmd >= cleanToday) {
        // Both terms & median predicted passed; step to customer p75 tail if still ahead
        effectiveDateYmd = p75PaymentDateYmd;
        paymentDateSource = "predicted";
      } else if (rollPastDueToFuture && cleanToday && (isSentOrPartPaid || isDraftOrBlank)) {
        effectiveDateYmd = rolledDateYmd || cleanToday;
        paymentDateSource = "rolled";
      } else {
        effectiveDateYmd = predictedPaymentDateYmd || resolvedTermsDue;
        paymentDateSource = "predicted";
      }
    } else {
      // Terms mode (or < 3 paid invoices history)
      const termsInPast = Boolean(resolvedTermsDue && cleanToday && resolvedTermsDue < cleanToday);
      if (termsInPast && rollPastDueToFuture && cleanToday && (isSentOrPartPaid || isDraftOrBlank)) {
        effectiveDateYmd = rolledDateYmd || cleanToday;
        paymentDateSource = "rolled";
      } else if (!rollPastDueToFuture && hasAttachedJobSlot && cleanSend && slotDaysNum !== null) {
        effectiveDateYmd = addDaysYmd(cleanSend, slotDaysNum);
        paymentDateSource = "terms";
      } else {
        effectiveDateYmd = resolvedTermsDue || (cleanSend ? addDaysYmd(cleanSend, resolvedTermsDays) : "");
        paymentDateSource = "terms";
      }
    }
  }

  let effectiveDaysToPay = resolvedTermsDays;
  if (cleanSend && effectiveDateYmd) {
    const diff = diffDaysYmd(cleanSend, effectiveDateYmd);
    if (diff !== null && diff >= 0) {
      effectiveDaysToPay = diff;
    }
  } else if (paymentDateSource === "predicted" && predictedDaysToPay !== null) {
    effectiveDaysToPay = predictedDaysToPay;
  }

  return {
    effectivePaymentDateYmd: effectiveDateYmd,
    effectiveDaysToPay,
    paymentDateKind: "due",
    paymentDateSource,
    termsDueDateYmd: resolvedTermsDue,
    termsDaysToPay: resolvedTermsDays,
    predictedPaymentDateYmd,
    predictedDaysToPay,
    p75PaymentDateYmd,
    p75DaysToPay,
    hasPrediction,
    usedSlippage: pred.usedSlippage,
    customerSampleCount: pred.sampleCount,
    customerMedianDaysToPay: pred.medianDaysToPay,
    customerMedianSlippageDays: pred.medianSlippageDays,
    overridePaymentDateYmd: cleanOverride,
    overrideNote: cleanOverrideNote,
    overrideStatus: resolvedOverrideStatus,
    hasActiveOverride,
    hasLapsedOverride,
    graceDeadlineYmd,
    isOverdue,
    overdueDays,
  };
}

/**
 * Clean sentence-case micro-label for progressive-disclosure table captions.
 */
export function formatPaymentDateSourceShortLabel(source) {
  switch (String(source || "").trim().toLowerCase()) {
    case "override":
      return "Custom";
    case "lapsed_override_rolled":
      return "Missed promise";
    case "predicted":
      return "Client avg";
    case "rolled":
      return "Rolled";
    case "terms":
      return "Terms";
    case "actual":
    default:
      return "";
  }
}

export function formatPaymentDateSourceLongLabel(source) {
  switch (String(source || "").trim().toLowerCase()) {
    case "override":
      return "Custom date";
    case "lapsed_override_rolled":
      return "Missed promised date (rolled)";
    case "predicted":
      return "Client payment history";
    case "rolled":
      return "Auto-rolled overdue";
    case "terms":
      return "Invoice terms";
    case "actual":
      return "Paid date";
    default:
      return "Expected date";
  }
}
