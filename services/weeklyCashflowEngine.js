// @ts-check
/**
 * ============================================================================
 * 13-WEEK WEEKLY TREASURY ENGINE (`services/weeklyCashflowEngine.js`)
 * ============================================================================
 * Phase 4.3 of the Cashflow Forecasting overhaul:
 *   Computes a 91-day / 13-week rolling daily-simulated cashflow model to
 *   surface intra-month cash valleys (e.g. 28th payroll before 30th collections)
 *   that month-end closing balances hide.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15). Always paginates high-volume
 * tables via `fetchAllPagedRows` and redacts payroll/dividend labels when
 * `isSeniorUser === true`.
 * ============================================================================
 */

import { fetchAllPagedRows } from "./supabaseClient.js";
import { loadTenantKeyInfo, computeFyCalendar, computeRollingHorizonFyCount } from "./tenantKeyInfoService.js";
import { getClientCashBankBreakdowns } from "./cashBankBreakdownService.js";
import { NB_CASH_METRIC_KEYS } from "./calcEngine/nbCashSeriesCalc.js";
import {
  formatPulseDateDmy,
  resolveOperatingCashAccounts,
  summarizeBankAccountsByRole,
} from "../utils/cashflowHorizonAndBasisHelper.js";
import {
  extractOutgoingCashSchedule,
  normalizeOutgoingPaymentDayOfMonth,
  resolveOutgoingMonthlyCashAndVatVectors,
} from "../utils/outgoingsCashScheduleHelpers.js";
import { loadClientCustomerPaymentStats } from "./customerPaymentStatsService.js";
import {
  extractAccountingInvoiceOverrideMeta,
  extractJobInvoiceTimingMeta,
  getFallbackAccountingOverridesMap,
  isMissingInvoiceTimingColumnError,
} from "./invoiceTimingSchemaStatus.js";
import {
  extractApPaymentRunConfig,
  extractContractorEntryTimingMeta,
  extractJobExpenseTimingMeta,
  getFallbackContractorEntryOverridesMap,
  isMissingApPhase1SchemaError,
} from "./apTimingAndAllocationsSchemaStatus.js";
import {
  resolveExpensePaymentDates,
} from "../utils/expensePaymentDateEngine.js";
import {
  lookupCustomerPaymentStatPure,
  resolveExpectedPaymentDateMode,
  resolveInvoicePaymentDates,
} from "../utils/invoicePaymentDateEngine.js";
import { DEFAULT_STALE_PUSH_DAYS, parseStalePushDays } from "../utils/helpers.js";
import {
  isEmployeeCommissionOutgoingRow,
  isCommissionPhasingOutgoingRow,
  extractOutgoingFyVisibility,
} from "../utils/outgoingFyVisibilityHelpers.js";
import { resolveComposableCategoryMeta } from "./cashAdjustmentsCompiler.js";
import { isRestrictedPayrollOrDividendCategory } from "./userPermissions.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/weeklyCashflowEngine.js must never run in browser code."
  );
}

const MS_PER_DAY = 86_400_000;
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const DEFAULT_PAYMENT_DAY_PROFILE = Object.freeze({
  netPayDay: 28,
  payeNicDay: 22,
  pensionDay: 22,
  vatDdDay: 10,
  corpTaxDay: 1,
  dividendsDay: 28,
});

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normalizeMatchKey(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/^\d+\s*[-–]\s*/, "")
    .replace(/[^a-z0-9]/g, "");
}

function parseYmdUtcMs(raw) {
  const s = String(raw || "").trim();
  if (!s) return NaN;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) {
    const y = Number(iso[1]);
    const mo = Number(iso[2]);
    const d = Number(iso[3]);
    if (y >= 1990 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return Date.UTC(y, mo - 1, d);
    }
    return NaN;
  }
  const uk = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (uk) {
    const d = Number(uk[1]);
    const mo = Number(uk[2]);
    const y = Number(uk[3]);
    if (y >= 1990 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return Date.UTC(y, mo - 1, d);
    }
    return NaN;
  }
  const dmyShort = /^(\d{1,2})[-\s]([A-Za-z]{3})[-\s](\d{2,4})$/.exec(s);
  if (dmyShort) {
    const d = Number(dmyShort[1]);
    const mIdx = SHORT_MONTHS.findIndex((x) => x.toLowerCase() === dmyShort[2].toLowerCase());
    let y = Number(dmyShort[3]);
    if (y < 100) y += 2000;
    if (mIdx >= 0 && y >= 1990 && y <= 2100 && d >= 1 && d <= 31) {
      return Date.UTC(y, mIdx, d);
    }
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function msToYmd(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function edateYmd(baseYmd, deltaMonths = 0) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(baseYmd || "").trim());
  if (!m) return String(baseYmd || "");
  const baseYr = Number(m[1]);
  const baseMo = Number(m[2]) - 1;
  const baseDay = Number(m[3]);
  const totalMo = baseYr * 12 + baseMo + Math.trunc(Number(deltaMonths) || 0);
  const targetYr = Math.floor(totalMo / 12);
  const targetMo = ((totalMo % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYr, targetMo + 1, 0)).getUTCDate();
  const clampedDay = Math.max(1, Math.min(lastDay, baseDay));
  return `${targetYr}-${String(targetMo + 1).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
}

function isPrimaryTemplateSlot(item) {
  if (!item || typeof item !== "object") return false;
  const ro = item.row_offset;
  const si = item.slot_index;
  const roOk = ro === null || ro === undefined || ro === "" || Number(ro) === 0;
  const siOk = si === null || si === undefined || si === "" || Number(si) === 0;
  return roOk && siOk;
}

function resolvePipelineRetainerMonthSpan(job, baseYmd, windowStartYmd) {
  if (!job || String(job.tab_type || "").toLowerCase() !== "pipeline") {
    return { minMonthOffset: 0, maxMonthOffset: 0 };
  }
  if (String(job.job_type || "").trim().toLowerCase() !== "retainer") {
    return { minMonthOffset: 0, maxMonthOffset: 0 };
  }
  const bm = /^(\d{4})-(\d{2})-\d{2}$/.exec(String(baseYmd || "").trim());
  if (!bm) return { minMonthOffset: 0, maxMonthOffset: 0 };
  const baseYr = Number(bm[1]);
  const baseMo = Number(bm[2]);

  let endYm = "";
  if (Boolean(job.no_end_date)) {
    endYm = "2050-12";
  } else {
    const endMs = parseYmdUtcMs(job.end_date);
    if (Number.isFinite(endMs)) {
      endYm = msToYmd(endMs).slice(0, 7);
    }
  }
  const em = /^(\d{4})-(\d{2})$/.exec(endYm);
  if (!em) return { minMonthOffset: 0, maxMonthOffset: 0 };
  const endYr = Number(em[1]);
  const endMo = Number(em[2]);
  const maxMonthOffset = Math.max(0, (endYr * 12 + endMo) - (baseYr * 12 + baseMo));
  if (maxMonthOffset <= 0) return { minMonthOffset: 0, maxMonthOffset: 0 };

  let minMonthOffset = 0;
  const wm = /^(\d{4})-(\d{2})/.exec(String(windowStartYmd || "").trim());
  if (wm) {
    const winYr = Number(wm[1]);
    const winMo = Number(wm[2]);
    minMonthOffset = Math.max(0, (winYr * 12 + winMo) - (baseYr * 12 + baseMo) - 14);
  }
  return { minMonthOffset, maxMonthOffset };
}

function formatDayShort(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ""));
  if (!m) return String(ymd || "");
  return `${Number(m[3])}-${SHORT_MONTHS[Number(m[2]) - 1]}-${String(m[1]).slice(-2)}`;
}

function getTodayLondonYmd() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === "year")?.value || "2026";
  const m = parts.find((p) => p.type === "month")?.value || "01";
  const d = parts.find((p) => p.type === "day")?.value || "01";
  return `${y}-${m}-${d}`;
}

function clampDayInMonth(ym, preferredDay) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || ""));
  if (!m) return "";
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const lastDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const d = Math.max(1, Math.min(lastDay, Math.round(Number(preferredDay) || 15)));
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function medianInt(nums) {
  if (!nums.length) return 15;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const raw = s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  return Math.max(1, Math.min(28, Math.round(raw)));
}

/**
 * Learns typical payment day-of-month (1..28) per normalized overhead category/payee
 * from trailing reconciled bank transactions.
 */
export function learnOverheadPaymentDaysFromRecon(reconItems = []) {
  const dayBuckets = new Map();
  for (const r of reconItems || []) {
    if (!r || r.is_non_cash === true || r.item_type === "non_cash") continue;
    if (r.is_reconciled === false) continue;
    const outAmt = Math.abs(Number(r.out_amount) || 0);
    if (outAmt <= 0.01) continue;
    const ms = parseYmdUtcMs(r.txn_date);
    if (!Number.isFinite(ms)) continue;
    const dom = new Date(ms).getUTCDate();
    if (dom < 1 || dom > 31) continue;
    for (const rawKey of [r.category, r.payee]) {
      const k = normalizeMatchKey(rawKey);
      if (!k) continue;
      if (!dayBuckets.has(k)) dayBuckets.set(k, []);
      dayBuckets.get(k).push(dom);
    }
  }
  const learned = new Map();
  for (const [k, days] of dayBuckets.entries()) {
    if (days.length >= 1) {
      learned.set(k, medianInt(days));
    }
  }
  return learned;
}

function shiftYm(ym, deltaMonths = 0) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const abs = Number(m[1]) * 12 + (Number(m[2]) - 1) + Number(deltaMonths || 0);
  const y = Math.floor(abs / 12);
  const mo = ((abs % 12) + 12) % 12;
  return `${y}-${String(mo + 1).padStart(2, "0")}`;
}

function weightedMedianDom(entries = []) {
  if (!entries.length) return 15;
  const sorted = [...entries].sort((a, b) => a.dom - b.dom);
  const total = sorted.reduce((s, e) => s + e.amt, 0);
  if (total <= 0) return sorted[Math.floor(sorted.length / 2)].dom;
  let acc = 0;
  for (const e of sorted) {
    acc += e.amt;
    if (acc >= total * 0.5 - 1e-9) {
      return Math.max(1, Math.min(31, Math.round(e.dom)));
    }
  }
  return Math.max(1, Math.min(31, Math.round(sorted[sorted.length - 1].dom)));
}

/**
 * Learns adaptive intra-month overhead timing profiles per normalized expense
 * category from trailing 12 months of `pulse_outgoing_period_transactions`
 * (`paid_date` with `txn_date` fallback).
 *
 * - Concentrated recurring bills (>=70% of spend within a +-3-day window):
 *   schedules 100% on the amount-weighted median payment day (`single_day`).
 * - Multi-supplier / spread categories: splits across the 4 week-of-month
 *   buckets (`1-7`, `8-14`, `15-21`, `22-end`) using historical spend weights
 *   and weighted median payment day per bucket (`weekly_buckets`).
 * - Cross-month payment lags are strictly NOT inferred (kept manual via
 *   `Cash timing & VAT`).
 * - Falls back to `learnOverheadPaymentDaysFromRecon(reconItems)` for any
 *   category missing from `outgoingPeriodTransactions`.
 */
export function learnOverheadTimingProfiles(
  outgoingPeriodTransactions = [],
  { todayYmd = "", reconItems = [] } = {}
) {
  const anchorYm = /^\d{4}-\d{2}/.test(String(todayYmd || ""))
    ? String(todayYmd).slice(0, 7)
    : getTodayLondonYmd().slice(0, 7);
  const minTrailingYm = shiftYm(anchorYm, -12);
  const maxTrailingYm = shiftYm(anchorYm, 1);

  const bucketsByCat = new Map();
  for (const t of outgoingPeriodTransactions || []) {
    if (!t) continue;
    const catRaw = String(t.category || "").trim();
    if (!catRaw || /depreciation/i.test(catRaw)) continue;
    if (/journal\s*\/\s*adjustment/i.test(String(t.supplier_desc || ""))) continue;
    const amt = Number(t.gross_amount) || Number(t.net_amount) || 0;
    if (!Number.isFinite(amt) || amt <= 0.01) continue;
    const paidMs = parseYmdUtcMs(t.paid_date);
    const txnMs = parseYmdUtcMs(t.txn_date);
    const ms = Number.isFinite(paidMs) ? paidMs : txnMs;
    if (!Number.isFinite(ms)) continue;
    const txYm = /^\d{4}-\d{2}$/.test(String(t.period_ym || "").trim())
      ? String(t.period_ym).trim()
      : msToYmd(ms).slice(0, 7);
    if (minTrailingYm && txYm < minTrailingYm) continue;
    if (maxTrailingYm && txYm > maxTrailingYm) continue;
    const dom = new Date(ms).getUTCDate();
    if (dom < 1 || dom > 31) continue;
    const key = normalizeMatchKey(catRaw);
    if (!key) continue;
    if (!bucketsByCat.has(key)) bucketsByCat.set(key, []);
    bucketsByCat.get(key).push({ dom, amt });
  }

  const profiles = new Map();
  for (const [key, entries] of bucketsByCat.entries()) {
    const totalAmt = entries.reduce((s, e) => s + e.amt, 0);
    if (totalAmt <= 0.01) continue;

    let bestWinEntries = entries;
    let bestWinAmt = 0;
    for (let center = 1; center <= 31; center++) {
      const winEntries = entries.filter((e) => Math.abs(e.dom - center) <= 3);
      if (winEntries.length === 0) continue;
      const winAmt = winEntries.reduce((s, e) => s + e.amt, 0);
      if (winAmt > bestWinAmt) {
        bestWinAmt = winAmt;
        bestWinEntries = winEntries;
      }
    }

    if (entries.length === 1 || bestWinAmt / totalAmt >= 0.7 - 1e-6) {
      profiles.set(key, {
        mode: "single_day",
        day: weightedMedianDom(bestWinEntries),
        sampleCount: entries.length,
        concentrationShare: round2(bestWinAmt / totalAmt),
        source: "history",
      });
    } else {
      const weekGroups = [[], [], [], []];
      for (const e of entries) {
        const bIdx = e.dom <= 7 ? 0 : e.dom <= 14 ? 1 : e.dom <= 21 ? 2 : 3;
        weekGroups[bIdx].push(e);
      }
      const buckets = [];
      for (let bIdx = 0; bIdx < 4; bIdx++) {
        const grp = weekGroups[bIdx];
        if (!grp.length) continue;
        const grpAmt = grp.reduce((s, e) => s + e.amt, 0);
        if (grpAmt <= 0.01) continue;
        buckets.push({
          bucketIdx: bIdx,
          weight: grpAmt / totalAmt,
          day: weightedMedianDom(grp),
        });
      }
      if (buckets.length > 0) {
        profiles.set(key, {
          mode: "weekly_buckets",
          buckets,
          sampleCount: entries.length,
          source: "history",
        });
      }
    }
  }

  const reconDays = learnOverheadPaymentDaysFromRecon(reconItems);
  for (const [k, day] of reconDays.entries()) {
    if (!profiles.has(k)) {
      profiles.set(k, {
        mode: "single_day",
        day,
        sampleCount: 1,
        source: "recon",
      });
    }
  }

  return profiles;
}

/**
 * Resolves the pipeline job weighting multiplier for a given 13-week scenario basis.
 */
function resolvePipelineJobWeight(job, basisKey = "weighted") {
  if (!job || String(job.tab_type || "").toLowerCase() !== "pipeline") return 1;
  if (String(job.copied_to_confirmed || "").trim().toLowerCase() === "yes") return 0;
  const cleanBasis = String(basisKey || "weighted").trim().toLowerCase();
  if (cleanBasis === "confirmed") return 0;
  const lik = Number(job.likelihood_pct);
  const frac = Number.isFinite(lik)
    ? lik > 1
      ? Math.max(0, Math.min(1, lik / 100))
      : Math.max(0, Math.min(1, lik))
    : 0.5;
  if (cleanBasis === "high_prob" || cleanBasis === "full_plan_high_prob") {
    return frac >= 0.75 - 1e-6 ? 1 : 0;
  }
  return frac;
}

function resolveRawLikelihoodFrac(job) {
  if (!job || String(job.tab_type || "").toLowerCase() !== "pipeline") return 1;
  const lik = Number(job.likelihood_pct);
  return Number.isFinite(lik)
    ? lik > 1
      ? Math.max(0, Math.min(1, lik / 100))
      : Math.max(0, Math.min(1, lik))
    : 0.5;
}

const TAX_ADJUSTMENT_TARGET_KEYS = new Set([
  "vat_adjustment",
  "corporation_tax_adjustment",
  "corp_tax_adjustment",
  "vatCash",
  "taxCash",
]);

function buildWeeklyJobTarget(job) {
  if (!job || typeof job !== "object") return null;
  const stage = String(job.tab_type || "").trim().toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
  const jobId = job.id ? String(job.id).trim() : null;
  const retainerSeriesId = job.retainer_series_id ? String(job.retainer_series_id).trim() : null;
  const projectCode = String(job.project_code || "").trim();
  const customerName = String(job.customer_name || "").trim();
  const rawJobName = String(job.job_name || "").trim();
  const isVariableRetainer = Boolean(retainerSeriesId);
  const jobName = isVariableRetainer
    ? rawJobName.replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim() || rawJobName
    : rawJobName;
  if (!jobId && !retainerSeriesId && !projectCode && !rawJobName && !jobName) {
    return null;
  }
  const likFrac = stage === "pipeline" ? resolveRawLikelihoodFrac(job) : 1;
  const isZeroPercent = stage === "pipeline" && Math.abs(likFrac) < 0.0001;
  return {
    jobId,
    jobUuid: jobId,
    retainerSeriesId,
    projectCode,
    customerName,
    jobName,
    rawJobName,
    stage,
    isVariableRetainer,
    isZeroPercent,
  };
}

/**
 * Extracts upcoming unpaid invoices up to `horizonDays` ahead so the What-if
 * timing planner can overlay customer payment habits across both 13-week and
 * Monthly horizons.
 */
function isSettledOrInactiveSlotStatus(rawStatus) {
  const st = String(rawStatus || "").trim().toLowerCase();
  if (!st) return false;
  if (
    st === "paid" ||
    st === "complete" ||
    st === "void" ||
    st === "voided" ||
    st === "deleted" ||
    st === "cancelled"
  ) {
    return true;
  }
  if (
    (st.includes("part-paid") || st.includes("part paid")) &&
    !st.includes("balance") &&
    (st.includes("received") || /\(\s*paid\s*\)/.test(st))
  ) {
    return true;
  }
  return false;
}

export function extractUpcomingUnpaidInvoices({
  todayYmd = "",
  horizonDays = 400,
  vatRate = 0.2,
  defaultDaysToPay = 30,
  expectedPaymentDateMode = "predicted",
  stalePushDays = DEFAULT_STALE_PUSH_DAYS,
  customerPaymentStats = null,
  accountingInvoicesById = null,
  fallbackAcctOverrides = null,
  jobs = [],
  invoices = [],
} = {}) {
  const startYmd = /^\d{4}-\d{2}-\d{2}$/.test(String(todayYmd || ""))
    ? String(todayYmd)
    : getTodayLondonYmd();
  const startMs = parseYmdUtcMs(startYmd);
  const endMs = startMs + Math.max(90, Number(horizonDays) || 400) * MS_PER_DAY;
  const jobsById = new Map();
  for (const j of jobs || []) {
    if (j?.id) jobsById.set(j.id, j);
  }
  const primaryPipeRetainerInvSeen = new Set();
  const out = [];
  for (const inv of invoices || []) {
    if (!inv || !inv.job_id) continue;
    if (isSettledOrInactiveSlotStatus(inv.status)) continue;
    const j = jobsById.get(inv.job_id);
    if (!j) continue;
    const isPipe = String(j.tab_type || "").toLowerCase() === "pipeline";
    if (isPipe && String(j.copied_to_confirmed || "").trim().toLowerCase() === "yes") continue;
    const amt = Number(inv.amount) || 0;
    if (Math.abs(amt) <= 0.01) continue;
    const sendMs = parseYmdUtcMs(inv.send_date);
    if (!Number.isFinite(sendMs)) continue;
    const baseSendYmd = msToYmd(sendMs);
    const isPipeRetainerPrimary =
      isPipe &&
      String(j.job_type || "").trim().toLowerCase() === "retainer" &&
      isPrimaryTemplateSlot(inv) &&
      !primaryPipeRetainerInvSeen.has(j.id);
    if (isPipeRetainerPrimary) primaryPipeRetainerInvSeen.add(j.id);
    const span = isPipeRetainerPrimary
      ? resolvePipelineRetainerMonthSpan(j, baseSendYmd, startYmd)
      : { minMonthOffset: 0, maxMonthOffset: 0 };
    const isRecurringPipeTemplate = span.maxMonthOffset > 0;
    const acct = inv.accounting_invoice_id && accountingInvoicesById
      ? accountingInvoicesById.get(inv.accounting_invoice_id) || null
      : null;
    const acctOv = acct ? extractAccountingInvoiceOverrideMeta(acct, fallbackAcctOverrides) : null;
    const invMeta = extractJobInvoiceTimingMeta(inv);
    const hasTimingIntel = Boolean(
      customerPaymentStats ||
        invMeta.overridePaymentDate ||
        acctOv?.overridePaymentDate ||
        invMeta.termsDueDate ||
        acct?.due_date
    );
    const vatMult = String(j.vat_applicable || "").trim().toLowerCase() === "yes" ? 1 + vatRate : 1;
    const unweightedGross = round2(amt * vatMult);
    if (Math.abs(unweightedGross) <= 0.01) continue;
    const frac = isPipe ? resolveRawLikelihoodFrac(j) : 1;
    const isHighProb = !isPipe || frac >= 0.75 - 1e-6;

    for (let mOffset = span.minMonthOffset; mOffset <= span.maxMonthOffset; mOffset++) {
      const occSendYmd = mOffset === 0 ? baseSendYmd : edateYmd(baseSendYmd, mOffset);
      const occSendMs = parseYmdUtcMs(occSendYmd);
      if (!Number.isFinite(occSendMs)) continue;
      if (isRecurringPipeTemplate && occSendMs > endMs) break;
      let payMs;
      let dtp;
      let resolvedTiming = null;
      if (hasTimingIntel) {
        resolvedTiming = resolveInvoicePaymentDates({
          status: inv.status,
          isCreditNote: amt < 0,
          sendDateYmd: occSendYmd,
          termsDueDateYmd: mOffset === 0 ? invMeta.termsDueDate : "",
          termsDays: invMeta.termsDaysToPay,
          acctDueDateYmd: mOffset === 0 ? (acct?.due_date || "") : "",
          defaultDaysToPay,
          expectedPaymentDateMode,
          customerStat: customerPaymentStats
            ? lookupCustomerPaymentStatPure(customerPaymentStats, acct?.contact_name || j.customer_name)
            : null,
          overridePaymentDateYmd: mOffset === 0 ? (invMeta.overridePaymentDate || acctOv?.overridePaymentDate || "") : "",
          overrideNote: mOffset === 0 ? (invMeta.overrideNote || acctOv?.overrideNote || "") : "",
          overrideStatus: mOffset === 0 ? (invMeta.overrideStatus || acctOv?.overrideStatus || "") : "",
          todayYmd: startYmd,
          stalePushDays,
          rollPastDueToFuture: !isRecurringPipeTemplate,
          existingDaysToPay: inv.days_to_pay,
          storedPredictedDateYmd: mOffset === 0 ? invMeta.predictedPaymentDate : "",
          storedPredictedDaysToPay: invMeta.predictedDaysToPay,
        });
        payMs = parseYmdUtcMs(resolvedTiming.effectivePaymentDateYmd);
        dtp = resolvedTiming.effectiveDaysToPay;
      } else {
        dtp = Number.isFinite(Number(inv.days_to_pay))
          ? Math.max(0, Math.round(Number(inv.days_to_pay)))
          : defaultDaysToPay;
        payMs = occSendMs + dtp * MS_PER_DAY;
      }
      if (!Number.isFinite(payMs) || payMs < startMs || payMs > endMs) continue;
      const expectedDateYmd = msToYmd(payMs);
      const jobTarget = buildWeeklyJobTarget(j);
      const netAmt = round2(amt);
      const vatAmt = vatMult > 1 ? round2(unweightedGross - netAmt) : 0;
      const overrideNoteStr = String(resolvedTiming?.overrideNote || "").trim();
      const statusStr = String(inv.status || "").trim();
      out.push({
        id: mOffset === 0 ? `inv_${inv.id}` : `inv_${inv.id}_m${mOffset}`,
        customerName: String(j.customer_name || "Customer"),
        jobName: String(j.job_name || ""),
        invoiceRef: String(inv.invoice_ref || ""),
        sendDateYmd: occSendYmd,
        expectedDateYmd,
        periodYm: expectedDateYmd.slice(0, 7),
        assumedDaysToPay: dtp,
        termsDaysToPay: resolvedTiming ? resolvedTiming.termsDaysToPay : dtp,
        termsDueDateYmd: resolvedTiming ? resolvedTiming.termsDueDateYmd : "",
        predictedPaymentDateYmd: resolvedTiming ? resolvedTiming.predictedPaymentDateYmd : "",
        paymentDateSource: resolvedTiming ? resolvedTiming.paymentDateSource : "terms",
        hasActiveOverride: Boolean(resolvedTiming?.hasActiveOverride),
        hasLapsedOverride: Boolean(resolvedTiming?.hasLapsedOverride),
        unweightedGrossAmount: unweightedGross,
        weightedGrossAmount: round2(unweightedGross * frac),
        highProbGrossAmount: isHighProb ? unweightedGross : 0,
        confirmedGrossAmount: isPipe ? 0 : unweightedGross,
        isPipeline: isPipe,
        isHighProb,
        rawLikelihoodPct: Math.round(frac * 100),
        isPlaceholder: Boolean(inv.is_placeholder) || /^PLACE-/i.test(String(inv.invoice_ref || "")),
        ...(jobTarget ? { jobTarget } : {}),
        netAmount: netAmt,
        vatAmount: vatAmt,
        vatApplicable: vatMult > 1,
        ...(statusStr ? { status: statusStr } : {}),
        ...(overrideNoteStr ? { overrideNote: overrideNoteStr } : {}),
      });
    }
  }
  out.sort((a, b) => b.unweightedGrossAmount - a.unweightedGrossAmount);
  return out;
}

/**
 * Pure deterministic 91-day / 13-week rolling treasury compiler.
 */
export function compileWeeklyCashflowModel({
  todayYmd = "",
  basisKey = "weighted",
  openingBalance = 0,
  bankPotSummary = null,
  vatRate = 0.2,
  defaultDaysToPay = 30,
  expectedPaymentDateMode = "predicted",
  stalePushDays = DEFAULT_STALE_PUSH_DAYS,
  customerPaymentStats = null,
  accountingInvoicesById = null,
  fallbackAcctOverrides = null,
  apPaymentRunConfig = null,
  fallbackContractorOverrides = null,
  paymentDayProfile = {},
  jobs = [],
  invoices = [],
  jobExpenses = [],
  contractorEntries = [],
  outgoingItems = [],
  outgoingPeriodTransactions = [],
  fyCalendar = null,
  cashAdjustmentItems = [],
  monthlyCashflowSeries = [],
  nbCashSeries = null,
  reconItems = [],
  isSeniorUser = false,
  isTransfersMode = false,
} = {}) {
  const effectiveTransfersMode = Boolean(isTransfersMode);
  const cleanBasis = String(basisKey || "weighted").trim().toLowerCase();
  const includeNb = cleanBasis === "full_plan_weighted" || cleanBasis === "full_plan_high_prob";
  const isHighProbBasis = cleanBasis === "high_prob" || cleanBasis === "full_plan_high_prob";
  const startYmd = /^\d{4}-\d{2}-\d{2}$/.test(String(todayYmd || ""))
    ? String(todayYmd)
    : getTodayLondonYmd();
  const startMs = parseYmdUtcMs(startYmd);
  const endMs = startMs + 90 * MS_PER_DAY;

  /** @type {import("../types/pulse-domain.js").PaymentDayProfile} */
  const payProfile = paymentDayProfile;
  /** @type {Required<import("../types/pulse-domain.js").PaymentDayProfile>} */
  const profile = {
    netPayDay: Number.isInteger(Number(payProfile?.netPayDay)) ? Number(payProfile.netPayDay) : DEFAULT_PAYMENT_DAY_PROFILE.netPayDay,
    payeNicDay: Number.isInteger(Number(payProfile?.payeNicDay)) ? Number(payProfile.payeNicDay) : DEFAULT_PAYMENT_DAY_PROFILE.payeNicDay,
    pensionDay: Number.isInteger(Number(payProfile?.pensionDay)) ? Number(payProfile.pensionDay) : DEFAULT_PAYMENT_DAY_PROFILE.pensionDay,
    vatDdDay: Number.isInteger(Number(payProfile?.vatDdDay)) ? Number(payProfile.vatDdDay) : DEFAULT_PAYMENT_DAY_PROFILE.vatDdDay,
    corpTaxDay: Number.isInteger(Number(payProfile?.corpTaxDay)) ? Number(payProfile.corpTaxDay) : DEFAULT_PAYMENT_DAY_PROFILE.corpTaxDay,
    dividendsDay: Number.isInteger(Number(payProfile?.dividendsDay)) ? Number(payProfile.dividendsDay) : DEFAULT_PAYMENT_DAY_PROFILE.dividendsDay,
  };

  // Distinct YYYY-MM months overlapping the 91-day window
  const windowYms = new Set();
  for (let d = 0; d < 91; d++) {
    windowYms.add(msToYmd(startMs + d * MS_PER_DAY).slice(0, 7));
  }

  // Event store keyed by day index 0..90
  const eventsByDay = Array.from({ length: 91 }, () => []);
  const pushEvent = (dateYmd, bucket, evt) => {
    const ms = parseYmdUtcMs(dateYmd);
    if (!Number.isFinite(ms)) return;
    let dayIdx = Math.round((ms - startMs) / MS_PER_DAY);
    if (dayIdx < 0 || dayIdx > 90) return;
    const pushed = {
      id: evt.id || `evt_${dayIdx}_${eventsByDay[dayIdx].length}`,
      dateYmd: msToYmd(startMs + dayIdx * MS_PER_DAY),
      bucket, // "inflow" | "payroll_tax" | "supplier_overhead" | "adjustment"
      label: String(evt.label || ""),
      subLabel: String(evt.subLabel || ""),
      amount: round2(evt.amount), // signed
      isSensitive: Boolean(evt.isSensitive),
      category: String(evt.category || ""),
      customerName: String(evt.customerName || ""),
      jobName: String(evt.jobName || ""),
      invoiceRef: String(evt.invoiceRef || ""),
      sendDateYmd: String(evt.sendDateYmd || ""),
      assumedDaysToPay: Number.isFinite(Number(evt.assumedDaysToPay)) ? Number(evt.assumedDaysToPay) : undefined,
      hasActiveOverride: Boolean(evt.hasActiveOverride),
      paymentDateSource: String(evt.paymentDateSource || ""),
      rawLikelihoodPct: Number.isFinite(Number(evt.rawLikelihoodPct)) ? Number(evt.rawLikelihoodPct) : undefined,
      isPipeline: Boolean(evt.isPipeline),
      isPlaceholder: Boolean(evt.isPlaceholder),
    };
    if (evt.jobTarget && typeof evt.jobTarget === "object") pushed.jobTarget = evt.jobTarget;
    if (Number.isFinite(Number(evt.netAmount))) pushed.netAmount = round2(evt.netAmount);
    if (Number.isFinite(Number(evt.vatAmount))) pushed.vatAmount = round2(evt.vatAmount);
    if (typeof evt.vatApplicable === "boolean") pushed.vatApplicable = evt.vatApplicable;
    if (Number.isFinite(Number(evt.unweightedGrossAmount))) pushed.unweightedGrossAmount = round2(evt.unweightedGrossAmount);
    if (Number.isFinite(Number(evt.effectiveWeightPct))) pushed.effectiveWeightPct = Math.round(Number(evt.effectiveWeightPct));
    if (Number.isFinite(Number(evt.termsDaysToPay))) pushed.termsDaysToPay = Math.round(Number(evt.termsDaysToPay));
    if (evt.termsDueDateYmd) pushed.termsDueDateYmd = String(evt.termsDueDateYmd);
    if (evt.predictedPaymentDateYmd) pushed.predictedPaymentDateYmd = String(evt.predictedPaymentDateYmd);
    if (evt.overrideNote) pushed.overrideNote = String(evt.overrideNote);
    if (evt.status) pushed.status = String(evt.status);
    if (evt.receivedDateYmd) pushed.receivedDateYmd = String(evt.receivedDateYmd);
    if (evt.description) pushed.description = String(evt.description);
    if (evt.periodYm) pushed.periodYm = String(evt.periodYm);
    if (Number.isFinite(Number(evt.baseAmount))) pushed.baseAmount = round2(evt.baseAmount);
    if (Number.isFinite(Number(evt.adjustmentAmount))) pushed.adjustmentAmount = round2(evt.adjustmentAmount);
    if (Number.isFinite(Number(evt.monthlyTotal))) pushed.monthlyTotal = round2(evt.monthlyTotal);
    if (evt.timingMode) pushed.timingMode = String(evt.timingMode);
    if (evt.timingDay !== undefined && evt.timingDay !== null && evt.timingDay !== "") {
      pushed.timingDay = evt.timingDay === "last" ? "last" : Math.round(Number(evt.timingDay));
    }
    if (Number.isFinite(Number(evt.bucketWeightPct))) pushed.bucketWeightPct = Math.round(Number(evt.bucketWeightPct));
    if (typeof evt.isTaxTransfer === "boolean") pushed.isTaxTransfer = evt.isTaxTransfer;
    if (evt.clientNote) pushed.clientNote = String(evt.clientNote);
    if (evt.sourceKind) pushed.sourceKind = String(evt.sourceKind);
    if (evt.targetRowKey) pushed.targetRowKey = String(evt.targetRowKey);
    if (evt.pipelineScope) pushed.pipelineScope = String(evt.pipelineScope);
    eventsByDay[dayIdx].push(pushed);
  };

  // 1) Exact-dated incoming invoices (Confirmed & weighted Pipeline)
  const jobsById = new Map();
  for (const j of jobs || []) {
    if (!j?.id) continue;
    jobsById.set(j.id, j);
  }
  const scheduledConfInflowByYm = new Map();
  const scheduledPipeInflowByYm = new Map();
  const primaryPipeRetainerInvSeen = new Set();

  for (const inv of invoices || []) {
    if (!inv || !inv.job_id) continue;
    if (isSettledOrInactiveSlotStatus(inv.status)) continue;
    const j = jobsById.get(inv.job_id);
    if (!j) continue;
    const isPipe = String(j.tab_type || "").toLowerCase() === "pipeline";
    if (isPipe && String(j.copied_to_confirmed || "").trim().toLowerCase() === "yes") continue;
    const amt = Number(inv.amount) || 0;
    if (Math.abs(amt) <= 0.01) continue;
    const frac = isPipe ? resolveRawLikelihoodFrac(j) : 1;
    const weight = isPipe ? resolvePipelineJobWeight(j, cleanBasis) : 1;
    if (weight <= 0) continue;
    const sendMs = parseYmdUtcMs(inv.send_date);
    if (!Number.isFinite(sendMs)) continue;
    const baseSendYmd = msToYmd(sendMs);
    const isPipeRetainerPrimary =
      isPipe &&
      String(j.job_type || "").trim().toLowerCase() === "retainer" &&
      isPrimaryTemplateSlot(inv) &&
      !primaryPipeRetainerInvSeen.has(j.id);
    if (isPipeRetainerPrimary) primaryPipeRetainerInvSeen.add(j.id);
    const span = isPipeRetainerPrimary
      ? resolvePipelineRetainerMonthSpan(j, baseSendYmd, startYmd)
      : { minMonthOffset: 0, maxMonthOffset: 0 };
    const isRecurringPipeTemplate = span.maxMonthOffset > 0;
    const acct = inv.accounting_invoice_id && accountingInvoicesById
      ? accountingInvoicesById.get(inv.accounting_invoice_id) || null
      : null;
    const acctOv = acct ? extractAccountingInvoiceOverrideMeta(acct, fallbackAcctOverrides) : null;
    const invMeta = extractJobInvoiceTimingMeta(inv);
    const hasTimingIntel = Boolean(
      customerPaymentStats ||
        invMeta.overridePaymentDate ||
        acctOv?.overridePaymentDate ||
        invMeta.termsDueDate ||
        acct?.due_date
    );
    const vatMult = String(j.vat_applicable || "").trim().toLowerCase() === "yes" ? 1 + vatRate : 1;
    const gross = round2(amt * vatMult * weight);
    if (Math.abs(gross) <= 0.01) continue;
    const pipeTag = isPipe
      ? isHighProbBasis
        ? ` (${Math.round(frac * 100)}% pipeline · 100% incl.)`
        : ` (${Math.round(weight * 100)}% pipeline)`
      : "";

    for (let mOffset = span.minMonthOffset; mOffset <= span.maxMonthOffset; mOffset++) {
      const occSendYmd = mOffset === 0 ? baseSendYmd : edateYmd(baseSendYmd, mOffset);
      const occSendMs = parseYmdUtcMs(occSendYmd);
      if (!Number.isFinite(occSendMs)) continue;
      if (isRecurringPipeTemplate && occSendMs > endMs) break;
      let payMs;
      let dtp;
      let resolvedTiming = null;
      if (hasTimingIntel) {
        resolvedTiming = resolveInvoicePaymentDates({
          status: inv.status,
          isCreditNote: amt < 0,
          sendDateYmd: occSendYmd,
          termsDueDateYmd: mOffset === 0 ? invMeta.termsDueDate : "",
          termsDays: invMeta.termsDaysToPay,
          acctDueDateYmd: mOffset === 0 ? (acct?.due_date || "") : "",
          defaultDaysToPay,
          expectedPaymentDateMode,
          customerStat: customerPaymentStats
            ? lookupCustomerPaymentStatPure(customerPaymentStats, acct?.contact_name || j.customer_name)
            : null,
          overridePaymentDateYmd: mOffset === 0 ? (invMeta.overridePaymentDate || acctOv?.overridePaymentDate || "") : "",
          overrideNote: mOffset === 0 ? (invMeta.overrideNote || acctOv?.overrideNote || "") : "",
          overrideStatus: mOffset === 0 ? (invMeta.overrideStatus || acctOv?.overrideStatus || "") : "",
          todayYmd: startYmd,
          stalePushDays,
          rollPastDueToFuture: !isRecurringPipeTemplate,
          existingDaysToPay: inv.days_to_pay,
          storedPredictedDateYmd: mOffset === 0 ? invMeta.predictedPaymentDate : "",
          storedPredictedDaysToPay: invMeta.predictedDaysToPay,
        });
        payMs = parseYmdUtcMs(resolvedTiming.effectivePaymentDateYmd);
        dtp = resolvedTiming.effectiveDaysToPay;
      } else {
        dtp = Number.isFinite(Number(inv.days_to_pay)) ? Math.max(0, Math.round(Number(inv.days_to_pay))) : defaultDaysToPay;
        payMs = occSendMs + dtp * MS_PER_DAY;
      }
      if (!Number.isFinite(payMs) || payMs < startMs || payMs > endMs) continue;
      const payYmd = msToYmd(payMs);
      const payYm = payYmd.slice(0, 7);

      if (isPipe) {
        scheduledPipeInflowByYm.set(payYm, (scheduledPipeInflowByYm.get(payYm) || 0) + gross);
      } else {
        scheduledConfInflowByYm.set(payYm, (scheduledConfInflowByYm.get(payYm) || 0) + gross);
      }

      const invJobTarget = buildWeeklyJobTarget(j);
      const netAmt = round2(amt * weight);
      const vatAmt = vatMult > 1 ? round2(gross - netAmt) : 0;
      const unweightedGrossAmt = round2(amt * vatMult);
      pushEvent(payYmd, "inflow", {
        id: mOffset === 0 ? `inv_${inv.id}` : `inv_${inv.id}_m${mOffset}`,
        label: `${j.customer_name || "Customer"}${j.job_name ? ` — ${j.job_name}` : ""}`,
        subLabel: `${inv.invoice_ref || "Planned invoice"}${pipeTag}`,
        amount: gross,
        category: isPipe ? "pipeline_in" : "confirmed_in",
        customerName: j.customer_name || "",
        jobName: j.job_name || "",
        invoiceRef: inv.invoice_ref || "",
        sendDateYmd: occSendYmd,
        assumedDaysToPay: dtp,
        hasActiveOverride: Boolean(resolvedTiming?.hasActiveOverride),
        paymentDateSource: resolvedTiming?.paymentDateSource || "terms",
        rawLikelihoodPct: Math.round(frac * 100),
        isPipeline: isPipe,
        isPlaceholder: Boolean(inv.is_placeholder) || /^PLACE-/i.test(String(inv.invoice_ref || "")),
        ...(invJobTarget ? { jobTarget: invJobTarget } : {}),
        netAmount: netAmt,
        vatAmount: vatAmt,
        vatApplicable: vatMult > 1,
        unweightedGrossAmount: unweightedGrossAmt,
        effectiveWeightPct: Math.round(weight * 100),
        ...(resolvedTiming ? { termsDaysToPay: resolvedTiming.termsDaysToPay } : {}),
        ...(resolvedTiming?.termsDueDateYmd ? { termsDueDateYmd: resolvedTiming.termsDueDateYmd } : {}),
        ...(resolvedTiming?.predictedPaymentDateYmd ? { predictedPaymentDateYmd: resolvedTiming.predictedPaymentDateYmd } : {}),
        ...(resolvedTiming?.overrideNote ? { overrideNote: resolvedTiming.overrideNote } : {}),
        ...(inv.status ? { status: String(inv.status).trim() } : {}),
      });
    }
  }

  // 2) Exact-dated direct-cost bills & contractor entries
  const primaryPipeRetainerExpSeen = new Set();
  for (const exp of jobExpenses || []) {
    if (!exp || !exp.job_id) continue;
    if (isSettledOrInactiveSlotStatus(exp.status)) continue;
    const amt = Number(exp.amount) || 0;
    if (Math.abs(amt) <= 0.01) continue;
    const j = jobsById.get(exp.job_id);
    const isPipe = j ? String(j.tab_type || "").toLowerCase() === "pipeline" : false;
    if (isPipe && String(j.copied_to_confirmed || "").trim().toLowerCase() === "yes") continue;
    const expWeight = isPipe ? resolvePipelineJobWeight(j, cleanBasis) : 1;
    if (expWeight <= 0) continue;
    const recMs = parseYmdUtcMs(exp.received_date);
    if (!Number.isFinite(recMs)) continue;
    const baseRecYmd = msToYmd(recMs);
    const isPipeRetainerPrimary =
      isPipe &&
      String(j.job_type || "").trim().toLowerCase() === "retainer" &&
      isPrimaryTemplateSlot(exp) &&
      !primaryPipeRetainerExpSeen.has(j.id);
    if (isPipeRetainerPrimary) primaryPipeRetainerExpSeen.add(j.id);
    const span = isPipeRetainerPrimary
      ? resolvePipelineRetainerMonthSpan(j, baseRecYmd, startYmd)
      : { minMonthOffset: 0, maxMonthOffset: 0 };
    const isRecurringPipeTemplate = span.maxMonthOffset > 0;
    const dtp = Number.isFinite(Number(exp.days_to_pay)) ? Math.max(0, Math.round(Number(exp.days_to_pay))) : defaultDaysToPay;
    const vatMult = String(exp.vat_applicable || "").trim().toLowerCase() === "yes" ? 1 + vatRate : 1;
    const grossOut = -round2(amt * vatMult * expWeight);
    if (Math.abs(grossOut) <= 0.01) continue;
    const frac = isPipe ? resolveRawLikelihoodFrac(j) : 1;
    const pipeSuffix = isPipe
      ? isHighProbBasis
        ? ` (${Math.round(frac * 100)}% pipeline · 100% incl.)`
        : ` (${Math.round(expWeight * 100)}% pipeline)`
      : "";

    for (let mOffset = span.minMonthOffset; mOffset <= span.maxMonthOffset; mOffset++) {
      const occRecYmd = mOffset === 0 ? baseRecYmd : edateYmd(baseRecYmd, mOffset);
      const occRecMs = parseYmdUtcMs(occRecYmd);
      if (!Number.isFinite(occRecMs)) continue;
      if (isRecurringPipeTemplate && occRecMs > endMs) break;
      const expTimingMeta = mOffset === 0 ? extractJobExpenseTimingMeta(exp) : null;
      const resolvedExpTiming = resolveExpensePaymentDates({
        status: exp.status || "Received",
        isCreditNote: amt < -0.005,
        receivedDateYmd: occRecYmd,
        termsDueDateYmd: mOffset === 0 ? expTimingMeta?.termsDueDate || "" : "",
        termsDays: mOffset === 0 ? expTimingMeta?.termsDaysToPay : null,
        defaultDaysToPay: dtp,
        apPaymentRunConfig,
        overridePaymentDateYmd: mOffset === 0 ? expTimingMeta?.overridePaymentDate || "" : "",
        overrideNote: mOffset === 0 ? expTimingMeta?.overrideNote || "" : "",
        overrideStatus: mOffset === 0 ? expTimingMeta?.overrideStatus || "" : "",
        todayYmd: startYmd,
        stalePushDays,
        rollPastDueToFuture: !isRecurringPipeTemplate,
        existingDaysToPay: dtp,
        storedPaymentDateSource: mOffset === 0 ? expTimingMeta?.paymentDateSource || "" : "",
        hasAttachedSlot: true,
      });
      const payMs = parseYmdUtcMs(resolvedExpTiming.effectivePaymentDateYmd || msToYmd(occRecMs + dtp * MS_PER_DAY));
      if (!Number.isFinite(payMs) || payMs < startMs || payMs > endMs) continue;
      const expJobTarget = buildWeeklyJobTarget(j);
      const expNetOut = -round2(amt * expWeight);
      const expVatOut = vatMult > 1 ? round2(grossOut - expNetOut) : 0;
      const expUnweightedGross = -round2(amt * vatMult);
      pushEvent(msToYmd(payMs), "supplier_overhead", {
        id: mOffset === 0 ? `jexp_${exp.id}` : `jexp_${exp.id}_m${mOffset}`,
        label: exp.description || j?.job_name || "Direct cost",
        subLabel: `${j?.customer_name ? `Direct cost (${j.customer_name})` : "Direct cost"}${pipeSuffix}`,
        amount: grossOut,
        category: "direct_cost",
        isPipeline: isPipe,
        ...(expJobTarget ? { jobTarget: expJobTarget } : {}),
        customerName: j?.customer_name || "",
        jobName: j?.job_name || "",
        description: String(exp.description || "").trim(),
        receivedDateYmd: occRecYmd,
        assumedDaysToPay: resolvedExpTiming.effectiveDaysToPay,
        paymentDateSource: resolvedExpTiming.paymentDateSource,
        ...(resolvedExpTiming.termsDueDateYmd ? { termsDueDateYmd: resolvedExpTiming.termsDueDateYmd } : {}),
        ...(resolvedExpTiming.overrideNote ? { overrideNote: resolvedExpTiming.overrideNote } : {}),
        ...(exp.status ? { status: String(exp.status).trim() } : {}),
        netAmount: expNetOut,
        vatAmount: expVatOut,
        vatApplicable: vatMult > 1,
        unweightedGrossAmount: expUnweightedGross,
        effectiveWeightPct: Math.round(expWeight * 100),
        rawLikelihoodPct: Math.round(frac * 100),
      });
    }
  }

  const outgById = new Map();
  for (const it of outgoingItems || []) {
    if (it?.id) outgById.set(it.id, it);
  }
  for (const ce of contractorEntries || []) {
    if (!ce) continue;
    if (isSettledOrInactiveSlotStatus(ce.status)) continue;
    const amt = Number(ce.amount) || 0;
    if (Math.abs(amt) <= 0.01) continue;
    const ceMeta = extractContractorEntryTimingMeta(ce, fallbackContractorOverrides);
    const resolvedCeTiming = resolveExpensePaymentDates({
      status: ce.status || "Received",
      isCreditNote: amt < -0.005,
      receivedDateYmd: String(ce.received_date || "").trim(),
      termsDueDateYmd: ceMeta.termsDueDate,
      defaultDaysToPay,
      apPaymentRunConfig,
      overridePaymentDateYmd: ceMeta.overridePaymentDate,
      overrideNote: ceMeta.overrideNote,
      overrideStatus: ceMeta.overrideStatus,
      todayYmd: startYmd,
      stalePushDays,
      rollPastDueToFuture: true,
      existingPaymentDateYmd: String(ce.payment_date || "").trim(),
      storedPaymentDateSource: ceMeta.paymentDateSource,
      hasAttachedSlot: true,
    });
    const payMs = parseYmdUtcMs(resolvedCeTiming.effectivePaymentDateYmd || ce.payment_date || ce.received_date);
    if (!Number.isFinite(payMs) || payMs < startMs || payMs > endMs) continue;
    const parent = outgById.get(ce.outgoing_item_id);
    const vatMult = String(parent?.vat_applicable || "").trim().toLowerCase() === "yes" ? 1 + vatRate : 1;
    const conNetOut = -round2(amt);
    const conGrossOut = -round2(amt * vatMult);
    const conVatOut = vatMult > 1 ? round2(conGrossOut - conNetOut) : 0;
    pushEvent(msToYmd(payMs), "supplier_overhead", {
      id: `con_${ce.id}`,
      label: parent?.name || ce.description || "Contractor",
      subLabel: "Contractor payment",
      amount: conGrossOut,
      category: "contractor",
      description: String(ce.description || "").trim(),
      receivedDateYmd: String(ce.received_date || "").trim(),
      paymentDateSource: resolvedCeTiming.paymentDateSource,
      ...(resolvedCeTiming.termsDueDateYmd ? { termsDueDateYmd: resolvedCeTiming.termsDueDateYmd } : {}),
      ...(resolvedCeTiming.overrideNote ? { overrideNote: resolvedCeTiming.overrideNote } : {}),
      ...(ce.status ? { status: String(ce.status).trim() } : {}),
      netAmount: conNetOut,
      vatAmount: conVatOut,
      vatApplicable: vatMult > 1,
      isPlaceholder: Boolean(ce.is_placeholder),
    });
  }

  // 3) Overheads with adaptive historical timing profiles + Cash timing & VAT schedules
  const overheadProfiles = learnOverheadTimingProfiles(outgoingPeriodTransactions, {
    todayYmd: startYmd,
    reconItems,
  });
  const sortedWindowYms = [...windowYms].sort();
  const minWindowYm = sortedWindowYms[0] || startYmd.slice(0, 7);
  const maxWindowYm = sortedWindowYms[sortedWindowYms.length - 1] || minWindowYm;
  const calMonths = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
  const calCoversAll =
    calMonths.length > 0 &&
    sortedWindowYms.every((ym) => calMonths.some((fm) => fm?.ym === ym));
  let evalMonths = calCoversAll ? calMonths : [];
  if (!evalMonths.length) {
    const startBaseYm = shiftYm(minWindowYm, -12);
    const startBaseYr = Number(startBaseYm.slice(0, 4));
    const startBaseMo = Number(startBaseYm.slice(5, 7));
    const fyStartMoRaw = Number(fyCalendar?.fyStartMonth1);
    const fyStartMo = Number.isInteger(fyStartMoRaw) && fyStartMoRaw >= 1 && fyStartMoRaw <= 12 ? fyStartMoRaw : 4;
    const alignedYr = startBaseMo >= fyStartMo ? startBaseYr : startBaseYr - 1;
    const alignedStartYm = `${alignedYr}-${String(fyStartMo).padStart(2, "0")}`;
    evalMonths = [];
    for (let i = 0; i < 60; i++) {
      const ym = shiftYm(alignedStartYm, i);
      evalMonths.push({ ym });
      if (i >= 35 && ym >= maxWindowYm) break;
    }
  }
  const evalIdxByYm = new Map();
  evalMonths.forEach((fm, idx) => {
    if (fm?.ym) evalIdxByYm.set(String(fm.ym).trim(), idx);
  });

  const resolveFyStartYm_ = (targetYm, mIdx) => {
    if (mIdx !== undefined) {
      const blockStart = evalMonths[Math.floor(mIdx / 12) * 12]?.ym;
      if (blockStart) return String(blockStart).trim();
    }
    const pm = /^(\d{4})-(\d{2})$/.exec(String(targetYm || "").trim());
    if (!pm) return "";
    const yr = Number(pm[1]);
    const mo = Number(pm[2]);
    const fyStartMo = Number(fyCalendar?.fyStartMonth1) || 4;
    const fyYr = mo >= fyStartMo ? yr : yr - 1;
    return `${fyYr}-${String(fyStartMo).padStart(2, "0")}`;
  };

  let learnedOverheadDayCount = 0;
  for (const item of outgoingItems || []) {
    if (!item || String(item.section || "").toLowerCase() !== "expense") continue;
    if (item.is_hidden) continue;
    if (isEmployeeCommissionOutgoingRow(item) || isCommissionPhasingOutgoingRow(item)) continue;
    const name = String(item.name || "").trim();
    if (!name || /depreciation/i.test(name)) continue;
    if (Number(item.sheet_row_num) === 226 || /^recharged expenses recovery$/i.test(name)) continue;
    const rawPayTiming = String(item.payment_timing || "").trim();
    if (/^(?:none|n\/a|-)$/i.test(rawPayTiming)) continue;
    const isRestrictedOvh = Boolean(isSeniorUser && isRestrictedPayrollOrDividendCategory(name));
    const sched = extractOutgoingCashSchedule(item);
    if (rawPayTiming && !/^(?:curr|next)$/i.test(rawPayTiming) && sched.cashScheduleMode === "follow_pnl") continue;
    const fyVis = extractOutgoingFyVisibility(item);
    const manualDom = normalizeOutgoingPaymentDayOfMonth(sched.cashScheduleConfig?.paymentDayOfMonth);
    const ymMap = item.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? item.monthly_ym_amounts : {};
    const vals = evalMonths.map((fm) => Number(ymMap[fm.ym]) || 0);
    const payTiming = rawPayTiming.toLowerCase() === "next" ? "Next" : "Curr";
    const invTiming = String(item.invoice_timing || "Curr").trim().toLowerCase() === "next" ? "Next" : "Curr";
    const vatYes = String(item.vat_applicable || "").trim().toLowerCase() === "yes";
    const vec = resolveOutgoingMonthlyCashAndVatVectors({
      vals,
      totalMonths: evalMonths.length,
      fyMonths: evalMonths,
      payTiming,
      invTiming,
      vatYes,
      tenantVatRate: vatRate,
      schedule: sched,
    });
    const profile = overheadProfiles.get(normalizeMatchKey(name)) || null;
    if (manualDom !== null || profile) learnedOverheadDayCount++;

    for (const ym of windowYms) {
      const mIdx = evalIdxByYm.get(ym);
      const fyKey = resolveFyStartYm_(ym, mIdx);
      const hasDirectOrCarryPnl =
        Math.abs(Number(ymMap[ym]) || 0) >= 0.005 ||
        (payTiming === "Next" && mIdx !== undefined && mIdx > 0 && Math.abs(Number(vals[mIdx - 1]) || 0) >= 0.005);
      if (fyKey && fyVis && typeof fyVis === "object" && fyVis[fyKey] === "hidden" && !hasDirectOrCarryPnl) {
        continue;
      }
      const grossAmt = mIdx !== undefined ? Number(vec.grossCashOut[mIdx]) : 0;
      if (!Number.isFinite(grossAmt) || Math.abs(grossAmt) <= 0.01) continue;
      const grossOut = -round2(grossAmt);
      const monthVatAmt = mIdx !== undefined ? Number(vec.cashVat?.[mIdx]) || 0 : 0;
      const monthVatOut = -round2(monthVatAmt);
      const monthNetOut = round2(grossOut - monthVatOut);
      const vatRatio = Math.abs(grossAmt) > 0.01 ? monthVatAmt / grossAmt : 0;
      const ovhVatApplicable = Number(vec.effectiveRate) > 0;
      const displayOvhLabel = isRestrictedOvh ? "Salaries outgoing" : name;
      const displayOvhBucket = isRestrictedOvh ? "payroll_tax" : "supplier_overhead";
      const displayOvhCategory = isRestrictedOvh ? "salaries" : "overhead";
      if (manualDom !== null) {
        const targetDay = manualDom === "last" ? 31 : manualDom;
        const subLbl = isRestrictedOvh
          ? "Monthly payroll"
          : manualDom === "last"
            ? "Overhead (scheduled month-end)"
            : `Overhead (scheduled day ${manualDom})`;
        pushEvent(clampDayInMonth(ym, targetDay), displayOvhBucket, {
          id: `ovh_${item.id}_${ym}`,
          label: displayOvhLabel,
          subLabel: subLbl,
          amount: grossOut,
          category: displayOvhCategory,
          ...(isRestrictedOvh ? { isSensitive: true, clientNote: "" } : {}),
          periodYm: ym,
          monthlyTotal: grossOut,
          netAmount: monthNetOut,
          vatAmount: monthVatOut,
          vatApplicable: ovhVatApplicable,
          timingMode: "manual_day",
          timingDay: manualDom,
        });
      } else if (profile?.mode === "single_day") {
        pushEvent(clampDayInMonth(ym, profile.day), displayOvhBucket, {
          id: `ovh_${item.id}_${ym}`,
          label: displayOvhLabel,
          subLabel: isRestrictedOvh ? "Monthly payroll" : `Overhead (typical day ${profile.day})`,
          amount: grossOut,
          category: displayOvhCategory,
          ...(isRestrictedOvh ? { isSensitive: true, clientNote: "" } : {}),
          periodYm: ym,
          monthlyTotal: grossOut,
          netAmount: monthNetOut,
          vatAmount: monthVatOut,
          vatApplicable: ovhVatApplicable,
          timingMode: "single_day",
          timingDay: profile.day,
        });
      } else if (profile?.mode === "weekly_buckets" && profile.buckets.length > 0) {
        let allocated = 0;
        let allocatedVat = 0;
        profile.buckets.forEach((b, idx) => {
          const isLast = idx === profile.buckets.length - 1;
          const part = isLast ? round2(grossOut - allocated) : round2(grossOut * b.weight);
          const partVat = isLast ? round2(monthVatOut - allocatedVat) : round2(part * vatRatio);
          const partNet = round2(part - partVat);
          allocated = round2(allocated + part);
          allocatedVat = round2(allocatedVat + partVat);
          if (Math.abs(part) <= 0.01) return;
          pushEvent(clampDayInMonth(ym, b.day), displayOvhBucket, {
            id: `ovh_${item.id}_${ym}_b${b.bucketIdx}`,
            label: displayOvhLabel,
            subLabel: isRestrictedOvh ? "Monthly payroll" : `Overhead (historical pattern · ${Math.round(b.weight * 100)}%)`,
            amount: part,
            category: displayOvhCategory,
            ...(isRestrictedOvh ? { isSensitive: true, clientNote: "" } : {}),
            periodYm: ym,
            monthlyTotal: grossOut,
            netAmount: partNet,
            vatAmount: partVat,
            vatApplicable: ovhVatApplicable,
            timingMode: "weekly_buckets",
            timingDay: b.day,
            bucketWeightPct: Math.round(b.weight * 100),
          });
        });
      } else {
        // Distribute unprofiled overheads evenly across days 1, 8, 15, 22
        const qPart = round2(grossOut / 4);
        const rem = round2(grossOut - qPart * 3);
        const qVat = round2(monthVatOut / 4);
        const remVat = round2(monthVatOut - qVat * 3);
        const spreadDays = [1, 8, 15, 22];
        spreadDays.forEach((d, idx) => {
          const part = idx === 3 ? rem : qPart;
          const partVat = idx === 3 ? remVat : qVat;
          const partNet = round2(part - partVat);
          pushEvent(clampDayInMonth(ym, d), displayOvhBucket, {
            id: `ovh_${item.id}_${ym}_${d}`,
            label: displayOvhLabel,
            subLabel: isRestrictedOvh ? "Monthly payroll" : "Overhead (spread)",
            amount: part,
            category: displayOvhCategory,
            ...(isRestrictedOvh ? { isSensitive: true, clientNote: "" } : {}),
            periodYm: ym,
            monthlyTotal: grossOut,
            netAmount: partNet,
            vatAmount: partVat,
            vatApplicable: ovhVatApplicable,
            timingMode: "spread",
            timingDay: d,
          });
        });
      }
    }
  }

  // 4) Payroll, dividends, VAT, Corp Tax from monthly cashflow series (using paymentDayProfile)
  const seriesByYm = new Map();
  for (const row of monthlyCashflowSeries || []) {
    const ym = String(row?.period_ym || "").trim();
    if (!windowYms.has(ym)) continue;
    let rec = seriesByYm.get(ym);
    if (!rec) {
      rec = {};
      seriesByYm.set(ym, rec);
    }
    rec[String(row.metric_key || "")] = Number(row.numeric_value) || 0;
  }

  // Pre-scan Step 5 composable cash adjustments so Step 4 never double-counts R9/R11/R20/R22
  const STEP4_SERIES_ADJ_KEYS = new Set([
    "salaries_adjustment",
    "dividends_adjustment",
    "vat_adjustment",
    "corporation_tax_adjustment",
  ]);
  const canonWeeklyAdjKey_ = (rawKey) => {
    const resolved = resolveComposableCategoryMeta(rawKey)?.targetRowKey;
    if (resolved) return resolved;
    const k = String(rawKey || "").trim().toLowerCase();
    if (k === "cashsalaries" || k === "salaries_outgoing" || k === "salaries_adjustment") return "salaries_adjustment";
    if (k === "cashdividends" || k === "dividends" || k === "dividends_outgoing" || k === "dividends_adjustment") return "dividends_adjustment";
    if (k === "vat" || k === "vat_adjustment" || k === "vat_outgoing") return "vat_adjustment";
    if (k === "corp_tax" || k === "corptax" || k === "corporation_tax_adjustment" || k === "corporation_tax") return "corporation_tax_adjustment";
    return k;
  };
  const getAdjScope_ = (adj) => {
    const metaObj =
      adj?.metadata && typeof adj.metadata === "object" && !Array.isArray(adj.metadata)
        ? adj.metadata
        : {};
    const rawMetaScope = String(metaObj.scenarioScope || "").trim().toLowerCase();
    return rawMetaScope === "nb_only" || String(adj?.pipeline_scope || "").trim().toLowerCase() === "nb_only"
      ? "nb_only"
      : String(adj?.pipeline_scope || "both").trim().toLowerCase();
  };
  const isPrimaryCompiledScope_ = (adj) => {
    const sc = getAdjScope_(adj);
    return sc === "both" || sc === "excl_only";
  };
  const isWeeklyAdjInScope_ = (adj) => {
    const scope = getAdjScope_(adj);
    if (scope === "nb_only" && !includeNb) return false;
    if (cleanBasis === "confirmed" && scope === "incl_only") return false;
    if (cleanBasis !== "confirmed" && scope === "excl_only") return false;
    return true;
  };
  const isCommissionAutoAdj_ = (adj) => {
    const sk = String(adj?.source_kind || "").trim().toLowerCase();
    if (sk === "commission_auto") return true;
    if (String(adj?.created_by || "").trim().toLowerCase() === "commission_auto") return true;
    if (sk === "legacy_backfill" && /^commission payout timing adjustment$/i.test(String(adj?.title || "").trim())) return true;
    return false;
  };
  const resolveAdjEventDateYmd_ = (adj, ym) => {
    const metaObj =
      adj?.metadata && typeof adj.metadata === "object" && !Array.isArray(adj.metadata)
        ? adj.metadata
        : {};
    const metaDate = String(metaObj.expectedDateYmd || "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(metaDate) && metaDate.startsWith(`${ym}-`)) {
      return clampDayInMonth(ym, Number(metaDate.slice(8, 10)));
    }
    if (String(metaObj.dayOfMonth || "").trim().toLowerCase() === "last") {
      return clampDayInMonth(ym, 31);
    }
    if (
      metaObj.dayOfMonth !== undefined &&
      metaObj.dayOfMonth !== null &&
      Number.isInteger(Number(metaObj.dayOfMonth)) &&
      Number(metaObj.dayOfMonth) >= 1 &&
      Number(metaObj.dayOfMonth) <= 31
    ) {
      return clampDayInMonth(ym, Number(metaObj.dayOfMonth));
    }
    return clampDayInMonth(ym, 15);
  };
  const isIn91DayWindow_ = (ymd) => {
    const ms = parseYmdUtcMs(ymd);
    return Number.isFinite(ms) && ms >= startMs && ms <= endMs;
  };
  const activePrimaryPinPairKeys = new Set();
  const activeScenarioPinPairKeys = new Set();
  const activeScenarioPinByCatYm = new Map();
  const compiledPrimaryDeltaByCatYm = new Map();
  const inScopeDeltaByCatYm = new Map();
  for (const adj of cashAdjustmentItems || []) {
    if (!adj || adj.is_active === false) continue;
    const ym = String(adj.period_ym || "").trim();
    if (!windowYms.has(ym)) continue;
    const canonKey = canonWeeklyAdjKey_(adj.target_row_key || adj.category_key);
    if (adj.effect_mode === "pin_total" || adj.effect_mode === "recon_pin") {
      if (isPrimaryCompiledScope_(adj)) activePrimaryPinPairKeys.add(`${canonKey}::${ym}`);
      if (isWeeklyAdjInScope_(adj)) {
        const pairK = `${canonKey}::${ym}`;
        activeScenarioPinPairKeys.add(pairK);
        // Latest active pin in scope wins (matching compiler behavior)
        activeScenarioPinByCatYm.set(pairK, adj);
      }
    }
  }
  for (const adj of cashAdjustmentItems || []) {
    if (!adj || adj.is_active === false) continue;
    const ym = String(adj.period_ym || "").trim();
    if (!windowYms.has(ym)) continue;
    if (adj.effect_mode === "pin_total" || adj.effect_mode === "recon_pin" || adj.effect_mode === "formula") continue;
    if (isCommissionAutoAdj_(adj)) continue;
    const canonKey = canonWeeklyAdjKey_(adj.target_row_key || adj.category_key);
    const amt = Number(adj.amount) || 0;
    if (Math.abs(amt) <= 0.01) continue;
    const k = `${canonKey}::${ym}`;
    if (isPrimaryCompiledScope_(adj) && !activePrimaryPinPairKeys.has(k)) {
      compiledPrimaryDeltaByCatYm.set(k, round2((compiledPrimaryDeltaByCatYm.get(k) || 0) + amt));
    }
    if (isWeeklyAdjInScope_(adj)) {
      inScopeDeltaByCatYm.set(k, round2((inScopeDeltaByCatYm.get(k) || 0) + amt));
    }
  }

  // Track restricted Step-5 sal/div deltas folded into Senior combined payroll event on netPayDay
  const seniorFoldedSalDivByYm = new Map();
  if (isSeniorUser) {
    for (const adj of cashAdjustmentItems || []) {
      if (!adj || adj.is_active === false) continue;
      const ym = String(adj.period_ym || "").trim();
      if (!windowYms.has(ym)) continue;
      if (!isWeeklyAdjInScope_(adj)) continue;
      if (isCommissionAutoAdj_(adj)) continue;
      const canonKey = canonWeeklyAdjKey_(adj.target_row_key || adj.category_key);
      if (adj.effect_mode === "pin_total" || adj.effect_mode === "recon_pin") continue;
      if (adj.effect_mode === "formula" && STEP4_SERIES_ADJ_KEYS.has(canonKey)) continue;
      if (activeScenarioPinPairKeys.has(`${canonKey}::${ym}`)) continue;
      const isRestrictedAdj =
        canonKey === "salaries_adjustment" ||
        canonKey === "dividends_adjustment" ||
        isRestrictedPayrollOrDividendCategory(String(adj.title || "")) ||
        isRestrictedPayrollOrDividendCategory(String(adj.client_note || ""));
      if (!isRestrictedAdj) continue;
      const amt = Number(adj.amount) || 0;
      if (Math.abs(amt) <= 0.01) continue;
      const evtYmd = resolveAdjEventDateYmd_(adj, ym);
      const netPayYmd = clampDayInMonth(ym, profile.netPayDay);
      // Only fold into netPayDay when BOTH the adjustment date AND netPayDay fall inside [startMs..endMs]
      if (isIn91DayWindow_(evtYmd) && isIn91DayWindow_(netPayYmd)) {
        seniorFoldedSalDivByYm.set(ym, round2((seniorFoldedSalDivByYm.get(ym) || 0) + amt));
      }
    }
  }

  for (const ym of windowYms) {
    const m = seriesByYm.get(ym) || (isSeniorUser && seniorFoldedSalDivByYm.has(ym) ? {} : null);
    if (!m) continue;
    const resolveStep4AdjResid_ = (canonKey, baseVal, seriesAdjVal) => {
      const pairK = `${canonKey}::${ym}`;
      const scenPin = activeScenarioPinByCatYm.get(pairK);
      const hasPrimaryPin = activePrimaryPinPairKeys.has(pairK);
      if (scenPin && !hasPrimaryPin) {
        // Scoped incl_only pin not reflected in Primary series -> compute pinned total directly
        const targetTotal = round2((Number(scenPin.amount) || 0) + (inScopeDeltaByCatYm.get(pairK) || 0));
        return round2(targetTotal - (baseVal || 0));
      }
      if (hasPrimaryPin && !scenPin) {
        // Primary excl_only pin must not bleed into non-confirmed scenario or double-count both deltas
        return 0;
      }
      const step5Delta = compiledPrimaryDeltaByCatYm.get(pairK) || 0;
      return round2((seriesAdjVal || 0) - step5Delta);
    };
    const salAdjResid = resolveStep4AdjResid_("salaries_adjustment", m.R8, m.R9);
    const divAdjResid = resolveStep4AdjResid_("dividends_adjustment", m.R10, m.R11);
    const vatAdjResid = resolveStep4AdjResid_("vat_adjustment", m.R21, m.R22);
    const ctAdjResid = resolveStep4AdjResid_("corporation_tax_adjustment", m.R19, m.R20);
    const salTotal = round2((m.R8 || 0) + salAdjResid);
    const divTotal = round2((m.R10 || 0) + divAdjResid);
    if (isSeniorUser) {
      const netPayYmd = clampDayInMonth(ym, profile.netPayDay);
      const divPayYmd = clampDayInMonth(ym, profile.dividendsDay);
      const netInWin = isIn91DayWindow_(netPayYmd);
      const divInWin = isIn91DayWindow_(divPayYmd);
      const effectivePayDay = netInWin ? profile.netPayDay : profile.dividendsDay;
      const folded = seniorFoldedSalDivByYm.get(ym) || 0;
      const salPart = netInWin ? salTotal : 0;
      const divPart = divInWin ? divTotal : 0;
      const combined = round2(salPart + divPart + folded);
      if (Math.abs(combined) > 0.01) {
        pushEvent(netInWin ? netPayYmd : divPayYmd, "payroll_tax", {
          id: `sal_combined_${ym}`,
          label: "Salaries outgoing",
          subLabel: `Monthly payroll (day ${effectivePayDay})`,
          amount: combined,
          isSensitive: true,
          category: "salaries",
          periodYm: ym,
          baseAmount: round2((netInWin ? m.R8 || 0 : 0) + (divInWin ? m.R10 || 0 : 0)),
          adjustmentAmount: round2((netInWin ? salAdjResid : 0) + (divInWin ? divAdjResid : 0) + folded),
          timingDay: effectivePayDay,
        });
      }
    } else {
      if (Math.abs(salTotal) > 0.01) {
        pushEvent(clampDayInMonth(ym, profile.netPayDay), "payroll_tax", {
          id: `sal_${ym}`,
          label: "Salaries & payroll",
          subLabel: `Net pay / PAYE (day ${profile.netPayDay})`,
          amount: salTotal,
          isSensitive: true,
          category: "salaries",
          periodYm: ym,
          baseAmount: round2(m.R8 || 0),
          adjustmentAmount: salAdjResid,
          timingDay: profile.netPayDay,
        });
      }
      if (Math.abs(divTotal) > 0.01) {
        pushEvent(clampDayInMonth(ym, profile.dividendsDay), "payroll_tax", {
          id: `div_${ym}`,
          label: "Dividends as salary",
          subLabel: `Director dividends (day ${profile.dividendsDay})`,
          amount: divTotal,
          isSensitive: true,
          category: "dividends",
          periodYm: ym,
          baseAmount: round2(m.R10 || 0),
          adjustmentAmount: divAdjResid,
          timingDay: profile.dividendsDay,
        });
      }
    }

    const vatTotal = round2((m.R21 || 0) + vatAdjResid);
    if (Math.abs(vatTotal) > 0.01) {
      pushEvent(clampDayInMonth(ym, profile.vatDdDay), "payroll_tax", {
        id: `vat_${ym}`,
        label: effectiveTransfersMode ? "VAT transfer" : "VAT payment / receipt",
        subLabel: effectiveTransfersMode
          ? `Tax reserve transfer (typical day ${profile.vatDdDay})`
          : `Typical day ${profile.vatDdDay}`,
        amount: vatTotal,
        category: "vat",
        periodYm: ym,
        baseAmount: round2(m.R21 || 0),
        adjustmentAmount: vatAdjResid,
        timingDay: profile.vatDdDay,
        isTaxTransfer: effectiveTransfersMode,
      });
    }

    const ctTotal = round2((m.R19 || 0) + ctAdjResid);
    if (Math.abs(ctTotal) > 0.01) {
      pushEvent(clampDayInMonth(ym, profile.corpTaxDay), "payroll_tax", {
        id: `ct_${ym}`,
        label: effectiveTransfersMode ? "Corporation tax transfer" : "Corporation tax",
        subLabel: effectiveTransfersMode
          ? `Tax reserve transfer (typical day ${profile.corpTaxDay})`
          : `Typical day ${profile.corpTaxDay}`,
        amount: ctTotal,
        category: "corp_tax",
        periodYm: ym,
        baseAmount: round2(m.R19 || 0),
        adjustmentAmount: ctAdjResid,
        timingDay: profile.corpTaxDay,
        isTaxTransfer: effectiveTransfersMode,
      });
    }
  }

  // 5) Composable cash adjustment items (dated by exact expectedDateYmd / dayOfMonth, falling back to day 15)
  for (const adj of cashAdjustmentItems || []) {
    if (!adj || adj.is_active === false) continue;
    const ym = String(adj.period_ym || "").trim();
    if (!windowYms.has(ym)) continue;
    if (!isWeeklyAdjInScope_(adj)) continue;
    const scope = getAdjScope_(adj);
    const targetKey = String(adj.target_row_key || adj.category_key || "").trim();
    const canonKey = canonWeeklyAdjKey_(targetKey);
    if (isCommissionAutoAdj_(adj)) continue;
    const isStandaloneCashAdjRow = canonKey === "other_cash_movements" || canonKey === "other_adjustments";
    if ((adj.effect_mode === "pin_total" || adj.effect_mode === "recon_pin") && !isStandaloneCashAdjRow) continue;
    if (adj.effect_mode === "formula" && STEP4_SERIES_ADJ_KEYS.has(canonKey)) continue;
    if (!isStandaloneCashAdjRow && activeScenarioPinPairKeys.has(`${canonKey}::${ym}`)) continue;
    const amt = Number(adj.amount) || 0;
    if (Math.abs(amt) <= 0.01) continue;
    const eventDateYmd = resolveAdjEventDateYmd_(adj, ym);
    const isRestrictedAdj =
      canonKey === "salaries_adjustment" ||
      canonKey === "dividends_adjustment" ||
      isRestrictedPayrollOrDividendCategory(String(adj.title || "")) ||
      isRestrictedPayrollOrDividendCategory(String(adj.client_note || ""));
    if (isSeniorUser && isRestrictedAdj) {
      const netPayYmd = clampDayInMonth(ym, profile.netPayDay);
      if (isIn91DayWindow_(eventDateYmd) && isIn91DayWindow_(netPayYmd)) {
        // Already folded into sal_combined_${ym} on netPayDay
        continue;
      }
      if (isIn91DayWindow_(eventDateYmd)) {
        // Boundary day (e.g. Month 4 day 15 inside window while day 28 outside): emit redacted event for Admin === Senior parity
        pushEvent(eventDateYmd, "payroll_tax", {
          id: `adj_sal_redacted_${adj.id}`,
          label: "Salaries outgoing",
          subLabel: "Monthly payroll",
          amount: round2(amt),
          category: "salaries",
          periodYm: ym,
          clientNote: "",
          isSensitive: true,
        });
      }
      continue;
    }
    const isTaxTarget = TAX_ADJUSTMENT_TARGET_KEYS.has(targetKey);
    const isTaxTransferAdj = effectiveTransfersMode && isTaxTarget;
    const rawAdjTitle = String(adj.title || "").trim();
    const adjLabel = isTaxTransferAdj
      ? !rawAdjTitle
        ? targetKey.toLowerCase().includes("vat")
          ? "VAT transfer adjustment"
          : "Corporation tax transfer adjustment"
        : /transfer/i.test(rawAdjTitle)
          ? rawAdjTitle
          : `${rawAdjTitle} (tax transfer)`
      : rawAdjTitle || "Cashflow adjustment";
    pushEvent(eventDateYmd, "adjustment", {
      id: `adj_${adj.id}`,
      label: adjLabel,
      subLabel: `Adjustment (${formatPulseDateDmy(eventDateYmd)})`,
      amount: round2(amt),
      category: targetKey || "other",
      periodYm: ym,
      clientNote: String(adj.client_note || "").trim(),
      sourceKind: String(adj.source_kind || "manual").trim(),
      targetRowKey: targetKey,
      pipelineScope: scope,
      ...(isTaxTransferAdj ? { isTaxTransfer: true } : {}),
    });
  }

  // 5b) New business to find target cash overlay (only for full_plan_* scenarios)
  if (includeNb && nbCashSeries && Array.isArray(nbCashSeries.months) && nbCashSeries.series) {
    const nbIdxByYm = new Map();
    nbCashSeries.months.forEach((m, i) => {
      if (m) nbIdxByYm.set(String(m).trim(), i);
    });
    const spreadDays = [7, 14, 21, 28];
    for (const ym of windowYms) {
      const idx = nbIdxByYm.get(ym);
      if (idx === undefined) continue;
      const nbIn = round2(Number(nbCashSeries.series.nb_cash_in?.[idx]) || 0);
      const nbDc = round2(Number(nbCashSeries.series.nb_direct_costs_out?.[idx]) || 0);
      const nbVat = round2(Number(nbCashSeries.series.nb_vat_delta?.[idx]) || 0);
      if (Math.abs(nbIn) > 0.01) {
        const part = round2(nbIn / 4);
        const rem = round2(nbIn - part * 3);
        spreadDays.forEach((d, sIdx) => {
          pushEvent(clampDayInMonth(ym, d), "inflow", {
            id: `nb_in_${ym}_${d}`,
            label: "New business target",
            subLabel: "Target cash incoming (spread)",
            amount: sIdx === 3 ? rem : part,
            category: "nb_in",
            periodYm: ym,
            monthlyTotal: nbIn,
            timingMode: "spread",
            timingDay: d,
          });
        });
      }
      if (Math.abs(nbDc) > 0.01) {
        const part = round2(nbDc / 4);
        const rem = round2(nbDc - part * 3);
        spreadDays.forEach((d, sIdx) => {
          pushEvent(clampDayInMonth(ym, d), "supplier_overhead", {
            id: `nb_dc_${ym}_${d}`,
            label: "New business direct costs",
            subLabel: "Target direct costs (spread)",
            amount: sIdx === 3 ? rem : part,
            category: "nb_direct_cost",
            periodYm: ym,
            monthlyTotal: nbDc,
            timingMode: "spread",
            timingDay: d,
          });
        });
      }
      if (Math.abs(nbVat) > 0.01) {
        pushEvent(clampDayInMonth(ym, profile.vatDdDay), "payroll_tax", {
          id: `nb_vat_${ym}`,
          label: effectiveTransfersMode ? "New business VAT transfer" : "New business VAT settlement",
          subLabel: effectiveTransfersMode
            ? `Tax reserve transfer (typical day ${profile.vatDdDay})`
            : `Typical day ${profile.vatDdDay}`,
          amount: nbVat,
          category: "nb_vat",
          periodYm: ym,
          timingDay: profile.vatDdDay,
          isTaxTransfer: effectiveTransfersMode,
        });
      }
    }
  }

  // 6) Simulate daily running balance across all 91 days -> 13 weekly buckets + intra-month troughs
  let running = round2(openingBalance);
  let globalLowestBal = running;
  let globalLowestDate = startYmd;
  const intraMonthTroughsByYm = Object.create(null);
  const weeks = [];

  for (let w = 0; w < 13; w++) {
    const wStartIdx = w * 7;
    const wEndIdx = wStartIdx + 6;
    const wStartYmd = msToYmd(startMs + wStartIdx * MS_PER_DAY);
    const wEndYmd = msToYmd(startMs + wEndIdx * MS_PER_DAY);
    const wOpening = running;
    let inflows = 0;
    let payrollAndTaxOut = 0;
    let suppliersAndOverheadsOut = 0;
    let adjustmentsNet = 0;
    let wLowest = running;
    let wLowestDate = wStartYmd;
    const wItems = [];

    for (let d = wStartIdx; d <= wEndIdx; d++) {
      const curYmd = msToYmd(startMs + d * MS_PER_DAY);
      const curYm = curYmd.slice(0, 7);
      const dayEvents = (eventsByDay[d] || [])
        .map((evt, idx) => ({ evt, idx }))
        .sort((a, b) => {
          const aIn = a.evt.amount >= 0 ? 0 : 1;
          const bIn = b.evt.amount >= 0 ? 0 : 1;
          return aIn - bIn || a.idx - b.idx;
        })
        .map((x) => x.evt);
      for (const evt of dayEvents) {
        running = round2(running + evt.amount);
        if (evt.bucket === "inflow") inflows += evt.amount;
        else if (evt.bucket === "payroll_tax") payrollAndTaxOut += evt.amount;
        else if (evt.bucket === "supplier_overhead") suppliersAndOverheadsOut += evt.amount;
        else adjustmentsNet += evt.amount;
        wItems.push({
          ...evt,
          runningBalance: running,
        });
      }
      if (running < wLowest) {
        wLowest = running;
        wLowestDate = curYmd;
      }
      if (running < globalLowestBal) {
        globalLowestBal = running;
        globalLowestDate = curYmd;
      }
      const existingTrough = intraMonthTroughsByYm[curYm];
      if (!existingTrough || running < existingTrough.minDailyBalance) {
        intraMonthTroughsByYm[curYm] = {
          ym: curYm,
          minDailyBalance: running,
          minDateYmd: curYmd,
          weekIndex: w,
        };
      }
    }

    const netMovement = round2(running - wOpening);
    weeks.push({
      weekIndex: w,
      startYmd: wStartYmd,
      endYmd: wEndYmd,
      label: formatDayShort(wStartYmd),
      rangeLabel: `${formatDayShort(wStartYmd)} – ${formatDayShort(wEndYmd)}`,
      openingBalance: wOpening,
      inflows: round2(inflows),
      payrollAndTaxOut: round2(payrollAndTaxOut),
      suppliersAndOverheadsOut: round2(suppliersAndOverheadsOut),
      adjustmentsNet: round2(adjustmentsNet),
      netMovement,
      closingBalance: running,
      lowestDailyBalance: round2(wLowest),
      lowestDailyDate: wLowestDate,
      items: wItems,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    todayYmd: startYmd,
    basisKey: cleanBasis,
    isTransfersMode: effectiveTransfersMode,
    openingBalance: round2(openingBalance),
    bankPotSummary,
    paymentDayProfile: profile,
    weeks,
    intraMonthTroughsByYm,
    summary: {
      openingBalance: round2(openingBalance),
      endOf13WeekBalance: running,
      net13WeekMovement: round2(running - round2(openingBalance)),
      lowestDailyBalance: round2(globalLowestBal),
      lowestDailyDate: globalLowestDate,
      learnedOverheadDayCount,
    },
  };
}

/**
 * Loads live Supabase rows for a client and compiles the 13-week treasury view.
 * @param {any} supabase
 * @param {{ clientId?: string, clientName?: string, todayYmd?: string, isSeniorUser?: boolean }} [params]
 */
export async function buildClientWeeklyCashflow(
  supabase,
  { clientId = "", clientName = "", todayYmd = "", isSeniorUser = false } = {}
) {
  const cid = String(clientId || "").trim();
  if (!supabase || !cid) return null;

  const startYmd = /^\d{4}-\d{2}-\d{2}$/.test(String(todayYmd || ""))
    ? String(todayYmd)
    : getTodayLondonYmd();

  const minTrailingYm = shiftYm(startYmd.slice(0, 7), -12);
  const [
    tki,
    bankBd,
    jobsRes,
    invsRes,
    jExpsRes,
    conEntRes,
    outgRes,
    outgTxnsRes,
    adjItemsRes,
    seriesRes,
    reconRes,
  ] = await Promise.all([
    loadTenantKeyInfo(cid, { supabase }).catch(() => null),
    clientName
      ? getClientCashBankBreakdowns(clientName).catch(() => null)
      : Promise.resolve(null),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("id, tab_type, job_type, retainer_series_id, project_code, customer_name, job_name, revenue, direct_costs, recharged_expenses, vat_applicable, start_date, end_date, no_end_date, likelihood_pct, copied_to_confirmed")
        .eq("client_id", cid)
        .in("tab_type", ["confirmed", "pipeline"])
        .order("id", { ascending: true })
    ).catch(() => ({ data: [] })),
    fetchAllPagedRows(async (from, to) => {
      const withTiming = await supabase
        .from("pulse_job_invoices")
        .select("id, job_id, accounting_invoice_id, amount, invoice_ref, send_date, days_to_pay, status, is_placeholder, field_notes, row_offset, slot_index, terms_due_date, terms_days_to_pay, predicted_payment_date, predicted_days_to_pay, override_payment_date, override_note, override_status, payment_date_source")
        .eq("client_id", cid)
        .order("id", { ascending: true })
        .range(from, to);
      if (withTiming?.error && isMissingInvoiceTimingColumnError(withTiming.error)) {
        return await supabase
          .from("pulse_job_invoices")
          .select("id, job_id, accounting_invoice_id, amount, invoice_ref, send_date, days_to_pay, status, is_placeholder, field_notes, row_offset, slot_index")
          .eq("client_id", cid)
          .order("id", { ascending: true })
          .range(from, to);
      }
      return withTiming;
    }).catch(() => ({ data: [] })),
    fetchAllPagedRows(async (from, to) => {
      const baseCols = "id, job_id, description, amount, vat_applicable, received_date, days_to_pay, status, is_placeholder, row_offset, slot_index, field_notes";
      const withApTiming = await supabase
        .from("pulse_job_expenses")
        .select(`${baseCols}, terms_due_date, terms_days_to_pay, override_payment_date, override_note, override_status, payment_date_source`)
        .eq("client_id", cid)
        .order("id", { ascending: true })
        .range(from, to);
      if (withApTiming?.error && isMissingApPhase1SchemaError(withApTiming.error)) {
        return await supabase
          .from("pulse_job_expenses")
          .select(baseCols)
          .eq("client_id", cid)
          .order("id", { ascending: true })
          .range(from, to);
      }
      return withApTiming;
    }).catch(() => ({ data: [] })),
    fetchAllPagedRows(async (from, to) => {
      const baseCols = "id, outgoing_item_id, entry_type, period_ym, amount, status, received_date, payment_date, description, is_placeholder";
      const withApTiming = await supabase
        .from("pulse_contractor_entries")
        .select(`${baseCols}, terms_due_date, override_payment_date, override_note, override_status, payment_date_source`)
        .eq("client_id", cid)
        .order("id", { ascending: true })
        .range(from, to);
      if (withApTiming?.error && isMissingApPhase1SchemaError(withApTiming.error)) {
        return await supabase
          .from("pulse_contractor_entries")
          .select(baseCols)
          .eq("client_id", cid)
          .order("id", { ascending: true })
          .range(from, to);
      }
      return withApTiming;
    }).catch(() => ({ data: [] })),
    fetchAllPagedRows(async (from, to) => {
      const withSched = await supabase
        .from("pulse_outgoing_items")
        .select("id, sheet_row_num, section, name, vat_applicable, invoice_timing, payment_timing, is_hidden, monthly_ym_amounts, raw_scalars, fy_visibility, cash_schedule_mode, cash_schedule_config, effective_vat_rate")
        .eq("client_id", cid)
        .order("id", { ascending: true })
        .range(from, to);
      if (
        withSched?.error &&
        /cash_schedule|effective_vat_rate|fy_visibility|42703|PGRST204|does not exist/i.test(
          String(withSched.error.message || withSched.error.code || "")
        )
      ) {
        return await supabase
          .from("pulse_outgoing_items")
          .select("id, sheet_row_num, section, name, vat_applicable, invoice_timing, payment_timing, is_hidden, monthly_ym_amounts, raw_scalars")
          .eq("client_id", cid)
          .order("id", { ascending: true })
          .range(from, to);
      }
      return withSched;
    }).catch(() => ({ data: [] })),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_outgoing_period_transactions")
        .select("id, period_ym, txn_date, category, supplier_desc, net_amount, gross_amount, paid_date")
        .eq("client_id", cid)
        .gte("period_ym", minTrailingYm)
        .order("id", { ascending: true })
        .range(from, to)
    ).catch(() => ({ data: [] })),
    fetchAllPagedRows(async (from, to) => {
      const withMeta = await supabase
        .from("pulse_cash_adjustment_items")
        .select("id, period_ym, target_row_key, pipeline_scope, effect_mode, amount, title, client_note, source_kind, is_active, metadata")
        .eq("client_id", cid)
        .eq("is_active", true)
        .order("id", { ascending: true })
        .range(from, to);
      if (withMeta?.error && /metadata|42703|PGRST204|does not exist/i.test(String(withMeta.error.message || withMeta.error.code || ""))) {
        return await supabase
          .from("pulse_cash_adjustment_items")
          .select("id, period_ym, target_row_key, pipeline_scope, effect_mode, amount, title, client_note, source_kind, is_active")
          .eq("client_id", cid)
          .eq("is_active", true)
          .order("id", { ascending: true })
          .range(from, to);
      }
      return withMeta;
    }).catch(() => ({ data: [] })),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_metric_series")
        .select("metric_key, period_ym, numeric_value")
        .eq("client_id", cid)
        .eq("scenario_id", "base")
        .eq("statement_scope", "cashflow")
        .in("metric_key", ["R4", "R8", "R9", "R10", "R11", "R19", "R20", "R21", "R22", "R36", ...NB_CASH_METRIC_KEYS])
        .order("period_ym", { ascending: true })
        .order("id", { ascending: true })
    ).catch(() => ({ data: [] })),
    fetchAllPagedRows(() =>
      supabase
        .from("bank_recon_items")
        .select("id, month_key, item_type, is_reconciled, is_non_cash, txn_date, payee, category, out_amount, in_amount, net_amount")
        .eq("client_id", cid)
        .eq("is_reconciled", true)
        .order("id", { ascending: true })
    ).catch(() => ({ data: [] })),
  ]);

  // Anchor opening balance to latest reconciled bank balance or current month R4
  const isTransfersMode = String(tki?.tax_payment_method || "Standard")
    .trim()
    .toLowerCase()
    .startsWith("transfer");
  const configuredBanks = [
    ...(Array.isArray(tki?.bank_account_details) ? tki.bank_account_details : []),
    ...(Array.isArray(tki?.key_info_extra?.trackedTaxReserveAccounts)
      ? tki.key_info_extra.trackedTaxReserveAccounts.map((a) => ({ ...a, accountRole: "tax_reserve" }))
      : []),
  ];
  const bdMonths = bankBd?.months && typeof bankBd.months === "object" ? Object.keys(bankBd.months).sort() : [];
  const latestBdYm = bdMonths.length > 0 ? bdMonths[bdMonths.length - 1] : "";
  const latestBdAccounts = latestBdYm ? (bankBd.months[latestBdYm]?.accounts || []) : [];
  const potStats = summarizeBankAccountsByRole(latestBdAccounts, configuredBanks);
  const resolvedOpeningAccounts = resolveOperatingCashAccounts(latestBdAccounts, {
    isTransfersMode,
    configuredBankAccounts: configuredBanks,
  });
  let openingBalance =
    latestBdYm && latestBdAccounts.length > 0
      ? (isTransfersMode ? potStats.operatingAndSavingsCash : potStats.totalCash)
      : 0;

  if (!latestBdYm || latestBdAccounts.length === 0) {
    const startYm = startYmd.slice(0, 7);
    const r4Hit = (seriesRes?.data || []).find(
      (r) => String(r.metric_key) === "R4" && String(r.period_ym) === startYm
    );
    if (r4Hit && r4Hit.numeric_value !== null && r4Hit.numeric_value !== undefined) {
      openingBalance = Number(r4Hit.numeric_value) || 0;
    }
  }

  let resolvedFyCalendar = tki?.fyCalendar || null;
  if (!resolvedFyCalendar && tki?.fy_start_date) {
    try {
      const rollingFyCount = computeRollingHorizonFyCount(tki.fy_start_date, {
        minFyCount: Math.max(3, Number(tki?.fy_count) || 3),
      });
      resolvedFyCalendar = computeFyCalendar(tki.fy_start_date, { fyCount: rollingFyCount });
    } catch {
      resolvedFyCalendar = null;
    }
  }

  let nbCashSeries = null;
  const calMonths = Array.isArray(resolvedFyCalendar?.months) ? resolvedFyCalendar.months : [];
  const nbKeySet = new Set(NB_CASH_METRIC_KEYS);
  const nbRows = (seriesRes?.data || []).filter((r) => nbKeySet.has(String(r?.metric_key || "").trim()));
  if (nbRows.length > 0) {
    const monthYms = Array.from(
      new Set([
        ...calMonths.map((m) => String(m?.ym || "").trim()).filter(Boolean),
        ...nbRows.map((r) => String(r?.period_ym || "").trim()).filter((ym) => /^\d{4}-\d{2}$/.test(ym)),
      ])
    ).sort();
    const ymIdx = new Map(monthYms.map((ym, i) => [ym, i]));
    const nbSeriesObj = {};
    for (const k of NB_CASH_METRIC_KEYS) nbSeriesObj[k] = new Array(monthYms.length).fill(0);
    let hasAnyNb = false;
    for (const r of nbRows) {
      const k = String(r.metric_key || "").trim();
      const idx = ymIdx.get(String(r.period_ym || "").trim());
      if (idx === undefined || !nbSeriesObj[k]) continue;
      const num = Number(r.numeric_value) || 0;
      nbSeriesObj[k][idx] = num;
      if (Math.abs(num) > 1e-6) hasAnyNb = true;
    }
    if (hasAnyNb) {
      nbCashSeries = { hasAnyNb: true, months: monthYms, series: nbSeriesObj };
    }
  }

  const [customerPaymentStats, acctInvRes] = await Promise.all([
    loadClientCustomerPaymentStats(supabase, { clientId: cid }).catch(() => null),
    fetchAllPagedRows(async (from, to) => {
      const baseCols = "id, contact_name, due_date, status";
      const cols = `${baseCols}, override_payment_date, override_note, override_status`;
      const res = await supabase
        .from("accounting_invoices")
        .select(cols)
        .eq("client_id", cid)
        .in("record_kind", ["invoice", "credit_note"])
        .order("id", { ascending: true })
        .range(from, to);
      if (res?.error && isMissingInvoiceTimingColumnError(res.error)) {
        return await supabase
          .from("accounting_invoices")
          .select(baseCols)
          .eq("client_id", cid)
          .in("record_kind", ["invoice", "credit_note"])
          .order("id", { ascending: true })
          .range(from, to);
      }
      return res;
    }).catch(() => ({ data: [] })),
  ]);
  const accountingInvoicesById = new Map((acctInvRes?.data || []).map((a) => [a.id, a]));
  const fallbackAcctOverrides = getFallbackAccountingOverridesMap(tki);
  const fallbackContractorOverrides = getFallbackContractorEntryOverridesMap(tki);
  const apPaymentRunConfig = extractApPaymentRunConfig(tki);
  const expectedPaymentDateMode = resolveExpectedPaymentDateMode(tki);
  const stalePushDays = parseStalePushDays(
    tki?.automation_config?.invoices?.stalePushDays,
    DEFAULT_STALE_PUSH_DAYS
  );

  const baseArgs = {
    todayYmd: startYmd,
    openingBalance,
    isTransfersMode,
    bankPotSummary: {
      latestPeriodYm: latestBdYm,
      ...potStats,
      includedAccounts: (resolvedOpeningAccounts.operatingAccounts || []).map((a) => ({
        name: String(a.name || a.accountName || "Bank account").trim(),
        amount: round2(Number(a.amount) || 0),
        accountRole: String(a.accountRole || "operating"),
      })),
    },
    vatRate: Number.isFinite(Number(tki?.vat_rate)) ? Number(tki.vat_rate) : 0.2,
    defaultDaysToPay: Number.isFinite(Number(tki?.default_days_to_pay)) ? Number(tki.default_days_to_pay) : 30,
    expectedPaymentDateMode,
    stalePushDays,
    customerPaymentStats,
    accountingInvoicesById,
    fallbackAcctOverrides,
    apPaymentRunConfig,
    fallbackContractorOverrides,
    paymentDayProfile: tki?.key_info_extra?.paymentDayProfile || {},
    jobs: jobsRes?.data || [],
    invoices: invsRes?.data || [],
    jobExpenses: jExpsRes?.data || [],
    contractorEntries: conEntRes?.data || [],
    outgoingItems: outgRes?.data || [],
    outgoingPeriodTransactions: outgTxnsRes?.data || [],
    fyCalendar: resolvedFyCalendar,
    cashAdjustmentItems: adjItemsRes?.data || [],
    monthlyCashflowSeries: seriesRes?.data || [],
    nbCashSeries,
    reconItems: reconRes?.data || [],
    isSeniorUser,
  };

  const modelsByBasis = {
    confirmed: compileWeeklyCashflowModel({ ...baseArgs, basisKey: "confirmed" }),
    weighted: compileWeeklyCashflowModel({ ...baseArgs, basisKey: "weighted" }),
    high_prob: compileWeeklyCashflowModel({ ...baseArgs, basisKey: "high_prob" }),
    full_plan_weighted: compileWeeklyCashflowModel({ ...baseArgs, basisKey: "full_plan_weighted" }),
    full_plan_high_prob: compileWeeklyCashflowModel({ ...baseArgs, basisKey: "full_plan_high_prob" }),
  };

  const upcomingUnpaidInvoices = extractUpcomingUnpaidInvoices({
    todayYmd: startYmd,
    horizonDays: 400,
    vatRate: baseArgs.vatRate,
    defaultDaysToPay: baseArgs.defaultDaysToPay,
    expectedPaymentDateMode: baseArgs.expectedPaymentDateMode,
    stalePushDays: baseArgs.stalePushDays,
    customerPaymentStats: baseArgs.customerPaymentStats,
    accountingInvoicesById: baseArgs.accountingInvoicesById,
    fallbackAcctOverrides: baseArgs.fallbackAcctOverrides,
    jobs: baseArgs.jobs,
    invoices: baseArgs.invoices,
  });

  return {
    _schemaV: 3,
    ...modelsByBasis.weighted,
    modelsByBasis,
    upcomingUnpaidInvoices,
  };
}
