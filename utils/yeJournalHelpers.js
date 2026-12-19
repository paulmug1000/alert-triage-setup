/**
 * ============================================================================
 * SHARED PURE HELPERS: YEAR-END & REVERSING MANUAL JOURNAL TREATMENTS
 * (`utils/yeJournalHelpers.js`)
 * ============================================================================
 * Client- and server-safe (zero Node/DB imports) helpers for:
 *   - Detecting Month 12 (`fy_end`) and Month 1 (`fy_start_reverse`) periods
 *   - Building canonical, deterministic per-line keys
 *   - Computing penny-exact 1/12th financial-year spread allocations
 *   - Compiling effective P&L backout / spread deltas by `YYYY-MM` and account
 * ============================================================================
 */

import {
  computeFyMonthsFromStartYm,
  resolveFyStartYmForMonth,
} from "./depreciationTreatmentHelpers.js";

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const YM_RE = /^(\d{4})-(\d{2})$/;

export const YE_JOURNAL_ACTIVE_BUCKETS = new Set([
  "overheads",
  "cos",
  "depreciation",
  "non_op_income",
  "non_op_expense",
]);

export const YE_JOURNAL_VALID_TREATMENTS = new Set([
  "pending",
  "apply",
  "exclude",
  "spread_fy",
]);

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Classifies whether `ym` (`YYYY-MM`) is a financial-year boundary month:
 *   - Month 12 (`fy_end`): last month of the financial year
 *   - Month 1 (`fy_start_reverse`): first month of the financial year
 */
export function classifyFyBoundaryMonth(ym, fyStartMonth1 = 4) {
  const cleanYm = String(ym || "").trim();
  const match = YM_RE.exec(cleanYm);
  if (!match) {
    return { isBoundary: false, periodRole: null, fyStartYm: "" };
  }
  const m1 = parseInt(match[2], 10);
  if (m1 < 1 || m1 > 12) {
    return { isBoundary: false, periodRole: null, fyStartYm: "" };
  }
  const safeStartM1 = Math.max(1, Math.min(12, Math.trunc(Number(fyStartMonth1) || 4)));
  const month12 = ((safeStartM1 + 10) % 12) + 1;
  const fyStartYm = resolveFyStartYmForMonth(cleanYm, safeStartM1);

  if (m1 === month12) {
    return { isBoundary: true, periodRole: "fy_end", fyStartYm };
  }
  if (m1 === safeStartM1) {
    return { isBoundary: true, periodRole: "fy_start_reverse", fyStartYm };
  }
  return { isBoundary: false, periodRole: null, fyStartYm };
}

/**
 * Strips leading nominal account codes (e.g. `"610 - Accountancy"` -> `"accountancy"`)
 * and normalizes for case-insensitive matching. Prototype-pollution safe.
 */
export function normalizeYeAccountKey(rawAccount) {
  const norm = String(rawAccount || "")
    .replace(/^\d+\s*[-–]\s*/, "")
    .toLowerCase()
    .trim();
  if (!norm || PROTOTYPE_KEYS.has(norm)) return "";
  return norm;
}

/**
 * Deterministic key identifying a single line inside a manual journal.
 */
export function buildCanonicalYeJournalLineKey({
  journalId = "",
  normalizedAccount = "",
  occurrenceIndex = 0,
} = {}) {
  const jId = String(journalId || "jnl").trim() || "jnl";
  const acc = normalizeYeAccountKey(normalizedAccount) || "unknown";
  const occ = Number.isInteger(Number(occurrenceIndex)) && Number(occurrenceIndex) >= 0
    ? Number(occurrenceIndex)
    : 0;
  return `${jId}::${acc}::${occ}`;
}

/**
 * Splits `signedNetAmount` across the 12 months of `fyStartYm`:
 *   - Months 0..10 receive `base = round2(signedNetAmount / 12)`
 *   - Month 11 receives the exact penny residual `round2(signedNetAmount - 11 * base)`
 */
export function computeSpreadFyMonthlyShares(signedNetAmount, fyStartYm) {
  const months = computeFyMonthsFromStartYm(fyStartYm);
  if (months.length !== 12) {
    return { shares: [], byYm: {} };
  }
  const total = round2_(signedNetAmount);
  const base = round2_(total / 12);
  const residual = round2_(total - 11 * base);
  const byYm = Object.create(null);
  const shares = months.map((ym, idx) => {
    const amount = idx === 11 ? residual : base;
    byYm[ym] = amount;
    return { ym, amount };
  });
  return { shares, byYm: { ...byYm } };
}

function addNested_(mapObj, key1, key2, delta) {
  if (!key1 || !key2 || PROTOTYPE_KEYS.has(key1) || PROTOTYPE_KEYS.has(key2)) return;
  const d = round2_(delta);
  if (Math.abs(d) < 0.001) return;
  if (!mapObj[key1]) mapObj[key1] = Object.create(null);
  mapObj[key1][key2] = round2_((mapObj[key1][key2] || 0) + d);
}

/**
 * Compiles all active year-end / reversing journal treatments into per-month,
 * per-category backout, spread-add, and net P&L deltas.
 */
export function computeEffectiveYeJournalDeltasByYm(
  treatments = [],
  { fyStartMonth1 = 4 } = {}
) {
  const backoutBySourceYmAndCat = Object.create(null);
  const spreadAddByTargetYmAndCat = Object.create(null);
  const netPlDeltaByYmAndCat = Object.create(null);
  const depreciationBackoutByYm = Object.create(null);
  const depreciationSpreadAddByYm = Object.create(null);
  const depreciationNetDeltaByYm = Object.create(null);
  const backedOutLineKeysByYm = new Map();
  const backedOutMatchEntriesByYm = new Map();
  const pendingCountByYm = Object.create(null);

  for (const row of Array.isArray(treatments) ? treatments : []) {
    if (!row || typeof row !== "object") continue;
    const treatment = String(row.treatment || "").trim().toLowerCase();
    if (!YE_JOURNAL_VALID_TREATMENTS.has(treatment)) continue;

    const bucket = String(row.pl_bucket || "overheads").trim().toLowerCase();
    if (!YE_JOURNAL_ACTIVE_BUCKETS.has(bucket)) continue;

    const sourceYm = String(row.period_ym || "").trim();
    if (!YM_RE.test(sourceYm) || PROTOTYPE_KEYS.has(sourceYm)) continue;

    const normAcc = normalizeYeAccountKey(row.normalized_account || row.account_name);
    if (!normAcc) continue;

    const signedAmt = round2_(row.signed_net_amount);
    const fyStartYm = YM_RE.test(String(row.fy_start_ym || "").trim())
      ? String(row.fy_start_ym).trim()
      : resolveFyStartYmForMonth(sourceYm, fyStartMonth1);

    if (treatment === "pending") {
      pendingCountByYm[sourceYm] = (pendingCountByYm[sourceYm] || 0) + 1;
    }

    if (treatment === "apply") {
      continue;
    }

    // `pending`, `exclude`, and `spread_fy` all back out the line from its posted month
    if (bucket === "depreciation") {
      depreciationBackoutByYm[sourceYm] = round2_((depreciationBackoutByYm[sourceYm] || 0) + signedAmt);
      depreciationNetDeltaByYm[sourceYm] = round2_((depreciationNetDeltaByYm[sourceYm] || 0) - signedAmt);
    } else {
      addNested_(backoutBySourceYmAndCat, sourceYm, normAcc, signedAmt);
      addNested_(netPlDeltaByYmAndCat, sourceYm, normAcc, -signedAmt);
    }

    if (row.line_key) {
      if (!backedOutLineKeysByYm.has(sourceYm)) backedOutLineKeysByYm.set(sourceYm, new Set());
      backedOutLineKeysByYm.get(sourceYm).add(String(row.line_key));
    }
    if (!backedOutMatchEntriesByYm.has(sourceYm)) backedOutMatchEntriesByYm.set(sourceYm, []);
    backedOutMatchEntriesByYm.get(sourceYm).push({
      lineKey: String(row.line_key || ""),
      journalId: String(row.journal_id || ""),
      docNumber: String(row.doc_number || ""),
      normalizedAccount: normAcc,
      signedNetAmount: signedAmt,
      treatment,
    });

    // `spread_fy` distributes 1/12th across all 12 months of that FY
    if (treatment === "spread_fy" && fyStartYm && Math.abs(signedAmt) >= 0.005) {
      const { shares } = computeSpreadFyMonthlyShares(signedAmt, fyStartYm);
      for (const sh of shares) {
        if (!sh.ym || PROTOTYPE_KEYS.has(sh.ym)) continue;
        if (bucket === "depreciation") {
          depreciationSpreadAddByYm[sh.ym] = round2_((depreciationSpreadAddByYm[sh.ym] || 0) + sh.amount);
          depreciationNetDeltaByYm[sh.ym] = round2_((depreciationNetDeltaByYm[sh.ym] || 0) + sh.amount);
        } else {
          addNested_(spreadAddByTargetYmAndCat, sh.ym, normAcc, sh.amount);
          addNested_(netPlDeltaByYmAndCat, sh.ym, normAcc, sh.amount);
        }
      }
    }
  }

  return {
    backoutBySourceYmAndCat,
    spreadAddByTargetYmAndCat,
    netPlDeltaByYmAndCat,
    depreciationBackoutByYm,
    depreciationSpreadAddByYm,
    depreciationNetDeltaByYm,
    backedOutLineKeysByYm,
    backedOutMatchEntriesByYm,
    pendingCountByYm,
  };
}
