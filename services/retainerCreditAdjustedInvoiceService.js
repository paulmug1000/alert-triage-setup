/**
 * ============================================================================
 * CREDIT-ADJUSTED RETAINER INVOICE APPLICATION & INFO ALERT SERVICE
 * ============================================================================
 * Re-exports pure line matcher helpers and handles repo-level period revenue
 * overrides, `field_notes._creditAdjustedRetainerMatch` stamping, post-commit
 * carve-outs/alert upserts, and the proactive sweep check.
 *
 * Strictly server-only (`typeof window !== "undefined"` throws).
 * Zero `sheetsClient` / `googleapis` imports.
 * ============================================================================
 */

import {
  checkFixedRetainerInPlaceRevenueAlignment,
  formatVariableRetainerTag,
  isPlaceholderInvoice,
  normalizePeriodRevenueOverridesMap,
  parseVariableRetainerTag,
} from "../utils/helpers.js";
import { parseMoney } from "../utils/formatMoney.js";
import { parseInvoiceDateToYmd } from "../utils/portalInvoicesHelpers.js";
import { withDeferredClientCommit } from "./deferredCommitAndRecalcCoordinator.js";
import {
  partitionCreditAdjustedInvoiceLines_,
  findCreditAdjustedRetainerSlot_,
} from "./utils/retainerCreditAdjustedMatcher.js";
import { upsertImmediateProactivePulseAlert } from "./relationalAlertsService.js";
import { updateFixedRetainerPeriodRevenueDirect } from "./relationalVariableRetainersService.js";
import { getProactiveEntitiesFromBundle } from "./proactiveEntityChecks.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/retainerCreditAdjustedInvoiceService.js must never run in browser code."
  );
}

export { partitionCreditAdjustedInvoiceLines_, findCreditAdjustedRetainerSlot_ };

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const CREDIT_ALERT_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function formatPeriodLabelFromYm_(ymStr) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ymStr || "").trim());
  if (!m) return "";
  const yr = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10) - 1;
  if (mo < 0 || mo > 11 || !Number.isFinite(yr)) return "";
  return `${MONTHS_SHORT[mo]} ${yr}`;
}

function parseDateSafe_(raw) {
  if (!raw && raw !== 0) return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  const ymd = parseInvoiceDateToYmd(raw);
  if (ymd) {
    const [y, m, d] = ymd.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const s = String(raw).trim();
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function deriveYmFromDate_(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function addMonthsToYm_(ymStr, delta) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ymStr || "").trim());
  if (!m) return "";
  const total = parseInt(m[1], 10) * 12 + (parseInt(m[2], 10) - 1) + (Number(delta) || 0);
  const yr = Math.floor(total / 12);
  const mo = ((total % 12) + 12) % 12;
  return `${yr}-${String(mo + 1).padStart(2, "0")}`;
}

/**
 * Builds the canonical informational `retainer_credit_adjusted_invoice` alert object.
 */
export function buildCreditAdjustedRetainerAlertItem_({
  clientName = "",
  job = null,
  inv = null,
  meta = null,
} = {}) {
  if (!job || !meta) return null;
  const endClientName = String(job.customerName ?? job.customer_name ?? "").trim();
  const jobName = String(job.jobName ?? job.job_name ?? "").trim();
  const projectCode = String(job.projectCode ?? job.project_code ?? "").trim();
  const invoiceRef = String(meta.invoiceRef || inv?.invoiceRef || inv?.invoice_ref || "").trim();
  const sentDate = String(meta.sentDate || inv?.sendDateRaw || inv?.send_date || "").trim();
  const invoiceStatus = String(meta.invoiceStatus || inv?.status || "Sent").trim();
  const periodYm = String(meta.periodYm || "").trim();
  const periodLabel = String(meta.periodLabel || formatPeriodLabelFromYm_(periodYm)).trim();
  const standardFee = round2_(meta.standardFee);
  const creditAmount = round2_(meta.creditAmount);
  const netInvoiceAmount = round2_(meta.netInvoiceAmount);
  const netFeeAmount = round2_(meta.netFeeAmount !== undefined ? meta.netFeeAmount : netInvoiceAmount);
  const creditLineDescriptions = Array.isArray(meta.creditLineDescriptions)
    ? meta.creditLineDescriptions.filter(Boolean).slice(0, 10)
    : [];
  const periodRevenueAdjusted = meta.periodRevenueAdjusted !== false;
  const isVariableRetainer = Boolean(meta.isVariableRetainer);
  const jobUuid = job.id || "";
  const jobInvoiceId = inv?.id || "";
  const confirmedRow = job.baseRow ?? job.sheet_row_num ?? null;

  const heading = periodLabel
    ? `Retainer invoice #${invoiceRef} matched with credit adjustment (${periodLabel})`
    : `Retainer invoice #${invoiceRef} matched with credit adjustment`;
  const creditDescText = creditLineDescriptions.length > 0 ? ` (${creditLineDescriptions.join("; ")})` : "";
  const ongoingNote = periodRevenueAdjusted
    ? `and that period's expected revenue was adjusted to £${netFeeAmount.toFixed(2)} while ongoing periods remain at £${standardFee.toFixed(2)}.`
    : `for review.`;
  const detail = `Invoice #${invoiceRef} (£${netInvoiceAmount.toFixed(2)}${sentDate ? `, sent ${sentDate}` : ""}) for ${endClientName} — ${jobName} included standard retainer fee £${standardFee.toFixed(2)} less credit adjustment -£${Math.abs(creditAmount).toFixed(2)}${creditDescText}. It was automatically matched${periodLabel ? ` to ${periodLabel}` : ""} ${ongoingNote}`;
  const alertKey = `retainer_credit_adjusted_invoice|${clientName}|${endClientName}|${jobName}|${invoiceRef}`;

  const payloadFields = {
    endClientName,
    jobName,
    projectCode,
    confirmedRow,
    ...(jobUuid ? { jobUuid } : {}),
    ...(jobInvoiceId ? { jobInvoiceId } : {}),
    invoiceRef,
    sentDate,
    invoiceStatus,
    periodYm,
    periodLabel,
    standardFee: standardFee.toFixed(2),
    creditAmount: creditAmount.toFixed(2),
    netInvoiceAmount: netInvoiceAmount.toFixed(2),
    netFeeAmount: netFeeAmount.toFixed(2),
    creditLineDescriptions,
    periodRevenueAdjusted,
    isVariableRetainer,
    detectedAt: String(meta.detectedAt || ""),
    jobType: "Retainer",
    isRetainer: true,
  };

  return {
    alertType: "retainer_credit_adjusted_invoice",
    severity: "info",
    alertKey,
    legacyAlertKey: alertKey,
    heading,
    title: heading,
    detail,
    clientName,
    timestamp: String(meta.detectedAt || ""),
    ...payloadFields,
    metadata: {
      jobClient: endClientName,
      ...payloadFields,
    },
  };
}

/**
 * Applies single-period revenue override + stamps `field_notes._creditAdjustedRetainerMatch`
 * on the repo when an invoice matches via `RetainerCreditAdjusted`.
 */
export function applyCreditAdjustedRetainerMatchOnRepo_(
  repo,
  {
    job,
    rowOffset = 0,
    inv = null,
    creditAdjustedMeta = null,
    canonicalRef = "",
    sentStr = "",
    srcStatus = "",
    nowDate = new Date(),
  }
) {
  if (!repo || !job || !inv) return { alertItem: null, logLine: "", postCommitCarveOut: null };

  const rawTag = String(job.uneven_split ?? job.raw_scalars?.["30"] ?? "").trim();
  const varTag = rawTag.startsWith("[VarRetainer]") ? parseVariableRetainerTag(rawTag) : null;
  const isVarRet = Boolean(varTag || creditAdjustedMeta?.isVariableRetainer);
  const netFeeAmt = round2_(
    creditAdjustedMeta?.netFeeAmount !== undefined
      ? creditAdjustedMeta.netFeeAmount
      : Math.max(0, (Number(inv.amount) || 0) - (Number(inv.of_which_recharged) || 0))
  );
  const standardFee = round2_(
    creditAdjustedMeta?.standardRetainerFee > 0 ? creditAdjustedMeta.standardRetainerFee : parseMoney(job.revenue)
  );
  const creditAmt = round2_(creditAdjustedMeta?.creditAmount || 0);
  const creditDescs = Array.isArray(creditAdjustedMeta?.creditLineDescriptions)
    ? creditAdjustedMeta.creditLineDescriptions.slice(0, 10)
    : [];

  let periodYm = "";
  let periodIndex = Math.max(0, (Number(rowOffset) || 1) - 1);
  let matchedPeriod = null;
  let periodRevenueAdjusted = false;
  let postCommitCarveOut = null;

  if (isVarRet) {
    periodYm = String(job.retainer_period_ym || "").trim() || deriveYmFromDate_(parseDateSafe_(job.start_date));
    const hasRevFormula = Boolean(String(job.field_formulas?.revenue || job.custom_formulas?.["32"] || "").trim());
    if (!hasRevFormula && netFeeAmt >= 0) {
      job.revenue = netFeeAmt;
      const nextTag = formatVariableRetainerTag({
        ...(varTag || {}),
        seriesName: varTag?.seriesName || job.job_name || "",
        baseRev: varTag?.baseRev > 0 ? varTag.baseRev : standardFee,
        baseDC: varTag?.baseDC ?? parseMoney(job.direct_costs),
        overrideRev: true,
      });
      job.uneven_split = nextTag;
      repo.syncJobRawScalars(job, { revenue: job.revenue, uneven_split: nextTag });
      repo.upsertJob("Confirmed", job);
      periodRevenueAdjusted = true;
    }
  } else if (rowOffset >= 1) {
    const periods = [...(repo.getPeriodsForJob(job.id) || [])].sort(
      (a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0)
    );
    matchedPeriod =
      periods.find((p) => inv.retainer_period_id && p.id === inv.retainer_period_id) ||
      periods.find((p) => Number(p?.metadata?.sourceRowOffset) === rowOffset) ||
      periods.find((p) => Number(p.period_index) === rowOffset - 1) ||
      null;
    if (matchedPeriod) {
      periodIndex = Number(matchedPeriod.period_index);
      periodYm = String(matchedPeriod.period_ym || "").trim();
    }
    if (!periodYm) {
      const startD = parseDateSafe_(job.start_date);
      const startYm = deriveYmFromDate_(startD);
      if (startYm) periodYm = addMonthsToYm_(startYm, rowOffset - 1);
    }

    const baseMonthlyRev = round2_(parseMoney(job.revenue));
    const jobInvs = repo.getInvoicesForJob(job.id) || [];
    const bgCountMap = new Map();
    for (const p of periods) {
      const bgKey = String(p?.billing_group_key || "").trim();
      if (bgKey) bgCountMap.set(bgKey, (bgCountMap.get(bgKey) || 0) + 1);
    }
    const allIndices = new Set(periods.map((p) => Number(p.period_index)));
    allIndices.add(periodIndex);
    const candidateEntries = [...allIndices]
      .sort((a, b) => a - b)
      .map((pIdx) => {
        const pRow = periods.find((p) => Number(p.period_index) === pIdx);
        const bgKey = String(pRow?.billing_group_key || "").trim();
        const rowInterval = bgKey ? Math.max(1, bgCountMap.get(bgKey) || 1) : 1;
        if (pIdx === periodIndex) return { netFee: netFeeAmt, rowInterval };
        const pOff = Number(pRow?.metadata?.sourceRowOffset) || pIdx + 1;
        const pSlot0 = jobInvs.find((i) => Number(i.row_offset) === pOff && Number(i.slot_index) === 0);
        const fee = pSlot0
          ? Math.max(0, round2_((Number(pSlot0.amount) || 0) - (Number(pSlot0.of_which_recharged) || 0)))
          : round2_(baseMonthlyRev * rowInterval);
        return { netFee: fee, rowInterval };
      });
    const alignment = checkFixedRetainerInPlaceRevenueAlignment({
      baseMonthlyRevenue: baseMonthlyRev,
      periodEntries: candidateEntries,
    });

    if (alignment.aligned) {
      const nextExtra = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};
      const nextOverrides = normalizePeriodRevenueOverridesMap(nextExtra._periodRevenueOverrides);
      nextOverrides[String(periodIndex)] = {
        amount: netFeeAmt,
        ym: periodYm,
        rowOffset,
      };
      nextExtra._periodRevenueOverrides = nextOverrides;
      job.extra_fields = nextExtra;
      repo.upsertJob("Confirmed", job);
      if (matchedPeriod) {
        matchedPeriod.revenue = netFeeAmt;
        matchedPeriod.metadata = {
          ...(matchedPeriod.metadata && typeof matchedPeriod.metadata === "object" ? matchedPeriod.metadata : {}),
          revenueOverridden: true,
        };
        repo.upsertPeriod(matchedPeriod);
      }
      periodRevenueAdjusted = true;
    } else if (periodYm) {
      postCommitCarveOut = {
        jobUuid: job.id,
        retainerPeriodId: matchedPeriod?.id || null,
        periodIndex,
        rowOffset,
        periodYm,
        newPeriodRevenue: netFeeAmt,
      };
      periodRevenueAdjusted = true;
    }
  }

  const periodLabel = formatPeriodLabelFromYm_(periodYm);
  const meta = {
    detectedAt: nowDate.toISOString(),
    invoiceRef: canonicalRef,
    sentDate: sentStr,
    invoiceStatus: srcStatus || "Sent",
    standardFee,
    creditAmount: creditAmt,
    netInvoiceAmount: round2_(Number(inv.amount) || 0),
    netFeeAmount: netFeeAmt,
    creditLineDescriptions: creditDescs,
    periodYm,
    periodLabel,
    rowOffset,
    isVariableRetainer: isVarRet,
    periodRevenueAdjusted,
  };
  if (!inv.field_notes || typeof inv.field_notes !== "object") inv.field_notes = {};
  inv.field_notes._creditAdjustedRetainerMatch = meta;
  repo.upsertInvoice(inv);

  const alertItem = buildCreditAdjustedRetainerAlertItem_({
    clientName: repo.clientName || "",
    job,
    inv,
    meta,
  });
  const logLine = `[Confirmed] Matched Credit-Adjusted Retainer Invoice ${canonicalRef}: ${job.customer_name} | ${job.job_name}${periodLabel ? ` (${periodLabel})` : ""} — standard £${standardFee.toFixed(2)}, credit -£${Math.abs(creditAmt).toFixed(2)}, net £${netFeeAmt.toFixed(2)}`;
  return { alertItem, logLine, postCommitCarveOut };
}

/**
 * Post-commit hook for credit-adjusted retainer matches: runs any rare
 * non-aligned carve-out and immediately upserts the info alert into `pulse_alerts`.
 */
export async function finalizeCreditAdjustedRetainerMatchesPostCommit_({
  ctx = null,
  creditAdjustedAlerts = [],
  creditAdjustedCarveOuts = [],
  dryRun = false,
} = {}) {
  if (dryRun || !ctx?.clientId) return;
  await withDeferredClientCommit(ctx, async () => {
    for (const co of creditAdjustedCarveOuts || []) {
      await updateFixedRetainerPeriodRevenueDirect({
        clientId: ctx.clientId,
        clientSheetId: ctx.clientSheetId || "",
        masterSheetId: ctx.masterSheetId || "",
        clientName: ctx.clientName || "",
        tabName: "Confirmed",
        jobUuid: co.jobUuid,
        retainerPeriodId: co.retainerPeriodId,
        periodIndex: co.periodIndex,
        rowOffset: co.rowOffset,
        periodYm: co.periodYm,
        newPeriodRevenue: co.newPeriodRevenue,
        resetToBase: false,
        allowPlacedPeriod: true,
        isSysAdmin: true,
        userEmail: "automation",
      }).catch((err) => {
        console.warn("[RetainerCreditAdjusted] Post-commit carve-out warning:", err?.message || err);
      });
    }
    for (const alert of creditAdjustedAlerts || []) {
      if (!alert) continue;
      await upsertImmediateProactivePulseAlert({
        clientId: ctx.clientId,
        clientName: ctx.clientName || "",
        alert,
      }).catch((err) => {
        console.warn("[RetainerCreditAdjusted] Immediate alert upsert warning:", err?.message || err);
      });
    }
  });
}

/**
 * Proactive entity check emitting `retainer_credit_adjusted_invoice` info alerts
 * for active invoices stamped with `field_notes._creditAdjustedRetainerMatch`
 * within the past 90 days.
 */
export function checkCreditAdjustedRetainerInvoicesFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const { confirmedJobs } = getProactiveEntitiesFromBundle(sharedData?.relationalBundle);
    if (!Array.isArray(confirmedJobs) || confirmedJobs.length === 0) return alerts;
    const nowMs = sharedData?.now instanceof Date ? sharedData.now.getTime() : Date.now();

    for (const job of confirmedJobs) {
      for (const inv of job.allInvoices || []) {
        const meta = inv?.fieldNotes?._creditAdjustedRetainerMatch;
        if (!meta || typeof meta !== "object") continue;
        if (!inv.invoiceRef || isPlaceholderInvoice(inv.invoiceRef)) continue;
        if (
          meta.invoiceRef &&
          String(inv.invoiceRef).trim().toLowerCase() !== String(meta.invoiceRef).trim().toLowerCase()
        ) {
          continue;
        }
        const detectedMs = meta.detectedAt ? Date.parse(meta.detectedAt) : NaN;
        if (Number.isFinite(detectedMs) && nowMs - detectedMs > CREDIT_ALERT_MAX_AGE_MS) continue;
        const item = buildCreditAdjustedRetainerAlertItem_({ clientName, job, inv, meta });
        if (item) alerts.push(item);
      }
    }
  } catch (err) {
    console.warn("[RetainerCreditAdjusted] Proactive check warning:", err?.message || err);
  }
  return alerts;
}
