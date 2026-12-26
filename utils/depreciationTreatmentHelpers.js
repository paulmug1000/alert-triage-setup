/**
 * ============================================================================
 * SHARED PURE HELPERS: PER-FY DEPRECIATION TREATMENT
 * (`utils/depreciationTreatmentHelpers.js`)
 * ============================================================================
 * Client- and server-safe (zero Node/DB imports) helpers for managing
 * depreciation treatment:
 *   - `as_is`: follow the accounting tool P&L figure directly
 *   - `fixed_per_month`: use a fixed monthly amount across the financial year
 *
 * Supports a client-wide default (100% backward-compatible with legacy
 * `PLComp!A28:A29` / `pl_comp_meta.seedColsAtoE`) plus optional per-FY overrides
 * keyed by `YYYY-MM` FY start month.
 * ============================================================================
 */

import { deriveCalendarFyLabelFromEndYm } from "./fyLabelHelper.js";

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAME_TO_1 = {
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
  dec: 12, december: 12,
};

const YM_RE = /^(\d{4})-(\d{2})$/;

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function toSafePositiveAmount_(raw) {
  if (raw === null || raw === undefined || raw === "") return 0;
  const cleaned = typeof raw === "number" ? raw : parseFloat(String(raw).replace(/[£$€,\s]/g, ""));
  if (!Number.isFinite(cleaned) || cleaned < 0) return 0;
  return round2_(cleaned);
}

/**
 * Parses a financial year start date string/serial/Date into month number `1..12`.
 * Defaults to `4` (April) if blank or unparseable.
 */
export function parseFyStartMonth1(fyStartDateRaw) {
  if (fyStartDateRaw === null || fyStartDateRaw === undefined || fyStartDateRaw === "") {
    return 4;
  }
  if (fyStartDateRaw instanceof Date && !Number.isNaN(fyStartDateRaw.getTime())) {
    return fyStartDateRaw.getMonth() + 1;
  }
  if (typeof fyStartDateRaw === "number" && Number.isFinite(fyStartDateRaw) && fyStartDateRaw > 20000 && fyStartDateRaw < 100000) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(fyStartDateRaw) * 86400000);
    if (!Number.isNaN(d.getTime())) return d.getUTCMonth() + 1;
  }
  const s = String(fyStartDateRaw).trim();
  if (!s) return 4;

  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const ser = parseFloat(s);
    if (ser > 20000 && ser < 100000) {
      const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(ser) * 86400000);
      if (!Number.isNaN(d.getTime())) return d.getUTCMonth() + 1;
    }
  }

  // YYYY-MM or YYYY-MM-DD
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?/);
  if (isoMatch) {
    const m1 = parseInt(isoMatch[2], 10);
    if (m1 >= 1 && m1 <= 12) return m1;
  }

  // dd-MMM-yyyy / dd MMM yy / MMM YYYY / MMM-YY
  const alphaMatch = s.match(/(?:^|\b)([A-Za-z]{3,9})(?:\b|$)/);
  if (alphaMatch) {
    const m1 = MONTH_NAME_TO_1[alphaMatch[1].toLowerCase()];
    if (m1) return m1;
  }

  // dd/MM/yyyy (UK format)
  const dmyMatch = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (dmyMatch) {
    const m1 = parseInt(dmyMatch[2], 10);
    if (m1 >= 1 && m1 <= 12) return m1;
  }

  return 4;
}

/**
 * Parses a financial year start date string/serial/Date into `"YYYY-MM"`.
 */
export function parseFyStartYm(fyStartDateRaw) {
  if (fyStartDateRaw === null || fyStartDateRaw === undefined || fyStartDateRaw === "") {
    return "";
  }
  if (fyStartDateRaw instanceof Date && !Number.isNaN(fyStartDateRaw.getTime())) {
    return `${fyStartDateRaw.getFullYear()}-${String(fyStartDateRaw.getMonth() + 1).padStart(2, "0")}`;
  }
  if (typeof fyStartDateRaw === "number" && Number.isFinite(fyStartDateRaw) && fyStartDateRaw > 20000 && fyStartDateRaw < 100000) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(fyStartDateRaw) * 86400000);
    if (!Number.isNaN(d.getTime())) {
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    }
  }
  const s = String(fyStartDateRaw).trim();
  if (!s) return "";

  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const ser = parseFloat(s);
    if (ser > 20000 && ser < 100000) {
      const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(ser) * 86400000);
      if (!Number.isNaN(d.getTime())) {
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      }
    }
  }

  const isoMatch = s.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?/);
  if (isoMatch) {
    const y = parseInt(isoMatch[1], 10);
    const m1 = parseInt(isoMatch[2], 10);
    if (y >= 1990 && y <= 2100 && m1 >= 1 && m1 <= 12) {
      return `${y}-${String(m1).padStart(2, "0")}`;
    }
  }

  const dmyAlpha = s.match(/^(?:\d{1,2}[\s/-]+)?([A-Za-z]{3,9})[\s/-]+(\d{2,4})$/);
  if (dmyAlpha) {
    const m1 = MONTH_NAME_TO_1[dmyAlpha[1].toLowerCase()];
    let y = parseInt(dmyAlpha[2], 10);
    if (y < 100) y += 2000;
    if (m1 && y >= 1990 && y <= 2100) {
      return `${y}-${String(m1).padStart(2, "0")}`;
    }
  }

  const dmySlash = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (dmySlash) {
    const m1 = parseInt(dmySlash[2], 10);
    let y = parseInt(dmySlash[3], 10);
    if (y < 100) y += 2000;
    if (m1 >= 1 && m1 <= 12 && y >= 1990 && y <= 2100) {
      return `${y}-${String(m1).padStart(2, "0")}`;
    }
  }

  return "";
}

/**
 * Adds `deltaMonths` to a `"YYYY-MM"` string.
 */
export function addMonthsToYm(ym, deltaMonths) {
  const m = YM_RE.exec(String(ym || "").trim());
  if (!m) return "";
  const y = parseInt(m[1], 10);
  const mo0 = parseInt(m[2], 10) - 1;
  const total = y * 12 + mo0 + (Number(deltaMonths) || 0);
  const outY = Math.floor(total / 12);
  const outM1 = (total % 12 + 12) % 12 + 1;
  return `${outY}-${String(outM1).padStart(2, "0")}`;
}

/**
 * Resolves the enclosing financial year start `"YYYY-MM"` for a given month `"YYYY-MM"`.
 */
export function resolveFyStartYmForMonth(ym, fyStartMonth1 = 4) {
  const m = YM_RE.exec(String(ym || "").trim());
  if (!m) return "";
  const y = parseInt(m[1], 10);
  const m1 = parseInt(m[2], 10);
  const safeStartM1 = Math.max(1, Math.min(12, Math.trunc(Number(fyStartMonth1) || 4)));
  if (m1 < 1 || m1 > 12) return "";
  const fyYear = m1 >= safeStartM1 ? y : y - 1;
  return `${fyYear}-${String(safeStartM1).padStart(2, "0")}`;
}

/**
 * Returns the 12 consecutive `"YYYY-MM"` strings for the financial year starting at `fyStartYm`.
 */
export function computeFyMonthsFromStartYm(fyStartYm) {
  const m = YM_RE.exec(String(fyStartYm || "").trim());
  if (!m) return [];
  const out = [];
  for (let i = 0; i < 12; i++) {
    out.push(addMonthsToYm(fyStartYm, i));
  }
  return out;
}

/**
 * Formats a `"YYYY-MM"` string as e.g. `"Jul 2026"`.
 */
export function formatYmShortLabel(ym) {
  const m = YM_RE.exec(String(ym || "").trim());
  if (!m) return String(ym || "");
  const y = parseInt(m[1], 10);
  const m1 = parseInt(m[2], 10);
  if (m1 < 1 || m1 > 12) return String(ym || "");
  return `${SHORT_MONTHS[m1 - 1]} ${y}`;
}

/**
 * Formats a financial year range label e.g. `"Jul 2026 – Jun 2027"`.
 */
export function formatFyRangeLabel(fyStartYm) {
  const endYm = addMonthsToYm(fyStartYm, 11);
  if (!endYm) return String(fyStartYm || "");
  return `${formatYmShortLabel(fyStartYm)} – ${formatYmShortLabel(endYm)}`;
}

/**
 * Builds a structured FY list (`[{ fyIndex, fyLabel, fyStartYm, fyEndYm, rangeLabel }]`)
 * starting from `fyStartDateRaw` for `fyCount` years (default 3).
 */
export function buildDepreciationFyList(fyStartDateRaw, { fyCount = 3 } = {}) {
  const startYm = parseFyStartYm(fyStartDateRaw);
  if (!startYm) return [];
  const count = Math.max(1, Math.min(15, Math.trunc(Number(fyCount) || 3)));
  const out = [];
  for (let i = 0; i < count; i++) {
    const fyStartYm = addMonthsToYm(startYm, i * 12);
    const fyEndYm = addMonthsToYm(fyStartYm, 11);
    out.push({
      fyIndex: i + 1,
      fyLabel: deriveCalendarFyLabelFromEndYm(fyEndYm, `FY${i + 1}`),
      fyStartYm,
      fyEndYm,
      rangeLabel: formatFyRangeLabel(fyStartYm),
    });
  }
  return out;
}

function normalizeMode_(rawMode) {
  const s = String(rawMode || "").trim().toLowerCase();
  if (s === "fixed_per_month" || s === "fixedpermonth" || s === "fixed") {
    return "fixed_per_month";
  }
  return "as_is";
}

/**
 * Normalizes a depreciation treatment configuration object, falling back to
 * legacy `PLComp!A28:A29` (`plCompSeedColsAtoE`) when `rawConfig` is empty.
 */
export function normalizeDepreciationTreatmentConfig(
  rawConfig = null,
  { plCompSeedColsAtoE = null } = {}
) {
  const hasExplicitRaw =
    rawConfig && typeof rawConfig === "object" && !Array.isArray(rawConfig) && (
      Object.prototype.hasOwnProperty.call(rawConfig, "defaultMode") ||
      Object.prototype.hasOwnProperty.call(rawConfig, "byFyStartYm") ||
      Object.prototype.hasOwnProperty.call(rawConfig, "defaultMonthlyAmount")
    );

  let defaultMode = "as_is";
  let defaultMonthlyAmount = 0;
  const byFyStartYm = Object.create(null);

  if (hasExplicitRaw) {
    defaultMode = normalizeMode_(rawConfig.defaultMode);
    defaultMonthlyAmount = defaultMode === "fixed_per_month"
      ? toSafePositiveAmount_(rawConfig.defaultMonthlyAmount)
      : 0;

    if (rawConfig.byFyStartYm && typeof rawConfig.byFyStartYm === "object" && !Array.isArray(rawConfig.byFyStartYm)) {
      for (const [key, entry] of Object.entries(rawConfig.byFyStartYm)) {
        const cleanKey = String(key || "").trim();
        if (!cleanKey || PROTOTYPE_KEYS.has(cleanKey) || !YM_RE.test(cleanKey)) continue;
        if (!entry || typeof entry !== "object") continue;
        const rawEntryMode = String(entry.mode || "").trim().toLowerCase();
        if (!rawEntryMode || rawEntryMode === "inherit" || rawEntryMode === "default") continue;
        const entryMode = normalizeMode_(rawEntryMode);
        const entryAmt = entryMode === "fixed_per_month"
          ? toSafePositiveAmount_(entry.monthlyAmount)
          : 0;
        byFyStartYm[cleanKey] = {
          mode: entryMode,
          monthlyAmount: entryAmt,
        };
      }
    }
  } else if (Array.isArray(plCompSeedColsAtoE) && plCompSeedColsAtoE.length > 27) {
    const a28Raw = String(plCompSeedColsAtoE?.[27]?.[0] ?? "").trim();
    const a28Lower = a28Raw.toLowerCase();
    const a29Amt = toSafePositiveAmount_(plCompSeedColsAtoE?.[28]?.[0]);
    if (
      a28Lower === "fixedpermonth" ||
      a28Lower === "fixed_per_month" ||
      (a28Raw && a28Lower !== "as-is" && a28Lower !== "as_is" && a29Amt > 0)
    ) {
      defaultMode = "fixed_per_month";
      defaultMonthlyAmount = a29Amt;
    }
  }

  return {
    defaultMode,
    defaultMonthlyAmount,
    byFyStartYm: { ...byFyStartYm },
  };
}

/**
 * Resolves the effective depreciation treatment (`mode`, `monthlyAmount`, `fyStartYm`, `isFyOverride`)
 * for a specific `"YYYY-MM"` month.
 */
export function resolveMonthlyDepreciationForYm(depConfig, ym, fyStartMonth1 = 4) {
  const norm = normalizeDepreciationTreatmentConfig(depConfig);
  const fyStartYm = resolveFyStartYmForMonth(ym, fyStartMonth1);
  if (
    fyStartYm &&
    !PROTOTYPE_KEYS.has(fyStartYm) &&
    Object.prototype.hasOwnProperty.call(norm.byFyStartYm, fyStartYm)
  ) {
    const ov = norm.byFyStartYm[fyStartYm];
    return {
      mode: ov.mode,
      monthlyAmount: ov.mode === "fixed_per_month" ? round2_(ov.monthlyAmount) : 0,
      fyStartYm,
      isFyOverride: true,
    };
  }
  return {
    mode: norm.defaultMode,
    monthlyAmount: norm.defaultMode === "fixed_per_month" ? round2_(norm.defaultMonthlyAmount) : 0,
    fyStartYm,
    isFyOverride: false,
  };
}

/**
 * Patches `pl_comp_meta.seedColsAtoE` rows 27..29 (`A27:A29`) with the client's
 * default depreciation treatment, preserving all other rows & columns verbatim.
 */
export function patchPlCompSeedWithDepreciationConfig(seedColsAtoE = [], depConfig = null) {
  const norm = normalizeDepreciationTreatmentConfig(depConfig, {
    plCompSeedColsAtoE: Array.isArray(seedColsAtoE) ? seedColsAtoE : null,
  });
  const next = Array.isArray(seedColsAtoE)
    ? seedColsAtoE.map((r) => (Array.isArray(r) ? [...r] : []))
    : [];
  while (next.length < 29) next.push([]);
  for (const idx of [26, 27, 28]) {
    if (!Array.isArray(next[idx])) next[idx] = [];
  }
  if (!String(next[26][0] || "").trim()) {
    next[26][0] = "Treatment:";
  }
  next[27][0] = norm.defaultMode === "fixed_per_month" ? "FixedPerMonth" : "As-Is";
  next[28][0] = norm.defaultMode === "fixed_per_month" ? round2_(norm.defaultMonthlyAmount) : "";
  return next;
}

const SUMMARY_SKIP_LABELS = new Set([
  "description",
  "income",
  "cost of sales",
  "gross profit",
  "operating expenses",
  "operating profit",
  "net profit",
  "expenses",
  "other income",
  "other expenses",
  "taxation",
  "[total for month]",
]);

function normalizeAccKey_(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function toSignedPlNum_(raw) {
  if (raw === null || raw === undefined || raw === "" || typeof raw === "boolean") return 0;
  if (typeof raw === "number") return Number.isFinite(raw) ? round2_(raw) : 0;
  let s = String(raw).trim();
  if (!s || s.startsWith("#") || s.startsWith("=")) return 0;
  const isParen = /^\(.*\)$/.test(s);
  s = s.replace(/[(),£$€\s]/g, "");
  const n = Number(s);
  if (!Number.isFinite(n)) return 0;
  return round2_(isParen ? -Math.abs(n) : n);
}

function parsePlHeaderToYm_(raw) {
  if (raw === null || raw === undefined || raw === "") return "";
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return `${raw.getUTCFullYear()}-${String(raw.getUTCMonth() + 1).padStart(2, "0")}`;
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 20000 && raw < 100000) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(raw) * 86400000);
    if (!Number.isNaN(d.getTime())) {
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    }
  }
  const s = String(raw).trim();
  if (!s) return "";

  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const ser = parseFloat(s);
    if (ser > 20000 && ser < 100000) {
      const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(ser) * 86400000);
      if (!Number.isNaN(d.getTime())) {
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      }
    }
  }

  // YYYY-MM or YYYY-MM-DD
  const isoMatch = s.match(/^(\d{4})[-/](\d{1,2})(?:[-/]\d{1,2})?(?:[T\s].*)?$/);
  if (isoMatch) {
    const y = parseInt(isoMatch[1], 10);
    const m1 = parseInt(isoMatch[2], 10);
    if (y >= 1990 && y <= 2100 && m1 >= 1 && m1 <= 12) {
      return `${y}-${String(m1).padStart(2, "0")}`;
    }
  }

  // YYMM
  const yymmMatch = s.match(/^(\d{2})(\d{2})$/);
  if (yymmMatch) {
    const m1 = parseInt(yymmMatch[2], 10);
    if (m1 >= 1 && m1 <= 12) {
      return `20${yymmMatch[1]}-${String(m1).padStart(2, "0")}`;
    }
  }

  // dd/MM/yyyy (UK format)
  const dmySlash = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (dmySlash) {
    const m1 = parseInt(dmySlash[2], 10);
    let y = parseInt(dmySlash[3], 10);
    if (y < 100) y += 2000;
    if (m1 >= 1 && m1 <= 12 && y >= 1990 && y <= 2100) {
      return `${y}-${String(m1).padStart(2, "0")}`;
    }
  }

  // dd-MMM-yy / MMM YYYY / MMM-YY
  const dmyAlpha = s.match(/^(?:\d{1,2}[\s/-]+)?([A-Za-z]{3,9})[\s/-]+(\d{2,4})$/);
  if (dmyAlpha) {
    const m1 = MONTH_NAME_TO_1[dmyAlpha[1].toLowerCase()];
    let y = parseInt(dmyAlpha[2], 10);
    if (y < 100) y += 2000;
    if (m1 && y >= 1990 && y <= 2100) {
      return `${y}-${String(m1).padStart(2, "0")}`;
    }
  }

  return "";
}

function monthsBetweenYm_(fromYm, toYm) {
  const m1 = YM_RE.exec(String(fromYm || "").trim());
  const m2 = YM_RE.exec(String(toYm || "").trim());
  if (!m1 || !m2) return Infinity;
  return (parseInt(m2[1], 10) * 12 + parseInt(m2[2], 10)) - (parseInt(m1[1], 10) * 12 + parseInt(m1[2], 10));
}

function isConsistentMonthlyDepreciationPair_(a, b) {
  if (!(a >= 1 && b >= 1)) return false;
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return hi / lo <= 1.6 || Math.abs(a - b) <= 25;
}

function getCurrentLondonYm_() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  const yr = parts.find((p) => p.type === "year")?.value || String(new Date().getUTCFullYear());
  const mo = parts.find((p) => p.type === "month")?.value || String(new Date().getUTCMonth() + 1).padStart(2, "0");
  return `${yr}-${mo}`;
}

/**
 * Detects consistent actual monthly depreciation recorded in the accounting tool
 * P&L while the client's effective depreciation treatment for those months is
 * set to `fixed_per_month`.
 *
 * Returns `null` if fixed monthly depreciation is not active for any qualifying
 * streak of at least `minConsecutiveMonths` recent months.
 */
export function detectConsistentActualDepreciationUnderFixedMode({
  depConfig = null,
  plCompSeedColsAtoE = null,
  fyStartDateRaw = "",
  accountingCategoryMappings = null,
  contractorCategories = [],
  passthroughCategories = [],
  plLines = [],
  plHeaders = [],
  year0PlHeaders = [],
  excludedJournalDepreciationByYm = null,
  nowYm = "",
  minConsecutiveMonths = 2,
  maxStaleMonths = 3,
} = {}) {
  const normDep = normalizeDepreciationTreatmentConfig(depConfig, { plCompSeedColsAtoE });
  const hasAnyFixed =
    normDep.defaultMode === "fixed_per_month" ||
    Object.values(normDep.byFyStartYm || {}).some((ov) => ov?.mode === "fixed_per_month");
  if (!hasAnyFixed) return null;

  const fyStartMonth1 = parseFyStartMonth1(fyStartDateRaw);
  const clientFy1StartYm = parseFyStartYm(fyStartDateRaw);
  const effectiveNowYm = YM_RE.test(String(nowYm || "").trim())
    ? String(nowYm).trim()
    : getCurrentLondonYm_();

  const accMap =
    accountingCategoryMappings && typeof accountingCategoryMappings === "object"
      ? accountingCategoryMappings
      : {};

  const explicitDepSet = new Set();
  for (const name of Array.isArray(accMap.depreciation) ? accMap.depreciation : []) {
    const k = normalizeAccKey_(name);
    if (k) explicitDepSet.add(k);
  }
  if (Array.isArray(plCompSeedColsAtoE)) {
    for (const rIdx of [25, 26, 27]) {
      const k = normalizeAccKey_(plCompSeedColsAtoE?.[rIdx]?.[1]);
      if (k) explicitDepSet.add(k);
    }
  }

  const nonDepExplicitSet = new Set();
  const nonDepLists = [
    accMap.revenue,
    accMap.cosStaffCosts,
    accMap.nonCosStaffCosts,
    accMap.corporationTax,
    accMap.otherCostOfSale,
    accMap.nonOperatingIncome,
    accMap.nonOperatingExpenses,
    accMap.ignore,
    contractorCategories,
    passthroughCategories,
  ];
  for (const list of nonDepLists) {
    if (!Array.isArray(list)) continue;
    for (const name of list) {
      const k = normalizeAccKey_(name);
      if (k) nonDepExplicitSet.add(k);
    }
  }

  const matchedRows = [];
  for (const row of Array.isArray(plLines) ? plLines : []) {
    if (!row || typeof row !== "object") continue;
    const rowKind = String(row.row_kind || "account").trim().toLowerCase();
    if (rowKind === "section" || rowKind === "total" || rowKind === "blank") continue;
    const label = String(row.account_name || "").trim();
    if (!label) continue;
    const normLabel = normalizeAccKey_(label);
    if (
      !normLabel ||
      label.startsWith("#") ||
      label.startsWith("---") ||
      label.startsWith("===") ||
      normLabel.startsWith("total ") ||
      normLabel.startsWith("less ") ||
      normLabel.endsWith(" total") ||
      SUMMARY_SKIP_LABELS.has(normLabel)
    ) {
      continue;
    }
    const isDepMatch =
      explicitDepSet.has(normLabel) ||
      (!nonDepExplicitSet.has(normLabel) &&
        !/\baccumulated\s+depreciation\b/i.test(label) &&
        /\bdepreciation\b/i.test(label));
    if (isDepMatch) {
      matchedRows.push({ row, label });
    }
  }

  if (matchedRows.length === 0) return null;

  const actualByYm = Object.create(null);
  const matchedAccountsSet = new Set();

  const ingestTab = (sourceTab, headers) => {
    const colYms = (Array.isArray(headers) ? headers.slice(1) : []).map(parsePlHeaderToYm_);
    if (!colYms.some(Boolean)) return;

    const tabSums = Object.create(null);
    for (const ym of colYms) {
      if (ym && !PROTOTYPE_KEYS.has(ym)) tabSums[ym] = 0;
    }

    for (const { row, label } of matchedRows) {
      const rowTab = String(row.source_tab || "PLFromApp").trim();
      if (rowTab !== sourceTab) continue;
      const vals =
        Array.isArray(row.monthly_amounts) && row.monthly_amounts.length > 0
          ? row.monthly_amounts
          : (Array.isArray(row.raw_row) ? row.raw_row.slice(1) : []);
      for (let i = 0; i < colYms.length; i++) {
        const ym = colYms[i];
        if (!ym || PROTOTYPE_KEYS.has(ym)) continue;
        const amt = toSignedPlNum_(vals[i]);
        if (Math.abs(amt) >= 0.01) {
          tabSums[ym] = round2_((tabSums[ym] || 0) + amt);
          matchedAccountsSet.add(label);
        }
      }
    }

    for (const [ym, val] of Object.entries(tabSums)) {
      if (!PROTOTYPE_KEYS.has(ym)) {
        actualByYm[ym] = round2_(val);
      }
    }
  };

  ingestTab("Year0PLFromApp", year0PlHeaders);
  ingestTab("PLFromApp", plHeaders);

  if (
    excludedJournalDepreciationByYm &&
    typeof excludedJournalDepreciationByYm === "object" &&
    !Array.isArray(excludedJournalDepreciationByYm)
  ) {
    for (const [ym, delta] of Object.entries(excludedJournalDepreciationByYm)) {
      if (PROTOTYPE_KEYS.has(ym) || !Object.prototype.hasOwnProperty.call(actualByYm, ym)) continue;
      actualByYm[ym] = round2_(actualByYm[ym] - (Number(delta) || 0));
    }
  }

  const qualifyingMonths = [];
  for (const ym of Object.keys(actualByYm).sort()) {
    if (ym > effectiveNowYm) continue;
    if (clientFy1StartYm && ym < clientFy1StartYm) continue;
    const eff = resolveMonthlyDepreciationForYm(normDep, ym, fyStartMonth1);
    if (eff.mode !== "fixed_per_month") continue;
    const amount = round2_(actualByYm[ym]);
    if (amount >= 1.0) {
      qualifyingMonths.push({
        ym,
        amount,
        fixedMonthlyAmount: eff.monthlyAmount,
        fyStartYm: eff.fyStartYm,
        isFyOverride: eff.isFyOverride,
      });
    }
  }

  if (qualifyingMonths.length === 0) return null;

  const streaks = [];
  let currentStreak = [qualifyingMonths[0]];
  for (let i = 1; i < qualifyingMonths.length; i++) {
    const prev = currentStreak[currentStreak.length - 1];
    const curr = qualifyingMonths[i];
    if (
      addMonthsToYm(prev.ym, 1) === curr.ym &&
      isConsistentMonthlyDepreciationPair_(prev.amount, curr.amount)
    ) {
      currentStreak.push(curr);
    } else {
      streaks.push(currentStreak);
      currentStreak = [curr];
    }
  }
  streaks.push(currentStreak);

  const minLen = Math.max(2, Number(minConsecutiveMonths) || 2);
  const qualifying = streaks.filter(
    (s) => s.length >= minLen && monthsBetweenYm_(s[s.length - 1].ym, effectiveNowYm) <= maxStaleMonths
  );
  if (qualifying.length === 0) return null;

  const best = qualifying[qualifying.length - 1];
  const firstEntry = best[0];
  const lastEntry = best[best.length - 1];
  const avg = round2_(best.reduce((s, x) => s + x.amount, 0) / best.length);

  return {
    fyStartYm: lastEntry.fyStartYm,
    fyRangeLabel: lastEntry.fyStartYm ? formatFyRangeLabel(lastEntry.fyStartYm) : "",
    isFyOverride: Boolean(lastEntry.isFyOverride),
    fixedMonthlyAmount: round2_(lastEntry.fixedMonthlyAmount),
    defaultMode: normDep.defaultMode,
    defaultMonthlyAmount: round2_(normDep.defaultMonthlyAmount),
    consecutiveMonths: best.length,
    firstMonthYm: firstEntry.ym,
    lastMonthYm: lastEntry.ym,
    averageActualMonthly: avg,
    monthlyBreakdown: best.map((x) => ({
      ym: x.ym,
      label: formatYmShortLabel(x.ym),
      amount: round2_(x.amount),
    })),
    matchedAccounts: [...matchedAccountsSet],
  };
}

/**
 * Computes the next depreciation treatment configuration when switching a
 * financial year (and optionally future financial years) to `as_is` without
 * clobbering earlier `fixed_per_month` financial years.
 */
export function computeDepreciationConfigAfterSwitchingFyToAsIs(
  depConfig,
  fyStartYm = "",
  { fyList = [], includeFutureFys = true } = {}
) {
  const norm = normalizeDepreciationTreatmentConfig(depConfig);
  const targetFy = YM_RE.test(String(fyStartYm || "").trim()) ? String(fyStartYm).trim() : "";
  if (!targetFy) {
    return normalizeDepreciationTreatmentConfig({
      defaultMode: "as_is",
      defaultMonthlyAmount: 0,
      byFyStartYm: {},
    });
  }

  const nextByFy = { ...(norm.byFyStartYm || {}) };

  if (norm.defaultMode === "as_is") {
    delete nextByFy[targetFy];
    if (includeFutureFys) {
      for (const [k, v] of Object.entries(nextByFy)) {
        if (k >= targetFy && v?.mode === "fixed_per_month") {
          delete nextByFy[k];
        }
      }
    }
    return normalizeDepreciationTreatmentConfig({
      defaultMode: "as_is",
      defaultMonthlyAmount: 0,
      byFyStartYm: nextByFy,
    });
  }

  // defaultMode === "fixed_per_month"
  if (!includeFutureFys) {
    nextByFy[targetFy] = { mode: "as_is", monthlyAmount: 0 };
    return normalizeDepreciationTreatmentConfig({
      ...norm,
      byFyStartYm: nextByFy,
    });
  }

  for (const fy of Array.isArray(fyList) ? fyList : []) {
    const startYm = String(fy?.fyStartYm || "").trim();
    if (!startYm || !YM_RE.test(startYm) || PROTOTYPE_KEYS.has(startYm)) continue;
    if (startYm < targetFy && !Object.prototype.hasOwnProperty.call(nextByFy, startYm)) {
      nextByFy[startYm] = {
        mode: "fixed_per_month",
        monthlyAmount: norm.defaultMonthlyAmount,
      };
    }
  }
  for (const [k, v] of Object.entries(nextByFy)) {
    if (k >= targetFy && v?.mode === "fixed_per_month") {
      delete nextByFy[k];
    }
  }

  return normalizeDepreciationTreatmentConfig({
    defaultMode: "as_is",
    defaultMonthlyAmount: 0,
    byFyStartYm: nextByFy,
  });
}
