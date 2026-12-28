/**
 * Pure client- & server-safe helpers for Lead source, bookings & pipeline analysis.
 * Matches management report Section J (`mgmtRepEngine.js`) and chart palette/labels
 * (`mgmtRepChartRenderer.js`) verbatim.
 */

import {
  REDUCTION_REASON_LABELS,
  REDUCTION_REASON_ORDER,
  REDUCTION_CHART_PALETTE,
} from "./bookingAdjustmentsEngine.js";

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
      label: ym === currentYm ? `${label} (to date)` : label,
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
  endYm = undefined,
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
    excludedCount: excludedJobsInWindow.length,
  };
}

/**
 * Builds the window matrix, chart series, pie items, KPIs, and drill-down maps
 * for the separate Booking Reductions stream grouped by reduction type.
 */
export function buildReductionsWindowView({
  items = [],
  excludedItems = [],
  grossBookingsTotal = 0,
  endYm = undefined,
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

  const orderedReasons = [];
  const reasonByKey = new Map();
  for (const code of REDUCTION_REASON_ORDER) {
    const label = REDUCTION_REASON_LABELS[code] || "Booking reduction";
    const entry = {
      key: code,
      fullSrc: label,
      shortLabel: label,
      displayLabel: label,
      values: new Array(safePeriod).fill(0),
      counts: new Array(safePeriod).fill(0),
      total: 0,
      jobCount: 0,
      jobs: [],
    };
    reasonByKey.set(code, entry);
    orderedReasons.push(entry);
  }

  const jobsByMonth = Object.create(null);
  const jobsByMonthAndSource = Object.create(null);
  for (const m of months) jobsByMonth[m.ym] = [];

  for (const item of items || []) {
    if (!item || typeof item !== "object") continue;
    const mIdx = monthIdxByYm.get(item.monthYm);
    if (mIdx === undefined) continue;
    const rawCode = String(item.reasonCode || "other").trim().toLowerCase();
    const resolvedKey = reasonByKey.has(rawCode) ? rawCode : "other";
    const bucket = reasonByKey.get(resolvedKey);
    const amt = Math.abs(Number(item.amount) || 0);
    if (!bucket || !Number.isFinite(amt) || amt <= 0) continue;

    bucket.values[mIdx] += amt;
    bucket.counts[mIdx] += 1;
    bucket.total += amt;
    bucket.jobCount += 1;
    bucket.jobs.push(item);

    jobsByMonth[item.monthYm].push(item);
    const pairKey = `${item.monthYm}::${resolvedKey}`;
    if (!jobsByMonthAndSource[pairKey]) jobsByMonthAndSource[pairKey] = [];
    jobsByMonthAndSource[pairKey].push(item);
  }

  const activeSources = [];
  orderedReasons.forEach((rb, idx) => {
    if (rb.total <= 0) return;
    activeSources.push({
      key: rb.key,
      fullSrc: rb.fullSrc,
      shortLabel: rb.shortLabel,
      displayLabel: rb.displayLabel,
      color: REDUCTION_CHART_PALETTE[idx % REDUCTION_CHART_PALETTE.length],
      values: rb.values,
      counts: rb.counts,
      total: rb.total,
      jobCount: rb.jobCount,
      sharePct: 0,
    });
  });

  const grandTotal = activeSources.reduce((acc, s) => acc + s.total, 0);
  const totalJobCount = activeSources.reduce((acc, s) => acc + s.jobCount, 0);
  for (const s of activeSources) {
    s.sharePct = grandTotal > 0 ? (s.total / grandTotal) * 100 : 0;
  }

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

  const jobsBySource = Object.create(null);
  for (const s of activeSources) {
    jobsBySource[s.key] = [...(reasonByKey.get(s.key)?.jobs || [])].sort(compareBreakdownItems_);
  }
  for (const ym of Object.keys(jobsByMonth)) jobsByMonth[ym].sort(compareBreakdownItems_);
  for (const pk of Object.keys(jobsByMonthAndSource)) jobsByMonthAndSource[pk].sort(compareBreakdownItems_);

  const excludedJobsInWindow = (excludedItems || [])
    .filter((it) => monthIdxByYm.has(it?.monthYm))
    .sort(compareBreakdownItems_);
  const excludedTotalInWindow = excludedJobsInWindow.reduce((sum, it) => sum + Math.abs(Number(it.amount) || 0), 0);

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
  const safeGross = Number.isFinite(Number(grossBookingsTotal)) ? Number(grossBookingsTotal) : 0;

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
    grossBookingsTotal: safeGross,
    netBookings: safeGross - grandTotal,
    jobsByMonth,
    jobsBySource,
    jobsByMonthAndSource,
    excludedJobsInWindow,
    excludedTotalInWindow,
    excludedCount: excludedJobsInWindow.length,
  };
}

/**
 * Darkens a 6-digit hex colour for 3D pie side extrusion walls, matching `darkenHex`
 * in `services/mgmtRepChartRenderer.js`.
 */
export function darkenHexColor(hex, factor = 0.72) {
  const clean = String(hex || "").trim().replace("#", "");
  if (!/^[0-9a-f]{6}$/i.test(clean)) return "#30528c";
  const r = Math.max(0, Math.min(255, Math.round(parseInt(clean.slice(0, 2), 16) * factor)));
  const g = Math.max(0, Math.min(255, Math.round(parseInt(clean.slice(2, 4), 16) * factor)));
  const b = Math.max(0, Math.min(255, Math.round(parseInt(clean.slice(4, 6), 16) * factor)));
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

/**
 * Determines whether a hex colour is light enough that dark text reads better inside slices.
 */
export function isLightHexColor(hex) {
  const clean = String(hex || "").trim().replace("#", "");
  if (!/^[0-9a-f]{6}$/i.test(clean)) return false;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
  return luminance > 175;
}

function truncateCalloutLine_(text, maxChars = 24) {
  const clean = String(text || "").trim();
  if (!clean || clean.length <= maxChars) return clean;
  const budget = Math.max(4, maxChars - 1);
  const words = clean.split(/\s+/);
  let prefix = "";
  for (const w of words) {
    const candidate = prefix ? `${prefix} ${w}` : w;
    if (candidate.length <= budget) {
      prefix = candidate;
    } else {
      break;
    }
  }
  if (!prefix) {
    prefix = clean.slice(0, budget).trimEnd();
  }
  prefix = prefix.replace(/[,;:\-–—]+$/g, "").trimEnd() || clean.slice(0, budget);
  return `${prefix}…`;
}

function wrapCalloutLines_(text, maxCharsPerLine = 26, maxLines = 3) {
  const clean = String(text || "").trim();
  if (!clean) return [""];
  if (clean.length <= maxCharsPerLine) return [clean];

  const words = clean.split(/\s+/);
  const lines = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length > maxCharsPerLine && current) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);

  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines - 1);
    const tail = lines.slice(maxLines - 1).join(" ");
    kept.push(tail.length > maxCharsPerLine ? truncateCalloutLine_(tail, maxCharsPerLine) : tail);
    return kept;
  }
  return lines.map((ln) => (ln.length > maxCharsPerLine ? truncateCalloutLine_(ln, maxCharsPerLine) : ln));
}

/**
 * Computes 3D angled elliptical pie geometry, slice extrusion walls, and collision-free
 * left/right exterior callouts matching `renderPie3DSvg` (`mgmtRepChartRenderer.js`).
 */
export function computePie3DLayout({
  pieItems = [],
  grandTotal = 0,
  width = 860,
  height = 440,
  rx = 225,
  ry = 142,
  depth = 28,
} = {}) {
  const safeTotal =
    Number(grandTotal) > 0
      ? Number(grandTotal)
      : (pieItems || []).reduce((acc, it) => acc + Math.max(0, Number(it?.value) || 0), 0);

  const cx = width / 2;
  const cy = Math.round(height / 2 - depth * 0.35);

  const getPieHalfWidthAtY = (y) => {
    let maxW = 0;
    const dyTop = (y - cy) / ry;
    if (Math.abs(dyTop) <= 1) {
      maxW = Math.max(maxW, rx * Math.sqrt(Math.max(0, 1 - dyTop * dyTop)));
    }
    const dyBot = (y - (cy + depth)) / ry;
    if (Math.abs(dyBot) <= 1 && y >= cy) {
      maxW = Math.max(maxW, rx * Math.sqrt(Math.max(0, 1 - dyBot * dyBot)));
    }
    if (y >= cy && y <= cy + depth) {
      maxW = Math.max(maxW, rx);
    }
    return maxW;
  };

  const getPieHalfWidthInBand = (yMin, yMax) => {
    let maxW = 0;
    for (let y = yMin; y <= yMax; y += 4) {
      maxW = Math.max(maxW, getPieHalfWidthAtY(y));
    }
    maxW = Math.max(maxW, getPieHalfWidthAtY(yMin), getPieHalfWidthAtY(yMax));
    return maxW;
  };

  let angle = -Math.PI / 2;
  const slices = (pieItems || []).map((it) => {
    const val = Math.max(0, Number(it?.value) || 0);
    const frac = safeTotal > 0 ? val / safeTotal : 0;
    const sweep = frac * Math.PI * 2;
    const startAngle = angle;
    const endAngle = angle + sweep;
    const midAngle = startAngle + sweep / 2;
    angle = endAngle;

    const cosM = Math.cos(midAngle);
    const sinM = Math.sin(midAngle);
    const anchorX = cx + rx * 0.85 * cosM;
    const anchorY = cy + ry * 0.85 * sinM;
    const labelX = cx + rx * 0.62 * cosM;
    const labelY = cy + ry * 0.62 * sinM + 4;

    const isFullCircle = frac >= 0.9999;
    let topPath = "";
    if (!isFullCircle && sweep > 0) {
      const x1 = cx + rx * Math.cos(startAngle);
      const y1 = cy + ry * Math.sin(startAngle);
      const x2 = cx + rx * Math.cos(endAngle);
      const y2 = cy + ry * Math.sin(endAngle);
      const largeArc = sweep > Math.PI ? 1 : 0;
      topPath = `M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${rx} ${ry} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`;
    }

    const sidePaths = [];
    const intervals = [
      [startAngle, endAngle],
      [startAngle + Math.PI * 2, endAngle + Math.PI * 2],
    ];
    for (const [a0, a1] of intervals) {
      const visStart = Math.max(0, a0);
      const visEnd = Math.min(Math.PI, a1);
      if (visEnd > visStart + 0.001) {
        const x1 = cx + rx * Math.cos(visStart);
        const y1 = cy + ry * Math.sin(visStart);
        const x2 = cx + rx * Math.cos(visEnd);
        const y2 = cy + ry * Math.sin(visEnd);
        const largeArc = visEnd - visStart > Math.PI ? 1 : 0;
        sidePaths.push(
          [
            `M ${x1.toFixed(2)} ${y1.toFixed(2)}`,
            `A ${rx} ${ry} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`,
            `L ${x2.toFixed(2)} ${(y2 + depth).toFixed(2)}`,
            `A ${rx} ${ry} 0 ${largeArc} 0 ${x1.toFixed(2)} ${(y1 + depth).toFixed(2)}`,
            "Z",
          ].join(" ")
        );
      }
    }

    return {
      ...it,
      frac,
      startAngle,
      endAngle,
      midAngle,
      isFullCircle,
      topPath,
      sidePaths,
      sideColor: darkenHexColor(it?.color, 0.72),
      anchorX,
      anchorY,
      labelX,
      labelY,
      showInteriorLabel: frac >= 0.045,
    };
  });

  const marginX = 14;
  const leftMarginX = marginX;
  const rightMarginX = width - marginX;
  const topCanvasPad = 10;
  const bottomCanvasPad = 8;
  const calloutGap = 5;
  const lineHeight = 13.5;
  const singleTopExtent = 16;
  const singleBottomExtent = 15;
  const singleSlotStep = singleTopExtent + singleBottomExtent + calloutGap;
  const singleMinTopY = topCanvasPad + singleTopExtent;
  const singleMaxBotY = height - bottomCanvasPad - singleBottomExtent;
  const maxSingleSlots = Math.max(1, Math.floor((singleMaxBotY - singleMinTopY) / singleSlotStep) + 1);

  const computeElbowX = (c, lineY, isRight) => {
    const pieHalfWAtLine = getPieHalfWidthAtY(lineY);
    const rawElbow = isRight
      ? Math.max(c.anchorX + 14, cx + pieHalfWAtLine + 14)
      : Math.min(c.anchorX - 14, cx - pieHalfWAtLine - 14);
    return isRight
      ? Math.min(rightMarginX - 108, rawElbow)
      : Math.max(leftMarginX + 108, rawElbow);
  };

  const computeAvailCharsAtY = (c, y, isRight, isSingleLine) => {
    const bandTop = isSingleLine ? y - 16 : y - 30;
    const pieHalfW = getPieHalfWidthInBand(bandTop, y + 4);
    const pieEdgeAvail = cx - marginX - pieHalfW - 14;
    const elbowX = computeElbowX(c, y, isRight);
    const edgeX = isRight ? rightMarginX : leftMarginX;
    const elbowAvail = Math.abs(edgeX - elbowX) - 4;
    const availPx = Math.max(105, Math.min(pieEdgeAvail, elbowAvail));
    return Math.max(14, Math.min(34, Math.floor(availPx / 6.5)));
  };

  const computeCalloutWrapAtY = (c, y, isRight) => {
    const maxChars = computeAvailCharsAtY(c, y, isRight, false);
    const lines = wrapCalloutLines_(c.label, maxChars, 3);
    const topExtent = 4 + (lines.length - 1) * lineHeight + 12;
    const bottomExtent = 15;
    return { lines, topExtent, bottomExtent };
  };

  const leftRaw = [];
  const rightRaw = [];
  for (const s of slices) {
    const item = {
      ...s,
      targetY: s.anchorY,
      lines: [s.label],
      topExtent: singleTopExtent,
      bottomExtent: singleBottomExtent,
    };
    if (Math.cos(s.midAngle) >= 0) rightRaw.push(item);
    else leftRaw.push(item);
  }

  const layoutCalloutSide = (rawList, isRight) => {
    if (rawList.length === 0) return [];

    // Path A: Multi-line wrapped layout with exact post-wrap collision verification
    if (rawList.length <= maxSingleSlots) {
      const wrapped = rawList.map((it) => ({ ...it })).sort((a, b) => a.anchorY - b.anchorY);
      for (let iter = 0; iter < 50; iter++) {
        for (const item of wrapped) {
          const w = computeCalloutWrapAtY(item, item.targetY, isRight);
          item.lines = w.lines;
          item.topExtent = w.topExtent;
          item.bottomExtent = w.bottomExtent;
        }
        let moved = false;
        for (let i = 1; i < wrapped.length; i++) {
          const minGap = wrapped[i - 1].bottomExtent + wrapped[i].topExtent + calloutGap;
          const diff = wrapped[i].targetY - wrapped[i - 1].targetY;
          if (diff < minGap - 0.1) {
            const push = (minGap - diff) / 2;
            wrapped[i - 1].targetY -= push;
            wrapped[i].targetY += push;
            moved = true;
          }
        }
        const minTopY = topCanvasPad + wrapped[0].topExtent;
        if (wrapped[0].targetY < minTopY) wrapped[0].targetY = minTopY;
        const maxBotY = height - bottomCanvasPad - wrapped[wrapped.length - 1].bottomExtent;
        if (wrapped[wrapped.length - 1].targetY > maxBotY) wrapped[wrapped.length - 1].targetY = maxBotY;
        if (!moved) break;
      }

      // Final forward push + backward clamp using settled extents
      for (let i = 1; i < wrapped.length; i++) {
        const minGap = wrapped[i - 1].bottomExtent + wrapped[i].topExtent + calloutGap;
        if (wrapped[i].targetY - wrapped[i - 1].targetY < minGap) {
          wrapped[i].targetY = wrapped[i - 1].targetY + minGap;
        }
      }
      const lastIdx = wrapped.length - 1;
      const maxLastY = height - bottomCanvasPad - wrapped[lastIdx].bottomExtent;
      if (wrapped[lastIdx].targetY > maxLastY) {
        wrapped[lastIdx].targetY = maxLastY;
      }
      for (let i = lastIdx - 1; i >= 0; i--) {
        const minGap = wrapped[i].bottomExtent + wrapped[i + 1].topExtent + calloutGap;
        if (wrapped[i].targetY > wrapped[i + 1].targetY - minGap) {
          wrapped[i].targetY = wrapped[i + 1].targetY - minGap;
        }
      }

      // Recompute final wrap lines at settled targetY & verify zero overlap / zero clip
      for (const item of wrapped) {
        const w = computeCalloutWrapAtY(item, item.targetY, isRight);
        item.lines = w.lines;
        item.topExtent = w.topExtent;
        item.bottomExtent = w.bottomExtent;
      }
      let fitsWrapped =
        wrapped[0].targetY - wrapped[0].topExtent >= topCanvasPad - 0.5 &&
        wrapped[lastIdx].targetY + wrapped[lastIdx].bottomExtent <= height - bottomCanvasPad + 0.5;
      if (fitsWrapped) {
        for (let i = 1; i < wrapped.length; i++) {
          const minGap = wrapped[i - 1].bottomExtent + wrapped[i].topExtent + calloutGap;
          if (wrapped[i].targetY - wrapped[i - 1].targetY < minGap - 0.5) {
            fitsWrapped = false;
            break;
          }
        }
      }
      if (fitsWrapped) return wrapped;
    }

    // Path B: Guaranteed-fit single-line fallback prioritizing largest slices
    const prioritized = rawList.length > maxSingleSlots
      ? [...rawList].sort((a, b) => b.value - a.value).slice(0, maxSingleSlots)
      : rawList;
    const single = prioritized
      .map((it) => ({
        ...it,
        topExtent: singleTopExtent,
        bottomExtent: singleBottomExtent,
        targetY: Math.max(singleMinTopY, Math.min(singleMaxBotY, it.anchorY)),
      }))
      .sort((a, b) => a.anchorY - b.anchorY);

    for (let iter = 0; iter < 60; iter++) {
      let moved = false;
      for (let i = 1; i < single.length; i++) {
        const diff = single[i].targetY - single[i - 1].targetY;
        if (diff < singleSlotStep - 0.1) {
          const push = (singleSlotStep - diff) / 2;
          single[i - 1].targetY -= push;
          single[i].targetY += push;
          moved = true;
        }
      }
      if (single[0].targetY < singleMinTopY) single[0].targetY = singleMinTopY;
      if (single[single.length - 1].targetY > singleMaxBotY) single[single.length - 1].targetY = singleMaxBotY;
      if (!moved) break;
    }

    for (let i = 1; i < single.length; i++) {
      if (single[i].targetY < single[i - 1].targetY + singleSlotStep) {
        single[i].targetY = single[i - 1].targetY + singleSlotStep;
      }
    }
    const lastS = single.length - 1;
    if (single[lastS].targetY > singleMaxBotY) {
      single[lastS].targetY = singleMaxBotY;
    }
    for (let i = lastS - 1; i >= 0; i--) {
      if (single[i].targetY > single[i + 1].targetY - singleSlotStep) {
        single[i].targetY = single[i + 1].targetY - singleSlotStep;
      }
    }

    for (const item of single) {
      const maxChars = computeAvailCharsAtY(item, item.targetY, isRight, true);
      item.lines = [truncateCalloutLine_(item.label, maxChars)];
    }
    return single;
  };

  const enrichCallouts = (list, isRight) =>
    list.map((c) => {
      const edgeX = isRight ? rightMarginX : leftMarginX;
      const align = isRight ? "end" : "start";
      const lineY = c.targetY;
      let polyPoints;
      if (Math.abs(lineY - c.anchorY) < 4) {
        polyPoints = `${c.anchorX.toFixed(1)},${lineY.toFixed(1)} ${edgeX},${lineY.toFixed(1)}`;
      } else {
        const elbowX = computeElbowX(c, lineY, isRight);
        polyPoints = `${c.anchorX.toFixed(1)},${c.anchorY.toFixed(1)} ${elbowX.toFixed(1)},${lineY.toFixed(1)} ${edgeX},${lineY.toFixed(1)}`;
      }
      return {
        ...c,
        edgeX,
        align,
        polyPoints,
      };
    });

  const leftCallouts = enrichCallouts(layoutCalloutSide(leftRaw, false), false);
  const rightCallouts = enrichCallouts(layoutCalloutSide(rightRaw, true), true);

  let contentMinY = cy - ry - 8;
  let contentMaxY = cy + ry + depth + 8;
  for (const c of [...leftCallouts, ...rightCallouts]) {
    const top = c.targetY - c.topExtent;
    const bot = c.targetY + c.bottomExtent;
    if (top < contentMinY) contentMinY = top;
    if (bot > contentMaxY) contentMaxY = bot;
  }
  const padY = 8;
  const vbY = Math.floor(contentMinY - padY);
  const vbHeight = Math.ceil(contentMaxY - contentMinY + padY * 2);

  return {
    width,
    height,
    cx,
    cy,
    rx,
    ry,
    depth,
    lineHeight,
    vbY,
    vbHeight,
    viewBox: `0 ${vbY} ${width} ${vbHeight}`,
    slices,
    leftCallouts,
    rightCallouts,
  };
}

export const TREND_WEEKS_OPTIONS = Object.freeze([12, 26, 52, 0]);
export const NO_PRODUCT_LINE_KEY = "__no_product_line_captured__";
export const NO_PRODUCT_LINE_LABEL = "No product line captured";

export const LIKELIHOOD_BANDS = Object.freeze([
  { key: "high", label: "75%+", color: "#70ad47" },
  { key: "midHigh", label: "50% – 74%", color: "#4472c4" },
  { key: "midLow", label: "25% – 49%", color: "#ffc000" },
  { key: "low", label: "< 25%", color: "#a5a5a5" },
]);

const JOB_TYPE_BUCKETS = Object.freeze([
  { key: "Retainer", label: "Retainer", color: "#4472c4" },
  { key: "Project", label: "Project", color: "#ed7d31" },
]);

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Strips leading "PL1 - " / "PL2:" prefixes from configured product lines and
 * normalizes acronyms cleanly.
 */
export function normalizeProductLineLabel(raw) {
  if (raw === null || raw === undefined) return "";
  const s = String(raw).trim().replace(/^PL[1-9]\d*\s*[-:–—]\s*/i, "").trim();
  if (!s) return "";
  return normalizeLeadSourceLabel(s);
}

export function classifyLikelihoodBandKey(likelihoodPct) {
  const pct = Number(likelihoodPct) || 0;
  if (pct >= 0.75 - 1e-6) return "high";
  if (pct >= 0.50 - 1e-6) return "midHigh";
  if (pct >= 0.25 - 1e-6) return "midLow";
  return "low";
}

function getBucketForItem_(item, breakdown) {
  if (breakdown === "productLine") {
    return {
      key: item.productLineKey || NO_PRODUCT_LINE_KEY,
      label: item.productLineLabel || NO_PRODUCT_LINE_LABEL,
    };
  }
  if (breakdown === "leadSource") {
    return {
      key: item.leadSourceKey || NO_LEAD_SOURCE_KEY,
      label: item.leadSourceLabel || NO_LEAD_SOURCE_LABEL,
    };
  }
  if (breakdown === "likelihood") {
    const k = classifyLikelihoodBandKey(item.likelihoodPct);
    const band = LIKELIHOOD_BANDS.find((b) => b.key === k) || LIKELIHOOD_BANDS[3];
    return { key: band.key, label: band.label, fixedColor: band.color };
  }
  if (breakdown === "jobType") {
    const k = item.isRetainer || item.jobType === "Retainer" ? "Retainer" : "Project";
    const b = JOB_TYPE_BUCKETS.find((x) => x.key === k) || JOB_TYPE_BUCKETS[1];
    return { key: b.key, label: b.label, fixedColor: b.color };
  }
  return { key: "total", label: "Total", fixedColor: "#0047AB" };
}

function filterAndSummarizePoint_(rawPoint, { plFilter = "all", sourceFilter = "all" } = {}) {
  const rawItems = Array.isArray(rawPoint?.items) ? rawPoint.items : [];
  const hasActiveFilter = (plFilter && plFilter !== "all") || (sourceFilter && sourceFilter !== "all");
  const filteredItems = rawItems.filter((it) => {
    if (!it) return false;
    if (plFilter && plFilter !== "all" && (it.productLineKey || NO_PRODUCT_LINE_KEY) !== plFilter) {
      return false;
    }
    if (sourceFilter && sourceFilter !== "all" && (it.leadSourceKey || NO_LEAD_SOURCE_KEY) !== sourceFilter) {
      return false;
    }
    return true;
  });

  const useItems = rawItems.length > 0 || hasActiveFilter;
  let weightedTotal = 0;
  let unweightedTotal = 0;
  let projectCount = 0;
  let retainerCount = 0;
  let retainerMonthlyUnweighted = 0;
  let retainerMonthlyWeighted = 0;

  if (useItems) {
    for (const it of filteredItems) {
      weightedTotal = round2_(weightedTotal + (Number(it.weightedAmount) || 0));
      unweightedTotal = round2_(unweightedTotal + (Number(it.unweightedAmount) || 0));
      if (it.isRetainer || it.jobType === "Retainer") {
        retainerCount++;
        const mAmt = Number(it.monthlyAmount) || 0;
        retainerMonthlyUnweighted = round2_(retainerMonthlyUnweighted + mAmt);
        retainerMonthlyWeighted = round2_(retainerMonthlyWeighted + mAmt * (Number(it.likelihoodPct) || 0));
      } else {
        projectCount++;
      }
    }
  } else {
    weightedTotal = round2_(Number(rawPoint?.weightedTotal) || 0);
    unweightedTotal = round2_(Number(rawPoint?.unweightedTotal) || 0);
    projectCount = Number(rawPoint?.projectCount) || 0;
    retainerCount = Number(rawPoint?.retainerCount) || 0;
    retainerMonthlyUnweighted = round2_(Number(rawPoint?.retainerMonthlyUnweighted) || 0);
    retainerMonthlyWeighted = round2_(Number(rawPoint?.retainerMonthlyWeighted) || 0);
  }

  const dealCount = useItems ? filteredItems.length : Number(rawPoint?.dealCount) || 0;
  const avgLikelihoodPct = unweightedTotal > 0 ? (weightedTotal / unweightedTotal) * 100 : 0;

  return {
    pointKey: rawPoint.pointKey,
    weekStartDate: rawPoint.weekStartDate,
    capturedAt: rawPoint.capturedAt,
    captureSource: rawPoint.captureSource,
    isLiveCurrent: Boolean(rawPoint.isLiveCurrent),
    label: rawPoint.label,
    shortLabel: rawPoint.shortLabel,
    dealCount,
    projectCount,
    retainerCount,
    weightedTotal,
    unweightedTotal,
    avgLikelihoodPct,
    retainerMonthlyUnweighted,
    retainerMonthlyWeighted,
    items: filteredItems,
    segments: [],
  };
}

/**
 * Builds the filtered, windowed chart + breakdown + KPI view model for
 * `Bookings & pipeline -> Pipeline over time`.
 */
export function buildPipelineTrendsWindowView({
  pipelineTrends = undefined,
  breakdown = "total",
  weighting = "weighted",
  weeksWindow = 26,
  plFilter = "all",
  sourceFilter = "all",
} = {}) {
  const safeWeighting = weighting === "unweighted" ? "unweighted" : "weighted";
  const rawPoints = Array.isArray(pipelineTrends?.points) ? pipelineTrends.points : [];
  const hasProductLines = Boolean(pipelineTrends?.hasProductLines);
  const safeBreakdown =
    breakdown === "productLine" && !hasProductLines
      ? "leadSource"
      : ["total", "productLine", "leadSource", "likelihood", "jobType"].includes(breakdown)
        ? breakdown
        : "total";

  // Build available cross-filter options across all stored + live points
  const plOptionsMap = new Map();
  for (const cfgPl of pipelineTrends?.configuredProductLines || []) {
    if (cfgPl?.key && !PROTOTYPE_KEYS.has(cfgPl.key)) {
      plOptionsMap.set(cfgPl.key, cfgPl.displayLabel || cfgPl.fullLabel || cfgPl.key);
    }
  }
  const lsOptionsMap = new Map();
  for (const pt of rawPoints) {
    for (const it of pt?.items || []) {
      const pk = it.productLineKey || NO_PRODUCT_LINE_KEY;
      const pl = it.productLineLabel || NO_PRODUCT_LINE_LABEL;
      if (!PROTOTYPE_KEYS.has(pk) && !plOptionsMap.has(pk)) plOptionsMap.set(pk, pl);

      const sk = it.leadSourceKey || NO_LEAD_SOURCE_KEY;
      const sl = it.leadSourceLabel || NO_LEAD_SOURCE_LABEL;
      if (!PROTOTYPE_KEYS.has(sk) && !lsOptionsMap.has(sk)) lsOptionsMap.set(sk, sl);
    }
  }

  const allFilteredPoints = rawPoints.map((pt) =>
    filterAndSummarizePoint_(pt, { plFilter, sourceFilter })
  );

  const safeWeeks = TREND_WEEKS_OPTIONS.includes(Number(weeksWindow)) ? Number(weeksWindow) : 26;
  const sliceStart =
    safeWeeks > 0 && allFilteredPoints.length > safeWeeks
      ? allFilteredPoints.length - safeWeeks
      : 0;
  const points = allFilteredPoints.slice(sliceStart);
  const priorRefPoint = sliceStart > 0 ? allFilteredPoints[sliceStart - 1] : null;

  const currentPoint = points[points.length - 1] || null;
  const previousPoint =
    points.length >= 2 ? points[points.length - 2] : priorRefPoint || null;
  const windowStartPoint = points.length >= 2 ? points[0] : priorRefPoint || null;

  // Build stacked segments + category totals when breakdown != total
  const categoryMap = new Map();
  const orderedCategoryKeys = [];

  if (safeBreakdown === "likelihood") {
    for (const b of LIKELIHOOD_BANDS) {
      categoryMap.set(b.key, {
        key: b.key,
        label: b.label,
        color: b.color,
        currentWeighted: 0,
        currentUnweighted: 0,
        previousWeighted: 0,
        previousUnweighted: 0,
        dealCount: 0,
        items: [],
      });
      orderedCategoryKeys.push(b.key);
    }
  } else if (safeBreakdown === "jobType") {
    for (const b of JOB_TYPE_BUCKETS) {
      categoryMap.set(b.key, {
        key: b.key,
        label: b.label,
        color: b.color,
        currentWeighted: 0,
        currentUnweighted: 0,
        previousWeighted: 0,
        previousUnweighted: 0,
        dealCount: 0,
        items: [],
      });
      orderedCategoryKeys.push(b.key);
    }
  }

  const ensureCategory = (bucket) => {
    if (!categoryMap.has(bucket.key)) {
      categoryMap.set(bucket.key, {
        key: bucket.key,
        label: bucket.label,
        color: bucket.fixedColor || LEAD_SOURCE_CHART_PALETTE[orderedCategoryKeys.length % LEAD_SOURCE_CHART_PALETTE.length],
        currentWeighted: 0,
        currentUnweighted: 0,
        previousWeighted: 0,
        previousUnweighted: 0,
        dealCount: 0,
        items: [],
      });
      orderedCategoryKeys.push(bucket.key);
    }
    return categoryMap.get(bucket.key);
  };

  if (safeBreakdown !== "total") {
    // Register categories from all visible points so colors stay stable
    for (const pt of points) {
      const segMap = new Map();
      for (const it of pt.items || []) {
        const bucket = getBucketForItem_(it, safeBreakdown);
        const cat = ensureCategory(bucket);
        const val = safeWeighting === "unweighted" ? (Number(it.unweightedAmount) || 0) : (Number(it.weightedAmount) || 0);
        if (!segMap.has(bucket.key)) {
          segMap.set(bucket.key, {
            key: bucket.key,
            label: cat.label,
            color: cat.color,
            value: 0,
            weightedValue: 0,
            unweightedValue: 0,
            dealCount: 0,
          });
        }
        const seg = segMap.get(bucket.key);
        seg.value = round2_(seg.value + val);
        seg.weightedValue = round2_(seg.weightedValue + (Number(it.weightedAmount) || 0));
        seg.unweightedValue = round2_(seg.unweightedValue + (Number(it.unweightedAmount) || 0));
        seg.dealCount++;

        if (currentPoint && pt.pointKey === currentPoint.pointKey) {
          cat.currentWeighted = round2_(cat.currentWeighted + (Number(it.weightedAmount) || 0));
          cat.currentUnweighted = round2_(cat.currentUnweighted + (Number(it.unweightedAmount) || 0));
          cat.dealCount++;
          cat.items.push(it);
        }
        if (previousPoint && pt.pointKey === previousPoint.pointKey) {
          cat.previousWeighted = round2_(cat.previousWeighted + (Number(it.weightedAmount) || 0));
          cat.previousUnweighted = round2_(cat.previousUnweighted + (Number(it.unweightedAmount) || 0));
        }
      }
      if (previousPoint && pt.pointKey === previousPoint.pointKey && priorRefPoint && previousPoint.pointKey === priorRefPoint.pointKey) {
        // handled below if previousPoint was priorRefPoint outside visible points
      }
      pt.segments = orderedCategoryKeys
        .map((k) => segMap.get(k))
        .filter((seg) => seg && seg.value > 0);
    }

    if (previousPoint && (!points.length || previousPoint.pointKey !== points[0].pointKey) && priorRefPoint && previousPoint.pointKey === priorRefPoint.pointKey) {
      for (const it of previousPoint.items || []) {
        const bucket = getBucketForItem_(it, safeBreakdown);
        const cat = ensureCategory(bucket);
        cat.previousWeighted = round2_(cat.previousWeighted + (Number(it.weightedAmount) || 0));
        cat.previousUnweighted = round2_(cat.previousUnweighted + (Number(it.unweightedAmount) || 0));
      }
    }
  }

  const currentPrimaryTotal = currentPoint
    ? (safeWeighting === "unweighted" ? currentPoint.unweightedTotal : currentPoint.weightedTotal)
    : 0;

  const activeCategories = orderedCategoryKeys
    .map((k) => categoryMap.get(k))
    .filter((c) => c && (c.currentWeighted > 0 || c.currentUnweighted > 0 || points.some((p) => p.segments.some((s) => s.key === c.key))))
    .map((c) => {
      const currentVal = safeWeighting === "unweighted" ? c.currentUnweighted : c.currentWeighted;
      const prevVal = safeWeighting === "unweighted" ? c.previousUnweighted : c.previousWeighted;
      const wowDelta = previousPoint ? round2_(currentVal - prevVal) : null;
      return {
        ...c,
        currentValue: currentVal,
        previousValue: prevVal,
        wowDelta,
        sharePct: currentPrimaryTotal > 0 ? (currentVal / currentPrimaryTotal) * 100 : 0,
      };
    });

  if (safeBreakdown === "productLine" || safeBreakdown === "leadSource") {
    activeCategories.sort((a, b) => b.currentValue - a.currentValue || b.currentUnweighted - a.currentUnweighted);
  }

  const buildDeltaMetric_ = (curPt, basePt) => {
    if (!curPt || !basePt) return null;
    const weightedDelta = round2_(curPt.weightedTotal - basePt.weightedTotal);
    const unweightedDelta = round2_(curPt.unweightedTotal - basePt.unweightedTotal);
    const weightedPct = basePt.weightedTotal > 0 ? (weightedDelta / basePt.weightedTotal) * 100 : null;
    const unweightedPct = basePt.unweightedTotal > 0 ? (unweightedDelta / basePt.unweightedTotal) * 100 : null;
    return {
      weightedDelta,
      unweightedDelta,
      weightedPct,
      unweightedPct,
      dealDelta: curPt.dealCount - basePt.dealCount,
      baseLabel: basePt.label,
    };
  };

  const availableProductLines = Array.from(plOptionsMap.entries())
    .filter(([k]) => k !== NO_PRODUCT_LINE_KEY)
    .map(([key, label]) => ({ key, label }));
  if (plOptionsMap.has(NO_PRODUCT_LINE_KEY)) {
    availableProductLines.push({ key: NO_PRODUCT_LINE_KEY, label: NO_PRODUCT_LINE_LABEL });
  }

  const availableLeadSources = Array.from(lsOptionsMap.entries())
    .filter(([k]) => k !== NO_LEAD_SOURCE_KEY)
    .map(([key, label]) => ({ key, label }));
  if (lsOptionsMap.has(NO_LEAD_SOURCE_KEY)) {
    availableLeadSources.push({ key: NO_LEAD_SOURCE_KEY, label: NO_LEAD_SOURCE_LABEL });
  }

  let topLeadSource = null;
  if (currentPoint && Array.isArray(currentPoint.items) && currentPoint.items.length > 0) {
    const lsMap = new Map();
    for (const it of currentPoint.items) {
      const sk = it.leadSourceKey || NO_LEAD_SOURCE_KEY;
      const sl = it.leadSourceLabel || NO_LEAD_SOURCE_LABEL;
      if (PROTOTYPE_KEYS.has(sk)) continue;
      if (!lsMap.has(sk)) {
        lsMap.set(sk, {
          key: sk,
          label: sl,
          weightedTotal: 0,
          unweightedTotal: 0,
          dealCount: 0,
        });
      }
      const entry = lsMap.get(sk);
      entry.weightedTotal = round2_(entry.weightedTotal + (Number(it.weightedAmount) || 0));
      entry.unweightedTotal = round2_(entry.unweightedTotal + (Number(it.unweightedAmount) || 0));
      entry.dealCount++;
    }
    for (const entry of lsMap.values()) {
      const val = safeWeighting === "unweighted" ? entry.unweightedTotal : entry.weightedTotal;
      const cand = {
        ...entry,
        value: val,
        sharePct: currentPrimaryTotal > 0 ? (val / currentPrimaryTotal) * 100 : 0,
      };
      if (
        !topLeadSource ||
        cand.value > topLeadSource.value ||
        (cand.value === topLeadSource.value && cand.unweightedTotal > topLeadSource.unweightedTotal)
      ) {
        topLeadSource = cand;
      }
    }
  }

  return {
    breakdown: safeBreakdown,
    weighting: safeWeighting,
    hasProductLines,
    hasStoredSnapshots: Boolean(pipelineTrends?.hasStoredSnapshots),
    points,
    priorRefPoint,
    currentPoint,
    previousPoint,
    windowStartPoint,
    vsLastWeek: buildDeltaMetric_(currentPoint, previousPoint),
    vsWindowStart: buildDeltaMetric_(currentPoint, windowStartPoint),
    topLeadSource,
    activeCategories,
    availableProductLines,
    availableLeadSources,
    nbToFindCoverage: pipelineTrends?.nbToFindCoverage || null,
    isFiltered: Boolean((plFilter && plFilter !== "all") || (sourceFilter && sourceFilter !== "all")),
  };
}

/**
 * Computes deal-by-deal week-on-week pipeline movement between `priorPoint`
 * and `currentPoint`, classifying exits into Won (confirmed) vs Lost / removed.
 */
export function computePipelineWeekMovement({
  currentPoint = undefined,
  priorPoint = undefined,
  confirmedMatchers = null,
  weighting = "weighted",
} = {}) {
  const curItems = Array.isArray(currentPoint?.items) ? currentPoint.items : [];
  const prevItems = Array.isArray(priorPoint?.items) ? priorPoint.items : [];
  const useUnweighted = weighting === "unweighted";
  const valOf = (it) => round2_(useUnweighted ? (Number(it?.unweightedAmount) || 0) : (Number(it?.weightedAmount) || 0));

  const jobIdSet = new Set(Array.isArray(confirmedMatchers?.jobIds) ? confirmedMatchers.jobIds.map(String) : []);
  const codeSet = new Set(Array.isArray(confirmedMatchers?.projectCodes) ? confirmedMatchers.projectCodes.map((s) => String(s).toLowerCase()) : []);
  const custJobSet = new Set(Array.isArray(confirmedMatchers?.customerJobKeys) ? confirmedMatchers.customerJobKeys.map((s) => String(s).toLowerCase()) : []);

  const isConfirmedMatch = (it) => {
    if (!it) return false;
    if (it.jobId && jobIdSet.has(String(it.jobId))) return true;
    const pc = String(it.projectCode || "").trim().toLowerCase();
    if (pc && codeSet.has(pc)) return true;
    const cj = `${String(it.customerName || "").trim().toLowerCase()}::${String(it.jobName || "").trim().toLowerCase()}`;
    return Boolean((it.customerName || it.jobName) && custJobSet.has(cj));
  };

  const matchKeyForItem = (it) => {
    if (it?.jobId) return `id:${it.jobId}`;
    if (it?.dealFingerprint) return `fp:${it.dealFingerprint}`;
    return `name:${String(it?.customerName || "").toLowerCase()}::${String(it?.jobName || "").toLowerCase()}::${String(it?.jobType || "").toLowerCase()}`;
  };

  const prevByKey = new Map();
  for (const it of prevItems) {
    const k = matchKeyForItem(it);
    if (!prevByKey.has(k)) prevByKey.set(k, it);
  }
  const curByKey = new Map();
  for (const it of curItems) {
    const k = matchKeyForItem(it);
    if (!curByKey.has(k)) curByKey.set(k, it);
  }

  const added = [];
  const won = [];
  const removed = [];
  const changed = [];
  const unchanged = [];

  for (const [k, cur] of curByKey.entries()) {
    const prev = prevByKey.get(k);
    if (!prev) {
      const curVal = valOf(cur);
      added.push({
        status: "added",
        statusLabel: "Added",
        item: cur,
        prevItem: null,
        prevValue: 0,
        currentValue: curVal,
        delta: curVal,
        prevWeighted: 0,
        currentWeighted: round2_(cur.weightedAmount),
        prevUnweighted: 0,
        currentUnweighted: round2_(cur.unweightedAmount),
        prevLikelihoodPct: null,
        currentLikelihoodPct: cur.likelihoodPct,
      });
      continue;
    }

    const curVal = valOf(cur);
    const prevVal = valOf(prev);
    const delta = round2_(curVal - prevVal);
    const curW = round2_(cur.weightedAmount);
    const prevW = round2_(prev.weightedAmount);
    const curU = round2_(cur.unweightedAmount);
    const prevU = round2_(prev.unweightedAmount);
    const likDiff = Math.abs((Number(cur.likelihoodPct) || 0) - (Number(prev.likelihoodPct) || 0));

    if (Math.abs(delta) >= 0.01 || Math.abs(curW - prevW) >= 0.01 || Math.abs(curU - prevU) >= 0.01 || likDiff >= 0.0001) {
      changed.push({
        status: "changed",
        statusLabel: delta >= 0 ? "Increased" : "Decreased",
        item: cur,
        prevItem: prev,
        prevValue: prevVal,
        currentValue: curVal,
        delta,
        prevWeighted: prevW,
        currentWeighted: curW,
        prevUnweighted: prevU,
        currentUnweighted: curU,
        prevLikelihoodPct: prev.likelihoodPct,
        currentLikelihoodPct: cur.likelihoodPct,
      });
    } else {
      unchanged.push({
        status: "unchanged",
        statusLabel: "Unchanged",
        item: cur,
        prevItem: prev,
        prevValue: prevVal,
        currentValue: curVal,
        delta: 0,
        prevWeighted: prevW,
        currentWeighted: curW,
        prevUnweighted: prevU,
        currentUnweighted: curU,
        prevLikelihoodPct: prev.likelihoodPct,
        currentLikelihoodPct: cur.likelihoodPct,
      });
    }
  }

  for (const [k, prev] of prevByKey.entries()) {
    if (curByKey.has(k)) continue;
    const prevVal = valOf(prev);
    const isWon = isConfirmedMatch(prev);
    const entry = {
      status: isWon ? "won" : "removed",
      statusLabel: isWon ? "Won" : "Lost / removed",
      item: prev,
      prevItem: prev,
      prevValue: prevVal,
      currentValue: 0,
      delta: round2_(-prevVal),
      prevWeighted: round2_(prev.weightedAmount),
      currentWeighted: 0,
      prevUnweighted: round2_(prev.unweightedAmount),
      currentUnweighted: 0,
      prevLikelihoodPct: prev.likelihoodPct,
      currentLikelihoodPct: null,
    };
    if (isWon) won.push(entry);
    else removed.push(entry);
  }

  const sumDelta = (arr) => round2_(arr.reduce((s, x) => s + x.delta, 0));
  const sumPositive = (arr) => round2_(arr.reduce((s, x) => s + x.prevValue, 0));

  const addedTotal = round2_(added.reduce((s, x) => s + x.currentValue, 0));
  const wonTotal = sumPositive(won);
  const removedTotal = sumPositive(removed);
  const changedNet = sumDelta(changed);
  const currentTotal = round2_(curItems.reduce((s, it) => s + valOf(it), 0));
  const priorTotal = round2_(prevItems.reduce((s, it) => s + valOf(it), 0));
  const netChange = round2_(currentTotal - priorTotal);

  const movements = [...added, ...won, ...removed, ...changed].sort(
    (a, b) => Math.abs(b.delta) - Math.abs(a.delta)
  );

  return {
    hasPrior: Boolean(priorPoint),
    priorLabel: priorPoint?.label || "",
    currentLabel: currentPoint?.label || "",
    added,
    won,
    removed,
    changed,
    unchanged,
    movements,
    summary: {
      addedCount: added.length,
      addedTotal,
      wonCount: won.length,
      wonTotal,
      removedCount: removed.length,
      removedTotal,
      changedCount: changed.length,
      changedNet,
      currentTotal,
      priorTotal,
      netChange,
    },
  };
}
