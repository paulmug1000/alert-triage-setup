/**
 * Pure client- & server-safe helpers for Lead source, bookings & pipeline analysis.
 * Matches management report Section J (`mgmtRepEngine.js`) and chart palette/labels
 * (`mgmtRepChartRenderer.js`) verbatim.
 */

export const LEAD_SOURCE_CHART_PALETTE = Object.freeze([
  "#4472c4", // Royal blue
  "#ed7d31", // Orange
  "#a5a5a5", // Medium grey
  "#ffc000", // Amber / Gold
  "#5b9bd5", // Sky blue
  "#70ad47", // Green
  "#f4b183", // Peach
  "#b4c7e7", // Soft periwinkle blue
  "#a9d18e", // Soft sage green
  "#8faadc", // Cornflower blue
  "#ffd966", // Warm yellow
  "#c9c9c9", // Silver grey
  "#f8cbad", // Light apricot
  "#264478", // Deep navy
  "#9e480e", // Rust orange
]);

export const NO_LEAD_SOURCE_KEY = "__no_lead_source_captured__";
export const NO_LEAD_SOURCE_LABEL = "No lead source captured";

export const PERIOD_OPTIONS = Object.freeze([12, 6, 3, 1]);

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const UPPERCASE_ACRONYMS = new Set([
  "UCL", "NHS", "UK", "US", "USA", "UAE", "EU", "UN", "BBC", "ITV", "LSE", "KCL",
  "QMUL", "SOAS", "UAL", "UWE", "MIT", "PLOS", "BMJ", "NIHR", "UKRI", "MRC",
  "EPSRC", "ESRC", "AHRC", "BBSRC", "STFC", "NERC", "CRUK", "BHF", "GOSH", "RSA",
  "RIBA", "RICS", "CIPD", "CIM", "ACCA", "ICAEW", "CIMA", "FCA", "HMRC", "PAYE",
  "VAT", "B2B", "B2C", "D2C", "PR", "HR", "IT", "AI", "VR", "AR", "UI", "UX",
  "SEO", "PPC", "CRM", "ERP", "API", "PLC", "LLP", "LLC", "CIC", "CEO", "CFO",
  "COO", "CTO", "CMO", "MD", "VP", "R&D", "P&L", "YTD", "MTD", "QTD", "FY",
  "Q1", "Q2", "Q3", "Q4", "H1", "H2", "ROI", "KPI", "OKR", "SLA", "SME", "VC",
  "PE", "IP", "ESG", "CSR", "EDI", "DEI", "NGO", "WHO", "OECD", "NATO", "DEFRA",
  "DSIT", "DCMS", "DHSC", "DFE", "DFT", "DWP", "MOD", "MOJ", "FCDO", "GLA", "TFL",
  "HS2", "CBI", "FSB", "GEO", "IRL",
]);

const LOWERCASE_CONNECTORS = new Set([
  "and", "of", "the", "for", "in", "on", "to", "at", "by", "from", "with", "into", "per", "via",
]);

/**
 * Cleans up capitalisation artifacts and preserves acronyms, verbatim to `normalizeReportLabel`.
 */
export function normalizeLeadSourceLabel(raw) {
  if (raw === null || raw === undefined) return "";
  let s = String(raw).trim();
  if (!s) return "";

  s = s.replace(/(['’])([A-Z][a-z]*)\b/g, (match, apos, suffix) => {
    const lower = suffix.toLowerCase();
    if (["s", "t", "ll", "ve", "re", "d", "m"].includes(lower)) {
      return `${apos}${lower}`;
    }
    return match;
  });

  let wordIndex = 0;
  s = s.replace(/(^|[\s(\[/,-]+)([A-Za-z0-9&]+)/g, (match, prefix, word) => {
    const currentIdx = wordIndex++;
    const upper = word.toUpperCase();
    if (UPPERCASE_ACRONYMS.has(upper)) {
      return `${prefix}${upper}`;
    }
    const lower = word.toLowerCase();
    const isAfterPunctuation = /[:(\[-]\s*$/.test(prefix);
    if (currentIdx > 0 && !isAfterPunctuation && LOWERCASE_CONNECTORS.has(lower)) {
      return `${prefix}${lower}`;
    }
    return `${prefix}${word}`;
  });

  return s;
}

/**
 * Strips the standard 6-character prefix (e.g. "STN - ") verbatim to `mgmtRepEngine.js`.
 */
export function getShortLeadSourceLabel(fullSrc) {
  const clean = String(fullSrc || "").trim();
  if (!clean) return "";
  return clean.length > 6 ? clean.slice(6).trim() || clean.slice(6) : clean;
}

export function formatYm(year, month1) {
  return `${String(year).padStart(4, "0")}-${String(month1).padStart(2, "0")}`;
}

export function parseYm(ymStr) {
  const m = String(ymStr || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month1 = Number(m[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month1) || month1 < 1 || month1 > 12) return null;
  return { year, month1 };
}

export function addMonthsYm(ymStr, deltaMonths) {
  const parsed = parseYm(ymStr);
  if (!parsed) return "";
  const total = parsed.year * 12 + (parsed.month1 - 1) + Math.trunc(deltaMonths);
  const year = Math.floor(total / 12);
  const month1 = ((total % 12) + 12) % 12 + 1;
  return formatYm(year, month1);
}

export function formatLongMonthYm(ymStr) {
  const parsed = parseYm(ymStr);
  if (!parsed) return String(ymStr || "");
  return `${MONTHS_SHORT[parsed.month1 - 1]} ${parsed.year}`;
}

export function formatShortMonthYm(ymStr) {
  const parsed = parseYm(ymStr);
  if (!parsed) return String(ymStr || "");
  return `${MONTHS_SHORT[parsed.month1 - 1]} ${String(parsed.year).slice(-2)}`;
}

export function getLondonCurrentYm(nowDate = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(nowDate);
  const y = Number(parts.find((p) => p.type === "year")?.value);
  const m = Number(parts.find((p) => p.type === "month")?.value);
  return formatYm(y, m);
}

export function getLondonLastCompletedYm(nowDate = new Date()) {
  return addMonthsYm(getLondonCurrentYm(nowDate), -1);
}

/**
 * Builds a contiguous descending list of selectable end months from `currentYm`
 * down to the earliest job month (or at least 12 months back from `defaultEndYm`).
 */
export function buildAvailableEndMonths({
  items = [],
  excludedItems = [],
  defaultEndYm = getLondonLastCompletedYm(),
  currentYm = getLondonCurrentYm(),
} = {}) {
  const minFloorYm = addMonthsYm(defaultEndYm, -11) || defaultEndYm;
  let earliestYm = minFloorYm;
  for (const list of [items, excludedItems]) {
    for (const it of list || []) {
      const ym = String(it?.monthYm || "").trim();
      if (/^\d{4}-\d{2}$/.test(ym) && ym < earliestYm) {
        earliestYm = ym;
      }
    }
  }
  const topYm = currentYm && currentYm >= defaultEndYm ? currentYm : defaultEndYm;
  const parsedTop = parseYm(topYm);
  const parsedEarliest = parseYm(earliestYm);
  if (!parsedTop || !parsedEarliest) return [];

  const diff = (parsedTop.year - parsedEarliest.year) * 12 + (parsedTop.month1 - parsedEarliest.month1);
  const count = Math.min(180, Math.max(12, diff + 1));
  const out = [];
  for (let i = 0; i < count; i++) {
    const ym = addMonthsYm(topYm, -i);
    const label = formatLongMonthYm(ym);
    out.push({
      ym,
      label: ym === currentYm ? `${label} (month-to-date)` : label,
      shortLabel: formatShortMonthYm(ym),
      isCurrentMonth: ym === currentYm,
    });
  }
  return out;
}

function compareBreakdownItems_(a, b) {
  const da = String(a?.dateIso || "");
  const db = String(b?.dateIso || "");
  if (da !== db) return db.localeCompare(da);
  const amtDiff = (Number(b?.amount) || 0) - (Number(a?.amount) || 0);
  if (Math.abs(amtDiff) > 0.0001) return amtDiff;
  return String(a?.customerName || "").localeCompare(String(b?.customerName || ""));
}

/**
 * Computes the complete window matrix, chart series, pie slices, and drill-down
 * job maps for a given period length (`12 | 6 | 3 | 1`) and ending month (`endYm`).
 */
export function buildLeadSourceWindowView({
  items = [],
  excludedItems = [],
  configuredSources = [],
  endYm,
  periodMonths = 12,
} = {}) {
  const safePeriod = PERIOD_OPTIONS.includes(Number(periodMonths)) ? Number(periodMonths) : 12;
  const resolvedEndYm = parseYm(endYm) ? endYm : getLondonLastCompletedYm();

  const months = [];
  const monthIdxByYm = new Map();
  for (let i = 0; i < safePeriod; i++) {
    const ym = addMonthsYm(resolvedEndYm, i - (safePeriod - 1));
    monthIdxByYm.set(ym, i);
    months.push({
      ym,
      index: i,
      label: formatLongMonthYm(ym),
      shortLabel: formatShortMonthYm(ym),
      total: 0,
      jobCount: 0,
      segments: [],
    });
  }

  // Build canonical ordered source buckets from configuredSources (verbatim to KeyInfo!G32:G72)
  const orderedSources = [];
  const sourceByKey = new Map();
  for (const rawSrc of configuredSources || []) {
    const fullSrc = String(rawSrc || "").trim();
    if (!fullSrc) continue;
    const key = fullSrc.toLowerCase();
    if (PROTOTYPE_KEYS.has(key) || sourceByKey.has(key)) continue;
    const shortLabel = getShortLeadSourceLabel(fullSrc);
    if (!shortLabel) continue;
    const displayLabel = normalizeLeadSourceLabel(shortLabel);
    const entry = {
      key,
      fullSrc,
      shortLabel,
      displayLabel,
      values: new Array(safePeriod).fill(0),
      counts: new Array(safePeriod).fill(0),
      total: 0,
      jobCount: 0,
      jobs: [],
    };
    sourceByKey.set(key, entry);
    orderedSources.push(entry);
  }

  const noLeadSourceEntry = {
    key: NO_LEAD_SOURCE_KEY,
    fullSrc: "",
    shortLabel: NO_LEAD_SOURCE_LABEL,
    displayLabel: NO_LEAD_SOURCE_LABEL,
    values: new Array(safePeriod).fill(0),
    counts: new Array(safePeriod).fill(0),
    total: 0,
    jobCount: 0,
    jobs: [],
  };
  sourceByKey.set(NO_LEAD_SOURCE_KEY, noLeadSourceEntry);
  orderedSources.push(noLeadSourceEntry);

  const jobsByMonth = Object.create(null);
  const jobsByMonthAndSource = Object.create(null);
  for (const m of months) {
    jobsByMonth[m.ym] = [];
  }

  for (const item of items || []) {
    if (!item || typeof item !== "object") continue;
    const mIdx = monthIdxByYm.get(item.monthYm);
    if (mIdx === undefined) continue;
    const rawKey = String(item.leadSourceKey || item.leadSourceRaw || "").trim().toLowerCase();
    const resolvedKey =
      rawKey && !PROTOTYPE_KEYS.has(rawKey) && sourceByKey.has(rawKey)
        ? rawKey
        : NO_LEAD_SOURCE_KEY;
    const srcBucket = sourceByKey.get(resolvedKey);
    if (!srcBucket) continue;
    const amt = Number(item.amount) || 0;
    if (!Number.isFinite(amt) || amt === 0) continue;

    srcBucket.values[mIdx] += amt;
    srcBucket.counts[mIdx] += 1;
    srcBucket.total += amt;
    srcBucket.jobCount += 1;
    srcBucket.jobs.push(item);

    jobsByMonth[item.monthYm].push(item);
    const pairKey = `${item.monthYm}::${resolvedKey}`;
    if (!jobsByMonthAndSource[pairKey]) {
      jobsByMonthAndSource[pairKey] = [];
    }
    jobsByMonthAndSource[pairKey].push(item);
  }

  // Filter to active sources matching mgmtRepEngine (`shortLabel && total > 0`)
  const activeSources = [];
  let activeIdx = 0;
  for (const sb of orderedSources) {
    if (!sb.shortLabel || sb.total <= 0) continue;
    const color = LEAD_SOURCE_CHART_PALETTE[activeIdx % LEAD_SOURCE_CHART_PALETTE.length];
    activeIdx += 1;
    activeSources.push({
      key: sb.key,
      fullSrc: sb.fullSrc,
      shortLabel: sb.shortLabel,
      displayLabel: sb.displayLabel,
      color,
      values: sb.values,
      counts: sb.counts,
      total: sb.total,
      jobCount: sb.jobCount,
      sharePct: 0,
    });
  }

  const grandTotal = activeSources.reduce((acc, s) => acc + s.total, 0);
  const totalJobCount = activeSources.reduce((acc, s) => acc + s.jobCount, 0);

  for (const s of activeSources) {
    s.sharePct = grandTotal > 0 ? (s.total / grandTotal) * 100 : 0;
  }

  // Populate per-month totals & ordered stacked segments
  for (let mIdx = 0; mIdx < months.length; mIdx++) {
    const m = months[mIdx];
    let mTotal = 0;
    let mCount = 0;
    const segs = [];
    for (const s of activeSources) {
      const val = s.values[mIdx] || 0;
      const cnt = s.counts[mIdx] || 0;
      if (val > 0) {
        segs.push({
          sourceKey: s.key,
          label: s.displayLabel,
          shortLabel: s.shortLabel,
          color: s.color,
          value: val,
          jobCount: cnt,
        });
        mTotal += val;
        mCount += cnt;
      }
    }
    m.total = mTotal;
    m.jobCount = mCount;
    m.segments = segs;
  }

  // Sort drill-down job lists
  const jobsBySource = Object.create(null);
  for (const s of activeSources) {
    const raw = sourceByKey.get(s.key)?.jobs || [];
    jobsBySource[s.key] = [...raw].sort(compareBreakdownItems_);
  }
  for (const ym of Object.keys(jobsByMonth)) {
    jobsByMonth[ym].sort(compareBreakdownItems_);
  }
  for (const pairKey of Object.keys(jobsByMonthAndSource)) {
    jobsByMonthAndSource[pairKey].sort(compareBreakdownItems_);
  }

  const excludedJobsInWindow = (excludedItems || [])
    .filter((it) => monthIdxByYm.has(it?.monthYm))
    .sort(compareBreakdownItems_);
  const excludedTotalInWindow = excludedJobsInWindow.reduce((sum, it) => sum + (Number(it.amount) || 0), 0);

  const pieItems = activeSources.map((s) => ({
    key: s.key,
    label: s.displayLabel,
    shortLabel: s.shortLabel,
    value: s.total,
    sharePct: s.sharePct,
    jobCount: s.jobCount,
    color: s.color,
  }));

  const topSource = activeSources.length > 0
    ? activeSources.reduce((best, cur) => (cur.total > best.total ? cur : best), activeSources[0])
    : null;

  return {
    periodMonths: safePeriod,
    endYm: resolvedEndYm,
    months,
    activeSources,
    pieItems,
    grandTotal,
    totalJobCount,
    monthlyAverage: safePeriod > 0 ? grandTotal / safePeriod : 0,
    topSource,
    jobsByMonth,
    jobsBySource,
    jobsByMonthAndSource,
    excludedJobsInWindow,
    excludedTotalInWindow,
  };
}
