// @ts-check
/**
 * ============================================================================
 * PURE DETERMINISTIC AP / EXPENSE PAYMENT DATE ENGINE
 * (`utils/expensePaymentDateEngine.js`)
 * ============================================================================
 * Shared pure-JS module (safe for both Node server services and React browser
 * components — zero server-only imports).
 *
 * Implements the 3-tier Accounts Payable payment timing precedence model
 * mirroring `utils/invoicePaymentDateEngine.js`:
 *   0. Actual paid date (`status === 'Paid'` or settled part-paid leg)
 *   1. User override date (+ optional note, Mon-Thu +1d / Fri-Sun -> Mon grace)
 *   2. Scheduled AP payment run (`weekly_weekday` or `monthly_days`)
 *   3. Contractual terms due date (strictly governs AP "Overdue")
 *
 * Passed-date transitions:
 *   - Active override inside reconciliation grace window -> stays active,
 *     clamped to `todayYmd` for cashflow so it never drops out of open forecasts.
 *   - Override past grace window unpaid -> `overrideStatus = "lapsed"`
 *     (preserving `overridePaymentDateYmd` & `overrideNote` as a missed
 *     payment-plan signal) and rolls cashflow to `todayYmd + stalePushDays`
 *     (`paymentDateSource = "lapsed_override_rolled"`).
 *   - Scheduled run mode (`weekly_weekday` / `monthly_days`):
 *       * snaps `termsDueDateYmd` forward to the next configured run day.
 *       * if that run date is in the past and `rollPastDueToFuture` is true,
 *         rolls forward to the next scheduled run `>= todayYmd + stalePushDays`
 *         (`paymentDateSource = "rolled"`).
 *   - Terms mode:
 *       * `termsDueDateYmd < todayYmd` -> rolls to `todayYmd + stalePushDays`
 *         (`paymentDateSource = "rolled"`).
 * ============================================================================
 */

import {
  normalizePaymentDateYmd,
  addDaysYmd,
  diffDaysYmd,
  computeOverrideGraceDeadlineYmd,
  hasOverrideDateLapsed,
} from "./invoicePaymentDateEngine.js";

export {
  normalizePaymentDateYmd,
  addDaysYmd,
  diffDaysYmd,
  computeOverrideGraceDeadlineYmd,
  hasOverrideDateLapsed,
};

const MS_PER_DAY = 86_400_000;
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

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
  if (y < 1990 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d <= 0 || d > 31) return NaN;
  return Date.UTC(y, mo - 1, d);
}

function msToYmd(ms) {
  if (!Number.isFinite(ms)) return "";
  const dt = new Date(ms);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

function lastDayOfUtcMonth(year, month1) {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

/**
 * Normalizes a tenant's AP payment-run schedule configuration.
 *
 * @param {any} raw
 * @returns {{ mode: "terms" | "weekly_weekday" | "monthly_days", weekday: number, monthDays: number[] }}
 */
export function normalizeApPaymentRunConfig(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const modeRaw = String(src.mode || "terms").trim().toLowerCase();
  /** @type {"terms" | "weekly_weekday" | "monthly_days"} */
  const mode =
    modeRaw === "weekly_weekday" || modeRaw === "weekly"
      ? "weekly_weekday"
      : modeRaw === "monthly_days" || modeRaw === "monthly"
        ? "monthly_days"
        : "terms";

  const weekday = clampInt(src.weekday !== undefined ? src.weekday : 5, 1, 5);

  const rawDays = Array.isArray(src.monthDays) ? src.monthDays : [28];
  const daySet = new Set();
  for (const d of rawDays) {
    const n = Math.round(Number(d));
    if (Number.isFinite(n) && n >= 1 && n <= 31) daySet.add(n);
  }
  const monthDays = daySet.size > 0 ? [...daySet].sort((a, b) => a - b).slice(0, 6) : [28];

  return { mode, weekday, monthDays };
}

/**
 * Snaps `baselineDueYmd` forward to the next configured AP payment run date
 * (`>= baselineDueYmd`). Returns `baselineDueYmd` unchanged when `mode === "terms"`.
 *
 * @param {string} baselineDueYmd
 * @param {any} runConfig
 * @returns {string}
 */
export function computeScheduledApRunDateYmd(baselineDueYmd, runConfig) {
  const base = normalizePaymentDateYmd(baselineDueYmd);
  if (!base) return "";
  const cfg = normalizeApPaymentRunConfig(runConfig);
  if (cfg.mode === "terms") return base;

  const ms = toUtcMs(base);
  if (!Number.isFinite(ms)) return base;

  if (cfg.mode === "weekly_weekday") {
    const dow = new Date(ms).getUTCDay(); // 0=Sun..6=Sat
    const targetDow = cfg.weekday; // 1=Mon..5=Fri
    let delta = (targetDow - dow + 7) % 7;
    if (delta === 0) return base;
    return msToYmd(ms + delta * MS_PER_DAY);
  }

  // monthly_days
  const parts = base.split("-").map(Number);
  const year = parts[0];
  const month1 = parts[1];
  const day = parts[2];

  // Try current month first
  for (const targetDay of cfg.monthDays) {
    const clamped = Math.min(targetDay, lastDayOfUtcMonth(year, month1));
    if (clamped >= day) {
      return `${year}-${String(month1).padStart(2, "0")}-${String(clamped).padStart(2, "0")}`;
    }
  }
  // Otherwise first configured day of next month
  const nextYear = month1 === 12 ? year + 1 : year;
  const nextMonth1 = month1 === 12 ? 1 : month1 + 1;
  const nextClamped = Math.min(cfg.monthDays[0], lastDayOfUtcMonth(nextYear, nextMonth1));
  return `${nextYear}-${String(nextMonth1).padStart(2, "0")}-${String(nextClamped).padStart(2, "0")}`;
}

/**
 * Deterministic resolver computing the winning effective AP payment date,
 * provenance source, overdue status (strictly vs contractual terms), and
 * lapsed-override state for any supplier bill, job expense, or contractor entry.
 *
 * @param {object} [params]
 * @param {string} [params.status]
 * @param {boolean} [params.isCreditNote]
 * @param {string} [params.receivedDateYmd]
 * @param {string} [params.termsDueDateYmd]
 * @param {number | string | null} [params.termsDays]
 * @param {string} [params.acctDueDateYmd]
 * @param {string} [params.acctPaidDateYmd]
 * @param {number | string | null} [params.defaultDaysToPay]
 * @param {any} [params.apPaymentRunConfig]
 * @param {string} [params.overridePaymentDateYmd]
 * @param {string} [params.overrideNote]
 * @param {string} [params.overrideStatus]
 * @param {string} [params.todayYmd]
 * @param {number | string | null} [params.stalePushDays]
 * @param {boolean} [params.rollPastDueToFuture]
 * @param {number | string | null} [params.existingDaysToPay]
 * @param {string} [params.existingPaymentDateYmd]
 * @param {string} [params.storedPaymentDateSource]
 * @param {boolean} [params.hasAttachedSlot]
 */
export function resolveExpensePaymentDates({
  status = "",
  isCreditNote = false,
  receivedDateYmd = "",
  termsDueDateYmd = "",
  termsDays = null,
  acctDueDateYmd = "",
  acctPaidDateYmd = "",
  defaultDaysToPay = 30,
  apPaymentRunConfig = null,
  overridePaymentDateYmd = "",
  overrideNote = "",
  overrideStatus = "",
  todayYmd = "",
  stalePushDays = 7,
  rollPastDueToFuture = true,
  existingDaysToPay = null,
  existingPaymentDateYmd = "",
  storedPaymentDateSource = "",
  hasAttachedSlot = false,
} = {}) {
  const cleanStatus = String(status || "").trim();
  const statusLower = cleanStatus.toLowerCase();
  const isPartPaidSettled =
    (statusLower.includes("part-paid") || statusLower.includes("part paid")) &&
    !statusLower.includes("balance") &&
    (statusLower.includes("paid") || statusLower.includes("settled"));
  const isPaid = statusLower === "paid" || isPartPaidSettled;
  const isOpenBill =
    !isPaid &&
    (statusLower === "received" ||
      statusLower === "authorised" ||
      statusLower === "authorized" ||
      statusLower === "open" ||
      statusLower === "approved" ||
      statusLower.includes("part-paid") ||
      statusLower.includes("part paid"));
  const isDraftOrPlaceholder =
    statusLower === "" ||
    statusLower === "none" ||
    statusLower === "draft" ||
    statusLower === "placeholder";

  const cleanRec = normalizePaymentDateYmd(receivedDateYmd);
  const cleanToday = normalizePaymentDateYmd(todayYmd);
  const cleanAcctDue = normalizePaymentDateYmd(acctDueDateYmd);
  const cleanTermsDueIn = normalizePaymentDateYmd(termsDueDateYmd);
  const cleanPaid = normalizePaymentDateYmd(acctPaidDateYmd);
  const cleanOverride = normalizePaymentDateYmd(overridePaymentDateYmd);
  const cleanExistingPayDate = normalizePaymentDateYmd(existingPaymentDateYmd);
  const cleanOverrideNote = String(overrideNote || "").trim().slice(0, 240);
  const runCfg = normalizeApPaymentRunConfig(apPaymentRunConfig);

  const safeDefaultDays =
    Number.isFinite(Number(defaultDaysToPay)) && Number(defaultDaysToPay) >= 0
      ? clampInt(defaultDaysToPay, 0, 365)
      : 30;
  const safePushDays =
    Number.isFinite(Number(stalePushDays)) && Number(stalePushDays) >= 0
      ? clampInt(stalePushDays, 0, 120)
      : 7;

  // 1) Contractual Terms due date & termsDaysToPay
  let resolvedTermsDue = cleanAcctDue || cleanTermsDueIn || "";
  let resolvedTermsDays = null;

  if (termsDays !== null && termsDays !== undefined && termsDays !== "" && Number.isFinite(Number(termsDays))) {
    const tNum = Number(termsDays);
    if (tNum >= 0 && tNum <= 3650) resolvedTermsDays = Math.round(tNum);
  }

  if (cleanRec && resolvedTermsDue) {
    const diff = diffDaysYmd(cleanRec, resolvedTermsDue);
    if (diff !== null && diff >= 0 && diff <= 3650) {
      resolvedTermsDays = diff;
    }
  } else if (resolvedTermsDue && resolvedTermsDays === null) {
    resolvedTermsDays = safeDefaultDays;
  } else if (cleanRec && !resolvedTermsDue) {
    if (resolvedTermsDays === null) {
      if (
        existingDaysToPay !== null &&
        existingDaysToPay !== undefined &&
        existingDaysToPay !== "" &&
        Number.isFinite(Number(existingDaysToPay)) &&
        Number(existingDaysToPay) >= 0 &&
        Number(existingDaysToPay) <= 3650
      ) {
        resolvedTermsDays = Math.round(Number(existingDaysToPay));
      } else if (cleanExistingPayDate) {
        const diffEx = diffDaysYmd(cleanRec, cleanExistingPayDate);
        resolvedTermsDays = diffEx !== null && diffEx >= 0 && diffEx <= 3650 ? diffEx : safeDefaultDays;
      } else {
        resolvedTermsDays = safeDefaultDays;
      }
    }
    resolvedTermsDue = addDaysYmd(cleanRec, resolvedTermsDays);
  } else if (!resolvedTermsDue && cleanExistingPayDate) {
    resolvedTermsDue = cleanExistingPayDate;
  }

  if (resolvedTermsDays === null) resolvedTermsDays = safeDefaultDays;

  // 2) Scheduled AP payment-run date (when runCfg.mode !== 'terms')
  const hasScheduledRun = runCfg.mode !== "terms" && Boolean(resolvedTermsDue) && !isCreditNote;
  const scheduledRunDateYmd = hasScheduledRun
    ? computeScheduledApRunDateYmd(resolvedTermsDue, runCfg)
    : "";

  // 3) Overdue check — strictly anchored to contractual terms due date
  let isOverdue = false;
  let overdueDays = 0;
  if (!isCreditNote && isOpenBill && resolvedTermsDue && cleanToday && resolvedTermsDue < cleanToday) {
    const diff = diffDaysYmd(resolvedTermsDue, cleanToday);
    if (diff !== null && diff > 0) {
      isOverdue = true;
      overdueDays = diff;
    }
  }

  // 4) Settled (Paid) bill — actual paid date wins while preserving history
  if (isPaid) {
    let actualDate = cleanPaid || cleanExistingPayDate;
    let actualDays = resolvedTermsDays;
    if (
      isPartPaidSettled &&
      cleanRec &&
      existingDaysToPay !== null &&
      existingDaysToPay !== undefined &&
      existingDaysToPay !== "" &&
      Number.isFinite(Number(existingDaysToPay))
    ) {
      actualDays = Math.max(0, Math.round(Number(existingDaysToPay)));
      actualDate = addDaysYmd(cleanRec, actualDays);
    } else if (actualDate && cleanRec) {
      const diff = diffDaysYmd(cleanRec, actualDate);
      if (diff !== null && diff >= 0) actualDays = diff;
    } else if (!actualDate && cleanRec) {
      const fallbackDays =
        existingDaysToPay !== null &&
        existingDaysToPay !== undefined &&
        existingDaysToPay !== "" &&
        Number.isFinite(Number(existingDaysToPay))
          ? Math.max(0, Math.round(Number(existingDaysToPay)))
          : resolvedTermsDays;
      actualDate = addDaysYmd(cleanRec, fallbackDays);
      actualDays = fallbackDays;
    }
    return {
      effectivePaymentDateYmd: actualDate,
      effectiveDaysToPay: actualDays,
      paymentDateKind: "actual",
      paymentDateSource: "actual",
      termsDueDateYmd: resolvedTermsDue,
      termsDaysToPay: resolvedTermsDays,
      scheduledRunDateYmd,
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

  // 5) Unpaid bill — resolve effective cashflow payment date & source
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
      effectiveDateYmd = hasScheduledRun
        ? computeScheduledApRunDateYmd(rolledDateYmd || cleanToday, runCfg)
        : rolledDateYmd || cleanToday;
    } else if (lapsedNow) {
      resolvedOverrideStatus = "lapsed";
      hasLapsedOverride = true;
      paymentDateSource = "lapsed_override_rolled";
      effectiveDateYmd =
        hasAttachedSlot && cleanRec && slotDaysNum !== null && cleanStoredSource === "lapsed_override_rolled"
          ? addDaysYmd(cleanRec, slotDaysNum)
          : cleanOverride;
    } else {
      resolvedOverrideStatus = "active";
      hasActiveOverride = true;
      paymentDateSource = "override";
      effectiveDateYmd =
        rollPastDueToFuture && cleanToday && cleanOverride < cleanToday
          ? cleanToday
          : cleanOverride;
    }
  } else if (isCreditNote) {
    effectiveDateYmd = resolvedTermsDue || cleanRec;
    paymentDateSource = "terms";
  } else if (
    hasAttachedSlot &&
    cleanRec &&
    slotDaysNum !== null &&
    (cleanStoredSource === "rolled" || cleanStoredSource === "lapsed_override_rolled") &&
    !rollPastDueToFuture
  ) {
    effectiveDateYmd = addDaysYmd(cleanRec, slotDaysNum);
    paymentDateSource = cleanStoredSource;
  } else if (hasScheduledRun && scheduledRunDateYmd) {
    if (cleanToday && scheduledRunDateYmd < cleanToday && rollPastDueToFuture && (isOpenBill || isDraftOrPlaceholder)) {
      effectiveDateYmd = computeScheduledApRunDateYmd(rolledDateYmd || cleanToday, runCfg);
      paymentDateSource = "rolled";
    } else {
      effectiveDateYmd = scheduledRunDateYmd;
      paymentDateSource = "scheduled_run";
    }
  } else {
    const termsInPast = Boolean(resolvedTermsDue && cleanToday && resolvedTermsDue < cleanToday);
    if (termsInPast && rollPastDueToFuture && cleanToday && (isOpenBill || isDraftOrPlaceholder)) {
      effectiveDateYmd = rolledDateYmd || cleanToday;
      paymentDateSource = "rolled";
    } else if (!rollPastDueToFuture && hasAttachedSlot && cleanRec && slotDaysNum !== null) {
      effectiveDateYmd = addDaysYmd(cleanRec, slotDaysNum);
      paymentDateSource = "terms";
    } else {
      effectiveDateYmd = resolvedTermsDue || cleanExistingPayDate || (cleanRec ? addDaysYmd(cleanRec, resolvedTermsDays) : "");
      paymentDateSource = "terms";
    }
  }

  let effectiveDaysToPay = resolvedTermsDays;
  if (cleanRec && effectiveDateYmd) {
    const diff = diffDaysYmd(cleanRec, effectiveDateYmd);
    if (diff !== null && diff >= 0) {
      effectiveDaysToPay = diff;
    }
  }

  return {
    effectivePaymentDateYmd: effectiveDateYmd,
    effectiveDaysToPay,
    paymentDateKind: "due",
    paymentDateSource,
    termsDueDateYmd: resolvedTermsDue,
    termsDaysToPay: resolvedTermsDays,
    scheduledRunDateYmd,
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
 *
 * @param {string} source
 * @returns {string}
 */
export function formatExpensePaymentDateSourceShortLabel(source) {
  switch (String(source || "").trim().toLowerCase()) {
    case "override":
      return "Custom";
    case "lapsed_override_rolled":
      return "Missed plan";
    case "scheduled_run":
      return "Payment run";
    case "rolled":
      return "Rolled";
    case "terms":
      return "Terms";
    case "actual":
    default:
      return "";
  }
}

/**
 * Clean sentence-case full label for detail modals and tooltips.
 *
 * @param {string} source
 * @returns {string}
 */
export function formatExpensePaymentDateSourceLongLabel(source) {
  switch (String(source || "").trim().toLowerCase()) {
    case "override":
      return "Custom date";
    case "lapsed_override_rolled":
      return "Missed planned date (rolled)";
    case "scheduled_run":
      return "Scheduled payment run";
    case "rolled":
      return "Auto-rolled overdue";
    case "terms":
      return "Supplier terms";
    case "actual":
      return "Paid date";
    default:
      return "Expected date";
  }
}
