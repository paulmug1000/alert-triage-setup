// @ts-check
/**
 * ============================================================================
 * PURE JOB REVENUE & DIRECT-COST PHASING SCHEDULE ENGINE
 * (`utils/jobRecognitionScheduleEngine.js`)
 * ============================================================================
 * Browser + server safe deterministic engine for:
 *   - Per-job monthly revenue phasing (`auto`, `locked_amount`, `milestone_pct`,
 *     `paused`, `closed_pin`)
 *   - Decoupled per-job monthly direct-cost phasing (`follow_revenue`,
 *     `auto_even`, `locked_amount`, `paused`, `closed_pin`)
 *   - Automatic closed-month recognition locks (`reconcileScheduleForJobMutation`)
 *   - Lossless round-trip compilation to/from legacy `[Split],Mmm-YY:amt,...`
 *     strings for Google Sheet Bridge parity (`AGENTS.md` Rules 14, 17).
 *
 * Strictly zero Node/DB/Sheets imports.
 * ============================================================================
 */

import { parseSplitString, extractSplitMonths } from "../services/splitHelper.js";
import { parseVariableRetainerTag } from "./helpers.js";

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_IDX_BY_LOWER = Object.freeze(
  Object.fromEntries(MONTH_NAMES.map((name, idx) => [name.toLowerCase(), idx]))
);
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const YM_RE = /^\d{4}-\d{2}$/;
const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const ROUND4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;

export const VALID_RECOGNITION_MODES = new Set(["straight_line", "custom_schedule", "milestone_pct"]);
export const VALID_DC_PHASING_MODES = new Set(["follow_revenue", "auto_even", "custom_schedule"]);
export const VALID_PERIOD_REV_MODES = new Set(["auto", "locked_amount", "milestone_pct", "paused", "closed_pin"]);
export const VALID_PERIOD_DC_MODES = new Set(["follow_revenue", "auto_even", "locked_amount", "paused", "closed_pin"]);

function toNum(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const cleaned = String(val ?? "").replace(/[£$€,\s]/g, "");
  if (!cleaned) return fallback;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

function daysInUtcMonth(year, month0) {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

/**
 * Converts `"2026-10"` -> `"Oct-26"`.
 * @param {string} ym
 * @returns {string}
 */
export function ymToMmmYyLabel(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const yr = Number(m[1]);
  const mo = Number(m[2]) - 1;
  if (!Number.isInteger(mo) || mo < 0 || mo > 11) return "";
  return `${MONTH_NAMES[mo]}-${String(yr).slice(-2)}`;
}

/**
 * Converts `"2026-10"` -> `"oct-26"`.
 * @param {string} ym
 * @returns {string}
 */
export function ymToMmmYyKey(ym) {
  return ymToMmmYyLabel(ym).toLowerCase();
}

/**
 * Converts `"Oct-26"` / `"oct-26"` / `"Oct-2026"` -> `"2026-10"`.
 * @param {string} tag
 * @returns {string}
 */
export function mmmYyToYm(tag) {
  const s = String(tag || "").trim();
  if (YM_RE.test(s)) return s;
  const m = /^([A-Za-z]{3})[-/\s](\d{2,4})$/.exec(s);
  if (!m) return "";
  const moIdx = MONTH_IDX_BY_LOWER[m[1].toLowerCase()];
  if (moIdx === undefined) return "";
  let yr = parseInt(m[2], 10);
  if (m[2].length === 2) yr += yr <= 69 ? 2000 : 1900;
  return `${String(yr).padStart(4, "0")}-${String(moIdx + 1).padStart(2, "0")}`;
}

/**
 * Parses common Pulse/Sheet/ISO/serial date values into `{ year, month0, day, ymd, ym }`.
 * @param {any} raw
 * @returns {{ year: number, month0: number, day: number, ymd: string, ym: string } | null}
 */
export function parseJobDateToYmdParts(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return null;
    const year = raw.getFullYear();
    const month0 = raw.getMonth();
    const day = raw.getDate();
    return {
      year,
      month0,
      day,
      ymd: `${year}-${String(month0 + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
      ym: `${year}-${String(month0 + 1).padStart(2, "0")}`,
    };
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 20000 && raw < 80000) {
    const ms = Math.round((raw - 25569) * 86400_000);
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    const year = d.getUTCFullYear();
    const month0 = d.getUTCMonth();
    const day = d.getUTCDate();
    return {
      year,
      month0,
      day,
      ymd: `${year}-${String(month0 + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
      ym: `${year}-${String(month0 + 1).padStart(2, "0")}`,
    };
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    return parseJobDateToYmdParts(Number(s));
  }
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) {
    const year = parseInt(m[1], 10);
    const month0 = parseInt(m[2], 10) - 1;
    const day = parseInt(m[3], 10);
    if (month0 < 0 || month0 > 11 || day < 1 || day > 31) return null;
    return {
      year,
      month0,
      day,
      ymd: `${year}-${String(month0 + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
      ym: `${year}-${String(month0 + 1).padStart(2, "0")}`,
    };
  }
  m = /^(\d{4})-(\d{1,2})$/.exec(s);
  if (m) {
    const year = parseInt(m[1], 10);
    const month0 = parseInt(m[2], 10) - 1;
    if (month0 < 0 || month0 > 11) return null;
    return { year, month0, day: 1, ymd: `${year}-${String(month0 + 1).padStart(2, "0")}-01`, ym: `${year}-${String(month0 + 1).padStart(2, "0")}` };
  }
  m = /^(\d{1,2})[-/\s]([A-Za-z]{3})[-/\s](\d{2,4})$/.exec(s);
  if (m) {
    const month0 = MONTH_IDX_BY_LOWER[m[2].toLowerCase()];
    if (month0 === undefined) return null;
    let year = parseInt(m[3], 10);
    if (m[3].length === 2) year += year <= 69 ? 2000 : 1900;
    const day = parseInt(m[1], 10);
    return {
      year,
      month0,
      day,
      ymd: `${year}-${String(month0 + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
      ym: `${year}-${String(month0 + 1).padStart(2, "0")}`,
    };
  }
  m = /^([A-Za-z]{3})[-/\s](\d{2,4})$/.exec(s);
  if (m) {
    const month0 = MONTH_IDX_BY_LOWER[m[1].toLowerCase()];
    if (month0 === undefined) return null;
    let year = parseInt(m[2], 10);
    if (m[2].length === 2) year += year <= 69 ? 2000 : 1900;
    return { year, month0, day: 1, ymd: `${year}-${String(month0 + 1).padStart(2, "0")}-01`, ym: `${year}-${String(month0 + 1).padStart(2, "0")}` };
  }
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s);
  if (m) {
    let year = parseInt(m[3], 10);
    if (m[3].length === 2) year += year <= 69 ? 2000 : 1900;
    const month0 = parseInt(m[2], 10) - 1;
    const day = parseInt(m[1], 10);
    if (month0 < 0 || month0 > 11 || day < 1 || day > 31) return null;
    return {
      year,
      month0,
      day,
      ymd: `${year}-${String(month0 + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
      ym: `${year}-${String(month0 + 1).padStart(2, "0")}`,
    };
  }
  return null;
}

/**
 * Generates inclusive delivery month entries between `startDateRaw` and `endDateRaw`.
 * Caps span at 240 months. Returns `[]` if invalid or end precedes start.
 *
 * @param {any} startDateRaw
 * @param {any} endDateRaw
 * @param {{ noEndDate?: boolean }} [opts]
 * @returns {Array<{ periodYm: string, mmmYyLabel: string, mmmYyKey: string, daysInMonth: number, overlapDays: number }>}
 */
export function buildJobDeliveryMonthsList(startDateRaw, endDateRaw, opts = {}) {
  const s = parseJobDateToYmdParts(startDateRaw);
  const e = parseJobDateToYmdParts(endDateRaw);
  if (!s || !e) return [];
  if (opts?.noEndDate && e.year >= 2049) return [];
  const sIdx = s.year * 12 + s.month0;
  const eIdx = e.year * 12 + e.month0;
  if (eIdx < sIdx || e.ymd < s.ymd) return [];
  const count = Math.min(240, eIdx - sIdx + 1);
  const out = [];
  for (let i = 0; i < count; i++) {
    const absIdx = sIdx + i;
    const year = Math.floor(absIdx / 12);
    const month0 = absIdx % 12;
    const daysInMonth = daysInUtcMonth(year, month0);
    const startDay = i === 0 ? s.day : 1;
    const endDay = absIdx === eIdx ? e.day : daysInMonth;
    const overlapDays = Math.max(0, endDay - startDay + 1);
    const periodYm = `${year}-${String(month0 + 1).padStart(2, "0")}`;
    const mmmYyLabel = `${MONTH_NAMES[month0]}-${String(year).slice(-2)}`;
    out.push({
      periodYm,
      mmmYyLabel,
      mmmYyKey: mmmYyLabel.toLowerCase(),
      daysInMonth,
      overlapDays,
    });
  }
  return out;
}

function normalizeSpreadKey(raw) {
  const s = String(raw || "EvenByMonth").trim().toLowerCase().replace(/\s+/g, "");
  if (s === "evenbyday") return "evenbyday";
  if (s === "evenbydayflatmonths") return "evenbydayflatmonths";
  return "evenbymonth";
}

function computeSpreadWeights(months, spreadMethod = "EvenByMonth") {
  const key = normalizeSpreadKey(spreadMethod);
  if (!Array.isArray(months) || months.length === 0) return [];
  if (key === "evenbyday") {
    const w = months.map((m) => Math.max(0, Number(m.overlapDays) || 0));
    if (w.some((x) => x > 0)) return w;
  }
  if (key === "evenbydayflatmonths") {
    const w = months.map((m) => {
      const dim = Number(m.daysInMonth) || 30;
      return dim > 0 ? Math.max(0, Number(m.overlapDays) || 0) / dim : 0;
    });
    if (w.some((x) => x > 0)) return w;
  }
  return months.map(() => 1);
}

/**
 * Distributes `total` across `weights` placing rounding delta on the final positive-weight item.
 * @param {number} total
 * @param {number[]} weights
 * @returns {number[]}
 */
function distributeByWeights(total, weights) {
  const n = weights.length;
  if (n === 0) return [];
  const sumW = weights.reduce((s, w) => s + (Number(w) || 0), 0);
  if (sumW <= 0) {
    const even = ROUND2(total / n);
    let acc = 0;
    return weights.map((_, idx) => {
      if (idx === n - 1) return ROUND2(total - acc);
      acc = ROUND2(acc + even);
      return even;
    });
  }
  const out = new Array(n).fill(0);
  let lastIdx = -1;
  for (let i = 0; i < n; i++) if (weights[i] > 0) lastIdx = i;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    if (weights[i] <= 0) continue;
    if (i === lastIdx) {
      out[i] = ROUND2(total - acc);
    } else {
      const share = ROUND2(total * (weights[i] / sumW));
      out[i] = share;
      acc = ROUND2(acc + share);
    }
  }
  return out;
}

/**
 * Computes straight-line monthly revenue and direct-cost allocations matching `jobVectors.js`.
 * @param {{
 *   months: Array<{ periodYm: string, mmmYyLabel?: string, mmmYyKey?: string, daysInMonth: number, overlapDays: number }>,
 *   totalRevenue: number,
 *   totalDirectCosts?: number,
 *   spreadMethod?: string,
 * }} params
 */
export function computeStraightLineMonthAllocations({
  months,
  totalRevenue,
  totalDirectCosts = 0,
  spreadMethod = "EvenByMonth",
}) {
  const list = Array.isArray(months) ? months : [];
  if (list.length === 0) return { byYm: Object.create(null), revenueValues: [], directCostValues: [] };
  const weights = computeSpreadWeights(list, spreadMethod);
  const revVals = distributeByWeights(ROUND2(totalRevenue), weights);
  const dcVals = distributeByWeights(ROUND2(totalDirectCosts), weights);
  const byYm = Object.create(null);
  list.forEach((m, i) => {
    byYm[m.periodYm] = {
      revenueAmount: revVals[i],
      directCostAmount: dcVals[i],
    };
  });
  return { byYm, revenueValues: revVals, directCostValues: dcVals };
}

/**
 * Converts a legacy `[Split],Mmm-YY:amount,...` string into normalized schedule rows.
 * @param {{
 *   splitStr: string,
 *   startDateRaw?: any,
 *   endDateRaw?: any,
 *   totalRevenue?: number,
 *   totalDirectCosts?: number,
 * }} params
 */
export function parseLegacySplitStrToScheduleRows({
  splitStr,
  startDateRaw = "",
  endDateRaw = "",
  totalRevenue = 0,
  totalDirectCosts = 0,
}) {
  const raw = String(splitStr || "").trim();
  if (!/^\[split\]/i.test(raw)) return [];
  const extracted = extractSplitMonths(raw);
  if (extracted.length === 0) return [];
  const monthLabels = extracted.map((x) => x.month);
  const spanMonths =
    startDateRaw && endDateRaw
      ? buildJobDeliveryMonthsList(startDateRaw, endDateRaw).map((m) => m.mmmYyLabel)
      : monthLabels;
  const lockedMap = parseSplitString(raw, spanMonths.length > 0 ? spanMonths : monthLabels, toNum(totalRevenue, 0));
  const revTotal = toNum(totalRevenue, 0);
  const dcTotal = toNum(totalDirectCosts, 0);

  return extracted
    .map((entry) => {
      const periodYm = mmmYyToYm(entry.month);
      if (!YM_RE.test(periodYm)) return null;
      const isLocked = Object.prototype.hasOwnProperty.call(lockedMap, entry.mKey);
      const revAmt = ROUND4(isLocked ? lockedMap[entry.mKey] : entry.amount);
      const dcAmt = revTotal !== 0 ? ROUND4(dcTotal * (revAmt / revTotal)) : 0;
      return {
        periodYm,
        revenueMode: isLocked ? "locked_amount" : "auto",
        revenueAmount: revAmt,
        milestonePct: 0,
        milestoneLabel: "",
        directCostMode: "follow_revenue",
        directCostAmount: dcAmt,
        lockedAt: null,
        lockedBy: "",
        notes: "",
      };
    })
    .filter(Boolean);
}

function normalizeScheduleRowInput(raw) {
  if (!raw || typeof raw !== "object") return null;
  const periodYm = String(raw.periodYm ?? raw.period_ym ?? "").trim();
  if (!YM_RE.test(periodYm)) return null;
  const revModeRaw = String(raw.revenueMode ?? raw.revenue_mode ?? "auto").trim();
  const revenueMode = VALID_PERIOD_REV_MODES.has(revModeRaw) ? revModeRaw : "auto";
  const dcModeRaw = String(raw.directCostMode ?? raw.direct_cost_mode ?? "follow_revenue").trim();
  const directCostMode = VALID_PERIOD_DC_MODES.has(dcModeRaw) ? dcModeRaw : "follow_revenue";
  return {
    id: raw.id || null,
    periodYm,
    revenueMode,
    revenueAmount: ROUND4(toNum(raw.revenueAmount ?? raw.revenue_amount, 0)),
    milestonePct: ROUND4(toNum(raw.milestonePct ?? raw.milestone_pct, 0)),
    milestoneLabel: String(raw.milestoneLabel ?? raw.milestone_label ?? "").trim().slice(0, 120),
    directCostMode,
    directCostAmount: ROUND4(toNum(raw.directCostAmount ?? raw.direct_cost_amount, 0)),
    lockedAt: raw.lockedAt ?? raw.locked_at ?? null,
    lockedBy: String(raw.lockedBy ?? raw.locked_by ?? "").trim().slice(0, 120),
    notes: String(raw.notes ?? "").trim().slice(0, 500),
  };
}

/**
 * Formats a compiled schedule into the canonical `[Split],Mmm-YY:amount,...` string
 * expected by Google Sheet Bridge (`Confirmed!AE` / `Pipeline!AE`).
 * @param {Array<{ mmmYyLabel: string, revenueMode: string, revenueAmount: number }>} compiledMonths
 */
function formatCompiledSplitTag(compiledMonths) {
  if (!Array.isArray(compiledMonths) || compiledMonths.length === 0) return "";
  let str = "[Split]";
  for (const m of compiledMonths) {
    const val = Math.round((Number(m.revenueAmount) || 0) * 100) / 100;
    const cleanVal = Number.isInteger(val) ? val : Number(val.toFixed(2));
    if (m.revenueMode === "auto") {
      str += `,${m.mmmYyLabel}:${cleanVal}(auto)`;
    } else {
      str += `,${m.mmmYyLabel}:${cleanVal}`;
    }
  }
  return str;
}

/**
 * Compiles normalized per-month schedule rows against a job's date span and totals.
 *
 * @param {{
 *   months: Array<{ periodYm: string, mmmYyLabel?: string, mmmYyKey?: string, daysInMonth?: number, overlapDays?: number }>,
 *   scheduleRows?: any[],
 *   totalRevenue?: number,
 *   totalDirectCosts?: number,
 *   recognitionMode?: string,
 *   directCostPhasingMode?: string,
 *   reconciledThroughYm?: string,
 *   spreadMethod?: string,
 * }} params
 * @returns {import("../types/pulse-domain.js").CompiledJobRecognitionSchedule}
 */
export function compileJobRecognitionSchedule({
  months = [],
  scheduleRows = [],
  totalRevenue = 0,
  totalDirectCosts = 0,
  recognitionMode = "straight_line",
  directCostPhasingMode = "follow_revenue",
  reconciledThroughYm = "",
  spreadMethod = "EvenByMonth",
}) {
  const tRev = ROUND2(toNum(totalRevenue, 0));
  const tDc = ROUND2(toNum(totalDirectCosts, 0));
  const recMode = VALID_RECOGNITION_MODES.has(recognitionMode) ? recognitionMode : "straight_line";
  const dcMode = VALID_DC_PHASING_MODES.has(directCostPhasingMode) ? directCostPhasingMode : "follow_revenue";
  const closedCutoff = YM_RE.test(String(reconciledThroughYm || "").trim()) ? String(reconciledThroughYm).trim() : "";

  const rowByYm = new Map();
  for (const raw of Array.isArray(scheduleRows) ? scheduleRows : []) {
    const n = normalizeScheduleRowInput(raw);
    if (n && !PROTOTYPE_KEYS.has(n.periodYm)) rowByYm.set(n.periodYm, n);
  }

  // Merge delivery span months with any out-of-span closed_pin months carrying non-zero amounts
  const monthMap = new Map();
  for (const m of Array.isArray(months) ? months : []) {
    if (!m || !YM_RE.test(m.periodYm)) continue;
    const dim = Number(m.daysInMonth) || daysInUtcMonth(Number(m.periodYm.slice(0, 4)), Number(m.periodYm.slice(5, 7)) - 1);
    monthMap.set(m.periodYm, {
      periodYm: m.periodYm,
      mmmYyLabel: m.mmmYyLabel || ymToMmmYyLabel(m.periodYm),
      mmmYyKey: m.mmmYyKey || ymToMmmYyKey(m.periodYm),
      daysInMonth: dim,
      overlapDays: Number.isFinite(Number(m.overlapDays)) ? Number(m.overlapDays) : dim,
    });
  }
  for (const [ym, r] of rowByYm.entries()) {
    if (monthMap.has(ym)) continue;
    const hasPinnedAmt =
      (r.revenueMode === "closed_pin" && Math.abs(r.revenueAmount) > 0.005) ||
      (r.directCostMode === "closed_pin" && Math.abs(r.directCostAmount) > 0.005);
    if (hasPinnedAmt) {
      const dim = daysInUtcMonth(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1);
      monthMap.set(ym, {
        periodYm: ym,
        mmmYyLabel: ymToMmmYyLabel(ym),
        mmmYyKey: ymToMmmYyKey(ym),
        daysInMonth: dim,
        overlapDays: 0,
      });
    }
  }

  const orderedMonths = [...monthMap.values()].sort((a, b) => a.periodYm.localeCompare(b.periodYm));
  const hasExplicitRevOverride = [...rowByYm.values()].some(
    (r) =>
      r.revenueMode === "closed_pin" ||
      r.revenueMode === "locked_amount" ||
      r.revenueMode === "milestone_pct" ||
      r.revenueMode === "paused"
  );
  const hasExplicitDcOverride = [...rowByYm.values()].some(
    (r) =>
      r.directCostMode === "closed_pin" ||
      r.directCostMode === "locked_amount" ||
      r.directCostMode === "paused" ||
      r.directCostMode === "auto_even"
  );
  const hasClosedPins = [...rowByYm.values()].some(
    (r) => r.revenueMode === "closed_pin" || r.directCostMode === "closed_pin"
  );
  const hasCustomRevenueSplit = recMode !== "straight_line" || hasExplicitRevOverride;
  const hasCustomDirectCostSplit = dcMode !== "follow_revenue" || hasExplicitDcOverride;

  /** @type {import("../types/pulse-domain.js").CompiledJobRecognitionMonth[]} */
  const compiledMonths = orderedMonths.map((m) => {
    const r = rowByYm.get(m.periodYm);
    return {
      periodYm: m.periodYm,
      mmmYyLabel: m.mmmYyLabel,
      mmmYyKey: m.mmmYyKey,
      daysInMonth: m.daysInMonth,
      overlapDays: m.overlapDays,
      revenueMode: /** @type {any} */ (r?.revenueMode || "auto"),
      revenueAmount: r?.revenueAmount ?? 0,
      milestonePct: r?.milestonePct ?? 0,
      milestoneLabel: r?.milestoneLabel || "",
      directCostMode: /** @type {any} */ (r?.directCostMode || (dcMode === "auto_even" ? "auto_even" : "follow_revenue")),
      directCostAmount: r?.directCostAmount ?? 0,
      isClosedMonth: Boolean(closedCutoff && m.periodYm <= closedCutoff),
      lockedAt: r?.lockedAt || null,
      lockedBy: r?.lockedBy || "",
      notes: r?.notes || "",
    };
  });

  // 1. Allocate revenue
  let closedPinnedRevenueSum = 0;
  let fixedRevSum = 0;
  const autoRevIndices = [];
  for (let i = 0; i < compiledMonths.length; i++) {
    const m = compiledMonths[i];
    if (!hasCustomRevenueSplit) {
      autoRevIndices.push(i);
      continue;
    }
    if (m.revenueMode === "paused") {
      m.revenueAmount = 0;
    } else if (m.revenueMode === "closed_pin") {
      m.revenueAmount = ROUND2(m.revenueAmount);
      fixedRevSum = ROUND2(fixedRevSum + m.revenueAmount);
      closedPinnedRevenueSum = ROUND2(closedPinnedRevenueSum + m.revenueAmount);
    } else if (m.revenueMode === "locked_amount") {
      m.revenueAmount = ROUND2(m.revenueAmount);
      fixedRevSum = ROUND2(fixedRevSum + m.revenueAmount);
    } else if (m.revenueMode === "milestone_pct") {
      m.revenueAmount = ROUND2(tRev * (m.milestonePct / 100));
      fixedRevSum = ROUND2(fixedRevSum + m.revenueAmount);
    } else {
      autoRevIndices.push(i);
    }
  }

  const openRemainingRevenue = ROUND2(tRev - fixedRevSum);
  if (autoRevIndices.length > 0) {
    const autoMonthObjects = autoRevIndices.map((idx) => compiledMonths[idx]);
    const autoWeights = computeSpreadWeights(autoMonthObjects, spreadMethod);
    const shares = distributeByWeights(openRemainingRevenue, autoWeights);
    autoRevIndices.forEach((mIdx, k) => {
      compiledMonths[mIdx].revenueAmount = shares[k];
    });
  }

  // 2. Allocate direct costs
  let closedPinnedDirectCostSum = 0;
  let fixedDcSum = 0;
  const openDcIndices = [];
  for (let i = 0; i < compiledMonths.length; i++) {
    const m = compiledMonths[i];
    if (!hasCustomDirectCostSplit) {
      const share =
        tRev !== 0
          ? ROUND2(tDc * (m.revenueAmount / tRev))
          : compiledMonths.length > 0
            ? ROUND2(tDc / compiledMonths.length)
            : 0;
      m.directCostAmount = share;
      continue;
    }
    if (m.directCostMode === "paused") {
      m.directCostAmount = 0;
    } else if (m.directCostMode === "closed_pin") {
      m.directCostAmount = ROUND2(m.directCostAmount);
      fixedDcSum = ROUND2(fixedDcSum + m.directCostAmount);
      closedPinnedDirectCostSum = ROUND2(closedPinnedDirectCostSum + m.directCostAmount);
    } else if (m.directCostMode === "locked_amount") {
      m.directCostAmount = ROUND2(m.directCostAmount);
      fixedDcSum = ROUND2(fixedDcSum + m.directCostAmount);
    } else {
      openDcIndices.push(i);
    }
  }

  const openRemainingDirectCosts = hasCustomDirectCostSplit ? ROUND2(tDc - fixedDcSum) : 0;
  if (hasCustomDirectCostSplit && openDcIndices.length > 0) {
    let dcWeights;
    const rowHasFollow = openDcIndices.some((idx) => compiledMonths[idx].directCostMode === "follow_revenue");
    if (dcMode === "follow_revenue" || rowHasFollow) {
      const followIndices = openDcIndices.filter(
        (idx) => compiledMonths[idx].directCostMode === "follow_revenue" || (dcMode === "follow_revenue" && !compiledMonths[idx].directCostMode)
      );
      if (followIndices.length === openDcIndices.length) {
        const revWeights = openDcIndices.map((idx) => Math.max(0, Number(compiledMonths[idx].revenueAmount) || 0));
        dcWeights = revWeights.some((w) => w > 0) ? revWeights : openDcIndices.map(() => 1);
      } else {
        const followRevSum = followIndices.reduce((s, idx) => s + Math.max(0, Number(compiledMonths[idx].revenueAmount) || 0), 0);
        dcWeights = openDcIndices.map((idx) => {
          const isFollow = followIndices.includes(idx);
          if (!isFollow) return 1;
          return followRevSum > 0 ? Math.max(0, Number(compiledMonths[idx].revenueAmount) || 0) : 1;
        });
        if (!dcWeights.some((w) => w > 0)) dcWeights = openDcIndices.map(() => 1);
      }
    } else {
      dcWeights = openDcIndices.map(() => 1);
    }
    const dcShares = distributeByWeights(openRemainingDirectCosts, dcWeights);
    openDcIndices.forEach((mIdx, k) => {
      compiledMonths[mIdx].directCostAmount = dcShares[k];
    });
  } else if (!hasCustomDirectCostSplit && compiledMonths.length > 0) {
    const sumDc = ROUND2(compiledMonths.reduce((s, m) => s + m.directCostAmount, 0));
    const diff = ROUND2(tDc - sumDc);
    if (Math.abs(diff) > 0 && Math.abs(diff) <= 0.1) {
      compiledMonths[compiledMonths.length - 1].directCostAmount = ROUND2(
        compiledMonths[compiledMonths.length - 1].directCostAmount + diff
      );
    }
  }

  const revenueByMmmYyMap = new Map();
  const directCostByMmmYyMap = new Map();
  const revenueByYmObj = Object.create(null);
  const directCostByYmObj = Object.create(null);
  let totalAllocatedRevenue = 0;
  let totalAllocatedDirectCosts = 0;

  for (const m of compiledMonths) {
    revenueByMmmYyMap.set(m.mmmYyKey, m.revenueAmount);
    directCostByMmmYyMap.set(m.mmmYyKey, m.directCostAmount);
    revenueByYmObj[m.periodYm] = m.revenueAmount;
    directCostByYmObj[m.periodYm] = m.directCostAmount;
    totalAllocatedRevenue = ROUND2(totalAllocatedRevenue + m.revenueAmount);
    totalAllocatedDirectCosts = ROUND2(totalAllocatedDirectCosts + m.directCostAmount);
  }

  let validationError = "";
  if (orderedMonths.length === 0 && (Math.abs(tRev) > 0.01 || Math.abs(tDc) > 0.01)) {
    validationError = "Please set valid start and end dates to schedule recognition.";
  } else if (hasCustomRevenueSplit && autoRevIndices.length === 0 && Math.abs(tRev - totalAllocatedRevenue) > 0.05) {
    validationError = `Allocated revenue (${totalAllocatedRevenue.toFixed(2)}) must equal job revenue (${tRev.toFixed(2)}).`;
  } else if (hasCustomRevenueSplit && autoRevIndices.length > 0 && tRev >= 0 && fixedRevSum > tRev + 0.05) {
    validationError = `Locked and closed months (${fixedRevSum.toFixed(2)}) exceed total job revenue (${tRev.toFixed(2)}).`;
  } else if (hasCustomDirectCostSplit && openDcIndices.length === 0 && Math.abs(tDc - totalAllocatedDirectCosts) > 0.05) {
    validationError = `Allocated direct costs (${totalAllocatedDirectCosts.toFixed(2)}) must equal job direct costs (${tDc.toFixed(2)}).`;
  } else if (hasCustomDirectCostSplit && openDcIndices.length > 0 && tDc >= 0 && fixedDcSum > tDc + 0.05) {
    validationError = `Locked and closed direct costs (${fixedDcSum.toFixed(2)}) exceed total job direct costs (${tDc.toFixed(2)}).`;
  }

  const compiledSplitTagString = hasCustomRevenueSplit ? formatCompiledSplitTag(compiledMonths) : "";

  return {
    months: compiledMonths,
    revenueByMmmYyMap,
    directCostByMmmYyMap,
    revenueByYmObj,
    directCostByYmObj,
    hasCustomRevenueSplit,
    hasCustomDirectCostSplit,
    hasClosedPins,
    closedPinnedRevenueSum,
    closedPinnedDirectCostSum,
    openRemainingRevenue,
    openRemainingDirectCosts,
    totalAllocatedRevenue,
    totalAllocatedDirectCosts,
    isValid: !validationError,
    validationError,
    compiledSplitTagString,
  };
}

/**
 * Automatically pins closed-month (`periodYm <= reconciledThroughYm`) recognized
 * revenue & direct costs when an active Confirmed Project job's dates or totals
 * are edited (unless `unlockClosedMonths === true`).
 *
 * Returns `null` when no closed-month lock is required (e.g. brand-new job,
 * retainer, pipeline job, empty `reconciledThroughYm`, or no closed overlap).
 *
 * @param {{
 *   prevJob: any,
 *   nextJob: any,
 *   existingScheduleRows?: any[],
 *   reconciledThroughYm?: string,
 *   spreadMethod?: string,
 *   unlockClosedMonths?: boolean,
 *   evenOpenMonths?: boolean,
 *   lockedBy?: string,
 * }} params
 */
export function reconcileScheduleForJobMutation({
  prevJob,
  nextJob,
  existingScheduleRows = [],
  reconciledThroughYm = "",
  spreadMethod = "EvenByMonth",
  unlockClosedMonths = false,
  evenOpenMonths = false,
  lockedBy = "system_closed_month_lock",
}) {
  const closedCutoff = YM_RE.test(String(reconciledThroughYm || "").trim())
    ? String(reconciledThroughYm).trim()
    : "";
  if (!closedCutoff || unlockClosedMonths || !prevJob || !nextJob) return null;

  const tabType = String(nextJob.tab_type ?? prevJob.tab_type ?? "confirmed").trim().toLowerCase();
  const jobType = String(nextJob.job_type ?? prevJob.job_type ?? "").trim().toLowerCase();
  if (tabType !== "confirmed" || jobType !== "project") return null;
  if (parseVariableRetainerTag(nextJob.uneven_split) || parseVariableRetainerTag(prevJob.uneven_split)) {
    return null;
  }

  const prevStart = parseJobDateToYmdParts(prevJob.start_date)?.ymd || "";
  const prevEnd = parseJobDateToYmdParts(prevJob.end_date)?.ymd || "";
  const nextStart = parseJobDateToYmdParts(nextJob.start_date)?.ymd || "";
  const nextEnd = parseJobDateToYmdParts(nextJob.end_date)?.ymd || "";
  const prevRev = ROUND2(toNum(prevJob.revenue, 0));
  const nextRev = ROUND2(toNum(nextJob.revenue, 0));
  const prevDc = ROUND2(toNum(prevJob.direct_costs, 0));
  const nextDc = ROUND2(toNum(nextJob.direct_costs, 0));

  const changed =
    prevStart !== nextStart ||
    prevEnd !== nextEnd ||
    Math.abs(prevRev - nextRev) > 0.005 ||
    Math.abs(prevDc - nextDc) > 0.005;
  if (!changed) return null;

  const prevMonths = buildJobDeliveryMonthsList(prevJob.start_date, prevJob.end_date, {
    noEndDate: Boolean(prevJob.no_end_date),
  });
  const nextMonths = buildJobDeliveryMonthsList(nextJob.start_date, nextJob.end_date, {
    noEndDate: Boolean(nextJob.no_end_date),
  });

  const hasClosedOverlap =
    prevMonths.some((m) => m.periodYm <= closedCutoff) ||
    nextMonths.some((m) => m.periodYm <= closedCutoff);
  if (!hasClosedOverlap) return null;

  // Compute exactly what `prevJob` previously recognized in each month
  const prevScheduleInput =
    Array.isArray(existingScheduleRows) && existingScheduleRows.length > 0
      ? existingScheduleRows
      : /^\[split\]/i.test(String(prevJob.uneven_split || "").trim())
        ? parseLegacySplitStrToScheduleRows({
            splitStr: prevJob.uneven_split,
            startDateRaw: prevJob.start_date,
            endDateRaw: prevJob.end_date,
            totalRevenue: prevRev,
            totalDirectCosts: prevDc,
          })
        : [];

  const prevCompiled = compileJobRecognitionSchedule({
    months: prevMonths,
    scheduleRows: prevScheduleInput,
    totalRevenue: prevRev,
    totalDirectCosts: prevDc,
    recognitionMode: prevScheduleInput.length > 0 ? prevJob.recognition_mode || "custom_schedule" : "straight_line",
    directCostPhasingMode: prevJob.direct_cost_phasing_mode || "follow_revenue",
    reconciledThroughYm: closedCutoff,
    spreadMethod,
  });

  const existingByYm = new Map();
  for (const raw of prevScheduleInput) {
    const n = normalizeScheduleRowInput(raw);
    if (n) existingByYm.set(n.periodYm, n);
  }

  const allYms = new Set([
    ...prevMonths.map((m) => m.periodYm),
    ...nextMonths.map((m) => m.periodYm),
    ...existingByYm.keys(),
  ]);

  if (prevScheduleInput.length === 0) {
    const nextStraightLine = compileJobRecognitionSchedule({
      months: nextMonths,
      scheduleRows: [],
      totalRevenue: nextRev,
      totalDirectCosts: nextDc,
      recognitionMode: "straight_line",
      directCostPhasingMode: prevJob.direct_cost_phasing_mode || "follow_revenue",
      reconciledThroughYm: closedCutoff,
      spreadMethod,
    });
    const closedWouldChange = [...allYms].some(
      (ym) =>
        ym <= closedCutoff &&
        (Math.abs((prevCompiled.revenueByYmObj[ym] ?? 0) - (nextStraightLine.revenueByYmObj[ym] ?? 0)) > 0.005 ||
          Math.abs((prevCompiled.directCostByYmObj[ym] ?? 0) - (nextStraightLine.directCostByYmObj[ym] ?? 0)) > 0.005)
    );
    if (!closedWouldChange) return null;
  }

  const nowIso = new Date().toISOString();
  const nextRows = [];
  let didPinAny = false;

  for (const ym of [...allYms].sort()) {
    const prevRow = existingByYm.get(ym);
    if (ym <= closedCutoff) {
      const pinnedRev =
        prevRow?.revenueMode === "closed_pin"
          ? ROUND4(prevRow.revenueAmount)
          : ROUND4(prevCompiled.revenueByYmObj[ym] ?? 0);
      const pinnedDc =
        prevRow?.directCostMode === "closed_pin"
          ? ROUND4(prevRow.directCostAmount)
          : ROUND4(prevCompiled.directCostByYmObj[ym] ?? 0);
      nextRows.push({
        periodYm: ym,
        revenueMode: "closed_pin",
        revenueAmount: pinnedRev,
        milestonePct: 0,
        milestoneLabel: prevRow?.milestoneLabel || "",
        directCostMode: "closed_pin",
        directCostAmount: pinnedDc,
        lockedAt: prevRow?.lockedAt || nowIso,
        lockedBy: prevRow?.lockedBy || lockedBy,
        notes: prevRow?.notes || "Closed month locked automatically",
      });
      didPinAny = true;
    } else if (nextMonths.some((m) => m.periodYm === ym)) {
      if (evenOpenMonths) {
        nextRows.push({
          periodYm: ym,
          revenueMode: "auto",
          revenueAmount: 0,
          milestonePct: 0,
          milestoneLabel: "",
          directCostMode: "follow_revenue",
          directCostAmount: 0,
          lockedAt: null,
          lockedBy: "",
          notes: "",
        });
      } else {
        nextRows.push({
          periodYm: ym,
          revenueMode: prevRow && prevRow.revenueMode !== "closed_pin" ? prevRow.revenueMode : "auto",
          revenueAmount: prevRow && prevRow.revenueMode !== "closed_pin" ? prevRow.revenueAmount : 0,
          milestonePct: prevRow && prevRow.revenueMode === "milestone_pct" ? prevRow.milestonePct : 0,
          milestoneLabel: prevRow?.milestoneLabel || "",
          directCostMode:
            prevRow && prevRow.directCostMode !== "closed_pin"
              ? prevRow.directCostMode
              : nextJob.direct_cost_phasing_mode || prevJob.direct_cost_phasing_mode || "follow_revenue",
          directCostAmount: prevRow && prevRow.directCostMode !== "closed_pin" ? prevRow.directCostAmount : 0,
          lockedAt: null,
          lockedBy: "",
          notes: prevRow?.notes || "",
        });
      }
    }
  }

  if (!didPinAny) return null;

  const nextDcPhasingMode =
    prevJob.direct_cost_phasing_mode && prevJob.direct_cost_phasing_mode !== "follow_revenue"
      ? prevJob.direct_cost_phasing_mode
      : "follow_revenue";

  const compiled = compileJobRecognitionSchedule({
    months: nextMonths,
    scheduleRows: nextRows,
    totalRevenue: nextRev,
    totalDirectCosts: nextDc,
    recognitionMode: "custom_schedule",
    directCostPhasingMode: nextDcPhasingMode,
    reconciledThroughYm: closedCutoff,
    spreadMethod,
  });
  if (!compiled.isValid) {
    // Downward revision below already-closed pinned months: keep closed_pin rows locked
    // and absorb the catch-up adjustment into the earliest open month instead of returning null.
    const closedRevSum = ROUND2(
      nextRows
        .filter((r) => r.revenueMode === "closed_pin")
        .reduce((s, r) => s + (Number(r.revenueAmount) || 0), 0)
    );
    const closedDcSum = ROUND2(
      nextRows
        .filter((r) => r.directCostMode === "closed_pin")
        .reduce((s, r) => s + (Number(r.directCostAmount) || 0), 0)
    );
    const needsRevCatchUp = nextRev < closedRevSum - 0.01;
    const needsDcCatchUp = nextDc < closedDcSum - 0.01;
    if (needsRevCatchUp || needsDcCatchUp) {
      let adjustedAny = false;
      if (needsRevCatchUp) {
        const openRevRows = nextRows.filter((r) => r.revenueMode !== "closed_pin");
        if (openRevRows.length > 0) {
          openRevRows[0].revenueMode = "locked_amount";
          openRevRows[0].revenueAmount = ROUND2(nextRev - closedRevSum);
          for (let i = 1; i < openRevRows.length; i++) {
            openRevRows[i].revenueMode = "locked_amount";
            openRevRows[i].revenueAmount = 0;
          }
          adjustedAny = true;
        }
      }
      if (needsDcCatchUp) {
        const openDcRows = nextRows.filter((r) => r.directCostMode !== "closed_pin");
        if (openDcRows.length > 0) {
          openDcRows[0].directCostMode = "locked_amount";
          openDcRows[0].directCostAmount = ROUND2(nextDc - closedDcSum);
          for (let i = 1; i < openDcRows.length; i++) {
            openDcRows[i].directCostMode = "locked_amount";
            openDcRows[i].directCostAmount = 0;
          }
          adjustedAny = true;
        }
      }
      if (adjustedAny) {
        const recompiled = compileJobRecognitionSchedule({
          months: nextMonths,
          scheduleRows: nextRows,
          totalRevenue: nextRev,
          totalDirectCosts: nextDc,
          recognitionMode: "custom_schedule",
          directCostPhasingMode: nextDcPhasingMode,
          reconciledThroughYm: closedCutoff,
          spreadMethod,
        });
        return {
          scheduleRows: nextRows,
          recognitionMode: "custom_schedule",
          directCostPhasingMode: nextDcPhasingMode,
          compiledSplitTagString: recompiled.compiledSplitTagString,
          didPinClosedMonths: true,
          compiled: recompiled,
        };
      }
    }
    return null;
  }

  return {
    scheduleRows: nextRows,
    recognitionMode: "custom_schedule",
    directCostPhasingMode: nextDcPhasingMode,
    compiledSplitTagString: compiled.compiledSplitTagString,
    didPinClosedMonths: true,
    compiled,
  };
}

/**
 * Evaluates whether changing start/end dates on an existing Confirmed Project
 * alters any closed/reconciled month (`<= reconciledThroughYm`) under the default
 * straight-line even spread across all months (`even_all`), and computes both
 * `evenAll` and `lockClosed` (`closed_pin` + even open-month spread) previews.
 *
 * Returns `null` when no closed months are affected or the job is not eligible.
 *
 * @param {{
 *   prevJob: any,
 *   nextJob: any,
 *   existingScheduleRows?: any[],
 *   reconciledThroughYm?: string,
 *   spreadMethod?: string,
 *   baselineClosedPinsSnapshot?: Array<Record<string, any>> | null,
 *   lockedBy?: string,
 * }} params
 */
export function evaluateClosedMonthDateChangeImpact({
  prevJob,
  nextJob,
  existingScheduleRows = [],
  reconciledThroughYm = "",
  spreadMethod = "EvenByMonth",
  baselineClosedPinsSnapshot = null,
  lockedBy = "closed_month_lock",
}) {
  const closedCutoff = YM_RE.test(String(reconciledThroughYm || "").trim())
    ? String(reconciledThroughYm).trim()
    : "";
  if (!closedCutoff || !prevJob || !nextJob) return null;

  const prevTab = String(prevJob.tab_type ?? "confirmed").trim().toLowerCase();
  const nextTab = String(nextJob.tab_type ?? prevTab).trim().toLowerCase();
  const jobType = String(nextJob.job_type ?? prevJob.job_type ?? "").trim().toLowerCase();
  if (prevTab !== "confirmed" || nextTab !== "confirmed" || jobType !== "project") return null;
  if (parseVariableRetainerTag(nextJob.uneven_split) || parseVariableRetainerTag(prevJob.uneven_split)) {
    return null;
  }

  const prevStart = parseJobDateToYmdParts(prevJob.start_date)?.ymd || "";
  const prevEnd = parseJobDateToYmdParts(prevJob.end_date)?.ymd || "";
  const nextStart = parseJobDateToYmdParts(nextJob.start_date)?.ymd || "";
  const nextEnd = parseJobDateToYmdParts(nextJob.end_date)?.ymd || "";
  if (!prevStart || !prevEnd || !nextStart || !nextEnd) return null;
  if (prevStart === nextStart && prevEnd === nextEnd) return null;

  const prevRev = ROUND2(toNum(prevJob.revenue, 0));
  const nextRev = ROUND2(toNum(nextJob.revenue, 0));
  const prevDc = ROUND2(toNum(prevJob.direct_costs, 0));
  const nextDc = ROUND2(toNum(nextJob.direct_costs, 0));

  const prevMonths = buildJobDeliveryMonthsList(prevJob.start_date, prevJob.end_date, {
    noEndDate: Boolean(prevJob.no_end_date),
  });
  const nextMonths = buildJobDeliveryMonthsList(nextJob.start_date, nextJob.end_date, {
    noEndDate: Boolean(nextJob.no_end_date),
  });

  const normalizedSnapshot = Array.isArray(baselineClosedPinsSnapshot)
    ? baselineClosedPinsSnapshot
        .map((s) => ({
          periodYm: String(s?.periodYm ?? s?.period_ym ?? "").trim(),
          revenueAmount: ROUND2(toNum(s?.revenueAmount ?? s?.revenue_amount, 0)),
          directCostAmount: ROUND2(toNum(s?.directCostAmount ?? s?.direct_cost_amount, 0)),
        }))
        .filter((s) => YM_RE.test(s.periodYm) && s.periodYm <= closedCutoff)
    : [];

  const hasExistingSchedule = Array.isArray(existingScheduleRows) && existingScheduleRows.length > 0;
  const hasClosedOverlap =
    prevMonths.some((m) => m.periodYm <= closedCutoff) ||
    nextMonths.some((m) => m.periodYm <= closedCutoff) ||
    (hasExistingSchedule && existingScheduleRows.some((r) => String(r?.periodYm ?? r?.period_ym ?? "").trim() <= closedCutoff)) ||
    normalizedSnapshot.length > 0;
  if (!hasClosedOverlap) return null;

  const prevClosedByYm = new Map();
  const closedYmSet = new Set();
  for (const m of prevMonths) {
    if (m.periodYm <= closedCutoff) closedYmSet.add(m.periodYm);
  }
  for (const m of nextMonths) {
    if (m.periodYm <= closedCutoff) closedYmSet.add(m.periodYm);
  }

  if (normalizedSnapshot.length > 0) {
    for (const s of normalizedSnapshot) {
      closedYmSet.add(s.periodYm);
      prevClosedByYm.set(s.periodYm, {
        revenueAmount: s.revenueAmount,
        directCostAmount: s.directCostAmount,
      });
    }
    for (const ym of closedYmSet) {
      if (!prevClosedByYm.has(ym)) {
        prevClosedByYm.set(ym, { revenueAmount: 0, directCostAmount: 0 });
      }
    }
  } else {
    const prevScheduleInput = hasExistingSchedule
      ? existingScheduleRows
      : /^\[split\]/i.test(String(prevJob.uneven_split || "").trim())
        ? parseLegacySplitStrToScheduleRows({
            splitStr: prevJob.uneven_split,
            startDateRaw: prevJob.start_date,
            endDateRaw: prevJob.end_date,
            totalRevenue: prevRev,
            totalDirectCosts: prevDc,
          })
        : [];
    for (const r of prevScheduleInput) {
      const ym = String(r?.periodYm ?? r?.period_ym ?? "").trim();
      if (YM_RE.test(ym) && ym <= closedCutoff) closedYmSet.add(ym);
    }
    const prevCompiled = compileJobRecognitionSchedule({
      months: prevMonths,
      scheduleRows: prevScheduleInput,
      totalRevenue: prevRev,
      totalDirectCosts: prevDc,
      recognitionMode: prevScheduleInput.length > 0 ? prevJob.recognition_mode || "custom_schedule" : "straight_line",
      directCostPhasingMode: prevJob.direct_cost_phasing_mode || "follow_revenue",
      reconciledThroughYm: closedCutoff,
      spreadMethod,
    });
    for (const ym of [...closedYmSet].sort()) {
      prevClosedByYm.set(ym, {
        revenueAmount: ROUND2(prevCompiled.revenueByYmObj[ym] ?? 0),
        directCostAmount: ROUND2(prevCompiled.directCostByYmObj[ym] ?? 0),
      });
    }
  }

  const evenAllCompiled = compileJobRecognitionSchedule({
    months: nextMonths,
    scheduleRows: [],
    totalRevenue: nextRev,
    totalDirectCosts: nextDc,
    recognitionMode: "straight_line",
    directCostPhasingMode: "follow_revenue",
    reconciledThroughYm: closedCutoff,
    spreadMethod,
  });

  const sortedClosedYms = [...closedYmSet].sort();
  const affectedClosedMonths = [];
  const closedPinsSnapshot = [];

  for (const ym of sortedClosedYms) {
    const base = prevClosedByYm.get(ym) || { revenueAmount: 0, directCostAmount: 0 };
    const evenRev = ROUND2(evenAllCompiled.revenueByYmObj[ym] ?? 0);
    const evenDc = ROUND2(evenAllCompiled.directCostByYmObj[ym] ?? 0);
    const inNextMonths = nextMonths.some((m) => m.periodYm === ym);
    if (Math.abs(base.revenueAmount) > 0.005 || Math.abs(base.directCostAmount) > 0.005 || inNextMonths) {
      closedPinsSnapshot.push({
        periodYm: ym,
        revenueAmount: ROUND2(base.revenueAmount),
        directCostAmount: ROUND2(base.directCostAmount),
      });
    }
    if (
      Math.abs(base.revenueAmount - evenRev) > 0.005 ||
      Math.abs(base.directCostAmount - evenDc) > 0.005
    ) {
      affectedClosedMonths.push({
        periodYm: ym,
        label: ymToMmmYyLabel(ym),
        prevRevenue: ROUND2(base.revenueAmount),
        evenRevenue: evenRev,
        prevDirectCosts: ROUND2(base.directCostAmount),
        evenDirectCosts: evenDc,
      });
    }
  }

  if (affectedClosedMonths.length === 0) return null;

  const openMonths = nextMonths.filter((m) => m.periodYm > closedCutoff);
  const nowIso = new Date().toISOString();
  const lockRows = [];

  for (const pin of closedPinsSnapshot) {
    lockRows.push({
      periodYm: pin.periodYm,
      revenueMode: "closed_pin",
      revenueAmount: ROUND4(pin.revenueAmount),
      milestonePct: 0,
      milestoneLabel: "",
      directCostMode: "closed_pin",
      directCostAmount: ROUND4(pin.directCostAmount),
      lockedAt: nowIso,
      lockedBy,
      notes: "Closed month locked",
    });
  }
  for (const m of openMonths) {
    lockRows.push({
      periodYm: m.periodYm,
      revenueMode: "auto",
      revenueAmount: 0,
      milestonePct: 0,
      milestoneLabel: "",
      directCostMode: "follow_revenue",
      directCostAmount: 0,
      lockedAt: null,
      lockedBy: "",
      notes: "",
    });
  }

  let finalLockCompiled = compileJobRecognitionSchedule({
    months: nextMonths,
    scheduleRows: lockRows,
    totalRevenue: nextRev,
    totalDirectCosts: nextDc,
    recognitionMode: "custom_schedule",
    directCostPhasingMode: "follow_revenue",
    reconciledThroughYm: closedCutoff,
    spreadMethod,
  });

  const closedPinnedRevenueSum = ROUND2(
    closedPinsSnapshot.reduce((s, p) => s + (Number(p.revenueAmount) || 0), 0)
  );
  const closedPinnedDirectCostSum = ROUND2(
    closedPinsSnapshot.reduce((s, p) => s + (Number(p.directCostAmount) || 0), 0)
  );

  if (!finalLockCompiled.isValid && openMonths.length > 0) {
    const openRows = lockRows.filter((r) => r.revenueMode !== "closed_pin");
    if (nextRev < closedPinnedRevenueSum - 0.01) {
      const catchUpRev = ROUND2(nextRev - closedPinnedRevenueSum);
      openRows[0].revenueMode = "locked_amount";
      openRows[0].revenueAmount = catchUpRev;
      for (let i = 1; i < openRows.length; i++) {
        openRows[i].revenueMode = "locked_amount";
        openRows[i].revenueAmount = 0;
      }
    }
    if (nextDc < closedPinnedDirectCostSum - 0.01) {
      const catchUpDc = ROUND2(nextDc - closedPinnedDirectCostSum);
      openRows[0].directCostMode = "locked_amount";
      openRows[0].directCostAmount = catchUpDc;
      for (let i = 1; i < openRows.length; i++) {
        openRows[i].directCostMode = "locked_amount";
        openRows[i].directCostAmount = 0;
      }
    }
    finalLockCompiled = compileJobRecognitionSchedule({
      months: nextMonths,
      scheduleRows: lockRows,
      totalRevenue: nextRev,
      totalDirectCosts: nextDc,
      recognitionMode: "custom_schedule",
      directCostPhasingMode: "custom_schedule",
      reconciledThroughYm: closedCutoff,
      spreadMethod,
    });
  }

  const openRemainingRevenue = ROUND2(nextRev - closedPinnedRevenueSum);
  const openRemainingDirectCosts = ROUND2(nextDc - closedPinnedDirectCostSum);
  const canLockClosed = Boolean(openMonths.length > 0 && finalLockCompiled.isValid);
  const disabledReason = !openMonths.length
    ? "All months in the new date range are already closed, so there are no open months remaining to spread the difference across."
    : !finalLockCompiled.isValid
      ? (finalLockCompiled.validationError || "Unable to lock closed months for this date range.")
      : "";

  const totalMonthsCount = nextMonths.length;
  const openMonthsCount = openMonths.length;
  const evenMonthlyRevenue = totalMonthsCount > 0 ? ROUND2(nextRev / totalMonthsCount) : 0;
  const evenMonthlyDirectCosts = totalMonthsCount > 0 ? ROUND2(nextDc / totalMonthsCount) : 0;
  const openMonthlyRevenue = openMonthsCount > 0 ? ROUND2(openRemainingRevenue / openMonthsCount) : 0;
  const openMonthlyDirectCosts = openMonthsCount > 0 ? ROUND2(openRemainingDirectCosts / openMonthsCount) : 0;

  return {
    reconciledThroughYm: closedCutoff,
    reconciledThroughLabel: ymToMmmYyLabel(closedCutoff),
    prevStartDate: prevStart,
    prevEndDate: prevEnd,
    nextStartDate: nextStart,
    nextEndDate: nextEnd,
    totalRevenue: nextRev,
    totalDirectCosts: nextDc,
    totalMonthsCount,
    openMonthsCount,
    affectedClosedMonths,
    closedPinsSnapshot,
    evenAll: {
      totalMonthsCount,
      monthlyRevenue: evenMonthlyRevenue,
      monthlyDirectCosts: evenMonthlyDirectCosts,
      spreadMethod,
    },
    lockClosed: {
      canLockClosed,
      disabledReason,
      closedPinnedRevenueSum,
      closedPinnedDirectCostSum,
      openRemainingRevenue,
      openRemainingDirectCosts,
      openMonthsCount,
      openMonthlyRevenue,
      openMonthlyDirectCosts,
      scheduleRows: canLockClosed ? lockRows : [],
      compiledSplitTagString: canLockClosed ? finalLockCompiled.compiledSplitTagString : "",
    },
  };
}
