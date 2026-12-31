/**
 * ============================================================================
 * RETAINER PERIOD PLACEHOLDER HEALER
 * ============================================================================
 * Restores missing automatic `PLACE-INV-...` / `PLACE-INV-QTR-...` placeholder
 * invoices onto active unbilled `pulse_retainer_periods` rows (e.g. if a legacy
 * pre-v3.223 Gap Audit sweep cleared child-row `PLACE-INV-...` slots).
 *
 * Strictly skips:
 *   - Periods that already have any invoice row (including `=AG...` £0 slots)
 *   - `paused` / `closed_pin` periods or paused rate tiers
 *   - Non-anchor periods of a multi-month `billing_group_key`, or groups where
 *     any period already has an invoice
 *   - Periods past `effectiveEndYmVal` or resolving to <= £0.005
 * ============================================================================
 */

import {
  buildRetainerPeriodPlaceholderInvoice,
  classifyInvoiceEntityTier,
} from "../domain/jobItemsDomainService.js";
import {
  parseSheetDate,
  resolveFixedRetainerPeriodTargetRevenue,
  stripCurrency,
  toSheetDateFormat,
} from "../../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/utils/retainerPeriodPlaceholderHealer.js must never run in browser code."
  );
}

function round2_(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function parseMoney_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const s = String(stripCurrency(v) ?? "").trim();
  if (!s) return 0;
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function resolvePeriodRowOffset_(period) {
  const metaOff = Number(period?.metadata?.sourceRowOffset);
  return Number.isInteger(metaOff) && metaOff >= 1
    ? metaOff
    : Math.max(1, (Number(period?.period_index) || 0) + 1);
}

function resolveTierForYm_(rateTiers, ym) {
  if (!Array.isArray(rateTiers) || rateTiers.length === 0 || !ym) return null;
  const matches = rateTiers
    .filter((t) => {
      const fromYm = String(t?.effective_from_ym || "").trim();
      const toYm = String(t?.effective_to_ym || "").trim();
      return (!fromYm || ym >= fromYm) && (!toYm || ym <= toYm);
    })
    .sort((a, b) =>
      String(b?.effective_from_ym || "").localeCompare(String(a?.effective_from_ym || ""))
    );
  return matches[0] || null;
}

function buildScheduledSendDate_({ period, periodYm, isUnifiedAnchor, timingMonthAdjust, sendDay }) {
  const safeDay = Math.min(31, Math.max(1, parseInt(String(sendDay || 28), 10) || 28));
  const ymMatch = /^(\d{4})-(\d{2})$/.exec(String(periodYm || "").trim());
  if (ymMatch) {
    const yr = parseInt(ymMatch[1], 10);
    const mo0 = parseInt(ymMatch[2], 10) - 1 - (isUnifiedAnchor ? 0 : Number(timingMonthAdjust) || 0);
    const targetFirst = new Date(yr, mo0, 1);
    const maxDay = new Date(targetFirst.getFullYear(), targetFirst.getMonth() + 1, 0).getDate();
    return toSheetDateFormat(new Date(targetFirst.getFullYear(), targetFirst.getMonth(), Math.min(safeDay, maxDay)));
  }
  const startDt = period?.start_date ? parseSheetDate(period.start_date) : null;
  if (startDt instanceof Date && !Number.isNaN(startDt.getTime())) {
    const maxDay = new Date(startDt.getFullYear(), startDt.getMonth() + 1, 0).getDate();
    return toSheetDateFormat(new Date(startDt.getFullYear(), startDt.getMonth(), Math.min(safeDay, maxDay)));
  }
  return "";
}

/**
 * Restores missing automatic placeholder invoices onto active unbilled retainer periods.
 * Does NOT mutate `periods` or `existingInvoices`.
 */
export function healMissingRetainerPeriodPlaceholders({
  clientId = null,
  clientName = "",
  job = /** @type {any} */ ({}),
  periods = [],
  existingInvoices = [],
  rateTiers = [],
  intervalMonths = 1,
  sendDay = 28,
  defaultDaysToPay = 30,
  effectiveEndYmVal = 2050 * 12 + 11,
  timingMonthAdjust = 0,
} = {}) {
  if (!Array.isArray(periods) || periods.length === 0) return [];

  const sortedPeriods = [...periods].sort(
    (a, b) => (Number(a?.period_index) || 0) - (Number(b?.period_index) || 0)
  );
  const isUnifiedAnchor = sortedPeriods.some((p) => p?.metadata?.unifiedPeriodAnchor === true);

  const invoicedPeriodIds = new Set();
  const invoicedOffsets = new Set();
  for (const inv of existingInvoices || []) {
    if (!inv) continue;
    const cls = classifyInvoiceEntityTier(inv, true);
    const hasCustomFormula0 = Boolean(
      typeof inv?.custom_formulas?.["0"] === "string" && inv.custom_formulas["0"].trim()
    );
    const isPresent =
      !cls.isEmpty ||
      Math.abs(parseMoney_(inv.amount)) > 0.005 ||
      Boolean(String(inv.invoice_ref || "").trim()) ||
      Boolean(String(inv.status || "").trim()) ||
      hasCustomFormula0;
    if (!isPresent) continue;
    if (inv.retainer_period_id) invoicedPeriodIds.add(inv.retainer_period_id);
    const ro = Number(inv.row_offset);
    if (Number.isInteger(ro) && ro >= 1) invoicedOffsets.add(ro);
  }

  const anchorPeriodIdByBg = new Map();
  const countByBg = new Map();
  const hasInvByBg = new Map();
  for (const p of sortedPeriods) {
    const bgKey = String(p?.billing_group_key || "").trim();
    if (!bgKey) continue;
    if (!anchorPeriodIdByBg.has(bgKey)) anchorPeriodIdByBg.set(bgKey, p.id);
    countByBg.set(bgKey, (countByBg.get(bgKey) || 0) + 1);
    const rowOff = resolvePeriodRowOffset_(p);
    if (invoicedPeriodIds.has(p.id) || invoicedOffsets.has(rowOff)) {
      hasInvByBg.set(bgKey, true);
    }
  }

  const created = [];
  for (const period of sortedPeriods) {
    if (!period) continue;
    const rowOff = resolvePeriodRowOffset_(period);
    if (invoicedPeriodIds.has(period.id) || invoicedOffsets.has(rowOff)) continue;

    const pStatus = String(period.period_status || "").trim().toLowerCase();
    if (pStatus === "paused" || pStatus === "closed_pin") continue;

    const bgKey = String(period.billing_group_key || "").trim();
    if (bgKey) {
      if (hasInvByBg.get(bgKey) || anchorPeriodIdByBg.get(bgKey) !== period.id) continue;
    }

    const periodYm = String(period.period_ym || "").trim();
    const ymMatch = /^(\d{4})-(\d{2})$/.exec(periodYm);
    if (ymMatch) {
      const ymVal = parseInt(ymMatch[1], 10) * 12 + (parseInt(ymMatch[2], 10) - 1);
      if (ymVal + (isUnifiedAnchor ? 0 : Number(timingMonthAdjust) || 0) > effectiveEndYmVal) {
        continue;
      }
    }

    const activeTier = isUnifiedAnchor && periodYm ? resolveTierForYm_(rateTiers, periodYm) : null;
    if (String(activeTier?.tier_status || "").trim().toLowerCase() === "paused") continue;

    const effInterval = activeTier
      ? Math.max(1, Number(activeTier.billing_interval_months) || Number(intervalMonths) || 1)
      : Math.max(1, Number(intervalMonths) || 1);
    const baseMonthly = activeTier
      ? Number(activeTier.monthly_revenue) || 0
      : parseMoney_(job?.revenue);
    const revTarget = resolveFixedRetainerPeriodTargetRevenue({
      baseMonthlyRevenue: baseMonthly,
      rowInterval: isUnifiedAnchor ? 1 : effInterval,
      period,
      jobExtraFields: job?.extra_fields,
      periodIndex: Number(period.period_index) || 0,
      rowOffset: rowOff,
      periodYm,
    });
    const groupMult = isUnifiedAnchor
      ? bgKey
        ? Math.max(1, countByBg.get(bgKey) || effInterval)
        : effInterval
      : 1;
    const invAmt = isUnifiedAnchor
      ? round2_((revTarget.isOverridden ? revTarget.targetRevenue : baseMonthly) * groupMult)
      : round2_(revTarget.targetRevenue);
    if (invAmt <= 0.005) continue;

    const effSendDay = Number(activeTier?.invoice_send_day || sendDay) || 28;
    const sendDateStr = buildScheduledSendDate_({
      period,
      periodYm,
      isUnifiedAnchor,
      timingMonthAdjust,
      sendDay: effSendDay,
    });
    const inv = buildRetainerPeriodPlaceholderInvoice({
      clientId: clientId || job?.client_id || null,
      clientName: clientName || job?.client_name || "",
      job,
      period,
      previousSendDate: sendDateStr,
      defaultDaysToPay,
      slotOrder: Number(period.period_index) || 0,
      amount: invAmt,
      intervalMonths: effInterval,
    });
    created.push(inv);
    invoicedPeriodIds.add(period.id);
    invoicedOffsets.add(rowOff);
    if (bgKey) hasInvByBg.set(bgKey, true);
  }

  return created;
}
