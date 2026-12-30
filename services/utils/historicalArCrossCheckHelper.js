/**
 * ============================================================================
 * HISTORICAL AR CROSS-CHECK CREDIT-NOTE ALLOCATION HELPER
 * (`services/utils/historicalArCrossCheckHelper.js`)
 * ============================================================================
 * Computes month-end Trade Debtors (AR) from `accounting_invoices` with exact
 * credit-note allocation and cash-refund timing so:
 *   1. Settled credit-note allocations before `monthEndIso` still reduce the
 *      target invoice balance (instead of disappearing when the CN row is
 *      skipped as `paidIso <= monthEndIso`).
 *   2. Post-`monthEndIso` credit-note allocations do NOT retroactively reduce
 *      a target invoice balance at prior month-end (and an already-issued CN
 *      remains an open negative credit until its allocation/refund date).
 *   3. Partially-allocated credit notes preserve `-remainingCredit` even when
 *      `fully_paid_date` is populated with the latest partial allocation date.
 *   4. Cash refunds (`hasCashRefund: true`) settle the CN on `refundPaymentDates`
 *      rather than on `issue_date`.
 *   5. QuickBooks FX multiplies by `currency_rate`; Xero/FreeAgent/Sage divide.
 * ============================================================================
 */

import { extractCreditNoteMetaFromInvoiceRow } from "../phase12SchemaStatus.js";
import { parseMoney } from "../../utils/formatMoney.js";

const EXCLUDED_AR_STATUSES = new Set(["DRAFT", "DELETED", "VOIDED", "SUBMITTED"]);

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function toNum_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (v === null || v === undefined || v === "") return 0;
  const n = parseMoney(v);
  return Number.isFinite(n) ? n : 0;
}

function parseToIsoDate_(raw) {
  if (!raw) return null;
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return `${raw.getFullYear()}-${String(raw.getMonth() + 1).padStart(2, "0")}-${String(raw.getDate()).padStart(2, "0")}`;
  }
  const s = String(raw).trim();
  if (!s) return null;
  const isoMatch = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch) return isoMatch[1];
  const msMatch = s.match(/\/Date\((\d+)/);
  if (msMatch) {
    const d = new Date(parseInt(msMatch[1], 10));
    if (!Number.isNaN(d.getTime())) {
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
    }
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, "0")}-${String(parsed.getDate()).padStart(2, "0")}`;
  }
  return null;
}

function normRefKey_(raw) {
  const s = String(raw || "").replace(/^['#]+/, "").trim().toLowerCase();
  return s;
}

function convertAmtToHome_(rawAmt, ai, isQbTool = false, overrideRate = null) {
  const rateRaw = overrideRate !== null && overrideRate !== undefined && overrideRate !== ""
    ? parseFloat(overrideRate)
    : parseFloat(ai?.currency_rate);
  const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
  const amt = toNum_(rawAmt);
  return round2_(isQbTool ? amt * rate : amt / rate);
}

function isCreditNoteRow_(ai, meta) {
  const typeUpper = String(ai?.invoice_type || "").trim().toUpperCase();
  return Boolean(
    typeUpper === "ACCRECCREDIT" ||
    typeUpper === "CREDITMEMO" ||
    meta?.isCreditNote ||
    toNum_(ai?.sub_total) < -0.004 ||
    toNum_(ai?.total) < -0.004
  );
}

function parseMetaForAr_(ai) {
  const meta = extractCreditNoteMetaFromInvoiceRow(ai) || {};
  const isCreditNote = isCreditNoteRow_(ai, meta);
  return { meta, isCreditNote };
}

function addToMap_(map, key, delta) {
  if (!key || !Number.isFinite(delta) || Math.abs(delta) < 0.0001) return;
  map.set(key, round2_((map.get(key) || 0) + delta));
}

/**
 * Computes estimated historical Trade Debtors (AR) in home currency as of `monthEndIso` (`YYYY-MM-DD`).
 *
 * @param {Array<any>} acctInvoices
 * @param {string} monthEndIso
 * @param {{ isQbTool?: boolean }} [options]
 * @returns {number}
 */
export function computeHistoricalArAsOfMonthEnd(acctInvoices, monthEndIso, { isQbTool = false } = {}) {
  if (!Array.isArray(acctInvoices) || acctInvoices.length === 0 || !monthEndIso) {
    return 0;
  }

  const positiveInvoices = [];
  const creditNotes = [];
  const invByIdKey = new Map();
  const invByNumKey = new Map();

  for (let i = 0; i < acctInvoices.length; i++) {
    const ai = acctInvoices[i];
    if (!ai) continue;
    const st = String(ai.status || "").trim().toUpperCase();
    if (EXCLUDED_AR_STATUSES.has(st)) continue;
    const { meta, isCreditNote } = parseMetaForAr_(ai);
    const invKey = String(ai.id || ai.external_id || ai.invoice_number || `row_${i}`);
    if (isCreditNote) {
      creditNotes.push({ ai, meta, invKey });
    } else {
      const totHome = Math.abs(convertAmtToHome_(toNum_(ai.total), ai, isQbTool));
      const rec = { ai, meta, invKey, totHome };
      positiveInvoices.push(rec);
      const extKey = normRefKey_(ai.external_id);
      if (extKey && !invByIdKey.has(extKey)) invByIdKey.set(extKey, rec);
      const numKey = normRefKey_(ai.invoice_number);
      if (numKey && !invByNumKey.has(numKey)) invByNumKey.set(numKey, rec);
    }
  }

  const creditAppliedByMonthEndHome = new Map();
  const creditAppliedAfterMonthEndHome = new Map();
  let pulseArEstimated = 0;

  // 1. Attribute credit-note allocations and compute open credit-note AR balances as of monthEndIso
  for (const { ai: cn, meta } of creditNotes) {
    const cnAbsTotalNative = Math.abs(toNum_(cn.total));
    if (cnAbsTotalNative <= 0.005) continue;

    const hasMetaRem = meta?.remainingCredit !== undefined && meta?.remainingCredit !== null && meta?.remainingCredit !== "" && Number.isFinite(Number(meta.remainingCredit));
    let remCreditNative;
    if (hasMetaRem) {
      remCreditNative = Math.max(0, Number(meta.remainingCredit));
    } else if (Math.abs(toNum_(cn.amount_due)) > 0.005) {
      remCreditNative = Math.abs(toNum_(cn.amount_due));
    } else {
      remCreditNative = 0;
    }
    remCreditNative = Math.min(cnAbsTotalNative, remCreditNative);
    const settledCnNative = Math.max(0, round2_(cnAbsTotalNative - remCreditNative));

    const hasCashRefund = Boolean(meta?.hasCashRefund);
    const refundDates = (Array.isArray(meta?.refundPaymentDates) ? meta.refundPaymentDates : [])
      .map(parseToIsoDate_)
      .filter(Boolean)
      .sort();
    const allocIds = Array.isArray(meta?.allocatedInvoiceIds) ? meta.allocatedInvoiceIds : [];
    const allocNos = Array.isArray(meta?.allocatedInvoiceNumbers) ? meta.allocatedInvoiceNumbers : [];
    const hasInvoiceAllocLinks = allocIds.length > 0 || allocNos.length > 0;
    const allocDates = (Array.isArray(meta?.allocationDates) ? meta.allocationDates : [])
      .map(parseToIsoDate_)
      .filter(Boolean)
      .sort();

    const cnIssueIso = parseToIsoDate_(cn.issue_date);
    const cnPaidIso = parseToIsoDate_(cn.fully_paid_date);
    const allocDateIso = allocDates.length > 0 ? allocDates[allocDates.length - 1] : (cnPaidIso || cnIssueIso);
    const refundDateIso = refundDates.length > 0 ? refundDates[refundDates.length - 1] : (cnPaidIso || cnIssueIso);

    const cnPayList = Array.isArray(cn.payments) ? cn.payments : [];
    let cashRefundNative = 0;
    let invAllocatedNative = 0;
    if (hasCashRefund && !hasInvoiceAllocLinks) {
      cashRefundNative = settledCnNative;
      invAllocatedNative = 0;
    } else if (!hasCashRefund) {
      cashRefundNative = 0;
      invAllocatedNative = settledCnNative;
    } else {
      const datedRefundSum = cnPayList.reduce((s, p) => s + Math.abs(toNum_(p?.amount ?? p?.Amount)), 0);
      cashRefundNative = datedRefundSum > 0.005 ? Math.min(settledCnNative, round2_(datedRefundSum)) : settledCnNative;
      invAllocatedNative = Math.max(0, round2_(settledCnNative - cashRefundNative));
    }

    const invAllocatedHome = Math.abs(convertAmtToHome_(invAllocatedNative, cn, isQbTool));
    const cashRefundHome = Math.abs(convertAmtToHome_(cashRefundNative, cn, isQbTool));
    const remCreditHome = Math.abs(convertAmtToHome_(remCreditNative, cn, isQbTool));

    // Match invoice allocations against positive invoices in acctInvoices
    const matchedTargets = [];
    const seenTargetKeys = new Set();
    for (const rawId of allocIds) {
      const k = normRefKey_(rawId);
      const t = k ? invByIdKey.get(k) : null;
      if (t && !seenTargetKeys.has(t.invKey)) {
        seenTargetKeys.add(t.invKey);
        matchedTargets.push(t);
      }
    }
    for (const rawNo of allocNos) {
      const k = normRefKey_(rawNo);
      const t = k ? invByNumKey.get(k) : null;
      if (t && !seenTargetKeys.has(t.invKey)) {
        seenTargetKeys.add(t.invKey);
        matchedTargets.push(t);
      }
    }

    let matchedSumHome = 0;
    if (invAllocatedHome > 0.005 && matchedTargets.length > 0) {
      const totalTargetWeight = matchedTargets.reduce((s, t) => s + Math.max(0, t.totHome), 0);
      const isAppliedByMonthEnd = Boolean(allocDateIso && allocDateIso <= monthEndIso);
      const targetMap = isAppliedByMonthEnd ? creditAppliedByMonthEndHome : creditAppliedAfterMonthEndHome;

      for (let ti = 0; ti < matchedTargets.length; ti++) {
        const target = matchedTargets[ti];
        const rawShare = totalTargetWeight > 0.005
          ? invAllocatedHome * (Math.max(0, target.totHome) / totalTargetWeight)
          : invAllocatedHome / matchedTargets.length;
        const shareHome = Math.min(target.totHome, round2_(rawShare));
        if (shareHome > 0.005) {
          addToMap_(targetMap, target.invKey, shareHome);
          matchedSumHome = round2_(matchedSumHome + shareHome);
        }
      }
    }
    const unmatchedInvAllocatedHome = Math.max(0, round2_(invAllocatedHome - matchedSumHome));

    // Credit note's own open negative AR contribution if issued on or before monthEndIso
    if (cnIssueIso && cnIssueIso <= monthEndIso) {
      if (remCreditHome > 0.005) {
        pulseArEstimated = round2_(pulseArEstimated - remCreditHome);
      }
      if (cashRefundHome > 0.005) {
        if (hasCashRefund && cnPayList.length > 0) {
          let refundedByMonthEndHome = 0;
          for (const p of cnPayList) {
            const pIso = parseToIsoDate_(p?.date || p?.Date || p?.paymentDate || p?.PaymentDate);
            if (pIso && pIso <= monthEndIso) {
              const pRate = p?.currencyRate ?? p?.CurrencyRate ?? null;
              refundedByMonthEndHome = round2_(
                refundedByMonthEndHome + Math.abs(convertAmtToHome_(toNum_(p?.amount ?? p?.Amount), cn, isQbTool, pRate))
              );
            }
          }
          const unrefundedHome = Math.max(0, round2_(cashRefundHome - refundedByMonthEndHome));
          if (unrefundedHome > 0.005) {
            pulseArEstimated = round2_(pulseArEstimated - unrefundedHome);
          }
        } else if (!refundDateIso || refundDateIso > monthEndIso) {
          pulseArEstimated = round2_(pulseArEstimated - cashRefundHome);
        }
      }
      if (invAllocatedHome > 0.005 && (!allocDateIso || allocDateIso > monthEndIso)) {
        if (matchedSumHome > 0.005) {
          pulseArEstimated = round2_(pulseArEstimated - matchedSumHome);
        }
        if (unmatchedInvAllocatedHome > 0.005) {
          pulseArEstimated = round2_(pulseArEstimated - unmatchedInvAllocatedHome);
        }
      }
    }
  }

  // 2. Compute positive invoice outstanding AR as of monthEndIso
  for (const { ai, invKey, totHome } of positiveInvoices) {
    const issIso = parseToIsoDate_(ai.issue_date);
    if (!issIso || issIso > monthEndIso) continue;
    const paidIso = parseToIsoDate_(ai.fully_paid_date);
    const dueTodayHome = Math.max(0, convertAmtToHome_(toNum_(ai.amount_due), ai, isQbTool));
    const credBefore = creditAppliedByMonthEndHome.get(invKey) || 0;
    const credAfter = creditAppliedAfterMonthEndHome.get(invKey) || 0;
    const payList = Array.isArray(ai.payments) ? ai.payments : [];

    let outstandingHome = 0;
    if (payList.length > 0) {
      let cashSettledByMonthEndHome = 0;
      for (const p of payList) {
        const pIso = parseToIsoDate_(p?.date || p?.Date || p?.paymentDate || p?.PaymentDate);
        if (pIso && pIso <= monthEndIso) {
          const pRate = p?.currencyRate ?? p?.CurrencyRate ?? null;
          cashSettledByMonthEndHome = round2_(
            cashSettledByMonthEndHome + Math.abs(convertAmtToHome_(toNum_(p?.amount ?? p?.Amount), ai, isQbTool, pRate))
          );
        }
      }
      if (paidIso && paidIso <= monthEndIso && dueTodayHome <= 0.005 && credAfter <= 0.005) {
        outstandingHome = 0;
      } else {
        outstandingHome = Math.max(0, round2_(totHome - cashSettledByMonthEndHome - credBefore));
      }
    } else if (paidIso && paidIso <= monthEndIso && dueTodayHome <= 0.005 && credAfter <= 0.005) {
      outstandingHome = 0;
    } else if (!paidIso) {
      if (credBefore + credAfter > 0.005 && dueTodayHome > 0.005) {
        outstandingHome = Math.max(0, Math.min(round2_(totHome - credBefore), round2_(dueTodayHome + credAfter)));
      } else if (dueTodayHome > 0.005) {
        outstandingHome = dueTodayHome;
      } else {
        outstandingHome = Math.max(0, round2_(totHome - credBefore));
      }
    } else {
      // paidIso > monthEndIso with no itemized payments array: cash settled after monthEndIso, credBefore already applied
      outstandingHome = Math.max(0, round2_(totHome - credBefore));
    }

    pulseArEstimated = round2_(pulseArEstimated + outstandingHome);
  }

  return round2_(pulseArEstimated);
}
