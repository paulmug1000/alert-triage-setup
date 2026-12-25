/**
 * Shared pure Option 1A / 3B commission expense folding helpers.
 * Strictly zero server-only imports so both services and React components can share one source of truth.
 */

import {
  isCommissionPhasingExpenseLabel,
  isCommissionPhasingOutgoingRow,
  isEmployeeCommissionExpenseLabel,
  isEmployeeCommissionOutgoingRow,
} from "./outgoingFyVisibilityHelpers.js";
import { isExternalCommissionExpenseCategoryName } from "./budgetCalcHelper.js";

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const EPS = 0.005;

export function normCommissionExpenseCategory(name) {
  return String(name || "")
    .replace(/^\d+\s*[-–]\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function hasNonZeroVector(arr = [], eps = EPS) {
  return Array.isArray(arr) && arr.some((v) => Math.abs(Number(v) || 0) >= eps);
}

export function sumVector(arr = []) {
  return round2((Array.isArray(arr) ? arr : []).reduce((s, v) => s + (Number(v) || 0), 0));
}

export function isCommissionPhasingItem(item) {
  if (!item || typeof item !== "object") return false;
  if (item.isCommissionPhasingRow) return true;
  return isCommissionPhasingOutgoingRow(item);
}

export function isEmployeeCommissionItem(item) {
  if (!item || typeof item !== "object") return false;
  if (item.isEmployeeCommissionRow) return true;
  return isEmployeeCommissionOutgoingRow(item);
}

function isSpecialNonCommissionSystemRow(item) {
  if (!item || typeof item !== "object") return false;
  const rn = Number(item.rowNumber ?? item.sheetRow ?? item.sheet_row_num);
  if (rn === 225 || rn === 226) return true;
  const nm = normCommissionExpenseCategory(item.name ?? item.category ?? item.label ?? "");
  if (!nm) return false;
  if (nm === "recharged expenses (forecast)" || nm === "recharged expenses recovery") return true;
  if (nm.includes("depreciation")) return true;
  return false;
}

/**
 * Collects all target UUIDs / keys referenced by any Commission phasing row's `commissionPhasingByTarget`.
 */
export function collectPhasingTargetKeys(items = []) {
  const keys = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (!isCommissionPhasingItem(item)) continue;
    const map = item?.commissionPhasingByTarget || item?.raw_scalars?._commissionPhasingByTarget;
    if (!map || typeof map !== "object" || Array.isArray(map)) continue;
    for (const k of Object.keys(map)) {
      const clean = String(k || "").trim();
      if (clean) keys.add(clean);
    }
  }
  return keys;
}

/**
 * Classifies whether an expense item is an external commission target category
 * (Tier 1: phasing target UUID, Tier 2: configured item IDs, Tier 3: exclusive/projected flags,
 * Tier 4: commission category name regex or configured defaultExpenseCategory fallback).
 */
export function classifyExternalCommissionTargets(items = [], commissionsMeta = null, phasingTargetKeys = null) {
  const list = Array.isArray(items) ? items : [];
  const targetKeys = phasingTargetKeys instanceof Set ? phasingTargetKeys : collectPhasingTargetKeys(list);

  const configuredIds = new Set();
  if (commissionsMeta?.deliveryExpenseItemId) configuredIds.add(String(commissionsMeta.deliveryExpenseItemId));
  if (commissionsMeta?.nonDeliveryExpenseItemId) configuredIds.add(String(commissionsMeta.nonDeliveryExpenseItemId));
  for (const id of Array.isArray(commissionsMeta?.leadSourceOutgoingItemIds) ? commissionsMeta.leadSourceOutgoingItemIds : []) {
    if (id) configuredIds.add(String(id));
  }

  const tier123Indices = new Set();
  const tier4NameIndices = new Set();
  const defaultNorm = commissionsMeta?.enabled && commissionsMeta?.defaultExpenseCategory
    ? normCommissionExpenseCategory(commissionsMeta.defaultExpenseCategory)
    : "";

  list.forEach((item, idx) => {
    if (!item || typeof item !== "object") return;
    if (isCommissionPhasingItem(item) || isEmployeeCommissionItem(item) || isSpecialNonCommissionSystemRow(item)) {
      return;
    }
    const uuid = String(item.outgoingItemUuid || item.id || "").trim();
    const nm = String(item.name ?? item.category ?? item.label ?? "").trim();
    const nmNorm = normCommissionExpenseCategory(nm);

    const isTier1 = Boolean((uuid && targetKeys.has(uuid)) || (nmNorm && targetKeys.has(nmNorm)));
    const isTier2 = Boolean(uuid && configuredIds.has(uuid));
    const isTier3 = Boolean(item.commissionExclusiveRow || item.hasCommissionProjected);

    if (isTier1 || isTier2 || isTier3) {
      tier123Indices.add(idx);
      return;
    }
    if (isExternalCommissionExpenseCategoryName(nm)) {
      tier4NameIndices.add(idx);
    }
  });

  const matched = new Set([...tier123Indices, ...tier4NameIndices]);
  if (tier123Indices.size === 0 && defaultNorm) {
    list.forEach((item, idx) => {
      if (matched.has(idx) || !item || typeof item !== "object") return;
      if (isCommissionPhasingItem(item) || isEmployeeCommissionItem(item) || isSpecialNonCommissionSystemRow(item)) {
        return;
      }
      const nmNorm = normCommissionExpenseCategory(item.name ?? item.category ?? item.label ?? "");
      if (nmNorm && nmNorm === defaultNorm) {
        matched.add(idx);
      }
    });
  }

  return matched;
}

function splitProportionally(total, weights) {
  const n = weights.length;
  const out = new Array(n).fill(0);
  if (n === 0 || Math.abs(total) < EPS) return out;
  const wSum = weights.reduce((s, w) => s + Math.max(0, Number(w) || 0), 0);
  if (wSum <= 0) {
    out[0] = round2(total);
    return out;
  }
  let allocated = 0;
  let maxIdx = 0;
  let maxW = -1;
  for (let i = 0; i < n; i++) {
    const w = Math.max(0, Number(weights[i]) || 0);
    if (w > maxW) {
      maxW = w;
      maxIdx = i;
    }
    const share = round2((total * w) / wSum);
    out[i] = share;
    allocated = round2(allocated + share);
  }
  const rem = round2(total - allocated);
  if (Math.abs(rem) >= 0.005) {
    out[maxIdx] = round2(out[maxIdx] + rem);
  }
  return out;
}

/**
 * Attributes Commission phasing monthly vectors across external commission candidate items.
 */
export function attributePhasingToCandidates({
  extCandidates = [],
  phasingSources = [],
  periodCount = 12,
  periodYms = null,
  commissionsMeta = null,
} = {}) {
  const T = Math.max(1, Number(periodCount) || 1);
  const candidates = Array.isArray(extCandidates) ? extCandidates : [];
  const sources = Array.isArray(phasingSources) ? phasingSources : [];

  const totalPhasing = new Array(T).fill(0);
  const attributedByCandidate = candidates.map(() => new Array(T).fill(0));
  const unmatchedPhasing = new Array(T).fill(0);

  for (const src of sources) {
    const mv = Array.isArray(src?.monthly) ? src.monthly : [];
    for (let t = 0; t < T; t++) {
      totalPhasing[t] = round2(totalPhasing[t] + (Number(mv[t]) || 0));
    }
  }

  const preferredIds = new Set(
    [commissionsMeta?.deliveryExpenseItemId, commissionsMeta?.nonDeliveryExpenseItemId]
      .filter(Boolean)
      .map(String)
  );
  const preferredIndices = [];
  candidates.forEach((c, idx) => {
    const cid = String(c.outgoingItemUuid || c.id || "").trim();
    if (cid && preferredIds.has(cid)) preferredIndices.push(idx);
  });

  const windowAbsBaseline = candidates.map((c) =>
    (Array.isArray(c.baseline) ? c.baseline : []).reduce((s, v) => s + Math.abs(Number(v) || 0), 0)
  );

  for (let t = 0; t < T; t++) {
    const tot = round2(totalPhasing[t]);
    const ym = Array.isArray(periodYms) && typeof periodYms[t] === "string" ? periodYms[t].trim() : "";

    const explicitForCand = new Array(candidates.length).fill(0);
    let hasExplicit = false;
    if (ym && candidates.length > 0) {
      for (const src of sources) {
        const map = src?.phasingByTarget;
        if (!map || typeof map !== "object") continue;
        candidates.forEach((c, idx) => {
          const cid = String(c.outgoingItemUuid || c.id || "").trim();
          const nmNorm = normCommissionExpenseCategory(c.name || c.label || "");
          const entryMap = (cid && map[cid]) || (nmNorm && map[nmNorm]) || null;
          if (entryMap && typeof entryMap === "object" && Object.prototype.hasOwnProperty.call(entryMap, ym)) {
            const val = round2(Number(entryMap[ym]) || 0);
            if (Math.abs(val) >= EPS) {
              explicitForCand[idx] = round2(explicitForCand[idx] + val);
              hasExplicit = true;
            }
          }
        });
      }
    }

    const explicitSum = round2(explicitForCand.reduce((s, v) => s + v, 0));

    if (hasExplicit && Math.abs(explicitSum - tot) < EPS) {
      for (let i = 0; i < candidates.length; i++) {
        attributedByCandidate[i][t] = explicitForCand[i];
      }
      continue;
    }

    if (Math.abs(tot) < EPS) {
      continue;
    }

    if (candidates.length === 0) {
      unmatchedPhasing[t] = tot;
      continue;
    }

    if (candidates.length === 1) {
      attributedByCandidate[0][t] = tot;
      continue;
    }

    let residual = tot;
    if (hasExplicit && Math.abs(explicitSum) >= EPS && Math.sign(explicitSum) === Math.sign(tot)) {
      for (let i = 0; i < candidates.length; i++) {
        attributedByCandidate[i][t] = explicitForCand[i];
      }
      residual = round2(tot - explicitSum);
    }

    if (Math.abs(residual) < EPS) continue;

    if (preferredIndices.length === 1) {
      const pIdx = preferredIndices[0];
      attributedByCandidate[pIdx][t] = round2(attributedByCandidate[pIdx][t] + residual);
      continue;
    }

    const periodWeights = candidates.map((c) => Math.abs(Number(c.baseline?.[t]) || 0));
    if (periodWeights.some((w) => w >= EPS)) {
      const shares = splitProportionally(residual, periodWeights);
      for (let i = 0; i < candidates.length; i++) {
        attributedByCandidate[i][t] = round2(attributedByCandidate[i][t] + shares[i]);
      }
      continue;
    }

    if (windowAbsBaseline.some((w) => w >= EPS)) {
      const shares = splitProportionally(residual, windowAbsBaseline);
      for (let i = 0; i < candidates.length; i++) {
        attributedByCandidate[i][t] = round2(attributedByCandidate[i][t] + shares[i]);
      }
      continue;
    }

    attributedByCandidate[0][t] = round2(attributedByCandidate[0][t] + residual);
  }

  return {
    totalPhasing,
    attributedByCandidate,
    unmatchedPhasing,
  };
}

/**
 * Resolves Option 1A folding mode & grouped commission payload for a single delivery scope
 * (e.g. Delivery expenses, Non-delivery expenses, or Combined expenses).
 *
 * Modes returned:
 *   - "none": no active external commission categories, phasing, or employee commissions
 *   - "employee_only": only Employee commissions active -> Level 1 "Employee commissions"
 *   - "single_external": 1 active external category + optional phasing -> Level 1 keeps category name
 *   - "unified_commissions": both external & employee active (or >=2 external with phasing, or unmatched phasing)
 *       -> Level 1 "Commissions", expanding to external category(ies), Employee commissions, Commission phasing
 */
export function foldCommissionExpenseScope({
  items = [],
  periodCount = 12,
  periodYms = null,
  commissionsMeta = null,
  getMonthlyBaseline = (item) => item?.monthlyValues || [],
  getPhasingByTarget = (item) => item?.commissionPhasingByTarget || item?.raw_scalars?._commissionPhasingByTarget || null,
  hasItemTransactions = (item) => Boolean(item?.hasTransactions || (Array.isArray(item?.transactions) && item.transactions.length > 0)),
} = {}) {
  const T = Math.max(1, Number(periodCount) || 1);
  const list = Array.isArray(items) ? items : [];

  const phasingTargetKeys = collectPhasingTargetKeys(list);
  const extTargetIndices = classifyExternalCommissionTargets(list, commissionsMeta, phasingTargetKeys);

  const regularItems = [];
  const extCandidates = [];
  const phasingSources = [];
  const empCommMonthly = new Array(T).fill(0);
  const empSourceItems = [];

  list.forEach((item, idx) => {
    if (!item || typeof item !== "object") return;
    const rawVec = Array.from({ length: T }, (_, t) => round2(Number(getMonthlyBaseline(item)?.[t]) || 0));

    if (isCommissionPhasingItem(item)) {
      phasingSources.push({
        item,
        monthly: rawVec,
        phasingByTarget: getPhasingByTarget(item),
      });
      return;
    }

    if (isEmployeeCommissionItem(item)) {
      for (let t = 0; t < T; t++) {
        empCommMonthly[t] = round2(empCommMonthly[t] + rawVec[t]);
      }
      empSourceItems.push(item);
      return;
    }

    if (extTargetIndices.has(idx)) {
      extCandidates.push({
        item,
        idx,
        outgoingItemUuid: item.outgoingItemUuid || item.id || null,
        name: String(item.name ?? item.category ?? item.label ?? "").trim() || "Commissions",
        baseline: rawVec,
        hasTransactions: Boolean(hasItemTransactions(item)),
      });
      return;
    }

    regularItems.push({
      item,
      monthly: rawVec,
    });
  });

  const { totalPhasing, attributedByCandidate, unmatchedPhasing } = attributePhasingToCandidates({
    extCandidates,
    phasingSources,
    periodCount: T,
    periodYms,
    commissionsMeta,
  });

  const activeExt = [];
  const inactiveExt = [];
  extCandidates.forEach((cand, cIdx) => {
    const attrPhasing = attributedByCandidate[cIdx] || new Array(T).fill(0);
    const netValues = Array.from({ length: T }, (_, t) => round2(cand.baseline[t] + attrPhasing[t]));
    const isActive =
      hasNonZeroVector(cand.baseline) ||
      hasNonZeroVector(attrPhasing) ||
      cand.hasTransactions;
    const enriched = {
      ...cand,
      attributedPhasing: attrPhasing,
      netValues,
      hasPhasing: hasNonZeroVector(attrPhasing),
    };
    if (isActive) activeExt.push(enriched);
    else inactiveExt.push(enriched);
  });

  const hasEmpActivity = hasNonZeroVector(empCommMonthly);
  const hasUnmatchedPhasing = hasNonZeroVector(unmatchedPhasing);
  const hasPhasingTotal = hasNonZeroVector(totalPhasing);
  const hasExtActivity = activeExt.length > 0 || hasUnmatchedPhasing;

  let mode = "none";
  if (hasExtActivity || hasEmpActivity) {
    if (!hasExtActivity && hasEmpActivity) {
      mode = "employee_only";
    } else if (!hasEmpActivity && activeExt.length === 1 && !hasUnmatchedPhasing) {
      mode = "single_external";
    } else if (
      (hasEmpActivity && hasExtActivity) ||
      (activeExt.length >= 2 && hasPhasingTotal) ||
      (!hasEmpActivity && activeExt.length === 0 && hasUnmatchedPhasing)
    ) {
      mode = "unified_commissions";
    } else {
      // >=2 active external categories with zero phasing -> keep each category distinct (no artificial wrapping)
      mode = "multi_external_unphased";
    }
  }

  let unifiedNetValues = null;
  if (mode === "unified_commissions") {
    unifiedNetValues = new Array(T).fill(0);
    for (let t = 0; t < T; t++) {
      let sumExtBase = 0;
      for (const ext of activeExt) sumExtBase += ext.baseline[t] || 0;
      unifiedNetValues[t] = round2(sumExtBase + (totalPhasing[t] || 0) + (empCommMonthly[t] || 0));
    }
  }

  return {
    mode,
    regularItems,
    inactiveExt,
    activeExt,
    empCommMonthly,
    empSourceItems,
    totalPhasing,
    unmatchedPhasing,
    phasingSources,
    unifiedNetValues,
    hasEmpActivity,
    hasPhasingTotal,
  };
}

export function resolveUnifiedExternalChildLabel(rawName) {
  const clean = String(rawName || "").trim();
  const norm = normCommissionExpenseCategory(clean);
  if (!norm || norm === "commission" || norm === "commissions") {
    return "External commissions";
  }
  return clean;
}

export function isAnySystemCommissionCategoryName(name) {
  return isCommissionPhasingExpenseLabel(name) || isEmployeeCommissionExpenseLabel(name);
}

export const COMMISSION_PHASING_TOOLTIP = "Adjustments to align commission with recognised revenue";

const LEGAL_OR_JURISDICTION_RE =
  /^(?:uk|u\.k\.|us|u\.s\.|usa|eu|europe|ireland|scotland|ni|gb|au|aus|nz|ca|can|ltd|limited|inc|plc|llc|llp|holdings|group|global|international)$/i;

/**
 * Identifies synthetic/system breakdown labels that must never be split as
 * "Supplier (Description)" and must always sort after regular A-Z items.
 */
export function isSystemExpenseBreakdownLabel(rawLabel) {
  const s = String(rawLabel || "").trim();
  if (!s) return false;
  if (
    /^(?:journal\s*\/\s*adjustment|depreciation|recharged expenses|commission phasing|scenario\b|manual\b|other\s*\/\s*manual|other phasing|forecast\s*\/\s*unallocated|billed\s*\/\s*forecast|rounding adjustment)/i.test(
      s
    )
  ) {
    return true;
  }
  if (/\(from (?:p&l|confirmed jobs|commissions)\)$/i.test(s)) return true;
  if (/\(contra recovery\)$/i.test(s)) return true;
  return false;
}

/**
 * Splits Xero/QuickBooks expense descriptions formatted as "Supplier (Line description)"
 * into the base supplier name and inner description, preserving nested parentheses
 * (e.g. "(Ref: ELE-I002)"), legal suffixes (e.g. "Bodywise (UK) Ltd"), and system labels.
 */
export function splitAccountingSupplierAndDesc(rawSupplier) {
  const s = String(rawSupplier || "").trim();
  if (!s) {
    return { supplier: "Unspecified supplier", lineDesc: "", isSystemSupplier: false };
  }
  if (isSystemExpenseBreakdownLabel(s)) {
    return { supplier: s, lineDesc: "", isSystemSupplier: true };
  }
  if (s.endsWith(")")) {
    let depth = 0;
    let openIdx = -1;
    for (let i = s.length - 1; i >= 0; i--) {
      const ch = s[i];
      if (ch === ")") {
        depth += 1;
      } else if (ch === "(") {
        depth -= 1;
        if (depth === 0) {
          openIdx = i;
          break;
        }
      }
    }
    if (openIdx > 0 && /\s/.test(s[openIdx - 1])) {
      const candidateSupplier = s.slice(0, openIdx).trim();
      const candidateDesc = s.slice(openIdx + 1, s.length - 1).trim();
      if (candidateSupplier && candidateDesc && !LEGAL_OR_JURISDICTION_RE.test(candidateDesc)) {
        return {
          supplier: candidateSupplier,
          lineDesc: /^no desc$/i.test(candidateDesc) ? "" : candidateDesc,
          isSystemSupplier: false,
        };
      }
    }
  }
  return { supplier: s, lineDesc: "", isSystemSupplier: false };
}

/**
 * Alphabetical comparator (case-insensitive, numeric-aware) keeping system/adjustment
 * lines anchored at the bottom and "Unassigned"/"Unspecified supplier" after named A-Z items.
 */
export function compareBreakdownLabelsAlphaWithSystemLast(
  aLabel,
  bLabel,
  { aIsSystem = false, bIsSystem = false } = {}
) {
  const aSys = Boolean(aIsSystem || isSystemExpenseBreakdownLabel(aLabel));
  const bSys = Boolean(bIsSystem || isSystemExpenseBreakdownLabel(bLabel));
  if (aSys !== bSys) return aSys ? 1 : -1;

  const aNorm = String(aLabel || "").trim().toLowerCase();
  const bNorm = String(bLabel || "").trim().toLowerCase();
  const aUn = aNorm === "unassigned" || aNorm === "unspecified supplier";
  const bUn = bNorm === "unassigned" || bNorm === "unspecified supplier";
  if (aUn !== bUn) return aUn ? 1 : -1;

  return String(aLabel || "").localeCompare(String(bLabel || ""), undefined, {
    sensitivity: "base",
    numeric: true,
  });
}

const DEFAULT_FMT_AMT = (n) => {
  const num = round2(Number(n) || 0);
  const abs = Math.abs(num);
  const formatted = Math.round(abs).toLocaleString("en-GB");
  return num < -0.004 ? `-£${formatted}` : `£${formatted}`;
};

function bucketShareForDelFrac(delFrac, { isDel = true, includeAll = false } = {}) {
  if (includeAll) return 1;
  const f = Math.max(0, Math.min(1, Number.isFinite(Number(delFrac)) ? Number(delFrac) : 1));
  return isDel ? f : 1 - f;
}

/**
 * Redacts employee commission job entries and restricted person names from
 * `outgoings.commissionExpenseDetails` without mutating the cached object.
 */
export function redactCommissionExpenseDetailsForRestrictedUser(details, isRestrictedNameFn = null) {
  if (!details || typeof details !== "object") return null;
  const cloned = JSON.parse(JSON.stringify(details));
  cloned.employeeJobEntries = [];
  cloned.restricted = true;
  if (typeof isRestrictedNameFn === "function") {
    const isBlocked = (entry) => Boolean(isRestrictedNameFn(entry?.payee) || isRestrictedNameFn(entry?.jobLabel));
    if (cloned.openPayoutsByTargetYm && typeof cloned.openPayoutsByTargetYm === "object") {
      const nextOpen = {};
      for (const [tid, ymMap] of Object.entries(cloned.openPayoutsByTargetYm)) {
        if (!ymMap || typeof ymMap !== "object") continue;
        const cleanYmMap = {};
        for (const [ym, arr] of Object.entries(ymMap)) {
          if (!Array.isArray(arr)) continue;
          const filtered = arr.filter((e) => e && !isBlocked(e));
          if (filtered.length > 0) cleanYmMap[ym] = filtered;
        }
        if (Object.keys(cleanYmMap).length > 0) nextOpen[tid] = cleanYmMap;
      }
      cloned.openPayoutsByTargetYm = nextOpen;
    }
    if (Array.isArray(cloned.jobLedger)) {
      cloned.jobLedger = cloned.jobLedger.filter((e) => e && !isBlocked(e));
    }
  }
  return cloned;
}

export function formatCommissionPhasingDetail({
  recognised = 0,
  baseline = 0,
  spanLabel = "",
  formatAmt = DEFAULT_FMT_AMT,
} = {}) {
  const fmt = typeof formatAmt === "function" ? formatAmt : DEFAULT_FMT_AMT;
  const baseText = `Recognised ${fmt(recognised)} vs ${fmt(baseline)} billed/forecast`;
  const cleanSpan = String(spanLabel || "").trim();
  return cleanSpan ? `${baseText} · ${cleanSpan}` : baseText;
}

export function formatCommissionRecognisedDetail({
  baseline = 0,
  phasing = 0,
  spanLabel = "",
  formatAmt = DEFAULT_FMT_AMT,
} = {}) {
  const fmt = typeof formatAmt === "function" ? formatAmt : DEFAULT_FMT_AMT;
  const cleanSpan = String(spanLabel || "").trim();
  const baseNum = round2(Number(baseline) || 0);
  const phNum = round2(Number(phasing) || 0);
  if (Math.abs(phNum) >= EPS) {
    const sign = phNum >= 0 ? "+" : "−";
    const bridgeText = `${fmt(baseNum)} billed/forecast ${sign} ${fmt(Math.abs(phNum))} phasing`;
    return cleanSpan ? `${cleanSpan} · ${bridgeText}` : bridgeText;
  }
  const simpleText = `${fmt(baseNum)} billed/forecast`;
  return cleanSpan ? `${cleanSpan} · ${simpleText}` : simpleText;
}

function resolveMatchingTargetIds(commDetails, { itemId = null, categoryName = "" } = {}) {
  const ids = new Set();
  const metaMap = commDetails?.targetItemMeta && typeof commDetails.targetItemMeta === "object"
    ? commDetails.targetItemMeta
    : {};
  const cleanId = String(itemId || "").trim();
  if (cleanId && Object.prototype.hasOwnProperty.call(metaMap, cleanId)) {
    ids.add(cleanId);
    return ids;
  }
  if (cleanId && commDetails?.openPayoutsByTargetYm?.[cleanId]) {
    ids.add(cleanId);
    return ids;
  }
  const targetNorm = normCommissionExpenseCategory(categoryName);
  if (targetNorm) {
    for (const [tid, meta] of Object.entries(metaMap)) {
      if (normCommissionExpenseCategory(meta?.name || "") === targetNorm) {
        ids.add(tid);
      }
    }
  }
  return ids;
}

/**
 * Looks up open-month commission payouts attributable to a specific target expense item and YYYY-MM month.
 */
export function resolveOpenCommissionPayoutsForTargetYm(
  commDetails,
  { itemId = null, categoryName = "", ym = "", isDel = true, includeAll = false } = {}
) {
  if (!commDetails || typeof commDetails !== "object" || !ym) return [];
  const cleanYm = String(ym).trim();
  if (!/^\d{4}-\d{2}$/.test(cleanYm)) return [];
  const openMap = commDetails.openPayoutsByTargetYm;
  if (!openMap || typeof openMap !== "object") return [];
  const metaMap = commDetails.targetItemMeta && typeof commDetails.targetItemMeta === "object"
    ? commDetails.targetItemMeta
    : {};

  const matchedIds = resolveMatchingTargetIds(commDetails, { itemId, categoryName });
  if (matchedIds.size === 0) return [];

  const out = [];
  for (const tid of matchedIds) {
    const arr = openMap[tid]?.[cleanYm];
    if (!Array.isArray(arr) || arr.length === 0) continue;
    const share = bucketShareForDelFrac(metaMap[tid]?.delFrac ?? 1, { isDel, includeAll });
    if (share <= 0.0001) continue;
    for (const entry of arr) {
      if (!entry) continue;
      const amt = round2((Number(entry.amount) || 0) * share);
      if (Math.abs(amt) < EPS) continue;
      out.push({
        ...entry,
        amount: amt,
      });
    }
  }
  return out;
}

/**
 * Resolves per-job recognised/baseline/phasing monthly series across `periodYms`
 * for the external commission target items in a delivery bucket.
 */
export function resolveCommissionJobSeriesForScope(
  commDetails,
  { targetItems = [], periodYms = [], isDel = true, includeAll = false, includeLegacyContractorEntries = true } = {}
) {
  if (!commDetails || typeof commDetails !== "object" || !Array.isArray(commDetails.jobLedger)) {
    return [];
  }
  const T = Array.isArray(periodYms) ? periodYms.length : 0;
  if (T === 0) return [];

  const matchedTargetIds = new Set();
  for (const ti of Array.isArray(targetItems) ? targetItems : []) {
    const ids = resolveMatchingTargetIds(commDetails, {
      itemId: ti?.outgoingItemUuid || ti?.id || null,
      categoryName: ti?.name || ti?.category || "",
    });
    for (const tid of ids) matchedTargetIds.add(tid);
  }

  const out = [];
  for (const entry of commDetails.jobLedger) {
    if (!entry || typeof entry !== "object") continue;
    const isMatchedExp = matchedTargetIds.has(String(entry.targetItemId || ""));
    const isLegacyBucketMatch = Boolean(includeLegacyContractorEntries && !entry.isExpenseRow);
    if (!isMatchedExp && !isLegacyBucketMatch) continue;

    const share = bucketShareForDelFrac(entry.delFrac ?? 1, { isDel, includeAll });
    if (share <= 0.0001) continue;

    const monthlyRecognised = new Array(T).fill(0);
    const monthlyBaseline = new Array(T).fill(0);
    const monthlyPhasing = new Array(T).fill(0);
    let anyActive = false;

    for (let t = 0; t < T; t++) {
      const ym = String(periodYms[t] || "").trim();
      if (!/^\d{4}-\d{2}$/.test(ym)) continue;
      const rec = round2((Number(entry.recognisedByYm?.[ym]) || 0) * share);
      const base = round2((Number(entry.baselineByYm?.[ym]) || 0) * share);
      const ph = round2((Number(entry.phasingByYm?.[ym]) || 0) * share);
      monthlyRecognised[t] = rec;
      monthlyBaseline[t] = base;
      monthlyPhasing[t] = ph;
      if (Math.abs(rec) >= EPS || Math.abs(base) >= EPS || Math.abs(ph) >= EPS) {
        anyActive = true;
      }
    }

    if (!anyActive) continue;
    out.push({
      key: String(entry.key || `${entry.payee}|${entry.jobLabel}`),
      targetItemId: String(entry.targetItemId || ""),
      targetCategoryName: String(entry.targetCategoryName || ""),
      payee: String(entry.payee || "External payee"),
      jobLabel: String(entry.jobLabel || "Commission"),
      spanLabel: String(entry.spanLabel || ""),
      ...(entry.jobTarget ? { jobTarget: entry.jobTarget } : {}),
      monthlyRecognised,
      monthlyBaseline,
      monthlyPhasing,
      totalRecognised: sumVector(monthlyRecognised),
      totalBaseline: sumVector(monthlyBaseline),
      totalPhasing: sumVector(monthlyPhasing),
    });
  }

  return out;
}

/**
 * Builds the canonical 3-part DeepDivePopover `sections` array for a top-level
 * phased commission cell (e.g. Referral fees £4,138 or Commissions):
 *   1. Recognised in P&L by job (expanded by default)
 *   2. Payout & phasing reconciliation (divider)
 *   3. Billed & forecast payouts + [Employee commissions] + Commission phasing (collapsed)
 */
export function buildCommissionTopPopoverSections({
  recognisedItems = [],
  payoutItems = [],
  phasingItems = [],
  employeeAmount = 0,
  baselineTotal = 0,
  phasingTotal = 0,
  netTotal = 0,
  otherLabel = "Other expenses",
} = {}) {
  const sections = [];
  const cleanRecItems = Array.isArray(recognisedItems) ? [...recognisedItems] : [];
  const empNum = round2(Number(employeeAmount) || 0);
  if (Math.abs(empNum) >= EPS) {
    cleanRecItems.push({
      name: "Employee commissions",
      detail: "Recognised employee commissions",
      amount: empNum,
    });
  }
  const recSum = round2(cleanRecItems.reduce((s, it) => s + (Number(it.amount) || 0), 0));
  const recRem = round2(round2(Number(netTotal) || 0) - recSum);
  if (Math.abs(recRem) >= 0.01) {
    cleanRecItems.push({
      name: otherLabel,
      detail: "Unallocated / manual variance",
      amount: recRem,
    });
  }

  sections.push({
    key: "recognised_by_job",
    title: "Recognised in P&L by job",
    amount: round2(Number(netTotal) || 0),
    isAccordion: true,
    defaultExpanded: true,
    items: cleanRecItems,
  });

  const cleanPayoutItems = Array.isArray(payoutItems) ? payoutItems : [];
  const cleanPhasingItems = Array.isArray(phasingItems) ? phasingItems : [];
  const baseNum = round2(Number(baselineTotal) || 0);
  const phNum = round2(Number(phasingTotal) || 0);

  if (cleanPayoutItems.length > 0 || Math.abs(baseNum) >= EPS || Math.abs(empNum) >= EPS || cleanPhasingItems.length > 0 || Math.abs(phNum) >= EPS) {
    sections.push({
      key: "bridge_divider",
      title: "Payout & phasing reconciliation",
      isDivider: true,
    });

    if (cleanPayoutItems.length > 0 || Math.abs(baseNum) >= EPS) {
      sections.push({
        key: "billed_forecast_payouts",
        title: "Billed & forecast payouts",
        amount: baseNum,
        isAccordion: true,
        defaultExpanded: false,
        items: cleanPayoutItems,
      });
    }

    if (Math.abs(empNum) >= EPS) {
      sections.push({
        key: "emp_comm_bridge",
        title: "Employee commissions",
        amount: empNum,
        isAccordion: false,
        items: [],
      });
    }

    if (cleanPhasingItems.length > 0 || Math.abs(phNum) >= EPS) {
      sections.push({
        key: "comm_phasing_bridge",
        title: "Commission phasing",
        amount: phNum,
        isAccordion: true,
        defaultExpanded: false,
        items: cleanPhasingItems,
      });
    }
  }

  return sections;
}

/**
 * Builds the Option 3B view-model for `PortalOutgoingsView` (`category === "expenses"`)
 * across Delivery and Non-delivery expense tables for a given FY (`selectedYear`).
 *
 * - In View mode (`!isEditing`): folds Commission phasing & Employee commissions using
 *   Option 1A so every row & table Total matches Performance 1:1, attaching `_subRows`
 *   for inline expansion and popover metadata.
 * - In Edit mode (`isEditing`): exposes raw unphased user rows (`editRows`) plus shaded
 *   read-only `editSystemSummaryRows` for above `Total`, keeping `Total` invariant.
 */
export function buildPortalExpensesCommissionViewModel({
  allExpenses = [],
  userItems = [],
  commissionsMeta = null,
  selectedYear = 1,
  monthHeaders = [],
  monthYms = [],
  optimisticAllocs = {},
  isEditing = false,
  showUnusedItems = false,
  relevanceByKey = new Map(),
  transactionsByMonthForYear = [],
  commissionExpenseDetails = null,
  getItemKey = (item, /** @type {string | number} */ idx = "") => String(item?.outgoingItemUuid || item?.id || item?.name || idx),
  parseMoney = (v, _sep = ",") => Number(String(v ?? "").replace(/[^0-9.-]/g, "")) || 0,
  formatGBP = (n) => `£${Math.round(Number(n) || 0).toLocaleString("en-GB")}`,
  thousandsSeparator = ",",
} = {}) {
  const mCount = Math.max(1, (Array.isArray(monthHeaders) && monthHeaders.length) || (Array.isArray(monthYms) && monthYms.length) || 12);
  const periodYms = Array.from({ length: mCount }, (_, m) => {
    const ym = String(monthYms?.[m] || "").trim();
    return /^\d{4}-\d{2}$/.test(ym) ? ym : null;
  });
  const formatExactOrRound = (n) => formatGBP(n);

  const isExcludedRow = (item) => {
    if (!item || typeof item !== "object") return true;
    const rn = Number(item.rowNumber ?? item.sheetRow ?? item.sheet_row_num);
    if (rn === 225 || rn === 226) return true;
    const nm = String(item.name ?? item.category ?? "").trim().toLowerCase();
    if (/^recharged expenses\s*\((forecast|recovery)\)$/i.test(nm) || nm === "recharged expenses recovery") {
      return true;
    }
    if (item.isSystemRow && !isCommissionPhasingItem(item) && !isEmployeeCommissionItem(item)) {
      return true;
    }
    return false;
  };

  const userItemsList = Array.isArray(userItems) ? userItems : [];
  const userKeyMap = new Map();

  userItemsList.forEach((it, idx) => {
    const key = getItemKey(it, idx);
    userKeyMap.set(it, key);
  });

  const systemRows = (Array.isArray(allExpenses) ? allExpenses : []).filter(
    (it) => !isExcludedRow(it) && (isCommissionPhasingItem(it) || isEmployeeCommissionItem(it))
  );

  const resolveBaselineVec = (item, itemKey) => {
    const optAllocs = optimisticAllocs?.[selectedYear]?.[itemKey];
    if (Array.isArray(optAllocs) && optAllocs.length > 0) {
      return Array.from({ length: mCount }, (_, m) => round2(parseMoney(optAllocs[m] ?? 0, thousandsSeparator)));
    }
    const rawArr = item?.rawAllocations?.[selectedYear];
    if (Array.isArray(rawArr) && rawArr.length > 0) {
      return Array.from({ length: mCount }, (_, m) => round2(Number(rawArr[m]) || 0));
    }
    const allocs = item?.allocations?.[selectedYear] || item?.monthlyAllocations || [];
    return Array.from({ length: mCount }, (_, m) => round2(parseMoney(allocs[m] ?? 0, thousandsSeparator)));
  };

  const buildBucket = (isDel) => {
    const bucketUserRows = userItemsList.filter((it) => Boolean(it?.isDelivery) === Boolean(isDel));
    const bucketSystemRows = systemRows.filter((it) => Boolean(it?.isDelivery) === Boolean(isDel));
    const scopedAll = [...bucketUserRows, ...bucketSystemRows];

    const vecByItem = new Map();
    const keyByItem = new Map();
    scopedAll.forEach((it, idx) => {
      const k = userKeyMap.get(it) || getItemKey(it, idx);
      keyByItem.set(it, k);
      vecByItem.set(it, resolveBaselineVec(it, k));
    });

    const folded = foldCommissionExpenseScope({
      items: scopedAll,
      periodCount: mCount,
      periodYms,
      commissionsMeta,
      getMonthlyBaseline: (it) => vecByItem.get(it) || new Array(mCount).fill(0),
      hasItemTransactions: () => false,
    });

    const phasedOriginalItemKeys = new Set();
    const orderByRef = new Map(bucketUserRows.map((it, idx) => [it, idx]));
    const orderedViewEntries = [];

    const isItemVisibleInView = (item) => {
      const k = keyByItem.get(item) || getItemKey(item);
      const rel = relevanceByKey instanceof Map ? relevanceByKey.get(k) : null;
      return Boolean(showUnusedItems || !rel || rel.isRelevant);
    };

    for (const reg of folded.regularItems) {
      if (isItemVisibleInView(reg.item)) {
        orderedViewEntries.push({ order: orderByRef.get(reg.item) ?? bucketUserRows.length, row: reg.item });
      }
    }

    for (const inact of folded.inactiveExt) {
      if (isItemVisibleInView(inact.item)) {
        orderedViewEntries.push({ order: orderByRef.get(inact.item) ?? bucketUserRows.length, row: inact.item });
      }
    }

    if (folded.mode === "multi_external_unphased") {
      for (const ext of folded.activeExt) {
        orderedViewEntries.push({ order: orderByRef.get(ext.item) ?? bucketUserRows.length, row: ext.item });
      }
    } else if (folded.mode === "employee_only") {
      const empId = String(folded.empSourceItems?.[0]?.outgoingItemUuid || `commissions-emp-${isDel ? "del" : "nondel"}`);
      orderedViewEntries.push({
        order: bucketUserRows.length,
        row: {
          outgoingItemUuid: empId,
          name: "Employee commissions",
          vat: "No",
          deliveryPct: isDel ? "100%" : "0%",
          isDelivery: Boolean(isDel),
          isSystemRow: true,
          _isReadOnlyCommissionRow: true,
          _isEmployeeCommDisplayRow: true,
          _commissionBadgeLabel: "From commissions",
          _commissionMode: "employee_only",
          _empCommNums: folded.empCommMonthly,
          allocations: { [selectedYear]: folded.empCommMonthly.map(formatGBP) },
          rawAllocations: { [selectedYear]: folded.empCommMonthly },
          totals: { [selectedYear]: sumVector(folded.empCommMonthly) },
        },
      });
    } else if (folded.mode === "single_external") {
      const ext = folded.activeExt[0];
      const origItem = ext.item;
      const origKey = keyByItem.get(origItem) || getItemKey(origItem);
      const origOrder = orderByRef.get(origItem) ?? bucketUserRows.length;
      if (ext.hasPhasing) {
        phasedOriginalItemKeys.add(origKey);
        const targetNorm = normCommissionExpenseCategory(ext.name);
        const jobSeries = resolveCommissionJobSeriesForScope(commissionExpenseDetails, {
          targetItems: [origItem],
          periodYms,
          isDel,
          includeAll: false,
        });

        const payeeMap = new Map();
        const allocatedByMonth = new Array(mCount).fill(0);
        const allPayoutItemsByMonth = Array.from({ length: mCount }, () => []);
        let hasAnyPayeeSource = false;

        for (let m = 0; m < mCount; m++) {
          const mTxns = Array.isArray(transactionsByMonthForYear?.[m]) ? transactionsByMonthForYear[m] : [];
          let matchedClosed = false;
          for (const t of mTxns) {
            if (normCommissionExpenseCategory(t?.c) !== targetNorm) continue;
            matchedClosed = true;
            hasAnyPayeeSource = true;
            const { supplier: baseSup, lineDesc, isSystemSupplier } = splitAccountingSupplierAndDesc(t?.s);
            const supKey = baseSup.toLowerCase().replace(/\s+/g, " ");
            const amt = round2(t?.n !== undefined ? Number(t.n) || 0 : Number(t?.g) || 0);
            let pRec = payeeMap.get(supKey);
            if (!pRec) {
              pRec = {
                payee: baseSup,
                isSystemSupplier: Boolean(isSystemSupplier),
                monthlyNums: new Array(mCount).fill(0),
                monthlyPopoverItems: Array.from({ length: mCount }, () => []),
              };
              payeeMap.set(supKey, pRec);
            } else if (isSystemSupplier) {
              pRec.isSystemSupplier = true;
            }
            pRec.monthlyNums[m] = round2(pRec.monthlyNums[m] + amt);
            allocatedByMonth[m] = round2(allocatedByMonth[m] + amt);
            const txItem = {
              isTransaction: true,
              date: t?.d || "",
              supplier: lineDesc || baseSup,
              ref: t?.r || "",
              net: amt,
              vat: Number(t?.v) || 0,
              gross: Number(t?.g) || 0,
              amount: amt,
              isUnreconciled: Boolean(t?.u),
            };
            pRec.monthlyPopoverItems[m].push(txItem);
            allPayoutItemsByMonth[m].push({
              ...txItem,
              supplier: lineDesc ? `${baseSup} · ${lineDesc}` : baseSup,
            });
          }

          if (!matchedClosed && commissionExpenseDetails && periodYms[m]) {
            const openPayouts = resolveOpenCommissionPayoutsForTargetYm(commissionExpenseDetails, {
              itemId: origItem.outgoingItemUuid || origItem.id || null,
              categoryName: origItem.name || "",
              ym: periodYms[m],
              isDel,
              includeAll: false,
            });
            for (const p of openPayouts) {
              hasAnyPayeeSource = true;
              const sup = String(p.payee || "External payee").trim() || "External payee";
              const supKey = sup.toLowerCase().replace(/\s+/g, " ");
              const amt = round2(Number(p.amount) || 0);
              let pRec = payeeMap.get(supKey);
              if (!pRec) {
                pRec = {
                  payee: sup,
                  isSystemSupplier: false,
                  monthlyNums: new Array(mCount).fill(0),
                  monthlyPopoverItems: Array.from({ length: mCount }, () => []),
                };
                payeeMap.set(supKey, pRec);
              }
              pRec.monthlyNums[m] = round2(pRec.monthlyNums[m] + amt);
              allocatedByMonth[m] = round2(allocatedByMonth[m] + amt);
              const popItem = {
                vendor: p.jobLabel,
                name: p.jobLabel,
                detail: p.statusLabel || "",
                amount: amt,
                ...(p.jobTarget ? { jobTarget: p.jobTarget } : {}),
              };
              pRec.monthlyPopoverItems[m].push(popItem);
              allPayoutItemsByMonth[m].push({
                ...popItem,
                vendor: sup,
                jobLabel: p.jobLabel,
              });
            }
          }
        }

        const phasingPopoverItemsByMonth = Array.from({ length: mCount }, () => []);
        const phasingTotalPopoverItems = [];
        for (const js of jobSeries) {
          for (let m = 0; m < mCount; m++) {
            const phAmt = round2(Number(js.monthlyPhasing?.[m]) || 0);
            if (Math.abs(phAmt) < EPS) continue;
            phasingPopoverItemsByMonth[m].push({
              vendor: js.payee,
              jobLabel: js.jobLabel,
              detail: formatCommissionPhasingDetail({
                recognised: js.monthlyRecognised[m],
                baseline: js.monthlyBaseline[m],
                spanLabel: js.spanLabel,
                formatAmt: formatExactOrRound,
              }),
              amount: phAmt,
              ...(js.jobTarget ? { jobTarget: js.jobTarget } : {}),
            });
          }
          if (Math.abs(js.totalPhasing) >= EPS) {
            phasingTotalPopoverItems.push({
              vendor: js.payee,
              jobLabel: js.jobLabel,
              detail: formatCommissionPhasingDetail({
                recognised: js.totalRecognised,
                baseline: js.totalBaseline,
                spanLabel: js.spanLabel,
                formatAmt: formatExactOrRound,
              }),
              amount: js.totalPhasing,
              ...(js.jobTarget ? { jobTarget: js.jobTarget } : {}),
            });
          }
        }
        const comparePopItemAlpha = (a, b) =>
          `${a?.vendor || a?.name || ""} · ${a?.jobLabel || ""}`.localeCompare(
            `${b?.vendor || b?.name || ""} · ${b?.jobLabel || ""}`,
            undefined,
            { sensitivity: "base", numeric: true }
          );
        for (let m = 0; m < mCount; m++) {
          phasingPopoverItemsByMonth[m].sort(comparePopItemAlpha);
          allPayoutItemsByMonth[m].sort((a, b) =>
            String(a?.supplier || `${a?.vendor || ""} · ${a?.jobLabel || ""}`).localeCompare(
              String(b?.supplier || `${b?.vendor || ""} · ${b?.jobLabel || ""}`),
              undefined,
              { sensitivity: "base", numeric: true }
            )
          );
        }
        phasingTotalPopoverItems.sort(comparePopItemAlpha);

        const subRows = [];
        if (hasAnyPayeeSource) {
          const sortedPayees = Array.from(payeeMap.values())
            .map((p) => ({ ...p, total: sumVector(p.monthlyNums) }))
            .filter((p) => hasNonZeroVector(p.monthlyNums))
            .sort((a, b) =>
              compareBreakdownLabelsAlphaWithSystemLast(a.payee, b.payee, {
                aIsSystem: Boolean(a.isSystemSupplier),
                bIsSystem: Boolean(b.isSystemSupplier),
              })
            );

          sortedPayees.forEach((p, pIdx) => {
            const totalItems = [];
            for (let m = 0; m < mCount; m++) {
              totalItems.push(...p.monthlyPopoverItems[m]);
            }
            subRows.push({
              id: `payee_${pIdx}_${normCommissionExpenseCategory(p.payee).replace(/\s+/g, "_")}`,
              label: p.payee,
              isAdjustment: Boolean(p.isSystemSupplier),
              monthlyNums: p.monthlyNums,
              total: p.total,
              monthlyPopoverItems: p.monthlyPopoverItems,
              totalPopoverItems: totalItems,
            });
          });

          const remMonthly = ext.baseline.map((bv, m) => round2((Number(bv) || 0) - allocatedByMonth[m]));
          if (hasNonZeroVector(remMonthly, 0.01)) {
            subRows.push({
              id: "forecast_rem",
              label: "Forecast / unallocated",
              isAdjustment: true,
              monthlyNums: remMonthly,
              total: sumVector(remMonthly),
            });
          }
        } else {
          subRows.push({
            id: "base",
            label: "Billed / forecast",
            isAdjustment: false,
            monthlyNums: ext.baseline,
            total: sumVector(ext.baseline),
          });
        }

        subRows.push({
          id: "phasing",
          label: "Commission phasing",
          tooltip: COMMISSION_PHASING_TOOLTIP,
          isAdjustment: true,
          monthlyNums: ext.attributedPhasing,
          total: sumVector(ext.attributedPhasing),
          monthlyPopoverItems: phasingPopoverItemsByMonth,
          totalPopoverItems: phasingTotalPopoverItems,
        });

        const topBreakdownByMonth =
          jobSeries.length > 0
            ? Array.from({ length: mCount }, (_, m) => {
                const recognisedItems = jobSeries
                  .filter((js) => Math.abs(js.monthlyRecognised[m]) >= EPS)
                  .map((js) => ({
                    vendor: js.payee,
                    jobLabel: js.jobLabel,
                    detail: formatCommissionRecognisedDetail({
                      baseline: js.monthlyBaseline[m],
                      phasing: js.monthlyPhasing[m],
                      spanLabel: js.spanLabel,
                      formatAmt: formatExactOrRound,
                    }),
                    amount: round2(js.monthlyRecognised[m]),
                    ...(js.jobTarget ? { jobTarget: js.jobTarget } : {}),
                  }))
                  .sort(comparePopItemAlpha);
                return {
                  recognisedItems,
                  payoutItems: allPayoutItemsByMonth[m],
                  phasingItems: phasingPopoverItemsByMonth[m],
                  baselineTotal: round2(ext.baseline[m] || 0),
                  phasingTotal: round2(ext.attributedPhasing[m] || 0),
                  employeeAmount: 0,
                  netTotal: round2(ext.netValues[m] || 0),
                };
              })
            : null;

        orderedViewEntries.push({
          order: origOrder,
          row: {
            ...origItem,
            allocations: { ...(origItem.allocations || {}), [selectedYear]: ext.netValues.map(formatGBP) },
            rawAllocations: { ...(origItem.rawAllocations || {}), [selectedYear]: ext.netValues },
            totals: { ...(origItem.totals || {}), [selectedYear]: sumVector(ext.netValues) },
            _isPhasedCommissionRow: true,
            _commissionBadgeLabel: "Phased",
            _commissionMode: "single_external",
            _unphasedBaselineNums: ext.baseline,
            _phasingNums: ext.attributedPhasing,
            _subRows: subRows,
            ...(topBreakdownByMonth ? { _commissionTopBreakdownByMonth: topBreakdownByMonth } : {}),
            _hasZeroNetActivityByMonth: ext.netValues.map(
              (_, m) => Math.abs(ext.baseline[m] || 0) >= EPS || Math.abs(ext.attributedPhasing[m] || 0) >= EPS
            ),
          },
        });
      } else if (isItemVisibleInView(origItem) || hasNonZeroVector(ext.baseline)) {
        orderedViewEntries.push({ order: origOrder, row: origItem });
      }
    } else if (folded.mode === "unified_commissions") {
      const subRows = [];
      const unifiedTargetItems = folded.activeExt.map((e) => e.item);
      const unifiedJobSeries = resolveCommissionJobSeriesForScope(commissionExpenseDetails, {
        targetItems: unifiedTargetItems,
        periodYms,
        isDel,
        includeAll: false,
      });
      const unifiedPayoutItemsByMonth = Array.from({ length: mCount }, () => []);

      folded.activeExt.forEach((ext, extIdx) => {
        const origKey = keyByItem.get(ext.item) || getItemKey(ext.item);
        if (ext.hasPhasing) phasedOriginalItemKeys.add(origKey);
        const extNorm = normCommissionExpenseCategory(ext.name);
        const extPopByMonth = Array.from({ length: mCount }, () => []);
        const extTotalPop = [];
        for (let m = 0; m < mCount; m++) {
          const mTxns = Array.isArray(transactionsByMonthForYear?.[m]) ? transactionsByMonthForYear[m] : [];
          let matchedClosed = false;
          for (const t of mTxns) {
            if (normCommissionExpenseCategory(t?.c) !== extNorm) continue;
            matchedClosed = true;
            const { supplier: baseSup, lineDesc } = splitAccountingSupplierAndDesc(t?.s);
            const amt = round2(t?.n !== undefined ? Number(t.n) || 0 : Number(t?.g) || 0);
            const txItem = {
              isTransaction: true,
              date: t?.d || "",
              supplier: lineDesc ? `${baseSup} · ${lineDesc}` : baseSup,
              ref: t?.r || "",
              net: amt,
              vat: Number(t?.v) || 0,
              gross: Number(t?.g) || 0,
              amount: amt,
              isUnreconciled: Boolean(t?.u),
            };
            extPopByMonth[m].push(txItem);
            extTotalPop.push(txItem);
            unifiedPayoutItemsByMonth[m].push(txItem);
          }
          if (!matchedClosed && commissionExpenseDetails && periodYms[m]) {
            const openPayouts = resolveOpenCommissionPayoutsForTargetYm(commissionExpenseDetails, {
              itemId: ext.item?.outgoingItemUuid || ext.item?.id || null,
              categoryName: ext.name,
              ym: periodYms[m],
              isDel,
              includeAll: false,
            });
            for (const p of openPayouts) {
              const popItem = {
                vendor: p.payee,
                jobLabel: p.jobLabel,
                detail: p.statusLabel || "",
                amount: round2(Number(p.amount) || 0),
                ...(p.jobTarget ? { jobTarget: p.jobTarget } : {}),
              };
              extPopByMonth[m].push(popItem);
              extTotalPop.push(popItem);
              unifiedPayoutItemsByMonth[m].push(popItem);
            }
          }
        }
        subRows.push({
          id: `ext_${ext.outgoingItemUuid || extIdx}`,
          label: resolveUnifiedExternalChildLabel(ext.name),
          originalCategoryName: ext.name,
          isAdjustment: false,
          isExternalChild: true,
          monthlyNums: ext.baseline,
          total: sumVector(ext.baseline),
          ...(extTotalPop.length > 0
            ? { monthlyPopoverItems: extPopByMonth, totalPopoverItems: extTotalPop }
            : {}),
        });
      });
      if (folded.hasEmpActivity) {
        subRows.push({
          id: "emp",
          label: "Employee commissions",
          isAdjustment: false,
          isEmployeeChild: true,
          monthlyNums: folded.empCommMonthly,
          total: sumVector(folded.empCommMonthly),
        });
      }
      const uPhasingPopByMonth = Array.from({ length: mCount }, () => []);
      const uPhasingTotalPop = [];
      for (const js of unifiedJobSeries) {
        for (let m = 0; m < mCount; m++) {
          const phAmt = round2(Number(js.monthlyPhasing?.[m]) || 0);
          if (Math.abs(phAmt) < EPS) continue;
          uPhasingPopByMonth[m].push({
            vendor: js.payee,
            jobLabel: js.jobLabel,
            detail: formatCommissionPhasingDetail({
              recognised: js.monthlyRecognised[m],
              baseline: js.monthlyBaseline[m],
              spanLabel: js.spanLabel,
              formatAmt: formatExactOrRound,
            }),
            amount: phAmt,
            ...(js.jobTarget ? { jobTarget: js.jobTarget } : {}),
          });
        }
        if (Math.abs(js.totalPhasing) >= EPS) {
          uPhasingTotalPop.push({
            vendor: js.payee,
            jobLabel: js.jobLabel,
            detail: formatCommissionPhasingDetail({
              recognised: js.totalRecognised,
              baseline: js.totalBaseline,
              spanLabel: js.spanLabel,
              formatAmt: formatExactOrRound,
            }),
            amount: js.totalPhasing,
            ...(js.jobTarget ? { jobTarget: js.jobTarget } : {}),
          });
        }
      }
      if (folded.hasPhasingTotal) {
        subRows.push({
          id: "phasing",
          label: "Commission phasing",
          tooltip: COMMISSION_PHASING_TOOLTIP,
          isAdjustment: true,
          isPhasingChild: true,
          monthlyNums: folded.totalPhasing,
          total: sumVector(folded.totalPhasing),
          ...(uPhasingTotalPop.length > 0
            ? { monthlyPopoverItems: uPhasingPopByMonth, totalPopoverItems: uPhasingTotalPop }
            : {}),
        });
      }

      const unifiedTopBreakdownByMonth =
        folded.hasPhasingTotal && unifiedJobSeries.length > 0
          ? Array.from({ length: mCount }, (_, m) => {
              const baselineTot = round2(
                folded.activeExt.reduce((s, e) => s + (Number(e.baseline?.[m]) || 0), 0)
              );
              const recognisedItems = unifiedJobSeries
                .filter((js) => Math.abs(js.monthlyRecognised[m]) >= EPS)
                .map((js) => ({
                  vendor: js.payee,
                  jobLabel: js.jobLabel,
                  detail: formatCommissionRecognisedDetail({
                    baseline: js.monthlyBaseline[m],
                    phasing: js.monthlyPhasing[m],
                    spanLabel: js.spanLabel,
                    formatAmt: formatExactOrRound,
                  }),
                  amount: round2(js.monthlyRecognised[m]),
                  ...(js.jobTarget ? { jobTarget: js.jobTarget } : {}),
                }))
                .sort((a, b) =>
                  `${a?.vendor || /** @type {any} */ (a)?.name || ""} · ${a?.jobLabel || ""}`.localeCompare(
                    `${b?.vendor || /** @type {any} */ (b)?.name || ""} · ${b?.jobLabel || ""}`,
                    undefined,
                    { sensitivity: "base", numeric: true }
                  )
                );
              return {
                recognisedItems,
                payoutItems: unifiedPayoutItemsByMonth[m],
                phasingItems: uPhasingPopByMonth[m],
                baselineTotal: baselineTot,
                phasingTotal: round2(folded.totalPhasing[m] || 0),
                employeeAmount: round2(folded.empCommMonthly[m] || 0),
                netTotal: round2(folded.unifiedNetValues[m] || 0),
              };
            })
          : null;

      const firstExtOrder = folded.activeExt.length > 0
        ? (orderByRef.get(folded.activeExt[0].item) ?? bucketUserRows.length)
        : bucketUserRows.length;
      orderedViewEntries.push({
        order: firstExtOrder,
        row: {
          outgoingItemUuid: `commissions-unified-${isDel ? "del" : "nondel"}`,
          name: "Commissions",
          vat: "No",
          deliveryPct: isDel ? "100%" : "0%",
          isDelivery: Boolean(isDel),
          isSystemRow: true,
          _isReadOnlyCommissionRow: true,
          _isPhasedCommissionRow: true,
          _commissionBadgeLabel: folded.hasPhasingTotal ? "Phased" : "From commissions",
          _commissionMode: "unified_commissions",
          _externalSubItems: folded.activeExt.map((e) => ({ name: e.name, baseline: e.baseline })),
          _empCommNums: folded.empCommMonthly,
          _phasingNums: folded.totalPhasing,
          _subRows: subRows,
          ...(unifiedTopBreakdownByMonth ? { _commissionTopBreakdownByMonth: unifiedTopBreakdownByMonth } : {}),
          _hasZeroNetActivityByMonth: folded.unifiedNetValues.map(
            (_, m) =>
              folded.activeExt.some((e) => Math.abs(e.baseline[m] || 0) >= EPS) ||
              Math.abs(folded.empCommMonthly[m] || 0) >= EPS ||
              Math.abs(folded.totalPhasing[m] || 0) >= EPS
          ),
          allocations: { [selectedYear]: folded.unifiedNetValues.map(formatGBP) },
          rawAllocations: { [selectedYear]: folded.unifiedNetValues },
          totals: { [selectedYear]: sumVector(folded.unifiedNetValues) },
        },
      });
    }

    orderedViewEntries.sort((a, b) => a.order - b.order);
    const viewRows = orderedViewEntries.map((e) => e.row);

    const editRows = bucketUserRows.filter((it) => {
      const k = keyByItem.get(it) || getItemKey(it);
      return isItemVisibleInView(it) || phasedOriginalItemKeys.has(k);
    });

    const editSystemSummaryRows = [];
    if (folded.hasPhasingTotal) {
      editSystemSummaryRows.push({
        id: `sys_comm_phasing_${isDel ? "del" : "nondel"}`,
        label: "Commission phasing",
        tooltip: COMMISSION_PHASING_TOOLTIP,
        isAdjustment: true,
        monthlyNums: folded.totalPhasing,
        total: sumVector(folded.totalPhasing),
      });
    }
    if (folded.hasEmpActivity) {
      editSystemSummaryRows.push({
        id: `sys_emp_comm_${isDel ? "del" : "nondel"}`,
        label: "Employee commissions",
        isAdjustment: false,
        monthlyNums: folded.empCommMonthly,
        total: sumVector(folded.empCommMonthly),
      });
    }

    return {
      mode: folded.mode,
      viewRows,
      editRows,
      editSystemSummaryRows,
      phasedOriginalItemKeys,
      displayRows: isEditing ? editRows : viewRows,
    };
  };

  return {
    delivery: buildBucket(true),
    nonDelivery: buildBucket(false),
  };
}
