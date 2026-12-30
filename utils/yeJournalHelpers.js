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
  addMonthsToYm,
  computeFyMonthsFromStartYm,
  formatFyRangeLabel,
  formatYmShortLabel,
  parseFyStartMonth1,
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
  const spreadSourcePeriodYmByTargetYm = Object.create(null);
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
        if (!spreadSourcePeriodYmByTargetYm[sh.ym]) {
          spreadSourcePeriodYmByTargetYm[sh.ym] = sourceYm;
        }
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
    spreadSourcePeriodYmByTargetYm,
    pendingCountByYm,
  };
}

const SHORT_MONTH_MAP_ = Object.freeze({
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
});

function parsePlMonthHeaderToYm_(raw) {
  if (raw === null || raw === undefined || raw === "") return "";
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 20000 && raw < 100000) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(raw) * 86400000);
    if (!Number.isNaN(d.getTime())) {
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    }
  }
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return `${raw.getFullYear()}-${String(raw.getMonth() + 1).padStart(2, "0")}`;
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
  const iso = s.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?/);
  if (iso) {
    const y = parseInt(iso[1], 10);
    const m1 = parseInt(iso[2], 10);
    if (y >= 1990 && y <= 2100 && m1 >= 1 && m1 <= 12) {
      return `${y}-${String(m1).padStart(2, "0")}`;
    }
  }
  const alpha = s.match(/^(?:\d{1,2}[\s/-]+)?([A-Za-z]{3,9})[\s/-]+(\d{2,4})$/);
  if (alpha) {
    const m1 = SHORT_MONTH_MAP_[alpha[1].toLowerCase()];
    let y = parseInt(alpha[2], 10);
    if (y < 100) y += 2000;
    if (m1 && y >= 1990 && y <= 2100) {
      return `${y}-${String(m1).padStart(2, "0")}`;
    }
  }
  return "";
}

function toSignedNum_(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  if (raw === null || raw === undefined || raw === "") return 0;
  const str = String(raw).trim();
  if (!str) return 0;
  const isParenNeg = str.startsWith("(") && str.endsWith(")");
  let cleaned = str.replace(/[£$€,\s()]/g, "");
  if (!cleaned || cleaned === "-") return 0;
  if (isParenNeg && !cleaned.startsWith("-")) cleaned = `-${cleaned}`;
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function median_(nums = []) {
  const arr = nums.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (arr.length === 0) return 0;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

/**
 * Builds a prototype-safe map of P&L monthly actuals keyed by normalized account name
 * and `"YYYY-MM"`, along with the set of all observed `"YYYY-MM"` header columns.
 */
export function buildPlActualsByAccountAndYm({
  plLines = [],
  plHeaders = [],
  year0PlHeaders = [],
} = {}) {
  const byAccount = Object.create(null);
  const observedYms = new Set();

  const ingestTab = (sourceTab, headers) => {
    const colYms = (Array.isArray(headers) ? headers.slice(1) : []).map(parsePlMonthHeaderToYm_);
    if (!colYms.some(Boolean)) return;
    for (const ym of colYms) {
      if (ym && !PROTOTYPE_KEYS.has(ym)) observedYms.add(ym);
    }

    const tabTotalsByAccYm = Object.create(null);
    for (const row of Array.isArray(plLines) ? plLines : []) {
      if (!row || typeof row !== "object") continue;
      const rowTab = String(row.source_tab || "PLFromApp").trim();
      if (rowTab !== sourceTab) continue;
      const rk = String(row.row_kind || "account").trim().toLowerCase();
      if (rk === "section" || rk === "total" || rk === "blank") continue;
      const normAcc = normalizeYeAccountKey(row.account_name);
      if (!normAcc || PROTOTYPE_KEYS.has(normAcc)) continue;
      const vals = Array.isArray(row.monthly_amounts) && row.monthly_amounts.length > 0
        ? row.monthly_amounts
        : (Array.isArray(row.raw_row) ? row.raw_row.slice(1) : []);
      if (!tabTotalsByAccYm[normAcc]) tabTotalsByAccYm[normAcc] = Object.create(null);
      for (let i = 0; i < colYms.length; i++) {
        const ym = colYms[i];
        if (!ym || PROTOTYPE_KEYS.has(ym)) continue;
        const amt = toSignedNum_(vals[i]);
        if (Math.abs(amt) >= 0.005) {
          tabTotalsByAccYm[normAcc][ym] = round2_((tabTotalsByAccYm[normAcc][ym] || 0) + amt);
        }
      }
    }

    for (const [acc, ymMap] of Object.entries(tabTotalsByAccYm)) {
      if (!byAccount[acc]) byAccount[acc] = Object.create(null);
      for (const [ym, val] of Object.entries(ymMap)) {
        byAccount[acc][ym] = val;
      }
    }
  };

  ingestTab("Year0PLFromApp", year0PlHeaders);
  ingestTab("PLFromApp", plHeaders);

  return { byAccount, observedYms };
}

/**
 * Deterministically recommends `apply` (Keep in month), `spread_fy` (Spread 1/12 across FY),
 * or `exclude` (Ignore line) for each actionable boundary manual journal line based on
 * recurring monthly journal history, adjacent-month releases, P&L monthly patterns,
 * Month 12 -> Month 1 reversals, and narration/adjusting-journal cues.
 */
export function annotateYeJournalsWithRecommendations(
  journals = [],
  {
    manualJournalPeriodTxns = [],
    plActualsByAccount = {},
    plObservedYms = new Set(),
    existingTreatments = [],
    fyStartMonth1 = 4,
  } = {}
) {
  const obsSet = plObservedYms instanceof Set
    ? plObservedYms
    : new Set(Array.isArray(plObservedYms) ? plObservedYms : []);
  const plMap = plActualsByAccount && typeof plActualsByAccount === "object"
    ? plActualsByAccount
    : {};

  // 1. Non-boundary recurring manual journals grouped by (normAcc, period_ym)
  const nonBoundarySumsByAcc = new Map();
  const allPeriodJournalSumsByAccYm = new Map();
  for (const tx of Array.isArray(manualJournalPeriodTxns) ? manualJournalPeriodTxns : []) {
    const ref = String(tx?.reference || "").trim().toLowerCase();
    if (!ref.startsWith("manual journal")) continue;
    const pYm = String(tx?.period_ym || "").trim();
    if (!YM_RE.test(pYm)) continue;
    const normAcc = normalizeYeAccountKey(tx?.category || "");
    if (!normAcc) continue;
    const amt = round2_(tx?.net_amount);
    const accYmKey = `${normAcc}|${pYm}`;
    allPeriodJournalSumsByAccYm.set(accYmKey, round2_((allPeriodJournalSumsByAccYm.get(accYmKey) || 0) + amt));

    const bInfo = classifyFyBoundaryMonth(pYm, fyStartMonth1);
    if (!bInfo.isBoundary) {
      if (!nonBoundarySumsByAcc.has(normAcc)) nonBoundarySumsByAcc.set(normAcc, new Map());
      const ymMap = nonBoundarySumsByAcc.get(normAcc);
      ymMap.set(pYm, round2_((ymMap.get(pYm) || 0) + amt));
    }
  }

  const nonBoundaryStatsByAcc = new Map();
  for (const [normAcc, ymMap] of nonBoundarySumsByAcc.entries()) {
    const absAmounts = [...ymMap.values()].map((v) => Math.abs(v)).filter((v) => v >= 0.01);
    if (absAmounts.length > 0) {
      nonBoundaryStatsByAcc.set(normAcc, {
        count: absAmounts.length,
        medianAbs: round2_(median_(absAmounts)),
      });
    }
  }

  // 2. Boundary-month journal totals and individual lines from `journals`
  const boundaryTotalsByAccYm = new Map();
  const boundaryLineAmountsByAccYm = new Map();
  const depAccounts = new Set();
  for (const j of Array.isArray(journals) ? journals : []) {
    const pYm = String(j?.periodYm || "").trim();
    for (const ln of j?.lines || []) {
      const normAcc = normalizeYeAccountKey(ln?.normalizedAccount || ln?.accountName);
      if (!normAcc) continue;
      if (ln?.plBucket === "depreciation") depAccounts.add(normAcc);
      const amt = round2_(ln?.signedNetAmount);
      const accYmKey = `${normAcc}|${pYm}`;
      boundaryTotalsByAccYm.set(accYmKey, round2_((boundaryTotalsByAccYm.get(accYmKey) || 0) + amt));
      if (!boundaryLineAmountsByAccYm.has(accYmKey)) boundaryLineAmountsByAccYm.set(accYmKey, []);
      boundaryLineAmountsByAccYm.get(accYmKey).push(amt);
    }
  }
  for (const acc of Object.keys(plMap)) {
    if (/\bdepreciation\b/i.test(acc) && !/\baccumulated\s+depreciation\b/i.test(acc)) {
      depAccounts.add(acc);
    }
  }

  // 3. Aggregate P&L depreciation totals by YYYY-MM
  const depPlByYm = Object.create(null);
  for (const acc of depAccounts) {
    const ymMap = plMap[acc];
    if (!ymMap || typeof ymMap !== "object") continue;
    for (const [ym, val] of Object.entries(ymMap)) {
      if (PROTOTYPE_KEYS.has(ym)) continue;
      depPlByYm[ym] = round2_((depPlByYm[ym] || 0) + (Number(val) || 0));
    }
  }

  // 4. Persisted treatments indexed by (normAcc|period_ym) for Month 1 reversal checks
  const persistedByAccYm = new Map();
  for (const t of Array.isArray(existingTreatments) ? existingTreatments : []) {
    const pYm = String(t?.period_ym || "").trim();
    const normAcc = normalizeYeAccountKey(t?.normalized_account || t?.account_name);
    if (!pYm || !normAcc) continue;
    const key = `${normAcc}|${pYm}`;
    if (!persistedByAccYm.has(key)) persistedByAccYm.set(key, []);
    persistedByAccYm.get(key).push(t);
  }

  const getAdjacentMatches = (normAcc, periodYm, lineAmt) => {
    const absLine = Math.abs(lineAmt);
    const adjYms = [addMonthsToYm(periodYm, -1), addMonthsToYm(periodYm, 1)].filter(Boolean);
    for (const adjYm of adjYms) {
      const k = `${normAcc}|${adjYm}`;
      const lineCands = boundaryLineAmountsByAccYm.get(k) || [];
      for (const cAmt of lineCands) {
        if (lineAmt * cAmt > 0 && Math.abs(absLine - Math.abs(cAmt)) <= Math.max(1.5, 0.08 * absLine)) {
          return adjYm;
        }
      }
      if (allPeriodJournalSumsByAccYm.has(k)) {
        const sumAmt = allPeriodJournalSumsByAccYm.get(k);
        if (lineAmt * sumAmt > 0 && Math.abs(absLine - Math.abs(sumAmt)) <= Math.max(1.5, 0.08 * absLine)) {
          return adjYm;
        }
      }
    }
    return "";
  };

  return (Array.isArray(journals) ? journals : []).map((j) => {
    const fyRangeLabel = j.fyRangeLabel || formatFyRangeLabel(j.fyStartYm);
    const fyMonths = computeFyMonthsFromStartYm(j.fyStartYm);
    const otherObservedFyYms = fyMonths.filter((ym) => ym !== j.periodYm && obsSet.has(ym));

    const nextLines = (j.lines || []).map((ln) => {
      if (!ln || !ln.isActionable) return ln;

      const amt = round2_(ln.signedNetAmount);
      const absAmt = Math.abs(amt);
      const normAcc = normalizeYeAccountKey(ln.normalizedAccount || ln.accountName);
      const combinedText = `${j.docNumber || ""} ${j.narration || ""} ${ln.lineDescription || ""}`.trim();
      const nonBoundaryStats = nonBoundaryStatsByAcc.get(normAcc) || { count: 0, medianAbs: 0 };
      const catTotalInPeriod = Math.abs(boundaryTotalsByAccYm.get(`${normAcc}|${j.periodYm}`) || amt);

      const isExplicitYeAdjustmentText =
        (/^(?:ye|eoy)\b/i.test(String(j.docNumber || "").trim()) ||
          /\b(?:ye|year[\s-]*end|eoy|end[\s-]*of[\s-]*year|annual)\s*(?:adj|adjustment|adjustments|journal|journals|reallocation|accrual|true[\s-]*up)\b/i.test(combinedText)) &&
        !/\bpost\s+year[\s-]*end\s+adjustment\s+to\s+match\s+an?\s+invoice\b/i.test(combinedText);
      const isExplicitReversalText = /\b(?:reversal|reverse|reversing)\b/i.test(combinedText);
      const isExplicitMonthlyReleaseOrRoutineText =
        /\b(?:prepayment\s+release|release\s+prepayment|monthly\s+release|use\s+of\s+home|home\s+office|phi\s+deduction|mileage|p11d)\b/i.test(combinedText) ||
        /\b\d+(?:\.\d+)?\s*\/\s*(?:12|24|36)\b/.test(combinedText);
      const isOneOffDisposalOrWriteOffText = /\b(?:scrapped|disposal|write[\s-]*off|writing\s+off)\b/i.test(combinedText);

      let rec = "apply";
      let confidence = "medium";
      let reason = "Standard single-month entry (no annual lump-sum pattern detected).";
      let decided = false;

      // Priority 1: Month 1 reversal matching a prior Month 12 decision
      //   - Prior Month 12 `exclude`   -> recommend `exclude` (prevents orphaned reversal)
      //   - Prior Month 12 `spread_fy` -> recommend `apply` (100% was still recognised in prior FY, so reversal is still needed)
      if (j.periodRole === "fy_start_reverse") {
        const priorYm = addMonthsToYm(j.periodYm, -1);
        const priors = persistedByAccYm.get(`${normAcc}|${priorYm}`) || [];
        const matchedPrior = priors.find((p) => {
          const pTr = String(p?.treatment || "").toLowerCase();
          if (pTr !== "exclude" && pTr !== "spread_fy") return false;
          const pAmt = Number(p?.signed_net_amount) || 0;
          if (amt * pAmt >= 0) return false;
          return (
            Math.abs(absAmt - Math.abs(pAmt)) <= Math.max(2, 0.1 * Math.abs(pAmt)) ||
            isExplicitReversalText
          );
        });
        if (matchedPrior) {
          const pTr = String(matchedPrior.treatment || "").toLowerCase();
          if (pTr === "exclude") {
            rec = "exclude";
            confidence = "high";
            reason = `Reverses a ${formatYmShortLabel(priorYm)} year-end line that was ignored.`;
          } else {
            rec = "apply";
            confidence = "high";
            reason = `Carries forward or offsets a ${formatYmShortLabel(priorYm)} year-end line already spread across the prior FY.`;
          }
          decided = true;
        }
      }

      // Priority 2: Recurring monthly manual journal pattern -> apply
      if (!decided && !isExplicitYeAdjustmentText && !j.isAdjusting) {
        if (
          nonBoundaryStats.count >= 2 &&
          (nonBoundaryStats.medianAbs <= 0.01 ||
            absAmt <= nonBoundaryStats.medianAbs * 2.5 ||
            Math.abs(catTotalInPeriod - nonBoundaryStats.medianAbs) <= Math.max(2, 0.15 * nonBoundaryStats.medianAbs))
        ) {
          rec = "apply";
          confidence = "high";
          reason = `Matches recurring monthly manual journals in ${ln.accountName} (${nonBoundaryStats.count} other months).`;
          decided = true;
        } else {
          const adjYm = getAdjacentMatches(normAcc, j.periodYm, amt);
          if (adjYm) {
            rec = "apply";
            confidence = "high";
            reason = `Same monthly amount also posted in ${formatYmShortLabel(adjYm)} (recurring monthly release).`;
            decided = true;
          }
        }
      }

      // Priority 3: Depreciation P&L pattern -> apply (monthly) or spread_fy (annual lump sum)
      if (!decided && ln.plBucket === "depreciation") {
        const otherActiveDepAbs = otherObservedFyYms
          .map((ym) => Math.abs(depPlByYm[ym] || 0))
          .filter((v) => v >= 1);
        const medianOtherDepAbs = median_(otherActiveDepAbs);
        if (
          otherActiveDepAbs.length >= 3 &&
          (medianOtherDepAbs <= 0 || absAmt <= medianOtherDepAbs * 2.5)
        ) {
          rec = "apply";
          confidence = "high";
          reason = `Monthly depreciation is already posted across ${otherActiveDepAbs.length} other months of ${fyRangeLabel}.`;
          decided = true;
        } else if (
          j.periodRole === "fy_end" &&
          amt > 0 &&
          otherObservedFyYms.length >= 2 &&
          (otherActiveDepAbs.length <= 1 || (medianOtherDepAbs > 0 && absAmt >= medianOtherDepAbs * 4))
        ) {
          rec = "spread_fy";
          confidence = "high";
          reason = otherActiveDepAbs.length === 0
            ? `Annual depreciation lump sum (£0 posted in the other ${otherObservedFyYms.length} synced months of ${fyRangeLabel}).`
            : `Year-end depreciation catch-up lump sum relative to prior months of ${fyRangeLabel}.`;
          decided = true;
        }
      }

      // Priority 4: Explicit Year-End Adjustment journal in Month 12
      if (!decided && j.periodRole === "fy_end" && (j.isAdjusting || isExplicitYeAdjustmentText)) {
        if (absAmt < 15) {
          rec = "apply";
          confidence = "medium";
          reason = "Minor year-end rounding or interest entry.";
        } else {
          rec = "spread_fy";
          confidence = "high";
          reason = j.isAdjusting
            ? `Accountant year-end adjusting journal for ${fyRangeLabel}.`
            : `Year-end adjustment journal for ${fyRangeLabel} with no recurring monthly pattern.`;
        }
        decided = true;
      }

      // Priority 5: Explicit disposal / write-off / routine monthly release narration
      if (!decided && isOneOffDisposalOrWriteOffText) {
        rec = "apply";
        confidence = "high";
        reason = `One-off disposal or write-off entry in ${formatYmShortLabel(j.periodYm)}.`;
        decided = true;
      }
      if (!decided && isExplicitMonthlyReleaseOrRoutineText) {
        rec = "apply";
        confidence = "high";
        reason = "Routine monthly release or allowance entry.";
        decided = true;
      }

      // Priority 6: Large final-month P&L spike vs single-month default
      if (!decided && j.periodRole === "fy_end" && nonBoundaryStats.count === 0) {
        const acctPlByYm = plMap[normAcc] && typeof plMap[normAcc] === "object" ? plMap[normAcc] : {};
        const otherActiveAcctAbs = otherObservedFyYms
          .map((ym) => Math.abs(acctPlByYm[ym] || 0))
          .filter((v) => v >= 1);
        const medianOtherAcctAbs = median_(otherActiveAcctAbs);
        if (
          otherActiveAcctAbs.length >= 4 &&
          medianOtherAcctAbs > 0 &&
          absAmt >= medianOtherAcctAbs * 4 &&
          absAmt >= 250
        ) {
          rec = "spread_fy";
          confidence = "medium";
          reason = `Large final-month adjustment (${Math.round(absAmt / medianOtherAcctAbs)}× typical monthly ${ln.accountName} spend) with no recurring monthly journal history.`;
          decided = true;
        }
      }

      return {
        ...ln,
        recommendedTreatment: rec,
        recommendationConfidence: confidence,
        recommendationReason: reason,
      };
    });

    return { ...j, lines: nextLines };
  });
}

const ACTIONED_YE_JOURNAL_DETAIL_RE_ =
  /(?:Driven by actioned year-end journal\b|Updated by actioned year-end journal\b|\[Ref:\s*YE-SPREAD\]|Year-end journal spread\s*\(1\/12 of FY\))/i;
const ACTIONED_YE_SOURCE_PERIOD_RE_ =
  /Driven by actioned year-end journal\s*\([^)]*period\s+(\d{4}-\d{2})\)/i;
const BOUNDARY_MANUAL_JOURNAL_DETAIL_RE_ =
  /(?:\[Ref:\s*Manual Journal\b|\bmanual\s+journal\b|\bYE\s+Adjustment\b|\byear[\s-]*end\s+journal\b)/i;

/**
 * Classifies whether a `retroactive_outgoings_update` alert was driven by an
 * actioned year-end journal (e.g. `spread_fy` / `exclude` during sync) or by a
 * manual journal posted in a financial-year boundary month (Month 12 / Month 1).
 * Mid-year routine manual journals and ordinary bills return `isYeJournalDriven: false`.
 */
export function classifyRetroactiveOutgoingsYeJournalLink({
  summary = "",
  details = "",
  fyStartDateRaw = "",
  existingMetadata = null,
} = {}) {
  const meta = existingMetadata && typeof existingMetadata === "object" ? existingMetadata : {};
  const summaryStr = String(summary || meta.summary || "");
  const detailStr = String(details || meta.details || "");
  const ymMatch = /\b(\d{4}-\d{2})\b/.exec(summaryStr) || /\b(\d{4}-\d{2})\b/.exec(detailStr);
  const alertPeriodYm = ymMatch ? ymMatch[1] : "";

  const existingOrigin = String(meta.yeJournalOrigin || "").trim();
  if (existingOrigin === "actioned_ye_journal" || existingOrigin === "boundary_manual_journal") {
    return {
      isYeJournalDriven: true,
      yeJournalOrigin: existingOrigin,
      yeJournalLabel: String(
        meta.yeJournalLabel ||
          (existingOrigin === "actioned_ye_journal"
            ? "Updated by actioned year-end journal"
            : "Includes financial-year boundary manual journal")
      ),
      yeJournalPeriodYm: String(meta.yeJournalPeriodYm || alertPeriodYm || "").trim(),
    };
  }

  if (ACTIONED_YE_JOURNAL_DETAIL_RE_.test(detailStr)) {
    let yeJournalPeriodYm = alertPeriodYm;
    const embeddedPeriod = ACTIONED_YE_SOURCE_PERIOD_RE_.exec(detailStr);
    if (embeddedPeriod) {
      yeJournalPeriodYm = embeddedPeriod[1];
    } else if (alertPeriodYm && fyStartDateRaw) {
      const fyStartMonth1 = parseFyStartMonth1(fyStartDateRaw);
      const bInfo = classifyFyBoundaryMonth(alertPeriodYm, fyStartMonth1);
      if (!bInfo.isBoundary && bInfo.fyStartYm) {
        yeJournalPeriodYm = addMonthsToYm(bInfo.fyStartYm, 11) || alertPeriodYm;
      }
    }
    return {
      isYeJournalDriven: true,
      yeJournalOrigin: "actioned_ye_journal",
      yeJournalLabel: "Updated by actioned year-end journal",
      yeJournalPeriodYm,
    };
  }

  if (fyStartDateRaw && YM_RE.test(alertPeriodYm)) {
    const fyStartMonth1 = parseFyStartMonth1(fyStartDateRaw);
    const bInfo = classifyFyBoundaryMonth(alertPeriodYm, fyStartMonth1);
    if (bInfo.isBoundary && BOUNDARY_MANUAL_JOURNAL_DETAIL_RE_.test(detailStr)) {
      return {
        isYeJournalDriven: true,
        yeJournalOrigin: "boundary_manual_journal",
        yeJournalLabel: "Includes financial-year boundary manual journal",
        yeJournalPeriodYm: alertPeriodYm,
      };
    }
  }

  return {
    isYeJournalDriven: false,
    yeJournalOrigin: "",
    yeJournalLabel: "",
    yeJournalPeriodYm: "",
  };
}
