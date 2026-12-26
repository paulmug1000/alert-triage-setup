/**
 * ============================================================================
 * OUTGOINGS CASH SCHEDULE & EFFECTIVE VAT HELPERS
 * (`utils/outgoingsCashScheduleHelpers.js`)
 * ============================================================================
 * Pure JS, zero server-only imports — safe for browser components, API routes,
 * and Node services.
 * ============================================================================
 */

export const VALID_CASH_SCHEDULE_MODES = new Set([
  "follow_pnl",
  "annual",
  "quarterly",
  "custom_ym",
]);

const ISO_YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_CUSTOM_YM_ENTRIES = 120;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round4(n) {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

function toFiniteNumOrZero(val) {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Normalizes an effective recoverable VAT rate fraction (`0..1`) or `null`
 * (when null/blank, inherits the tenant's standard VAT rate when VAT = "Yes").
 */
export function normalizeEffectiveVatRate(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "string") {
    const cleaned = val.replace(/%/g, "").trim();
    if (!cleaned) return null;
    const n = Number(cleaned);
    if (!Number.isFinite(n)) return null;
    const frac = n < 0 ? 0 : n > 1 ? Math.min(1, n / 100) : n;
    return round4(frac);
  }
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  const clamped = Math.max(0, Math.min(1, n));
  return round4(clamped);
}

/**
 * Normalizes an optional intra-month payment day override for the 13-week
 * cashflow forecast: `null` (auto from history), integer `1..28`, or `"last"`.
 */
export function normalizeOutgoingPaymentDayOfMonth(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const s = String(raw).trim().toLowerCase();
  if (!s || s === "auto") return null;
  if (s === "last") return "last";
  if (/^\d+$/.test(s)) {
    const n = parseInt(s, 10);
    if (n >= 1 && n <= 28) return n;
    if (n >= 29 && n <= 31) return "last";
  }
  return null;
}

/**
 * Sanitizes cash schedule mode, config, and effective VAT rate.
 */
export function normalizeOutgoingCashSchedule({
  cashScheduleMode = "follow_pnl",
  cashScheduleConfig = {},
  effectiveVatRate = null,
} = {}) {
  const rawMode = String(cashScheduleMode || "follow_pnl").trim().toLowerCase();
  const mode = VALID_CASH_SCHEDULE_MODES.has(rawMode) ? rawMode : "follow_pnl";
  const srcCfg = /** @type {any} */ (
    cashScheduleConfig && typeof cashScheduleConfig === "object" && !Array.isArray(cashScheduleConfig)
      ? cashScheduleConfig
      : {}
  );
  const cleanEffRate = normalizeEffectiveVatRate(effectiveVatRate);
  const paymentDayOfMonth = normalizeOutgoingPaymentDayOfMonth(srcCfg.paymentDayOfMonth);

  /** @type {Record<string, any>} */
  let config = {};
  if (mode === "annual") {
    const pmRaw = parseInt(String(srcCfg.paymentMonth1 ?? 4), 10);
    const paymentMonth1 = Number.isInteger(pmRaw) && pmRaw >= 1 && pmRaw <= 12 ? pmRaw : 4;
    const invoiceUpfront = srcCfg.invoiceUpfront !== false;
    config = { paymentMonth1, invoiceUpfront };
    if (
      srcCfg.annualAmountByFy &&
      typeof srcCfg.annualAmountByFy === "object" &&
      !Array.isArray(srcCfg.annualAmountByFy)
    ) {
      const annualAmountByFy = {};
      let count = 0;
      for (const [k, v] of Object.entries(srcCfg.annualAmountByFy)) {
        if (count >= 20) break;
        const ym = String(k || "").trim();
        if (!ISO_YM_RE.test(ym) || PROTOTYPE_KEYS.has(ym)) continue;
        if (v === null || v === undefined || v === "") continue;
        const num = Number(v);
        if (!Number.isFinite(num)) continue;
        annualAmountByFy[ym] = round2(num);
        count++;
      }
      if (count > 0) config.annualAmountByFy = annualAmountByFy;
    }
  } else if (mode === "quarterly") {
    const rawTiming = String(srcCfg.timing || "advance").trim().toLowerCase();
    const timing = rawTiming === "arrears" ? "arrears" : "advance";
    const invoiceUpfront = srcCfg.invoiceUpfront !== false;
    config = { timing, invoiceUpfront };
    if (Array.isArray(srcCfg.paymentMonths1) && srcCfg.paymentMonths1.length > 0) {
      const uniq = new Set();
      for (const rawM of srcCfg.paymentMonths1) {
        const m = parseInt(String(rawM), 10);
        if (Number.isInteger(m) && m >= 1 && m <= 12) uniq.add(m);
      }
      const sorted = [...uniq].sort((a, b) => a - b).slice(0, 4);
      if (sorted.length > 0) config.paymentMonths1 = sorted;
    }
  } else if (mode === "custom_ym") {
    const amountsByYm = {};
    const rawMap =
      srcCfg.amountsByYm && typeof srcCfg.amountsByYm === "object" && !Array.isArray(srcCfg.amountsByYm)
        ? srcCfg.amountsByYm
        : {};
    let count = 0;
    for (const [k, v] of Object.entries(rawMap)) {
      if (count >= MAX_CUSTOM_YM_ENTRIES) break;
      const ym = String(k || "").trim();
      if (!ISO_YM_RE.test(ym) || PROTOTYPE_KEYS.has(ym)) continue;
      if (v === null || v === undefined || v === "") continue;
      const num = Number(v);
      if (!Number.isFinite(num)) continue;
      amountsByYm[ym] = round2(num);
      count++;
    }
    config = { amountsByYm };
  }

  if (paymentDayOfMonth !== null) {
    config.paymentDayOfMonth = paymentDayOfMonth;
  }

  return {
    cashScheduleMode: mode,
    cashScheduleConfig: config,
    effectiveVatRate: cleanEffRate,
  };
}

/**
 * Extracts normalized cash schedule + effective VAT rate from a DB row or UI item,
 * falling back cleanly to `raw_scalars._cashSchedule` pre-Migration `0058`.
 */
export function extractOutgoingCashSchedule(item) {
  if (!item || typeof item !== "object") {
    return {
      cashScheduleMode: "follow_pnl",
      cashScheduleConfig: {},
      effectiveVatRate: null,
    };
  }
  const fallback =
    item?.raw_scalars?._cashSchedule && typeof item.raw_scalars._cashSchedule === "object"
      ? item.raw_scalars._cashSchedule
      : null;

  const rawMode =
    item.cash_schedule_mode !== undefined && item.cash_schedule_mode !== null && item.cash_schedule_mode !== ""
      ? item.cash_schedule_mode
      : item.cashScheduleMode !== undefined && item.cashScheduleMode !== null && item.cashScheduleMode !== ""
        ? item.cashScheduleMode
        : fallback?.mode || "follow_pnl";

  const hasExplicitColCfg =
    (item.cash_schedule_config &&
      typeof item.cash_schedule_config === "object" &&
      Object.keys(item.cash_schedule_config).length > 0) ||
    (item.cashScheduleConfig &&
      typeof item.cashScheduleConfig === "object" &&
      Object.keys(item.cashScheduleConfig).length > 0);

  const rawConfig = hasExplicitColCfg
    ? item.cash_schedule_config || item.cashScheduleConfig
    : fallback?.config || item.cash_schedule_config || item.cashScheduleConfig || {};

  const hasExplicitRate =
    (item.effective_vat_rate !== undefined && item.effective_vat_rate !== null && item.effective_vat_rate !== "") ||
    (item.effectiveVatRate !== undefined && item.effectiveVatRate !== null && item.effectiveVatRate !== "");

  const rawRate = hasExplicitRate
    ? item.effective_vat_rate !== undefined && item.effective_vat_rate !== null && item.effective_vat_rate !== ""
      ? item.effective_vat_rate
      : item.effectiveVatRate
    : fallback?.effectiveVatRate ?? null;

  return normalizeOutgoingCashSchedule({
    cashScheduleMode: rawMode,
    cashScheduleConfig: rawConfig,
    effectiveVatRate: rawRate,
  });
}

/**
 * Returns true when an outgoing item overrides the default P&L cash timing
 * or tenant standard VAT rate.
 */
export function hasCustomOutgoingCashScheduleOrVat(item) {
  const s = extractOutgoingCashSchedule(item);
  const hasDayOverride =
    s.cashScheduleConfig?.paymentDayOfMonth !== undefined &&
    s.cashScheduleConfig?.paymentDayOfMonth !== null;
  return s.cashScheduleMode !== "follow_pnl" || s.effectiveVatRate !== null || hasDayOverride;
}

/**
 * Returns true ONLY when an outgoing item alters MONTHLY cash timing or
 * effective VAT rate (excluding intra-month-only `paymentDayOfMonth`, which
 * does not affect monthly Cash/VAT rows on the Google Sheet).
 */
export function hasCustomOutgoingMonthlyCashOrVat(item) {
  const s = extractOutgoingCashSchedule(item);
  return s.cashScheduleMode !== "follow_pnl" || s.effectiveVatRate !== null;
}

/**
 * Builds DB column patches for `raw_scalars._cashSchedule` (and Migration 0058
 * columns when `schemaReady` is true).
 */
export function buildOutgoingCashScheduleDbColumns(
  existingRow,
  normalizedInput,
  schemaReady = false
) {
  const norm = normalizeOutgoingCashSchedule(normalizedInput || {});
  const hasDayOverride =
    norm.cashScheduleConfig?.paymentDayOfMonth !== undefined &&
    norm.cashScheduleConfig?.paymentDayOfMonth !== null;
  const isCustom = norm.cashScheduleMode !== "follow_pnl" || norm.effectiveVatRate !== null || hasDayOverride;
  const existingScalars =
    existingRow?.raw_scalars && typeof existingRow.raw_scalars === "object"
      ? { ...existingRow.raw_scalars }
      : {};
  if (isCustom) {
    existingScalars._cashSchedule = {
      mode: norm.cashScheduleMode,
      config: norm.cashScheduleConfig,
      effectiveVatRate: norm.effectiveVatRate,
    };
  } else {
    delete existingScalars._cashSchedule;
  }
  return {
    raw_scalars: existingScalars,
    ...(schemaReady
      ? {
          cash_schedule_mode: norm.cashScheduleMode,
          cash_schedule_config: norm.cashScheduleConfig,
          effective_vat_rate: norm.effectiveVatRate,
        }
      : {}),
  };
}

function getMonth1FromYm(ym) {
  const m = String(ym || "").match(/^\d{4}-(\d{2})$/);
  return m ? parseInt(m[1], 10) : 0;
}

/**
 * Resolves monthly gross cash outflow, cash-basis VAT, and accrual-basis VAT
 * vectors for an expense line item across `0..totalMonths-1`.
 *
 * When `cashScheduleMode === 'follow_pnl'` and `effectiveVatRate === null`,
 * returns `hasCustomCashOrVat: false` so callers execute the exact legacy
 * formula branch with 0.00p deviation.
 */
export function resolveOutgoingMonthlyCashAndVatVectors({
  vals = [],
  totalMonths = 0,
  fyMonths = null,
  payTiming = "Curr",
  invTiming = "Curr",
  vatYes = false,
  tenantVatRate = 0.2,
  schedule = null,
}) {
  const norm = normalizeOutgoingCashSchedule(schedule || {});
  const hasCustomCashOrVat = norm.cashScheduleMode !== "follow_pnl" || norm.effectiveVatRate !== null;
  const effectiveRate = !vatYes
    ? 0
    : norm.effectiveVatRate !== null
      ? norm.effectiveVatRate
      : toFiniteNumOrZero(tenantVatRate);

  const n = Math.max(0, Number(totalMonths) || vals.length || 0);
  const netCashBase = new Array(n).fill(0);
  const netAccrualVatBase = new Array(n).fill(0);

  if (norm.cashScheduleMode === "follow_pnl") {
    for (let m = 0; m < n; m++) {
      netCashBase[m] =
        payTiming === "Curr"
          ? toFiniteNumOrZero(vals[m])
          : payTiming === "Next" && m > 0
            ? toFiniteNumOrZero(vals[m - 1])
            : 0;
      netAccrualVatBase[m] =
        invTiming === "Curr"
          ? toFiniteNumOrZero(vals[m])
          : invTiming === "Next" && m > 0
            ? toFiniteNumOrZero(vals[m - 1])
            : 0;
    }
  } else if (norm.cashScheduleMode === "annual") {
    const paymentMonth1 = norm.cashScheduleConfig?.paymentMonth1 || 4;
    const annualByFy = norm.cashScheduleConfig?.annualAmountByFy || null;
    const fyCount = Math.ceil(n / 12);
    for (let fy = 0; fy < fyCount; fy++) {
      const fStart = fy * 12;
      const fEnd = Math.min(n, fStart + 12);
      const fyStartYm = fyMonths?.[fStart]?.ym || "";
      let fyTotal = 0;
      if (annualByFy && fyStartYm && Object.prototype.hasOwnProperty.call(annualByFy, fyStartYm)) {
        fyTotal = toFiniteNumOrZero(annualByFy[fyStartYm]);
      } else {
        for (let m = fStart; m < fEnd; m++) {
          fyTotal += toFiniteNumOrZero(vals[m]);
        }
      }
      let targetM = fStart;
      if (Array.isArray(fyMonths) && fyMonths.length >= fEnd) {
        const hit = fyMonths
          .slice(fStart, fEnd)
          .findIndex((fm) => getMonth1FromYm(fm?.ym) === paymentMonth1);
        if (hit >= 0) targetM = fStart + hit;
      }
      if (targetM >= 0 && targetM < n) {
        netCashBase[targetM] += fyTotal;
      }
    }
    const invoiceUpfront = norm.cashScheduleConfig?.invoiceUpfront !== false;
    for (let m = 0; m < n; m++) {
      netAccrualVatBase[m] = invoiceUpfront
        ? netCashBase[m]
        : invTiming === "Curr"
          ? toFiniteNumOrZero(vals[m])
          : invTiming === "Next" && m > 0
            ? toFiniteNumOrZero(vals[m - 1])
            : 0;
    }
  } else if (norm.cashScheduleMode === "quarterly") {
    const timing = norm.cashScheduleConfig?.timing === "arrears" ? "arrears" : "advance";
    const paymentMonthsSet =
      Array.isArray(norm.cashScheduleConfig?.paymentMonths1) &&
      norm.cashScheduleConfig.paymentMonths1.length > 0
        ? new Set(norm.cashScheduleConfig.paymentMonths1)
        : null;
    const fyCount = Math.ceil(n / 12);
    for (let fy = 0; fy < fyCount; fy++) {
      for (let q = 0; q < 4; q++) {
        const qStart = fy * 12 + q * 3;
        if (qStart >= n) break;
        const qEnd = Math.min(n, qStart + 3);
        let qSum = 0;
        for (let m = qStart; m < qEnd; m++) {
          qSum += toFiniteNumOrZero(vals[m]);
        }
        let targetM = timing === "arrears" ? qEnd - 1 : qStart;
        if (paymentMonthsSet && Array.isArray(fyMonths) && fyMonths.length >= qEnd) {
          const hit = fyMonths
            .slice(qStart, qEnd)
            .findIndex((fm) => paymentMonthsSet.has(getMonth1FromYm(fm?.ym)));
          if (hit >= 0) targetM = qStart + hit;
        }
        if (targetM >= 0 && targetM < n) {
          netCashBase[targetM] += qSum;
        }
      }
    }
    const invoiceUpfront = norm.cashScheduleConfig?.invoiceUpfront !== false;
    for (let m = 0; m < n; m++) {
      netAccrualVatBase[m] = invoiceUpfront
        ? netCashBase[m]
        : invTiming === "Curr"
          ? toFiniteNumOrZero(vals[m])
          : invTiming === "Next" && m > 0
            ? toFiniteNumOrZero(vals[m - 1])
            : 0;
    }
  } else if (norm.cashScheduleMode === "custom_ym") {
    const amountsByYm = norm.cashScheduleConfig?.amountsByYm || {};
    for (let m = 0; m < n; m++) {
      const ym = fyMonths?.[m]?.ym || "";
      if (ym && Object.prototype.hasOwnProperty.call(amountsByYm, ym)) {
        netCashBase[m] = toFiniteNumOrZero(amountsByYm[ym]);
      } else {
        netCashBase[m] = 0;
      }
      netAccrualVatBase[m] = netCashBase[m];
    }
  }

  const grossCashOut = new Array(n);
  const cashVat = new Array(n);
  const accrualVat = new Array(n);
  for (let m = 0; m < n; m++) {
    grossCashOut[m] = netCashBase[m] * (1 + effectiveRate);
    cashVat[m] = netCashBase[m] * effectiveRate;
    accrualVat[m] = netAccrualVatBase[m] * effectiveRate;
  }

  return {
    hasCustomCashOrVat,
    effectiveRate,
    grossCashOut,
    cashVat,
    accrualVat,
    schedule: norm,
  };
}
