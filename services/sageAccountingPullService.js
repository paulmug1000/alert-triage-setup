/**
 * ============================================================================
 * SAGE BUSINESS CLOUD ACCOUNTING (API v3.1) - CORE INGESTION SERVICE
 * ============================================================================
 *
 * Server-only pure-relational connector pulling Sage Business Cloud Accounting
 * v3.1 data into Pulse's canonical shapes without touching Xero, QuickBooks,
 * or FreeAgent logic:
 *   - Sales invoices & credit notes (`InvFromApp` 21-col matrix, `0069` line
 *     IDs, `0074` `payments_allocations` tranches, native FX + `exchange_rate`)
 *   - Direct costs (`purchase_invoices`, `purchase_credit_notes`,
 *     `other_payments`, `journals` with `_journalMeta` for `0059`, stored in
 *     base currency matching Xero/FreeAgent)
 *   - Monthly P&L via `/trial_balance` joined with `/ledger_accounts`
 *   - Revenue-by-date comparison & FY-boundary manual journals
 *   - Unreconciled bank items helper for `bankReconciliationStatusService.js`
 * ============================================================================
 */

import { defaultSleepMs } from "./nativeConnectorUtils.js";
import { toCanonicalForeignPerHomeRateFromSage } from "../utils/accountingProviderRegistry.js";
import {
  fetchSageBankAccounts,
  fetchSageLedgerAccounts,
  fetchSagePaginated_,
  fetchSageTrialBalanceItems,
} from "./sageService.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/sageAccountingPullService.js must never run in browser code."
  );
}

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function num_(v, fallback = 0) {
  const n = parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
  return Number.isFinite(n) ? n : fallback;
}

function formatYmd_(dateObj) {
  if (!(dateObj instanceof Date) || Number.isNaN(dateObj.getTime())) return "";
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, "0");
  const d = String(dateObj.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function mapSageInvoiceStatus_(rawStatusId, dueVal = 0) {
  const s = String(rawStatusId || "").trim().toUpperCase();
  if (s === "VOID" || s === "VOIDED" || s === "DELETED") {
    return { status: "VOIDED", sentToContact: true };
  }
  if (s === "DRAFT" || s === "PROFORMA") {
    return { status: "DRAFT", sentToContact: false };
  }
  if (s === "PAID" || Math.abs(num_(dueVal, 0)) < 0.005) {
    return { status: "PAID", sentToContact: true };
  }
  return { status: "AUTHORISED", sentToContact: true };
}

function mapSageBillStatus_(rawStatusId, dueVal = 0) {
  const s = String(rawStatusId || "").trim().toUpperCase();
  if (s === "VOID" || s === "VOIDED" || s === "DELETED") return "VOIDED";
  if (s === "PAID" || Math.abs(num_(dueVal, 0)) < 0.005) return "PAID";
  return "AUTHORISED";
}

function normalizeLedgerGroupToXeroType_(group) {
  if (group === "COST_OF_SALES") return { accountType: "DIRECTCOSTS", accountClass: "EXPENSE" };
  if (group === "ADMIN_EXPENSES") return { accountType: "EXPENSE", accountClass: "EXPENSE" };
  if (group === "INCOME") return { accountType: "REVENUE", accountClass: "REVENUE" };
  return { accountType: "", accountClass: "" };
}

/**
 * Builds rich `bill_details` metadata for Sage purchase invoices, credit notes,
 * other payments, and manual journal lines.
 */
export function buildSageBillDetails_({
  entityType = "SAGE_BILL",
  parentId = "",
  lineId = "",
  supplierName = "",
  lineDescription = "",
  memo = "",
  invoiceNumber = "",
  reference = "",
  accountCode = "",
  accountName = "",
  currencyCode = "GBP",
  currencyRate = 1,
  subTotalNative = 0,
  taxTotalNative = 0,
  totalNative = 0,
  amountPaidNative = 0,
  amountDueNative = 0,
  hasAttachments = null,
  payments = [],
  billLines = [],
} = {}) {
  const rate = Number(currencyRate) > 0 ? Number(currencyRate) : 1;
  const curr = String(currencyCode || "GBP").trim().toUpperCase() || "GBP";

  return {
    provider: "sage",
    entityType,
    parentId: String(parentId || "").trim(),
    lineId: String(lineId || "").trim(),
    supplierName: String(supplierName || "").trim(),
    lineDescription: String(lineDescription || "").replace(/[\r\n]+/g, " - ").trim(),
    memo: String(memo || "").replace(/[\r\n]+/g, " - ").trim(),
    invoiceNumber: String(invoiceNumber || "").trim(),
    reference: String(reference || "").trim(),
    accountCode: String(accountCode || "").trim(),
    accountName: String(accountName || "").trim(),
    hasAttachments: typeof hasAttachments === "boolean" ? hasAttachments : null,
    payments: Array.isArray(payments) ? payments : [],
    parentTotals: {
      subTotal: round2_(subTotalNative),
      taxTotal: round2_(taxTotalNative),
      total: round2_(totalNative),
      amountPaid: round2_(amountPaidNative),
      amountDue: round2_(amountDueNative),
      amountCredited: 0,
      currencyCode: curr,
      currencyRate: rate,
    },
    billLines: Array.isArray(billLines) ? billLines.slice(0, 40) : [],
    billLinesTruncated: Array.isArray(billLines) && billLines.length > 40,
  };
}

function extractSagePayments_(doc, canonicalRate) {
  const allocs = Array.isArray(doc?.payments_allocations) ? doc.payments_allocations : [];
  const out = [];
  for (const a of allocs) {
    const amt = Math.abs(num_(a?.amount ?? a?.allocated_artefact_amount, 0));
    if (amt < 0.005) continue;
    const date = String(a?.date || a?.paid_on || doc?.last_paid || doc?.date || "").slice(0, 10);
    const pid = String(a?.contact_payment?.id || a?.id || a?.payment?.id || "").trim();
    out.push({
      paymentId: pid ? `SAGE-PAY-${pid}` : "",
      date,
      amount: round2_(amt),
      currencyRate: canonicalRate,
    });
  }
  return out;
}

/**
 * Fetches Sage v3.1 sales invoices and sales credit notes into Pulse's
 * canonical 21-column `InvFromApp` matrix (`0069` line IDs + `0074` tranches).
 */
export async function fetchSageInvoicesRows_({
  accessToken,
  businessId = "",
  cutoffDate,
  classifyInvoiceRechargedLineFn,
  summarizeInvoiceLineBreakdownFn,
  fetchImpl = null,
  sleepImpl = null,
}) {
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const fromYmd =
    cutoffDate instanceof Date && !Number.isNaN(cutoffDate.getTime())
      ? formatYmd_(cutoffDate)
      : formatYmd_(new Date(new Date().getFullYear(), new Date().getMonth() - 14, 1));
  const cutoffMs = cutoffDate instanceof Date && !Number.isNaN(cutoffDate.getTime()) ? cutoffDate.getTime() : 0;

  const [ledgerData, recentInvoices, unpaidInvoices, partPaidInvoices, recentCreditNotes, unpaidCreditNotes, partPaidCreditNotes] = await Promise.all([
    fetchSageLedgerAccounts(accessToken, { businessId, fetchImpl, sleepImpl: sleeper }),
    fetchSagePaginated_({
      pathOrUrl: `/sales_invoices?from_date=${encodeURIComponent(fromYmd)}&attributes=all&show_payments_allocations=true`,
      accessToken,
      businessId,
      perPage: 100,
      label: "Sage SalesInvoices",
      fetchImpl,
      sleepImpl: sleeper,
    }),
    fetchSagePaginated_({
      pathOrUrl: "/sales_invoices?status_id=UNPAID&attributes=all&show_payments_allocations=true",
      accessToken,
      businessId,
      perPage: 100,
      label: "Sage Unpaid SalesInvoices",
      fetchImpl,
      sleepImpl: sleeper,
    }),
    fetchSagePaginated_({
      pathOrUrl: "/sales_invoices?status_id=PART_PAID&attributes=all&show_payments_allocations=true",
      accessToken,
      businessId,
      perPage: 100,
      label: "Sage PartPaid SalesInvoices",
      fetchImpl,
      sleepImpl: sleeper,
    }),
    fetchSagePaginated_({
      pathOrUrl: `/sales_credit_notes?from_date=${encodeURIComponent(fromYmd)}&attributes=all&show_payments_allocations=true`,
      accessToken,
      businessId,
      perPage: 100,
      label: "Sage SalesCreditNotes",
      fetchImpl,
      sleepImpl: sleeper,
    }),
    fetchSagePaginated_({
      pathOrUrl: "/sales_credit_notes?status_id=UNPAID&attributes=all&show_payments_allocations=true",
      accessToken,
      businessId,
      perPage: 100,
      label: "Sage Unpaid SalesCreditNotes",
      fetchImpl,
      sleepImpl: sleeper,
    }),
    fetchSagePaginated_({
      pathOrUrl: "/sales_credit_notes?status_id=PART_PAID&attributes=all&show_payments_allocations=true",
      accessToken,
      businessId,
      perPage: 100,
      label: "Sage PartPaid SalesCreditNotes",
      fetchImpl,
      sleepImpl: sleeper,
    }),
  ]);

  const cnById = new Map();
  for (const cn of [...recentCreditNotes, ...unpaidCreditNotes, ...partPaidCreditNotes]) {
    const id = String(cn?.id || "").trim();
    if (id && !cnById.has(id)) cnById.set(id, cn);
  }
  const creditNotes = Array.from(cnById.values());

  const invById = new Map();
  for (const inv of [...recentInvoices, ...unpaidInvoices, ...partPaidInvoices]) {
    const id = String(inv?.id || "").trim();
    if (id && !invById.has(id)) invById.set(id, inv);
  }

  const mappedData = [];

  for (const [invId, inv] of invById.entries()) {
    const statusId = String(inv?.status?.id || inv?.status_id || "").trim();
    const dueVal = num_(inv?.outstanding_amount, 0);
    const { status, sentToContact } = mapSageInvoiceStatus_(statusId, dueVal);
    if (status === "VOIDED") continue;

    const canonicalRate = toCanonicalForeignPerHomeRateFromSage(inv?.exchange_rate, inv?.inverse_exchange_rate);
    const linkedPayments = extractSagePayments_(inv, canonicalRate);
    const latestPayDate = linkedPayments.reduce(
      (max, p) => (p.date && p.date > max ? p.date : max),
      String(inv?.last_paid || "").slice(0, 10)
    );

    const datedOn = String(inv?.date || "").slice(0, 10);
    const dueOn = String(inv?.due_date || datedOn).slice(0, 10);
    const invDateMs = datedOn ? Date.parse(datedOn) : NaN;
    const paidDateMs = latestPayDate ? Date.parse(latestPayDate) : NaN;
    if (cutoffMs > 0 && status === "PAID" && Number.isFinite(invDateMs) && invDateMs < cutoffMs) {
      if (!(Number.isFinite(paidDateMs) && paidDateMs >= cutoffMs)) continue;
    }

    const totalVal = round2_(num_(inv?.total_amount, 0));
    const netVal = round2_(num_(inv?.net_amount, 0));
    const taxVal = round2_(num_(inv?.tax_amount, totalVal - netVal));
    const paidVal = round2_(status === "PAID" ? totalVal : Math.max(0, totalVal - dueVal));
    const currencyCode = String(inv?.currency?.id || "GBP").trim().toUpperCase() || "GBP";
    const contactName = String(inv?.contact_name || inv?.contact?.displayed_as || "Unknown Client").trim();
    const invoiceNumber = String(inv?.invoice_number || inv?.displayed_as || `INV-${invId}`).trim();

    const rawItems = Array.isArray(inv?.invoice_lines) ? inv.invoice_lines : [];
    const lineEntries = rawItems.map((item, idx) => {
      const laId = String(item?.ledger_account?.id || item?.ledger_account_id || "").trim();
      const laEntry = laId ? ledgerData.byId.get(laId) : null;
      const xType = normalizeLedgerGroupToXeroType_(laEntry?.group);
      const lineNet = round2_(num_(item?.net_amount, num_(item?.quantity, 1) * num_(item?.unit_price, 0)));
      const lineTax = round2_(num_(item?.tax_amount, 0));
      const cls = classifyInvoiceRechargedLineFn({
        description: String(item?.description || ""),
        accountCode: laEntry?.displayCode || "",
        accountName: laEntry?.name || "",
        accountType: xType.accountType,
        accountClass: xType.accountClass,
        itemName: String(item?.service?.displayed_as || item?.product?.displayed_as || ""),
        isLinkedExpense: false,
      });
      const itemId = String(item?.id || idx + 1).trim();
      return {
        lineId: `SAGE-INV-${invId}-L${itemId}`,
        description: String(item?.description || "").trim(),
        netAmount: lineNet,
        taxAmount: lineTax,
        accountCode: laEntry?.displayCode || "",
        accountName: laEntry?.name || "",
        isRecharged: cls.isRecharged,
        reason: cls.reason,
      };
    });

    const summary = summarizeInvoiceLineBreakdownFn(lineEntries);
    const referenceText = String(inv?.reference || inv?.notes || rawItems[0]?.description || "").trim();

    mappedData.push([
      `SAGE-INV-${invId}`,
      contactName,
      invoiceNumber,
      referenceText,
      "ACCREC",
      datedOn,
      dueOn,
      status,
      round2_(dueVal),
      paidVal,
      totalVal,
      status === "PAID" ? (latestPayDate || datedOn) : latestPayDate,
      sentToContact,
      netVal,
      taxVal,
      currencyCode,
      canonicalRate,
      summary.rechargedAmount,
      summary.lineBreakdownJson,
      "",
      JSON.stringify(linkedPayments),
    ]);
  }

  for (const cn of creditNotes) {
    const cnId = String(cn?.id || "").trim();
    if (!cnId) continue;
    const statusId = String(cn?.status?.id || cn?.status_id || "").trim();
    const absDue = Math.abs(round2_(num_(cn?.outstanding_amount, 0)));
    const { status, sentToContact } = mapSageInvoiceStatus_(statusId, absDue);
    if (status === "VOIDED" || status === "DRAFT") continue;

    const datedOn = String(cn?.date || "").slice(0, 10);
    const cnDateMs = datedOn ? Date.parse(datedOn) : NaN;
    if (cutoffMs > 0 && status === "PAID" && Number.isFinite(cnDateMs) && cnDateMs < cutoffMs) {
      continue;
    }

    const absTotal = Math.abs(round2_(num_(cn?.total_amount, 0)));
    const absNet = Math.abs(round2_(num_(cn?.net_amount, 0)));
    const absTax = Math.abs(round2_(num_(cn?.tax_amount, absTotal - absNet)));
    const absPaid = Math.max(0, round2_(absTotal - absDue));
    const canonicalRate = toCanonicalForeignPerHomeRateFromSage(cn?.exchange_rate, cn?.inverse_exchange_rate);
    const currencyCode = String(cn?.currency?.id || "GBP").trim().toUpperCase() || "GBP";
    const contactName = String(cn?.contact_name || cn?.contact?.displayed_as || "Unknown Client").trim();
    const cnNumber = String(cn?.credit_note_number || cn?.displayed_as || `CN-${cnId}`).trim();

    const rawItems = Array.isArray(cn?.credit_note_lines) ? cn.credit_note_lines : [];
    const lineEntries = rawItems.map((item, idx) => {
      const laId = String(item?.ledger_account?.id || item?.ledger_account_id || "").trim();
      const laEntry = laId ? ledgerData.byId.get(laId) : null;
      const xType = normalizeLedgerGroupToXeroType_(laEntry?.group);
      const lineNet = -Math.abs(round2_(num_(item?.net_amount, 0)));
      const lineTax = -Math.abs(round2_(num_(item?.tax_amount, 0)));
      const cls = classifyInvoiceRechargedLineFn({
        description: String(item?.description || ""),
        accountCode: laEntry?.displayCode || "",
        accountName: laEntry?.name || "",
        accountType: xType.accountType,
        accountClass: xType.accountClass,
        itemName: "",
        isLinkedExpense: false,
      });
      const itemId = String(item?.id || idx + 1).trim();
      return {
        lineId: `SAGE-CN-${cnId}-L${itemId}`,
        description: String(item?.description || "").trim(),
        netAmount: lineNet,
        taxAmount: lineTax,
        accountCode: laEntry?.displayCode || "",
        accountName: laEntry?.name || "",
        isRecharged: cls.isRecharged,
        reason: cls.reason,
      };
    });

    const summary = summarizeInvoiceLineBreakdownFn(lineEntries, { allowNegative: true });
    const allocs = Array.isArray(cn?.payments_allocations) ? cn.payments_allocations : [];
    const allocationDates = allocs
      .map((a) => String(a?.date || a?.paid_on || "").slice(0, 10))
      .filter(Boolean)
      .sort();
    const refundPaymentDates = allocs
      .filter((a) => {
        const txType = String(
          a?.artefact?.transaction_type?.id ||
          a?.transaction_type?.id ||
          a?.payment?.transaction_type?.id ||
          a?.links?.find?.((l) => l?.rel === "self")?.href ||
          ""
        ).toUpperCase();
        const disp = String(a?.displayed_as || a?.artefact?.displayed_as || "").toUpperCase();
        return (
          txType.includes("CUSTOMER_REFUND") ||
          txType.includes("OTHER_PAYMENT") ||
          txType.includes("BANK_PAYMENT") ||
          /\bREFUND\b/.test(disp)
        );
      })
      .map((a) => String(a?.date || a?.paid_on || "").slice(0, 10))
      .filter(Boolean)
      .sort();
    const latestAllocDate = allocationDates[allocationDates.length - 1] || String(cn?.last_paid || "").slice(0, 10);
    const cnMetaJson = JSON.stringify({
      isCreditNote: true,
      allocatedInvoiceNumbers: allocs
        .map((a) => String(a?.displayed_as || a?.artefact?.displayed_as || "").trim())
        .filter(Boolean),
      allocatedInvoiceIds: allocs
        .map((a) => String(a?.artefact?.id || a?.allocated_artefact_id || "").trim())
        .filter(Boolean),
      allocationDates,
      hasCashRefund: refundPaymentDates.length > 0,
      refundPaymentDates,
      remainingCredit: absDue,
    });

    mappedData.push([
      `SAGE-CN-${cnId}`,
      contactName,
      cnNumber,
      String(cn?.reference || cn?.notes || "").trim(),
      "ACCRECCREDIT",
      datedOn,
      datedOn,
      status,
      absDue > 0 ? -absDue : 0,
      absPaid > 0 ? -absPaid : 0,
      absTotal > 0 ? -absTotal : 0,
      status === "PAID" ? (latestAllocDate || datedOn) : "",
      sentToContact,
      absNet > 0 ? -absNet : 0,
      absTax > 0 ? -absTax : 0,
      currencyCode,
      canonicalRate,
      summary.rechargedAmount,
      summary.lineBreakdownJson,
      cnMetaJson,
      "[]",
    ]);
  }

  return mappedData;
}

/**
 * Fetches Sage v3.1 direct cost transactions across 4 endpoints:
 *   1. `/purchase_invoices` (+ open `UNPAID`/`PART_PAID`)
 *   2. `/purchase_credit_notes` (negative credit rows)
 *   3. `/other_payments` (`OTHER_PAYMENT` `+`, refunds/receipts on expense accounts `-`)
 *   4. `/journals` (attaches non-enumerable `_journalMeta` for `0059`)
 *
 * Stores pre-converted base-currency amounts matching Xero/FreeAgent `JnlsFromApp`.
 */
export async function fetchSageCostTransactions_({
  targetCodes = [],
  accessToken,
  businessId = "",
  cutoffDate,
  legacyParentIds = null,
  metaByExternalId = null,
  fetchImpl = null,
  sleepImpl = null,
}) {
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const fetchAllExpenses = !Array.isArray(targetCodes) || targetCodes.length === 0;
  const targetCodeSet = new Set(
    (Array.isArray(targetCodes) ? targetCodes : [])
      .map((c) => String(c || "").trim())
      .filter(Boolean)
  );

  const cutoffYmd =
    cutoffDate instanceof Date && !Number.isNaN(cutoffDate.getTime())
      ? formatYmd_(cutoffDate)
      : formatYmd_(new Date(new Date().getFullYear(), new Date().getMonth() - 14, 1));

  const [ledgerData, recentBills, unpaidBills, partPaidBills, recentPurchaseCns, unpaidPurchaseCns, partPaidPurchaseCns, otherPayments, journals] =
    await Promise.all([
      fetchSageLedgerAccounts(accessToken, { businessId, fetchImpl, sleepImpl: sleeper }),
      fetchSagePaginated_({
        pathOrUrl: `/purchase_invoices?from_date=${encodeURIComponent(cutoffYmd)}&attributes=all&show_payments_allocations=true`,
        accessToken,
        businessId,
        perPage: 100,
        label: "Sage PurchaseInvoices",
        fetchImpl,
        sleepImpl: sleeper,
      }),
      fetchSagePaginated_({
        pathOrUrl: "/purchase_invoices?status_id=UNPAID&attributes=all&show_payments_allocations=true",
        accessToken,
        businessId,
        perPage: 100,
        label: "Sage Unpaid PurchaseInvoices",
        fetchImpl,
        sleepImpl: sleeper,
      }),
      fetchSagePaginated_({
        pathOrUrl: "/purchase_invoices?status_id=PART_PAID&attributes=all&show_payments_allocations=true",
        accessToken,
        businessId,
        perPage: 100,
        label: "Sage PartPaid PurchaseInvoices",
        fetchImpl,
        sleepImpl: sleeper,
      }),
      fetchSagePaginated_({
        pathOrUrl: `/purchase_credit_notes?from_date=${encodeURIComponent(cutoffYmd)}&attributes=all&show_payments_allocations=true`,
        accessToken,
        businessId,
        perPage: 100,
        label: "Sage PurchaseCreditNotes",
        fetchImpl,
        sleepImpl: sleeper,
      }),
      fetchSagePaginated_({
        pathOrUrl: "/purchase_credit_notes?status_id=UNPAID&attributes=all&show_payments_allocations=true",
        accessToken,
        businessId,
        perPage: 100,
        label: "Sage Unpaid PurchaseCreditNotes",
        fetchImpl,
        sleepImpl: sleeper,
      }),
      fetchSagePaginated_({
        pathOrUrl: "/purchase_credit_notes?status_id=PART_PAID&attributes=all&show_payments_allocations=true",
        accessToken,
        businessId,
        perPage: 100,
        label: "Sage PartPaid PurchaseCreditNotes",
        fetchImpl,
        sleepImpl: sleeper,
      }),
      fetchSagePaginated_({
        pathOrUrl: `/other_payments?from_date=${encodeURIComponent(cutoffYmd)}&attributes=all`,
        accessToken,
        businessId,
        perPage: 100,
        label: "Sage OtherPayments",
        fetchImpl,
        sleepImpl: sleeper,
      }),
      fetchSagePaginated_({
        pathOrUrl: `/journals?from_date=${encodeURIComponent(cutoffYmd)}&attributes=all`,
        accessToken,
        businessId,
        perPage: 100,
        label: "Sage Journals",
        fetchImpl,
        sleepImpl: sleeper,
      }).catch((err) => {
        if (err?.status === 403 || err?.status === 404) return [];
        throw err;
      }),
    ]);

  const pcnById = new Map();
  for (const pcn of [...recentPurchaseCns, ...unpaidPurchaseCns, ...partPaidPurchaseCns]) {
    const id = String(pcn?.id || "").trim();
    if (id && !pcnById.has(id)) pcnById.set(id, pcn);
  }
  const purchaseCns = Array.from(pcnById.values());

  const shouldIncludeLedger = (laEntry) => {
    if (!laEntry) return false;
    if (fetchAllExpenses) {
      return laEntry.group === "COST_OF_SALES" || laEntry.group === "ADMIN_EXPENSES";
    }
    return (
      targetCodeSet.has(laEntry.code) ||
      targetCodeSet.has(laEntry.displayCode) ||
      targetCodeSet.has(laEntry.name) ||
      targetCodeSet.has(laEntry.displayName)
    );
  };

  const allRows = [];
  const seenIds = new Set();

  const registerRow = (rowArr, extId, metaObj, journalMeta = null) => {
    if (!extId || seenIds.has(extId)) return;
    seenIds.add(extId);
    rowArr[8] = extId;
    if (metaByExternalId instanceof Map && metaObj) {
      metaByExternalId.set(extId, metaObj);
    }
    if (journalMeta) {
      Object.defineProperty(rowArr, "_journalMeta", {
        value: journalMeta,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    allRows.push(rowArr);
  };

  const resolveLegacyOrLineId = (parentKey, lineKey) => {
    if (legacyParentIds instanceof Set && legacyParentIds.has(String(parentKey).toLowerCase())) {
      return parentKey;
    }
    return lineKey;
  };

  // 1. Purchase Invoices (deduplicated)
  const billsById = new Map();
  for (const b of [...recentBills, ...unpaidBills, ...partPaidBills]) {
    const id = String(b?.id || "").trim();
    if (id && !billsById.has(id)) billsById.set(id, b);
  }

  for (const [billId, bill] of billsById.entries()) {
    const statusId = String(bill?.status?.id || bill?.status_id || "").trim();
    const dueNative = num_(bill?.outstanding_amount, 0);
    const status = mapSageBillStatus_(statusId, dueNative);
    if (status === "VOIDED") continue;

    const supplier = String(bill?.contact_name || bill?.contact?.displayed_as || "").trim();
    const datedOn = String(bill?.date || "").slice(0, 10);
    const dueOn = String(bill?.due_date || datedOn).slice(0, 10);
    const canonicalRate = toCanonicalForeignPerHomeRateFromSage(bill?.exchange_rate, bill?.inverse_exchange_rate);
    const toHome = (nativeAmt) => round2_(num_(nativeAmt, 0) / canonicalRate);
    const currCode = String(bill?.currency?.id || "GBP").trim().toUpperCase() || "GBP";
    const totalNative = num_(bill?.total_amount, 0);
    const netNative = num_(bill?.net_amount, 0);
    const taxNative = num_(bill?.tax_amount, totalNative - netNative);
    const paidNative = status === "PAID" ? totalNative : Math.max(0, round2_(totalNative - dueNative));
    const billPayments = extractSagePayments_(bill, canonicalRate);
    const latestPaidDate = billPayments.reduce(
      (max, p) => (p.date && p.date > max ? p.date : max),
      String(bill?.last_paid || "").slice(0, 10)
    );
    const rawLines = Array.isArray(bill?.invoice_lines) ? bill.invoice_lines : [];
    const mappedLines = rawLines.map((it, idx) => {
      const laId = String(it?.ledger_account?.id || it?.ledger_account_id || "").trim();
      const laEntry = laId ? ledgerData.byId.get(laId) : null;
      const lineNetNative = round2_(num_(it?.net_amount, num_(it?.quantity, 1) * num_(it?.unit_price, 0)));
      const lineTaxNative = round2_(num_(it?.tax_amount, 0));
      const itemId = String(it?.id || idx + 1).trim();
      return {
        lineId: `SAGE-BILL-${billId}-L${itemId}`,
        description: String(it?.description || bill?.reference || "Bill").replace(/[\r\n]+/g, " - ").trim(),
        accountCode: laEntry?.displayCode || "",
        accountName: laEntry?.name || "",
        amount: lineNetNative,
        taxAmount: lineTaxNative,
        amountGbp: toHome(lineNetNative),
        taxAmountGbp: toHome(lineTaxNative),
        laEntry,
        lineGrossNative: round2_(lineNetNative + lineTaxNative),
      };
    });

    const billTotalAbs = mappedLines.reduce((s, l) => s + Math.abs(l.lineGrossNative), 0) || Math.abs(totalNative) || 1;
    const refStr = String(bill?.vendor_reference || bill?.reference || bill?.displayed_as || "").trim();

    for (let li = 0; li < mappedLines.length; li++) {
      const ml = mappedLines[li];
      if (!shouldIncludeLedger(ml.laEntry)) continue;
      const share = Math.abs(ml.lineGrossNative) / billTotalAbs;
      const netHome = toHome(ml.amount);
      const vatHome = toHome(ml.taxAmount);
      const grossHome = round2_(netHome + vatHome);
      const dueHome = status === "PAID" ? 0 : toHome(dueNative * share);
      const paidHome = status === "PAID" ? grossHome : toHome(paidNative * share);
      const desc = supplier && !ml.description.toLowerCase().startsWith(supplier.toLowerCase())
        ? `${supplier} (${ml.description})`
        : ml.description;
      const extId = resolveLegacyOrLineId(`SAGE-BILL-${billId}`, ml.lineId);

      const rowArr = [
        datedOn,
        desc,
        netHome,
        vatHome,
        grossHome,
        refStr,
        ml.laEntry.displayName,
        status,
        extId,
        status === "PAID" ? (latestPaidDate || datedOn) : latestPaidDate,
        currCode,
        canonicalRate,
        dueHome,
        paidHome,
        dueOn,
      ];
      registerRow(rowArr, extId, {
        entityType: "SAGE_BILL",
        parentId: `SAGE-BILL-${billId}`,
        accountCode: ml.laEntry.displayCode,
        billDetails: buildSageBillDetails_({
          entityType: "SAGE_BILL",
          parentId: `SAGE-BILL-${billId}`,
          lineId: ml.lineId,
          supplierName: supplier,
          lineDescription: ml.description,
          invoiceNumber: refStr,
          reference: refStr,
          accountCode: ml.laEntry.displayCode,
          accountName: ml.laEntry.name,
          currencyCode: currCode,
          currencyRate: canonicalRate,
          subTotalNative: netNative,
          taxTotalNative: taxNative,
          totalNative,
          amountPaidNative: paidNative,
          amountDueNative: dueNative,
          hasAttachments: null,
          payments: billPayments,
          billLines: mappedLines.map((bl, bi) => ({
            lineId: bl.lineId,
            description: bl.description,
            accountCode: bl.accountCode,
            accountName: bl.accountName,
            amount: bl.amount,
            taxAmount: bl.taxAmount,
            amountGbp: bl.amountGbp,
            taxAmountGbp: bl.taxAmountGbp,
            isCurrentLine: bi === li,
          })),
        }),
      });
    }
  }

  // 2. Purchase Credit Notes (negative expense rows)
  for (const pcn of purchaseCns) {
    const pcnId = String(pcn?.id || "").trim();
    if (!pcnId) continue;
    const rawStatusUpper = String(pcn?.status?.id || pcn?.status_id || "").trim().toUpperCase();
    if (rawStatusUpper === "DRAFT" || rawStatusUpper === "PROFORMA") continue;
    const pcnDueNativeAbs = Math.abs(num_(pcn?.outstanding_amount, 0));
    const status = mapSageBillStatus_(rawStatusUpper, pcnDueNativeAbs);
    if (status === "VOIDED") continue;
    const supplier = String(pcn?.contact_name || pcn?.contact?.displayed_as || "").trim();
    const datedOn = String(pcn?.date || "").slice(0, 10);
    const canonicalRate = toCanonicalForeignPerHomeRateFromSage(pcn?.exchange_rate, pcn?.inverse_exchange_rate);
    const toHome = (v) => round2_(num_(v, 0) / canonicalRate);
    const currCode = String(pcn?.currency?.id || "GBP").trim().toUpperCase() || "GBP";
    const refStr = String(pcn?.vendor_reference || pcn?.reference || pcn?.displayed_as || "").trim();
    const pcnTotalNativeAbs = Math.abs(num_(pcn?.total_amount, 0));
    const pcnPaidNativeAbs =
      pcn?.total_paid !== undefined && pcn?.total_paid !== null
        ? Math.abs(num_(pcn.total_paid, 0))
        : (status === "PAID" ? pcnTotalNativeAbs : Math.max(0, round2_(pcnTotalNativeAbs - pcnDueNativeAbs)));
    const pcnPayments = extractSagePayments_(pcn, canonicalRate);
    const pcnLatestPaidDate = pcnPayments.reduce(
      (max, p) => (p.date && p.date > max ? p.date : max),
      String(pcn?.last_paid || "").slice(0, 10)
    );
    const rawLines = Array.isArray(pcn?.credit_note_lines) ? pcn.credit_note_lines : [];
    const pcnLineGrossSum = rawLines.reduce(
      (s, it) => s + Math.abs(num_(it?.net_amount, 0) + num_(it?.tax_amount, 0)),
      0
    ) || pcnTotalNativeAbs || 1;

    for (let li = 0; li < rawLines.length; li++) {
      const it = rawLines[li];
      const laId = String(it?.ledger_account?.id || it?.ledger_account_id || "").trim();
      const laEntry = laId ? ledgerData.byId.get(laId) : null;
      if (!shouldIncludeLedger(laEntry)) continue;
      const netHome = -Math.abs(toHome(it?.net_amount ?? 0));
      const vatHome = -Math.abs(toHome(it?.tax_amount ?? 0));
      const grossHome = round2_(netHome + vatHome);
      if (Math.abs(grossHome) < 0.005) continue;
      const share = Math.abs(num_(it?.net_amount, 0) + num_(it?.tax_amount, 0)) / pcnLineGrossSum;
      const dueHome = status === "PAID" ? 0 : (pcnDueNativeAbs > 0 ? -Math.abs(toHome(pcnDueNativeAbs * share)) : 0);
      const paidHome = status === "PAID" ? grossHome : (pcnPaidNativeAbs > 0 ? -Math.abs(toHome(pcnPaidNativeAbs * share)) : 0);
      const lineId = `SAGE-PCN-${pcnId}-L${String(it?.id || li + 1).trim()}`;
      const rawDesc = String(it?.description || "Supplier credit note").replace(/[\r\n]+/g, " - ").trim();
      const desc = supplier && !rawDesc.toLowerCase().startsWith(supplier.toLowerCase()) ? `${supplier} (${rawDesc})` : rawDesc;

      const rowArr = [
        datedOn,
        desc,
        netHome,
        vatHome,
        grossHome,
        refStr,
        laEntry.displayName,
        status,
        lineId,
        status === "PAID" ? (pcnLatestPaidDate || datedOn) : pcnLatestPaidDate,
        currCode,
        canonicalRate,
        dueHome,
        paidHome,
        datedOn,
      ];
      registerRow(rowArr, lineId, {
        entityType: "SAGE_PCN",
        parentId: `SAGE-PCN-${pcnId}`,
        accountCode: laEntry.displayCode,
        billDetails: buildSageBillDetails_({
          entityType: "SAGE_PCN",
          parentId: `SAGE-PCN-${pcnId}`,
          lineId,
          supplierName: supplier,
          lineDescription: rawDesc,
          invoiceNumber: refStr,
          reference: refStr,
          accountCode: laEntry.displayCode,
          accountName: laEntry.name,
          currencyCode: currCode,
          currencyRate: canonicalRate,
          subTotalNative: -Math.abs(num_(pcn?.net_amount, 0)),
          taxTotalNative: -Math.abs(num_(pcn?.tax_amount, 0)),
          totalNative: -pcnTotalNativeAbs,
          amountPaidNative: pcnPaidNativeAbs > 0 ? -pcnPaidNativeAbs : 0,
          amountDueNative: pcnDueNativeAbs > 0 ? -pcnDueNativeAbs : 0,
          payments: pcnPayments,
        }),
      });
    }
  }

  // 3. Other Payments (direct bank spend `+`, refunds/receipts on expense accounts `-`)
  for (const op of otherPayments) {
    const opId = String(op?.id || "").trim();
    if (!opId) continue;
    const typeId = String(op?.transaction_type_id || op?.transaction_type?.id || "OTHER_PAYMENT").toUpperCase();
    const isRefundOrReceipt = typeId === "OTHER_PAYMENT_REFUND" || typeId === "OTHER_RECEIPT";
    const sign = isRefundOrReceipt ? -1 : 1;
    const datedOn = String(op?.date || "").slice(0, 10);
    const contactName = String(op?.contact?.displayed_as || "").trim();
    const refStr = String(op?.reference || op?.displayed_as || "").trim();
    const canonicalRate = toCanonicalForeignPerHomeRateFromSage(op?.exchange_rate, op?.inverse_exchange_rate);
    const currCode = String(op?.currency?.id || "GBP").trim().toUpperCase() || "GBP";
    const lines = Array.isArray(op?.payment_lines) ? op.payment_lines : [];

    for (let li = 0; li < lines.length; li++) {
      const ln = lines[li];
      const laId = String(ln?.ledger_account?.id || ln?.ledger_account_id || "").trim();
      const laEntry = laId ? ledgerData.byId.get(laId) : null;
      if (!shouldIncludeLedger(laEntry)) continue;
      const rawNetNative = round2_(sign * Math.abs(num_(ln?.net_amount ?? ln?.amount, 0)));
      const rawTaxNative = round2_(sign * Math.abs(num_(ln?.tax_amount, 0)));
      const rawGrossNative = round2_(rawNetNative + rawTaxNative);
      const lineNetBase = round2_(rawNetNative / canonicalRate);
      const lineTaxBase = round2_(rawTaxNative / canonicalRate);
      const lineGrossBase = round2_(lineNetBase + lineTaxBase);
      if (Math.abs(lineGrossBase) < 0.005) continue;
      const extId = lines.length === 1 ? `SAGE-OPAY-${opId}` : `SAGE-OPAY-${opId}-L${String(ln?.id || li + 1).trim()}`;
      const rawDesc = String(ln?.details || refStr || "Bank spend").replace(/[\r\n]+/g, " - ").trim();
      const desc = contactName && !rawDesc.toLowerCase().startsWith(contactName.toLowerCase()) ? `${contactName} (${rawDesc})` : rawDesc;

      const rowArr = [
        datedOn,
        desc,
        lineNetBase,
        lineTaxBase,
        lineGrossBase,
        refStr,
        laEntry.displayName,
        "PAID",
        extId,
        datedOn,
        currCode,
        canonicalRate,
        0,
        lineGrossBase,
        datedOn,
      ];
      registerRow(rowArr, extId, {
        entityType: "SAGE_BANK_SPEND",
        parentId: `SAGE-OPAY-${opId}`,
        accountCode: laEntry.displayCode,
        billDetails: buildSageBillDetails_({
          entityType: "SAGE_BANK_SPEND",
          parentId: `SAGE-OPAY-${opId}`,
          lineId: extId,
          supplierName: contactName,
          lineDescription: rawDesc,
          reference: refStr,
          accountCode: laEntry.displayCode,
          accountName: laEntry.name,
          currencyCode: currCode,
          currencyRate: canonicalRate,
          subTotalNative: rawNetNative,
          taxTotalNative: rawTaxNative,
          totalNative: rawGrossNative,
          amountPaidNative: rawGrossNative,
          amountDueNative: 0,
        }),
      });
    }
  }

  // 4. Journals (manual adjustments with `_journalMeta` for `0059`)
  for (const jnl of journals) {
    const jnlId = String(jnl?.id || "").trim();
    if (!jnlId) continue;
    const datedOn = String(jnl?.date || "").slice(0, 10);
    const refStr = String(jnl?.reference || jnl?.displayed_as || `JNL-${jnlId}`).trim();
    const narration = String(jnl?.description || refStr).replace(/[\r\n]+/g, " - ").trim();
    const entries = Array.isArray(jnl?.journal_lines) ? jnl.journal_lines : [];

    for (let li = 0; li < entries.length; li++) {
      const jl = entries[li];
      const laId = String(jl?.ledger_account?.id || jl?.ledger_account_id || "").trim();
      const laEntry = laId ? ledgerData.byId.get(laId) : null;
      if (!shouldIncludeLedger(laEntry)) continue;
      const netDebit = round2_(num_(jl?.debit, 0) - num_(jl?.credit, 0));
      if (Math.abs(netDebit) < 0.005) continue;
      const entryId = String(jl?.id || li + 1).trim();
      const extId = `SAGE-JNL-${jnlId}-L${entryId}`;
      const lineDesc = String(jl?.details || narration).replace(/[\r\n]+/g, " - ").trim();

      const rowArr = [
        datedOn,
        lineDesc,
        netDebit,
        0,
        netDebit,
        refStr ? `Manual Journal - ${refStr}` : "Manual Journal",
        laEntry.displayName,
        "PAID",
        extId,
        datedOn,
        "GBP",
        1,
        0,
        netDebit,
        datedOn,
      ];
      registerRow(
        rowArr,
        extId,
        {
          entityType: "SAGE_JOURNAL",
          parentId: `SAGE-JNL-${jnlId}`,
          accountCode: laEntry.displayCode,
          billDetails: buildSageBillDetails_({
            entityType: "SAGE_JOURNAL",
            parentId: `SAGE-JNL-${jnlId}`,
            lineId: extId,
            supplierName: "Manual journal",
            lineDescription: lineDesc,
            memo: narration,
            reference: refStr ? `Manual Journal - ${refStr}` : "Manual Journal",
            accountCode: laEntry.displayCode,
            accountName: laEntry.name,
            subTotalNative: netDebit,
            taxTotalNative: 0,
            totalNative: netDebit,
          }),
        },
        {
          isManualJournal: true,
          tool: "sage",
          journalId: `SAGE-JNL-${jnlId}`,
          docNumber: refStr,
          txnDate: datedOn,
          periodYm: datedOn.slice(0, 7),
          narration,
          lineDescription: lineDesc,
          lineId: entryId,
          accountName: laEntry.displayName,
          accountCode: laEntry.displayCode,
          postingType: netDebit >= 0 ? "Debit" : "Credit",
          signedNetAmount: netDebit,
          isPlExpenseAccount: laEntry.group === "COST_OF_SALES" || laEntry.group === "ADMIN_EXPENSES",
          isAdjusting: true,
        }
      );
    }
  }

  return allRows;
}

/**
 * Fetches one month of Sage P&L lines from `/trial_balance` joined with
 * `/ledger_accounts`.
 *
 * Sign rules:
 *   - `INCOME`: `credit - debit` (normal sales positive)
 *   - `COST_OF_SALES` / `ADMIN_EXPENSES`: `debit - credit` (normal costs positive)
 *
 * @returns {Promise<{ monthRowOrder: Array<{ title: string, type: string }>, valuesByTitle: Map<string, string> }>}
 */
export async function fetchSageMonthPlLines_({
  accessToken,
  businessId = "",
  fromStr,
  toStr,
  ledgerAccountsData,
  fetchImpl = null,
  sleepImpl = null,
}) {
  const lines = await fetchSageTrialBalanceItems({
    accessToken,
    businessId,
    fromDate: fromStr,
    toDate: toStr,
    label: `Sage TrialBalance (${fromStr})`,
    fetchImpl,
    sleepImpl,
  });

  const incomeRows = [];
  const cosRows = [];
  const expRows = [];
  let sumIncome = 0;
  let sumCos = 0;
  let sumExp = 0;

  // Detect colliding nominal account names so distinct P&L accounts stay separate
  const nameCounts = new Map();
  for (const la of ledgerAccountsData?.all || []) {
    if (la?.group !== "INCOME" && la?.group !== "COST_OF_SALES" && la?.group !== "ADMIN_EXPENSES") continue;
    const key = String(la?.name || "").trim().toLowerCase();
    if (key) nameCounts.set(key, (nameCounts.get(key) || 0) + 1);
  }
  const lineNameCounts = new Map();
  for (const ln of lines) {
    const laId = String(ln?.id || ln?.ledger_account?.id || "").trim();
    const code = String(ln?.nominal_code ?? "").trim();
    const laEntry =
      (laId && ledgerAccountsData?.byId?.get(laId)) ||
      (code && ledgerAccountsData?.byCode?.get(code)) ||
      null;
    if (!laEntry) continue;
    if (laEntry.group !== "INCOME" && laEntry.group !== "COST_OF_SALES" && laEntry.group !== "ADMIN_EXPENSES") continue;
    const baseTitle = String(ln?.name || laEntry.name || code).trim();
    if (!baseTitle) continue;
    const key = baseTitle.toLowerCase();
    lineNameCounts.set(key, (lineNameCounts.get(key) || 0) + 1);
  }

  for (const ln of lines) {
    const laId = String(ln?.id || ln?.ledger_account?.id || "").trim();
    const code = String(ln?.nominal_code ?? "").trim();
    const laEntry =
      (laId && ledgerAccountsData?.byId?.get(laId)) ||
      (code && ledgerAccountsData?.byCode?.get(code)) ||
      null;
    if (!laEntry) continue;

    const hasPeriodic = ln?.debit !== undefined || ln?.credit !== undefined;
    let debit = 0;
    let credit = 0;
    if (hasPeriodic) {
      debit = num_(ln?.debit, 0);
      credit = num_(ln?.credit, 0);
    } else {
      const openD = num_(ln?.opening_balance?.debit, 0);
      const openC = num_(ln?.opening_balance?.credit, 0);
      const closeD = num_(ln?.closing_balance?.debit, 0);
      const closeC = num_(ln?.closing_balance?.credit, 0);
      const netDelta = (closeD - closeC) - (openD - openC);
      if (netDelta >= 0) debit = netDelta;
      else credit = -netDelta;
    }

    const rawTitle = String(ln?.name || laEntry.name || code).trim();
    if (!rawTitle) continue;
    const normTitle = rawTitle.toLowerCase();
    const acctCode = code || String(laEntry.code || laEntry.displayCode || "").trim();
    const collides = (nameCounts.get(normTitle) || 0) > 1 || (lineNameCounts.get(normTitle) || 0) > 1;
    const title = collides && acctCode && !rawTitle.includes(`(${acctCode})`) ? `${rawTitle} (${acctCode})` : rawTitle;

    if (laEntry.group === "INCOME") {
      const val = round2_(credit - debit);
      if (Math.abs(val) < 0.005) continue;
      incomeRows.push({ title, val });
      sumIncome = round2_(sumIncome + val);
    } else if (laEntry.group === "COST_OF_SALES") {
      const val = round2_(debit - credit);
      if (Math.abs(val) < 0.005) continue;
      cosRows.push({ title, val });
      sumCos = round2_(sumCos + val);
    } else if (laEntry.group === "ADMIN_EXPENSES") {
      const val = round2_(debit - credit);
      if (Math.abs(val) < 0.005) continue;
      expRows.push({ title, val });
      sumExp = round2_(sumExp + val);
    }
  }

  const monthRowOrder = [];
  const valuesByTitle = new Map();
  const pushRow = (title, val) => {
    monthRowOrder.push({ title, type: "Row" });
    valuesByTitle.set(title, val.toFixed(2));
  };
  const pushSummary = (title, val) => {
    monthRowOrder.push({ title, type: "SummaryRow" });
    valuesByTitle.set(title, val.toFixed(2));
  };

  if (incomeRows.length > 0) {
    monthRowOrder.push({ title: "Income", type: "Section" });
    for (const r of incomeRows) pushRow(r.title, r.val);
    pushSummary("Total Income", sumIncome);
  }
  if (cosRows.length > 0) {
    monthRowOrder.push({ title: "Cost of Sales", type: "Section" });
    for (const r of cosRows) pushRow(r.title, r.val);
    pushSummary("Total Cost of Sales", sumCos);
  }
  const grossProfit = round2_(sumIncome - sumCos);
  pushSummary("Gross Profit", grossProfit);
  if (expRows.length > 0) {
    monthRowOrder.push({ title: "Operating Expenses", type: "Section" });
    for (const r of expRows) pushRow(r.title, r.val);
    pushSummary("Total Operating Expenses", sumExp);
  }
  pushSummary("Net Profit", round2_(grossProfit - sumExp));

  return { monthRowOrder, valuesByTitle };
}

/**
 * Fetches Sage sales invoice & credit note revenue rows for a calendar month
 * (used by `runNativeRevenueComparisonDirect`).
 */
export async function fetchSageRevenueByDateDirect_({
  accessToken,
  businessId = "",
  startDate,
  endDate,
  fetchImpl = null,
  sleepImpl = null,
}) {
  const fromStr = formatYmd_(startDate);
  const toStr = formatYmd_(endDate);
  const [invoices, creditNotes] = await Promise.all([
    fetchSagePaginated_({
      pathOrUrl: `/sales_invoices?from_date=${encodeURIComponent(fromStr)}&to_date=${encodeURIComponent(toStr)}&attributes=all`,
      accessToken,
      businessId,
      perPage: 100,
      label: "Sage Revenue Invoices",
      fetchImpl,
      sleepImpl,
    }),
    fetchSagePaginated_({
      pathOrUrl: `/sales_credit_notes?from_date=${encodeURIComponent(fromStr)}&to_date=${encodeURIComponent(toStr)}&attributes=all`,
      accessToken,
      businessId,
      perPage: 100,
      label: "Sage Revenue CreditNotes",
      fetchImpl,
      sleepImpl,
    }),
  ]);

  const rows = [];
  for (const inv of invoices) {
    const { status } = mapSageInvoiceStatus_(inv?.status?.id || inv?.status_id, inv?.outstanding_amount);
    if (status === "VOIDED") continue;
    const invId = String(inv?.id || "").trim();
    const datedOn = String(inv?.date || "").slice(0, 10);
    if (datedOn < fromStr || datedOn > toStr) continue;
    const canonicalRate = toCanonicalForeignPerHomeRateFromSage(inv?.exchange_rate, inv?.inverse_exchange_rate);
    const netHome = round2_(num_(inv?.base_currency_net_amount, num_(inv?.net_amount, 0) / canonicalRate));
    const isDraft = status === "DRAFT";
    rows.push([
      `SAGE-INV-${invId}`,
      String(inv?.contact_name || inv?.contact?.displayed_as || "").trim(),
      String(inv?.invoice_number || inv?.displayed_as || `INV-${invId}`).trim(),
      String(inv?.reference || "").trim(),
      isDraft ? 0 : netHome,
      datedOn,
      isDraft ? "DRAFT" : status,
      isDraft ? netHome : 0,
    ]);
  }
  for (const cn of creditNotes) {
    const { status } = mapSageInvoiceStatus_(cn?.status?.id || cn?.status_id, cn?.outstanding_amount);
    if (status === "VOIDED" || status === "DRAFT") continue;
    const cnId = String(cn?.id || "").trim();
    const datedOn = String(cn?.date || "").slice(0, 10);
    if (datedOn < fromStr || datedOn > toStr) continue;
    const canonicalRate = toCanonicalForeignPerHomeRateFromSage(cn?.exchange_rate, cn?.inverse_exchange_rate);
    const netHome = -Math.abs(round2_(num_(cn?.base_currency_net_amount, num_(cn?.net_amount, 0) / canonicalRate)));
    rows.push([
      `SAGE-CN-${cnId}`,
      String(cn?.contact_name || cn?.contact?.displayed_as || "").trim(),
      String(cn?.credit_note_number || cn?.displayed_as || `CN-${cnId}`).trim(),
      String(cn?.reference || "").trim(),
      netHome,
      datedOn,
      status,
      0,
    ]);
  }
  return rows;
}

/**
 * Fetches Sage `/journals` for specific FY-boundary `YYYY-MM` months (`0059`).
 */
export async function fetchSageBoundaryManualJournals_({
  accessToken,
  businessId = "",
  minStart,
  maxEnd,
  ymSet,
  fetchImpl = null,
  sleepImpl = null,
}) {
  const [ledgerData, journalList] = await Promise.all([
    fetchSageLedgerAccounts(accessToken, { businessId, fetchImpl, sleepImpl }),
    fetchSagePaginated_({
      pathOrUrl: `/journals?from_date=${encodeURIComponent(minStart)}&to_date=${encodeURIComponent(maxEnd)}&attributes=all`,
      accessToken,
      businessId,
      perPage: 100,
      label: "Sage Boundary Journals",
      fetchImpl,
      sleepImpl,
    }).catch((err) => {
      if (err?.status === 403 || err?.status === 404) return [];
      throw err;
    }),
  ]);

  const journals = [];
  for (const jnl of journalList) {
    const txnDate = String(jnl?.date || "").slice(0, 10);
    const periodYm = txnDate.slice(0, 7);
    if (!ymSet.has(periodYm)) continue;
    const jnlId = String(jnl?.id || "").trim();
    if (!jnlId) continue;
    const refStr = String(jnl?.reference || jnl?.displayed_as || `JNL-${jnlId}`).trim();
    const narration = String(jnl?.description || refStr).trim();
    const entries = Array.isArray(jnl?.journal_lines) ? jnl.journal_lines : [];
    const lines = [];

    for (let i = 0; i < entries.length; i++) {
      const jl = entries[i];
      const laId = String(jl?.ledger_account?.id || jl?.ledger_account_id || "").trim();
      const laEntry = laId ? ledgerData.byId.get(laId) : null;
      if (!laEntry) continue;
      const netDebit = round2_(num_(jl?.debit, 0) - num_(jl?.credit, 0));
      if (Math.abs(netDebit) < 0.005) continue;
      const isPlExpense = laEntry.group === "COST_OF_SALES" || laEntry.group === "ADMIN_EXPENSES";
      const isPl = isPlExpense || laEntry.group === "INCOME";
      lines.push({
        lineDescription: String(jl?.details || narration).trim(),
        lineId: String(jl?.id || i + 1).trim(),
        accountName: laEntry.displayName,
        accountCode: laEntry.displayCode,
        signedNetAmount: netDebit,
        vatAmount: 0,
        isPlAccount: isPl,
        isPlExpenseAccount: isPlExpense,
      });
    }
    if (lines.length > 0) {
      journals.push({
        tool: "sage",
        journalId: `SAGE-JNL-${jnlId}`,
        docNumber: refStr,
        txnDate,
        periodYm,
        narration,
        isAdjusting: true,
        lines,
      });
    }
  }
  return { journals, warnings: [] };
}

/**
 * Fetches Sage bank account balances + unreconciled ledger items up to `toDate`
 * (`bankReconciliationStatusService.js`).
 */
export async function fetchSageUnreconciledBankItems_({
  accessToken,
  businessId = "",
  toDate,
  fetchImpl = null,
  sleepImpl = null,
}) {
  const accounts = await fetchSageBankAccounts(accessToken, { businessId, fetchImpl, sleepImpl });
  const unreconItems = [];

  const bankTransfers = await fetchSagePaginated_({
    pathOrUrl: `/bank_transfers?to_date=${encodeURIComponent(toDate)}&attributes=all`,
    accessToken,
    businessId,
    perPage: 100,
    maxPages: 50,
    label: "Sage Unrecon BankTransfers",
    fetchImpl,
    sleepImpl,
  }).catch((err) => {
    if (err?.status === 403 || err?.status === 404) return [];
    throw err;
  });

  for (const acc of accounts) {
    if (acc.status === "ARCHIVED" || !acc.id) continue;
    const qs = `bank_account_id=${encodeURIComponent(acc.id)}&to_date=${encodeURIComponent(toDate)}&attributes=all`;
    const [otherPayments, contactPayments] = await Promise.all([
      fetchSagePaginated_({
        pathOrUrl: `/other_payments?${qs}`,
        accessToken,
        businessId,
        perPage: 100,
        maxPages: 50,
        label: `Sage Unrecon OtherPayments (${acc.id})`,
        fetchImpl,
        sleepImpl,
      }),
      fetchSagePaginated_({
        pathOrUrl: `/contact_payments?${qs}`,
        accessToken,
        businessId,
        perPage: 100,
        maxPages: 50,
        label: `Sage Unrecon ContactPayments (${acc.id})`,
        fetchImpl,
        sleepImpl,
      }),
    ]);

    for (const tr of bankTransfers) {
      if (tr?.reconciled !== false) continue;
      const fromId = String(tr?.from_bank_account?.id || tr?.from_bank_account_id || "").trim();
      const toId = String(tr?.to_bank_account?.id || tr?.to_bank_account_id || "").trim();
      if (fromId !== acc.id && toId !== acc.id) continue;
      const isIn = toId === acc.id && fromId !== acc.id;
      const amt = round2_(Math.abs(num_(tr?.base_currency_amount ?? tr?.amount, 0)));
      if (amt < 0.005) continue;
      unreconItems.push({
        id: `sage_unrecon_bt_${String(tr?.id || Math.random().toString(36).slice(2, 8))}`,
        accountId: acc.id,
        accountName: acc.name,
        date: String(tr?.date || "").slice(0, 10),
        payee: isIn
          ? String(tr?.from_bank_account?.displayed_as || "Bank transfer").trim()
          : String(tr?.to_bank_account?.displayed_as || "Bank transfer").trim(),
        description: String(tr?.description || tr?.reference || "Unreconciled bank transfer").trim(),
        amount: amt,
        signedAmount: isIn ? amt : -amt,
        direction: isIn ? "in" : "out",
        type: "Unreconciled bank transfer",
      });
    }

    for (const op of otherPayments) {
      if (op?.reconciled !== false) continue;
      const typeId = String(op?.transaction_type_id || op?.transaction_type?.id || "OTHER_PAYMENT").toUpperCase();
      const isIn = typeId === "OTHER_RECEIPT" || typeId === "OTHER_PAYMENT_REFUND";
      const amt = round2_(Math.abs(num_(op?.base_currency_total_amount ?? op?.total_amount, 0)));
      if (amt < 0.005) continue;
      unreconItems.push({
        id: `sage_unrecon_op_${String(op?.id || Math.random().toString(36).slice(2, 8))}`,
        accountId: acc.id,
        accountName: acc.name,
        date: String(op?.date || "").slice(0, 10),
        payee: String(op?.contact?.displayed_as || op?.reference || "").trim(),
        description: String(op?.displayed_as || op?.reference || "Unreconciled bank payment").trim(),
        amount: amt,
        signedAmount: isIn ? amt : -amt,
        direction: isIn ? "in" : "out",
        type: "Unreconciled bank transaction",
      });
    }

    for (const cp of contactPayments) {
      if (cp?.reconciled !== false) continue;
      const typeId = String(cp?.transaction_type_id || cp?.transaction_type?.id || "CUSTOMER_RECEIPT").toUpperCase();
      const isIn = typeId === "CUSTOMER_RECEIPT" || typeId === "VENDOR_REFUND" || typeId === "SUPPLIER_REFUND";
      const amt = round2_(Math.abs(num_(cp?.base_currency_total_amount ?? cp?.total_amount, 0)));
      if (amt < 0.005) continue;
      unreconItems.push({
        id: `sage_unrecon_cp_${String(cp?.id || Math.random().toString(36).slice(2, 8))}`,
        accountId: acc.id,
        accountName: acc.name,
        date: String(cp?.date || "").slice(0, 10),
        payee: String(cp?.contact?.displayed_as || cp?.reference || "").trim(),
        description: String(cp?.displayed_as || cp?.reference || "Unreconciled contact payment").trim(),
        amount: amt,
        signedAmount: isIn ? amt : -amt,
        direction: isIn ? "in" : "out",
        type: "Unreconciled contact payment",
      });
    }
  }

  return { accounts, unreconItems };
}
