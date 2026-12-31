/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 2: PURE-ENTITY JOB ITEMS DOMAIN SERVICE
 * ============================================================================
 * 100% coordinate-free & grid-free domain engine for Job Invoices, Direct
 * Expenses, and Fixed-Retainer Periods.
 *
 * Strictly zero imports from sheetsClient, workspaces*, virtual grid engines,
 * or bridge layout mappers. Enforces 100% verbatim fidelity with legacy
 * placeholder rebalancing, 3-tier ordering, and slot matching logic.
 *
 * Security invariants (`AGENTS.md` Rule 15):
 *   - Strictly server-only (`typeof window !== "undefined"` throws).
 *   - Prototype-pollution guards on all dynamic key lookups.
 * ============================================================================
 */

import crypto from "node:crypto";
import {
  parseSheetDate,
  toSheetDateFormat,
  isPlaceholderInvoice,
  isPlaceholderExpense,
  resolveDirectCostPlaceholderVat,
  resolveFixedRetainerPeriodTargetDirectCosts,
  resolveFixedRetainerPeriodTargetRevenue,
  inferRetainerDirectCostVatOverride,
  buildAllocatedInvoiceRefVariants,
  matchesAllocatedInvoiceRef,
} from "../../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/domain/jobItemsDomainService.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function round2_(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function parseMoney_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const s = String(v ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!s) return 0;
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function normalizeStr_(v) {
  return String(v ?? "").trim();
}

export function retDetectIntervalMonths(childDates, parentType, options = {}) {
  const { monthlyFee = 0, childAmounts = [] } = options || {};
  if (parentType) {
    const pt = String(parentType).toLowerCase();
    if (pt.includes("quarter")) return 3;
    if (pt.includes("semi-annual") || pt.includes("semiannual") || pt.includes("half")) return 6;
    if (pt.includes("annual") || pt.includes("year")) return 12;
    if (pt.includes("bi-month") || pt.includes("bimonth")) return 2;
    if (pt.includes("month") && !pt.includes("2 month") && !pt.includes("3 month") && !pt.includes("6 month")) return 1;
  }
  const dates = (childDates || []).filter(Boolean);
  const fee = Number(monthlyFee) || 0;
  const amts = (childAmounts || []).map((a) => Number(a) || 0).filter((a) => a > 0);
  if (fee > 0 && amts.length > 0) {
    const candidates = [2, 3, 6, 12];
    const matchedMultiple = candidates.find((m) => amts.every((a) => Math.abs((a / fee) - m) <= 0.15));
    if (matchedMultiple && (dates.length < 2 || matchedMultiple >= 3)) {
      return matchedMultiple;
    }
  }
  if (dates.length < 2) return 1;

  const sorted = [...dates].sort((a, b) => {
    const t1 = a instanceof Date ? a.getTime() : new Date(a).getTime();
    const t2 = b instanceof Date ? b.getTime() : new Date(b).getTime();
    return (t1 || 0) - (t2 || 0);
  });
  const diffs = [];
  for (let k = 0; k < sorted.length - 1; k++) {
    const d1 = sorted[k] instanceof Date ? sorted[k] : new Date(sorted[k]);
    const d2 = sorted[k + 1] instanceof Date ? sorted[k + 1] : new Date(sorted[k + 1]);
    if (!isNaN(d1.getTime()) && !isNaN(d2.getTime())) {
      const calDiff = (d2.getFullYear() * 12 + d2.getMonth()) - (d1.getFullYear() * 12 + d1.getMonth());
      if (calDiff > 0) diffs.push(calDiff);
    }
  }

  if (diffs.length === 0) return 1;

  const counts = {};
  let maxCount = 0;
  let modeInterval = 1;
  for (const val of diffs) {
    counts[val] = (counts[val] || 0) + 1;
    if (counts[val] > maxCount) {
      maxCount = counts[val];
      modeInterval = val;
    }
  }
  return modeInterval;
}

function safeCloneJsonObj_(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    out[k] = v && typeof v === "object" && !Array.isArray(v) ? safeCloneJsonObj_(v) : Array.isArray(v) ? [...v] : v;
  }
  return out;
}

export function generateAutoPlaceholderRef(prefix = "PLACE-INV") {
  const ms = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const now = new Date();
  const dateStr = `${ms[now.getMonth()]}-${String(now.getFullYear()).slice(-2)}`;
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `${prefix}-${dateStr}-${rand}`;
}

export function generateRetainerPlaceholderInvoiceRef({ sendDate = "", periodYm = "", intervalMonths = 1 } = {}) {
  const ms = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const prefix = Number(intervalMonths) === 3 ? "PLACE-INV-QTR" : "PLACE-INV";
  let monStr = "";
  let yyStr = "";
  const ymMatch = /^(\d{4})-(\d{2})$/.exec(normalizeStr_(periodYm));
  if (ymMatch) {
    const moIdx = parseInt(ymMatch[2], 10) - 1;
    if (moIdx >= 0 && moIdx < 12) {
      monStr = ms[moIdx];
      yyStr = ymMatch[1].slice(-2);
    }
  }
  if (!monStr) {
    const parsed = sendDate ? parseSheetDate(sendDate) : null;
    const d = parsed instanceof Date && !Number.isNaN(parsed.getTime()) ? parsed : new Date();
    monStr = ms[d.getMonth()];
    yyStr = String(d.getFullYear()).slice(-2);
  }
  const rand = crypto.randomInt(1000, 10000);
  return `${prefix}-${monStr}-${yyStr}-${rand}`;
}

export function isAutoInvoicePlaceholderRef(ref) {
  const r = String(ref || "").trim().toUpperCase();
  if (!r) return false;
  return r.startsWith("PLACE") || r.startsWith("MANUAL-INV") || r.startsWith("UNRECON-GAP");
}

export function isAutoExpensePlaceholderId(id) {
  const cleanId = String(id || "").trim().toUpperCase();
  if (!cleanId) return false;
  return (
    cleanId.startsWith("PLACE-EXP") ||
    cleanId.startsWith("PLACE-GAP") ||
    cleanId.startsWith("MANUAL-ENTRY") ||
    cleanId.startsWith("MANUAL-GAP") ||
    cleanId.startsWith("UNRECON-GAP")
  );
}

export function computeCalendarSpanMonths(start, end) {
  const startDate = start instanceof Date && !Number.isNaN(start.getTime()) ? start : parseSheetDate(start);
  const endDate = end instanceof Date && !Number.isNaN(end.getTime()) ? end : parseSheetDate(end);
  if (
    !(startDate instanceof Date) ||
    Number.isNaN(startDate.getTime()) ||
    !(endDate instanceof Date) ||
    Number.isNaN(endDate.getTime())
  ) {
    return 1;
  }
  if (endDate < startDate || endDate.getFullYear() >= 2035) return 1;
  const rawSpan = endDate.getFullYear() * 12 + endDate.getMonth() - (startDate.getFullYear() * 12 + startDate.getMonth()) + 1;
  const daysInEndMonth = new Date(endDate.getFullYear(), endDate.getMonth() + 1, 0).getDate();
  if (rawSpan > 1 && endDate.getDate() <= startDate.getDate() && endDate.getDate() < daysInEndMonth) {
    return Math.max(1, rawSpan - 1);
  }
  return Math.max(1, rawSpan);
}

export function calculateRevenueSplit(amount, mode, start, end, retainerDay = 28, xeroCount = 0, latestRealDate = null) {
  const startDate = start instanceof Date && !Number.isNaN(start.getTime()) ? start : new Date();
  const endDate = end instanceof Date && !Number.isNaN(end.getTime()) ? end : startDate;
  const midDate = new Date(startDate.getTime() + (endDate.getTime() - startDate.getTime()) / 2);
  const modeClean = String(mode || "50-50").trim().toLowerCase();

  if (modeClean === "even-split") {
    const totalMonths = computeCalendarSpanMonths(startDate, endDate);
    const startYm = startDate.getFullYear() * 12 + startDate.getMonth();
    const effectiveEndYm = startYm + totalMonths - 1;
    const countBasedYm = startYm + xeroCount;

    const parsedLatest =
      latestRealDate instanceof Date && !Number.isNaN(latestRealDate.getTime())
        ? latestRealDate
        : latestRealDate
          ? parseSheetDate(latestRealDate)
          : null;
    const dateBasedYm =
      parsedLatest instanceof Date && !Number.isNaN(parsedLatest.getTime())
        ? parsedLatest.getFullYear() * 12 + parsedLatest.getMonth() + 1
        : startYm;

    const firstTargetYm = Math.min(effectiveEndYm, Math.max(countBasedYm, dateBasedYm));
    const slotsNeeded = Math.max(1, effectiveEndYm - firstTargetYm + 1);
    const amtPerMonth = amount / slotsNeeded;
    const allocations = [];
    for (let m = 0; m < slotsNeeded; m++) {
      const ym = firstTargetYm + m;
      const yr = Math.floor(ym / 12);
      const mo = ((ym % 12) + 12) % 12;
      const maxDays = new Date(yr, mo + 1, 0).getDate();
      const invDate = new Date(yr, mo, Math.min(retainerDay || 28, maxDays));
      allocations.push({ amt: round2_(amtPerMonth), date: invDate });
    }
    return allocations;
  }

  let weights = [1];
  let dates = [endDate];

  if (modeClean.includes("50-50")) {
    if (xeroCount === 0) {
      weights = [0.5, 0.5];
      dates = [startDate, endDate];
    } else {
      weights = [1];
      dates = [endDate];
    }
  } else if (modeClean.includes("33-33-33")) {
    if (xeroCount === 0) {
      weights = [1 / 3, 1 / 3, 1 / 3];
      dates = [startDate, midDate, endDate];
    } else if (xeroCount === 1) {
      weights = [0.5, 0.5];
      dates = [midDate, endDate];
    } else {
      weights = [1];
      dates = [endDate];
    }
  } else if (modeClean.includes("50-25-25")) {
    if (xeroCount === 0) {
      weights = [0.5, 0.25, 0.25];
      dates = [startDate, midDate, endDate];
    } else if (xeroCount === 1) {
      weights = [0.5, 0.5];
      dates = [midDate, endDate];
    } else {
      weights = [1];
      dates = [endDate];
    }
  } else if (modeClean.includes("25-25-50")) {
    if (xeroCount === 0) {
      weights = [0.25, 0.25, 0.5];
      dates = [startDate, midDate, endDate];
    } else if (xeroCount === 1) {
      weights = [1 / 3, 2 / 3];
      dates = [midDate, endDate];
    } else {
      weights = [1];
      dates = [endDate];
    }
  } else if (modeClean.includes("25-75")) {
    if (xeroCount === 0) {
      weights = [0.25, 0.75];
      dates = [startDate, endDate];
    } else {
      weights = [1];
      dates = [endDate];
    }
  } else if (modeClean.includes("100 at start")) {
    weights = [1];
    dates = [startDate];
  } else {
    weights = [1];
    dates = [endDate];
  }

  const allocations = [];
  for (let i = 0; i < weights.length; i++) {
    allocations.push({ amt: round2_(amount * weights[i]), date: dates[i] });
  }
  return allocations;
}

export function isFixedScheduleRetainerEntity(job, seriesRecord = null) {
  const jt = normalizeStr_(job?.job_type).toLowerCase();
  const uneven = normalizeStr_(job?.uneven_split).toLowerCase();
  if (uneven.startsWith("[varret")) return false;
  if (jt === "retainer") return true;
  const st = normalizeStr_(seriesRecord?.series_type).toLowerCase();
  return st === "fixed" || st === "fixed_schedule";
}

export function classifyInvoiceEntityTier(inv = {}, isConfTab = true) {
  const amt = parseMoney_(inv.amount);
  const ref = normalizeStr_(inv.invoice_ref);
  const sent = normalizeStr_(inv.send_date);
  const st = normalizeStr_(inv.status);
  const rech = isConfTab ? parseMoney_(inv.of_which_recharged) : 0;
  const hasFormula = Boolean(
    inv.semantic_formulas &&
      Object.entries(inv.semantic_formulas).some(([k, v]) => !k.startsWith("_") && typeof v === "string" && v.trim().startsWith("="))
  );
  const isEmpty = !ref && Math.abs(amt) < 0.005 && Math.abs(rech) < 0.005 && !sent && !st && !hasFormula;
  const isAuto = isAutoInvoicePlaceholderRef(ref);
  const isReal = Boolean(ref && !isAuto && !isPlaceholderInvoice(ref, st));
  const tier = isReal ? 0 : !isEmpty && !isAuto ? 1 : isAuto ? 2 : 3;
  return { tier, isEmpty, isAuto, isReal, amt, ref, sent, st, rech };
}

export function classifyExpenseEntityTier(exp = {}) {
  const desc = normalizeStr_(exp.description);
  const amt = parseMoney_(exp.amount);
  const rec = normalizeStr_(exp.received_date);
  const st = normalizeStr_(exp.status);
  const id = normalizeStr_(exp.external_app_id);
  const isPaid = ["paid", "complete", "part-paid (paid)"].includes(st.toLowerCase());
  const hasFormula = Boolean(
    exp.semantic_formulas &&
      Object.entries(exp.semantic_formulas).some(([k, v]) => !k.startsWith("_") && typeof v === "string" && v.trim().startsWith("="))
  );
  const isEmpty = !desc && !id && Math.abs(amt) < 0.005 && !rec && !st && !hasFormula;
  const isAuto = !isPaid && (isAutoExpensePlaceholderId(id) || (!id && /^placeholder/i.test(desc)));
  const isReal = Boolean((id && !isAuto) || isPaid);
  const tier = isReal ? 0 : !isEmpty && !isAuto ? 1 : isAuto ? 2 : 3;
  return { tier, isEmpty, isAuto, isReal, amt, desc, rec, st, id, isPaid };
}

export function buildCompatRawCellsForInvoice(inv = {}, isConfTab = true) {
  const exact = inv?.semantic_formulas?._exact || {};
  const amtVal =
    typeof exact.amount === "number" && Number.isFinite(exact.amount)
      ? exact.amount
      : inv.amount !== undefined && inv.amount !== null && inv.amount !== ""
        ? Number(inv.amount)
        : "";
  const rechVal =
    typeof exact.of_which_recharged === "number" && Number.isFinite(exact.of_which_recharged)
      ? exact.of_which_recharged
      : Number(inv.of_which_recharged || 0) !== 0
        ? Number(inv.of_which_recharged)
        : "";
  const daysVal = inv.days_to_pay !== undefined && inv.days_to_pay !== null && inv.days_to_pay !== "" ? Number(inv.days_to_pay) : "";
  const base5 = [
    amtVal === 0 && normalizeStr_(inv.invoice_ref) === "" && !normalizeStr_(inv.status) ? "" : amtVal,
    normalizeStr_(inv.invoice_ref),
    normalizeStr_(inv.send_date),
    Number.isFinite(daysVal) ? daysVal : "",
    normalizeStr_(inv.status),
  ];
  if (!isConfTab) return base5;
  return [...base5, rechVal, normalizeStr_(inv.cost_month)];
}

export function buildCompatRawCellsForExpense(exp = {}) {
  const exact = exp?.semantic_formulas?._exact || {};
  const amtVal =
    typeof exact.amount === "number" && Number.isFinite(exact.amount)
      ? exact.amount
      : exp.amount !== undefined && exp.amount !== null && exp.amount !== ""
        ? Number(exp.amount)
        : "";
  const daysVal = exp.days_to_pay !== undefined && exp.days_to_pay !== null && exp.days_to_pay !== "" ? Number(exp.days_to_pay) : "";
  return [
    normalizeStr_(exp.description),
    amtVal === 0 && normalizeStr_(exp.description) === "" && normalizeStr_(exp.external_app_id) === "" ? "" : amtVal,
    normalizeStr_(exp.vat_applicable),
    normalizeStr_(exp.received_date),
    Number.isFinite(daysVal) ? daysVal : "",
    normalizeStr_(exp.status),
    normalizeStr_(exp.external_app_id),
  ];
}

function getBucketKeyForFixedRetainer_(item, periodById) {
  if (item?.retainer_period_id && periodById.has(item.retainer_period_id)) {
    const p = periodById.get(item.retainer_period_id);
    return `period:${Number(p.period_index) + 1}:${p.id}`;
  }
  const ro = Number(item?.row_offset);
  if (Number.isInteger(ro) && ro > 0) return `offset:${ro}`;
  return "parent:0";
}

function compareSlotInputOrder_(a, b) {
  const hasOrderA = Number.isInteger(Number(a.slot_order));
  const hasOrderB = Number.isInteger(Number(b.slot_order));
  const hasCoordA = a.row_offset !== null && a.row_offset !== undefined && a.slot_index !== null && a.slot_index !== undefined;
  const hasCoordB = b.row_offset !== null && b.row_offset !== undefined && b.slot_index !== null && b.slot_index !== undefined;
  if (hasCoordA && hasCoordB) {
    const diffCoord = (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) || (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0);
    if (diffCoord !== 0) return diffCoord;
  }
  if (hasOrderA && hasOrderB) return Number(a.slot_order) - Number(b.slot_order);
  return (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0);
}

/**
 * Pure 3-tier ordering (Real -> Manual placeholder -> Auto placeholder) matching
 * `normalizeJobSlotsInMemory_`, keeping parent/period isolation on multi-period
 * Fixed Retainers and global compaction across Projects & Variable Retainers.
 */
export function normalizeJobItemsOrder({
  tabName = "Confirmed",
  job = {},
  retainerPeriods = [],
  seriesRecord = null,
  invoices = [],
  expenses = [],
  kinds = ["invoice", "expense"],
} = {}) {
  const isConfTab = String(tabName || "Confirmed").trim().toLowerCase() !== "pipeline";
  const sortedPeriods = [...(retainerPeriods || [])].sort((a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0));
  const periodById = new Map(sortedPeriods.map((p) => [p.id, p]));
  const isFixedRet = isConfTab && isFixedScheduleRetainerEntity(job, seriesRecord) && sortedPeriods.length > 0;
  const kindSet = new Set(Array.isArray(kinds) ? kinds : [kinds]);

  let nextInvoices = [...(invoices || [])];
  let nextExpenses = [...(expenses || [])];

  let baseOffByOrigOff = new Map();
  if (isFixedRet) {
    const periodSpanCount = new Map();
    const countBuckets = (list, classifyFn) => {
      const counts = new Map();
      for (const item of list) {
        const cls = classifyFn(item);
        if (cls.isEmpty) continue;
        const bKey = getBucketKeyForFixedRetainer_(item, periodById);
        if (bKey === "parent:0") continue;
        const off = parseInt(bKey.split(":")[1], 10) || 1;
        counts.set(off, (counts.get(off) || 0) + 1);
      }
      return counts;
    };
    const invCounts = countBuckets(nextInvoices, (i) => classifyInvoiceEntityTier(i, isConfTab));
    const expCounts = countBuckets(nextExpenses, (e) => classifyExpenseEntityTier(e));
    for (const p of sortedPeriods) {
      const origOff = (Number(p.period_index) || 0) + 1;
      const maxLen = Math.max(invCounts.get(origOff) || 0, expCounts.get(origOff) || 0);
      periodSpanCount.set(origOff, Math.max(1, Math.ceil(maxLen / 3)));
    }
    let runOff = 1;
    for (const p of sortedPeriods) {
      const origOff = (Number(p.period_index) || 0) + 1;
      const baseOff = Math.max(runOff, origOff);
      baseOffByOrigOff.set(origOff, baseOff);
      runOff = baseOff + (periodSpanCount.get(origOff) || 1);
    }
  }

  if (kindSet.has("invoice")) {
    const orderedPre = [...nextInvoices].sort(compareSlotInputOrder_);
    if (isFixedRet) {
      const buckets = new Map();
      for (const inv of orderedPre) {
        const cls = classifyInvoiceEntityTier(inv, isConfTab);
        if (cls.isEmpty) continue;
        const bKey = getBucketKeyForFixedRetainer_(inv, periodById);
        if (!buckets.has(bKey)) buckets.set(bKey, []);
        buckets.get(bKey).push({ inv: { ...inv, is_placeholder: !cls.isReal }, cls, origIdx: buckets.get(bKey).length });
      }
      const bucketEntries = [...buckets.entries()].sort(([a], [b]) => {
        const offA = a === "parent:0" ? 0 : parseInt(a.split(":")[1], 10) || 0;
        const offB = b === "parent:0" ? 0 : parseInt(b.split(":")[1], 10) || 0;
        return offA - offB;
      });
      const out = [];
      let globalOrd = 0;

      for (const [bKey, entries] of bucketEntries) {
        entries.sort((a, b) => a.cls.tier - b.cls.tier || a.origIdx - b.origIdx);
        const isParent = bKey === "parent:0";
        const origOff = isParent ? 0 : parseInt(bKey.split(":")[1], 10) || 1;
        const baseOff = isParent ? 0 : baseOffByOrigOff.get(origOff) ?? origOff;
        entries.forEach((entry, idxInBucket) => {
          const rOff = baseOff + Math.floor(idxInBucket / 3);
          const sIdx = idxInBucket % 3;
          const updated = {
            ...entry.inv,
            slot_order: globalOrd++,
            row_offset: rOff,
            slot_index: sIdx,
          };
          updated.raw_cells = buildCompatRawCellsForInvoice(updated, isConfTab);
          out.push(updated);
        });
      }
      nextInvoices = out;
    } else {
      const nonEmpty = [];
      orderedPre.forEach((inv, origIdx) => {
        const cls = classifyInvoiceEntityTier(inv, isConfTab);
        if (cls.isEmpty) return;
        nonEmpty.push({ inv: { ...inv, is_placeholder: !cls.isReal }, cls, origIdx });
      });
      nonEmpty.sort((a, b) => a.cls.tier - b.cls.tier || a.origIdx - b.origIdx);
      nextInvoices = nonEmpty.map((entry, idx) => {
        const updated = {
          ...entry.inv,
          retainer_period_id: null,
          slot_order: idx,
          row_offset: Math.floor(idx / 3),
          slot_index: idx % 3,
        };
        updated.raw_cells = buildCompatRawCellsForInvoice(updated, isConfTab);
        return updated;
      });
    }
  }

  if (kindSet.has("expense")) {
    const orderedPre = [...nextExpenses].sort(compareSlotInputOrder_);
    if (isFixedRet) {
      const buckets = new Map();
      for (const exp of orderedPre) {
        const cls = classifyExpenseEntityTier(exp);
        if (cls.isEmpty) continue;
        const bKey = getBucketKeyForFixedRetainer_(exp, periodById);
        if (!buckets.has(bKey)) buckets.set(bKey, []);
        buckets.get(bKey).push({ exp: { ...exp, is_placeholder: !cls.isReal }, cls, origIdx: buckets.get(bKey).length });
      }
      const bucketEntries = [...buckets.entries()].sort(([a], [b]) => {
        const offA = a === "parent:0" ? 0 : parseInt(a.split(":")[1], 10) || 0;
        const offB = b === "parent:0" ? 0 : parseInt(b.split(":")[1], 10) || 0;
        return offA - offB;
      });
      const out = [];
      let globalOrd = 0;
      for (const [bKey, entries] of bucketEntries) {
        entries.sort((a, b) => a.cls.tier - b.cls.tier || a.origIdx - b.origIdx);
        const isParent = bKey === "parent:0";
        const origOff = isParent ? 0 : parseInt(bKey.split(":")[1], 10) || 1;
        const baseOff = isParent ? 0 : baseOffByOrigOff.get(origOff) ?? origOff;
        entries.forEach((entry, idxInBucket) => {
          const updated = {
            ...entry.exp,
            slot_order: globalOrd++,
            row_offset: baseOff + Math.floor(idxInBucket / 3),
            slot_index: idxInBucket % 3,
          };
          updated.raw_cells = buildCompatRawCellsForExpense(updated);
          out.push(updated);
        });
      }
      nextExpenses = out;
    } else {
      const nonEmpty = [];
      orderedPre.forEach((exp, origIdx) => {
        const cls = classifyExpenseEntityTier(exp);
        if (cls.isEmpty) return;
        nonEmpty.push({ exp: { ...exp, is_placeholder: !cls.isReal }, cls, origIdx });
      });
      nonEmpty.sort((a, b) => a.cls.tier - b.cls.tier || a.origIdx - b.origIdx);
      nextExpenses = nonEmpty.map((entry, idx) => {
        const updated = {
          ...entry.exp,
          retainer_period_id: null,
          slot_order: idx,
          row_offset: Math.floor(idx / 3),
          slot_index: idx % 3,
        };
        updated.raw_cells = buildCompatRawCellsForExpense(updated);
        return updated;
      });
    }
  }

  return { invoices: nextInvoices, expenses: nextExpenses };
}

/**
 * Pure-entity port of `adjustJobInvoicePlaceholders_` (all 3 branches).
 */
export function rebalanceJobInvoicePlaceholders({
  clientId = null,
  clientName = "",
  tabName = "Confirmed",
  job = /** @type {any} */ ({}),
  retainerPeriods = [],
  seriesRecord = null,
  invoices = [],
  tolerances = /** @type {any} */ ({}),
  explicitJobRevenue = undefined,
} = {}) {
  const isConfTab = String(tabName || "Confirmed").trim().toLowerCase() !== "pipeline";
  const isRetainer = isFixedScheduleRetainerEntity(job, seriesRecord);

  let effectiveRev =
    typeof explicitJobRevenue === "number"
      ? explicitJobRevenue
      : parseFloat(String(explicitJobRevenue ?? "").replace(/[£$€,\s]/g, ""));
  if (explicitJobRevenue === undefined || explicitJobRevenue === null || Number.isNaN(effectiveRev)) {
    effectiveRev = parseMoney_(job?.revenue);
  }
  const parentRechgd = isConfTab ? parseMoney_(job?.recharged_expenses) : 0;
  const effectiveBillable = round2_((effectiveRev || 0) + parentRechgd);

  const curInvs = (invoices || []).map((i) => ({ ...i }));

  // Branch 1: Confirmed + Fixed Retainer (only updates placeholder child/parent primary invoices when explicitJobRevenue > 0)
  if (isConfTab && isRetainer) {
    const hasExplicitRev =
      explicitJobRevenue !== undefined && explicitJobRevenue !== null && String(explicitJobRevenue).trim() !== "";
    if (!hasExplicitRev || effectiveRev <= 0) {
      return { invoices: curInvs, changed: false };
    }
    const sortedPeriods = [...(retainerPeriods || [])].sort((a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0));
    const childDates = sortedPeriods.length > 0
      ? sortedPeriods
          .map((p) => curInvs.find((i) => i.retainer_period_id === p.id))
          .map((i) => parseSheetDate(i?.send_date))
          .filter(Boolean)
      : curInvs
          .filter((i) => (Number(i.row_offset) || 0) >= 1 && (Number(i.slot_index) || 0) === 0)
          .map((i) => parseSheetDate(i?.send_date))
          .filter(Boolean);
    const intervalMonths = retDetectIntervalMonths(childDates, job?.job_type || "Retainer") || 1;
    let changed = false;

    const periodById = new Map();
    const periodByRowOffset = new Map();
    for (const p of sortedPeriods) {
      if (p?.id) periodById.set(p.id, p);
      const metaOff = Number(p?.metadata?.sourceRowOffset);
      const pOff = Number.isInteger(metaOff) && metaOff >= 1 ? metaOff : (Number(p?.period_index) || 0) + 1;
      periodByRowOffset.set(pOff, p);
    }

    const firstByPeriod = new Map();
    for (const inv of curInvs) {
      const key = inv.retainer_period_id ? `p:${inv.retainer_period_id}` : `o:${Number(inv.row_offset) || 0}`;
      if (!firstByPeriod.has(key)) firstByPeriod.set(key, inv);
    }
    for (const inv of firstByPeriod.values()) {
      const amt = parseMoney_(inv.amount);
      const ref = normalizeStr_(inv.invoice_ref);
      const sent = normalizeStr_(inv.send_date);
      const st = normalizeStr_(inv.status);
      const rech1 = parseMoney_(inv.of_which_recharged);
      const invOff = Number(inv.row_offset) || 0;
      const period =
        (inv.retainer_period_id && periodById.get(inv.retainer_period_id)) ||
        (invOff >= 1 ? periodByRowOffset.get(invOff) : null) ||
        null;
      const pIdx = period && Number.isInteger(Number(period.period_index))
        ? Number(period.period_index)
        : (invOff >= 1 ? invOff - 1 : 0);
      const pYm = String(period?.period_ym || "").trim();
      const revTarget = resolveFixedRetainerPeriodTargetRevenue({
        baseMonthlyRevenue: effectiveRev,
        rowInterval: intervalMonths,
        period,
        jobExtraFields: job?.extra_fields,
        periodIndex: pIdx,
        rowOffset: invOff,
        periodYm: pYm,
      });
      const targetGross = round2_(revTarget.targetRevenue + rech1);
      const isAutoPh = isAutoInvoicePlaceholderRef(ref);
      const isSentOrPaid = ["sent", "paid"].includes(st.toLowerCase());
      if (isAutoPh && !isSentOrPaid && (amt > 0 || sent) && Math.abs(amt - targetGross) > 0.005) {
        inv.amount = targetGross;
        inv.raw_cells = buildCompatRawCellsForInvoice(inv, true);
        changed = true;
      }
    }
    return { invoices: curInvs, changed };
  }

  // Branch 2: Pipeline + Fixed Retainer (single PLACE-INV on Slot 1 unless non-auto exists or effectiveRev <= 0.01)
  if (!isConfTab && isRetainer) {
    let nonAutoCount = 0;
    const autoList = [];
    for (const inv of curInvs) {
      const cls = classifyInvoiceEntityTier(inv, false);
      if (!cls.isEmpty && !cls.isAuto) nonAutoCount++;
      if (cls.isAuto) autoList.push(inv);
    }
    if (nonAutoCount > 0 || effectiveRev <= 0.01) {
      if (autoList.length === 0) return { invoices: curInvs, changed: false };
      const kept = curInvs.filter((inv) => !classifyInvoiceEntityTier(inv, false).isAuto);
      return { invoices: kept, changed: true, cleared: true };
    }

    const parsedRetDay = parseInt(tolerances?.retainerInvoiceDay, 10);
    const retDay = !Number.isNaN(parsedRetDay) && parsedRetDay > 0 ? parsedRetDay : 28;
    const parsedDefDays = parseInt(String(tolerances?.defaultDaysToPay ?? "").replace(/[^\d.-]/g, ""), 10);
    const defDays = !Number.isNaN(parsedDefDays) && parsedDefDays >= 0 && parsedDefDays <= 365 ? parsedDefDays : 30;

    const startDate = job?.start_date ? parseSheetDate(job.start_date) : new Date();
    const slot1 = autoList[0] || curInvs[0] || null;
    const slot1IsAuto = Boolean(slot1 && classifyInvoiceEntityTier(slot1, false).isAuto);
    const parsedInvSend = slot1?.send_date ? parseSheetDate(slot1.send_date) : null;
    const isValidInvSend = parsedInvSend instanceof Date && !Number.isNaN(parsedInvSend.getTime());
    const startYm = startDate instanceof Date && !Number.isNaN(startDate.getTime()) ? startDate.getFullYear() * 12 + startDate.getMonth() : -1;
    const sendYm = isValidInvSend ? parsedInvSend.getFullYear() * 12 + parsedInvSend.getMonth() : -1;

    let anchorDate;
    if (isValidInvSend && (!slot1IsAuto || (startYm !== -1 && sendYm >= startYm))) {
      anchorDate = new Date(parsedInvSend.getTime());
    } else {
      const baseDate = startDate instanceof Date && !Number.isNaN(startDate.getTime()) ? startDate : new Date();
      const maxDays = new Date(baseDate.getFullYear(), baseDate.getMonth() + 1, 0).getDate();
      anchorDate = new Date(baseDate.getFullYear(), baseDate.getMonth(), Math.min(retDay, maxDays));
    }
    const now = new Date();
    const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    if (anchorDate < currentMonthStart) {
      anchorDate = new Date(now.getFullYear(), now.getMonth(), 5);
    }

    const targetAmt = round2_(effectiveRev);
    const targetRef = slot1IsAuto && slot1?.invoice_ref ? normalizeStr_(slot1.invoice_ref) : generateAutoPlaceholderRef("PLACE-INV");
    const targetSent = toSheetDateFormat(anchorDate);
    const parsedDays = parseInt(String(slot1?.days_to_pay ?? "").replace(/[^\d-]/g, ""), 10);
    const targetDays = !Number.isNaN(parsedDays) && parsedDays > 0 && parsedDays <= 365 ? parsedDays : defDays;

    const primaryInv = slot1
      ? {
          ...slot1,
          slot_order: 0,
          row_offset: 0,
          slot_index: 0,
          amount: targetAmt,
          invoice_ref: targetRef,
          send_date: targetSent,
          days_to_pay: targetDays,
          status: "",
          of_which_recharged: 0,
          cost_month: "",
          is_placeholder: true,
        }
      : {
          id: crypto.randomUUID(),
          client_id: clientId || job.client_id || null,
          client_name: clientName || job.client_name || "",
          job_id: job.id || null,
          retainer_period_id: null,
          accounting_invoice_id: null,
          slot_order: 0,
          row_offset: 0,
          slot_index: 0,
          amount: targetAmt,
          invoice_ref: targetRef,
          send_date: targetSent,
          days_to_pay: targetDays,
          status: "",
          of_which_recharged: 0,
          cost_month: "",
          description: "",
          is_placeholder: true,
          raw_cells: [],
          custom_formulas: {},
          field_formulas: {},
          semantic_formulas: {},
          cell_notes: {},
          field_notes: {},
        };
    primaryInv.raw_cells = buildCompatRawCellsForInvoice(primaryInv, false);
    const changed =
      curInvs.length !== 1 ||
      Math.abs(parseMoney_(slot1?.amount) - targetAmt) > 0.01 ||
      normalizeStr_(slot1?.invoice_ref) !== targetRef ||
      toSheetDateFormat(slot1?.send_date || "") !== targetSent ||
      String(slot1?.days_to_pay ?? "") !== String(targetDays) ||
      normalizeStr_(slot1?.status) !== "";
    return { invoices: [primaryInv], changed };
  }

  // Branch 3: Standard Project / Variable Retainer (Confirmed or Pipeline)
  let realInvoicedTotal = 0;
  let realCount = 0;
  let manualPlaceholdersTotal = 0;
  let manualCount = 0;
  let latestRealDate = null;
  let allocatedRechgdOnNonAuto = 0;
  const nonAutoInvs = [];
  const autoPlaceholders = [];

  for (const inv of curInvs) {
    const cls = classifyInvoiceEntityTier(inv, isConfTab);
    if (cls.isEmpty) continue;
    if (cls.isAuto) {
      autoPlaceholders.push(inv);
    } else if (cls.tier === 1) {
      manualPlaceholdersTotal += cls.amt;
      allocatedRechgdOnNonAuto += cls.rech;
      manualCount++;
      nonAutoInvs.push(inv);
      const sd = cls.sent ? parseSheetDate(cls.sent) : null;
      if (sd instanceof Date && !Number.isNaN(sd.getTime()) && (!latestRealDate || sd.getTime() > latestRealDate.getTime())) {
        latestRealDate = sd;
      }
    } else {
      realInvoicedTotal += cls.amt;
      allocatedRechgdOnNonAuto += cls.rech;
      realCount++;
      nonAutoInvs.push(inv);
      const sd = cls.sent ? parseSheetDate(cls.sent) : null;
      if (sd instanceof Date && !Number.isNaN(sd.getTime()) && (!latestRealDate || sd.getTime() > latestRealDate.getTime())) {
        latestRealDate = sd;
      }
    }
  }

  if (effectiveBillable <= 0) {
    return { invoices: curInvs, changed: false };
  }

  const remainingToInvoice = Math.max(0, round2_(effectiveBillable - realInvoicedTotal - manualPlaceholdersTotal));
  if (remainingToInvoice <= 0.01) {
    if (autoPlaceholders.length === 0) return { invoices: curInvs, changed: false };
    return { invoices: nonAutoInvs, changed: true, cleared: true };
  }

  const startDate = job?.start_date ? parseSheetDate(job.start_date) : new Date();
  const endDate = job?.end_date ? parseSheetDate(job.end_date) : startDate;
  const remainingRechgdToAllocate = isConfTab
    ? Math.max(0, Math.min(remainingToInvoice, round2_(parentRechgd - allocatedRechgdOnNonAuto)))
    : 0;
  const remainingNonRechgd = Math.max(0, round2_(remainingToInvoice - remainingRechgdToAllocate));
  const occupiedNonAutoCount = realCount + manualCount;

  const allocations =
    remainingNonRechgd > 0
      ? calculateRevenueSplit(
          remainingNonRechgd,
          tolerances?.invoiceLogicMode || "50-50",
          startDate,
          endDate,
          tolerances?.retainerInvoiceDay || 28,
          occupiedNonAutoCount,
          latestRealDate
        )
      : [{ date: endDate || startDate, amt: 0 }];

  if (remainingRechgdToAllocate > 0 && allocations.length > 0) {
    allocations[allocations.length - 1].amt = round2_((allocations[allocations.length - 1].amt || 0) + remainingRechgdToAllocate);
  }

  const now = new Date();
  const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const targetFifth = new Date(now.getFullYear(), now.getMonth(), 5);
  for (const alloc of allocations) {
    if (alloc.date instanceof Date && !Number.isNaN(alloc.date.getTime()) && alloc.date < currentMonthStart) {
      alloc.date = targetFifth;
    }
  }

  const daysToPayVal = Number(tolerances?.defaultDaysToPay) || 30;
  // Match adjustJobInvoicePlaceholders_ exact slot capacity:
  // Non-auto items + auto slots fit across max(3, ceil((nonAuto + auto)/3)*3) rows,
  // and Confirmed spills +3 slots once when parent slots are full.
  const preNonAutoRowSlots = Math.max(3, Math.ceil((occupiedNonAutoCount + autoPlaceholders.length) / 3) * 3);
  let availSlotsCount = Math.max(0, preNonAutoRowSlots - occupiedNonAutoCount);
  const parentEmptyCount = Math.max(0, 3 - curInvs.filter((i) => !classifyInvoiceEntityTier(i, isConfTab).isAuto && !classifyInvoiceEntityTier(i, isConfTab).isEmpty && (Number(i.row_offset) || 0) === 0).length - autoPlaceholders.filter((i) => (Number(i.row_offset) || 0) === 0).length);
  if (allocations.length > availSlotsCount && parentEmptyCount === 0 && isConfTab) {
    availSlotsCount += 3;
  }
  const slotsToUse = Math.min(allocations.length, availSlotsCount);
  const builtAutos = [];

  for (let k = 0; k < slotsToUse; k++) {
    const existingAuto = autoPlaceholders[k] || null;
    let amountToWrite = allocations[k].amt;
    if (k === slotsToUse - 1 && allocations.length > slotsToUse) {
      for (let j = k + 1; j < allocations.length; j++) amountToWrite += allocations[j].amt;
      amountToWrite = round2_(amountToWrite);
    }
    const autoRef = existingAuto?.invoice_ref ? normalizeStr_(existingAuto.invoice_ref) : generateAutoPlaceholderRef("PLACE-INV");
    const sentDate = toSheetDateFormat(allocations[k].date);
    const parsedExistingDays = parseInt(String(existingAuto?.days_to_pay ?? "").replace(/[^\d-]/g, ""), 10);
    const effectiveDays =
      !Number.isNaN(parsedExistingDays) && parsedExistingDays > 0 && parsedExistingDays <= 365 ? parsedExistingDays : daysToPayVal;
    const isFinal = k === slotsToUse - 1;
    const rechVal = isConfTab && isFinal && remainingRechgdToAllocate > 0 ? remainingRechgdToAllocate : 0;
    const cmVal = isConfTab && isFinal && remainingRechgdToAllocate > 0 && existingAuto ? normalizeStr_(existingAuto.cost_month) : "";

    const nextInv = existingAuto
      ? {
          ...existingAuto,
          accounting_invoice_id: null,
          amount: amountToWrite,
          invoice_ref: autoRef,
          send_date: sentDate,
          days_to_pay: effectiveDays,
          status: "",
          of_which_recharged: isConfTab ? rechVal : 0,
          cost_month: isConfTab ? cmVal : "",
          is_placeholder: true,
        }
      : {
          id: crypto.randomUUID(),
          client_id: clientId || job.client_id || null,
          client_name: clientName || job.client_name || "",
          job_id: job.id || null,
          retainer_period_id: null,
          accounting_invoice_id: null,
          slot_order: nonAutoInvs.length + k,
          row_offset: null,
          slot_index: null,
          amount: amountToWrite,
          invoice_ref: autoRef,
          send_date: sentDate,
          days_to_pay: effectiveDays,
          status: "",
          of_which_recharged: isConfTab ? rechVal : 0,
          cost_month: isConfTab ? cmVal : "",
          description: "",
          is_placeholder: true,
          raw_cells: [],
          custom_formulas: {},
          field_formulas: {},
          semantic_formulas: {},
          cell_notes: {},
          field_notes: {},
        };
    nextInv.raw_cells = buildCompatRawCellsForInvoice(nextInv, isConfTab);
    builtAutos.push(nextInv);
  }

  return { invoices: [...nonAutoInvs, ...builtAutos], changed: true };
}

/**
 * Pure-entity port of `adjustJobExpensePlaceholders_` (all 3 branches).
 */
export function rebalanceJobExpensePlaceholders({
  clientId = null,
  clientName = "",
  tabName = "Confirmed",
  job = /** @type {any} */ ({}),
  retainerPeriods = [],
  seriesRecord = null,
  invoices = [],
  expenses = [],
  tolerances = /** @type {any} */ ({}),
  explicitJobBudget = undefined,
} = {}) {
  const isConfTab = String(tabName || "Confirmed").trim().toLowerCase() !== "pipeline";
  const isRetainer = isFixedScheduleRetainerEntity(job, seriesRecord);

  let effectiveBudget =
    typeof explicitJobBudget === "number"
      ? explicitJobBudget
      : parseFloat(String(explicitJobBudget ?? "").replace(/[£$€,\s]/g, ""));
  if (explicitJobBudget === undefined || explicitJobBudget === null || Number.isNaN(effectiveBudget)) {
    effectiveBudget = parseMoney_(job?.direct_costs);
  }
  const parentVat = normalizeStr_(job?.vat_applicable) || "No";
  const curExps = (expenses || []).map((e) => ({ ...e }));

  // Branch 1: Confirmed + Fixed Retainer (per period child rows)
  if (isConfTab && isRetainer) {
    const sortedPeriods = [...(retainerPeriods || [])].sort((a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0));
    const startDateParent = job?.start_date ? parseSheetDate(job.start_date) : new Date();
    const startYm = startDateParent instanceof Date && !Number.isNaN(startDateParent.getTime())
      ? startDateParent.getFullYear() * 12 + startDateParent.getMonth()
      : -1;
    const parsedExpDay = parseInt(tolerances?.retainerExpenseDay, 10);
    const expDay = !Number.isNaN(parsedExpDay) && parsedExpDay > 0 ? parsedExpDay : 28;
    const parsedDefDays = parseInt(String(tolerances?.defaultDaysToPay ?? "").replace(/[^\d.-]/g, ""), 10);
    const defDays = !Number.isNaN(parsedDefDays) && parsedDefDays >= 0 && parsedDefDays <= 365 ? parsedDefDays : 30;

    const outExps = [];
    // Keep any legacy parent expenses (not normally present on multi-row Confirmed Retainers)
    for (const e of curExps) {
      if (!e.retainer_period_id && (!Number.isInteger(Number(e.row_offset)) || Number(e.row_offset) === 0)) {
        outExps.push(e);
      }
    }

    const coveredOffsets = new Set(sortedPeriods.map((p) => (Number(p.period_index) || 0) + 1));
    const extraOffsets = new Set();
    for (const e of curExps) {
      const off = Number(e.row_offset);
      if (!e.retainer_period_id && Number.isInteger(off) && off >= 1 && !coveredOffsets.has(off)) {
        extraOffsets.add(off);
      }
    }
    for (const inv of invoices || []) {
      const off = Number(inv.row_offset);
      if (!inv.retainer_period_id && Number.isInteger(off) && off >= 1 && !coveredOffsets.has(off)) {
        extraOffsets.add(off);
      }
    }
    const childBuckets = [
      ...sortedPeriods.map((p) => ({ period: p, pOff: (Number(p.period_index) || 0) + 1 })),
      ...[...extraOffsets].sort((a, b) => a - b).map((off) => ({ period: null, pOff: off })),
    ];

    let changed = false;
    const parentRev = parseMoney_(job?.revenue);
    for (let bIdx = 0; bIdx < childBuckets.length; bIdx++) {
      const { period: p, pOff } = childBuckets[bIdx];
      const pInvs = p
        ? (invoices || []).filter((i) => i.retainer_period_id === p.id || (!i.retainer_period_id && Number(i.row_offset) === pOff))
        : (invoices || []).filter((i) => !i.retainer_period_id && Number(i.row_offset) === pOff);
      const pExps = p
        ? curExps.filter((e) => e.retainer_period_id === p.id || (!e.retainer_period_id && Number(e.row_offset) === pOff))
        : curExps.filter((e) => !e.retainer_period_id && Number(e.row_offset) === pOff);

      let rowRealAndManual = 0;
      const rowAutos = [];
      const rowNonAutos = [];
      for (const e of pExps) {
        const cls = classifyExpenseEntityTier(e);
        if (cls.isEmpty) continue;
        if (cls.isAuto) rowAutos.push(e);
        else {
          rowNonAutos.push(e);
          if (Math.abs(cls.amt) >= 0.005) rowRealAndManual += cls.amt;
        }
      }

      const rowInv1 = pInvs[0] || null;
      const rowInvAmt = parseMoney_(rowInv1?.amount);
      const rowInvRech = parseMoney_(rowInv1?.of_which_recharged);
      const rawInv1Send = rowInv1?.send_date || "";

      const parsedInv1Send = rawInv1Send ? parseSheetDate(rawInv1Send) : null;
      const isValidInv1Send = parsedInv1Send instanceof Date && !Number.isNaN(parsedInv1Send.getTime());

      let rowInterval = 1;
      const nextBucket = childBuckets[bIdx + 1];
      if (nextBucket && isValidInv1Send) {
        const nextInvs = nextBucket.period
          ? (invoices || []).filter((i) => i.retainer_period_id === nextBucket.period.id || (!i.retainer_period_id && Number(i.row_offset) === nextBucket.pOff))
          : (invoices || []).filter((i) => !i.retainer_period_id && Number(i.row_offset) === nextBucket.pOff);
        const nextSendRaw = nextInvs[0]?.send_date || "";
        const d2 = nextSendRaw ? parseSheetDate(nextSendRaw) : null;
        if (d2 instanceof Date && !Number.isNaN(d2.getTime())) {
          const diffM = (d2.getFullYear() - parsedInv1Send.getFullYear()) * 12 + (d2.getMonth() - parsedInv1Send.getMonth());
          if (diffM > 0) rowInterval = diffM;
        }
      } else if (parentRev > 0 && rowInvAmt > 0) {
        const netInv = Math.max(0, rowInvAmt - rowInvRech);
        if (netInv > 0) rowInterval = Math.max(1, Math.round(netInv / parentRev));
      }

      const periodTarget = resolveFixedRetainerPeriodTargetDirectCosts({
        baseMonthlyDirectCosts: effectiveBudget,
        rowInterval,
        hasActivePeriodInvoice: rowInvAmt > 0,
        period: p,
        jobExtraFields: job?.extra_fields,
        periodIndex: p ? Number(p.period_index) : pOff - 1,
        rowOffset: pOff,
        periodYm: p?.period_ym || "",
      });
      const rowGap = Math.max(0, round2_(periodTarget.targetDirectCosts - rowRealAndManual));

      const sendYm = isValidInv1Send ? parsedInv1Send.getFullYear() * 12 + parsedInv1Send.getMonth() : -1;
      let invDateSource =
        isValidInv1Send && (startYm === -1 || sendYm >= startYm)
          ? new Date(parsedInv1Send.getTime())
          : new Date(
              (startDateParent instanceof Date && !Number.isNaN(startDateParent.getTime()) ? startDateParent : new Date()).getFullYear(),
              (startDateParent instanceof Date && !Number.isNaN(startDateParent.getTime()) ? startDateParent : new Date()).getMonth(),
              1
            );
      const maxDays = new Date(invDateSource.getFullYear(), invDateSource.getMonth() + 1, 0).getDate();
      invDateSource.setDate(Math.min(expDay, maxDays));
      const now = new Date();
      const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
      if (invDateSource < currentMonthStart) {
        invDateSource = new Date(now.getFullYear(), now.getMonth(), 5);
      }
      const periodVat = normalizeStr_(p?.metadata?.childCols?.["34"] ?? p?.vat_applicable) || parentVat;
      const inferredVat = inferRetainerDirectCostVatOverride({
        periodExpenses: rowNonAutos,
        allJobExpenses: curExps,
      });
      const defaultExpVat = resolveDirectCostPlaceholderVat({
        directCostVatOverride: inferredVat,
        defaultDirectCostVat: tolerances?.defaultDirectCostVat,
        jobVat: periodVat === "Yes" || periodVat === "No" ? periodVat : parentVat,
      });

      outExps.push(...rowNonAutos);

      if (rowAutos.length === 0) {
        if (periodTarget.targetDirectCosts > 0 && (rowInvAmt > 0 || periodTarget.isOverridden) && rowGap > 0.01 && rowNonAutos.length < 3) {
          const targetId = generateAutoPlaceholderRef("PLACE-EXP");
          const targetDt = toSheetDateFormat(invDateSource);
          const nextExp = {
            id: crypto.randomUUID(),
            client_id: clientId || job.client_id || null,
            client_name: clientName || job.client_name || "",
            job_id: job.id || null,
            retainer_period_id: p?.id || null,
            accounting_direct_cost_id: null,
            slot_order: outExps.length,
            row_offset: pOff,
            slot_index: rowNonAutos.length,
            description: "Placeholder Entry - Retainer Direct Cost",
            amount: rowGap,
            vat_applicable: defaultExpVat,
            received_date: targetDt,
            days_to_pay: defDays,
            status: "",
            external_app_id: targetId,
            is_placeholder: true,
            raw_cells: [],
            custom_formulas: {},
            field_formulas: {},
            semantic_formulas: {},
            cell_notes: {},
            field_notes: {},
          };
          nextExp.raw_cells = buildCompatRawCellsForExpense(nextExp);
          outExps.push(nextExp);
          changed = true;
        }
      } else if (rowGap <= 0.01) {
        changed = true; // Drops all rowAutos
      } else {
        const primary = { ...rowAutos[0] };
        const shouldSyncVat = Boolean(rowNonAutos.length > 0 && (inferredVat === "No" || inferredVat === "Yes") && primary.vat_applicable !== inferredVat);
        if (Math.abs(parseMoney_(primary.amount) - rowGap) > 0.01 || rowAutos.length > 1 || shouldSyncVat) {
          primary.amount = rowGap;
          if (shouldSyncVat) primary.vat_applicable = inferredVat;
          primary.raw_cells = buildCompatRawCellsForExpense(primary);
          changed = true;
        }
        outExps.push(primary);
      }
    }
    return { expenses: outExps, changed };
  }

  // Branch 2: Pipeline + Fixed Retainer (single PLACE-EXP unless gap <= 0.01)
  if (!isConfTab && isRetainer) {
    let nonAutoTotal = 0;
    const autoList = [];
    const nonAutoList = [];
    for (const e of curExps) {
      const cls = classifyExpenseEntityTier(e);
      if (cls.isEmpty) continue;
      if (cls.isAuto) autoList.push(e);
      else {
        nonAutoTotal += cls.amt;
        nonAutoList.push(e);
      }
    }
    const gapNeeded = Math.max(0, round2_(effectiveBudget - nonAutoTotal));
    if (gapNeeded <= 0.01) {
      if (autoList.length === 0) return { expenses: curExps, changed: false };
      return { expenses: nonAutoList, changed: true, cleared: true };
    }
    if (autoList.length === 0 && nonAutoList.length >= 3) {
      return { expenses: curExps, changed: false };
    }

    const parsedExpDay = parseInt(tolerances?.retainerExpenseDay, 10);
    const expDay = !Number.isNaN(parsedExpDay) && parsedExpDay > 0 ? parsedExpDay : 28;
    const parsedDefDays = parseInt(String(tolerances?.defaultDaysToPay ?? "").replace(/[^\d.-]/g, ""), 10);
    const defDays = !Number.isNaN(parsedDefDays) && parsedDefDays >= 0 && parsedDefDays <= 365 ? parsedDefDays : 30;

    const startDateParent = job?.start_date ? parseSheetDate(job.start_date) : new Date();
    const rawInv1Send = (invoices || [])[0]?.send_date || "";
    const parsedInv1Send = rawInv1Send ? parseSheetDate(rawInv1Send) : null;
    const isValidInv1Send = parsedInv1Send instanceof Date && !Number.isNaN(parsedInv1Send.getTime());
    const startYm = startDateParent instanceof Date && !Number.isNaN(startDateParent.getTime())
      ? startDateParent.getFullYear() * 12 + startDateParent.getMonth()
      : -1;
    const sendYm = isValidInv1Send ? parsedInv1Send.getFullYear() * 12 + parsedInv1Send.getMonth() : -1;
    let invDateSource =
      isValidInv1Send && (startYm === -1 || sendYm >= startYm)
        ? new Date(parsedInv1Send.getTime())
        : new Date(
            (startDateParent instanceof Date && !Number.isNaN(startDateParent.getTime()) ? startDateParent : new Date()).getFullYear(),
            (startDateParent instanceof Date && !Number.isNaN(startDateParent.getTime()) ? startDateParent : new Date()).getMonth(),
            1
          );
    const maxDays = new Date(invDateSource.getFullYear(), invDateSource.getMonth() + 1, 0).getDate();
    invDateSource.setDate(Math.min(expDay, maxDays));
    const now = new Date();
    const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    if (invDateSource < currentMonthStart) {
      invDateSource = new Date(now.getFullYear(), now.getMonth(), 5);
    }

    const existingAuto = autoList[0] || null;
    const targetDt = toSheetDateFormat(invDateSource);
    const parsedDays = parseInt(String(existingAuto?.days_to_pay ?? "").replace(/[^\d-]/g, ""), 10);
    const targetDp = !Number.isNaN(parsedDays) && parsedDays > 0 && parsedDays <= 365 ? parsedDays : defDays;
    const targetVat =
      existingAuto?.vat_applicable === "Yes" || existingAuto?.vat_applicable === "No"
        ? existingAuto.vat_applicable
        : resolveDirectCostPlaceholderVat({
            defaultDirectCostVat: tolerances?.defaultDirectCostVat,
            jobVat: parentVat,
          });
    const targetId = existingAuto?.external_app_id ? normalizeStr_(existingAuto.external_app_id) : generateAutoPlaceholderRef("PLACE-EXP");

    const nextExp = existingAuto
      ? {
          ...existingAuto,
          accounting_direct_cost_id: null,
          description: "Placeholder Entry - Retainer Direct Cost",
          amount: gapNeeded,
          vat_applicable: targetVat,
          received_date: targetDt,
          days_to_pay: targetDp,
          status: "",
          external_app_id: targetId,
          is_placeholder: true,
        }
      : {
          id: crypto.randomUUID(),
          client_id: clientId || job.client_id || null,
          client_name: clientName || job.client_name || "",
          job_id: job.id || null,
          retainer_period_id: null,
          accounting_direct_cost_id: null,
          slot_order: nonAutoList.length,
          row_offset: 0,
          slot_index: nonAutoList.length,
          description: "Placeholder Entry - Retainer Direct Cost",
          amount: gapNeeded,
          vat_applicable: targetVat,
          received_date: targetDt,
          days_to_pay: targetDp,
          status: "",
          external_app_id: targetId,
          is_placeholder: true,
          raw_cells: [],
          custom_formulas: {},
          field_formulas: {},
          semantic_formulas: {},
          cell_notes: {},
          field_notes: {},
        };
    nextExp.raw_cells = buildCompatRawCellsForExpense(nextExp);
    return { expenses: [...nonAutoList, nextExp], changed: true };
  }

  // Branch 3: Standard Project / Variable Retainer (Confirmed or Pipeline)
  let realExpensesTotal = 0;
  let realCount = 0;
  let manualExpensesTotal = 0;
  let manualCount = 0;
  let latestRealDate = null;
  const nonAutoExps = [];
  const autoPlaceholders = [];

  for (const exp of curExps) {
    const cls = classifyExpenseEntityTier(exp);
    if (cls.isEmpty) continue;
    if (cls.isAuto) {
      autoPlaceholders.push(exp);
    } else if (cls.tier === 1) {
      manualExpensesTotal += cls.amt;
      manualCount++;
      nonAutoExps.push(exp);
      const sd = cls.rec ? parseSheetDate(cls.rec) : null;
      if (sd instanceof Date && !Number.isNaN(sd.getTime()) && (!latestRealDate || sd.getTime() > latestRealDate.getTime())) {
        latestRealDate = sd;
      }
    } else if ((cls.id || cls.desc) && Math.abs(cls.amt) >= 0.005) {
      realExpensesTotal += cls.amt;
      realCount++;
      nonAutoExps.push(exp);
      const sd = cls.rec ? parseSheetDate(cls.rec) : null;
      if (sd instanceof Date && !Number.isNaN(sd.getTime()) && (!latestRealDate || sd.getTime() > latestRealDate.getTime())) {
        latestRealDate = sd;
      }
    } else {
      nonAutoExps.push(exp);
    }
  }

  if (effectiveBudget <= 0) {
    return { expenses: curExps, changed: false };
  }

  const remainingDC = Math.max(0, round2_(effectiveBudget - realExpensesTotal - manualExpensesTotal));
  if (remainingDC <= 0.01) {
    if (autoPlaceholders.length === 0) return { expenses: curExps, changed: false };
    return { expenses: nonAutoExps, changed: true, cleared: true };
  }

  const startDate = job?.start_date ? parseSheetDate(job.start_date) : new Date();
  const endDate = job?.end_date ? parseSheetDate(job.end_date) : startDate;
  const occupiedNonAutoCount = realCount + manualCount;
  const allocations = calculateRevenueSplit(
    remainingDC,
    tolerances?.expenseLogicMode || "100 at start",
    startDate,
    endDate,
    tolerances?.retainerExpenseDay || 28,
    occupiedNonAutoCount,
    latestRealDate
  );

  const now = new Date();
  const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const targetFifth = new Date(now.getFullYear(), now.getMonth(), 5);
  for (const alloc of allocations) {
    if (alloc.date instanceof Date && !Number.isNaN(alloc.date.getTime()) && alloc.date < currentMonthStart) {
      alloc.date = targetFifth;
    }
  }

  const daysToPayVal = Number(tolerances?.defaultDaysToPay) || 30;
  const preNonAutoRowSlots = Math.max(3, Math.ceil((occupiedNonAutoCount + autoPlaceholders.length) / 3) * 3);
  let availSlotsCount = Math.max(0, preNonAutoRowSlots - occupiedNonAutoCount);
  const parentEmptyCount = Math.max(0, 3 - curExps.filter((e) => !classifyExpenseEntityTier(e).isAuto && !classifyExpenseEntityTier(e).isEmpty && (Number(e.row_offset) || 0) === 0).length - autoPlaceholders.filter((e) => (Number(e.row_offset) || 0) === 0).length);
  if (allocations.length > availSlotsCount && parentEmptyCount === 0 && isConfTab) {
    availSlotsCount += 3;
  }
  const slotsToUse = Math.min(allocations.length, availSlotsCount);
  const builtAutos = [];

  for (let k = 0; k < slotsToUse; k++) {
    const existingAuto = autoPlaceholders[k] || null;
    let amountToWrite = allocations[k].amt;
    if (k === slotsToUse - 1 && allocations.length > slotsToUse) {
      for (let j = k + 1; j < allocations.length; j++) amountToWrite += allocations[j].amt;
      amountToWrite = round2_(amountToWrite);
    }
    const autoId = existingAuto?.external_app_id ? normalizeStr_(existingAuto.external_app_id) : generateAutoPlaceholderRef("PLACE-EXP");
    const recDate = toSheetDateFormat(allocations[k].date);
    const parsedExistingDays = parseInt(String(existingAuto?.days_to_pay ?? "").replace(/[^\d-]/g, ""), 10);
    const effectiveDays =
      !Number.isNaN(parsedExistingDays) && parsedExistingDays > 0 && parsedExistingDays <= 365 ? parsedExistingDays : daysToPayVal;
    const effectiveVat =
      existingAuto?.vat_applicable === "Yes" || existingAuto?.vat_applicable === "No"
        ? existingAuto.vat_applicable
        : resolveDirectCostPlaceholderVat({
            defaultDirectCostVat: tolerances?.defaultDirectCostVat,
            jobVat: parentVat,
          });

    const nextExp = existingAuto
      ? {
          ...existingAuto,
          accounting_direct_cost_id: null,
          description: "Placeholder Entry - Project Direct Cost",
          amount: amountToWrite,
          vat_applicable: effectiveVat,
          received_date: recDate,
          days_to_pay: effectiveDays,
          status: "",
          external_app_id: autoId,
          is_placeholder: true,
        }
      : {
          id: crypto.randomUUID(),
          client_id: clientId || job.client_id || null,
          client_name: clientName || job.client_name || "",
          job_id: job.id || null,
          retainer_period_id: null,
          accounting_direct_cost_id: null,
          slot_order: nonAutoExps.length + k,
          row_offset: null,
          slot_index: null,
          description: "Placeholder Entry - Project Direct Cost",
          amount: amountToWrite,
          vat_applicable: effectiveVat,
          received_date: recDate,
          days_to_pay: effectiveDays,
          status: "",
          external_app_id: autoId,
          is_placeholder: true,
          raw_cells: [],
          custom_formulas: {},
          field_formulas: {},
          semantic_formulas: {},
          cell_notes: {},
          field_notes: {},
        };
    nextExp.raw_cells = buildCompatRawCellsForExpense(nextExp);
    builtAutos.push(nextExp);
  }

  return { expenses: [...nonAutoExps, ...builtAutos], changed: true };
}

/**
 * Orchestrates Pass 1 normalize -> rebalance -> Pass 2 normalize completely
 * in entity space without 2D arrays or coordinate cells.
 */
export function runRebalanceAndNormalizeJobItems({
  clientId = null,
  clientName = "",
  tabName = "Confirmed",
  job = {},
  retainerPeriods = [],
  seriesRecord = null,
  invoices = [],
  expenses = [],
  normalizeKind = "invoice",
  tolerances = {},
  explicitJobBudgetOrRevenue = undefined,
} = {}) {
  const kinds = normalizeKind === "both" ? ["invoice", "expense"] : normalizeKind === "expense" ? ["expense"] : normalizeKind === "invoice" ? ["invoice"] : [];
  if (kinds.length === 0) {
    return { invoices: [...(invoices || [])], expenses: [...(expenses || [])] };
  }

  const pass1 = normalizeJobItemsOrder({
    tabName,
    job,
    retainerPeriods,
    seriesRecord,
    invoices,
    expenses,
    kinds,
  });

  let curInvs = pass1.invoices;
  let curExps = pass1.expenses;

  if (kinds.includes("invoice")) {
    const rbInv = rebalanceJobInvoicePlaceholders({
      clientId,
      clientName,
      tabName,
      job,
      retainerPeriods,
      seriesRecord,
      invoices: curInvs,
      tolerances,
      explicitJobRevenue:
        normalizeKind === "both"
          ? (explicitJobBudgetOrRevenue && typeof explicitJobBudgetOrRevenue === "object" ? explicitJobBudgetOrRevenue.invoice : undefined)
          : explicitJobBudgetOrRevenue,
    });
    curInvs = rbInv.invoices;
  }

  if (kinds.includes("expense")) {
    const rbExp = rebalanceJobExpensePlaceholders({
      clientId,
      clientName,
      tabName,
      job,
      retainerPeriods,
      seriesRecord,
      invoices: curInvs,
      expenses: curExps,
      tolerances,
      explicitJobBudget:
        normalizeKind === "both"
          ? (explicitJobBudgetOrRevenue && typeof explicitJobBudgetOrRevenue === "object" ? explicitJobBudgetOrRevenue.expense : undefined)
          : explicitJobBudgetOrRevenue,
    });
    curExps = rbExp.expenses;
  }

  return normalizeJobItemsOrder({
    tabName,
    job,
    retainerPeriods,
    seriesRecord,
    invoices: curInvs,
    expenses: curExps,
    kinds,
  });
}

/**
 * Pure-entity port of `resolveLiveInvoiceSlot_`. Returns matching index in
 * `invoices` (`matchedIndex >= 0`, or `-1` when appending a new invoice).
 */
export function resolveTargetInvoiceEntitySlot({
  tabName = "Confirmed",
  job = /** @type {any} */ ({}),
  retainerPeriods = [],
  seriesRecord = null,
  invoices = [],
  incomingInvoice = /** @type {any} */ ({}),
  preferRequestedIfValid = false,
  requestedRowOffset = null,
  requestedSlotIndex = null,
  requestedInvoiceUuid = null,
  skipManualPlaceholders = false,
  allowReplaceBlankStatusRequestedSlot = false,
} = {}) {
  const isConfTab = String(tabName || "Confirmed").trim().toLowerCase() !== "pipeline";
  const sortedPeriods = [...(retainerPeriods || [])].sort((a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0));
  const isMultiRowFixedRet = isConfTab && isFixedScheduleRetainerEntity(job, seriesRecord) && sortedPeriods.length > 0;

  const invAmt = parseMoney_(incomingInvoice?.amount);
  const isCreditNoteInv = invAmt < -0.005 || Boolean(incomingInvoice?.isCreditNote);
  const allocRefVariants = isCreditNoteInv
    ? buildAllocatedInvoiceRefVariants(incomingInvoice?.allocatedInvoiceNumbers || [])
    : new Set();
  const allocIdSet = new Set(
    isCreditNoteInv && Array.isArray(incomingInvoice?.allocatedInvoiceIds)
      ? incomingInvoice.allocatedInvoiceIds.map((x) => String(x || "").trim()).filter(Boolean)
      : []
  );
  const invRefClean = normalizeStr_(incomingInvoice?.invoiceNo || incomingInvoice?.ref || incomingInvoice?.invoice_ref).toLowerCase();
  const isIncomingPlaceholder =
    isAutoInvoicePlaceholderRef(invRefClean) || normalizeStr_(incomingInvoice?.status).toLowerCase() === "placeholder";
  const invTol = Math.max(5.001, Math.abs(invAmt) * 0.01 + 0.001);

  const toYmNum_ = (v) => {
    const d = v ? parseSheetDate(v) : null;
    return d ? d.getFullYear() * 12 + d.getMonth() : null;
  };
  const incomingYm = toYmNum_(incomingInvoice?.date || incomingInvoice?.sentDate || incomingInvoice?.send_date);

  if (requestedInvoiceUuid) {
    const byId = (invoices || []).findIndex((i) => i.id === requestedInvoiceUuid);
    if (byId >= 0) return { action: "update", matchedIndex: byId, item: invoices[byId] };
  }

  if (!isIncomingPlaceholder && invRefClean) {
    const byRef = (invoices || []).findIndex(
      (i) => normalizeStr_(i.invoice_ref).toLowerCase() === invRefClean
    );
    if (byRef >= 0) return { action: "update", matchedIndex: byRef, item: invoices[byRef] };
  }

  const allocatedRowOffsets = new Set();
  const allocatedPeriodIds = new Set();
  if (isCreditNoteInv && (allocRefVariants.size > 0 || allocIdSet.size > 0)) {
    for (const inv of invoices || []) {
      const refStr = normalizeStr_(inv?.invoice_ref);
      const acctId = String(inv?.accounting_invoice_id || "").trim();
      const hitRef = refStr && matchesAllocatedInvoiceRef(refStr, allocRefVariants);
      const hitId = acctId && allocIdSet.has(acctId);
      if (hitRef || hitId) {
        const ro = Number(inv?.row_offset ?? 0) || 0;
        if (!isMultiRowFixedRet || ro >= 1) {
          allocatedRowOffsets.add(ro);
          if (inv?.retainer_period_id) allocatedPeriodIds.add(inv.retainer_period_id);
        }
      }
    }
  }

  const candidates = (invoices || []).map((inv, idx) => {
    const cls = classifyInvoiceEntityTier(inv, isConfTab);
    const rOff = Number(inv.row_offset ?? 0) || 0;
    const sIdx = Number(inv.slot_index ?? 0) || 0;
    const rowYm = toYmNum_(inv.send_date);
    const monthMatches = incomingYm !== null && rowYm !== null && rowYm === incomingYm;
    const isManual = !cls.ref && !cls.isAuto && (Math.abs(cls.amt) >= 0.005 || Math.abs(cls.rech) >= 0.005);
    const allocatedInvoiceMatch =
      isCreditNoteInv &&
      (allocatedRowOffsets.has(rOff) || (inv?.retainer_period_id && allocatedPeriodIds.has(inv.retainer_period_id)));
    return {
      idx,
      inv,
      rOff,
      sIdx,
      amt: cls.amt,
      st: cls.st,
      isEmpty: cls.isEmpty,
      isAuto: cls.isAuto,
      isManual,
      isReal: cls.isReal,
      monthMatches,
      allocatedInvoiceMatch: Boolean(allocatedInvoiceMatch),
      amtDiff: Math.abs(cls.amt - invAmt),
      isRequested:
        requestedRowOffset !== null &&
        requestedSlotIndex !== null &&
        rOff === Number(requestedRowOffset) &&
        sIdx === Number(requestedSlotIndex),
      allowedForRet: !isMultiRowFixedRet || rOff >= 1,
    };
  });

  if (isIncomingPlaceholder && requestedRowOffset !== null && requestedSlotIndex !== null) {
    const req = candidates.find((c) => c.isRequested && c.allowedForRet);
    if (req) return { action: "update", matchedIndex: req.idx, item: req.inv };
  }

  if (preferRequestedIfValid) {
    const req = candidates.find((c) => c.isRequested && c.allowedForRet);
    if (req && (!req.isReal || (allowReplaceBlankStatusRequestedSlot && !req.st && !req.isAuto))) {
      return { action: "update", matchedIndex: req.idx, item: req.inv };
    }
  }

  const eligible = candidates.filter((c) => c.allowedForRet && (!isMultiRowFixedRet || isCreditNoteInv || c.sIdx === 0));
  const sortCands = (byAmt) => (a, b) => {
    if (a.isRequested !== b.isRequested) return a.isRequested ? -1 : 1;
    if (isCreditNoteInv && a.allocatedInvoiceMatch !== b.allocatedInvoiceMatch) {
      return a.allocatedInvoiceMatch ? -1 : 1;
    }
    if (isMultiRowFixedRet && incomingYm !== null && a.monthMatches !== b.monthMatches) {
      return a.monthMatches ? -1 : 1;
    }
    if (byAmt && a.amtDiff !== b.amtDiff) return a.amtDiff - b.amtDiff;
    return a.rOff - b.rOff || a.sIdx - b.sIdx || a.idx - b.idx;
  };

  const pickFrom_ = (pool) => {
    if (isCreditNoteInv) {
      const pEmpty = pool.filter((c) => c.isEmpty).sort(sortCands(false));
      if (pEmpty.length > 0) return pEmpty[0];
      return null;
    }
    if (!skipManualPlaceholders) {
      const p1 = pool.filter((c) => c.isManual && c.amtDiff <= invTol).sort(sortCands(true));
      if (p1.length > 0) return p1[0];
    }
    const p2 = pool.filter((c) => c.isAuto).sort(sortCands(false));
    if (p2.length > 0) return p2[0];
    if (!skipManualPlaceholders) {
      const p3 = pool.filter((c) => c.isManual).sort(sortCands(true));
      if (p3.length > 0) return p3[0];
    }
    const p4 = pool.filter((c) => c.isEmpty).sort(sortCands(false));
    if (p4.length > 0) return p4[0];
    return null;
  };

  const chosen =
    (isMultiRowFixedRet && isCreditNoteInv && (allocatedRowOffsets.size > 0 || allocatedPeriodIds.size > 0)
      ? pickFrom_(eligible.filter((c) => c.allocatedInvoiceMatch))
      : null) ||
    (isMultiRowFixedRet && incomingYm !== null ? pickFrom_(eligible.filter((c) => c.monthMatches)) : null) ||
    pickFrom_(eligible);
  if (chosen) {
    return { action: "update", matchedIndex: chosen.idx, item: chosen.inv };
  }

  // On multi-row Fixed Retainers, append to allocated-invoice period (for credit notes), then matching-month period, else last period
  let targetPeriodId = null;
  if (isMultiRowFixedRet && sortedPeriods.length > 0) {
    const allocatedPeriod =
      isCreditNoteInv && (allocatedPeriodIds.size > 0 || allocatedRowOffsets.size > 0)
        ? sortedPeriods.find((p, pIdx) => {
            if (allocatedPeriodIds.has(p.id)) return true;
            const pOff = Number(p?.metadata?.sourceRowOffset) || pIdx + 1;
            return allocatedRowOffsets.has(pOff);
          })
        : null;
    const matchedPeriod = allocatedPeriod || sortedPeriods.find((p, pIdx) => {
      const pInv = (invoices || []).find((i) => i.retainer_period_id === p.id || (!i.retainer_period_id && Number(i.row_offset) === pIdx + 1));
      const pYm = toYmNum_(pInv?.send_date);
      return incomingYm !== null && pYm === incomingYm;
    });
    targetPeriodId = matchedPeriod?.id || sortedPeriods[sortedPeriods.length - 1]?.id || null;
  }

  return { action: "insert", matchedIndex: -1, item: null, retainerPeriodId: targetPeriodId };
}

/**
 * Pure-entity port of `resolveLiveExpenseSlot_`.
 */
export function resolveTargetExpenseEntitySlot({
  job = /** @type {any} */ ({}),
  retainerPeriods = [],
  seriesRecord = null,
  invoices = [],
  expenses = [],
  incomingExpense = /** @type {any} */ ({}),
  preferRequestedIfValid = false,
  requestedRowOffset = null,
  requestedSlotIndex = null,
  requestedExpenseUuid = null,
} = {}) {
  const sortedPeriods = [...(retainerPeriods || [])].sort((a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0));
  const isMultiRowFixedRet = isFixedScheduleRetainerEntity(job, seriesRecord) && sortedPeriods.length > 0;

  const expAmt = parseMoney_(incomingExpense?.amount);
  const expIdClean = normalizeStr_(incomingExpense?.appId || incomingExpense?.transactionId || incomingExpense?.external_app_id);
  const expDescClean = normalizeStr_(incomingExpense?.description || incomingExpense?.contactName).toLowerCase();
  const isIncomingPlaceholder =
    isAutoExpensePlaceholderId(expIdClean) ||
    expDescClean.startsWith("placeholder") ||
    normalizeStr_(incomingExpense?.status).toLowerCase() === "placeholder";

  const toYmNum_ = (v) => {
    const d = v ? parseSheetDate(v) : null;
    return d ? d.getFullYear() * 12 + d.getMonth() : null;
  };
  const incomingYm = toYmNum_(incomingExpense?.date || incomingExpense?.recDate || incomingExpense?.received_date);

  if (requestedExpenseUuid) {
    const byId = (expenses || []).findIndex((e) => e.id === requestedExpenseUuid);
    if (byId >= 0) return { action: "update", matchedIndex: byId, item: expenses[byId] };
  }
  if (!isIncomingPlaceholder && expIdClean) {
    const byExtId = (expenses || []).findIndex((e) => normalizeStr_(e.external_app_id) === expIdClean);
    if (byExtId >= 0) return { action: "update", matchedIndex: byExtId, item: expenses[byExtId] };
  }

  const periodSendYmById = new Map();
  for (let pIdx = 0; pIdx < sortedPeriods.length; pIdx++) {
    const p = sortedPeriods[pIdx];
    const pInv = (invoices || []).find(
      (i) => i.retainer_period_id === p.id || (!i.retainer_period_id && Number(i.row_offset) === pIdx + 1)
    );
    const ymDate = pInv?.send_date || (p.period_ym ? `${p.period_ym}-01` : p.start_date);
    const ymNum = toYmNum_(ymDate);
    if (ymNum != null && Number.isFinite(ymNum)) periodSendYmById.set(p.id, ymNum);
  }

  const candidates = (expenses || []).map((exp, idx) => {
    const cls = classifyExpenseEntityTier(exp);
    const rOff = Number(exp.row_offset ?? 0) || 0;
    const sIdx = Number(exp.slot_index ?? 0) || 0;
    const isManual = !cls.id && !cls.isAuto && Math.abs(cls.amt) >= 0.005;
    const rawPeriodYm = exp.retainer_period_id ? periodSendYmById.get(exp.retainer_period_id) : null;
    const rowYm = rawPeriodYm != null && Number.isFinite(rawPeriodYm) ? rawPeriodYm : toYmNum_(exp.received_date);
    const monthMatches = incomingYm !== null && rowYm !== null && Number.isFinite(rowYm) && rowYm === incomingYm;
    const monthDist = incomingYm !== null && rowYm !== null && Number.isFinite(rowYm) ? Math.abs(rowYm - incomingYm) : Infinity;
    const descMatches = Boolean(cls.desc && expDescClean && (cls.desc.toLowerCase().includes(expDescClean) || expDescClean.includes(cls.desc.toLowerCase())));
    return {
      idx,
      exp,
      rOff,
      sIdx,
      amt: cls.amt,
      isEmpty: cls.isEmpty,
      isAuto: cls.isAuto,
      isManual,
      isRealOccupied: Boolean(cls.id && !cls.isAuto),
      descMatches,
      monthMatches,
      monthDist,
      amtDiff: Math.abs(cls.amt - expAmt),
      isRequested:
        requestedRowOffset !== null &&
        requestedSlotIndex !== null &&
        rOff === Number(requestedRowOffset) &&
        sIdx === Number(requestedSlotIndex),
      allowedForRet: !isMultiRowFixedRet || Boolean(exp.retainer_period_id) || rOff >= 1,
    };
  });

  if (isIncomingPlaceholder && requestedRowOffset !== null && requestedSlotIndex !== null) {
    const req = candidates.find((c) => c.isRequested && c.allowedForRet);
    if (req) return { action: "update", matchedIndex: req.idx, item: req.exp };
  }

  if (preferRequestedIfValid) {
    const req = candidates.find((c) => c.isRequested && c.allowedForRet);
    if (req && !req.isRealOccupied) {
      return { action: "update", matchedIndex: req.idx, item: req.exp };
    }
  }

  const eligible = candidates.filter((c) => c.allowedForRet);
  const sortCands = (byAmt, checkDesc) => (a, b) => {
    if (checkDesc && a.descMatches !== b.descMatches) return a.descMatches ? -1 : 1;
    if (a.isRequested !== b.isRequested) return a.isRequested ? -1 : 1;
    if (isMultiRowFixedRet && incomingYm !== null) {
      if (a.monthMatches !== b.monthMatches) return a.monthMatches ? -1 : 1;
      if (a.monthDist !== b.monthDist) return a.monthDist - b.monthDist;
    }
    if (byAmt && a.amtDiff !== b.amtDiff) return a.amtDiff - b.amtDiff;
    return a.rOff - b.rOff || a.sIdx - b.sIdx || a.idx - b.idx;
  };

  const pickFrom_ = (pool) => {
    const p1 = pool.filter((c) => c.isManual && c.amtDiff <= 5.001).sort(sortCands(true, true));
    if (p1.length > 0) return p1[0];
    const p2 = pool.filter((c) => c.isAuto).sort(sortCands(false, false));
    if (p2.length > 0) return p2[0];
    const p3 = pool.filter((c) => c.isManual).sort(sortCands(true, false));
    if (p3.length > 0) return p3[0];
    const p4 = pool.filter((c) => c.isEmpty).sort(sortCands(false, false));
    if (p4.length > 0) return p4[0];
    return null;
  };

  const chosen =
    (isMultiRowFixedRet && incomingYm !== null ? pickFrom_(eligible.filter((c) => c.monthMatches)) : null) ||
    pickFrom_(eligible);
  if (chosen) {
    return { action: "update", matchedIndex: chosen.idx, item: chosen.exp };
  }

  let targetPeriodId = null;
  if (isMultiRowFixedRet && sortedPeriods.length > 0) {
    let bestPeriod = null;
    let bestDist = Infinity;
    for (const p of sortedPeriods) {
      const pYm = periodSendYmById.get(p.id);
      if (pYm == null || !Number.isFinite(pYm)) continue;
      if (incomingYm !== null && pYm === incomingYm) {
        bestPeriod = p;
        break;
      }
      if (incomingYm !== null) {
        const d = Math.abs(pYm - incomingYm);
        if (d < bestDist) {
          bestDist = d;
          bestPeriod = p;
        }
      }
    }
    targetPeriodId = bestPeriod?.id || sortedPeriods[sortedPeriods.length - 1]?.id || null;
  }

  return { action: "insert", matchedIndex: -1, item: null, retainerPeriodId: targetPeriodId };
}

/**
 * Pure-entity port of `buildRetainerChildPlaceholderSlot`.
 */
export function buildRetainerPeriodPlaceholderInvoice({
  clientId = null,
  clientName = "",
  job = /** @type {any} */ ({}),
  period = null,
  previousSendDate = "",
  defaultDaysToPay = 30,
  slotOrder = 0,
  amount = null,
  invoiceRef = "",
  intervalMonths = 1,
  preserveBlankRef = false,
} = {}) {
  const revAmt =
    amount !== null && amount !== undefined && amount !== ""
      ? round2_(parseMoney_(amount))
      : round2_(parseMoney_(job?.revenue));
  const metaOff = Number(period?.metadata?.sourceRowOffset);
  const rowOffset = Number.isInteger(metaOff) && metaOff >= 1 ? metaOff : (period ? (Number(period.period_index) || 0) + 1 : 1);
  const cleanRef = normalizeStr_(invoiceRef);
  const resolvedRef =
    cleanRef || preserveBlankRef
      ? cleanRef
      : generateRetainerPlaceholderInvoiceRef({
          sendDate: previousSendDate,
          periodYm: period?.period_ym || "",
          intervalMonths,
        });
  const inv = {
    id: crypto.randomUUID(),
    client_id: clientId || job.client_id || null,
    client_name: clientName || job.client_name || "",
    job_id: job.id || null,
    retainer_period_id: period?.id || null,
    accounting_invoice_id: null,
    slot_order: slotOrder,
    row_offset: rowOffset,
    slot_index: 0,
    amount: revAmt,
    invoice_ref: resolvedRef,
    send_date: normalizeStr_(previousSendDate),
    days_to_pay: Number.isFinite(Number(defaultDaysToPay)) ? Number(defaultDaysToPay) : 30,
    status: "",
    of_which_recharged: 0,
    cost_month: "",
    description: "",
    is_placeholder: true,
    raw_cells: [],
    custom_formulas: {},
    field_formulas: {},
    semantic_formulas: {},
    cell_notes: {},
    field_notes: {},
  };
  inv.raw_cells = buildCompatRawCellsForInvoice(inv, true);
  return inv;
}

export function cloneJobItemsDomainState_({ job, invoices = [], expenses = [], retainerPeriods = [] }) {
  return {
    job: {
      ...job,
      raw_scalars: safeCloneJsonObj_(job?.raw_scalars),
      custom_formulas: safeCloneJsonObj_(job?.custom_formulas),
      field_formulas: safeCloneJsonObj_(job?.field_formulas),
      semantic_formulas: safeCloneJsonObj_(job?.semantic_formulas),
      extra_fields: safeCloneJsonObj_(job?.extra_fields),
      cell_notes: safeCloneJsonObj_(job?.cell_notes),
      field_notes: safeCloneJsonObj_(job?.field_notes),
    },
    invoices: (invoices || []).map((i) => ({
      ...i,
      raw_cells: Array.isArray(i?.raw_cells) ? [...i.raw_cells] : [],
      custom_formulas: safeCloneJsonObj_(i?.custom_formulas),
      field_formulas: safeCloneJsonObj_(i?.field_formulas),
      semantic_formulas: safeCloneJsonObj_(i?.semantic_formulas),
      cell_notes: safeCloneJsonObj_(i?.cell_notes),
      field_notes: safeCloneJsonObj_(i?.field_notes),
    })),
    expenses: (expenses || []).map((e) => ({
      ...e,
      raw_cells: Array.isArray(e?.raw_cells) ? [...e.raw_cells] : [],
      custom_formulas: safeCloneJsonObj_(e?.custom_formulas),
      field_formulas: safeCloneJsonObj_(e?.field_formulas),
      semantic_formulas: safeCloneJsonObj_(e?.semantic_formulas),
      cell_notes: safeCloneJsonObj_(e?.cell_notes),
      field_notes: safeCloneJsonObj_(e?.field_notes),
    })),
    retainerPeriods: (retainerPeriods || []).map((p) => ({
      ...p,
      field_formulas: safeCloneJsonObj_(p?.field_formulas),
      semantic_formulas: safeCloneJsonObj_(p?.semantic_formulas),
      metadata: safeCloneJsonObj_(p?.metadata),
    })),
  };
}
