// @ts-check
/**
 * ============================================================================
 * PULSE PHASE 4 (0076) — UNIFIED RETAINER BIDIRECTIONAL SHEET BRIDGE CODEC
 * ============================================================================
 * Projects non-trivial unified retainers (rate-tier changes, pauses, PL
 * switches, billing groups, manual overrides, or >3 items/period) onto
 * individual monthly Google Sheet `Confirmed` rows tagged with
 * `[UnifiedRetainer] ...` so legacy `ConfCalcs` formulas compute exact
 * monthly recognition/cost/VAT/cash without smearing >1.5x invoices across
 * multiple months.
 *
 * Inbound Sheet Bridge reads collapse tagged rows back onto the single
 * canonical `pulse_jobs` parent row + `pulse_retainer_periods` in Supabase.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15, 17).
 * ============================================================================
 */

import {
  formatYmShortLabel,
  normalizeRateTiers,
  readRetainerPeriodLifecycle,
  resolveEffectiveTierForYm,
  ymCompare,
  ymToStartEndDates,
} from "../../utils/retainerLifecycleEngine.js";
import { parseJobDateToYmdParts } from "../../utils/jobRecognitionScheduleEngine.js";
import { isPlaceholderExpense, isPlaceholderInvoice } from "../../utils/helpers.js";
import { isWave10DirectCostsV2Active, resolveDirectCostsSettings } from "../calcEngine/wave10DirectCostsVersion.js";
import { readExpenseCostCategory } from "../directCostsV2SchemaStatus.js";
import { splitScheduledDirectCostProRata } from "../calcEngine/directCostsV2Helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/sheetBridge/unifiedRetainerBridgeCodec.js must never run in browser code."
  );
}

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const toNum_ = (v, fallback = 0) => {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const TAG_RE =
  /^\[UnifiedRetainer\]\s*(.*?)\s*\|\s*job:([0-9a-f0-9-]{36})\s*\|\s*ym:(\d{4}-\d{2})(?:\s*\|\s*overflow:(\d+))?$/i;

function resolveJobFxMult_(job, tenantKeyInfo) {
  const primaryCurrency = String(tenantKeyInfo?.primary_currency || "GBP").trim().toUpperCase();
  const jobCurrency = String(
    job?.currency_code || job?.raw_scalars?.currencyCode || job?.raw_scalars?.currency || ""
  ).trim().toUpperCase();
  const rawJobFx = Number(
    job?.fx_rate ?? job?.exchange_rate ?? job?.currency_rate ?? job?.raw_scalars?.exchangeRate ?? job?.raw_scalars?.fxRate
  );
  return jobCurrency && jobCurrency !== primaryCurrency && Number.isFinite(rawJobFx) && rawJobFx > 0
    ? rawJobFx
    : 1;
}

function resolveItemFxMult_(item, fxMult, primaryCurrency, isInv) {
  const cur = String(item?.currency_code || "").trim().toUpperCase();
  const inHome = Boolean(
    (isInv ? item?.accounting_invoice_id : item?.accounting_direct_cost_id) ||
      item?.is_synced ||
      (cur && cur === primaryCurrency)
  );
  return fxMult !== 1 && !inHome ? fxMult : 1;
}

const PRESERVED_CLEARED_SCALAR_KEYS = new Set([
  "0", "1", "2", "3", "30", "32", "33", "34", "35", "36", "37", "38", "39",
]);

/**
 * Parses a `[UnifiedRetainer]` Sheet Bridge tag back to its canonical job identity.
 * @param {any} raw
 * @returns {{ baseJobName: string, jobId: string, periodYm: string, overflowIdx: number } | null}
 */
export function parseUnifiedRetainerBridgeTag(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const m = TAG_RE.exec(s);
  if (!m) return null;
  return {
    baseJobName: String(m[1] || "").trim(),
    jobId: String(m[2] || "").trim(),
    periodYm: String(m[3] || "").trim(),
    overflowIdx: m[4] ? Math.max(0, parseInt(m[4], 10) || 0) : 0,
  };
}

/**
 * @param {any} inv
 * @returns {boolean}
 */
function isNonEmptyInv_(inv) {
  if (!inv) return false;
  return (
    !isPlaceholderInvoice(inv) ||
    Math.abs(toNum_(inv.amount, 0)) > 1e-9 ||
    Boolean(String(inv.invoice_ref || "").trim())
  );
}

/**
 * @param {any} exp
 * @returns {boolean}
 */
function isNonEmptyExp_(exp) {
  if (!exp) return false;
  return (
    !isPlaceholderExpense(exp) ||
    Math.abs(toNum_(exp.amount, 0)) > 1e-9 ||
    Boolean(String(exp.description || "").trim())
  );
}

/**
 * @param {any[]} rateTiers
 * @param {any} seriesRecord
 * @returns {any[]}
 */
function resolveRawTiers_(rateTiers, seriesRecord) {
  if (Array.isArray(rateTiers) && rateTiers.length > 0) return rateTiers;
  if (Array.isArray(seriesRecord?.metadata?._rateTiers)) return seriesRecord.metadata._rateTiers;
  return [];
}

/**
 * @param {any} job
 * @param {any[]} periods
 * @param {any[]} invoices
 * @param {any[]} expenses
 */
function groupItemsByPeriod_(job, periods, invoices, expenses) {
  const sortedPeriods = [...(periods || [])].sort(
    (a, b) =>
      (Number(a.period_index) || 0) - (Number(b.period_index) || 0) ||
      ymCompare(String(a.period_ym || ""), String(b.period_ym || ""))
  );
  const periodById = new Map(sortedPeriods.map((p) => [p.id, p]));
  const periodByOffset = new Map();
  sortedPeriods.forEach((p, idx) => {
    const mo = Number(p?.metadata?.sourceRowOffset);
    const off = Number.isInteger(mo) && mo > 0
      ? mo
      : (p.period_index != null && Number.isFinite(Number(p.period_index)) ? Number(p.period_index) : idx) + 1;
    periodByOffset.set(off, p);
  });

  const invsByPeriodId = new Map(sortedPeriods.map((p) => [p.id, []]));
  const expsByPeriodId = new Map(sortedPeriods.map((p) => [p.id, []]));

  const resolvePeriodForItem_ = (item) => {
    if (item?.retainer_period_id && periodById.has(item.retainer_period_id)) {
      return periodById.get(item.retainer_period_id);
    }
    const ro = Number(item?.row_offset);
    if (Number.isInteger(ro) && ro > 0 && periodByOffset.has(ro)) {
      return periodByOffset.get(ro);
    }
    return null;
  };

  for (const inv of invoices || []) {
    if (!inv) continue;
    const p = resolvePeriodForItem_(inv);
    if (p) invsByPeriodId.get(p.id).push(inv);
  }
  for (const exp of expenses || []) {
    if (!exp) continue;
    const p = resolvePeriodForItem_(exp);
    if (p) expsByPeriodId.get(p.id).push(exp);
  }

  return { sortedPeriods, invsByPeriodId, expsByPeriodId };
}

/**
 * Determines whether a Confirmed Fixed Retainer requires per-period expansion
 * when projecting outbound to Google Sheets so legacy `ConfCalcs` formulas match
 * Supabase to the penny.
 *
 * @param {object} params
 * @param {any} params.job
 * @param {any[]} [params.periods]
 * @param {any[]} [params.invoices]
 * @param {any[]} [params.expenses]
 * @param {any} [params.seriesRecord]
 * @param {any[]} [params.rateTiers]
 * @param {any} [params.tenantKeyInfo]
 * @returns {boolean}
 */
export function shouldExpandUnifiedRetainerForBridge({
  job,
  periods = [],
  invoices = [],
  expenses = [],
  seriesRecord = null,
  rateTiers = [],
  tenantKeyInfo = null,
}) {
  if (!job || String(job.tab_type || "confirmed").toLowerCase() === "pipeline") return false;
  if (!Array.isArray(periods) || periods.length === 0) return false;
  if (!String(job.job_type || "").toLowerCase().includes("retainer")) return false;
  if (String(job.uneven_split || "").trim()) return false;

  const rawTiers = resolveRawTiers_(rateTiers, seriesRecord);
  const normalizedTiers = normalizeRateTiers(rawTiers, seriesRecord, job);

  const isUnified =
    rawTiers.length > 1 ||
    normalizedTiers.some((t) => t.tierStatus === "paused") ||
    periods.some((p) => {
      const lc = readRetainerPeriodLifecycle(p);
      return (
        lc.periodStatus === "paused" ||
        lc.periodStatus === "closed_pin" ||
        Boolean(lc.billingGroupKey) ||
        p?.metadata?.unifiedPeriodAnchor === true
      );
    });
  if (!isUnified) return false;

  const basePl = String(job.product_line || "").trim();
  if (
    normalizedTiers.length > 1 ||
    normalizedTiers.some((t) => t.tierStatus === "paused" || (t.productLine && t.productLine !== basePl))
  ) {
    return true;
  }

  const fxMult = resolveJobFxMult_(job, tenantKeyInfo);
  const baseRev = toNum_(job.revenue, 0) * fxMult;
  const baseDc = toNum_(job.direct_costs, 0) * fxMult;
  for (const p of periods) {
    const lc = readRetainerPeriodLifecycle(p);
    if (lc.periodStatus === "paused" || Boolean(lc.billingGroupKey)) return true;
    if (
      lc.isManualOverride ||
      p?.metadata?.revenueOverridden ||
      p?.metadata?.directCostOverridden ||
      Math.abs(toNum_(p.revenue, 0) * fxMult - baseRev) > 0.01 ||
      Math.abs(toNum_(p.direct_costs, 0) * fxMult - baseDc) > 0.01
    ) {
      return true;
    }
  }

  const { sortedPeriods, invsByPeriodId, expsByPeriodId } = groupItemsByPeriod_(job, periods, invoices, expenses);
  for (const p of sortedPeriods) {
    const nonEmptyInvs = (invsByPeriodId.get(p.id) || []).filter(isNonEmptyInv_).length;
    const nonEmptyExps = (expsByPeriodId.get(p.id) || []).filter(isNonEmptyExp_).length;
    if (nonEmptyInvs > 3 || nonEmptyExps > 3) return true;
  }

  return false;
}

/**
 * Expands eligible unified retainers into individual monthly Google Sheet rows
 * (`[UnifiedRetainer]` codec) while leaving Supabase tables untouched.
 *
 * @param {object} params
 * @param {any[]} [params.jobs]
 * @param {Map<string, any[]> | null} [params.invoicesByJobId]
 * @param {Map<string, any[]> | null} [params.expensesByJobId]
 * @param {Map<string, any[]> | null} [params.retainerPeriodsByJobId]
 * @param {Map<string, any> | null} [params.seriesById]
 * @param {Map<string, any[]> | null} [params.retainerRateTiersBySeriesId]
 * @param {Map<string, any> | null} [params.bridgeLayoutByEntityKey]
 * @param {any} [params.tenantKeyInfo]
 */
export function expandUnifiedRetainersForSheetBridge({
  jobs = [],
  invoicesByJobId = null,
  expensesByJobId = null,
  retainerPeriodsByJobId = null,
  seriesById = null,
  retainerRateTiersBySeriesId = null,
  bridgeLayoutByEntityKey = null,
  tenantKeyInfo = null,
}) {
  const nextJobs = [];
  const nextInvsByJob = new Map(invoicesByJobId instanceof Map ? invoicesByJobId : []);
  const nextExpsByJob = new Map(expensesByJobId instanceof Map ? expensesByJobId : []);
  const nextPeriodsByJob = new Map(retainerPeriodsByJobId instanceof Map ? retainerPeriodsByJobId : []);
  const extraRangesToClear = [];

  const isWave10V2 = isWave10DirectCostsV2Active(tenantKeyInfo);
  const dcCfg = isWave10V2 ? resolveDirectCostsSettings(tenantKeyInfo) : null;
  const defBucket = dcCfg && !dcCfg.useDirectContractorCosts && dcCfg.useDirectPassthroughCosts ? "passthrough" : "contractor";

  const noEndMonths = Math.max(
    1,
    Math.trunc(
      Number(
        tenantKeyInfo?.no_end_date_retainer_months ??
          tenantKeyInfo?.date_adjustment_rules?.noEndDateRetainerMonths
      ) || 18
    )
  );

  for (const job of jobs || []) {
    if (!job) continue;
    const periods =
      retainerPeriodsByJobId instanceof Map && job.id && retainerPeriodsByJobId.has(job.id)
        ? retainerPeriodsByJobId.get(job.id) || []
        : [];
    const invs =
      invoicesByJobId instanceof Map && job.id && invoicesByJobId.has(job.id)
        ? invoicesByJobId.get(job.id) || []
        : Array.isArray(job.invoices)
          ? job.invoices
          : [];
    const exps =
      expensesByJobId instanceof Map && job.id && expensesByJobId.has(job.id)
        ? expensesByJobId.get(job.id) || []
        : Array.isArray(job.expenses)
          ? job.expenses
          : [];
    const seriesRecord =
      seriesById instanceof Map && job.retainer_series_id ? seriesById.get(job.retainer_series_id) || null : null;
    const rateTiers =
      retainerRateTiersBySeriesId instanceof Map && job.retainer_series_id
        ? retainerRateTiersBySeriesId.get(job.retainer_series_id) || []
        : [];

    if (
      !shouldExpandUnifiedRetainerForBridge({
        job,
        periods,
        invoices: invs,
        expenses: exps,
        seriesRecord,
        rateTiers,
        tenantKeyInfo,
      })
    ) {
      nextJobs.push(job);
      continue;
    }

    const rawTiers = resolveRawTiers_(rateTiers, seriesRecord);
    const normalizedTiers = normalizeRateTiers(rawTiers, seriesRecord, job);
    const primaryCurrency = String(tenantKeyInfo?.primary_currency || "GBP").trim().toUpperCase();
    const fxMult = resolveJobFxMult_(job, tenantKeyInfo);
    const baseRev = toNum_(job.revenue, 0) * fxMult;
    const baseDc = toNum_(job.direct_costs, 0) * fxMult;

    const { sortedPeriods, invsByPeriodId, expsByPeriodId } = groupItemsByPeriod_(job, periods, invs, exps);

    // Match `services/calcEngine/jobVectors.js` lines 1228-1360 verbatim
    const bgAgg = new Map();
    const enriched = sortedPeriods.map((periodRec) => {
      const lc = readRetainerPeriodLifecycle(periodRec);
      const periodYm =
        String(periodRec.period_ym || "").trim() ||
        parseJobDateToYmdParts(periodRec.start_date)?.ym ||
        "";
      const tier = periodYm ? resolveEffectiveTierForYm(normalizedTiers, periodYm) : null;
      const cInvs = invsByPeriodId.get(periodRec.id) || [];
      const cExps = expsByPeriodId.get(periodRec.id) || [];
      let invNetSum = 0;
      for (const inv of cInvs) {
        if (!inv) continue;
        const invFx = resolveItemFxMult_(inv, fxMult, primaryCurrency, true);
        invNetSum += (toNum_(inv.amount, 0) - toNum_(inv.of_which_recharged, 0)) * invFx;
      }
      let expSum = 0;
      let expContrSum = 0;
      let expPtSum = 0;
      for (const ex of cExps) {
        const expFx = resolveItemFxMult_(ex, fxMult, primaryCurrency, false);
        const amt = toNum_(ex?.amount, 0) * expFx;
        expSum += amt;
        if (readExpenseCostCategory(ex, defBucket) === "passthrough") expPtSum += amt;
        else expContrSum += amt;
      }
      const bgKey = lc.billingGroupKey || "";
      const tierRevHome = tier?.monthlyRevenue != null ? toNum_(tier.monthlyRevenue, 0) * fxMult : null;
      const periodRevHome = periodRec?.revenue != null ? toNum_(periodRec.revenue, 0) * fxMult : null;
      const basePeriodTargetRev =
        lc.periodStatus === "paused"
          ? 0
          : lc.isManualOverride || lc.periodStatus === "closed_pin" || periodRec?.metadata?.revenueOverridden
            ? (periodRevHome != null ? periodRevHome : (tierRevHome ?? baseRev))
            : toNum_(periodRec?.revenue, 0) > 0
              ? periodRevHome
              : tierRevHome ?? baseRev;
      const info = { periodRec, lc, periodYm, tier, cInvs, cExps, invNetSum, expSum, expContrSum, expPtSum, bgKey, basePeriodTargetRev };
      if (bgKey) {
        if (!bgAgg.has(bgKey)) {
          bgAgg.set(bgKey, {
            groupNetFee: 0,
            groupHasInvoices: false,
            groupExpSum: 0,
            groupExpContrSum: 0,
            groupExpPtSum: 0,
            groupHasExpenses: false,
            activeMembers: [],
            lockedRevSum: 0,
            unlockedWeightSum: 0,
          });
        }
        const g = bgAgg.get(bgKey);
        if (cInvs.length > 0) {
          g.groupHasInvoices = true;
          g.groupNetFee += invNetSum;
        }
        if (cExps.length > 0) {
          g.groupHasExpenses = true;
          g.groupExpSum += expSum;
          g.groupExpContrSum += expContrSum;
          g.groupExpPtSum += expPtSum;
        }
        if (lc.periodStatus !== "paused") {
          g.activeMembers.push(info);
          if (lc.periodStatus === "closed_pin" || lc.isManualOverride) {
            g.lockedRevSum += basePeriodTargetRev;
          } else {
            g.unlockedWeightSum += Math.max(0, basePeriodTargetRev);
          }
        }
      }
      return info;
    });

    const jobPinRow =
      bridgeLayoutByEntityKey instanceof Map && job.id
        ? bridgeLayoutByEntityKey.get(`job:${job.id}`)?.sheet_row_num
        : null;
    const baseRowRaw = jobPinRow ?? job.sheet_row_num;
    const baseRowNum = Number.isInteger(Number(baseRowRaw)) && Number(baseRowRaw) >= 2 ? Number(baseRowRaw) : null;
    if (baseRowNum !== null) {
      extraRangesToClear.push({
        startRowNum: baseRowNum,
        endRowNum: baseRowNum + Math.max(0, Number(job.sheet_child_row_count) || 0),
      });
    }

    const bookingMonths = job.no_end_date ? noEndMonths : sortedPeriods.length;
    const cleanPreservedScalars = {};
    if (job.raw_scalars && typeof job.raw_scalars === "object") {
      for (const [k, v] of Object.entries(job.raw_scalars)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        if (PRESERVED_CLEARED_SCALAR_KEYS.has(k)) continue;
        cleanPreservedScalars[k] = v;
      }
    }

    let rowCursor = 0;
    for (let pSortIdx = 0; pSortIdx < enriched.length; pSortIdx++) {
      const info = enriched[pSortIdx];
      const { periodRec, lc, periodYm, tier, cInvs, cExps, invNetSum, expSum, expContrSum, expPtSum, bgKey, basePeriodTargetRev } = info;

      let cEt = 0;
      let cEw = 0;
      let cEwContr = 0;
      let cEwPt = 0;
      const splitScheduled_ = (amt) => {
        const tC = toNum_(tier?.monthlyContractorCosts, 0);
        const tP = toNum_(tier?.monthlyPassthroughCosts, 0);
        if (tC + tP > 0) return splitScheduledDirectCostProRata(amt, tC, tP);
        const jC = toNum_(job?.jc_contractor_costs, 0);
        const jP = toNum_(job?.jc_external_costs, 0);
        if (jC + jP > 0) return splitScheduledDirectCostProRata(amt, jC, jP);
        return defBucket === "passthrough" ? splitScheduledDirectCostProRata(amt, 0, 1) : splitScheduledDirectCostProRata(amt, 1, 0);
      };
      if (lc.periodStatus === "paused") {
        cEt = 0;
        cEw = 0;
        cEwContr = 0;
        cEwPt = 0;
      } else if (bgKey && bgAgg.has(bgKey)) {
        const g = bgAgg.get(bgKey);
        if (lc.periodStatus === "closed_pin" || lc.isManualOverride) {
          cEt = basePeriodTargetRev;
        } else if (g.groupHasInvoices) {
          const openPool = g.groupNetFee - g.lockedRevSum;
          const unlockedCount = g.activeMembers.filter(
            (m) => m.lc.periodStatus !== "closed_pin" && !m.lc.isManualOverride
          ).length;
          cEt =
            g.unlockedWeightSum > 0
              ? openPool * (Math.max(0, basePeriodTargetRev) / g.unlockedWeightSum)
              : unlockedCount > 0
                ? openPool / unlockedCount
                : 0;
        } else {
          cEt = basePeriodTargetRev;
        }
        const periodDcHome = toNum_(periodRec?.direct_costs, 0) * fxMult;
        const tierDcHome = tier?.monthlyDirectCosts != null ? toNum_(tier.monthlyDirectCosts, 0) * fxMult : null;
        if (lc.periodStatus === "closed_pin" || lc.isManualOverride || periodRec?.metadata?.directCostOverridden) {
          cEw = periodDcHome;
          const sp = splitScheduled_(cEw);
          cEwContr = sp.contractor;
          cEwPt = sp.passthrough;
        } else if (g.groupHasExpenses && g.activeMembers.length > 0) {
          cEw = g.groupExpSum / g.activeMembers.length;
          cEwContr = g.groupExpContrSum / g.activeMembers.length;
          cEwPt = g.groupExpPtSum / g.activeMembers.length;
        } else {
          cEw = toNum_(periodRec?.direct_costs, 0) > 0
            ? periodDcHome
            : tierDcHome ?? baseDc;
          const sp = splitScheduled_(cEw);
          cEwContr = sp.contractor;
          cEwPt = sp.passthrough;
        }
      } else {
        if (cInvs.length > 0 && lc.periodStatus !== "closed_pin") {
          cEt = invNetSum;
        } else {
          cEt = basePeriodTargetRev;
        }
        if (cExps.length > 0 && lc.periodStatus !== "closed_pin") {
          cEw = expSum;
          cEwContr = expContrSum;
          cEwPt = expPtSum;
        } else if (
          lc.isManualOverride ||
          lc.periodStatus === "closed_pin" ||
          periodRec?.metadata?.directCostOverridden ||
          periodRec?.metadata?.unifiedPeriodAnchor === true
        ) {
          cEw = toNum_(periodRec?.direct_costs, 0) * fxMult;
          const sp = splitScheduled_(cEw);
          cEwContr = sp.contractor;
          cEwPt = sp.passthrough;
        } else {
          cEw = tier?.monthlyDirectCosts != null ? toNum_(tier.monthlyDirectCosts, 0) * fxMult : baseDc;
          const sp = splitScheduled_(cEw);
          cEwContr = sp.contractor;
          cEwPt = sp.passthrough;
        }
      }

      const { startSheetDate: fbStart, endSheetDate: fbEnd } = /^\d{4}-\d{2}$/.test(periodYm)
        ? ymToStartEndDates(periodYm)
        : { startSheetDate: "", endSheetDate: "" };
      const pStart = String(periodRec.start_date || fbStart || "").trim();
      const pEnd = String(periodRec.end_date || fbEnd || "").trim();
      const ymLabel = formatYmShortLabel(periodYm) || periodYm || `M${pSortIdx + 1}`;
      const effPl = String(tier?.productLine || periodRec?.product_line || job.product_line || "").trim();
      const chunkCount = Math.max(1, Math.ceil(Math.max(cInvs.length, cExps.length) / 3));

      for (let chunkIdx = 0; chunkIdx < chunkCount; chunkIdx++) {
        const synId = `${job.id}__ur_${pSortIdx}_${chunkIdx}`;
        const chunkFormulas = {};
        if (chunkIdx === 0 && periodRec?.metadata?.sheetCellFormulas && typeof periodRec.metadata.sheetCellFormulas === "object") {
          for (const [colKey, fv] of Object.entries(periodRec.metadata.sheetCellFormulas)) {
            if (colKey === "__proto__" || colKey === "constructor" || colKey === "prototype") continue;
            const fs = String(fv || "").trim();
            if (!fs.startsWith("=")) continue;
            const isCrossTab = fs.includes("!");
            const isPureArithmetic = !/[A-Za-z_!$:]/.test(fs.slice(1));
            if (isCrossTab || isPureArithmetic) {
              if (isWave10V2 && colKey === "33") {
                const isSumFormula = /k\d+\+.*q\d+/i.test(fs.replace(/\s+/g, ""));
                if (!isSumFormula) {
                  chunkFormulas[defBucket === "passthrough" ? "0:16" : "0:10"] = fs;
                }
              } else {
                chunkFormulas[`0:${colKey}`] = fs;
              }
            }
          }
        }
        const stripRowCoordFormulas_ = (rawFormulas) => {
          const out = {};
          if (!rawFormulas || typeof rawFormulas !== "object") return out;
          for (const [k, fv] of Object.entries(rawFormulas)) {
            if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
            const fs = String(fv || "").trim();
            if (!fs.startsWith("=")) continue;
            if (fs.includes("!") || !/[A-Za-z_!$:]/.test(fs.slice(1))) {
              out[k] = fs;
            }
          }
          return out;
        };
        const chunkInvs = cInvs.slice(chunkIdx * 3, chunkIdx * 3 + 3).map((inv, idxInChunk) => {
          const invFx = resolveItemFxMult_(inv, fxMult, primaryCurrency, true);
          return {
            ...inv,
            id: `${inv.id}__ur_${pSortIdx}_${chunkIdx}_${idxInChunk}`,
            job_id: synId,
            row_offset: 0,
            slot_index: idxInChunk,
            ...(invFx !== 1
              ? {
                  amount: ROUND2(toNum_(inv.amount, 0) * invFx),
                  of_which_recharged: ROUND2(toNum_(inv.of_which_recharged, 0) * invFx),
                }
              : {}),
            custom_formulas: stripRowCoordFormulas_(inv.custom_formulas),
            semantic_formulas: {},
          };
        });
        const chunkExps = cExps.slice(chunkIdx * 3, chunkIdx * 3 + 3).map((exp, idxInChunk) => {
          const expFx = resolveItemFxMult_(exp, fxMult, primaryCurrency, false);
          return {
            ...exp,
            id: `${exp.id}__ur_${pSortIdx}_${chunkIdx}_${idxInChunk}`,
            job_id: synId,
            row_offset: 0,
            slot_index: idxInChunk,
            ...(expFx !== 1 ? { amount: ROUND2(toNum_(exp.amount, 0) * expFx) } : {}),
            custom_formulas: stripRowCoordFormulas_(exp.custom_formulas),
            semantic_formulas: {},
          };
        });

        const projJob = {
          ...job,
          id: synId,
          sheet_row_num: baseRowNum !== null ? baseRowNum + rowCursor : null,
          sheet_child_row_count: 0,
          job_name:
            chunkIdx === 0
              ? `${job.job_name} - ${ymLabel}`
              : `${job.job_name} - ${ymLabel} (cont. ${chunkIdx + 1})`,
          uneven_split:
            chunkIdx === 0
              ? `[UnifiedRetainer] ${job.job_name} | job:${job.id} | ym:${periodYm}`
              : `[UnifiedRetainer] ${job.job_name} | job:${job.id} | ym:${periodYm} | overflow:${chunkIdx}`,
          revenue: chunkIdx === 0 ? ROUND2(cEt) : 0,
          direct_costs: chunkIdx === 0 ? ROUND2(cEw) : 0,
          ...(isWave10V2
            ? chunkIdx > 0
              ? { jc_contractor_costs: null, jc_external_costs: null, job_costing_opt_out: true }
              : {
                  jc_contractor_costs:
                    ROUND2(cEwContr) === 0 && !chunkFormulas["0:10"]
                      ? (dcCfg && dcCfg.jobCostingPct > 0 ? 0 : null)
                      : ROUND2(cEwContr),
                  jc_external_costs:
                    ROUND2(cEwPt) === 0 && !chunkFormulas["0:16"] ? null : ROUND2(cEwPt),
                  job_costing_opt_out:
                    ROUND2(cEwContr) === 0 && !chunkFormulas["0:10"] ? true : Boolean(job.job_costing_opt_out),
                }
            : {}),
          product_line: effPl,
          vat_applicable: String(periodRec.vat_applicable || job.vat_applicable || "Yes").trim() || "Yes",
          job_type: "Retainer",
          start_date: pStart,
          end_date: pEnd,
          no_end_date: false,
          date_confirmed: chunkIdx === 0 && job.date_confirmed && pSortIdx < bookingMonths ? job.date_confirmed : "",
          raw_scalars: cleanPreservedScalars,
          extra_fields: {},
          custom_formulas: chunkFormulas,
        };

        nextJobs.push(projJob);
        nextInvsByJob.set(synId, chunkInvs);
        nextExpsByJob.set(synId, chunkExps);
        nextPeriodsByJob.set(synId, []);
        rowCursor++;
      }
    }
  }

  return {
    jobs: nextJobs,
    invoicesByJobId: nextInvsByJob,
    expensesByJobId: nextExpsByJob,
    retainerPeriodsByJobId: nextPeriodsByJob,
    extraRangesToClear,
  };
}

/**
 * Computes the 0-based row offset from `job.sheet_row_num` at which a confirmed
 * retainer period sits on the paired Google Sheet tab so `_formulaOverrides`
 * keys match `loadFormulaOverridesByTab_` (`r0 = (job.sheet_row_num - 1) + offset`).
 *
 * For `[UnifiedRetainer]` expanded retainers (`shouldExpandUnifiedRetainerForBridge`),
 * there is no separate parent header row and `rowCursor` starts at `0`, advancing by
 * each period's chunk span (`ceil(max(invCount, expCount) / 3)`).
 * For standard fixed retainers, child rows sit at `fallbackRowOffset` directly.
 *
 * @param {object} params
 * @param {any} params.job
 * @param {any[]} [params.periods]
 * @param {any[] | null} [params.preEditPeriods]
 * @param {any[]} [params.invoices]
 * @param {any[]} [params.expenses]
 * @param {any} [params.seriesRecord]
 * @param {any[]} [params.rateTiers]
 * @param {any} [params.tenantKeyInfo]
 * @param {string | null} [params.targetPeriodId]
 * @param {string} [params.targetPeriodYm]
 * @param {number} [params.fallbackRowOffset]
 * @returns {number}
 */
export function computeRetainerPeriodBridgeRowOffset({
  job,
  periods = [],
  preEditPeriods = null,
  invoices = [],
  expenses = [],
  seriesRecord = null,
  rateTiers = [],
  tenantKeyInfo = null,
  targetPeriodId = null,
  targetPeriodYm = "",
  fallbackRowOffset = 0,
}) {
  const safeFallback =
    Number.isInteger(Number(fallbackRowOffset)) && Number(fallbackRowOffset) >= 0
      ? Number(fallbackRowOffset)
      : 0;
  const isExpanded =
    shouldExpandUnifiedRetainerForBridge({
      job,
      periods,
      invoices,
      expenses,
      seriesRecord,
      rateTiers,
      tenantKeyInfo,
    }) ||
    (Array.isArray(preEditPeriods) &&
      shouldExpandUnifiedRetainerForBridge({
        job,
        periods: preEditPeriods,
        invoices,
        expenses,
        seriesRecord,
        rateTiers,
        tenantKeyInfo,
      }));
  if (!isExpanded) return safeFallback;

  const cleanTargetYm = String(targetPeriodYm || "").trim();
  const findCursor_ = (periodList) => {
    const { sortedPeriods, invsByPeriodId, expsByPeriodId } = groupItemsByPeriod_(
      job,
      periodList,
      invoices,
      expenses
    );
    let rowCursor = 0;
    for (const p of sortedPeriods) {
      const pYm = String(p?.period_ym || "").trim();
      if ((targetPeriodId && p?.id === targetPeriodId) || (cleanTargetYm && pYm === cleanTargetYm)) {
        return rowCursor;
      }
      const invLen = (invsByPeriodId.get(p.id) || []).length;
      const expLen = (expsByPeriodId.get(p.id) || []).length;
      rowCursor += Math.max(1, Math.ceil(Math.max(invLen, expLen) / 3));
    }
    return null;
  };

  const matched =
    findCursor_(periods) ?? (Array.isArray(preEditPeriods) ? findCursor_(preEditPeriods) : null);
  if (matched !== null) return matched;
  return Math.max(0, (Number(fallbackRowOffset) || 1) - 1);
}

/**
 * Collapses `[UnifiedRetainer]` Google Sheet rows back into their single
 * canonical `pulse_jobs` parent row + child offsets during inbound sync.
 *
 * @param {object} params
 * @param {any[]} [params.parsedJobs]
 * @param {any[]} [params.existingJobs]
 * @param {any[]} [params.existingPeriods]
 * @param {any[]} [params.existingSeries]
 * @param {any} [params.tenantKeyInfo]
 * @returns {any[]}
 */
export function collapseInboundUnifiedRetainersFromSheetBridge({
  parsedJobs = [],
  existingJobs = [],
  existingPeriods = [],
  existingSeries = [],
  tenantKeyInfo = null,
}) {
  if (!Array.isArray(parsedJobs) || parsedJobs.length === 0) return parsedJobs;

  const existingJobById = new Map((existingJobs || []).filter((j) => j?.id).map((j) => [j.id, j]));
  const existingSeriesById = new Map((existingSeries || []).filter((s) => s?.id).map((s) => [s.id, s]));
  const periodsByJobAndYm = new Map();
  for (const p of existingPeriods || []) {
    if (!p?.job_id || !p?.period_ym) continue;
    periodsByJobAndYm.set(`${p.job_id}:${String(p.period_ym).trim()}`, p);
  }

  /** @type {Map<string, Array<{ pj: any, tag: { baseJobName: string, jobId: string, periodYm: string, overflowIdx: number } }>>} */
  const groups = new Map();
  for (const pj of parsedJobs) {
    const tag = parseUnifiedRetainerBridgeTag(pj?.uneven_split);
    if (!tag || !existingJobById.has(tag.jobId)) continue;
    if (!groups.has(tag.jobId)) groups.set(tag.jobId, []);
    groups.get(tag.jobId).push({ pj, tag });
  }
  if (groups.size === 0) return parsedJobs;

  const emittedJobs = new Set();
  const out = [];

  for (const pj of parsedJobs) {
    const tag = parseUnifiedRetainerBridgeTag(pj?.uneven_split);
    if (!tag || !groups.has(tag.jobId)) {
      out.push(pj);
      continue;
    }
    if (emittedJobs.has(tag.jobId)) continue;
    emittedJobs.add(tag.jobId);

    const existingJob = existingJobById.get(tag.jobId);
    const fxMult = resolveJobFxMult_(existingJob, tenantKeyInfo);
    const preservedSeriesId = existingJob.retainer_series_id || null;
    const preservedSeriesKey =
      (preservedSeriesId && existingSeriesById.get(preservedSeriesId)?.series_key) || "";
    const items = [...(groups.get(tag.jobId) || [])].sort(
      (a, b) => ymCompare(a.tag.periodYm, b.tag.periodYm) || a.tag.overflowIdx - b.tag.overflowIdx
    );
    const firstRow = items[0].pj;

    const byYm = new Map();
    for (const entry of items) {
      if (!byYm.has(entry.tag.periodYm)) byYm.set(entry.tag.periodYm, []);
      byYm.get(entry.tag.periodYm).push(entry);
    }

    const collapsedInvs = [];
    const collapsedExps = [];
    const extraFields = {};
    const unifiedPeriodMetaByOffset = {};
    const collapsedCustomFormulas = {};
    let nextOff = 1;

    for (const [ym, entries] of byYm.entries()) {
      const existingPeriod = periodsByJobAndYm.get(`${existingJob.id}:${ym}`) || null;
      const periodId = existingPeriod?.id || null;
      const pInvs = [];
      const pExps = [];
      const primaryRow = entries.find((e) => e.tag.overflowIdx === 0)?.pj || entries[0].pj;

      for (const e of entries) {
        for (const inv of Array.isArray(e.pj.invoices) ? e.pj.invoices : []) {
          if (inv) pInvs.push(inv);
        }
        for (const exp of Array.isArray(e.pj.expenses) ? e.pj.expenses : []) {
          if (exp) pExps.push(exp);
        }
      }

      const rowSpan = Math.max(1, Math.ceil(Math.max(pInvs.length, pExps.length) / 3));
      const vatTxt = String(primaryRow?.vat_applicable || existingPeriod?.vat_applicable || existingJob.vat_applicable || "Yes");
      for (let k = 0; k < rowSpan; k++) {
        const off = nextOff + k;
        extraFields[`${off}:0`] = String(existingJob.customer_name || "");
        extraFields[`${off}:1`] = String(existingJob.job_name || "");
        extraFields[`${off}:34`] = vatTxt;
      }

      const { startSheetDate: fbStart, endSheetDate: fbEnd } = /^\d{4}-\d{2}$/.test(ym)
        ? ymToStartEndDates(ym)
        : { startSheetDate: "", endSheetDate: "" };
      unifiedPeriodMetaByOffset[String(nextOff)] = {
        periodYm: ym,
        periodId,
        startDate: String(existingPeriod?.start_date || fbStart || "").trim(),
        endDate: String(existingPeriod?.end_date || fbEnd || "").trim(),
      };

      if (primaryRow?.custom_formulas && typeof primaryRow.custom_formulas === "object") {
        for (const [fk, fv] of Object.entries(primaryRow.custom_formulas)) {
          if (fk === "__proto__" || fk === "constructor" || fk === "prototype") continue;
          const fs = String(fv || "").trim();
          const isCrossTab = fs.startsWith("=") && fs.includes("!");
          const isPureArithmetic = fs.startsWith("=") && !/[A-Za-z_!$:]/.test(fs.slice(1));
          if (!isCrossTab && !isPureArithmetic) continue;
          const colKey = fk.startsWith("0:") ? fk.slice(2) : fk;
          if (/^\d+$/.test(colKey)) {
            collapsedCustomFormulas[`${nextOff}:${colKey}`] = fs;
          }
        }
      }
      if (primaryRow?.product_line !== undefined && primaryRow?.product_line !== null && String(primaryRow.product_line).trim() !== "") {
        const nextPl = String(primaryRow.product_line).trim();
        const prevPl = String(existingPeriod?.product_line || existingJob?.product_line || "").trim();
        if (nextPl !== prevPl) {
          extraFields[`${nextOff}:30`] = nextPl;
        }
      }

      if (existingPeriod) {
        const lc = readRetainerPeriodLifecycle(existingPeriod);
        if (lc.periodStatus !== "paused" && lc.periodStatus !== "closed_pin") {
          const inRev = toNum_(primaryRow?.revenue, 0);
          const hasDualLegs =
            isWave10DirectCostsV2Active(tenantKeyInfo) &&
            ((primaryRow?.jc_contractor_costs !== null && primaryRow?.jc_contractor_costs !== undefined) ||
              (primaryRow?.jc_external_costs !== null && primaryRow?.jc_external_costs !== undefined));
          const inDc = hasDualLegs
            ? toNum_(primaryRow?.jc_contractor_costs, 0) + toNum_(primaryRow?.jc_external_costs, 0)
            : toNum_(primaryRow?.direct_costs, 0);
          const pInvNetSum = ROUND2(
            pInvs.reduce((acc, inv) => acc + (toNum_(inv?.amount, 0) - toNum_(inv?.of_which_recharged, 0)), 0)
          );
          const pExpSum = ROUND2(pExps.reduce((acc, exp) => acc + toNum_(exp?.amount, 0), 0));
          const existingPeriodRevHome = ROUND2(toNum_(existingPeriod.revenue, 0) * fxMult);
          const existingPeriodDcHome = ROUND2(toNum_(existingPeriod.direct_costs, 0) * fxMult);
          const expectedProjRev = pInvs.length > 0 ? pInvNetSum : existingPeriodRevHome;
          const expectedProjDc = pExps.length > 0 ? pExpSum : existingPeriodDcHome;
          const existingJobRevHome = ROUND2(toNum_(existingJob.revenue, 0) * fxMult);
          const existingJobDcHome = ROUND2(toNum_(existingJob.direct_costs, 0) * fxMult);
          const hasExtRev = Boolean(existingPeriod.metadata?._externalLinks?.revenue?.spreadsheetId);
          const hasExtDc = Boolean(existingPeriod.metadata?._externalLinks?.directCosts?.spreadsheetId);
          const revLooksLikeStaleBase =
            Math.abs(inRev - existingJobRevHome) <= 0.01 &&
            (existingPeriod.metadata?.revenueOverridden === true || (pInvs.length > 0 && Math.abs(existingPeriodRevHome - pInvNetSum) <= 0.01));
          const dcLooksLikeStaleBase =
            Math.abs(inDc - existingJobDcHome) <= 0.01 &&
            (existingPeriod.metadata?.directCostOverridden === true || (pExps.length > 0 && Math.abs(existingPeriodDcHome - pExpSum) <= 0.01));
          if (
            !hasExtRev &&
            !revLooksLikeStaleBase &&
            Math.abs(inRev - existingPeriodRevHome) > 0.01 &&
            Math.abs(inRev - expectedProjRev) > 0.01
          ) {
            extraFields[`${nextOff}:32`] = ROUND2(inRev / fxMult);
          }
          if (
            !hasExtDc &&
            !dcLooksLikeStaleBase &&
            Math.abs(inDc - existingPeriodDcHome) > 0.01 &&
            Math.abs(inDc - expectedProjDc) > 0.01
          ) {
            extraFields[`${nextOff}:33`] = ROUND2(inDc / fxMult);
          }
        }
      }

      pInvs.forEach((inv, idx) => {
        collapsedInvs.push({
          ...inv,
          retainer_period_id: periodId,
          row_offset: nextOff + Math.floor(idx / 3),
          slot_index: idx % 3,
        });
      });
      pExps.forEach((exp, idx) => {
        collapsedExps.push({
          ...exp,
          retainer_period_id: periodId,
          row_offset: nextOff + Math.floor(idx / 3),
          slot_index: idx % 3,
        });
      });

      nextOff += rowSpan;
    }

    if (Object.keys(unifiedPeriodMetaByOffset).length > 0) {
      extraFields._unifiedPeriodMetaByOffset = unifiedPeriodMetaByOffset;
    }

    const collapsedRawScalars = {};
    if (existingJob.raw_scalars && typeof existingJob.raw_scalars === "object") {
      for (const [k, v] of Object.entries(existingJob.raw_scalars)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        collapsedRawScalars[k] = v;
      }
    }
    collapsedRawScalars["0"] = String(firstRow.customer_name || existingJob.customer_name || "");
    collapsedRawScalars["1"] = String(existingJob.job_name || "");
    delete collapsedRawScalars["12"];
    if (existingJob.jc_contractor_costs !== null && existingJob.jc_contractor_costs !== undefined) {
      collapsedRawScalars["10"] = existingJob.jc_contractor_costs;
    } else {
      delete collapsedRawScalars["10"];
    }
    if (existingJob.jc_external_costs !== null && existingJob.jc_external_costs !== undefined) {
      collapsedRawScalars["16"] = existingJob.jc_external_costs;
    } else {
      delete collapsedRawScalars["16"];
    }
    collapsedRawScalars["30"] = "";
    collapsedRawScalars["32"] = existingJob.revenue ?? 0;
    collapsedRawScalars["33"] = existingJob.direct_costs ?? 0;
    collapsedRawScalars["34"] = String(existingJob.vat_applicable || "Yes");
    collapsedRawScalars["35"] = String(existingJob.job_type || "Retainer");
    collapsedRawScalars["37"] = String(existingJob.start_date || "");
    collapsedRawScalars["38"] = String(existingJob.end_date || "");

    out.push({
      ...firstRow,
      id: existingJob.id,
      series_key: preservedSeriesKey || firstRow.series_key || "",
      _preservedRetainerSeriesId: preservedSeriesId,
      sheet_row_num: firstRow.sheet_row_num ?? existingJob.sheet_row_num,
      sheet_child_row_count: Math.max(0, nextOff - 1),
      customer_name: firstRow.customer_name || existingJob.customer_name,
      job_name: existingJob.job_name,
      project_code: firstRow.project_code ?? existingJob.project_code,
      date_confirmed: firstRow.date_confirmed || existingJob.date_confirmed,
      uneven_split: "",
      revenue: existingJob.revenue,
      direct_costs: existingJob.direct_costs,
      jc_contractor_costs: existingJob.jc_contractor_costs,
      jc_external_costs: existingJob.jc_external_costs,
      job_costing_opt_out: existingJob.job_costing_opt_out,
      vat_applicable: existingJob.vat_applicable,
      job_type: existingJob.job_type || "Retainer",
      product_line: existingJob.product_line,
      start_date: existingJob.start_date,
      end_date: existingJob.end_date,
      no_end_date: existingJob.no_end_date,
      raw_scalars: collapsedRawScalars,
      extra_fields: extraFields,
      custom_formulas: collapsedCustomFormulas,
      invoices: collapsedInvs,
      expenses: collapsedExps,
    });
  }

  return out;
}
