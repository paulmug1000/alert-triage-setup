// @ts-check
/**
 * ============================================================================
 * PURE INVOICE AUTOMATOR HELPERS
 * ============================================================================
 * Extracted helper module from `pureInvoiceAutomatorService.js` to keep the
 * main automator below the monolith line cap and isolate payment-summary
 * indexing & learned-alias / VAT helpers.
 *
 * Strictly server-only (`typeof window !== "undefined"` throws).
 * ============================================================================
 */

import { synthesizeAccountingInvoiceRow } from "../relationalMasterService.js";
import { formatInvoiceNoByRule_ } from "../invoiceMatchingHelpers.js";
import { normalizeInvoiceRef } from "../nativeInvoiceAutomatorService.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/automators/pureInvoiceAutomatorHelpers.js must never run in browser code."
  );
}

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseMoneyLocal_(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (val === null || val === undefined || val === "") return 0;
  const cleaned = String(val).replace(/[^0-9.\-]/g, "");
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function parsePaymentArrayLocal_(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parsePaymentDateLocal_(val) {
  if (!val) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val;
  const s = String(val).trim();
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Indexes accounting invoices by normalized invoice number with FX conversion,
 * paid/part-paid status, payment arrays, and normalized line items.
 * @param {any} repo
 */
export function buildAccountingInvoicePaymentSummary_(repo) {
  const masterCfg = repo.masterBundle?.config || {};
  const headers = masterCfg.inv_headers || [];
  const f1Rule = String(
    masterCfg.inv_app_list_meta?.headerRows?.[0]?.[5] ||
      repo.tenantKeyInfo?.automation_config?.invoiceNumberFormatting ||
      "Full"
  ).trim();
  const hMap = Object.create(null);
  headers.forEach((h, i) => {
    const clean = String(h ?? "").trim();
    if (clean && hMap[clean] === undefined) hMap[clean] = i;
  });

  const idxInvNo = hMap["InvoiceNumber"] ?? hMap["Invoice Number"] ?? hMap["DocNumber"] ?? hMap["Ref"] ?? 0;
  const idxStatus = hMap["Status"] ?? -1;
  const idxNet = hMap["SubTotal"] ?? hMap["Total (Excl Tax)"] ?? -1;
  const idxGross = hMap["Total"] ?? hMap["Total (Incl Tax)"] ?? hMap["TotalAmt"] ?? -1;
  const idxAmtPaid = hMap["AmountPaid"] ?? hMap["Amount Paid"] ?? -1;
  const idxAmtDue = hMap["AmountDue"] ?? hMap["Amount Due"] ?? hMap["Balance"] ?? -1;
  const idxRate = hMap["CurrencyRate"] ?? hMap["Exchange Rate"] ?? -1;
  const idxPayments = hMap["Payments"] ?? hMap["LinkedTxn"] ?? -1;
  const idxPaidDate = hMap["FullyPaidOnDate"] ?? hMap["Fully Paid On"] ?? hMap["Date Paid"] ?? -1;
  const idxDueDate = hMap["DueDate"] ?? hMap["Due Date"] ?? -1;

  const isQbTool = /quickbooks/i.test(String(repo.tenantKeyInfo?.accounting_tool || ""));
  const grouped = Object.create(null);
  for (const rec of repo.masterBundle?.accountingInvoices || []) {
    if ((rec.record_kind || "invoice") !== "invoice") continue;
    const isCreditNoteRow = ["ACCRECCREDIT", "CREDITMEMO"].includes(String(rec.invoice_type || "").trim().toUpperCase());
    if (isCreditNoteRow) continue;

    const row =
      Array.isArray(rec.raw_row) && rec.raw_row.length > 0
        ? rec.raw_row
        : synthesizeAccountingInvoiceRow(rec, headers);
    const rawRef = rec.invoice_number ?? row[idxInvNo] ?? "";
    const formattedRef = formatInvoiceNoByRule_(rawRef, f1Rule, rec.invoice_type || "") || String(rawRef || "").trim();
    const normKey = normalizeInvoiceRef(formattedRef);
    if (!normKey) continue;

    const hasCell = (idx) => idx >= 0 && row[idx] !== "" && row[idx] !== undefined && row[idx] !== null;
    const rateVal = hasCell(idxRate) ? parseMoneyLocal_(row[idxRate]) : Number(rec.currency_rate);
    const rate = rateVal > 0 ? rateVal : 1;
    const toHome = (rawV) => round2_(isQbTool ? parseMoneyLocal_(rawV) * rate : parseMoneyLocal_(rawV) / rate);
    const netAmt = toHome(hasCell(idxNet) ? row[idxNet] : (rec.sub_total ?? rec.subtotal ?? 0));
    const grossAmt = toHome(hasCell(idxGross) ? row[idxGross] : (rec.total ?? 0));
    const amtPaid = toHome(hasCell(idxAmtPaid) ? row[idxAmtPaid] : (rec.amount_paid ?? 0));
    const amtDue =
      hasCell(idxAmtDue) || rec.amount_due !== undefined
        ? toHome(hasCell(idxAmtDue) ? row[idxAmtDue] : (rec.amount_due ?? 0))
        : round2_(grossAmt - amtPaid);
    const status = String((hasCell(idxStatus) ? row[idxStatus] : rec.status) || "").trim();
    const statusUpper = status.toUpperCase();
    if (statusUpper === "VOIDED" || statusUpper === "DELETED") continue;
    const paymentsRaw = hasCell(idxPayments) ? row[idxPayments] : rec.payments || [];
    let payments = parsePaymentArrayLocal_(paymentsRaw).map((p) => ({
      paymentId: String(p?.PaymentID || p?.paymentId || p?.Id || p?.id || "").trim(),
      date: parsePaymentDateLocal_(p.Date || p.date || p.PaymentDate),
      amount: toHome(p.Amount || p.amount),
    })).filter((p) => p.amount > 0.005);

    const paidDate = parsePaymentDateLocal_(hasCell(idxPaidDate) ? row[idxPaidDate] : (rec.fully_paid_date ?? rec.paid_date));
    const dueDate = parsePaymentDateLocal_(hasCell(idxDueDate) ? row[idxDueDate] : rec.due_date);
    const hasPartPaidAmounts = amtDue > 0.01 && amtPaid > 0.01 && status.toUpperCase() !== "PAID";
    if (payments.length === 0 && hasPartPaidAmounts) {
      payments = [{ paymentId: "", date: paidDate || null, amount: amtPaid }];
    }

    const isPartPaid = payments.length > 0 && hasPartPaidAmounts;
    const isPaid = status.toUpperCase() === "PAID" || (amtDue <= 0.01 && amtPaid > 0.01);

    const rawLineItems = rec.line_items ?? [];
    let parsedLineItems = [];
    if (Array.isArray(rawLineItems)) {
      parsedLineItems = rawLineItems;
    } else if (typeof rawLineItems === "string" && rawLineItems.trim().startsWith("[")) {
      try {
        const tmp = JSON.parse(rawLineItems);
        if (Array.isArray(tmp)) parsedLineItems = tmp;
      } catch { }
    }
    const normalizedLineItems = parsedLineItems
      .map((li) => ({
        lineId: String(li?.LineItemID || li?.lineItemId || li?.lineId || li?.Id || li?.id || "").trim(),
        netHome:
          li?.amountGbp !== undefined && li?.a === undefined
            ? round2_(parseMoneyLocal_(li.amountGbp))
            : toHome(li?.a ?? li?.netAmount ?? li?.LineAmount ?? li?.Amount ?? li?.amount ?? 0),
      }))
      .filter((li) => li.lineId);

    if (!grouped[normKey]) {
      grouped[normKey] = {
        normKey,
        formattedRef,
        isPartPaid,
        isPaid,
        netTotal: netAmt,
        grossTotal: grossAmt,
        amtPaid,
        amtDue,
        payments,
        paidDate,
        dueDate,
        lineItems: normalizedLineItems,
      };
    }
  }
  return grouped;
}
