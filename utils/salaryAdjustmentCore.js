/**
 * ============================================================================
 * TEMPORARY SALARY ADJUSTMENTS & UK STATUTORY LEAVE ENGINE
 * ============================================================================
 * Client- & server-safe pure calculation, validation, and schedule preview
 * module (`utils/salaryAdjustmentCore.js`). Strictly zero server-only imports.
 *
 * Supports 8 adjustment types:
 *   1. `maternity`       - UK SMP (6w @ 90% AWE, 33w @ min(flat, 90% AWE), 13w unpaid) + enhanced tiers
 *   2. `adoption`        - UK SAP (same statutory structure as SMP) + enhanced tiers
 *   3. `paternity`       - UK SPP (up to 2w @ min(flat, 90% AWE)) + enhanced tiers
 *   4. `shared_parental` - UK ShPP (up to 37w @ min(flat, 90% AWE)) + enhanced tiers
 *   5. `sick_leave`      - UK SSP (pre- & post-6 Apr 2026 rules) + company sick pay tiers
 *   6. `unpaid_leave`    - Calendar days, Mon–Fri working days, or specific unpaid days count
 *   7. `temp_fte`        - Temporary FTE / hours change (e.g. phased return)
 *   8. `temp_pay`        - Temporary %, fixed monthly, fixed annual, or target FTE salary
 * ============================================================================
 */

import {
  buildMonthMetaFromYm,
  computePayrollTaxesForMonthlySalaryCore,
  isEmployeeActiveInMonthSerial,
  prorateMonthlySalary,
  resolveStatutoryRatesForTaxYear,
  ukTaxYearCodeForSerial,
} from "./payrollCalcCore.js";
import { parseBudgetDateToSerial, resolveEffectiveSalaryForMonth } from "./budgetCalcHelper.js";

const MS_PER_DAY = 86400000;
const EXCEL_EPOCH_UTC_MS = Date.UTC(1899, 11, 30);
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const YM_RE = /^(\d{4})-(\d{2})$/;

export const MANAGED_ADJ_NOTE_PREFIX = "[Temporary adjustment]";

export function stripManagedAdjustmentNoteLines(noteStr) {
  const raw = String(noteStr || "");
  if (!raw) return "";
  return raw
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith(MANAGED_ADJ_NOTE_PREFIX))
    .join("\n")
    .trim();
}

export function mergeManagedAdjustmentNoteLines(existingNote, summaryLine) {
  const cleaned = stripManagedAdjustmentNoteLines(existingNote);
  const safeLine = summaryLine ? `${MANAGED_ADJ_NOTE_PREFIX} ${summaryLine}`.trim() : "";
  if (!safeLine) return cleaned;
  return cleaned ? `${cleaned}\n${safeLine}` : safeLine;
}

export const ADJUSTMENT_TYPES = Object.freeze({
  maternity: Object.freeze({
    id: "maternity",
    label: "Maternity leave",
    shortLabel: "Maternity",
    category: "family_leave",
    isStatutoryRecoverable: true,
    defaultWeeks: 52,
    defaultPaidStatutoryWeeks: 39,
    maxPaidStatutoryWeeks: 39,
    colorBg: "#fdf2f8",
    colorBorder: "#fbcfe8",
    colorText: "#9d174d",
  }),
  adoption: Object.freeze({
    id: "adoption",
    label: "Adoption leave",
    shortLabel: "Adoption",
    category: "family_leave",
    isStatutoryRecoverable: true,
    defaultWeeks: 52,
    defaultPaidStatutoryWeeks: 39,
    maxPaidStatutoryWeeks: 39,
    colorBg: "#fdf2f8",
    colorBorder: "#fbcfe8",
    colorText: "#9d174d",
  }),
  paternity: Object.freeze({
    id: "paternity",
    label: "Paternity leave",
    shortLabel: "Paternity",
    category: "family_leave",
    isStatutoryRecoverable: true,
    defaultWeeks: 2,
    defaultPaidStatutoryWeeks: 2,
    maxPaidStatutoryWeeks: 2,
    colorBg: "#eff6ff",
    colorBorder: "#bfdbfe",
    colorText: "#1d4ed8",
  }),
  shared_parental: Object.freeze({
    id: "shared_parental",
    label: "Shared parental leave",
    shortLabel: "Shared parental",
    category: "family_leave",
    isStatutoryRecoverable: true,
    defaultWeeks: 26,
    defaultPaidStatutoryWeeks: 37,
    maxPaidStatutoryWeeks: 37,
    colorBg: "#f5f3ff",
    colorBorder: "#ddd6fe",
    colorText: "#6d28d9",
  }),
  sick_leave: Object.freeze({
    id: "sick_leave",
    label: "Long-term sick leave",
    shortLabel: "Sick leave",
    category: "sick_leave",
    isStatutoryRecoverable: false,
    defaultWeeks: 8,
    maxPaidStatutoryWeeks: 28,
    colorBg: "#fff7ed",
    colorBorder: "#fed7aa",
    colorText: "#c2410c",
  }),
  unpaid_leave: Object.freeze({
    id: "unpaid_leave",
    label: "Unpaid leave",
    shortLabel: "Unpaid leave",
    category: "unpaid",
    isStatutoryRecoverable: false,
    defaultWeeks: 4,
    colorBg: "#f1f5f9",
    colorBorder: "#cbd5e1",
    colorText: "#334155",
  }),
  temp_fte: Object.freeze({
    id: "temp_fte",
    label: "Temporary FTE / hours change",
    shortLabel: "Temp FTE",
    category: "fte",
    isStatutoryRecoverable: false,
    defaultWeeks: 12,
    colorBg: "#ecfeff",
    colorBorder: "#a5f3fc",
    colorText: "#0e7490",
  }),
  temp_pay: Object.freeze({
    id: "temp_pay",
    label: "Temporary pay adjustment",
    shortLabel: "Temp pay",
    category: "pay",
    isStatutoryRecoverable: false,
    defaultWeeks: 12,
    colorBg: "#eef2ff",
    colorBorder: "#c7d2fe",
    colorText: "#3730a3",
  }),
});

export const ADJUSTMENT_TYPE_LIST = Object.freeze(Object.values(ADJUSTMENT_TYPES));
export const STATUTORY_FAMILY_TYPES = new Set(["maternity", "adoption", "paternity", "shared_parental"]);

export const DEFAULT_MATERNITY_POLICY = Object.freeze({
  enabled: false,
  schemeMode: "statutory", // "statutory" | "enhanced"
  enhancedTiers: [],
  erPensionOnNormalPayDuringPaidLeave: true,
  continuePensionDuringUnpaidLeave: false,
  applyPayRisesDuringLeave: true,
});

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function toFiniteNum(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  if (val === null || val === undefined || val === "") return fallback;
  const cleaned = String(val).replace(/[£$€%,\s]/g, "").trim();
  if (!cleaned) return fallback;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

export function isValidIsoDate(str) {
  const m = String(str || "").trim().match(ISO_DATE_RE);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === mo && dt.getUTCDate() === d;
}

export function serialToIsoDate(serial) {
  const n = Number(serial);
  if (!Number.isFinite(n)) return "";
  const dt = new Date(EXCEL_EPOCH_UTC_MS + Math.trunc(n) * MS_PER_DAY);
  if (Number.isNaN(dt.getTime())) return "";
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function isWeekdaySerial(serial) {
  const dt = new Date(EXCEL_EPOCH_UTC_MS + Math.trunc(Number(serial)) * MS_PER_DAY);
  const dow = dt.getUTCDay();
  return dow >= 1 && dow <= 5;
}

export function countWeekdaysInRange(startSerial, endSerial) {
  if (!Number.isFinite(startSerial) || !Number.isFinite(endSerial) || endSerial < startSerial) return 0;
  let count = 0;
  for (let d = Math.trunc(startSerial); d <= Math.trunc(endSerial); d++) {
    if (isWeekdaySerial(d)) count++;
  }
  return count;
}

export function addWeeksToIsoDate(isoDate, weeks) {
  const s = parseBudgetDateToSerial(isoDate);
  const w = Math.max(1, Math.round(Number(weeks) || 1));
  if (s === null) return "";
  return serialToIsoDate(s + w * 7 - 1);
}

export function addMonthsToIsoDate(isoDate, months) {
  const m = String(isoDate || "").trim().match(ISO_DATE_RE);
  if (!m) return "";
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const totalMo = mo + Math.max(1, Math.trunc(Number(months) || 1));
  const targetY = y + Math.floor(totalMo / 12);
  const targetMo = ((totalMo % 12) + 12) % 12;
  const daysInTargetMo = new Date(Date.UTC(targetY, targetMo + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d, daysInTargetMo);
  const dt = new Date(Date.UTC(targetY, targetMo, clampedDay) - MS_PER_DAY);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

export function formatShortUkDate(val) {
  const serial = parseBudgetDateToSerial(val);
  if (serial === null) return String(val || "").trim();
  const dt = new Date(EXCEL_EPOCH_UTC_MS + serial * MS_PER_DAY);
  if (Number.isNaN(dt.getTime())) return String(val || "").trim();
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${dt.getUTCDate()} ${months[dt.getUTCMonth()]} ${dt.getUTCFullYear()}`;
}

export function normalizeEnhancedTiers(rawTiers) {
  if (!Array.isArray(rawTiers)) return [];
  const out = [];
  for (const raw of rawTiers.slice(0, 10)) {
    if (!raw || typeof raw !== "object") continue;
    const weeks = Math.max(0, Math.min(52, Math.round(toFiniteNum(raw.weeks, 0) * 100) / 100));
    const payPct = Math.max(0, Math.min(200, Math.round(toFiniteNum(raw.payPct, 0) * 100) / 100));
    if (weeks <= 0) continue;
    out.push({
      weeks,
      payPct,
      includesStatutory: raw.includesStatutory !== false,
    });
  }
  return out;
}

export function normalizeMaternityPolicy(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const tiers = normalizeEnhancedTiers(src.enhancedTiers);
  const rawMode = String(src.schemeMode || (tiers.length > 0 ? "enhanced" : "statutory")).trim().toLowerCase();
  const schemeMode = rawMode === "enhanced" && tiers.length > 0 ? "enhanced" : "statutory";
  return {
    enabled: Boolean(src.enabled || schemeMode === "enhanced"),
    schemeMode,
    enhancedTiers: tiers,
    erPensionOnNormalPayDuringPaidLeave: src.erPensionOnNormalPayDuringPaidLeave !== false,
    continuePensionDuringUnpaidLeave: Boolean(src.continuePensionDuringUnpaidLeave),
    applyPayRisesDuringLeave: src.applyPayRisesDuringLeave !== false,
  };
}

function normalizeKitDays(rawKit) {
  if (!rawKit || typeof rawKit !== "object" || Array.isArray(rawKit)) return {};
  const out = {};
  for (const [ym, entry] of Object.entries(rawKit)) {
    if (PROTOTYPE_KEYS.has(ym) || !YM_RE.test(ym)) continue;
    if (entry === null || entry === undefined || entry === "") continue;
    if (typeof entry === "object") {
      const days = Math.max(0, Math.min(20, toFiniteNum(entry.days, 0)));
      const dailyRateOverride =
        entry.dailyRateOverride !== null && entry.dailyRateOverride !== undefined && entry.dailyRateOverride !== ""
          ? Math.max(0, Math.min(10000, round2(toFiniteNum(entry.dailyRateOverride, 0))))
          : null;
      if (days > 0) {
        out[ym] = { days, ...(dailyRateOverride !== null ? { dailyRateOverride } : {}) };
      }
    } else {
      const days = Math.max(0, Math.min(20, toFiniteNum(entry, 0)));
      if (days > 0) out[ym] = { days };
    }
  }
  return out;
}

function normalizeUnpaidDaysByYm(rawMap) {
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return {};
  const out = {};
  for (const [ym, rawDays] of Object.entries(rawMap)) {
    if (PROTOTYPE_KEYS.has(ym) || !YM_RE.test(ym)) continue;
    const days = Math.max(0, Math.min(31, toFiniteNum(rawDays, 0)));
    if (days > 0) out[ym] = days;
  }
  return out;
}

export function normalizeAdjustmentConfig(adjustmentType, rawConfig = {}, defaultMaternityPolicy = null) {
  const type = Object.prototype.hasOwnProperty.call(ADJUSTMENT_TYPES, adjustmentType)
    ? adjustmentType
    : "unpaid_leave";
  const src = /** @type {any} */ (rawConfig && typeof rawConfig === "object" && !Array.isArray(rawConfig) ? rawConfig : {});
  const defPol = normalizeMaternityPolicy(defaultMaternityPolicy);

  if (STATUTORY_FAMILY_TYPES.has(type)) {
    const typeMeta = ADJUSTMENT_TYPES[type];
    const maxStatWks = typeMeta.maxPaidStatutoryWeeks || 39;
    const rawScheme = String(src.schemeMode || (type === "maternity" && defPol.enabled ? "client_default" : "statutory"))
      .trim()
      .toLowerCase();
    const schemeMode =
      rawScheme === "client_default" && type === "maternity"
        ? "client_default"
        : rawScheme === "enhanced"
          ? "enhanced"
          : "statutory";
    const aweOverride = toFiniteNum(src.aweOverrideWeekly, 0);
    return {
      schemeMode,
      enhancedTiers: schemeMode === "enhanced" ? normalizeEnhancedTiers(src.enhancedTiers) : [],
      qualifiesForStatutory: src.qualifiesForStatutory !== false,
      paidStatutoryWeeks: Math.max(
        0,
        Math.min(maxStatWks, Math.trunc(toFiniteNum(src.paidStatutoryWeeks, typeMeta.defaultPaidStatutoryWeeks)))
      ),
      aweOverrideWeekly: aweOverride > 0 ? Math.min(100000, round2(aweOverride)) : null,
      erPensionOnNormalPayDuringPaidLeave: src.erPensionOnNormalPayDuringPaidLeave !== false,
      continuePensionDuringUnpaidLeave: Boolean(src.continuePensionDuringUnpaidLeave),
      applyPayRisesDuringLeave: src.applyPayRisesDuringLeave !== false,
      kitDays: normalizeKitDays(src.kitDays),
    };
  }

  if (type === "sick_leave") {
    const rawScheme = String(src.schemeMode || "statutory").trim().toLowerCase();
    const schemeMode = rawScheme === "enhanced" ? "enhanced" : "statutory";
    const aweOverride = toFiniteNum(src.aweOverrideWeekly, 0);
    return {
      schemeMode,
      enhancedTiers: schemeMode === "enhanced" ? normalizeEnhancedTiers(src.enhancedTiers) : [],
      qualifiesForStatutory: src.qualifiesForStatutory !== false,
      maxSspWeeks: Math.max(1, Math.min(28, Math.trunc(toFiniteNum(src.maxSspWeeks, 28)))),
      qualifyingDaysPerWeek: 5,
      aweOverrideWeekly: aweOverride > 0 ? Math.min(100000, round2(aweOverride)) : null,
      erPensionOnNormalPayDuringPaidLeave: Boolean(src.erPensionOnNormalPayDuringPaidLeave),
      applyPayRisesDuringLeave: src.applyPayRisesDuringLeave !== false,
    };
  }

  if (type === "unpaid_leave") {
    const rawBasis = String(src.prorationBasis || "calendar_days").trim().toLowerCase();
    const prorationBasis =
      rawBasis === "working_days" || rawBasis === "unpaid_days_count" ? rawBasis : "calendar_days";
    return {
      prorationBasis,
      unpaidDays:
        prorationBasis === "unpaid_days_count"
          ? Math.max(0, Math.min(366, toFiniteNum(src.unpaidDays, 0)))
          : null,
      unpaidDaysByYm:
        prorationBasis === "unpaid_days_count" ? normalizeUnpaidDaysByYm(src.unpaidDaysByYm) : {},
      applyPayRisesDuringLeave: src.applyPayRisesDuringLeave !== false,
    };
  }

  if (type === "temp_fte") {
    const rawBasis = String(src.prorationBasis || "calendar_days").trim().toLowerCase();
    return {
      tempFte: Math.max(0, Math.min(3, Math.round(toFiniteNum(src.tempFte, 0.5) * 10000) / 10000)),
      prorationBasis: rawBasis === "working_days" ? "working_days" : "calendar_days",
      applyPayRisesDuringLeave: src.applyPayRisesDuringLeave !== false,
    };
  }

  // temp_pay
  const rawPayMode = String(src.payMode || "pct").trim().toLowerCase();
  const payMode = ["pct", "fixed_monthly", "fixed_annual", "target_annual_fte"].includes(rawPayMode)
    ? rawPayMode
    : "pct";
  const rawBasis = String(src.prorationBasis || "calendar_days").trim().toLowerCase();
  const rawVal = toFiniteNum(src.value, 0);
  const clampedVal =
    payMode === "pct"
      ? Math.max(-100, Math.min(500, round2(rawVal)))
      : payMode === "target_annual_fte"
        ? Math.max(0, Math.min(10_000_000, round2(rawVal)))
        : Math.max(-1_000_000, Math.min(1_000_000, round2(rawVal)));
  return {
    payMode,
    value: clampedVal,
    prorationBasis: rawBasis === "working_days" ? "working_days" : "calendar_days",
    applyPayRisesDuringLeave: src.applyPayRisesDuringLeave !== false,
  };
}

export function validateAdjustmentDraft(draft, existingAdjustments = []) {
  const errors = [];
  if (!draft || typeof draft !== "object") {
    return { valid: false, errors: ["Adjustment payload is required."] };
  }
  const type = String(draft.adjustment_type || draft.adjustmentType || "").trim();
  if (!Object.prototype.hasOwnProperty.call(ADJUSTMENT_TYPES, type)) {
    errors.push("Invalid adjustment type.");
  }
  const startDate = String(draft.start_date || draft.startDate || "").trim();
  const endDate = String(draft.end_date || draft.endDate || "").trim();
  if (!isValidIsoDate(startDate)) errors.push("Start date must be a valid date (YYYY-MM-DD).");
  if (!isValidIsoDate(endDate)) errors.push("End date must be a valid date (YYYY-MM-DD).");
  if (isValidIsoDate(startDate) && isValidIsoDate(endDate) && endDate < startDate) {
    errors.push("End date cannot be earlier than start date.");
  }

  const cfg = draft.config && typeof draft.config === "object" ? draft.config : {};
  if (type === "unpaid_leave" && cfg.prorationBasis === "unpaid_days_count") {
    const totalDays = toFiniteNum(cfg.unpaidDays, 0);
    const mapSum = Object.values(cfg.unpaidDaysByYm || {}).reduce((s, v) => s + toFiniteNum(v, 0), 0);
    if (totalDays <= 0 && mapSum <= 0) {
      errors.push("Please enter the number of unpaid working days.");
    }
  }
  if (type === "temp_fte") {
    const fte = toFiniteNum(cfg.tempFte, NaN);
    if (!Number.isFinite(fte) || fte < 0 || fte > 3) {
      errors.push("Temporary FTE must be between 0 and 3.");
    }
  }

  const isEnabled = draft.enabled !== false;
  const targetId = String(draft.employee_id || draft.employeeId || draft.budget_item_id || draft.budgetItemId || "").trim();
  const selfId = String(draft.id || "").trim();
  if (isEnabled && targetId && isValidIsoDate(startDate) && isValidIsoDate(endDate) && endDate >= startDate) {
    for (const ex of existingAdjustments || []) {
      if (!ex || ex.enabled === false) continue;
      if (selfId && String(ex.id || "") === selfId) continue;
      const exTarget = String(ex.employee_id || ex.employeeId || ex.budget_item_id || ex.budgetItemId || "").trim();
      if (exTarget !== targetId) continue;
      if (ex.start_date <= endDate && ex.end_date >= startDate) {
        errors.push(
          `Dates overlap an existing enabled adjustment (${ex.label || ADJUSTMENT_TYPES[ex.adjustment_type]?.label || "Adjustment"}: ${formatShortUkDate(ex.start_date)} to ${formatShortUkDate(ex.end_date)}).`
        );
        break;
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

export function checkStatutoryLeaveEligibility({
  adjustmentType,
  startDate,
  empStartDate,
  aweWeekly = 0,
  payrollTaxTables = null,
}) {
  const warnings = [];
  const type = String(adjustmentType || "").trim();
  const startSerial = parseBudgetDateToSerial(startDate);
  const empStartSerial = parseBudgetDateToSerial(empStartDate);
  const taxCode = startSerial !== null ? ukTaxYearCodeForSerial(startSerial) : "";
  const rates = resolveStatutoryRatesForTaxYear(payrollTaxTables, taxCode);
  const lelWeekly = Number(rates.statutoryLelWeekly) || 125;

  let qualifiesByEarnings = true;
  let qualifiesByService = true;
  let serviceWeeks = null;

  if (STATUTORY_FAMILY_TYPES.has(type)) {
    if (aweWeekly > 0 && aweWeekly < lelWeekly) {
      qualifiesByEarnings = false;
      warnings.push(
        `Estimated average weekly earnings (£${round2(aweWeekly).toFixed(2)}/wk) are below the Lower Earnings Limit (£${lelWeekly}/wk). Statutory pay may not apply unless earnings were higher in the qualifying period.`
      );
    }
    if (startSerial !== null && empStartSerial !== null) {
      serviceWeeks = Math.floor((startSerial - empStartSerial) / 7);
      const minWeeksRequired = type === "maternity" ? 41 : 26;
      if (serviceWeeks < minWeeksRequired) {
        qualifiesByService = false;
        warnings.push(
          `Service length at leave start (${Math.max(0, serviceWeeks)} weeks) may be under the standard UK continuous-service requirement. You can still toggle statutory qualification manually.`
        );
      }
    }
  } else if (type === "sick_leave") {
    if (rates.sspWaitingDays > 0 && aweWeekly > 0 && aweWeekly < lelWeekly) {
      qualifiesByEarnings = false;
      warnings.push(
        `Before 6 April 2026, SSP requires average weekly earnings of at least £${lelWeekly}/wk.`
      );
    }
  }

  return { warnings, qualifiesByEarnings, qualifiesByService, lelWeekly, serviceWeeks };
}

function resolveActiveTierForWeek(tiers, week1) {
  if (!Array.isArray(tiers) || tiers.length === 0 || week1 < 1) return null;
  let cursor = 0;
  for (const t of tiers) {
    const wks = Number(t?.weeks) || 0;
    if (wks <= 0) continue;
    const endWk = cursor + wks;
    if (week1 <= endWk) return t;
    cursor = endWk;
  }
  return null;
}

function getEffectiveSchemeForAdjustment(adj, defaultMaternityPolicy) {
  const type = adj.adjustment_type;
  const cfg = normalizeAdjustmentConfig(type, adj.config, defaultMaternityPolicy);
  if (type === "maternity" && cfg.schemeMode === "client_default") {
    const pol = normalizeMaternityPolicy(defaultMaternityPolicy);
    return {
      ...cfg,
      resolvedSchemeMode: pol.schemeMode,
      resolvedTiers: pol.schemeMode === "enhanced" ? pol.enhancedTiers : [],
    };
  }
  return {
    ...cfg,
    resolvedSchemeMode: cfg.schemeMode || "statutory",
    resolvedTiers: cfg.schemeMode === "enhanced" ? cfg.enhancedTiers || [] : [],
  };
}

export function describeAdjustmentShort(adj, defaultMaternityPolicy = null) {
  if (!adj) return "";
  const typeMeta = ADJUSTMENT_TYPES[adj.adjustment_type] || { label: "Adjustment", shortLabel: "Adjusted" };
  const cfg = normalizeAdjustmentConfig(adj.adjustment_type, adj.config, defaultMaternityPolicy);
  if (adj.adjustment_type === "temp_fte") {
    return `${typeMeta.shortLabel} (${cfg.tempFte} FTE)`;
  }
  if (adj.adjustment_type === "temp_pay") {
    if (cfg.payMode === "pct") return `${typeMeta.shortLabel} (${cfg.value >= 0 ? "+" : ""}${cfg.value}%)`;
    if (cfg.payMode === "fixed_monthly") return `${typeMeta.shortLabel} (${cfg.value >= 0 ? "+" : "-"}£${Math.abs(cfg.value)}/mo)`;
    if (cfg.payMode === "fixed_annual") return `${typeMeta.shortLabel} (${cfg.value >= 0 ? "+" : "-"}£${Math.abs(cfg.value)}/yr)`;
    return `${typeMeta.shortLabel} (£${cfg.value} FTE)`;
  }
  if (adj.adjustment_type === "unpaid_leave" && cfg.prorationBasis === "unpaid_days_count") {
    return `${typeMeta.shortLabel} (${cfg.unpaidDays || 0}d)`;
  }
  return adj.label ? `${typeMeta.shortLabel}: ${adj.label}` : typeMeta.label;
}

/**
 * Evaluates all enabled temporary adjustments for a single employee (or Budget salary row)
 * across a single calendar month (`monthMeta`), returning prorated gross salary, optional
 * split employer pension base (`erPensionBaseSalary`), statutory recoverable pay, HMRC recovery,
 * and a concise human phase summary.
 */
export function computeEmployeeAdjustmentForMonth({
  baseFteSalary = 0,
  effectiveFteSalary = null,
  fte = 1,
  empStartSerial = null,
  empEndSerial = null,
  monthMeta,
  adjustments = [],
  payrollTaxTables = null,
  smallEmployersReliefEligible = false,
  defaultMaternityPolicy = null,
}) {
  const mMeta = monthMeta && monthMeta.startSerial !== undefined ? monthMeta : buildMonthMetaFromYm(monthMeta?.ym);
  const effFteSal =
    effectiveFteSalary !== null && effectiveFteSalary !== undefined ? Number(effectiveFteSalary) : Number(baseFteSalary);
  const baseFteSal = Number(baseFteSalary) || 0;
  const fteNum = Number.isFinite(Number(fte)) ? Number(fte) : 1;

  const normalMonthlyWithRaises = (effFteSal * fteNum) / 12;
  const normalMonthlyNoRaises = (baseFteSal * fteNum) / 12;

  if (
    !mMeta ||
    !isEmployeeActiveInMonthSerial(empStartSerial, empEndSerial, mMeta.startSerial, mMeta.endSerial)
  ) {
    return {
      hasAdjustment: false,
      salary: 0,
      normalSalary: 0,
      erPensionBaseSalary: null,
      statutoryRecoverableGross: 0,
      statutoryRecoveryAmount: 0,
      activeAdjustments: [],
      phaseSummary: "",
    };
  }

  const normalProrated = prorateMonthlySalary(
    normalMonthlyWithRaises,
    empStartSerial,
    empEndSerial,
    mMeta.startSerial,
    mMeta.endSerial,
    mMeta.daysInMonth
  );

  const overlapping = [];
  for (const adj of adjustments || []) {
    if (!adj || adj.enabled === false) continue;
    if (!Object.prototype.hasOwnProperty.call(ADJUSTMENT_TYPES, adj.adjustment_type)) continue;
    const sSer = parseBudgetDateToSerial(adj.start_date);
    const eSer = parseBudgetDateToSerial(adj.end_date);
    if (sSer === null || eSer === null || eSer < sSer) continue;
    if (sSer > mMeta.endSerial || eSer < mMeta.startSerial) continue;
    overlapping.push({ adj, sSer, eSer });
  }

  if (overlapping.length === 0) {
    return {
      hasAdjustment: false,
      salary: normalProrated,
      normalSalary: normalProrated,
      erPensionBaseSalary: null,
      statutoryRecoverableGross: 0,
      statutoryRecoveryAmount: 0,
      activeAdjustments: [],
      phaseSummary: "",
    };
  }

  overlapping.sort((a, b) => a.sSer - b.sSer);
  const mStart = mMeta.startSerial;
  const mEnd = mMeta.endSerial;
  const daysInMonth = Math.max(1, Number(mMeta.daysInMonth) || 30);
  const monthWeekdays = Math.max(1, countWeekdaysInRange(mStart, mEnd));

  const isActiveOnDay = (d) =>
    empStartSerial !== null &&
    d >= empStartSerial &&
    (empEndSerial === null || empEndSerial === undefined || d <= empEndSerial);

  // Check if any overlapping adjustment uses month-level weekday / unpaid-day count logic
  // (when multiple adjustments don't overlap on the same days, we still handle mixed months cleanly!)
  const findAdjForDay = (d) => {
    for (const item of overlapping) {
      if (d >= item.sSer && d <= item.eSer) return item;
    }
    return null;
  };

  // Precompute pre-month qualifying weekdays for sick_leave adjustments
  const preMonthQualWeekdaysByAdj = new Map();
  for (const item of overlapping) {
    if (item.adj.adjustment_type === "sick_leave") {
      const priorEnd = Math.min(item.eSer, mStart - 1);
      preMonthQualWeekdaysByAdj.set(item.adj, countWeekdaysInRange(item.sSer, priorEnd));
    }
  }

  // Track month-level adjustments for working-days unpaid leave / unpaid_days_count / working-days temp_fte & temp_pay
  const workingDayAdjustments = new Set();
  for (const item of overlapping) {
    const t = item.adj.adjustment_type;
    const cfg = normalizeAdjustmentConfig(t, item.adj.config, defaultMaternityPolicy);
    if (
      (t === "unpaid_leave" && (cfg.prorationBasis === "working_days" || cfg.prorationBasis === "unpaid_days_count")) ||
      ((t === "temp_fte" || t === "temp_pay") && cfg.prorationBasis === "working_days")
    ) {
      workingDayAdjustments.add(item);
    }
  }

  let totalGross = 0;
  let totalErPensionBase = 0;
  let hasSplitPension = false;
  let totalStatGross = 0;
  let totalStatRecovery = 0;
  const phaseNotes = [];
  const phaseSet = new Set();
  const pushPhase = (txt) => {
    if (txt && !phaseSet.has(txt)) {
      phaseSet.add(txt);
      phaseNotes.push(txt);
    }
  };

  const workingDayMonthHandled = new Set();
  const kitBonusApplied = new Set();
  let workingDayDeltaGross = 0;
  let workingDayDeltaErPension = 0;

  for (let d = mStart; d <= mEnd; d++) {
    if (!isActiveOnDay(d)) continue;

    const match = findAdjForDay(d);
    if (!match) {
      const normDaily = normalMonthlyWithRaises / daysInMonth;
      totalGross += normDaily;
      totalErPensionBase += normDaily;
      continue;
    }

    const { adj, sSer, eSer } = match;
    const type = adj.adjustment_type;
    const scheme = getEffectiveSchemeForAdjustment(adj, defaultMaternityPolicy);
    const refMonthly =
      scheme.applyPayRisesDuringLeave === false ? normalMonthlyNoRaises : normalMonthlyWithRaises;
    const normalDaily = refMonthly / daysInMonth;

    if (workingDayAdjustments.has(match)) {
      totalGross += normalDaily;
      totalErPensionBase += normalDaily;
      if (!workingDayMonthHandled.has(match)) {
        workingDayMonthHandled.add(match);
        const effStart = Math.max(mStart, empStartSerial, sSer);
        const effEnd = Math.min(
          mEnd,
          empEndSerial !== null && empEndSerial !== undefined ? empEndSerial : mEnd,
          eSer
        );
        const overlapWeekdays = countWeekdaysInRange(effStart, effEnd);

        if (type === "unpaid_leave") {
          let unpaidWks = overlapWeekdays;
          if (scheme.prorationBasis === "unpaid_days_count") {
            const byYm = scheme.unpaidDaysByYm || {};
            if (Object.prototype.hasOwnProperty.call(byYm, mMeta.ym)) {
              unpaidWks = Math.min(monthWeekdays, Math.max(0, Number(byYm[mMeta.ym]) || 0));
            } else {
              const priorActiveWeekdays =
                sSer < mStart ? countWeekdaysInRange(sSer, mStart - 1) : 0;
              const remDays = Math.max(0, (Number(scheme.unpaidDays) || 0) - priorActiveWeekdays);
              unpaidWks = Math.min(overlapWeekdays, remDays);
            }
          }
          const ded = refMonthly * (unpaidWks / monthWeekdays);
          workingDayDeltaGross -= ded;
          workingDayDeltaErPension -= ded;
          pushPhase(
            unpaidWks > 0
              ? `Unpaid leave (${round2(unpaidWks)} working day${unpaidWks === 1 ? "" : "s"})`
              : "Unpaid leave (0 working days)"
          );
        } else if (type === "temp_fte" || type === "temp_pay") {
          let targetMonthly = refMonthly;
          if (type === "temp_fte") {
            targetMonthly = ((scheme.applyPayRisesDuringLeave === false ? baseFteSal : effFteSal) * scheme.tempFte) / 12;
            pushPhase(`Temporary FTE (${scheme.tempFte})`);
          } else {
            if (scheme.payMode === "pct") targetMonthly = refMonthly * (1 + scheme.value / 100);
            else if (scheme.payMode === "fixed_monthly") targetMonthly = Math.max(0, refMonthly + scheme.value);
            else if (scheme.payMode === "fixed_annual") targetMonthly = Math.max(0, refMonthly + scheme.value / 12);
            else targetMonthly = Math.max(0, (scheme.value * fteNum) / 12);
            pushPhase(adj.label || "Temporary pay adjustment");
          }
          const delta = (targetMonthly - refMonthly) * (overlapWeekdays / monthWeekdays);
          workingDayDeltaGross += delta;
          workingDayDeltaErPension += delta;
        }
      }
      continue;
    }

    // Calendar day-by-day handling
    const week1 = Math.floor((d - sSer) / 7) + 1;
    const dayTaxCode = ukTaxYearCodeForSerial(d);
    const rates = resolveStatutoryRatesForTaxYear(payrollTaxTables, dayTaxCode);
    const recRate = smallEmployersReliefEligible
      ? rates.statutoryRecoveryRateSer
      : rates.statutoryRecoveryRateStandard;

    if (STATUTORY_FAMILY_TYPES.has(type)) {
      const awe =
        scheme.aweOverrideWeekly && scheme.aweOverrideWeekly > 0
          ? scheme.aweOverrideWeekly
          : (refMonthly * 12) / 52;
      const paidStatWeeks = scheme.paidStatutoryWeeks ?? ADJUSTMENT_TYPES[type].defaultPaidStatutoryWeeks;
      let statWeekly = 0;
      if (scheme.qualifiesForStatutory !== false && week1 <= paidStatWeeks) {
        if ((type === "maternity" || type === "adoption") && week1 <= 6) {
          statWeekly = 0.9 * awe;
        } else {
          statWeekly = Math.min(rates.statutoryFamilyWeeklyRate, 0.9 * awe);
        }
      }

      const activeTier = resolveActiveTierForWeek(scheme.resolvedTiers, week1);
      let totalWeekly = statWeekly;
      if (activeTier) {
        const enhWeekly = ((refMonthly * 12) / 52) * ((Number(activeTier.payPct) || 0) / 100);
        totalWeekly =
          activeTier.includesStatutory === false
            ? statWeekly + enhWeekly
            : Math.max(enhWeekly, statWeekly);
        pushPhase(
          statWeekly > 0
            ? `${ADJUSTMENT_TYPES[type].shortLabel} enhanced (${activeTier.payPct}% incl. statutory)`
            : `${ADJUSTMENT_TYPES[type].shortLabel} enhanced (${activeTier.payPct}%)`
        );
      } else if (statWeekly > 0) {
        if ((type === "maternity" || type === "adoption") && week1 <= 6) {
          pushPhase(`${type === "maternity" ? "SMP" : "SAP"} weeks 1–6 (90% AWE)`);
        } else {
          pushPhase(
            `${type === "maternity" ? "SMP" : type === "adoption" ? "SAP" : type === "paternity" ? "SPP" : "ShPP"} flat rate (£${rates.statutoryFamilyWeeklyRate.toFixed(2)}/wk)`
          );
        }
      } else {
        pushPhase(`${ADJUSTMENT_TYPES[type].shortLabel} unpaid leave`);
      }

      const grossDay = totalWeekly / 7;
      const statDay = statWeekly / 7;
      totalGross += grossDay;
      totalStatGross += statDay;
      totalStatRecovery += statDay * recRate;

      const isPaidWindow = week1 <= paidStatWeeks && (totalWeekly > 0 || statWeekly > 0);
      if (isPaidWindow) {
        if (scheme.erPensionOnNormalPayDuringPaidLeave !== false) {
          totalErPensionBase += normalDaily;
          if (Math.abs(normalDaily - grossDay) > 1e-6) hasSplitPension = true;
        } else {
          totalErPensionBase += grossDay;
        }
      } else if (scheme.continuePensionDuringUnpaidLeave) {
        totalErPensionBase += normalDaily;
        if (Math.abs(normalDaily - grossDay) > 1e-6) hasSplitPension = true;
      }

      // Optional Keeping in Touch (KIT) days once per month
      if (!kitBonusApplied.has(match) && scheme.kitDays && scheme.kitDays[mMeta.ym]?.days > 0) {
        kitBonusApplied.add(match);
        const kitEntry = scheme.kitDays[mMeta.ym];
        const kitDaily =
          kitEntry.dailyRateOverride > 0
            ? kitEntry.dailyRateOverride
            : refMonthly / monthWeekdays;
        const kitPay = kitDaily * kitEntry.days;
        totalGross += kitPay;
        if (!isPaidWindow && !scheme.continuePensionDuringUnpaidLeave) {
          totalErPensionBase += kitPay;
        }
        pushPhase(`Includes ${kitEntry.days} KIT day${kitEntry.days === 1 ? "" : "s"}`);
      }
      continue;
    }

    if (type === "sick_leave") {
      const awe =
        scheme.aweOverrideWeekly && scheme.aweOverrideWeekly > 0
          ? scheme.aweOverrideWeekly
          : (refMonthly * 12) / 52;
      let qualDayCount1 = preMonthQualWeekdaysByAdj.get(adj) || 0;
      const isWd = isWeekdaySerial(d);
      if (isWd) {
        qualDayCount1 += 1;
        preMonthQualWeekdaysByAdj.set(adj, qualDayCount1);
      }

      let effSspWeekly = 0;
      if (scheme.qualifiesForStatutory !== false && week1 <= (scheme.maxSspWeeks || 28)) {
        if (rates.sspWaitingDays > 0) {
          if (qualDayCount1 > rates.sspWaitingDays && awe >= rates.statutoryLelWeekly) {
            effSspWeekly = rates.sspWeeklyRate;
          }
        } else {
          effSspWeekly =
            rates.sspEarningsCapPct > 0
              ? Math.min(rates.sspWeeklyRate, rates.sspEarningsCapPct * awe)
              : rates.sspWeeklyRate;
        }
      }
      const sspDay = isWd && effSspWeekly > 0 ? effSspWeekly / 5 : 0;

      const activeTier = resolveActiveTierForWeek(scheme.resolvedTiers, week1);
      const enhWeekly = activeTier
        ? ((refMonthly * 12) / 52) * ((Number(activeTier.payPct) || 0) / 100)
        : 0;
      const enhDay = activeTier ? enhWeekly / 7 : 0;

      let grossDay = sspDay;
      if (activeTier) {
        if (activeTier.includesStatutory === false) {
          grossDay = enhDay + sspDay;
        } else {
          grossDay = enhWeekly >= effSspWeekly ? enhDay : sspDay;
        }
      }

      totalGross += grossDay;
      if (scheme.erPensionOnNormalPayDuringPaidLeave === true && (grossDay > 0 || week1 <= (scheme.maxSspWeeks || 28))) {
        totalErPensionBase += normalDaily;
        if (Math.abs(normalDaily - grossDay) > 1e-6) hasSplitPension = true;
      } else {
        totalErPensionBase += grossDay;
      }

      if (activeTier) pushPhase(`Company sick pay (${activeTier.payPct}%)`);
      else if (sspDay > 0) pushPhase(`Statutory sick pay (£${rates.sspWeeklyRate.toFixed(2)}/wk)`);
      else if (rates.sspWaitingDays > 0 && qualDayCount1 <= rates.sspWaitingDays) pushPhase("SSP waiting days");
      else pushPhase("Unpaid sick leave");
      continue;
    }

    if (type === "unpaid_leave") {
      pushPhase("Unpaid leave");
      continue;
    }

    if (type === "temp_fte") {
      const ftePay = ((scheme.applyPayRisesDuringLeave === false ? baseFteSal : effFteSal) * scheme.tempFte) / 12;
      const dPay = ftePay / daysInMonth;
      totalGross += dPay;
      totalErPensionBase += dPay;
      pushPhase(`Temporary FTE (${scheme.tempFte})`);
      continue;
    }

    if (type === "temp_pay") {
      let targetMonthly = refMonthly;
      if (scheme.payMode === "pct") targetMonthly = refMonthly * (1 + scheme.value / 100);
      else if (scheme.payMode === "fixed_monthly") targetMonthly = Math.max(0, refMonthly + scheme.value);
      else if (scheme.payMode === "fixed_annual") targetMonthly = Math.max(0, refMonthly + scheme.value / 12);
      else targetMonthly = Math.max(0, (scheme.value * fteNum) / 12);
      const dPay = targetMonthly / daysInMonth;
      totalGross += dPay;
      totalErPensionBase += dPay;
      pushPhase(adj.label || "Temporary pay adjustment");
    }
  }

  if (workingDayDeltaGross !== 0 || workingDayDeltaErPension !== 0) {
    totalGross = Math.max(0, totalGross + workingDayDeltaGross);
    totalErPensionBase = Math.max(0, totalErPensionBase + workingDayDeltaErPension);
  }

  return {
    hasAdjustment: true,
    salary: round2(totalGross),
    normalSalary: round2(normalProrated),
    erPensionBaseSalary: hasSplitPension ? round2(totalErPensionBase) : null,
    statutoryRecoverableGross: round2(totalStatGross),
    statutoryRecoveryAmount: round2(totalStatRecovery),
    activeAdjustments: overlapping.map((o) => o.adj),
    phaseSummary: phaseNotes.join(" · "),
  };
}

/**
 * Generates a live month-by-month financial preview for the Temporary Adjustments modal,
 * spanning all months touched by the draft adjustment plus one post-return month so users
 * can verify automatic salary reversion.
 */
/** @param {Record<string, any>} opts */
export function buildAdjustmentSchedulePreview({
  employee = {},
  draftAdjustment,
  existingAdjustments = [],
  salaryIncreaseRules = [],
  payrollTaxTables = null,
  smallEmployersReliefEligible = false,
  defaultMaternityPolicy = null,
}) {
  if (!draftAdjustment || !isValidIsoDate(draftAdjustment.start_date) || !isValidIsoDate(draftAdjustment.end_date)) {
    return { months: [], totals: null };
  }
  if (draftAdjustment.end_date < draftAdjustment.start_date) {
    return { months: [], totals: null };
  }

  const startYm = draftAdjustment.start_date.slice(0, 7);
  const endYm = draftAdjustment.end_date.slice(0, 7);
  const sM = buildMonthMetaFromYm(startYm);
  const eM = buildMonthMetaFromYm(endYm);
  if (!sM || !eM) return { months: [], totals: null };

  // Include 1 month after end date to show automatic reversion
  const postEndYear = eM.month1 === 12 ? eM.year + 1 : eM.year;
  const postEndMonth1 = eM.month1 === 12 ? 1 : eM.month1 + 1;
  const totalMonthSpan = Math.min(
    24,
    (postEndYear - sM.year) * 12 + (postEndMonth1 - sM.month1) + 1
  );

  const baseFteSalary = toFiniteNum(employee.fteSalary ?? employee.fte_salary ?? employee.equivSalary, 0);
  const fte = toFiniteNum(employee.fte, 1);
  const empStartSerial = parseBudgetDateToSerial(employee.startDate ?? employee.start_date) ?? sM.startSerial - 3650;
  const empEndSerial = parseBudgetDateToSerial(employee.endDate ?? employee.end_date);
  const hasStudentLoan = String(employee.studentLoan ?? employee.student_loan_plan ?? "").trim().toLowerCase() === "yes";
  const hasPension =
    employee.pensionOptIn !== undefined
      ? Boolean(employee.pensionOptIn)
      : String(employee.pension ?? employee.pension_pct ?? "").trim().toLowerCase() !== "no";

  const mergedAdjustments = [
    ...(existingAdjustments || []).filter((a) => !draftAdjustment.id || a.id !== draftAdjustment.id),
    { ...draftAdjustment, enabled: true },
  ];

  const shortMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const rows = [];
  const totals = {
    normalGross: 0,
    adjustedGross: 0,
    normalEmployerCost: 0,
    adjustedEmployerCost: 0,
    statutoryRecoverableGross: 0,
    statutoryRecoveryAmount: 0,
    netEmployerCostAfterRecovery: 0,
    deltaVsNormal: 0,
  };

  for (let i = 0; i < totalMonthSpan; i++) {
    const absMonth = sM.year * 12 + (sM.month1 - 1) + i;
    const yr = Math.floor(absMonth / 12);
    const mo1 = (absMonth % 12) + 1;
    const ym = `${yr}-${String(mo1).padStart(2, "0")}`;
    const mMeta = buildMonthMetaFromYm(ym);
    if (!mMeta) continue;

    let effFteSal = baseFteSalary;
    if (Array.isArray(salaryIncreaseRules) && salaryIncreaseRules.length > 0 && baseFteSalary !== 0) {
      const r = resolveEffectiveSalaryForMonth({
        baseEquivSalary: baseFteSalary,
        employeeId: employee.employeeUuid || employee.id || null,
        sheetRow: employee.sheetRow || null,
        monthStartSerial: mMeta.startSerial,
        rules: salaryIncreaseRules,
      });
      effFteSal = r.effectiveSalary;
    }

    const normalGross = round2(
      isEmployeeActiveInMonthSerial(empStartSerial, empEndSerial, mMeta.startSerial, mMeta.endSerial)
        ? prorateMonthlySalary((effFteSal * fte) / 12, empStartSerial, empEndSerial, mMeta.startSerial, mMeta.endSerial, mMeta.daysInMonth)
        : 0
    );
    const normalTaxes = computePayrollTaxesForMonthlySalaryCore(
      normalGross,
      { hasStudentLoan, hasPension },
      payrollTaxTables,
      mMeta.ukTaxYearCode
    );
    const normalEmployerCost = round2(normalGross + normalTaxes.er_nic + normalTaxes.er_pension);

    const adjRes = computeEmployeeAdjustmentForMonth({
      baseFteSalary,
      effectiveFteSalary: effFteSal,
      fte,
      empStartSerial,
      empEndSerial,
      monthMeta: mMeta,
      adjustments: mergedAdjustments,
      payrollTaxTables,
      smallEmployersReliefEligible,
      defaultMaternityPolicy,
    });

    const adjTaxes = computePayrollTaxesForMonthlySalaryCore(
      adjRes.salary,
      { hasStudentLoan, hasPension, erPensionBaseSalary: adjRes.erPensionBaseSalary },
      payrollTaxTables,
      mMeta.ukTaxYearCode
    );
    const adjustedEmployerCost = round2(adjRes.salary + adjTaxes.er_nic + adjTaxes.er_pension);
    const netEmployerCostAfterRecovery = round2(adjustedEmployerCost - adjRes.statutoryRecoveryAmount);
    const netPay = round2(
      adjRes.salary - adjTaxes.ee_nic - adjTaxes.student_loan - adjTaxes.ee_pension - adjTaxes.paye
    );
    const deltaVsNormal = round2(netEmployerCostAfterRecovery - normalEmployerCost);

    rows.push({
      ym,
      label: `${shortMonths[mo1 - 1]} ${String(yr).slice(-2)}`,
      isPostReturnReversion: ym > endYm && !adjRes.hasAdjustment,
      hasAdjustment: adjRes.hasAdjustment,
      phaseSummary: adjRes.phaseSummary || (ym > endYm ? "Returned to normal pay" : "Normal pay"),
      normalGross,
      adjustedGross: round2(adjRes.salary),
      eeNic: round2(adjTaxes.ee_nic),
      erNic: round2(adjTaxes.er_nic),
      eePension: round2(adjTaxes.ee_pension),
      erPension: round2(adjTaxes.er_pension),
      paye: round2(adjTaxes.paye),
      netPay,
      normalEmployerCost,
      adjustedEmployerCost,
      statutoryRecoverableGross: round2(adjRes.statutoryRecoverableGross),
      statutoryRecoveryAmount: round2(adjRes.statutoryRecoveryAmount),
      netEmployerCostAfterRecovery,
      deltaVsNormal,
    });

    totals.normalGross = round2(totals.normalGross + normalGross);
    totals.adjustedGross = round2(totals.adjustedGross + adjRes.salary);
    totals.normalEmployerCost = round2(totals.normalEmployerCost + normalEmployerCost);
    totals.adjustedEmployerCost = round2(totals.adjustedEmployerCost + adjustedEmployerCost);
    totals.statutoryRecoverableGross = round2(totals.statutoryRecoverableGross + adjRes.statutoryRecoverableGross);
    totals.statutoryRecoveryAmount = round2(totals.statutoryRecoveryAmount + adjRes.statutoryRecoveryAmount);
    totals.netEmployerCostAfterRecovery = round2(totals.netEmployerCostAfterRecovery + netEmployerCostAfterRecovery);
    totals.deltaVsNormal = round2(totals.deltaVsNormal + deltaVsNormal);
  }

  return { months: rows, totals };
}
