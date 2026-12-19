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
  const count = Math.max(1, Math.min(6, Math.trunc(Number(fyCount) || 3)));
  const out = [];
  for (let i = 0; i < count; i++) {
    const fyStartYm = addMonthsToYm(startYm, i * 12);
    const fyEndYm = addMonthsToYm(fyStartYm, 11);
    out.push({
      fyIndex: i + 1,
      fyLabel: `FY${i + 1}`,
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
