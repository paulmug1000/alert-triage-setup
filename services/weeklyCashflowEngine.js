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
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { getClientCashBankBreakdowns } from "./cashBankBreakdownService.js";
import { loadClientContinuousMetricSeries } from "./metricSeriesService.js";
import {
  formatPulseDateDmy,
  summarizeBankAccountsByRole,
} from "../utils/cashflowHorizonAndBasisHelper.js";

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

/**
 * Extracts upcoming unpaid invoices up to `horizonDays` ahead so the What-if
 * timing planner can overlay customer payment habits across both 13-week and
 * Monthly horizons.
 */
export function extractUpcomingUnpaidInvoices({
  todayYmd = "",
  horizonDays = 400,
  vatRate = 0.2,
  defaultDaysToPay = 30,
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
  const out = [];
  for (const inv of invoices || []) {
    if (!inv || !inv.job_id) continue;
    const statusLower = String(inv.status || "").trim().toLowerCase();
    if (statusLower === "paid" || statusLower === "void" || statusLower === "cancelled") continue;
    const j = jobsById.get(inv.job_id);
    if (!j) continue;
    const isPipe = String(j.tab_type || "").toLowerCase() === "pipeline";
    if (isPipe && String(j.copied_to_confirmed || "").trim().toLowerCase() === "yes") continue;
    const amt = Number(inv.amount) || 0;
    if (amt <= 0.01) continue;
    const sendMs = parseYmdUtcMs(inv.send_date);
    if (!Number.isFinite(sendMs)) continue;
    const dtp = Number.isFinite(Number(inv.days_to_pay))
      ? Math.max(0, Math.round(Number(inv.days_to_pay)))
      : defaultDaysToPay;
    const payMs = sendMs + dtp * MS_PER_DAY;
    if (payMs < startMs || payMs > endMs) continue;
    const vatMult = String(j.vat_applicable || "").trim().toLowerCase() === "yes" ? 1 + vatRate : 1;
    const unweightedGross = round2(amt * vatMult);
    if (unweightedGross <= 0.01) continue;
    const frac = isPipe ? resolveRawLikelihoodFrac(j) : 1;
    const isHighProb = !isPipe || frac >= 0.75 - 1e-6;
    const expectedDateYmd = msToYmd(payMs);
    out.push({
      id: `inv_${inv.id}`,
      customerName: String(j.customer_name || "Customer"),
      jobName: String(j.job_name || ""),
      invoiceRef: String(inv.invoice_ref || ""),
      sendDateYmd: msToYmd(sendMs),
      expectedDateYmd,
      periodYm: expectedDateYmd.slice(0, 7),
      assumedDaysToPay: dtp,
      unweightedGrossAmount: unweightedGross,
      weightedGrossAmount: round2(unweightedGross * frac),
      highProbGrossAmount: isHighProb ? unweightedGross : 0,
      confirmedGrossAmount: isPipe ? 0 : unweightedGross,
      isPipeline: isPipe,
      isHighProb,
      rawLikelihoodPct: Math.round(frac * 100),
      isPlaceholder: Boolean(inv.is_placeholder) || /^PLACE-/i.test(String(inv.invoice_ref || "")),
    });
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
  paymentDayProfile = {},
  jobs = [],
  invoices = [],
  jobExpenses = [],
  contractorEntries = [],
  outgoingItems = [],
  cashAdjustmentItems = [],
  monthlyCashflowSeries = [],
  nbCashSeries = null,
  reconItems = [],
  isSeniorUser = false,
} = {}) {
  const cleanBasis = String(basisKey || "weighted").trim().toLowerCase();
  const includeNb = cleanBasis === "full_plan_weighted" || cleanBasis === "full_plan_high_prob";
  const isHighProbBasis = cleanBasis === "high_prob" || cleanBasis === "full_plan_high_prob";
  const startYmd = /^\d{4}-\d{2}-\d{2}$/.test(String(todayYmd || ""))
    ? String(todayYmd)
    : getTodayLondonYmd();
  const startMs = parseYmdUtcMs(startYmd);
  const endMs = startMs + 90 * MS_PER_DAY;

  const profile = {
    netPayDay: Number.isInteger(Number(paymentDayProfile?.netPayDay)) ? Number(paymentDayProfile.netPayDay) : DEFAULT_PAYMENT_DAY_PROFILE.netPayDay,
    payeNicDay: Number.isInteger(Number(paymentDayProfile?.payeNicDay)) ? Number(paymentDayProfile.payeNicDay) : DEFAULT_PAYMENT_DAY_PROFILE.payeNicDay,
    pensionDay: Number.isInteger(Number(paymentDayProfile?.pensionDay)) ? Number(paymentDayProfile.pensionDay) : DEFAULT_PAYMENT_DAY_PROFILE.pensionDay,
    vatDdDay: Number.isInteger(Number(paymentDayProfile?.vatDdDay)) ? Number(paymentDayProfile.vatDdDay) : DEFAULT_PAYMENT_DAY_PROFILE.vatDdDay,
    corpTaxDay: Number.isInteger(Number(paymentDayProfile?.corpTaxDay)) ? Number(paymentDayProfile.corpTaxDay) : DEFAULT_PAYMENT_DAY_PROFILE.corpTaxDay,
    dividendsDay: Number.isInteger(Number(paymentDayProfile?.dividendsDay)) ? Number(paymentDayProfile.dividendsDay) : DEFAULT_PAYMENT_DAY_PROFILE.dividendsDay,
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
    eventsByDay[dayIdx].push({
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
      rawLikelihoodPct: Number.isFinite(Number(evt.rawLikelihoodPct)) ? Number(evt.rawLikelihoodPct) : undefined,
      isPipeline: Boolean(evt.isPipeline),
      isPlaceholder: Boolean(evt.isPlaceholder),
    });
  };

  // 1) Exact-dated incoming invoices (Confirmed & weighted Pipeline)
  const jobsById = new Map();
  for (const j of jobs || []) {
    if (!j?.id) continue;
    jobsById.set(j.id, j);
  }
  const scheduledConfInflowByYm = new Map();
  const scheduledPipeInflowByYm = new Map();

  for (const inv of invoices || []) {
    if (!inv || !inv.job_id) continue;
    const statusLower = String(inv.status || "").trim().toLowerCase();
    if (statusLower === "paid" || statusLower === "void" || statusLower === "cancelled") continue;
    const j = jobsById.get(inv.job_id);
    if (!j) continue;
    const isPipe = String(j.tab_type || "").toLowerCase() === "pipeline";
    if (isPipe && String(j.copied_to_confirmed || "").trim().toLowerCase() === "yes") continue;
    const amt = Number(inv.amount) || 0;
    if (amt <= 0.01) continue;
    const frac = isPipe ? resolveRawLikelihoodFrac(j) : 1;
    const weight = isPipe ? resolvePipelineJobWeight(j, cleanBasis) : 1;
    if (weight <= 0) continue;
    const sendMs = parseYmdUtcMs(inv.send_date);
    if (!Number.isFinite(sendMs)) continue;
    const dtp = Number.isFinite(Number(inv.days_to_pay)) ? Math.max(0, Math.round(Number(inv.days_to_pay))) : defaultDaysToPay;
    const payMs = sendMs + dtp * MS_PER_DAY;
    if (payMs < startMs || payMs > endMs) continue;
    const payYmd = msToYmd(payMs);
    const payYm = payYmd.slice(0, 7);
    const vatMult = String(j.vat_applicable || "").trim().toLowerCase() === "yes" ? 1 + vatRate : 1;
    const gross = round2(amt * vatMult * weight);
    if (gross <= 0.01) continue;

    if (isPipe) {
      scheduledPipeInflowByYm.set(payYm, (scheduledPipeInflowByYm.get(payYm) || 0) + gross);
    } else {
      scheduledConfInflowByYm.set(payYm, (scheduledConfInflowByYm.get(payYm) || 0) + gross);
    }

    const pipeTag = isPipe
      ? isHighProbBasis
        ? ` (${Math.round(frac * 100)}% pipeline · 100% incl.)`
        : ` (${Math.round(weight * 100)}% pipeline)`
      : "";
    pushEvent(payYmd, "inflow", {
      id: `inv_${inv.id}`,
      label: `${j.customer_name || "Customer"}${j.job_name ? ` — ${j.job_name}` : ""}`,
      subLabel: `${inv.invoice_ref || "Planned invoice"}${pipeTag}`,
      amount: gross,
      category: isPipe ? "pipeline_in" : "confirmed_in",
      customerName: j.customer_name || "",
      jobName: j.job_name || "",
      invoiceRef: inv.invoice_ref || "",
      sendDateYmd: msToYmd(sendMs),
      assumedDaysToPay: dtp,
      rawLikelihoodPct: Math.round(frac * 100),
      isPipeline: isPipe,
      isPlaceholder: Boolean(inv.is_placeholder) || /^PLACE-/i.test(String(inv.invoice_ref || "")),
    });
  }

  // 2) Exact-dated direct-cost bills & contractor entries
  for (const exp of jobExpenses || []) {
    if (!exp || !exp.job_id) continue;
    const statusLower = String(exp.status || "").trim().toLowerCase();
    if (statusLower === "paid") continue;
    const amt = Number(exp.amount) || 0;
    if (amt <= 0.01) continue;
    const j = jobsById.get(exp.job_id);
    const isPipe = j ? String(j.tab_type || "").toLowerCase() === "pipeline" : false;
    const expWeight = isPipe ? resolvePipelineJobWeight(j, cleanBasis) : 1;
    if (expWeight <= 0) continue;
    const recMs = parseYmdUtcMs(exp.received_date);
    if (!Number.isFinite(recMs)) continue;
    const dtp = Number.isFinite(Number(exp.days_to_pay)) ? Math.max(0, Math.round(Number(exp.days_to_pay))) : defaultDaysToPay;
    const payMs = recMs + dtp * MS_PER_DAY;
    if (payMs < startMs || payMs > endMs) continue;
    const vatMult = String(exp.vat_applicable || "").trim().toLowerCase() === "yes" ? 1 + vatRate : 1;
    const grossOut = -round2(amt * vatMult * expWeight);
    if (Math.abs(grossOut) <= 0.01) continue;
    const frac = isPipe ? resolveRawLikelihoodFrac(j) : 1;
    const pipeSuffix = isPipe
      ? isHighProbBasis
        ? ` (${Math.round(frac * 100)}% pipeline · 100% incl.)`
        : ` (${Math.round(expWeight * 100)}% pipeline)`
      : "";
    pushEvent(msToYmd(payMs), "supplier_overhead", {
      id: `jexp_${exp.id}`,
      label: exp.description || j?.job_name || "Direct cost",
      subLabel: `${j?.customer_name ? `Direct cost (${j.customer_name})` : "Direct cost"}${pipeSuffix}`,
      amount: grossOut,
      category: "direct_cost",
      isPipeline: isPipe,
    });
  }

  const outgById = new Map();
  for (const it of outgoingItems || []) {
    if (it?.id) outgById.set(it.id, it);
  }
  for (const ce of contractorEntries || []) {
    if (!ce) continue;
    const statusLower = String(ce.status || "").trim().toLowerCase();
    if (statusLower === "paid") continue;
    const amt = Number(ce.amount) || 0;
    if (amt <= 0.01) continue;
    const payMs = parseYmdUtcMs(ce.payment_date || ce.received_date);
    if (!Number.isFinite(payMs) || payMs < startMs || payMs > endMs) continue;
    const parent = outgById.get(ce.outgoing_item_id);
    const vatMult = String(parent?.vat_applicable || "").trim().toLowerCase() === "yes" ? 1 + vatRate : 1;
    pushEvent(msToYmd(payMs), "supplier_overhead", {
      id: `con_${ce.id}`,
      label: parent?.name || ce.description || "Contractor",
      subLabel: "Contractor payment",
      amount: -round2(amt * vatMult),
      category: "contractor",
    });
  }

  // 3) Overheads with learned median payment day-of-month from bank_recon_items
  const learnedDays = learnOverheadPaymentDaysFromRecon(reconItems);
  let learnedOverheadDayCount = 0;
  for (const item of outgoingItems || []) {
    if (!item || String(item.section || "").toLowerCase() !== "expense") continue;
    if (item.is_hidden) continue;
    const name = String(item.name || "").trim();
    if (!name || /depreciation/i.test(name)) continue;
    const ymMap = item.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? item.monthly_ym_amounts : {};
    const vatMult = String(item.vat_applicable || "").trim().toLowerCase() === "yes" ? 1 + vatRate : 1;
    const learnedDay = learnedDays.get(normalizeMatchKey(name)) || null;
    if (learnedDay) learnedOverheadDayCount++;

    for (const ym of windowYms) {
      const rawAmt = ymMap[ym];
      const netAmt = Number(rawAmt);
      if (!Number.isFinite(netAmt) || netAmt <= 0.01) continue;
      const grossOut = -round2(netAmt * vatMult);
      if (learnedDay) {
        const ymd = clampDayInMonth(ym, learnedDay);
        pushEvent(ymd, "supplier_overhead", {
          id: `ovh_${item.id}_${ym}`,
          label: name,
          subLabel: `Overhead (typical day ${learnedDay})`,
          amount: grossOut,
          category: "overhead",
        });
      } else {
        // Distribute unprofiled overheads evenly across days 1, 8, 15, 22
        const qPart = round2(grossOut / 4);
        const rem = round2(grossOut - qPart * 3);
        const spreadDays = [1, 8, 15, 22];
        spreadDays.forEach((d, idx) => {
          pushEvent(clampDayInMonth(ym, d), "supplier_overhead", {
            id: `ovh_${item.id}_${ym}_${d}`,
            label: name,
            subLabel: "Overhead (spread)",
            amount: idx === 3 ? rem : qPart,
            category: "overhead",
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

  for (const ym of windowYms) {
    const m = seriesByYm.get(ym);
    if (!m) continue;
    const salTotal = round2((m.R8 || 0) + (m.R9 || 0));
    const divTotal = round2((m.R10 || 0) + (m.R11 || 0));
    if (isSeniorUser) {
      const combined = round2(salTotal + divTotal);
      if (Math.abs(combined) > 0.01) {
        pushEvent(clampDayInMonth(ym, profile.netPayDay), "payroll_tax", {
          id: `sal_combined_${ym}`,
          label: "Salaries outgoing",
          subLabel: `Monthly payroll (day ${profile.netPayDay})`,
          amount: combined,
          isSensitive: true,
          category: "salaries",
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
        });
      }
    }

    const vatTotal = round2((m.R21 || 0) + (m.R22 || 0));
    if (Math.abs(vatTotal) > 0.01) {
      pushEvent(clampDayInMonth(ym, profile.vatDdDay), "payroll_tax", {
        id: `vat_${ym}`,
        label: "VAT payment / receipt",
        subLabel: `Typical day ${profile.vatDdDay}`,
        amount: vatTotal,
        category: "vat",
      });
    }

    const ctTotal = round2((m.R19 || 0) + (m.R20 || 0));
    if (Math.abs(ctTotal) > 0.01) {
      pushEvent(clampDayInMonth(ym, profile.corpTaxDay), "payroll_tax", {
        id: `ct_${ym}`,
        label: "Corporation Tax",
        subLabel: `Typical day ${profile.corpTaxDay}`,
        amount: ctTotal,
        category: "corp_tax",
      });
    }
  }

  // 5) Composable cash adjustment items (dated by exact expectedDateYmd / dayOfMonth, falling back to day 15)
  for (const adj of cashAdjustmentItems || []) {
    if (!adj || adj.is_active === false) continue;
    const ym = String(adj.period_ym || "").trim();
    if (!windowYms.has(ym)) continue;
    const metaObj =
      adj.metadata && typeof adj.metadata === "object" && !Array.isArray(adj.metadata)
        ? adj.metadata
        : {};
    const rawMetaScope = String(metaObj.scenarioScope || "").trim().toLowerCase();
    const scope =
      rawMetaScope === "nb_only" || String(adj.pipeline_scope || "").trim().toLowerCase() === "nb_only"
        ? "nb_only"
        : String(adj.pipeline_scope || "both").trim().toLowerCase();
    if (scope === "nb_only" && !includeNb) continue;
    if (cleanBasis === "confirmed" && scope === "incl_only") continue;
    if (cleanBasis !== "confirmed" && scope === "excl_only") continue;
    const targetKey = String(adj.target_row_key || adj.category_key || "").trim();
    if (
      isSeniorUser &&
      (targetKey === "cashSalaries" ||
        targetKey === "cashDividends" ||
        targetKey === "salaries_outgoing" ||
        targetKey === "salaries_adjustment" ||
        targetKey === "dividends_outgoing" ||
        targetKey === "dividends_adjustment")
    ) {
      continue;
    }
    if (adj.effect_mode === "pin_total" || adj.effect_mode === "recon_pin") continue;
    const amt = Number(adj.amount) || 0;
    if (Math.abs(amt) <= 0.01) continue;
    let eventDateYmd = "";
    const metaDate = String(metaObj.expectedDateYmd || "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(metaDate) && metaDate.startsWith(`${ym}-`)) {
      eventDateYmd = clampDayInMonth(ym, Number(metaDate.slice(8, 10)));
    } else if (String(metaObj.dayOfMonth || "").trim().toLowerCase() === "last") {
      eventDateYmd = clampDayInMonth(ym, 31);
    } else if (
      metaObj.dayOfMonth !== undefined &&
      metaObj.dayOfMonth !== null &&
      Number.isInteger(Number(metaObj.dayOfMonth)) &&
      Number(metaObj.dayOfMonth) >= 1 &&
      Number(metaObj.dayOfMonth) <= 31
    ) {
      eventDateYmd = clampDayInMonth(ym, Number(metaObj.dayOfMonth));
    } else {
      eventDateYmd = clampDayInMonth(ym, 15);
    }
    pushEvent(eventDateYmd, "adjustment", {
      id: `adj_${adj.id}`,
      label: adj.title || "Cashflow adjustment",
      subLabel: `Adjustment (${formatPulseDateDmy(eventDateYmd)})`,
      amount: round2(amt),
      category: targetKey || "other",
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
          });
        });
      }
      if (Math.abs(nbVat) > 0.01) {
        pushEvent(clampDayInMonth(ym, profile.vatDdDay), "payroll_tax", {
          id: `nb_vat_${ym}`,
          label: "New business VAT settlement",
          subLabel: `Typical day ${profile.vatDdDay}`,
          amount: nbVat,
          category: "nb_vat",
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
 */
export async function buildClientWeeklyCashflow(
  supabase,
  { clientId, clientName = "", todayYmd = "", isSeniorUser = false } = {}
) {
  const cid = String(clientId || "").trim();
  if (!supabase || !cid) return null;

  const startYmd = /^\d{4}-\d{2}-\d{2}$/.test(String(todayYmd || ""))
    ? String(todayYmd)
    : getTodayLondonYmd();

  const [
    tki,
    bankBd,
    jobsRes,
    invsRes,
    jExpsRes,
    conEntRes,
    outgRes,
    adjItemsRes,
    seriesRes,
    reconRes,
    continuousSeries,
  ] = await Promise.all([
    loadTenantKeyInfo(cid, { supabase }).catch(() => null),
    clientName
      ? getClientCashBankBreakdowns(clientName).catch(() => null)
      : Promise.resolve(null),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("id, tab_type, customer_name, job_name, revenue, direct_costs, recharged_expenses, vat_applicable, start_date, end_date, no_end_date, likelihood_pct, copied_to_confirmed")
        .eq("client_id", cid)
        .in("tab_type", ["confirmed", "pipeline"])
        .order("id", { ascending: true })
    ).catch(() => ({ data: [] })),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("id, job_id, amount, invoice_ref, send_date, days_to_pay, status, is_placeholder")
        .eq("client_id", cid)
        .order("id", { ascending: true })
    ).catch(() => ({ data: [] })),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_expenses")
        .select("id, job_id, description, amount, vat_applicable, received_date, days_to_pay, status, is_placeholder")
        .eq("client_id", cid)
        .order("id", { ascending: true })
    ).catch(() => ({ data: [] })),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_contractor_entries")
        .select("id, outgoing_item_id, entry_type, period_ym, amount, status, received_date, payment_date, description, is_placeholder")
        .eq("client_id", cid)
        .order("id", { ascending: true })
    ).catch(() => ({ data: [] })),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_outgoing_items")
        .select("id, section, name, vat_applicable, is_hidden, monthly_ym_amounts")
        .eq("client_id", cid)
        .order("id", { ascending: true })
    ).catch(() => ({ data: [] })),
    fetchAllPagedRows(async (from, to) => {
      const withMeta = await supabase
        .from("pulse_cash_adjustment_items")
        .select("id, period_ym, target_row_key, pipeline_scope, effect_mode, amount, title, is_active, metadata")
        .eq("client_id", cid)
        .eq("is_active", true)
        .order("id", { ascending: true })
        .range(from, to);
      if (withMeta?.error && /metadata|42703|PGRST204|does not exist/i.test(String(withMeta.error.message || withMeta.error.code || ""))) {
        return await supabase
          .from("pulse_cash_adjustment_items")
          .select("id, period_ym, target_row_key, pipeline_scope, effect_mode, amount, title, is_active")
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
        .in("metric_key", ["R4", "R8", "R9", "R10", "R11", "R19", "R20", "R21", "R22", "R36"])
        .order("period_ym", { ascending: true })
    ).catch(() => ({ data: [] })),
    fetchAllPagedRows(() =>
      supabase
        .from("bank_recon_items")
        .select("id, month_key, item_type, is_reconciled, is_non_cash, txn_date, payee, category, out_amount, in_amount, net_amount")
        .eq("client_id", cid)
        .eq("is_reconciled", true)
        .order("id", { ascending: true })
    ).catch(() => ({ data: [] })),
    loadClientContinuousMetricSeries(supabase, { clientId: cid }).catch(() => null),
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

  const baseArgs = {
    todayYmd: startYmd,
    openingBalance,
    bankPotSummary: {
      latestPeriodYm: latestBdYm,
      ...potStats,
    },
    vatRate: Number.isFinite(Number(tki?.vat_rate)) ? Number(tki.vat_rate) : 0.2,
    defaultDaysToPay: Number.isFinite(Number(tki?.default_days_to_pay)) ? Number(tki.default_days_to_pay) : 30,
    paymentDayProfile: tki?.key_info_extra?.paymentDayProfile || {},
    jobs: jobsRes?.data || [],
    invoices: invsRes?.data || [],
    jobExpenses: jExpsRes?.data || [],
    contractorEntries: conEntRes?.data || [],
    outgoingItems: outgRes?.data || [],
    cashAdjustmentItems: adjItemsRes?.data || [],
    monthlyCashflowSeries: seriesRes?.data || [],
    nbCashSeries: continuousSeries?.nbCashSeries || null,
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
    jobs: baseArgs.jobs,
    invoices: baseArgs.invoices,
  });

  return {
    ...modelsByBasis.weighted,
    modelsByBasis,
    upcomingUnpaidInvoices,
  };
}
