// @ts-check
/**
 * ============================================================================
 * COMMISSIONS SCHEDULE & CALCULATION ENGINE (`services/commissionsScheduleEngine.js`)
 * ============================================================================
 * Pure, deterministic schedule generator and timing/amount calculator for
 * Job & Retainer Commissions.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 14, 15).
 * Zero database or Google Sheets dependencies.
 * ============================================================================
 */

import {
  computeParentJobDatesAndMonths_,
  daysInUtcMonth,
  edateSerial,
  eomonthSerial,
  excelSerialToYmd,
  formatSerialMmmYy,
  monthStartSerial,
  parseDateToExcelSerial,
  parseSplitTagMap,
  utcYmdToSerial,
} from "./calcEngine/jobVectors.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/commissionsScheduleEngine.js must never run in browser code.");
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
import { isSettledTranche, resolveEffectiveTrancheDateYmd } from "../utils/paymentTranchesEngine.js";
import { isWave10DirectCostsV2Active, resolveDirectCostsSettings } from "./calcEngine/wave10DirectCostsVersion.js";
import { readJobCostingOptOut } from "./directCostsV2SchemaStatus.js";

/** Resolves deductible pass-through direct costs for a retainer commission period/agreement. */
export function resolveRetainerCommissionPassthroughCosts({ period = null, retainerSeries = null, job = null, fallbackJob = null, allDirectCosts = 0, tenantKeyInfo = null } = {}) {
  const dcCfg = resolveDirectCostsSettings(tenantKeyInfo);
  const srcJob = job || fallbackJob || null;
  const hasVal = (v) => v !== null && v !== undefined && String(v).trim() !== "";
  if (dcCfg.wave10Active) {
    if (!dcCfg.useDirectPassthroughCosts) return 0;
    if (!dcCfg.useDirectContractorCosts && dcCfg.useDirectPassthroughCosts) return round2(Math.max(0, toNum(allDirectCosts, 0)));
    let ptVal = null;
    if (hasVal(period?.passthrough_costs)) ptVal = round2(Math.max(0, toNum(period.passthrough_costs, 0)));
    else if (hasVal(period?.metadata?.passthroughCosts)) ptVal = round2(Math.max(0, toNum(period.metadata.passthroughCosts, 0)));
    else if (hasVal(period?.metadata?.passthrough_costs)) ptVal = round2(Math.max(0, toNum(period.metadata.passthrough_costs, 0)));
    else if (hasVal(job?.jc_external_costs)) ptVal = round2(Math.max(0, toNum(job.jc_external_costs, 0)));
    else if (hasVal(retainerSeries?.base_passthrough_costs) && (toNum(retainerSeries.base_passthrough_costs, 0) > 0 || !hasVal(srcJob?.jc_external_costs))) ptVal = round2(Math.max(0, toNum(retainerSeries.base_passthrough_costs, 0)));
    else if (hasVal(srcJob?.jc_external_costs)) ptVal = round2(Math.max(0, toNum(srcJob.jc_external_costs, 0)));
    if (ptVal === null) return 0;
    if (allDirectCosts >= 0 && hasVal(period?.direct_costs)) {
      return Math.min(round2(Math.max(0, toNum(allDirectCosts, 0))), ptVal);
    }
    return ptVal;
  }
  const isLegacyJc = Boolean(srcJob?.is_job_costing || String(tenantKeyInfo?.job_costing_style || "").trim().toLowerCase() === "jobcosting");
  return isLegacyJc ? round2(Math.max(0, toNum(srcJob?.jc_external_costs, 0))) : round2(Math.max(0, toNum(allDirectCosts, 0)));
}

const ISO_YM_RE = /^\d{4}-\d{2}$/;
const ISO_YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

export const VALID_PAYEE_TYPES = new Set(["employee", "contractor", "unlinked"]);
export const VALID_CALC_BASES = new Set(["fixed_amount", "pct_fee_revenue", "pct_gross_margin", "pct_all_direct_margin"]);
export const VALID_DEFAULT_CALC_BASES = new Set(["none", "fixed_amount", "pct_fee_revenue", "pct_gross_margin", "pct_all_direct_margin"]);
export const VALID_PAYMENT_TRIGGERS = new Set([
  "on_confirmation",
  "on_client_payment",
  "on_client_invoice",
  "monthly_spread",
  "custom_split",
]);
export const VALID_SPREAD_ANCHORS = new Set(["confirmation", "job_start", "first_invoice"]);
export const VALID_RETAINER_DURATION_MODES = new Set(["ongoing", "first_x_months", "one_off"]);
export const VALID_TIMING_OVERRIDE_MODES = new Set([
  "inherit",
  "same_month",
  "next_month",
  "cutoff_day",
  "days_after_trigger",
]);
export const VALID_PNL_RECOGNITION_MODES = new Set(["payout_month", "job_duration"]);
export const LOCKED_INSTALMENT_STATUSES = new Set(["invoiced", "paid"]);

export function round2(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * 100) / 100;
  return r === 0 ? 0 : r;
}

export function toNum(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  if (val === null || val === undefined || val === "") return fallback;
  const cleaned = String(val).replace(/[£$€,\s]/g, "").replace(/%$/, "").trim();
  if (!cleaned) return fallback;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

export function normalizePercentRate(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === "") return 0;
  if (typeof rawVal === "number") {
    if (!Number.isFinite(rawVal)) return 0;
    return rawVal > 1 ? rawVal / 100 : rawVal;
  }
  const s = String(rawVal).trim();
  if (!s) return 0;
  const hasPct = s.endsWith("%");
  const n = toNum(s, 0);
  if (hasPct || n > 1) return n / 100;
  return n;
}

export function normalizeLikelihoodPct(rawVal, tabType = "confirmed") {
  if (String(tabType || "").toLowerCase() !== "pipeline") return 1;
  if (rawVal === null || rawVal === undefined || rawVal === "") return 0;
  const s = String(rawVal).trim();
  const hasPct = s.endsWith("%");
  let n = toNum(s, 0);
  if (hasPct || n > 1) n = n / 100;
  return Math.max(0, Math.min(1, n));
}

export function isCopiedToConfirmedFlag(val) {
  const s = String(val ?? "").trim().toLowerCase();
  return s === "yes" || s === "true" || s === "1" || s === "copied";
}

export function isRetainerJobRow(job) {
  if (!job) return false;
  if (job.retainer_series_id) return true;
  const jt = String(job.job_type || "").trim().toLowerCase();
  if (jt.includes("retainer")) return true;
  const split = String(job.uneven_split || "").trim().toLowerCase();
  return split.startsWith("[varretainer]");
}

export function normalizePayeeAliasKey(rawName) {
  return String(rawName || "")
    .trim()
    .toLowerCase()
    .replace(/[.,;:'"()[\]{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeClientCommissionsConfig(rawConfig = null) {
  const src = rawConfig && typeof rawConfig === "object" && !Array.isArray(rawConfig) ? rawConfig : {};
  const enabled = src.enabled === undefined ? true : Boolean(src.enabled);
  const portalMenuVisibleRaw = String(src.portalMenuVisible || "auto").trim().toLowerCase();
  const portalMenuVisible = ["auto", "yes", "no", "true", "false"].includes(portalMenuVisibleRaw)
    ? portalMenuVisibleRaw
    : "auto";
  const delRaw = toNum(src.defaultPayeeDeliveryPct, 1);
  const defaultPayeeDeliveryPct = Math.max(0, Math.min(1, delRaw > 1 ? delRaw / 100 : delRaw));
  const defaultContractorCategory =
    String(src.defaultContractorCategory || "Commissions").trim().slice(0, 80) || "Commissions";
  const defaultExpenseCategory =
    String(src.defaultExpenseCategory || "Referral fees").trim().slice(0, 80) || "Referral fees";
  const UUID_STR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const deliveryExpenseItemId = UUID_STR_RE.test(String(src.deliveryExpenseItemId || "").trim())
    ? String(src.deliveryExpenseItemId).trim()
    : null;
  const nonDeliveryExpenseItemId = UUID_STR_RE.test(String(src.nonDeliveryExpenseItemId || "").trim())
    ? String(src.nonDeliveryExpenseItemId).trim()
    : null;
  const triggerCand = String(src.defaultPaymentTrigger || "on_client_payment").trim();
  const defaultPaymentTrigger = VALID_PAYMENT_TRIGGERS.has(triggerCand) ? triggerCand : "on_client_payment";
  const pnlRecCand = String(src.pnlRecognitionMode || "job_duration").trim();
  const pnlRecognitionMode = VALID_PNL_RECOGNITION_MODES.has(pnlRecCand) ? pnlRecCand : "job_duration";
  const spreadMonthsRaw = Math.trunc(toNum(src.defaultSpreadMonths, 3));
  const defaultSpreadMonths = Math.max(1, Math.min(120, spreadMonthsRaw || 3));
  const spreadAnchorCand = String(src.defaultSpreadAnchor || "confirmation").trim();
  const defaultSpreadAnchor = VALID_SPREAD_ANCHORS.has(spreadAnchorCand) ? spreadAnchorCand : "confirmation";
  const retModeCand = String(src.defaultRetainerDurationMode || "ongoing").trim();
  const defaultRetainerDurationMode = VALID_RETAINER_DURATION_MODES.has(retModeCand) ? retModeCand : "ongoing";
  const retMonthsRaw = Math.trunc(toNum(src.defaultRetainerDurationMonths, 12));
  const defaultRetainerDurationMonths = Math.max(1, Math.min(120, retMonthsRaw || 12));
  const empModeCand = String(src.employeeTimingMode || "cutoff_day").trim();
  const employeeTimingMode =
    VALID_TIMING_OVERRIDE_MODES.has(empModeCand) && empModeCand !== "inherit"
      ? empModeCand
      : "cutoff_day";
  const cutoffRaw = Math.trunc(toNum(src.employeePayrollCutoffDay, 18));
  const employeePayrollCutoffDay = Math.max(1, Math.min(31, cutoffRaw || 18));
  const lagRaw = Math.trunc(toNum(src.contractorLagDays, 30));
  const contractorLagDays = Math.max(0, Math.min(365, Number.isFinite(lagRaw) ? lagRaw : 30));
  const defBasisCand = String(src.defaultCalcBasis || "none").trim();
  const defaultCalcBasis = VALID_DEFAULT_CALC_BASES.has(defBasisCand) ? defBasisCand : "none";
  const defaultRatePct =
    defaultCalcBasis === "pct_fee_revenue" || defaultCalcBasis === "pct_gross_margin" || defaultCalcBasis === "pct_all_direct_margin"
      ? Math.max(0, Math.min(1, normalizePercentRate(src.defaultRatePct ?? 0)))
      : 0;
  const defaultFixedAmount =
    defaultCalcBasis === "fixed_amount"
      ? round2(Math.max(0, Math.min(10_000_000, toNum(src.defaultFixedAmount, 0))))
      : 0;

  const rawCfm =
    src.crmFieldMappings && typeof src.crmFieldMappings === "object" && !Array.isArray(src.crmFieldMappings)
      ? src.crmFieldMappings
      : {};
  const crmFieldMappings = {
    commissionPayee: String(rawCfm.commissionPayee || "").trim().slice(0, 160),
    commissionRateOrAmount: String(rawCfm.commissionRateOrAmount || "").trim().slice(0, 160),
    commissionTerms: String(rawCfm.commissionTerms || "").trim().slice(0, 160),
  };

  const rawExtPayees = Array.isArray(src.externalPayees) ? src.externalPayees.slice(0, 200) : [];
  const externalPayees = [];
  const seenPayeeNorms = new Set();
  for (let i = 0; i < rawExtPayees.length; i++) {
    const ep = rawExtPayees[i];
    if (!ep || typeof ep !== "object" || Array.isArray(ep)) continue;
    const epName = String(ep.name || "").trim().slice(0, 160);
    const epNorm = normalizePayeeAliasKey(epName);
    if (!epName || !epNorm || seenPayeeNorms.has(epNorm)) continue;
    seenPayeeNorms.add(epNorm);
    const vatRaw = String(ep.vatApplicable || "No").trim().toLowerCase();
    const costTypeRaw = String(ep.defaultCostType || "").trim().toLowerCase();
    externalPayees.push({
      id: String(ep.id || `ext_${i + 1}`).trim().slice(0, 64) || `ext_${i + 1}`,
      name: epName,
      vatApplicable: vatRaw === "yes" || vatRaw === "true" || vatRaw === "1" ? "Yes" : "No",
      defaultCostType: costTypeRaw === "non_delivery" ? "non_delivery" : "delivery",
    });
  }

  const rawAliasTargets =
    src.aliasTargetNames && typeof src.aliasTargetNames === "object" && !Array.isArray(src.aliasTargetNames)
      ? src.aliasTargetNames
      : {};
  const aliasTargetNames = {};
  let aliasTargetCount = 0;
  for (const [k, v] of Object.entries(rawAliasTargets)) {
    if (aliasTargetCount >= 500) break;
    if (!k || PROTOTYPE_KEYS.has(k)) continue;
    const cleanKey = normalizePayeeAliasKey(k);
    const cleanVal = String(v || "").trim().slice(0, 160);
    if (!cleanKey || PROTOTYPE_KEYS.has(cleanKey) || !cleanVal) continue;
    aliasTargetNames[cleanKey] = cleanVal;
    aliasTargetCount++;
  }

  const rawLeadRules = Array.isArray(src.leadSourceRules) ? src.leadSourceRules.slice(0, 50) : [];
  const leadSourceRules = [];
  for (let i = 0; i < rawLeadRules.length; i++) {
    const r = rawLeadRules[i];
    if (!r || typeof r !== "object" || Array.isArray(r)) continue;
    const leadSource = String(r.leadSource || "").trim().slice(0, 160);
    if (!leadSource) continue;
    const payeeType = String(r.payeeType || "contractor").trim().toLowerCase() === "employee" ? "employee" : "contractor";
    const empId = payeeType === "employee" && UUID_STR_RE.test(String(r.employeeId || "").trim())
      ? String(r.employeeId).trim()
      : null;
    const outId = payeeType === "contractor" && UUID_STR_RE.test(String(r.outgoingItemId || "").trim())
      ? String(r.outgoingItemId).trim()
      : null;
    const calcBasis = VALID_CALC_BASES.has(String(r.calcBasis || "").trim())
      ? String(r.calcBasis).trim()
      : "pct_fee_revenue";
    const ratePct = calcBasis === "fixed_amount" ? 0 : Math.max(0, Math.min(1, normalizePercentRate(r.ratePct)));
    const fixedAmount =
      calcBasis === "fixed_amount" ? round2(Math.max(0, Math.min(10_000_000, toNum(r.fixedAmount, 0)))) : 0;
    const trigRaw = String(r.paymentTrigger || "").trim();
    const paymentTrigger =
      VALID_PAYMENT_TRIGGERS.has(trigRaw) && trigRaw !== "custom_split" ? trigRaw : defaultPaymentTrigger;
    const spreadMonths = Math.max(1, Math.min(120, Math.trunc(toNum(r.spreadMonths, 3))));
    const spreadAnchor = VALID_SPREAD_ANCHORS.has(String(r.spreadAnchor || "").trim())
      ? String(r.spreadAnchor).trim()
      : "confirmation";
    const retainerDurationMode = VALID_RETAINER_DURATION_MODES.has(String(r.retainerDurationMode || "").trim())
      ? String(r.retainerDurationMode).trim()
      : "ongoing";
    const retainerDurationMonths =
      retainerDurationMode === "first_x_months"
        ? Math.max(1, Math.min(120, Math.trunc(toNum(r.retainerDurationMonths, 12))))
        : null;
    leadSourceRules.push({
      id: String(r.id || `lsr_${i + 1}`).trim().slice(0, 64) || `lsr_${i + 1}`,
      leadSource,
      enabled: r.enabled === undefined ? true : Boolean(r.enabled),
      payeeType,
      employeeId: empId,
      outgoingItemId: outId,
      payeeDisplayName: String(r.payeeDisplayName || "").trim().slice(0, 160),
      calcBasis,
      ratePct,
      fixedAmount,
      paymentTrigger,
      spreadMonths,
      spreadAnchor,
      retainerDurationMode,
      retainerDurationMonths,
    });
  }

  return {
    enabled,
    portalMenuVisible,
    defaultPayeeDeliveryPct,
    defaultContractorCategory,
    defaultExpenseCategory,
    deliveryExpenseItemId,
    nonDeliveryExpenseItemId,
    externalPayees,
    aliasTargetNames,
    defaultPaymentTrigger,
    defaultSpreadMonths,
    defaultSpreadAnchor,
    defaultRetainerDurationMode,
    defaultRetainerDurationMonths,
    employeeTimingMode,
    employeePayrollCutoffDay,
    contractorLagDays,
    defaultCalcBasis,
    defaultRatePct,
    defaultFixedAmount,
    crmFieldMappings,
    leadSourceRules,
    pnlRecognitionMode,
  };
}

/**
 * Computes P&L commission recognition by YYYY-MM month spread proportionally
 * across a job's or retainer's delivery duration (matching Pulse revenue spread
 * rules verbatim: ongoing/capped retainer periods, `one_off` retainer periods,
 * `[Split]` tags, `EvenByMonth`, `EvenByDay`, and `EvenByDayFlatMonths`).
 */
/**
 * @param {object} [params]
 * @param {import("../types/pulse-domain.js").CommissionAgreementInput | null} [params.agreement]
 * @param {any[]} [params.instalments]
 * @param {any} [params.job]
 * @param {any} [params.retainerSeries]
 * @param {any[]} [params.retainerPeriods]
 * @param {any[]} [params.seriesJobs]
 * @param {import("../types/pulse-domain.js").TenantKeyInfoHydrated | null} [params.tenantKeyInfo]
 * @param {string} [params.todayYmd]
 * @param {number} [params.scaleFactor]
 */
export function computeAgreementJobDurationPnlSpread({
  agreement = null,
  instalments = [],
  job = null,
  retainerSeries = null,
  retainerPeriods = [],
  seriesJobs = [],
  tenantKeyInfo = null,
  todayYmd = "",
  scaleFactor = 1,
} = {}) {
  const byYm = new Map();
  const activeInsts = (instalments || []).filter((inst) => {
    if (!inst || inst.status === "cancelled") return false;
    if (agreement?.id && inst.commission_id && inst.commission_id !== agreement.id) return false;
    return Math.abs(round2(toNum(inst.effective_amount, 0))) >= 0.005;
  });
  if (activeInsts.length === 0) {
    return { byYm, totalAmount: 0, methodUsed: "none" };
  }

  const rawTotal = round2(activeInsts.reduce((s, inst) => s + round2(toNum(inst.effective_amount, 0)), 0));
  const scaledTotal = round2(rawTotal * toNum(scaleFactor, 1));
  if (scaledTotal <= 0) {
    return { byYm, totalAmount: 0, methodUsed: "none" };
  }

  const addYmAmount = (ym, amt) => {
    if (!/^\d{4}-\d{2}$/.test(String(ym || "")) || Math.abs(amt) < 0.005) return;
    byYm.set(ym, round2((byYm.get(ym) || 0) + amt));
  };

  const fallbackScheduledSpread = () => {
    const bySched = new Map();
    for (const inst of activeInsts) {
      const ym = String(inst.scheduled_ym || "").trim() || toIsoYmdFromAny(inst.trigger_date, "").slice(0, 7);
      const amt = round2(toNum(inst.effective_amount, 0));
      if (/^\d{4}-\d{2}$/.test(ym) && Math.abs(amt) >= 0.005) {
        bySched.set(ym, round2((bySched.get(ym) || 0) + amt));
      }
    }
    const yms = [...bySched.keys()].filter((ym) => (bySched.get(ym) || 0) > 0).sort();
    if (yms.length === 0) return { byYm, totalAmount: 0, methodUsed: "none" };
    const allocs = allocatePenniesProportionally(
      scaledTotal,
      yms.map((ym) => bySched.get(ym))
    );
    yms.forEach((ym, i) => addYmAmount(ym, allocs[i] || 0));
    return { byYm, totalAmount: scaledTotal, methodUsed: "scheduled_fallback" };
  };

  const isRetainer = Boolean(agreement?.retainer_series_id || retainerSeries || isRetainerJobRow(job));
  const durationMode = String(
    agreement?.retainer_duration_mode || retainerSeries?.duration_mode || ""
  )
    .trim()
    .toLowerCase();

  const periodById = new Map((retainerPeriods || []).filter((p) => p?.id).map((p) => [String(p.id), p]));
  const jobById = new Map();
  if (job?.id) jobById.set(String(job.id), job);
  for (const sj of seriesJobs || []) {
    if (sj?.id) jobById.set(String(sj.id), sj);
  }

  // Case 1: Retainer (ongoing/capped) -> each instalment maps to its retainer period service month
  if (isRetainer && durationMode !== "one_off") {
    const weights = activeInsts.map((inst) => Math.max(0, round2(toNum(inst.effective_amount, 0))));
    if (weights.reduce((s, w) => s + w, 0) <= 0) return fallbackScheduledSpread();
    const allocs = allocatePenniesProportionally(scaledTotal, weights);
    for (let i = 0; i < activeInsts.length; i++) {
      const inst = activeInsts[i];
      const amt = allocs[i] || 0;
      if (amt <= 0) continue;

      let serviceYm = "";
      if (inst.retainer_period_id && periodById.has(String(inst.retainer_period_id))) {
        const period = periodById.get(String(inst.retainer_period_id));
        const pYm = String(period?.period_ym || "").trim();
        if (/^\d{4}-\d{2}$/.test(pYm)) {
          serviceYm = pYm;
        } else if (period?.start_date) {
          serviceYm = toIsoYmdFromAny(period.start_date, "").slice(0, 7);
        } else if (period?.job_id && jobById.has(String(period.job_id))) {
          serviceYm = toIsoYmdFromAny(jobById.get(String(period.job_id))?.start_date, "").slice(0, 7);
        }
      }
      if (!serviceYm && inst.job_id && jobById.has(String(inst.job_id))) {
        const pJob = jobById.get(String(inst.job_id));
        const sYm = toIsoYmdFromAny(pJob?.start_date, "").slice(0, 7);
        const eYm = toIsoYmdFromAny(pJob?.end_date, "").slice(0, 7);
        const isChildPeriodJob =
          Boolean(pJob?.is_child_row) ||
          (job?.id && pJob?.id !== job.id) ||
          (sYm && eYm && sYm === eYm);
        if (isChildPeriodJob && /^\d{4}-\d{2}$/.test(sYm)) {
          serviceYm = sYm;
        }
      }
      if (!serviceYm) {
        const trigYm = toIsoYmdFromAny(inst.trigger_date, "").slice(0, 7);
        const schedYm = String(inst.scheduled_ym || "").trim();
        serviceYm = /^\d{4}-\d{2}$/.test(trigYm) ? trigYm : /^\d{4}-\d{2}$/.test(schedYm) ? schedYm : "";
      }
      addYmAmount(serviceYm, amt);
    }
    if (byYm.size === 0) return fallbackScheduledSpread();
    return { byYm, totalAmount: scaledTotal, methodUsed: "retainer_period" };
  }

  // Case 2: One-off retainer (fixed-term retainer treated as single deal) -> spread evenly across active period months
  if (isRetainer && durationMode === "one_off") {
    const activePeriods = (retainerPeriods || [])
      .filter((p) => p && String(p.status || "").trim().toLowerCase() !== "cancelled")
      .sort((a, b) => {
        const ai = Number(a.period_index);
        const bi = Number(b.period_index);
        if (Number.isFinite(ai) && Number.isFinite(bi) && ai !== bi) return ai - bi;
        return String(a.period_ym || a.start_date || "").localeCompare(String(b.period_ym || b.start_date || ""));
      });
    const periodYms = [];
    const seenPeriodYm = new Set();
    for (const p of activePeriods) {
      let pYm = String(p.period_ym || "").trim();
      if (!/^\d{4}-\d{2}$/.test(pYm) && p.start_date) {
        pYm = toIsoYmdFromAny(p.start_date, "").slice(0, 7);
      }
      if (!/^\d{4}-\d{2}$/.test(pYm) && p.job_id && jobById.has(String(p.job_id))) {
        pYm = toIsoYmdFromAny(jobById.get(String(p.job_id))?.start_date, "").slice(0, 7);
      }
      if (/^\d{4}-\d{2}$/.test(pYm) && !seenPeriodYm.has(pYm)) {
        seenPeriodYm.add(pYm);
        periodYms.push(pYm);
      }
    }
    if (periodYms.length === 0 && Array.isArray(seriesJobs) && seriesJobs.length > 0) {
      const childYms = seriesJobs
        .filter((sj) => sj && (!job?.id || sj.id !== job.id || sj.is_child_row))
        .map((sj) => toIsoYmdFromAny(sj.start_date, "").slice(0, 7))
        .filter((ym) => /^\d{4}-\d{2}$/.test(ym))
        .sort();
      for (const ym of childYms) {
        if (!seenPeriodYm.has(ym)) {
          seenPeriodYm.add(ym);
          periodYms.push(ym);
        }
      }
    }
    if (periodYms.length > 0) {
      const allocs = allocatePenniesProportionally(
        scaledTotal,
        periodYms.map(() => 1)
      );
      periodYms.forEach((ym, i) => addYmAmount(ym, allocs[i] || 0));
      return { byYm, totalAmount: scaledTotal, methodUsed: "retainer_one_off" };
    }
  }

  // Case 3: Project (or fallback) -> replicate jobVectors.js monthly spread rules verbatim
  if (!job) return fallbackScheduledSpread();

  const alSerial = parseDateToExcelSerial(job.start_date);
  const amSerial = parseDateToExcelSerial(job.end_date);
  if (alSerial === null) return fallbackScheduledSpread();

  const tabTypeLower = String(job.tab_type || agreement?.tab_type || "confirmed").trim().toLowerCase();
  const isPipeline = tabTypeLower === "pipeline";
  const likelihoodPct = normalizeLikelihoodPct(job.likelihood_pct, tabTypeLower);
  const copiedToConfirmed = isCopiedToConfirmedFlag(job.copied_to_confirmed);
  const dateRules =
    tenantKeyInfo?.date_adjustment_rules && typeof tenantKeyInfo.date_adjustment_rules === "object"
      ? tenantKeyInfo.date_adjustment_rules
      : {};
  const todaySerial = parseDateToExcelSerial(todayYmd || getTodayLondonYmd());

  const { eqSerial, erSerial: rawErSerial } = computeParentJobDatesAndMonths_({
    jobType: job.job_type || "Project",
    alSerial,
    amSerial: amSerial !== null ? amSerial : eomonthSerial(alSerial, 0),
    likelihoodPct,
    copiedToConfirmed,
    dateRules,
    isPipeline,
    todaySerial,
  });

  const erSerial =
    rawErSerial !== null
      ? rawErSerial
      : eqSerial !== null
        ? eomonthSerial(eqSerial, 0)
        : null;
  if (eqSerial === null || erSerial === null || erSerial < eqSerial) {
    return fallbackScheduledSpread();
  }

  let dayStartSerial = alSerial;
  let dayEndSerial = amSerial !== null ? amSerial : erSerial;
  const origMStart = monthStartSerial(alSerial);
  if (isPipeline && eqSerial !== origMStart) {
    const eqY = excelSerialToYmd(eqSerial);
    const origY = excelSerialToYmd(origMStart);
    if (eqY && origY) {
      const mShift = (eqY.year - origY.year) * 12 + (eqY.month1 - origY.month1);
      dayStartSerial = edateSerial(alSerial, mShift);
      dayEndSerial = edateSerial(dayEndSerial, mShift);
    }
  }
  dayStartSerial = Math.max(dayStartSerial, eqSerial);
  dayEndSerial = Math.min(dayEndSerial, erSerial);
  if (dayEndSerial < dayStartSerial) {
    dayStartSerial = eqSerial;
    dayEndSerial = erSerial;
  }

  const startYmd = excelSerialToYmd(eqSerial);
  const endYmd = excelSerialToYmd(erSerial);
  if (!startYmd || !endYmd) return fallbackScheduledSpread();

  const totalMonths = (endYmd.year * 12 + endYmd.month1) - (startYmd.year * 12 + startYmd.month1) + 1;
  if (totalMonths <= 0 || totalMonths > 240) return fallbackScheduledSpread();

  const unevenSplitEnabled = String(tenantKeyInfo?.uneven_split || "Yes").trim().toLowerCase() === "yes";
  const hasExplicitScheduleMode =
    job?.recognition_mode === "custom_schedule" || job?.recognition_mode === "milestone_pct";
  const splitMap =
    (unevenSplitEnabled || hasExplicitScheduleMode) && job.uneven_split
      ? parseSplitTagMap(job.uneven_split)
      : new Map();
  const hasSplit = splitMap.size > 0;
  const spreadMethodKey = String(tenantKeyInfo?.revenue_spread_method || "EvenByMonth")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");

  const months = [];
  let curY = startYmd.year;
  let curM1 = startYmd.month1;
  for (let idx = 0; idx < totalMonths; idx++) {
    const mStart = utcYmdToSerial(curY, curM1, 1);
    const mEnd = eomonthSerial(mStart, 0);
    const daysInM = daysInUtcMonth(curY, curM1);
    const ym = `${String(curY).padStart(4, "0")}-${String(curM1).padStart(2, "0")}`;
    const mTag = formatSerialMmmYy(mStart);
    months.push({ ym, mStart, mEnd, daysInM, mTag });
    curM1 += 1;
    if (curM1 > 12) {
      curM1 = 1;
      curY += 1;
    }
  }

  let methodUsed = "even_by_month";
  let weights = months.map(() => 1);

  if (hasSplit) {
    const splitWeights = months.map((m) => Math.max(0, toNum(splitMap.get(m.mTag), 0)));
    if (splitWeights.some((w) => w > 0)) {
      weights = splitWeights;
      methodUsed = "uneven_split";
    }
  }

  if (methodUsed === "even_by_month" && spreadMethodKey === "evenbyday") {
    const dayWeights = months.map((m) => {
      if (dayEndSerial < m.mStart || dayStartSerial > m.mEnd) return 0;
      return Math.max(0, Math.min(dayEndSerial, m.mEnd) - Math.max(dayStartSerial, m.mStart) + 1);
    });
    if (dayWeights.some((w) => w > 0)) {
      weights = dayWeights;
      methodUsed = "even_by_day";
    }
  } else if (methodUsed === "even_by_month" && spreadMethodKey === "evenbydayflatmonths") {
    const flatWeights = months.map((m) => {
      if (dayEndSerial < m.mStart || dayStartSerial > m.mEnd) return 0;
      const overlap = Math.max(0, Math.min(dayEndSerial, m.mEnd) - Math.max(dayStartSerial, m.mStart) + 1);
      return m.daysInM > 0 ? overlap / m.daysInM : 0;
    });
    if (flatWeights.some((w) => w > 0)) {
      weights = flatWeights;
      methodUsed = "even_by_day_flat_months";
    }
  }

  const allocs = allocatePenniesProportionally(scaledTotal, weights);
  months.forEach((m, i) => addYmAmount(m.ym, allocs[i] || 0));
  return { byYm, totalAmount: scaledTotal, methodUsed };
}

// ============================================================================
// UTC DATE HELPERS (YYYY-MM-DD & YYYY-MM)
// ============================================================================

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function toIsoYmdFromAny(rawDate, fallbackYmd = "") {
  if (!rawDate && rawDate !== 0) return fallbackYmd;
  if (typeof rawDate === "string") {
    const trimmed = rawDate.trim();
    if (ISO_YMD_RE.test(trimmed)) {
      return trimmed;
    }
    const msDateMatch = trimmed.match(/^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/i);
    if (msDateMatch) {
      const ms = Number(msDateMatch[1]);
      if (Number.isFinite(ms)) {
        const dt = new Date(ms);
        if (!Number.isNaN(dt.getTime())) {
          return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
        }
      }
    }
  }
  const ser = parseDateToExcelSerial(rawDate);
  if (ser === null) return fallbackYmd;
  const ymd = excelSerialToYmd(ser);
  if (!ymd) return fallbackYmd;
  return `${ymd.year}-${pad2(ymd.month1)}-${pad2(ymd.day)}`;
}

export function getTodayLondonYmd(now = new Date()) {
  const dt = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(dt);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch { }
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

export function addDaysToYmd(ymdStr, days = 0) {
  const clean = toIsoYmdFromAny(ymdStr);
  if (!clean) return "";
  const ser = parseDateToExcelSerial(clean);
  if (ser === null) return clean;
  const target = excelSerialToYmd(ser + Math.trunc(Number(days) || 0));
  if (!target) return clean;
  return `${target.year}-${pad2(target.month1)}-${pad2(target.day)}`;
}

export function addMonthsToYm(ymStr, offsetMonths = 0) {
  if (!ISO_YM_RE.test(String(ymStr || "").trim())) return "";
  const [yStr, mStr] = ymStr.trim().split("-");
  const total = Number(yStr) * 12 + (Number(mStr) - 1) + Math.trunc(Number(offsetMonths) || 0);
  const targetY = Math.floor(total / 12);
  const targetM1 = ((total % 12) + 12) % 12 + 1;
  return `${targetY}-${pad2(targetM1)}`;
}

export function getMonthEndYmd(ymStr) {
  if (!ISO_YM_RE.test(String(ymStr || "").trim())) return "";
  const [yStr, mStr] = ymStr.trim().split("-");
  const y = Number(yStr);
  const m1 = Number(mStr);
  const lastDay = new Date(Date.UTC(y, m1, 0)).getUTCDate();
  return `${y}-${pad2(m1)}-${pad2(lastDay)}`;
}

export function addMonthsToYmd(ymdStr, offsetMonths = 0, clampDay = null) {
  const clean = toIsoYmdFromAny(ymdStr);
  if (!clean) return "";
  const [yStr, mStr, dStr] = clean.split("-");
  const total = Number(yStr) * 12 + (Number(mStr) - 1) + Math.trunc(Number(offsetMonths) || 0);
  const targetY = Math.floor(total / 12);
  const targetM1 = ((total % 12) + 12) % 12 + 1;
  const maxDay = new Date(Date.UTC(targetY, targetM1, 0)).getUTCDate();
  const desiredDay = clampDay !== null && Number.isFinite(Number(clampDay)) ? Math.max(1, Number(clampDay)) : Number(dStr);
  return `${targetY}-${pad2(targetM1)}-${pad2(Math.min(desiredDay, maxDay))}`;
}

export function countInclusiveMonthsBetweenYmds(startYmd, endYmd) {
  const s = toIsoYmdFromAny(startYmd);
  const e = toIsoYmdFromAny(endYmd);
  if (!s || !e) return 1;
  const [sy, sm] = s.split("-").map(Number);
  const [ey, em] = e.split("-").map(Number);
  const diff = (ey - sy) * 12 + (em - sm) + 1;
  return Math.max(1, diff);
}

/**
 * Applies `move_crm_dates_if_past` date shifting for unconfirmed pipeline jobs
 * so pipeline commissions shift into the same month as pipeline revenue.
 */
export function resolveEffectivePipelineStartYmd(job, tenantKeyInfo = {}, todayYmd = "") {
  const rawStart = toIsoYmdFromAny(job?.start_date, todayYmd);
  if (!rawStart || String(job?.tab_type || "").toLowerCase() !== "pipeline") return rawStart;

  const refToday = toIsoYmdFromAny(todayYmd) || getTodayLondonYmd();
  const [ty, tm, td] = refToday.split("-").map(Number);
  const curMonthYm = `${ty}-${pad2(tm)}`;

  const ruleRaw = String(
    tenantKeyInfo?.date_adjustment_rules?.moveCrmDatesIfPast ??
      tenantKeyInfo?.move_crm_dates_if_past ??
      ""
  ).trim();
  if (!ruleRaw || /^(no|false|0)$/i.test(ruleRaw)) return rawStart;

  const startYm = rawStart.slice(0, 7);
  if (startYm >= curMonthYm) return rawStart;

  if (ruleRaw === "Yes - curr if before 20th" && td >= 20) {
    return `${addMonthsToYm(curMonthYm, 1)}-01`;
  }
  return `${curMonthYm}-01`;
}

// ============================================================================
// BASE FEE REVENUE & GROSS MARGIN CALCULATION
// ============================================================================

export function computeJobFeeAndMarginForCommission(job, invoices = [], tenantKeyInfo = null) {
  if (!job) {
    return { feeRevenue: 0, directCosts: 0, externalCosts: 0, deductibleCosts: 0, grossMargin: 0, isJobCosting: false };
  }
  const isV10 = isWave10DirectCostsV2Active(tenantKeyInfo);
  const dcCfg = isV10 ? resolveDirectCostsSettings(tenantKeyInfo) : null;
  const isJc = Boolean(job.is_job_costing) || isV10;
  let feeRevenue = toNum(job.revenue, 0);
  if (isJc && feeRevenue === 0 && job.jc_job_revenue !== null && job.jc_job_revenue !== undefined) {
    feeRevenue = toNum(job.jc_job_revenue, 0);
  }
  if (feeRevenue === 0 && Array.isArray(invoices) && invoices.length > 0 && isRetainerJobRow(job)) {
    const invFeeSum = Math.max(
      0,
      invoices.reduce(
        (acc, inv) => acc + (toNum(inv?.amount, 0) - toNum(inv?.of_which_recharged, 0)),
        0
      )
    );
    if (invFeeSum > 0) feeRevenue = round2(invFeeSum);
  }

  feeRevenue = round2(Math.max(0, feeRevenue));
  const hasDualCols = job.jc_external_costs !== null && job.jc_external_costs !== undefined || job.jc_contractor_costs !== null && job.jc_contractor_costs !== undefined;
  const externalCosts = (isJc || hasDualCols) ? round2(Math.max(0, toNum(job.jc_external_costs, 0))) : 0;
  const hasContrVal = job.jc_contractor_costs !== null && job.jc_contractor_costs !== undefined && String(job.jc_contractor_costs).trim() !== "";
  const contrCosts = hasContrVal
    ? toNum(job.jc_contractor_costs, 0)
    : isV10 && dcCfg?.useDirectContractorCosts && dcCfg.jobCostingPct > 0 && !readJobCostingOptOut(job)
      ? round2(Math.max(0, feeRevenue - externalCosts) * dcCfg.jobCostingPct)
      : 0;
  let directCosts = toNum(job.direct_costs, 0);
  if ((isJc || hasDualCols) && (directCosts === 0 || (isV10 && !hasContrVal && contrCosts > 0))) {
    const jcDc = contrCosts + externalCosts;
    if (jcDc > 0) directCosts = jcDc;
  }

  directCosts = round2(Math.max(0, directCosts));
  const deductibleCosts = isV10
    ? (!dcCfg?.useDirectPassthroughCosts ? 0 : (!dcCfg.useDirectContractorCosts ? directCosts : externalCosts))
    : ((isJc || hasDualCols) ? externalCosts : directCosts);
  const grossMargin = round2(feeRevenue - deductibleCosts);
  const allDirectMargin = round2(feeRevenue - directCosts);
  return { feeRevenue, directCosts, externalCosts, deductibleCosts, grossMargin, allDirectMargin, isJobCosting: isJc || hasDualCols };
}

export function computeCommissionAgreementTotal({ agreement, feeRevenue = 0, grossMargin = 0, allDirectMargin = undefined }) {
  if (!agreement) return 0;
  const basis = String(agreement.calc_basis || "pct_fee_revenue").trim();
  if (basis === "fixed_amount") {
    return round2(Math.max(0, toNum(agreement.fixed_amount, 0)));
  }
  const rate = normalizePercentRate(agreement.rate_pct);
  if (basis === "pct_gross_margin") {
    return round2(Math.max(0, grossMargin * rate));
  }
  if (basis === "pct_all_direct_margin") {
    const effAll = allDirectMargin !== undefined ? allDirectMargin : grossMargin;
    return round2(Math.max(0, effAll * rate));
  }
  // Default: pct_fee_revenue (strictly excludes recharged expenses)
  return round2(Math.max(0, feeRevenue * rate));
}

// ============================================================================
// 3-TIER PAYOUT TIMING RESOLUTION (Client -> Agreement -> Instalment)
// ============================================================================

export function resolveCommissionPayoutTiming({
  triggerDateYmd,
  payeeType = "contractor",
  agreement = null,
  clientConfig = null,
  contractorItem = null,
  todayYmd = "",
}) {
  const cfg = normalizeClientCommissionsConfig(clientConfig);
  const cleanTrigger = toIsoYmdFromAny(triggerDateYmd) || toIsoYmdFromAny(todayYmd) || getTodayLondonYmd();
  const triggerYm = cleanTrigger.slice(0, 7);
  const triggerDay = Number(cleanTrigger.slice(8, 10)) || 1;

  const agrMode = String(agreement?.timing_override_mode || "inherit").trim();
  const effectiveMode =
    agrMode !== "inherit" && VALID_TIMING_OVERRIDE_MODES.has(agrMode)
      ? agrMode
      : payeeType === "employee"
        ? cfg.employeeTimingMode
        : "days_after_trigger";

  if (payeeType === "employee") {
    let scheduledYm = triggerYm;
    if (effectiveMode === "next_month") {
      scheduledYm = addMonthsToYm(triggerYm, 1);
    } else if (effectiveMode === "cutoff_day") {
      const cutoff =
        agrMode === "cutoff_day" && agreement?.timing_cutoff_day != null
          ? Math.max(1, Math.min(31, Math.trunc(toNum(agreement.timing_cutoff_day, cfg.employeePayrollCutoffDay))))
          : cfg.employeePayrollCutoffDay;
      scheduledYm = triggerDay > cutoff ? addMonthsToYm(triggerYm, 1) : triggerYm;
    } else if (effectiveMode === "days_after_trigger") {
      const lag =
        agrMode === "days_after_trigger" && agreement?.timing_lag_days != null
          ? Math.max(0, Math.trunc(toNum(agreement.timing_lag_days, 0)))
          : 0;
      scheduledYm = addDaysToYmd(cleanTrigger, lag).slice(0, 7);
    }
    return {
      triggerDateYmd: cleanTrigger,
      scheduledYm,
      paymentDateYmd: getMonthEndYmd(scheduledYm),
    };
  }

  // Contractor or unlinked payee:
  // `scheduledYm` governs Outgoings bill recognition month; `paymentDateYmd` governs Cash outflow date.
  let scheduledYm = triggerYm;
  if (effectiveMode === "next_month") {
    scheduledYm = addMonthsToYm(triggerYm, 1);
  } else if (effectiveMode === "cutoff_day") {
    const cutoff =
      agrMode === "cutoff_day" && agreement?.timing_cutoff_day != null
        ? Math.max(1, Math.min(31, Math.trunc(toNum(agreement.timing_cutoff_day, cfg.employeePayrollCutoffDay))))
        : cfg.employeePayrollCutoffDay;
    scheduledYm = triggerDay > cutoff ? addMonthsToYm(triggerYm, 1) : triggerYm;
  } else if (agrMode === "inherit" && String(contractorItem?.invoice_timing || "").trim().toLowerCase() === "next") {
    scheduledYm = addMonthsToYm(triggerYm, 1);
  }

  let paymentDateYmd = getMonthEndYmd(scheduledYm);
  if (agrMode === "same_month") {
    paymentDateYmd = getMonthEndYmd(scheduledYm);
  } else if (agrMode === "next_month") {
    paymentDateYmd = getMonthEndYmd(addMonthsToYm(triggerYm, 1));
  } else if (agrMode === "days_after_trigger" && agreement?.timing_lag_days != null) {
    const lagDays = Math.max(0, Math.min(365, Math.trunc(toNum(agreement.timing_lag_days, 0))));
    paymentDateYmd = addDaysToYmd(cleanTrigger, lagDays);
    if (agrMode === "days_after_trigger" && effectiveMode === "days_after_trigger") {
      scheduledYm = triggerYm;
    }
  } else if (String(contractorItem?.payment_timing || "").trim().toLowerCase() === "next") {
    paymentDateYmd = getMonthEndYmd(addMonthsToYm(scheduledYm, 1));
  } else if (cfg.contractorLagDays > 0) {
    paymentDateYmd = addDaysToYmd(cleanTrigger, cfg.contractorLagDays);
  }

  if (paymentDateYmd.slice(0, 7) < scheduledYm) {
    paymentDateYmd = getMonthEndYmd(scheduledYm);
  }

  return {
    triggerDateYmd: cleanTrigger,
    scheduledYm,
    paymentDateYmd,
  };
}

// ============================================================================
// INSTALMENT SCHEDULE GENERATION
// ============================================================================

export function allocatePenniesProportionally(totalAmount, weights) {
  const target = round2(totalAmount);
  if (!Array.isArray(weights) || weights.length === 0) return [];
  const cleanWeights = weights.map((w) => Math.max(0, Number(w) || 0));
  const weightSum = cleanWeights.reduce((a, b) => a + b, 0);
  if (weightSum <= 0) {
    const eq = cleanWeights.map(() => 1);
    return allocatePenniesProportionally(target, eq);
  }
  const out = [];
  let running = 0;
  for (let i = 0; i < cleanWeights.length; i++) {
    if (i === cleanWeights.length - 1) {
      out.push(round2(target - running));
    } else {
      const slice = round2((target * cleanWeights[i]) / weightSum);
      out.push(slice);
      running = round2(running + slice);
    }
  }
  return out;
}

function isInvoiceIssued(inv, accInv) {
  if (accInv) {
    const st = String(accInv.status || "").trim().toUpperCase();
    if (st && !["DRAFT", "DELETED", "VOIDED"].includes(st)) return true;
  }
  if (!inv) return false;
  if (inv.is_placeholder) return false;
  const st = String(inv.status || "").trim().toLowerCase();
  if (!st || st.includes("placeholder") || st.includes("draft") || st.includes("void") || st.includes("deleted")) {
    return false;
  }
  return (
    st.includes("paid") ||
    st.includes("awaiting") ||
    st.includes("authorised") ||
    st.includes("authorized") ||
    st.includes("sent") ||
    st.includes("part") ||
    st.includes("overdue")
  );
}

function getInvoicePaymentBreakdown(inv, accInv, invFee, defaultPayDate) {
  // Evaluate slot-level split statuses BEFORE checking whole-invoice accInv paidRatio
  const slotSt = String(inv?.status || "").trim().toLowerCase();
  const isPartPaidSlot = slotSt.includes("part-paid") || slotSt.includes("part paid");
  const hasExplicitSlotDays =
    inv?.days_to_pay !== null &&
    inv?.days_to_pay !== undefined &&
    String(inv.days_to_pay).trim() !== "" &&
    Number.isFinite(Number(inv.days_to_pay));
  if (isPartPaidSlot && !slotSt.includes("balance") && (slotSt.includes("received") || /\(\s*paid\s*\)/.test(slotSt))) {
    return {
      mode: "paid",
      paidRatio: 1,
      paidDate: hasExplicitSlotDays
        ? defaultPayDate
        : toIsoYmdFromAny(accInv?.fully_paid_date || accInv?.paid_date, defaultPayDate),
    };
  }
  if (isPartPaidSlot && slotSt.includes("balance")) {
    return {
      mode: "unpaid",
      paidRatio: 0,
      dueDate: hasExplicitSlotDays
        ? defaultPayDate
        : toIsoYmdFromAny(accInv?.due_date, defaultPayDate),
    };
  }

  if (accInv) {
    const accSt = String(accInv.status || "").trim().toUpperCase();
    const total = Math.max(0, toNum(accInv.total, 0));
    const amtDue = Math.max(0, toNum(accInv.amount_due, 0));
    const amtPaid = Math.max(0, toNum(accInv.amount_paid, total > 0 ? total - amtDue : 0));
    const paidRatio = total > 0 ? Math.max(0, Math.min(1, amtPaid / total)) : accSt === "PAID" ? 1 : 0;

    if (accSt === "PAID" || (total > 0 && amtDue <= 0.01 && amtPaid > 0)) {
      return {
        mode: "paid",
        paidRatio: 1,
        paidDate: toIsoYmdFromAny(accInv.fully_paid_date || accInv.paid_date || inv?.send_date, defaultPayDate),
      };
    }
    if (paidRatio > 0.005 && paidRatio < 0.995) {
      return {
        mode: "part_paid",
        paidRatio,
        paidDate: toIsoYmdFromAny(accInv.fully_paid_date || accInv.paid_date || inv?.send_date, defaultPayDate),
        dueDate: toIsoYmdFromAny(accInv.due_date, defaultPayDate),
      };
    }
    return {
      mode: "unpaid",
      paidRatio: 0,
      dueDate: toIsoYmdFromAny(accInv.due_date, defaultPayDate),
    };
  }

  if (slotSt === "paid" || slotSt === "complete") {
    return {
      mode: "paid",
      paidRatio: 1,
      paidDate: defaultPayDate,
    };
  }
  if (slotSt.includes("part")) {
    return {
      mode: "part_paid",
      paidRatio: 0.5,
      paidDate: defaultPayDate,
      dueDate: defaultPayDate,
    };
  }
  return {
    mode: "unpaid",
    paidRatio: 0,
    dueDate: defaultPayDate,
  };
}

function buildStandaloneTriggerSlices({
  agreement,
  job,
  invoices = [],
  paymentTranches = [],
  accountingInvoicesById = new Map(),
  feeRevenue,
  targetAmount,
  isPipeline,
  todayYmd,
  jobLabel,
}) {
  const trigger = String(agreement.payment_trigger || "on_client_payment").trim();
  const baseStartYmd = isPipeline
    ? resolveEffectivePipelineStartYmd(job, agreement._tenantKeyInfo || {}, todayYmd)
    : toIsoYmdFromAny(job?.date_confirmed || job?.start_date, todayYmd);
  const confYmd = toIsoYmdFromAny(job?.date_confirmed, baseStartYmd) || todayYmd;
  const startYmd = baseStartYmd || confYmd || todayYmd;
  const currentYm = (todayYmd || getTodayLondonYmd()).slice(0, 7);

  if (targetAmount <= 0) return [];

  if (trigger === "on_confirmation") {
    return [
      {
        triggerDateYmd: isPipeline ? startYmd : confYmd,
        unweightedAmount: round2(targetAmount),
        status: isPipeline ? "pipeline" : "payable",
        jobInvoiceId: null,
        description: `${jobLabel} (On confirmation)`,
      },
    ];
  }

  if (trigger === "monthly_spread") {
    const monthsCount = Math.max(1, Math.min(120, Math.trunc(toNum(agreement.spread_months, 1))));
    const anchor = String(agreement.spread_anchor || "confirmation").trim();
    let anchorYmd = confYmd;
    if (anchor === "job_start") {
      anchorYmd = startYmd;
    } else if (anchor === "first_invoice") {
      const firstInv = (invoices || []).find((i) => toIsoYmdFromAny(i?.send_date));
      anchorYmd = firstInv ? toIsoYmdFromAny(firstInv.send_date, startYmd) : startYmd;
    }
    const anchorDay = Number(anchorYmd.slice(8, 10)) || 1;
    const amounts = allocatePenniesProportionally(
      targetAmount,
      Array.from({ length: monthsCount }, () => 1)
    );
    return amounts.map((amt, idx) => {
      const sliceYmd = addMonthsToYmd(anchorYmd, idx, anchorDay);
      const sliceYm = sliceYmd.slice(0, 7);
      return {
        triggerDateYmd: sliceYmd,
        unweightedAmount: amt,
        status: isPipeline ? "pipeline" : sliceYm <= currentYm ? "payable" : "scheduled",
        jobInvoiceId: null,
        description: `${jobLabel} (Month ${idx + 1}/${monthsCount})`,
      };
    });
  }

  if (trigger === "custom_split") {
    const rawSched = Array.isArray(agreement.custom_schedule) ? agreement.custom_schedule : [];
    if (rawSched.length === 0) {
      return [
        {
          triggerDateYmd: startYmd,
          unweightedAmount: round2(targetAmount),
          status: isPipeline ? "pipeline" : "scheduled",
          jobInvoiceId: null,
          description: `${jobLabel} (Milestone 1)`,
        },
      ];
    }

    const fixedItems = rawSched.map((m) =>
      m?.fixedAmount !== undefined && m?.fixedAmount !== null && m?.fixedAmount !== ""
        ? round2(Math.max(0, toNum(m.fixedAmount, 0)))
        : null
    );
    const allFixed = fixedItems.every((x) => x !== null);
    let amounts;
    if (allFixed) {
      amounts = fixedItems;
    } else {
      const weights = rawSched.map((m) => Math.max(0, toNum(m?.sharePct ?? m?.pct ?? 1, 0)));
      amounts = allocatePenniesProportionally(targetAmount, weights);
    }

    return rawSched.map((m, idx) => {
      const mYmd =
        toIsoYmdFromAny(m?.paymentDate) ||
        (ISO_YM_RE.test(String(m?.targetYm || "").trim()) ? getMonthEndYmd(m.targetYm.trim()) : "") ||
        addMonthsToYmd(startYmd, idx);
      const mYm = mYmd.slice(0, 7);
      const label = String(m?.label || `Milestone ${idx + 1}`).trim();
      return {
        triggerDateYmd: mYmd,
        unweightedAmount: amounts[idx] || 0,
        status: isPipeline ? "pipeline" : mYm <= currentYm ? "payable" : "scheduled",
        jobInvoiceId: null,
        description: `${jobLabel} (${label})`,
      };
    });
  }

  // `on_client_payment` or `on_client_invoice`
  const sortedInvs = [...(invoices || [])].sort((a, b) => (Number(a?.slot_order) || 0) - (Number(b?.slot_order) || 0));
  const feeEntries = [];
  let sumInvFees = 0;

  for (let i = 0; i < sortedInvs.length; i++) {
    const inv = sortedInvs[i];
    const invFee = round2(Math.max(0, toNum(inv?.amount, 0) - toNum(inv?.of_which_recharged, 0)));
    if (invFee <= 0) continue;
    sumInvFees = round2(sumInvFees + invFee);
    feeEntries.push({ inv, invFee, slotNum: i + 1 });
  }

  if (feeEntries.length === 0) {
    const fallbackTrigger =
      trigger === "on_client_invoice"
        ? startYmd
        : addDaysToYmd(toIsoYmdFromAny(job?.end_date, startYmd), 30);
    return [
      {
        triggerDateYmd: fallbackTrigger,
        unweightedAmount: round2(targetAmount),
        status: isPipeline ? "pipeline" : "scheduled",
        jobInvoiceId: null,
        description: `${jobLabel} (${trigger === "on_client_invoice" ? "On invoice" : "On client payment"})`,
      },
    ];
  }

  // Trailing forecast slice if job fee revenue exceeds scheduled invoice fees (`leftToInvoice`)
  const leftToInvoice = round2(Math.max(0, feeRevenue - sumInvFees));
  const weights = feeEntries.map((e) => e.invFee);
  if (leftToInvoice > 0.01) {
    weights.push(leftToInvoice);
  }
  const allocatedAmounts = allocatePenniesProportionally(targetAmount, weights);
  const slices = [];

  for (let i = 0; i < feeEntries.length; i++) {
    const { inv, slotNum } = feeEntries[i];
    const sliceAmt = allocatedAmounts[i] || 0;
    if (sliceAmt <= 0) continue;

    const accInv = inv?.accounting_invoice_id ? accountingInvoicesById.get(inv.accounting_invoice_id) : null;
    const sendYmd = toIsoYmdFromAny(accInv?.issue_date || inv?.send_date, startYmd);
    const daysToPay = inv?.days_to_pay !== null && inv?.days_to_pay !== undefined ? Math.max(0, toNum(inv.days_to_pay, 30)) : 30;
    const expectedPayYmd = addDaysToYmd(sendYmd, daysToPay);
    const invRefTag = inv?.invoice_ref ? `Inv ${inv.invoice_ref}` : `Inv #${slotNum}`;

    if (trigger === "on_client_invoice") {
      const issued = !isPipeline && isInvoiceIssued(inv, accInv);
      slices.push({
        triggerDateYmd: sendYmd,
        unweightedAmount: sliceAmt,
        status: isPipeline ? "pipeline" : issued ? "payable" : "scheduled",
        jobInvoiceId: inv?.id || null,
        description: `${jobLabel} (${invRefTag})`,
      });
    } else {
      if (isPipeline) {
        slices.push({
          triggerDateYmd: expectedPayYmd,
          unweightedAmount: sliceAmt,
          status: "pipeline",
          jobInvoiceId: inv?.id || null,
          description: `${jobLabel} (${invRefTag})`,
        });
      } else {
        const invTranchesSrc = inv?.id
          ? (Array.isArray(paymentTranches) ? paymentTranches : []).filter(
              (t) => t && t.domain === "ar_invoice" && t.job_invoice_id === inv.id
            )
          : [];
        const fallbackTr = Array.isArray(inv?.field_notes?._paymentTranches) && inv.field_notes._paymentTranches.length > 0
          ? inv.field_notes._paymentTranches
          : [];
        const effectiveTr = invTranchesSrc.length > 0 ? invTranchesSrc : fallbackTr;
        if (effectiveTr.length > 0) {
          const sortedTr = [...effectiveTr].sort((a, b) => (Number(a.tranche_index) || 0) - (Number(b.tranche_index) || 0));
          const trWeights = sortedTr.map((t) => Math.max(0, toNum(t.amount_net, 0) - toNum(t.of_which_recharged, 0)));
          const trSum = trWeights.reduce((acc, w) => acc + w, 0);
          const trSliceAmts = trSum > 0.005
            ? allocatePenniesProportionally(sliceAmt, trWeights)
            : allocatePenniesProportionally(sliceAmt, sortedTr.map(() => 1));
          for (let ti = 0; ti < sortedTr.length; ti++) {
            const tr = sortedTr[ti];
            const trAmt = trSliceAmts[ti] || 0;
            if (trAmt <= 0) continue;
            const settled = isSettledTranche(tr);
            const trDate = resolveEffectiveTrancheDateYmd(tr) || expectedPayYmd;
            const trLabel = sortedTr.length === 2 && tr.tranche_kind === "scheduled_balance"
              ? "balance"
              : `instalment ${ti + 1}/${sortedTr.length}`;
            slices.push({
              triggerDateYmd: trDate,
              unweightedAmount: trAmt,
              status: settled ? "payable" : "scheduled",
              jobInvoiceId: inv?.id || null,
              description: `${jobLabel} (${invRefTag} ${trLabel})`,
            });
          }
          continue;
        }
        const payMeta = getInvoicePaymentBreakdown(inv, accInv, feeEntries[i].invFee, expectedPayYmd);
        if (payMeta.mode === "paid") {
          slices.push({
            triggerDateYmd: payMeta.paidDate,
            unweightedAmount: sliceAmt,
            status: "payable",
            jobInvoiceId: inv?.id || null,
            description: `${jobLabel} (${invRefTag})`,
          });
        } else if (payMeta.mode === "part_paid") {
          const paidSlice = round2(sliceAmt * payMeta.paidRatio);
          const remSlice = round2(sliceAmt - paidSlice);
          if (paidSlice > 0) {
            slices.push({
              triggerDateYmd: payMeta.paidDate,
              unweightedAmount: paidSlice,
              status: "payable",
              jobInvoiceId: inv?.id || null,
              description: `${jobLabel} (${invRefTag} part-paid)`,
            });
          }
          if (remSlice > 0) {
            slices.push({
              triggerDateYmd: payMeta.dueDate || expectedPayYmd,
              unweightedAmount: remSlice,
              status: "scheduled",
              jobInvoiceId: inv?.id || null,
              description: `${jobLabel} (${invRefTag} balance)`,
            });
          }
        } else {
          slices.push({
            triggerDateYmd: payMeta.dueDate || expectedPayYmd,
            unweightedAmount: sliceAmt,
            status: "scheduled",
            jobInvoiceId: inv?.id || null,
            description: `${jobLabel} (${invRefTag})`,
          });
        }
      }
    }
  }

  if (leftToInvoice > 0.01) {
    const remAmt = allocatedAmounts[allocatedAmounts.length - 1] || 0;
    if (remAmt > 0) {
      const endYmd = toIsoYmdFromAny(job?.end_date, startYmd);
      const trailYmd = trigger === "on_client_invoice" ? endYmd : addDaysToYmd(endYmd, 30);
      slices.push({
        triggerDateYmd: trailYmd,
        unweightedAmount: remAmt,
        status: isPipeline ? "pipeline" : "scheduled",
        jobInvoiceId: null,
        description: `${jobLabel} (Uninvoiced balance)`,
      });
    }
  }

  return slices;
}

/**
 * Generates target instalment records for a single commission agreement.
 * Preserves locked (`invoiced`/`paid`) instalments verbatim and reconciles
 * unpaid slices, manual overrides, retainer duration caps, and pipeline weights.
 */
/**
 * @param {object} [params]
 * @param {import("../types/pulse-domain.js").CommissionAgreementInput | null} [params.agreement]
 * @param {any} [params.job]
 * @param {any} [params.retainerSeries]
 * @param {any[]} [params.retainerPeriods]
 * @param {any[]} [params.seriesJobs]
 * @param {any[]} [params.invoices]
 * @param {any[]} [params.paymentTranches]
 * @param {Map<string, any[]> | null} [params.invoicesByJobId]
 * @param {Map<string, any>} [params.accountingInvoicesById]
 * @param {any[]} [params.existingInstalments]
 * @param {any} [params.clientConfig]
 * @param {any} [params.contractorItem]
 * @param {import("../types/pulse-domain.js").TenantKeyInfoHydrated} [params.tenantKeyInfo]
 * @param {string} [params.todayYmd]
 */
export function generateCommissionInstalments({
  agreement = null,
  job = null,
  retainerSeries = null,
  retainerPeriods = [],
  seriesJobs = [],
  invoices = [],
  paymentTranches = [],
  invoicesByJobId = null,
  accountingInvoicesById = new Map(),
  existingInstalments = [],
  clientConfig = {},
  contractorItem = null,
  tenantKeyInfo = {},
  todayYmd = "",
} = {}) {
  if (!agreement || !agreement.id) return [];
  if (clientConfig && clientConfig.enabled === false) {
    const lockedOnly = [...(existingInstalments || [])]
      .filter((inst) => LOCKED_INSTALMENT_STATUSES.has(String(inst?.status || "").toLowerCase()))
      .sort((a, b) => (Number(a?.instalment_index) || 0) - (Number(b?.instalment_index) || 0))
      .map((inst) => ({ ...inst, is_locked: true }));
    return lockedOnly;
  }

  const refToday = toIsoYmdFromAny(todayYmd) || getTodayLondonYmd();
  const isPipeline = String(job?.tab_type || retainerSeries?.tab_type || agreement.tab_type || "confirmed").toLowerCase() === "pipeline";
  const jobLabel =
    [job?.customer_name || retainerSeries?.customer_name, job?.job_name || retainerSeries?.series_name]
      .filter(Boolean)
      .join(" — ") || "Commission";

  const sortedExisting = [...(existingInstalments || [])].sort(
    (a, b) => (Number(a?.instalment_index) || 0) - (Number(b?.instalment_index) || 0)
  );
  const lockedExisting = sortedExisting.filter((inst) => LOCKED_INSTALMENT_STATUSES.has(String(inst?.status || "").toLowerCase()));
  const unlockedByIndex = new Map();
  const unlockedByInvoiceId = new Map();
  const unlockedByPeriodId = new Map();
  for (const inst of sortedExisting) {
    if (!LOCKED_INSTALMENT_STATUSES.has(String(inst?.status || "").toLowerCase())) {
      unlockedByIndex.set(Number(inst?.instalment_index) || 0, inst);
      if (inst?.job_invoice_id) {
        if (!unlockedByInvoiceId.has(inst.job_invoice_id)) unlockedByInvoiceId.set(inst.job_invoice_id, []);
        unlockedByInvoiceId.get(inst.job_invoice_id).push(inst);
      }
      if (inst?.retainer_period_id) {
        if (!unlockedByPeriodId.has(inst.retainer_period_id)) unlockedByPeriodId.set(inst.retainer_period_id, []);
        unlockedByPeriodId.get(inst.retainer_period_id).push(inst);
      }
    }
  }

  const preserveLockedList = lockedExisting.map((inst) => ({
    ...inst,
    is_locked: true,
  }));

  // If a Pipeline job or retainer series has been copied to Confirmed (pending relink) or has 0% likelihood -> cancel unpaid slices
  const pipelineSuperseded =
    isPipeline &&
    (job
      ? isCopiedToConfirmedFlag(job.copied_to_confirmed) || normalizeLikelihoodPct(job.likelihood_pct, "pipeline") <= 0
      : Array.isArray(seriesJobs) &&
        seriesJobs.length > 0 &&
        seriesJobs.every(
          (sj) => isCopiedToConfirmedFlag(sj?.copied_to_confirmed) || normalizeLikelihoodPct(sj?.likelihood_pct, "pipeline") <= 0
        ));
  if (pipelineSuperseded) {
    return [
      ...preserveLockedList,
      ...[...unlockedByIndex.values()].map((inst) => ({
        ...inst,
        status: "cancelled",
        unweighted_amount: 0,
        likelihood_pct: 0,
        effective_amount: 0,
      })),
    ];
  }

  const likelihoodPct = isPipeline
    ? normalizeLikelihoodPct(job?.likelihood_pct ?? seriesJobs?.[0]?.likelihood_pct ?? 1, "pipeline")
    : 1;
  const effectiveAgreement = { ...agreement, _tenantKeyInfo: tenantKeyInfo };

  let rawSlices = [];

  const isRetainer = Boolean(retainerSeries || isRetainerJobRow(job));
  const retainerDurationMode = String(agreement.retainer_duration_mode || "ongoing").trim();
  const maxRetainerMonths =
    retainerDurationMode === "one_off"
      ? 1
      : retainerDurationMode === "first_x_months"
        ? Math.max(1, Math.min(120, Math.trunc(toNum(agreement.retainer_duration_months, 12))))
        : Infinity;

  if (isRetainer && retainerDurationMode !== "one_off") {
    // Retainer series commission across individual monthly periods (capped at `maxRetainerMonths`)
    const periodsList = [];
    if (Array.isArray(retainerPeriods) && retainerPeriods.length > 0) {
      const sortedPeriods = [...retainerPeriods].sort((a, b) => (Number(a?.period_index) || 0) - (Number(b?.period_index) || 0));
      for (let i = 0; i < sortedPeriods.length; i++) {
        if (i >= maxRetainerMonths) break;
        const p = sortedPeriods[i];
        const pJob =
          (p.job_id && Array.isArray(seriesJobs) ? seriesJobs.find((j) => j.id === p.job_id) : null) ||
          job ||
          (Array.isArray(seriesJobs) && seriesJobs.length > 0 ? seriesJobs[0] : null);
        const candidateInvs =
          p.job_id && invoicesByJobId instanceof Map ? invoicesByJobId.get(p.job_id) || [] : invoices;
        const periodInvs = candidateInvs.filter((inv) => inv?.retainer_period_id === p.id);
        const periodInvFeeSum = round2(
          Math.max(
            0,
            periodInvs.reduce((s, inv) => s + (toNum(inv?.amount, 0) - toNum(inv?.of_which_recharged, 0)), 0)
          )
        );
        const rawPeriodRev = round2(Math.max(0, toNum(p.revenue, 0)));
        const fallbackBaseRev = round2(Math.max(0, toNum(retainerSeries?.base_revenue ?? pJob?.revenue, 0)));
        const pFee = rawPeriodRev > 0 ? rawPeriodRev : periodInvFeeSum > 0 ? periodInvFeeSum : fallbackBaseRev;
        const hasPeriodDcOv = p.direct_costs !== null && p.direct_costs !== undefined && (Boolean(p.metadata?.directCostOverridden) || String(p.period_status || "") === "closed_pin" || toNum(p.direct_costs, 0) > 0);
        const rawPeriodDc = round2(Math.max(0, toNum(p.direct_costs, 0)));
        const fallbackBaseDc = round2(Math.max(0, toNum(retainerSeries?.base_direct_costs ?? pJob?.direct_costs, 0)));
        const pAllDirectDc = hasPeriodDcOv ? rawPeriodDc : fallbackBaseDc;
        const pPtDc = resolveRetainerCommissionPassthroughCosts({ period: p, retainerSeries, job: pJob, fallbackJob: job, allDirectCosts: pAllDirectDc, tenantKeyInfo });
        const pAmt = computeCommissionAgreementTotal({
          agreement,
          feeRevenue: pFee,
          grossMargin: round2(pFee - pPtDc),
          allDirectMargin: round2(pFee - pAllDirectDc),
        });
        periodsList.push({
          idx: i,
          periodId: p.id,
          jobId: p.job_id || job?.id || null,
          periodLabel: p.period_ym || `Month ${i + 1}`,
          startDate: p.start_date || `${p.period_ym}-01`,
          endDate: p.end_date || getMonthEndYmd(p.period_ym),
          feeRevenue: pFee,
          amount: pAmt,
          invoices: periodInvs,
        });
      }
    } else if (Array.isArray(seriesJobs) && seriesJobs.length > 0) {
      const sortedJobs = [...seriesJobs].sort((a, b) => {
        const ymA = String(a?.retainer_period_ym || toIsoYmdFromAny(a?.start_date, "")).slice(0, 7);
        const ymB = String(b?.retainer_period_ym || toIsoYmdFromAny(b?.start_date, "")).slice(0, 7);
        return ymA.localeCompare(ymB) || (Number(a?.sort_order) || 0) - (Number(b?.sort_order) || 0);
      });
      for (let i = 0; i < sortedJobs.length; i++) {
        if (i >= maxRetainerMonths) break;
        const pj = sortedJobs[i];
        const pjInvs = invoicesByJobId instanceof Map ? invoicesByJobId.get(pj.id) || [] : invoices.filter((inv) => inv?.job_id === pj.id);
        const { feeRevenue: pFee, grossMargin: pGm, allDirectMargin: pAllDm } = computeJobFeeAndMarginForCommission(pj, pjInvs, tenantKeyInfo);
        const pAmt = computeCommissionAgreementTotal({ agreement, feeRevenue: pFee, grossMargin: pGm, allDirectMargin: pAllDm });
        periodsList.push({
          idx: i,
          periodId: null,
          jobId: pj.id,
          periodLabel: pj.retainer_period_ym || toIsoYmdFromAny(pj.start_date, "").slice(0, 7) || `Month ${i + 1}`,
          startDate: pj.start_date,
          endDate: pj.end_date,
          feeRevenue: pFee,
          amount: pAmt,
          invoices: pjInvs,
        });
      }
    } else if (job) {
      // Unexpanded Pipeline retainer (or single-row retainer): generate monthly horizon slices
      const effStart = resolveEffectivePipelineStartYmd(job, tenantKeyInfo, refToday) || refToday;
      let totalMonths = 1;
      if (job.no_end_date || !job.end_date) {
        totalMonths = Math.max(1, Math.trunc(toNum(tenantKeyInfo?.no_end_date_retainer_months, 18)));
      } else {
        totalMonths = countInclusiveMonthsBetweenYmds(effStart, toIsoYmdFromAny(job.end_date, effStart));
      }
      const cappedMonths = Math.min(totalMonths, maxRetainerMonths, 60);
      const { feeRevenue: mFee, grossMargin: mGm, allDirectMargin: mAllDm } = computeJobFeeAndMarginForCommission(job, invoices, tenantKeyInfo);
      const perMonthAmt = computeCommissionAgreementTotal({ agreement, feeRevenue: mFee, grossMargin: mGm, allDirectMargin: mAllDm });
      const anchorDay = Number(effStart.slice(8, 10)) || 1;

      for (let i = 0; i < cappedMonths; i++) {
        const pStart = addMonthsToYmd(effStart, i, anchorDay);
        const pYm = pStart.slice(0, 7);
        periodsList.push({
          idx: i,
          periodId: null,
          jobId: job.id,
          periodLabel: pYm,
          startDate: pStart,
          endDate: getMonthEndYmd(pYm),
          feeRevenue: mFee,
          amount: perMonthAmt,
          invoices: i === 0 ? invoices : [],
        });
      }
    }

    const lockedSumByPeriodId = new Map();
    const lockedByJobMonth = new Map();
    const lockedInvoiceIdsByPeriodId = new Map();
    const lockedInvoiceIdsByJobMonth = new Map();
    for (const inst of lockedExisting) {
      const amt = toNum(inst?.unweighted_amount, 0);
      if (inst?.retainer_period_id) {
        const pid = String(inst.retainer_period_id);
        lockedSumByPeriodId.set(pid, round2((lockedSumByPeriodId.get(pid) || 0) + amt));
        if (inst?.job_invoice_id) {
          if (!lockedInvoiceIdsByPeriodId.has(pid)) lockedInvoiceIdsByPeriodId.set(pid, new Set());
          lockedInvoiceIdsByPeriodId.get(pid).add(inst.job_invoice_id);
        }
      } else {
        const tYm = String(toIsoYmdFromAny(inst?.trigger_date, "") || inst?.scheduled_month || "").slice(0, 7);
        const jIdKey = String(inst?.job_id || job?.id || "");
        if (jIdKey && tYm) {
          const jmKey = `${jIdKey}::${tYm}`;
          lockedByJobMonth.set(jmKey, round2((lockedByJobMonth.get(jmKey) || 0) + amt));
          if (inst?.job_invoice_id) {
            if (!lockedInvoiceIdsByJobMonth.has(jmKey)) lockedInvoiceIdsByJobMonth.set(jmKey, new Set());
            lockedInvoiceIdsByJobMonth.get(jmKey).add(inst.job_invoice_id);
          }
        }
      }
    }
    const perPeriodTrigger =
      agreement.payment_trigger === "monthly_spread" || agreement.payment_trigger === "custom_split"
        ? "on_client_invoice"
        : agreement.payment_trigger;

    for (const per of periodsList) {
      if (per.amount <= 0) continue;
      const periodYmKey = String(per.periodLabel || toIsoYmdFromAny(per.startDate, "")).slice(0, 7);
      const jmKey = `${String(per.jobId || job?.id || "")}::${periodYmKey}`;
      const lockedPeriodSum = per.periodId
        ? lockedSumByPeriodId.get(String(per.periodId)) || 0
        : lockedByJobMonth.get(jmKey) || 0;
      const openPeriodAmt = round2(per.amount - lockedPeriodSum);
      if (openPeriodAmt <= 0.005) continue;

      const periodJobProxy = {
        ...(job || {}),
        id: per.jobId || job?.id || null,
        tab_type: isPipeline ? "pipeline" : "confirmed",
        date_confirmed: per.startDate,
        start_date: per.startDate,
        end_date: per.endDate,
        revenue: per.feeRevenue,
      };
      const periodSlices = buildStandaloneTriggerSlices({
        agreement: { ...effectiveAgreement, payment_trigger: perPeriodTrigger },
        job: periodJobProxy,
        invoices: per.invoices,
        paymentTranches,
        accountingInvoicesById,
        feeRevenue: per.feeRevenue,
        targetAmount: per.amount,
        isPipeline,
        todayYmd: refToday,
        jobLabel: `${jobLabel} (${per.periodLabel})`,
      });
      if (lockedPeriodSum > 0.005) {
        const lockedInvIds = per.periodId
          ? lockedInvoiceIdsByPeriodId.get(String(per.periodId)) || new Set()
          : lockedInvoiceIdsByJobMonth.get(jmKey) || new Set();
        const unlockedCandidates =
          lockedInvIds.size > 0
            ? periodSlices.filter((s) => !(s.jobInvoiceId && lockedInvIds.has(s.jobInvoiceId)))
            : [];
        if (unlockedCandidates.length > 0) {
          const weights = unlockedCandidates.map((s) => Math.max(0.01, toNum(s.unweightedAmount, 0)));
          const adjusted = allocatePenniesProportionally(openPeriodAmt, weights);
          for (let si = 0; si < unlockedCandidates.length; si++) {
            const s = unlockedCandidates[si];
            rawSlices.push({
              ...s,
              unweightedAmount: adjusted[si] || 0,
              jobId: per.jobId || job?.id || null,
              retainerPeriodId: per.periodId || null,
            });
          }
        } else {
          rawSlices.push({
            triggerDateYmd: toIsoYmdFromAny(per.startDate, refToday) || refToday,
            unweightedAmount: openPeriodAmt,
            status: isPipeline ? "pipeline" : "payable",
            jobInvoiceId: null,
            jobId: per.jobId || job?.id || null,
            retainerPeriodId: per.periodId || null,
            description: `${jobLabel} (${per.periodLabel}) (Adjustment)`,
          });
        }
      } else {
        for (const s of periodSlices) {
          rawSlices.push({
            ...s,
            jobId: per.jobId || job?.id || null,
            retainerPeriodId: per.periodId || null,
          });
        }
      }
    }
  } else {
    // Standalone project OR one-off retainer commission
    const feeCtx = isRetainer && retainerSeries
      ? (() => {
          const sortedPeriods = Array.isArray(retainerPeriods) && retainerPeriods.length > 0 ? [...retainerPeriods].sort((a, b) => String(a?.period_ym || "").localeCompare(String(b?.period_ym || ""))) : [];
          const p0 = sortedPeriods[0] || null;
          const p0Rev = p0 ? toNum(p0.revenue, 0) : 0;
          const feeRev = round2(Math.max(0, p0Rev > 0 ? p0Rev : toNum(retainerSeries.base_revenue, 0)));
          const allDc = round2(Math.max(0, p0 && (Boolean(p0.metadata?.directCostOverridden) || String(p0.period_status || "") === "closed_pin" || toNum(p0.direct_costs, 0) > 0) ? toNum(p0.direct_costs, 0) : toNum(retainerSeries.base_direct_costs, 0)));
          const ptDc = resolveRetainerCommissionPassthroughCosts({ period: p0, retainerSeries, job, fallbackJob: Array.isArray(seriesJobs) ? seriesJobs[0] : null, allDirectCosts: allDc, tenantKeyInfo });
          return { feeRevenue: feeRev, grossMargin: round2(feeRev - ptDc), allDirectMargin: round2(feeRev - allDc) };
        })()
      : computeJobFeeAndMarginForCommission(job, invoices, tenantKeyInfo);
    const totalCommission = computeCommissionAgreementTotal({
      agreement,
      feeRevenue: feeCtx.feeRevenue,
      grossMargin: feeCtx.grossMargin,
      allDirectMargin: feeCtx.allDirectMargin,
    });

    const lockedSum = round2(lockedExisting.reduce((acc, inst) => acc + toNum(inst?.unweighted_amount, 0), 0));
    const remainingTarget = round2(totalCommission - lockedSum);

    if (remainingTarget > 0.005) {
      const generated = buildStandaloneTriggerSlices({
        agreement: effectiveAgreement,
        job,
        invoices,
        paymentTranches,
        accountingInvoicesById,
        feeRevenue: feeCtx.feeRevenue,
        targetAmount: totalCommission,
        isPipeline,
        todayYmd: refToday,
        jobLabel,
      });

      if (lockedSum > 0) {
        // Reconcile unlocked slices so (lockedSum + unlockedSum) === totalCommission.
        // Exclude by job_invoice_id first when invoice IDs are present so out-of-order
        // invoice payments (e.g. Inv 2 paid before Inv 1) never drop the earlier unpaid slice.
        const lockedInvoiceIds = new Set(lockedExisting.map((inst) => inst?.job_invoice_id).filter(Boolean));
        const unlockedCandidates =
          lockedInvoiceIds.size > 0
            ? generated.filter((s) => !(s.jobInvoiceId && lockedInvoiceIds.has(s.jobInvoiceId)))
            : generated.slice(lockedExisting.length);
        if (unlockedCandidates.length > 0) {
          const weights = unlockedCandidates.map((s) => Math.max(0.01, toNum(s.unweightedAmount, 0)));
          const adjusted = allocatePenniesProportionally(remainingTarget, weights);
          rawSlices = unlockedCandidates.map((s, idx) => ({
            ...s,
            unweightedAmount: adjusted[idx] || 0,
            jobId: job?.id || null,
            retainerPeriodId: null,
          }));
        } else {
          // All original slices were already paid, and job revenue subsequently increased -> add true-up slice
          rawSlices = [
            {
              triggerDateYmd: refToday,
              unweightedAmount: remainingTarget,
              status: isPipeline ? "pipeline" : "payable",
              jobInvoiceId: null,
              jobId: job?.id || null,
              retainerPeriodId: null,
              description: `${jobLabel} (Adjustment)`,
            },
          ];
        }
      } else {
        rawSlices = generated.map((s) => ({
          ...s,
          jobId: job?.id || null,
          retainerPeriodId: null,
        }));
      }
    } else if (remainingTarget < -0.005) {
      // B01-10: Emit negative clawback adjustment slice when a credit note reduces commission below lockedSum
      rawSlices = [
        {
          triggerDateYmd: refToday,
          unweightedAmount: remainingTarget,
          status: isPipeline ? "pipeline" : "payable",
          jobInvoiceId: null,
          jobId: job?.id || null,
          retainerPeriodId: null,
          description: `${jobLabel} (Credit note clawback)`,
        },
      ];
    }
  }

  // Reconcile retainer locked instalments if total locked exceeds or matches
  const lockedIndexes = new Set(lockedExisting.map((inst) => Number(inst?.instalment_index) || 0));
  const usedPrevIds = new Set();
  const claimUnusedPrev = (candList = [], preferredStatus = "") => {
    const unused = (candList || []).filter((i) => i && (!i.id || !usedPrevIds.has(i.id)));
    if (unused.length === 0) return null;
    const picked = (preferredStatus && unused.find((i) => i.status === preferredStatus)) || unused[0];
    if (picked?.id) usedPrevIds.add(picked.id);
    return picked;
  };
  let nextIdx = 0;
  const allocatedUnlocked = [];

  for (const slice of rawSlices) {
    while (lockedIndexes.has(nextIdx)) nextIdx++;
    let prevInst = null;
    if (slice.jobInvoiceId && unlockedByInvoiceId.has(slice.jobInvoiceId)) {
      prevInst = claimUnusedPrev(unlockedByInvoiceId.get(slice.jobInvoiceId), slice.status);
    }
    if (!prevInst && slice.retainerPeriodId && unlockedByPeriodId.has(slice.retainerPeriodId)) {
      prevInst = claimUnusedPrev(unlockedByPeriodId.get(slice.retainerPeriodId), slice.status);
    }
    if (!prevInst) {
      const idxCand = unlockedByIndex.get(nextIdx);
      if (idxCand && (!idxCand.id || !usedPrevIds.has(idxCand.id))) {
        prevInst = idxCand;
        if (idxCand.id) usedPrevIds.add(idxCand.id);
      }
    }
    const timing = resolveCommissionPayoutTiming({
      triggerDateYmd: slice.triggerDateYmd,
      payeeType: agreement.payee_type,
      agreement,
      clientConfig,
      contractorItem,
      todayYmd: refToday,
    });

    const isManual = Boolean(prevInst?.is_manual_override);
    const finalYm =
      isManual && ISO_YM_RE.test(String(prevInst?.override_ym || "").trim())
        ? prevInst.override_ym.trim()
        : timing.scheduledYm;
    const finalPayDate =
      isManual && prevInst?.override_payment_date
        ? toIsoYmdFromAny(prevInst.override_payment_date, timing.paymentDateYmd)
        : isManual && ISO_YM_RE.test(finalYm)
          ? getMonthEndYmd(finalYm)
          : timing.paymentDateYmd;
    const finalUnweighted =
      isManual && prevInst?.override_amount !== null && prevInst?.override_amount !== undefined
        ? round2(Math.max(0, toNum(prevInst.override_amount, slice.unweightedAmount)))
        : round2(slice.unweightedAmount);
    const finalEffective = round2(finalUnweighted * likelihoodPct);

    allocatedUnlocked.push({
      id: prevInst?.id || null,
      client_id: agreement.client_id,
      client_name: agreement.client_name || "",
      commission_id: agreement.id,
      job_id: slice.jobId || agreement.job_id || null,
      retainer_period_id: slice.retainerPeriodId || null,
      job_invoice_id: slice.jobInvoiceId || null,
      accounting_direct_cost_id: prevInst?.accounting_direct_cost_id || null,
      instalment_index: nextIdx,
      status: slice.status,
      trigger_date: timing.triggerDateYmd,
      scheduled_ym: finalYm,
      payment_date: finalPayDate,
      unweighted_amount: finalUnweighted,
      likelihood_pct: likelihoodPct,
      effective_amount: finalEffective,
      is_manual_override: isManual,
      override_ym: prevInst?.override_ym || "",
      override_payment_date: prevInst?.override_payment_date || "",
      override_amount: prevInst?.override_amount ?? null,
      paid_month_ym: prevInst?.paid_month_ym || "",
      paid_date: prevInst?.paid_date || "",
      external_bill_id: prevInst?.external_bill_id || "",
      description: String(slice.description || "").slice(0, 220),
    });
    nextIdx++;
  }

  return [...preserveLockedList, ...allocatedUnlocked].sort(
    (a, b) => (Number(a?.instalment_index) || 0) - (Number(b?.instalment_index) || 0)
  );
}

export function sanitizeCommissionNoteSegment(val) {
  return String(val ?? "")
    .replace(/[\r\n{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isPrototypeSafeKey(key) {
  return Boolean(key) && !PROTOTYPE_KEYS.has(key);
}

/**
 * Extracts a clean payee token from either standalone CRM payee fields
 * (e.g. "Ali S") or combined single-column rate+payee fields
 * (e.g. "10% N&O(REF)", "15% MNC", "£1,500 fixed Partner Co", "N&O - 15%").
 */
export function extractCrmCommissionPayeeName(rawPayee) {
  if (rawPayee === null || rawPayee === undefined) return "";
  let s = String(rawPayee).trim();
  if (!s) return "";
  if (/^(?:none|n\/?a|nil|no|tbc|tbd|unknown|unassigned|\?+|-+|—+)$/i.test(s)) return "";

  const leadPct = s.match(/^\s*\d+(?:\.\d+)?\s*%(?:\s*(?:of\s*)?(?:fee(?:\s*revenue)?|gross\s*margin|margin|gp|rev(?:enue)?))?(?:\s*[-–:|/]\s*|\s+)/i);
  if (leadPct && s.slice(leadPct[0].length).trim()) {
    s = s.slice(leadPct[0].length).trim();
  } else {
    const leadCurrency = s.match(/^\s*(?:[£$€]\s*[\d,]+(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s*(?:gbp|usd|eur|fixed|flat))(?:\s*(?:fixed|flat))?(?:\s*[-–:|/]\s*|\s+)/i);
    if (leadCurrency && s.slice(leadCurrency[0].length).trim()) {
      s = s.slice(leadCurrency[0].length).trim();
    } else {
      const trailPct = s.match(/^(.*?)\s*(?:[-–:|/(]\s*)?\d+(?:\.\d+)?\s*%\s*\)?$/i);
      if (trailPct && trailPct[1] && /[a-zA-Z]/.test(trailPct[1])) {
        s = trailPct[1].trim();
      } else {
        const trailCurr = s.match(/^(.*?)\s*(?:[-–:|/(]\s*)?(?:[£$€]\s*[\d,]+(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s*(?:gbp|usd|eur|fixed|flat))\s*\)?$/i);
        if (trailCurr && trailCurr[1] && /[a-zA-Z]/.test(trailCurr[1])) {
          s = trailCurr[1].trim();
        }
      }
    }
  }

  s = s.replace(/^[-–:|/,\s]+|[-–:|/,\s]+$/g, "").trim();
  if (!s || !/[a-zA-Z]/.test(s)) return "";
  if (/^(?:none|n\/?a|nil|no|tbc|tbd|unknown|unassigned|\?+)$/i.test(s)) return "";
  return s.slice(0, 160);
}

const CORPORATE_AMPERSAND_SUFFIX_RE =
  /\b(?:ltd|limited|llp|inc|plc|co|company|partners|group|associates|agency|consulting|studio|media|solutions|ventures|holdings)\.?$/i;

/**
 * Splits a multi-payee CRM field (e.g. "Patrick + Gareth", "Charli, Jen + Gareth",
 * "Gareth/Patrick") into deduplicated individual payee tokens while preserving
 * single company/alias names (e.g. "N&O", "Noughts & Ones", "Smith & Co Ltd")
 * and dropping placeholders ("TBC", "N/A", "None").
 */
export function extractCrmCommissionPayeeNames(rawPayee, { knownSingleKeys = null } = {}) {
  const wholeClean = extractCrmCommissionPayeeName(rawPayee);
  if (!wholeClean) return [];
  const wholeNorm = normalizePayeeAliasKey(wholeClean);
  if (knownSingleKeys instanceof Set && wholeNorm && knownSingleKeys.has(wholeNorm)) {
    return [wholeClean];
  }

  const primaryChunks = wholeClean.split(/\s*(?:[+,;/]|\band\b)\s*/i);
  const rawTokens = [];
  for (const chunk of primaryChunks) {
    const trimmed = String(chunk || "").trim();
    if (!trimmed) continue;
    const chunkNorm = normalizePayeeAliasKey(trimmed);
    if (
      (knownSingleKeys instanceof Set && chunkNorm && knownSingleKeys.has(chunkNorm)) ||
      CORPORATE_AMPERSAND_SUFFIX_RE.test(trimmed)
    ) {
      rawTokens.push(trimmed);
    } else {
      for (const sub of trimmed.split(/\s+&\s+/)) {
        if (String(sub || "").trim()) rawTokens.push(sub.trim());
      }
    }
  }

  const out = [];
  const seen = new Set();
  for (const tok of rawTokens) {
    const cleaned = extractCrmCommissionPayeeName(tok);
    if (!cleaned) continue;
    const norm = normalizePayeeAliasKey(cleaned);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(cleaned);
    if (out.length >= 10) break;
  }
  return out;
}

/**
 * Evenly splits a parsed rate or fixed commission amount across `count` co-payees.
 */
export function splitCommissionRateEvenly(parsedRate, count = 1) {
  if (!parsedRate) return [];
  const n = Math.max(1, Math.trunc(Number(count) || 1));
  if (n <= 1) return [{ ...parsedRate }];
  if (parsedRate.calcBasis === "fixed_amount") {
    const slices = allocatePenniesProportionally(parsedRate.fixedAmount, Array(n).fill(1));
    return slices.map((amt) => ({ calcBasis: "fixed_amount", ratePct: 0, fixedAmount: amt }));
  }
  const perRate = Math.round((toNum(parsedRate.ratePct, 0) / n) * 1_000_000) / 1_000_000;
  return Array.from({ length: n }, () => ({
    calcBasis: parsedRate.calcBasis,
    ratePct: perRate,
    fixedAmount: 0,
  }));
}

/**
 * Parses flexible CRM commission rate or fixed-amount strings:
 *   - "10%", "12.5% margin", "£1,500", "2500 fixed", or bare numbers disambiguated
 *     via column header hints (e.g. "Commission %" vs "Commission Amount (£)").
 * Returns `{ calcBasis, ratePct, fixedAmount }` or `null` when zero/blank/none.
 */
export function parseCrmCommissionRateOrAmount(rawRateOrAmount, { headerHint = "", rawTerms = "" } = {}) {
  if (rawRateOrAmount === null || rawRateOrAmount === undefined) return null;
  const s = String(rawRateOrAmount).trim();
  if (!s) return null;
  if (/^(?:none|n\/?a|nil|no|-+|—+|0+(?:\.0+)?%?)$/i.test(s)) return null;

  const numMatch = s.replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
  if (!numMatch) return null;
  const n = Number(numMatch[0]);
  if (!Number.isFinite(n) || n <= 0) return null;

  const contextText = `${s} ${String(rawTerms || "")} ${String(headerHint || "")}`;
  const pctBasis = /\b(?:gross\s*margin|margin|gross\s*profit|gp|profit)\b/i.test(contextText)
    ? "pct_gross_margin"
    : "pct_fee_revenue";

  const valueHasCurrencyOrFixed = /[£$€]|\b(?:gbp|usd|eur|fixed|flat)\b/i.test(s);
  if (valueHasCurrencyOrFixed) {
    return {
      calcBasis: "fixed_amount",
      ratePct: 0,
      fixedAmount: round2(Math.min(10_000_000, n)),
    };
  }

  const valueHasPct = /%|\b(?:pct|percent|percentage)\b/i.test(s);
  if (valueHasPct) {
    return {
      calcBasis: pctBasis,
      ratePct: Math.max(0, Math.min(1, n / 100)),
      fixedAmount: 0,
    };
  }

  const hint = String(headerHint || "").trim();
  const headerIsPct =
    /%|\b(?:pct|percent|percentage|rate)\b/i.test(hint) && !/[£$€]|\b(?:amount|fixed|flat)\b/i.test(hint);
  const headerIsFixed =
    /[£$€]|\b(?:amount|fixed|flat|gbp|usd|eur)\b/i.test(hint) && !/%|\b(?:pct|percent|percentage|rate)\b/i.test(hint);

  if (headerIsFixed) {
    return {
      calcBasis: "fixed_amount",
      ratePct: 0,
      fixedAmount: round2(Math.min(10_000_000, n)),
    };
  }

  if (headerIsPct) {
    return {
      calcBasis: pctBasis,
      ratePct: Math.max(0, Math.min(1, n <= 1 ? n : n / 100)),
      fixedAmount: 0,
    };
  }

  // Ambiguous bare number + generic header (e.g. "Commission"):
  if (n < 1) {
    return {
      calcBasis: pctBasis,
      ratePct: Math.max(0, Math.min(1, n)),
      fixedAmount: 0,
    };
  }
  if (n <= 50) {
    return {
      calcBasis: pctBasis,
      ratePct: Math.max(0, Math.min(1, n / 100)),
      fixedAmount: 0,
    };
  }
  return {
    calcBasis: "fixed_amount",
    ratePct: 0,
    fixedAmount: round2(Math.min(10_000_000, n)),
  };
}

/**
 * Parses optional CRM commission terms strings into schedule trigger + spread + retainer duration settings.
 * @param {string} [rawTerms]
 * @param {string | Record<string, any>} [defaultsOrTrigger]
 */
export function parseCrmCommissionTerms(rawTerms = "", defaultsOrTrigger = "on_client_payment") {
  const t = String(rawTerms || "").trim();
  const isObj = defaultsOrTrigger !== null && typeof defaultsOrTrigger === "object" && !Array.isArray(defaultsOrTrigger);
  const defObj = isObj ? /** @type {Record<string, any>} */ (defaultsOrTrigger) : null;
  const rawTrig = defObj
    ? String(defObj.defaultPaymentTrigger || "on_client_payment").trim()
    : String(defaultsOrTrigger || "on_client_payment").trim();
  const fallbackTrigger =
    VALID_PAYMENT_TRIGGERS.has(rawTrig) && rawTrig !== "custom_split"
      ? rawTrig
      : "on_client_payment";
  const fallbackSpreadMonths = defObj
    ? Math.max(1, Math.min(120, Math.trunc(toNum(defObj.defaultSpreadMonths, 3)) || 3))
    : fallbackTrigger === "monthly_spread"
      ? 3
      : 1;
  const rawAnchor = defObj ? String(defObj.defaultSpreadAnchor || "confirmation").trim() : "confirmation";
  const fallbackSpreadAnchor = VALID_SPREAD_ANCHORS.has(rawAnchor) ? rawAnchor : "confirmation";
  const rawRetMode = defObj ? String(defObj.defaultRetainerDurationMode || "ongoing").trim() : "ongoing";
  const fallbackRetMode = VALID_RETAINER_DURATION_MODES.has(rawRetMode) ? rawRetMode : "ongoing";
  const fallbackRetMonths =
    fallbackRetMode === "first_x_months"
      ? Math.max(1, Math.min(120, Math.trunc(toNum(defObj ? defObj.defaultRetainerDurationMonths : 12, 12)) || 12))
      : null;

  let paymentTrigger = fallbackTrigger;
  let spreadMonths = paymentTrigger === "monthly_spread" ? fallbackSpreadMonths : 1;
  let spreadAnchor = paymentTrigger === "monthly_spread" ? fallbackSpreadAnchor : "confirmation";

  const spreadM =
    t.match(/\b(?:spread|monthly|over)\s*(?:evenly\s*)?(?:over\s*)?(\d{1,3})\s*(?:m|mo|mos|month|months)\b/i) ||
    t.match(/\b(\d{1,3})\s*(?:m|mo|mos|month|months)\s*spread\b/i);
  if (spreadM) {
    paymentTrigger = "monthly_spread";
    spreadMonths = Math.max(1, Math.min(120, parseInt(spreadM[1], 10) || 1));
    if (/first\s*invoice/i.test(t)) spreadAnchor = "first_invoice";
    else if (/job\s*start|start\s*date/i.test(t)) spreadAnchor = "job_start";
    else spreadAnchor = "confirmation";
  } else if (/\b(?:on\s*confirm(?:ation)?|upon\s*confirm(?:ation)?|100%\s*(?:on\s*)?confirm(?:ation)?|up[\s-]*front|on\s*sign(?:ing|ed)?)\b/i.test(t)) {
    paymentTrigger = "on_confirmation";
    spreadMonths = 1;
    spreadAnchor = "confirmation";
  } else if (/\b(?:on\s*(?:client\s*)?invoice|when\s*invoiced|upon\s*invoice|invoice\s*sent|on\s*billing)\b/i.test(t)) {
    paymentTrigger = "on_client_invoice";
    spreadMonths = 1;
    spreadAnchor = "confirmation";
  } else if (/\b(?:on\s*(?:client\s*)?pay(?:ment)?|when\s*(?:client\s*)?paid|upon\s*pay(?:ment)?|cash\s*received|paid\s*invoice)\b/i.test(t)) {
    paymentTrigger = "on_client_payment";
    spreadMonths = 1;
    spreadAnchor = "confirmation";
  }

  let retainerDurationMode = fallbackRetMode;
  let retainerDurationMonths = fallbackRetMonths;
  const firstXM = t.match(/\b(?:first|initial|cap(?:ped)?\s*(?:at)?)\s*(\d{1,3})\s*(?:m|mo|mos|month|months)\b/i);
  if (firstXM) {
    retainerDurationMode = "first_x_months";
    retainerDurationMonths = Math.max(1, Math.min(120, parseInt(firstXM[1], 10) || 12));
  } else if (/\b(?:one[\s-]*off|first\s*month\s*only|finder'?s?\s*fee|single\s*payment)\b/i.test(t)) {
    retainerDurationMode = "one_off";
    retainerDurationMonths = null;
  } else if (/\b(?:ongoing|lifetime|evergreen|indefinite|all\s*months)\b/i.test(t)) {
    retainerDurationMode = "ongoing";
    retainerDurationMonths = null;
  }

  return {
    paymentTrigger,
    spreadMonths,
    spreadAnchor,
    retainerDurationMode,
    retainerDurationMonths,
  };
}

const IGNORED_SUPPLIER_NORMS = new Set([
  "hide",
  "total",
  "totals",
  "recharged expenses",
  "recharged expense",
  "none",
  "n/a",
  "tbc",
  "tbd",
]);

/**
 * Extracts clean, deduplicated direct-cost contractor/supplier payees from
 * `accounting_direct_costs` rows (`bill_details.supplierName` preferred, falling
 * back to `supplier_name` with trailing ` (...)` line description stripped),
 * inferring `vatApplicable` ("Yes" | "No") from observed `vat_amount > 0.01`.
 */
export function extractDirectCostSupplierPayees(directCostRows = []) {
  if (!Array.isArray(directCostRows) || directCostRows.length === 0) return [];
  const byNorm = new Map();
  for (const row of directCostRows) {
    if (!row || typeof row !== "object") continue;
    const fromDetails =
      row.bill_details && typeof row.bill_details === "object"
        ? String(row.bill_details.supplierName || "").trim()
        : "";
    let rawName = fromDetails;
    if (!rawName) {
      const sup = String(row.supplier_name || "").trim();
      const parenIdx = sup.indexOf(" (");
      rawName = parenIdx > 0 ? sup.slice(0, parenIdx).trim() : sup;
    }
    if (!rawName || /^PLACE[-_]/i.test(rawName)) continue;
    const norm = normalizePayeeAliasKey(rawName);
    if (!norm || !isPrototypeSafeKey(norm) || IGNORED_SUPPLIER_NORMS.has(norm)) continue;
    const hasVat = toNum(row.vat_amount, 0) > 0.01;
    const existing = byNorm.get(norm);
    if (!existing) {
      byNorm.set(norm, {
        name: rawName.slice(0, 160),
        vatApplicable: hasVat ? "Yes" : "No",
        defaultCostType: "delivery",
        source: "direct_cost",
        billCount: 1,
      });
    } else {
      existing.billCount += 1;
      if (hasVat) existing.vatApplicable = "Yes";
      if (fromDetails && existing.name !== fromDetails) {
        existing.name = fromDetails.slice(0, 160);
      }
    }
    if (byNorm.size >= 300) break;
  }
  return [...byNorm.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 200)
    .map((item, idx) => ({
      id: `dc_${idx + 1}`,
      name: item.name,
      vatApplicable: item.vatApplicable,
      defaultCostType: item.defaultCostType,
      source: "direct_cost",
    }));
}
