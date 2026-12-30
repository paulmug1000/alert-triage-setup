/**
 * ============================================================================
 * FREEAGENT ACCOUNTING PULL HELPERS (`services/freeagentAccountingPullService.js`)
 * ============================================================================
 * Clean, self-contained FreeAgent API v2 ingestion module invoked by
 * `nativeAccountingPullService.js` and `nativeAccountingPlAndJournalsService.js`.
 *
 * Keeps existing Xero and QuickBooks pull functions 100% verbatim while giving
 * FreeAgent full parity for:
 *   1. Sales Invoices (`/v2/invoices?nested_invoice_items=true`) & Credit Notes
 *      (`/v2/credit_notes`) with `0069` immutable line IDs & `0074` payment tranches.
 *   2. Direct Costs across all 4 FreeAgent sources:
 *      - Supplier Bills (`/v2/bills`)
 *      - Out-of-Pocket Expenses (`/v2/expenses`, negating FreeAgent outflow sign)
 *      - Direct Bank/Card Spend (`/v2/bank_transaction_explanations`, negating outflow sign)
 *      - Manual Journals (`/v2/journal_sets`, attaching `_journalMeta` for `0059`)
 *   3. Monthly Trial Balance P&L (`/v2/accounting/trial_balance/summary` + `/v2/categories`)
 *   4. EoM Revenue Check (`/v2/invoices` + `/v2/credit_notes` by date range)
 *   5. Targeted FY-Boundary Manual Journals (`/v2/journal_sets`)
 *
 * FX Convention:
 *   FreeAgent API `exchange_rate` is home-per-foreign (`native * faRate = home`).
 *   - Invoices store native amounts + canonical foreign-per-home `currency_rate`
 *     (`1 / faRate`), matching Xero `InvFromApp` 1:1.
 *   - Direct costs store pre-converted home amounts (`native * faRate`) + canonical
 *     foreign-per-home `currency_rate` (`1 / faRate`), matching Xero `JnlsFromApp` 1:1.
 * ============================================================================
 */

import crypto from "node:crypto";
import { toCanonicalForeignPerHomeRateFromFreeAgent } from "../utils/accountingProviderRegistry.js";
import { clampCreditNoteDueAndPaid } from "../utils/accountingFx.js";
import {
  extractFreeAgentIdFromUrl,
  fetchFreeAgentAllBankExplanations,
  fetchFreeAgentBankAccounts,
  fetchFreeAgentCategories,
  fetchFreeAgentContactsMap,
  fetchFreeAgentPaginated_,
  getFreeAgentBaseUrl,
  normalizeFreeAgentResourceUrl,
} from "./freeagentService.js";
import { defaultSleepMs } from "./nativeConnectorUtils.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/freeagentAccountingPullService.js must never run in browser code."
  );
}

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function num_(v, fb = 0) {
  const n = parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n : fb;
}

function formatYmd_(dateObj) {
  if (!(dateObj instanceof Date) || Number.isNaN(dateObj.getTime())) return "";
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, "0");
  const d = String(dateObj.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function lookupFreeAgentCat_(categoriesData, urlOrId) {
  if (!categoriesData || !urlOrId) return null;
  const raw = String(urlOrId).trim();
  const norm = normalizeFreeAgentResourceUrl(raw);
  const id = extractFreeAgentIdFromUrl(raw);
  return (
    categoriesData.byUrl?.get(raw) ||
    (norm ? categoriesData.byUrl?.get(norm) : null) ||
    (id ? categoriesData.byId?.get(id) : null) ||
    null
  );
}

function lookupFreeAgentContact_(contactsMap, urlOrId) {
  if (!contactsMap || !urlOrId) return null;
  const raw = String(urlOrId).trim();
  const norm = normalizeFreeAgentResourceUrl(raw);
  const id = extractFreeAgentIdFromUrl(raw);
  return (
    contactsMap.get(raw) ||
    (norm ? contactsMap.get(norm) : null) ||
    (id ? contactsMap.get(id) : null) ||
    null
  );
}

function mapFreeAgentInvoiceStatus_(rawStatus) {
  const s = String(rawStatus || "").trim().toLowerCase();
  if (s === "draft" || s === "scheduled to email") {
    return { status: "DRAFT", sentToContact: false };
  }
  if (s === "paid" || s === "zero value" || s === "refunded") {
    return { status: "PAID", sentToContact: true };
  }
  if (s === "written-off" || s === "cancelled" || s === "deleted") {
    return { status: "VOIDED", sentToContact: true };
  }
  // Open, Overdue, Part-paid
  return { status: "AUTHORISED", sentToContact: true };
}

function mapFreeAgentBillStatus_(rawStatus) {
  const s = String(rawStatus || "").trim().toLowerCase();
  if (s === "paid" || s === "zero value") return "PAID";
  if (s === "written-off" || s === "cancelled" || s === "deleted") return "VOIDED";
  return "AUTHORISED";
}

function normalizeCategoryGroupToXeroType_(group) {
  if (group === "COST_OF_SALES") return { accountType: "DIRECTCOSTS", accountClass: "EXPENSE" };
  if (group === "ADMIN_EXPENSES") return { accountType: "EXPENSE", accountClass: "EXPENSE" };
  if (group === "INCOME") return { accountType: "REVENUE", accountClass: "REVENUE" };
  return { accountType: "", accountClass: "" };
}

/**
 * Builds rich `bill_details` metadata for FreeAgent supplier bills, out-of-pocket
 * expenses, direct bank spend explanations, and manual journal lines.
 */
export function buildFreeAgentBillDetails_({
  entityType = "FA_BILL",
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
  faExchangeRate = 1,
  subTotalNative = 0,
  taxTotalNative = 0,
  totalNative = 0,
  amountPaidNative = 0,
  amountDueNative = 0,
  hasAttachments = null,
  payments = [],
  billLines = [],
} = {}) {
  const faRate = Number(faExchangeRate) > 0 ? Number(faExchangeRate) : 1;
  const canonicalRate = toCanonicalForeignPerHomeRateFromFreeAgent(faRate);
  const curr = String(currencyCode || "GBP").trim().toUpperCase() || "GBP";

  return {
    provider: "freeagent",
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
      currencyRate: canonicalRate,
    },
    billLines: Array.isArray(billLines) ? billLines.slice(0, 40) : [],
    billLinesTruncated: Array.isArray(billLines) && billLines.length > 40,
  };
}

/**
 * Fetches FreeAgent sales invoices and credit notes into Pulse's canonical
 * 21-column `InvFromApp` matrix shape (`0069` line IDs + `0074` payment tranches).
 */
export async function fetchFreeAgentInvoicesRows_({
  accessToken,
  cutoffDate,
  classifyInvoiceRechargedLineFn,
  summarizeInvoiceLineBreakdownFn,
  fetchImpl = null,
  sleepImpl = null,
}) {
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const cutoffMs = cutoffDate instanceof Date && !Number.isNaN(cutoffDate.getTime()) ? cutoffDate.getTime() : 0;
  const cutoffYmd = cutoffMs > 0 ? formatYmd_(new Date(cutoffMs)) : "";

  const [categoriesData, contactsMap, invoices, creditNotes, allExplanations] = await Promise.all([
    fetchFreeAgentCategories(accessToken, { fetchImpl, sleepImpl: sleeper }).catch(() => ({
      all: [],
      byUrl: new Map(),
      byCode: new Map(),
      byId: new Map(),
    })),
    fetchFreeAgentContactsMap(accessToken, { fetchImpl, sleepImpl: sleeper }).catch(() => new Map()),
    fetchFreeAgentPaginated_({
      pathOrUrl: "/invoices?nested_invoice_items=true&view=all",
      accessToken,
      collectionKey: "invoices",
      label: "FreeAgent Invoices",
      fetchImpl,
      sleepImpl: sleeper,
    }),
    fetchFreeAgentPaginated_({
      pathOrUrl: "/credit_notes?nested_credit_note_items=true",
      accessToken,
      collectionKey: "credit_notes",
      label: "FreeAgent CreditNotes",
      fetchImpl,
      sleepImpl: sleeper,
    }),
    cutoffYmd
      ? fetchFreeAgentAllBankExplanations({
          accessToken,
          fromDate: cutoffYmd,
          label: "FreeAgent Invoice Explanations",
          fetchImpl,
          sleepImpl: sleeper,
        })
      : Promise.resolve([]),
  ]);

  // Group linked invoice payments from bank_transaction_explanations (`0074` tranches)
  const paymentsByInvUrl = new Map();
  for (const ex of allExplanations) {
    const invUrl = normalizeFreeAgentResourceUrl(ex?.paid_invoice || "");
    if (!invUrl) continue;
    const payValRaw =
      ex?.foreign_currency_value !== undefined && ex?.foreign_currency_value !== null && String(ex.foreign_currency_value).trim() !== ""
        ? ex.foreign_currency_value
        : ex?.gross_value;
    const grossVal = num_(payValRaw, 0);
    if (Math.abs(grossVal) <= 0.005) continue;
    const pDate = String(ex?.dated_on || "").slice(0, 10);
    const pId = extractFreeAgentIdFromUrl(ex?.url);
    const faRate = num_(ex?.exchange_rate, 1) || 1;
    if (!paymentsByInvUrl.has(invUrl)) paymentsByInvUrl.set(invUrl, []);
    paymentsByInvUrl.get(invUrl).push({
      paymentId: pId ? `FA-PAY-${pId}` : "",
      date: pDate,
      amount: round2_(grossVal),
      currencyRate: toCanonicalForeignPerHomeRateFromFreeAgent(faRate),
    });
  }

  const mappedData = [];

  for (const inv of invoices) {
    const { status, sentToContact } = mapFreeAgentInvoiceStatus_(inv?.status);
    if (status === "VOIDED") continue;

    const invId = extractFreeAgentIdFromUrl(inv?.url);
    if (!invId) continue;

    const datedOn = String(inv?.dated_on || "").slice(0, 10);
    const dueOn = String(inv?.due_on || datedOn).slice(0, 10);
    const paidOnDirect = String(inv?.paid_on || "").slice(0, 10);
    const linkedPayments = paymentsByInvUrl.get(normalizeFreeAgentResourceUrl(inv?.url || "")) || [];
    const latestPayDate = linkedPayments.reduce(
      (max, p) => (p.date && p.date > max ? p.date : max),
      paidOnDirect
    );

    const invDateMs = datedOn ? Date.parse(datedOn) : NaN;
    const paidDateMs = latestPayDate ? Date.parse(latestPayDate) : NaN;
    const dueVal = Math.max(0, num_(inv?.due_value, 0));

    // Match Xero cutoff retention: keep >= cutoff, open authorised, or settled >= cutoff
    if (cutoffMs > 0 && Number.isFinite(invDateMs) && invDateMs < cutoffMs) {
      const keepOpen = status === "AUTHORISED" && dueVal > 0.01;
      const keepPaid = Number.isFinite(paidDateMs) && paidDateMs >= cutoffMs;
      if (!keepOpen && !keepPaid) continue;
    }

    const totalVal = round2_(num_(inv?.total_value, 0));
    const netVal = round2_(num_(inv?.net_value, 0));
    const taxVal = round2_(num_(inv?.sales_tax_value, totalVal - netVal));
    const paidVal = round2_(num_(inv?.paid_value, Math.max(0, totalVal - dueVal)));
    const faRate = num_(inv?.exchange_rate, 1) || 1;
    const canonicalRate = toCanonicalForeignPerHomeRateFromFreeAgent(faRate);
    const currencyCode = String(inv?.currency || "GBP").trim().toUpperCase() || "GBP";

    const contactEntry = lookupFreeAgentContact_(contactsMap, inv?.contact);
    const contactName = contactEntry?.name || String(inv?.contact_name || "Unknown Client").trim();
    const invoiceNumber = String(inv?.reference || `INV-${invId}`).trim();

    const rawItems = Array.isArray(inv?.invoice_items) ? inv.invoice_items : [];
    const lineEntries = rawItems.map((item, idx) => {
      const catEntry = lookupFreeAgentCat_(categoriesData, item?.category);
      const xType = normalizeCategoryGroupToXeroType_(catEntry?.group);
      const qty = num_(item?.quantity, 1);
      const price = num_(item?.price, 0);
      const lineNet = round2_(qty * price);
      const lineTaxRate = num_(item?.sales_tax_rate, 0);
      const lineTax = round2_(num_(item?.sales_tax_value, lineTaxRate > 0 ? lineNet * (lineTaxRate / 100) : 0));
      const cls = classifyInvoiceRechargedLineFn({
        description: String(item?.description || ""),
        accountCode: catEntry?.displayCode || "",
        accountName: catEntry?.name || "",
        accountType: xType.accountType,
        accountClass: xType.accountClass,
        itemName: String(item?.item_type || ""),
        isLinkedExpense: Boolean(item?.is_rebilled_expense),
      });
      const itemId = extractFreeAgentIdFromUrl(item?.url) || String(idx + 1);
      return {
        lineId: `FA-INV-${invId}-L${itemId}`,
        description: String(item?.description || "").trim(),
        netAmount: lineNet,
        taxAmount: lineTax,
        accountCode: catEntry?.displayCode || "",
        accountName: catEntry?.name || "",
        isRecharged: cls.isRecharged,
        reason: cls.reason,
      };
    });

    const summary = summarizeInvoiceLineBreakdownFn(lineEntries);
    const referenceText = String(inv?.comments || inv?.project_name || rawItems[0]?.description || "").trim();

    mappedData.push([
      `FA-INV-${invId}`,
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
    const { status, sentToContact } = mapFreeAgentInvoiceStatus_(cn?.status);
    if (status === "VOIDED" || status === "DRAFT") continue;

    const cnId = extractFreeAgentIdFromUrl(cn?.url);
    if (!cnId) continue;

    const datedOn = String(cn?.dated_on || "").slice(0, 10);
    const paidOn = String(cn?.paid_on || "").slice(0, 10);
    const absDuePre = Math.abs(round2_(num_(cn?.due_value, 0)));
    const cnDateMs = datedOn ? Date.parse(datedOn) : NaN;
    const paidMs = paidOn ? Date.parse(paidOn) : NaN;
    const isStillOpenOrSettledInWindow =
      (status === "AUTHORISED" && absDuePre > 0.01) ||
      (Number.isFinite(paidMs) && cutoffMs > 0 && paidMs >= cutoffMs);
    if (cutoffMs > 0 && Number.isFinite(cnDateMs) && cnDateMs < cutoffMs && !isStillOpenOrSettledInWindow) {
      continue;
    }

    const absTotal = Math.abs(round2_(num_(cn?.total_value, 0)));
    const absNet = Math.abs(round2_(num_(cn?.net_value, 0)));
    const absTax = Math.abs(round2_(num_(cn?.sales_tax_value, absTotal - absNet)));
    const absDue = Math.abs(round2_(num_(cn?.due_value, 0)));
    const absPaid = Math.max(0, round2_(absTotal - absDue));
    const faRate = num_(cn?.exchange_rate, 1) || 1;
    const canonicalRate = toCanonicalForeignPerHomeRateFromFreeAgent(faRate);
    const currencyCode = String(cn?.currency || "GBP").trim().toUpperCase() || "GBP";

    const contactEntry = lookupFreeAgentContact_(contactsMap, cn?.contact);
    const contactName = contactEntry?.name || String(cn?.contact_name || "Unknown Client").trim();
    const cnNumber = String(cn?.reference || `CN-${cnId}`).trim();

    const rawItems = Array.isArray(cn?.credit_note_items) ? cn.credit_note_items : [];
    const lineEntries = rawItems.map((item, idx) => {
      const catEntry = lookupFreeAgentCat_(categoriesData, item?.category);
      const xType = normalizeCategoryGroupToXeroType_(catEntry?.group);
      const qty = Math.abs(num_(item?.quantity, 1));
      const price = Math.abs(num_(item?.price, 0));
      const lineNet = -round2_(qty * price);
      const lineTaxRate = Math.abs(num_(item?.sales_tax_rate, 0));
      const absLineTax = Math.abs(
        num_(item?.sales_tax_value, lineTaxRate > 0 ? Math.abs(lineNet) * (lineTaxRate / 100) : 0)
      );
      const cls = classifyInvoiceRechargedLineFn({
        description: String(item?.description || ""),
        accountCode: catEntry?.displayCode || "",
        accountName: catEntry?.name || "",
        accountType: xType.accountType,
        accountClass: xType.accountClass,
        itemName: String(item?.item_type || ""),
        isLinkedExpense: Boolean(item?.is_rebilled_expense),
      });
      const itemId = extractFreeAgentIdFromUrl(item?.url) || String(idx + 1);
      return {
        lineId: `FA-CN-${cnId}-L${itemId}`,
        description: String(item?.description || "").trim(),
        netAmount: lineNet,
        taxAmount: absLineTax > 0 ? -round2_(absLineTax) : 0,
        accountCode: catEntry?.displayCode || "",
        accountName: catEntry?.name || "",
        isRecharged: cls.isRecharged,
        reason: cls.reason,
      };
    });

    const summary = summarizeInvoiceLineBreakdownFn(lineEntries, { allowNegative: true });
    const isRefundedCn = String(cn?.status || "").trim().toLowerCase() === "refunded";
    const cnMetaJson = JSON.stringify({
      isCreditNote: true,
      allocatedInvoiceNumbers: [],
      allocatedInvoiceIds: [],
      allocationDates: datedOn ? [datedOn] : [],
      hasCashRefund: isRefundedCn,
      refundPaymentDates: isRefundedCn && paidOn ? [paidOn] : [],
      remainingCredit: absDue,
    });

    mappedData.push([
      `FA-CN-${cnId}`,
      contactName,
      cnNumber,
      String(cn?.comments || "").trim(),
      "ACCRECCREDIT",
      datedOn,
      datedOn,
      status,
      absDue > 0 ? -absDue : 0,
      absPaid > 0 ? -absPaid : 0,
      absTotal > 0 ? -absTotal : 0,
      status === "PAID" ? (paidOn || datedOn) : paidOn,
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
 * Fetches FreeAgent direct costs across all 4 sources:
 *   1. `/bills` (supplier bills, line-split when `bill_items` exists)
 *   2. `/expenses` (out-of-pocket staff/director expenses; outflow negated to `+`)
 *   3. `/bank_transaction_explanations` (direct bank/card spend; outflow negated to `+`)
 *   4. `/journal_sets` (manual journals; attaches non-enumerable `_journalMeta` for `0059`)
 *
 * Pre-converts foreign amounts into home currency (`native * faExchangeRate`)
 * and stores canonical foreign-per-home `currencyRate`, matching Xero `JnlsFromApp` 1:1.
 */
export async function fetchFreeAgentCostTransactions_({
  targetCodes = [],
  accessToken,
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

  const [categoriesData, contactsMap, recentBills, openBills, expenses, explanations, journalSets] =
    await Promise.all([
      fetchFreeAgentCategories(accessToken, { fetchImpl, sleepImpl: sleeper }),
      fetchFreeAgentContactsMap(accessToken, { fetchImpl, sleepImpl: sleeper }).catch(() => new Map()),
      fetchFreeAgentPaginated_({
        pathOrUrl: `/bills?from_date=${encodeURIComponent(cutoffYmd)}&nested_bill_items=true`,
        accessToken,
        collectionKey: "bills",
        label: "FreeAgent Bills",
        fetchImpl,
        sleepImpl: sleeper,
      }),
      fetchFreeAgentPaginated_({
        pathOrUrl: "/bills?view=open_or_overdue&nested_bill_items=true",
        accessToken,
        collectionKey: "bills",
        label: "FreeAgent Open Bills",
        fetchImpl,
        sleepImpl: sleeper,
      }),
      fetchFreeAgentPaginated_({
        pathOrUrl: `/expenses?from_date=${encodeURIComponent(cutoffYmd)}`,
        accessToken,
        collectionKey: "expenses",
        label: "FreeAgent Expenses",
        fetchImpl,
        sleepImpl: sleeper,
      }),
      fetchFreeAgentAllBankExplanations({
        accessToken,
        fromDate: cutoffYmd,
        label: "FreeAgent Bank Spend",
        fetchImpl,
        sleepImpl: sleeper,
      }),
      fetchFreeAgentPaginated_({
        pathOrUrl: `/journal_sets?from_date=${encodeURIComponent(cutoffYmd)}`,
        accessToken,
        collectionKey: "journal_sets",
        label: "FreeAgent Journal Sets",
        fetchImpl,
        sleepImpl: sleeper,
      }).catch((err) => {
        if (err?.status === 403 || err?.status === 404) return [];
        throw err;
      }),
    ]);

  const shouldIncludeCat = (catEntry) => {
    if (!catEntry) return false;
    if (fetchAllExpenses) {
      return catEntry.group === "COST_OF_SALES" || catEntry.group === "ADMIN_EXPENSES";
    }
    return (
      targetCodeSet.has(catEntry.code) ||
      targetCodeSet.has(catEntry.displayCode) ||
      targetCodeSet.has(catEntry.name) ||
      targetCodeSet.has(catEntry.displayName)
    );
  };

  // Index bill payments from bank explanations (native bill currency when available)
  const billPaymentsByUrl = new Map();
  for (const ex of explanations) {
    const billUrl = normalizeFreeAgentResourceUrl(ex?.paid_bill || "");
    if (!billUrl) continue;
    const pDate = String(ex?.dated_on || "").slice(0, 10);
    const payValRaw =
      ex?.foreign_currency_value !== undefined && ex?.foreign_currency_value !== null && String(ex.foreign_currency_value).trim() !== ""
        ? ex.foreign_currency_value
        : ex?.gross_value;
    const pAmt = -num_(payValRaw, 0);
    if (Math.abs(pAmt) <= 0.005) continue;
    const pId = extractFreeAgentIdFromUrl(ex?.url);
    const faRate = num_(ex?.exchange_rate, 1) || 1;
    if (!billPaymentsByUrl.has(billUrl)) billPaymentsByUrl.set(billUrl, []);
    billPaymentsByUrl.get(billUrl).push({
      paymentId: pId ? `FA-BPAY-${pId}` : "",
      date: pDate,
      amount: round2_(pAmt),
      currencyRate: toCanonicalForeignPerHomeRateFromFreeAgent(faRate),
    });
  }

  const allRows = [];
  const seenIds = new Set();

  const registerRow = (rowArr, extId, metaObj) => {
    if (!extId || seenIds.has(extId)) return;
    seenIds.add(extId);
    rowArr[8] = extId;
    if (metaByExternalId instanceof Map && metaObj) {
      metaByExternalId.set(extId, metaObj);
    }
    allRows.push(rowArr);
  };

  const resolveLegacyOrLineId = (parentKey, lineKey) => {
    if (legacyParentIds instanceof Set && legacyParentIds.has(String(parentKey).toLowerCase())) {
      return parentKey;
    }
    return lineKey;
  };

  // 1. Supplier Bills (deduplicated)
  const billsById = new Map();
  for (const b of [...recentBills, ...openBills]) {
    const id = extractFreeAgentIdFromUrl(b?.url);
    if (id && !billsById.has(id)) billsById.set(id, b);
  }

  for (const [billId, bill] of billsById.entries()) {
    const status = mapFreeAgentBillStatus_(bill?.status);
    if (status === "VOIDED") continue;
    const contactEntry = lookupFreeAgentContact_(contactsMap, bill?.contact);
    const supplier = contactEntry?.name || String(bill?.contact_name || "").trim();
    const datedOn = String(bill?.dated_on || "").slice(0, 10);
    const dueOn = String(bill?.due_on || datedOn).slice(0, 10);
    const billPayments = billPaymentsByUrl.get(normalizeFreeAgentResourceUrl(bill?.url || "")) || [];
    const latestPaidDate = billPayments.reduce(
      (max, p) => (p.date && p.date > max ? p.date : max),
      String(bill?.paid_on || "").slice(0, 10)
    );
    const faRate = num_(bill?.exchange_rate, 1) || 1;
    const canonicalRate = toCanonicalForeignPerHomeRateFromFreeAgent(faRate);
    const currCode = String(bill?.currency || "GBP").trim().toUpperCase() || "GBP";
    const totalNative = num_(bill?.total_value, 0);
    const rawDue = num_(bill?.due_value, totalNative);
    const { amountDue: dueNative, amountPaid: paidNative } =
      status === "PAID"
        ? clampCreditNoteDueAndPaid(totalNative, 0)
        : clampCreditNoteDueAndPaid(totalNative, rawDue);
    const hasAttachments = Boolean(bill?.attachment?.url);

    const rawItems = Array.isArray(bill?.bill_items) && bill.bill_items.length > 0
      ? bill.bill_items
      : [
          {
            url: `${bill?.url || ""}/items/1`,
            category: bill?.category,
            description: bill?.comments || bill?.reference || "Bill",
            total_value: totalNative,
            sales_tax_value: num_(bill?.sales_tax_value, 0),
          },
        ];

    const mappedBillLines = rawItems.map((it, idx) => {
      const catEntry = lookupFreeAgentCat_(categoriesData, it?.category);
      const lineGrossNative = num_(it?.total_value, 0);
      const lineTaxNative = num_(it?.sales_tax_value, 0);
      const lineNetNative = round2_(lineGrossNative - lineTaxNative);
      const itemId = extractFreeAgentIdFromUrl(it?.url) || String(idx + 1);
      return {
        lineId: `FA-BILL-${billId}-L${itemId}`,
        description: String(it?.description || bill?.comments || "Bill").replace(/[\r\n]+/g, " - ").trim(),
        accountCode: catEntry?.displayCode || "",
        accountName: catEntry?.name || "",
        amount: lineNetNative,
        taxAmount: round2_(lineTaxNative),
        amountGbp: round2_(lineNetNative * faRate),
        taxAmountGbp: round2_(lineTaxNative * faRate),
        catEntry,
        lineGrossNative,
        isCurrentLine: false,
      };
    });

    const billTotalAbs = mappedBillLines.reduce((s, l) => s + Math.abs(l.lineGrossNative), 0) || Math.abs(totalNative) || 1;

    for (let li = 0; li < mappedBillLines.length; li++) {
      const ml = mappedBillLines[li];
      if (!shouldIncludeCat(ml.catEntry)) continue;
      const share = Math.abs(ml.lineGrossNative) / billTotalAbs;
      const netHome = round2_(ml.amount * faRate);
      const vatHome = round2_(ml.taxAmount * faRate);
      const grossHome = round2_(netHome + vatHome);
      const dueHome = status === "PAID" ? 0 : round2_(dueNative * share * faRate);
      const paidHome = status === "PAID" ? grossHome : round2_(paidNative * share * faRate);
      const rawDesc = ml.description || "Bill";
      const desc = supplier && !rawDesc.toLowerCase().startsWith(supplier.toLowerCase())
        ? `${supplier} (${rawDesc})`
        : rawDesc;
      const extId = resolveLegacyOrLineId(`FA-BILL-${billId}`, ml.lineId);

      const rowArr = [
        datedOn,
        desc,
        netHome,
        vatHome,
        grossHome,
        String(bill?.reference || "").trim(),
        ml.catEntry.displayName,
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
        entityType: "FA_BILL",
        parentId: `FA-BILL-${billId}`,
        accountCode: ml.catEntry.displayCode,
        billDetails: buildFreeAgentBillDetails_({
          entityType: "FA_BILL",
          parentId: `FA-BILL-${billId}`,
          lineId: ml.lineId,
          supplierName: supplier,
          lineDescription: rawDesc,
          invoiceNumber: String(bill?.reference || "").trim(),
          reference: String(bill?.reference || "").trim(),
          accountCode: ml.catEntry.displayCode,
          accountName: ml.catEntry.name,
          currencyCode: currCode,
          faExchangeRate: faRate,
          subTotalNative: round2_(totalNative - num_(bill?.sales_tax_value, 0)),
          taxTotalNative: round2_(num_(bill?.sales_tax_value, 0)),
          totalNative: round2_(totalNative),
          amountPaidNative: paidNative,
          amountDueNative: dueNative,
          hasAttachments,
          payments: billPayments,
          billLines: mappedBillLines.map((bl, bi) => ({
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

  // 2. Out-of-Pocket Expenses (FreeAgent `gross_value` is negative for normal spend -> negate!)
  // Prefer `native_gross_value` / `native_sales_tax_value` for home currency since `/v2/expenses` omits `exchange_rate`.
  for (const exp of expenses) {
    const expId = extractFreeAgentIdFromUrl(exp?.url);
    if (!expId) continue;
    const catEntry = lookupFreeAgentCat_(categoriesData, exp?.category);
    if (!shouldIncludeCat(catEntry)) continue;

    const datedOn = String(exp?.dated_on || "").slice(0, 10);
    const grossNative = -num_(exp?.gross_value, 0); // negate: outflow becomes +
    const taxNative = -num_(exp?.sales_tax_value, 0);
    const netNative = round2_(grossNative - taxNative);
    const hasNativeGross =
      exp?.native_gross_value !== undefined &&
      exp?.native_gross_value !== null &&
      String(exp.native_gross_value).trim() !== "";
    let grossHome;
    let vatHome;
    let netHome;
    let faRate;
    if (hasNativeGross) {
      grossHome = round2_(-num_(exp.native_gross_value, 0));
      const hasNativeTax =
        exp?.native_sales_tax_value !== undefined &&
        exp?.native_sales_tax_value !== null &&
        String(exp.native_sales_tax_value).trim() !== "";
      vatHome = hasNativeTax ? round2_(-num_(exp.native_sales_tax_value, 0)) : round2_(taxNative);
      netHome = round2_(grossHome - vatHome);
      faRate = Math.abs(grossNative) > 0.005 ? Math.abs(grossHome / grossNative) : (num_(exp?.exchange_rate, 1) || 1);
    } else {
      faRate = num_(exp?.exchange_rate, 1) || 1;
      netHome = round2_(netNative * faRate);
      vatHome = round2_(taxNative * faRate);
      grossHome = round2_(netHome + vatHome);
    }
    const canonicalRate = toCanonicalForeignPerHomeRateFromFreeAgent(faRate);
    const currCode = String(exp?.currency || "GBP").trim().toUpperCase() || "GBP";
    const rawDesc = String(exp?.description || "Out-of-pocket expense").replace(/[\r\n]+/g, " - ").trim();
    const extId = `FA-EXP-${expId}`;

    const rowArr = [
      datedOn,
      rawDesc,
      netHome,
      vatHome,
      grossHome,
      String(exp?.reference || "Expense claim").trim(),
      catEntry.displayName,
      "PAID",
      extId,
      datedOn,
      currCode,
      canonicalRate,
      0,
      grossHome,
      datedOn,
    ];
    registerRow(rowArr, extId, {
      entityType: "FA_EXPENSE",
      parentId: extId,
      accountCode: catEntry.displayCode,
      billDetails: buildFreeAgentBillDetails_({
        entityType: "FA_EXPENSE",
        parentId: extId,
        lineId: extId,
        supplierName: "Expense claim",
        lineDescription: rawDesc,
        reference: "Expense claim",
        accountCode: catEntry.displayCode,
        accountName: catEntry.name,
        currencyCode: currCode,
        faExchangeRate: faRate,
        subTotalNative: netNative,
        taxTotalNative: taxNative,
        totalNative: grossNative,
        amountPaidNative: grossNative,
        amountDueNative: 0,
        hasAttachments: Boolean(exp?.attachment?.url),
        billLines: [
          {
            lineId: extId,
            description: rawDesc,
            accountCode: catEntry.displayCode,
            accountName: catEntry.name,
            amount: netNative,
            taxAmount: taxNative,
            amountGbp: netHome,
            taxAmountGbp: vatHome,
            isCurrentLine: true,
          },
        ],
      }),
    });
  }

  // 3. Direct Bank / Card Spend Explanations (exclude settlements, user payouts & transfers)
  for (const ex of explanations) {
    if (
      ex?.paid_bill ||
      ex?.paid_invoice ||
      ex?.paid_user ||
      ex?.is_money_paid_to_user ||
      ex?.transfer_bank_account ||
      ex?.linked_transfer_explanation ||
      /transfer/i.test(String(ex?.type || ""))
    ) {
      continue;
    }
    const exId = extractFreeAgentIdFromUrl(ex?.url);
    if (!exId) continue;
    const catEntry = lookupFreeAgentCat_(categoriesData, ex?.category);
    if (!shouldIncludeCat(catEntry)) continue;

    const datedOn = String(ex?.dated_on || "").slice(0, 10);
    const hasForeignVal =
      ex?.foreign_currency_value !== undefined &&
      ex?.foreign_currency_value !== null &&
      String(ex.foreign_currency_value).trim() !== "";
    let grossNative;
    let taxNative;
    let netNative;
    let grossHome;
    let vatHome;
    let netHome;
    let faRate;
    if (hasForeignVal) {
      // `ex.gross_value` is already in bank/home currency when `foreign_currency_value` is present
      grossHome = round2_(-num_(ex?.gross_value, 0));
      vatHome = round2_(-num_(ex?.sales_tax_value, 0));
      netHome = round2_(grossHome - vatHome);
      grossNative = round2_(-num_(ex.foreign_currency_value, 0));
      faRate = Math.abs(grossNative) > 0.005 ? Math.abs(grossHome / grossNative) : (num_(ex?.exchange_rate, 1) || 1);
      taxNative = Math.abs(faRate) > 0.0001 ? round2_(vatHome / faRate) : vatHome;
      netNative = round2_(grossNative - taxNative);
    } else {
      grossNative = -num_(ex?.gross_value, 0); // negate: money out becomes +
      taxNative = -num_(ex?.sales_tax_value, 0);
      netNative = round2_(grossNative - taxNative);
      faRate = num_(ex?.exchange_rate, 1) || 1;
      netHome = round2_(netNative * faRate);
      vatHome = round2_(taxNative * faRate);
      grossHome = round2_(netHome + vatHome);
    }
    const canonicalRate = toCanonicalForeignPerHomeRateFromFreeAgent(faRate);
    const currCode = String(
      (hasForeignVal ? ex?.foreign_currency_type || ex?.currency : ex?.currency) ||
        ex?._bankAccountCurrency ||
        "GBP"
    )
      .trim()
      .toUpperCase() || "GBP";
    const contactEntry = lookupFreeAgentContact_(contactsMap, ex?.contact);
    const supplier = contactEntry?.name || "";
    const rawDesc = String(ex?.description || "Direct spend").replace(/[\r\n]+/g, " - ").trim();
    const desc = supplier && !rawDesc.toLowerCase().startsWith(supplier.toLowerCase())
      ? `${supplier} (${rawDesc})`
      : rawDesc;
    const extId = `FA-BTX-${exId}`;

    const rowArr = [
      datedOn,
      desc,
      netHome,
      vatHome,
      grossHome,
      String(ex?.reference || "").trim(),
      catEntry.displayName,
      "PAID",
      extId,
      datedOn,
      currCode,
      canonicalRate,
      0,
      grossHome,
      datedOn,
    ];
    registerRow(rowArr, extId, {
      entityType: "FA_BANK_SPEND",
      parentId: extId,
      accountCode: catEntry.displayCode,
      billDetails: buildFreeAgentBillDetails_({
        entityType: "FA_BANK_SPEND",
        parentId: extId,
        lineId: extId,
        supplierName: supplier,
        lineDescription: rawDesc,
        reference: String(ex?.reference || "").trim(),
        accountCode: catEntry.displayCode,
        accountName: catEntry.name,
        currencyCode: currCode,
        faExchangeRate: faRate,
        subTotalNative: netNative,
        taxTotalNative: taxNative,
        totalNative: grossNative,
        amountPaidNative: grossNative,
        amountDueNative: 0,
        hasAttachments: Boolean(ex?.attachment?.url || (Array.isArray(ex?.attachments) && ex.attachments.length > 0)),
        billLines: [
          {
            lineId: extId,
            description: rawDesc,
            accountCode: catEntry.displayCode,
            accountName: catEntry.name,
            amount: netNative,
            taxAmount: taxNative,
            amountGbp: netHome,
            taxAmountGbp: vatHome,
            isCurrentLine: true,
          },
        ],
      }),
    });
  }

  // 4. Manual Journals (`journal_sets`) — attach `_journalMeta` for `0059` boundary hold
  for (const js of journalSets) {
    const jnlId = extractFreeAgentIdFromUrl(js?.url);
    if (!jnlId) continue;
    const datedOn = String(js?.dated_on || "").slice(0, 10);
    const narration = String(js?.description || "").replace(/[\r\n]+/g, " - ").trim();
    const entries = Array.isArray(js?.journal_entries) ? js.journal_entries : [];

    for (let ei = 0; ei < entries.length; ei++) {
      const je = entries[ei];
      const catEntry = lookupFreeAgentCat_(categoriesData, je?.category);
      if (!shouldIncludeCat(catEntry)) continue;

      const debitVal = round2_(num_(je?.debit_value, 0));
      if (Math.abs(debitVal) < 0.005) continue;

      const entryId = extractFreeAgentIdFromUrl(je?.url);
      const hash8 = crypto
        .createHash("sha256")
        .update(`${catEntry.displayCode}|${debitVal.toFixed(2)}|${String(je?.description || narration).slice(0, 80)}`)
        .digest("hex")
        .slice(0, 8);
      const extId = `FA-JNL-${jnlId}-L${entryId || hash8}`;
      const lineDesc = String(je?.description || narration || "Manual journal").replace(/[\r\n]+/g, " - ").trim();

      const rowArr = [
        datedOn,
        lineDesc,
        debitVal,
        0,
        debitVal,
        "Manual Journal",
        catEntry.displayName,
        "PAID",
        extId,
        datedOn,
        "GBP",
        1,
        0,
        debitVal,
        datedOn,
      ];
      Object.defineProperty(rowArr, "_journalMeta", {
        value: {
          isManualJournal: true,
          tool: "freeagent",
          journalId: `FA-JNL-${jnlId}`,
          docNumber: `JNL-${jnlId}`,
          narration,
          lineDescription: lineDesc,
          lineId: entryId || hash8,
          postingType: debitVal >= 0 ? "Debit" : "Credit",
          isAdjusting: true,
          isPlExpenseAccount: catEntry.group === "COST_OF_SALES" || catEntry.group === "ADMIN_EXPENSES",
          txnDate: datedOn,
        },
        enumerable: false,
        configurable: true,
      });
      registerRow(rowArr, extId, {
        entityType: "FA_JOURNAL",
        parentId: `FA-JNL-${jnlId}`,
        accountCode: catEntry.displayCode,
        billDetails: buildFreeAgentBillDetails_({
          entityType: "FA_JOURNAL",
          parentId: `FA-JNL-${jnlId}`,
          lineId: extId,
          memo: narration,
          lineDescription: lineDesc,
          reference: "Manual Journal",
          accountCode: catEntry.displayCode,
          accountName: catEntry.name,
          subTotalNative: debitVal,
          taxTotalNative: 0,
          totalNative: debitVal,
          amountPaidNative: debitVal,
          amountDueNative: 0,
        }),
      });
    }
  }

  return allRows;
}

/**
 * Fetches one month of FreeAgent P&L lines from `/accounting/trial_balance/summary`
 * joined with `/categories?sub_accounts=true`.
 *
 * Sign rule:
 *   - Income categories in trial balance carry normal credit balances (`total < 0`),
 *     negated to `+` revenue (net credit notes become `-`).
 *   - Cost of Sales and Admin Expenses carry normal debit balances (`total > 0`),
 *     kept as `+` cost (net rebates/credits become `-`).
 *
 * @returns {Promise<{ monthRowOrder: Array<{ title: string, type: string }>, valuesByTitle: Map<string, string> }>}
 */
export async function fetchFreeAgentMonthPlLines_({
  accessToken,
  fromStr,
  toStr,
  categoriesData,
  fetchImpl = null,
  sleepImpl = null,
}) {
  const lines = await fetchFreeAgentPaginated_({
    pathOrUrl: `/accounting/trial_balance/summary?from_date=${encodeURIComponent(fromStr)}&to_date=${encodeURIComponent(toStr)}`,
    accessToken,
    collectionKey: "trial_balance_summary",
    perPage: 100,
    maxPages: 25,
    label: `FreeAgent TrialBalance (${fromStr})`,
    fetchImpl,
    sleepImpl,
  });
  const incomeRows = [];
  const cosRows = [];
  const expRows = [];
  let sumIncome = 0;
  let sumCos = 0;
  let sumExp = 0;

  for (const ln of lines) {
    const catUrl = String(ln?.category || "").trim();
    const dispCode = String(ln?.display_nominal_code || ln?.nominal_code || "").trim();
    const catEntry =
      lookupFreeAgentCat_(categoriesData, catUrl) ||
      (dispCode && categoriesData?.byCode?.get(dispCode)) ||
      null;
    if (!catEntry) continue;

    const rawTotal = num_(ln?.total, 0);
    if (Math.abs(rawTotal) < 0.005) continue;
    const title = String(ln?.name || catEntry.name || dispCode).trim();
    if (!title) continue;

    if (catEntry.group === "INCOME") {
      // Trial balance credit-normal -> negate so normal sales are positive
      const val = round2_(-rawTotal);
      incomeRows.push({ title, val });
      sumIncome = round2_(sumIncome + val);
    } else if (catEntry.group === "COST_OF_SALES") {
      const val = round2_(rawTotal);
      cosRows.push({ title, val });
      sumCos = round2_(sumCos + val);
    } else if (catEntry.group === "ADMIN_EXPENSES") {
      const val = round2_(rawTotal);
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
 * Fetches FreeAgent invoice/credit-note revenue rows for a single calendar month
 * (used by `runNativeRevenueComparisonDirect`).
 */
export async function fetchFreeAgentRevenueByDateDirect_({
  accessToken,
  startDate,
  endDate,
  fetchImpl = null,
  sleepImpl = null,
}) {
  const fromStr = formatYmd_(startDate);
  const toStr = formatYmd_(endDate);
  const [contactsMap, invoices, creditNotes] = await Promise.all([
    fetchFreeAgentContactsMap(accessToken, { fetchImpl, sleepImpl }).catch(() => new Map()),
    fetchFreeAgentPaginated_({
      pathOrUrl: `/invoices?from_date=${encodeURIComponent(fromStr)}&to_date=${encodeURIComponent(toStr)}&view=all`,
      accessToken,
      collectionKey: "invoices",
      label: "FreeAgent Revenue Invoices",
      fetchImpl,
      sleepImpl,
    }),
    fetchFreeAgentPaginated_({
      pathOrUrl: `/credit_notes?from_date=${encodeURIComponent(fromStr)}&to_date=${encodeURIComponent(toStr)}`,
      accessToken,
      collectionKey: "credit_notes",
      label: "FreeAgent Revenue CreditNotes",
      fetchImpl,
      sleepImpl,
    }),
  ]);

  const rows = [];
  for (const inv of invoices) {
    const { status } = mapFreeAgentInvoiceStatus_(inv?.status);
    if (status === "VOIDED") continue;
    const invId = extractFreeAgentIdFromUrl(inv?.url);
    const datedOn = String(inv?.dated_on || "").slice(0, 10);
    if (datedOn < fromStr || datedOn > toStr) continue;
    const faRate = num_(inv?.exchange_rate, 1) || 1;
    const netHome = round2_(num_(inv?.net_value, 0) * faRate);
    const isDraft = status === "DRAFT";
    const contactName = lookupFreeAgentContact_(contactsMap, inv?.contact)?.name || String(inv?.contact_name || "").trim();
    rows.push([
      `FA-INV-${invId}`,
      contactName,
      String(inv?.reference || `INV-${invId}`).trim(),
      String(inv?.comments || "").trim(),
      isDraft ? 0 : netHome,
      datedOn,
      isDraft ? "DRAFT" : status,
      isDraft ? netHome : 0,
    ]);
  }
  for (const cn of creditNotes) {
    const { status } = mapFreeAgentInvoiceStatus_(cn?.status);
    if (status === "VOIDED" || status === "DRAFT") continue;
    const cnId = extractFreeAgentIdFromUrl(cn?.url);
    const datedOn = String(cn?.dated_on || "").slice(0, 10);
    if (datedOn < fromStr || datedOn > toStr) continue;
    const faRate = num_(cn?.exchange_rate, 1) || 1;
    const netHome = -Math.abs(round2_(num_(cn?.net_value, 0) * faRate));
    const contactName = lookupFreeAgentContact_(contactsMap, cn?.contact)?.name || String(cn?.contact_name || "").trim();
    rows.push([
      `FA-CN-${cnId}`,
      contactName,
      String(cn?.reference || `CN-${cnId}`).trim(),
      String(cn?.comments || "").trim(),
      netHome,
      datedOn,
      status,
      0,
    ]);
  }
  return rows;
}

/**
 * Fetches FreeAgent `/journal_sets` for specific FY-boundary `YYYY-MM` months
 * (used by `fetchTargetedBoundaryManualJournals` in `yeJournalTreatmentsService.js`).
 */
export async function fetchFreeAgentBoundaryManualJournals_({
  accessToken,
  minStart,
  maxEnd,
  ymSet,
  fetchImpl = null,
  sleepImpl = null,
}) {
  const [categoriesData, journalSets] = await Promise.all([
    fetchFreeAgentCategories(accessToken, { fetchImpl, sleepImpl }),
    fetchFreeAgentPaginated_({
      pathOrUrl: `/journal_sets?from_date=${encodeURIComponent(minStart)}&to_date=${encodeURIComponent(maxEnd)}`,
      accessToken,
      collectionKey: "journal_sets",
      label: "FreeAgent Boundary Journals",
      fetchImpl,
      sleepImpl,
    }),
  ]);

  const journals = [];
  for (const js of journalSets) {
    const txnDate = String(js?.dated_on || "").slice(0, 10);
    const periodYm = txnDate.slice(0, 7);
    if (!ymSet.has(periodYm)) continue;
    const jnlId = extractFreeAgentIdFromUrl(js?.url);
    if (!jnlId) continue;
    const narration = String(js?.description || "").trim();
    const entries = Array.isArray(js?.journal_entries) ? js.journal_entries : [];
    const lines = [];

    for (const je of entries) {
      const catEntry = lookupFreeAgentCat_(categoriesData, je?.category);
      if (!catEntry) continue;
      const debitVal = round2_(num_(je?.debit_value, 0));
      if (Math.abs(debitVal) < 0.005) continue;
      const isPlExpense = catEntry.group === "COST_OF_SALES" || catEntry.group === "ADMIN_EXPENSES";
      const isPl = isPlExpense || catEntry.group === "INCOME";
      const entryId = extractFreeAgentIdFromUrl(je?.url);
      lines.push({
        lineDescription: String(je?.description || narration || "").trim(),
        lineId: entryId || "",
        accountName: catEntry.displayName,
        accountCode: catEntry.displayCode,
        signedNetAmount: debitVal,
        vatAmount: 0,
        isPlAccount: isPl,
        isPlExpenseAccount: isPlExpense,
      });
    }
    if (lines.length > 0) {
      journals.push({
        tool: "freeagent",
        journalId: `FA-JNL-${jnlId}`,
        docNumber: `JNL-${jnlId}`,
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
 * Helper to fetch bank account balances + unexplained transactions for FreeAgent
 * bank reconciliation status (`bankReconciliationStatusService.js`).
 */
export async function fetchFreeAgentUnexplainedBankItems_({
  accessToken,
  toDate,
  fetchImpl = null,
  sleepImpl = null,
}) {
  const accounts = await fetchFreeAgentBankAccounts(accessToken, { fetchImpl, sleepImpl });
  const unreconItems = [];
  for (const acc of accounts) {
    if (acc.status === "ARCHIVED" || !acc.id) continue;
    const accUrl = acc.url || `${getFreeAgentBaseUrl()}/bank_accounts/${encodeURIComponent(acc.id)}`;
    const url = `/bank_transactions?bank_account=${encodeURIComponent(accUrl)}&to_date=${encodeURIComponent(toDate)}&view=unexplained`;
    const batch = await fetchFreeAgentPaginated_({
      pathOrUrl: url,
      accessToken,
      collectionKey: "bank_transactions",
      perPage: 100,
      maxPages: 50,
      label: `FreeAgent Unexplained (${acc.id})`,
      fetchImpl,
      sleepImpl,
    });
    for (const tx of batch) {
      const unexpAmt = num_(tx?.unexplained_amount ?? tx?.amount, 0);
      if (Math.abs(unexpAmt) < 0.005) continue;
      unreconItems.push({
        id: `fa_unexp_${extractFreeAgentIdFromUrl(tx?.url) || Math.random().toString(36).slice(2, 8)}`,
        accountId: acc.id,
        accountName: acc.name,
        date: String(tx?.dated_on || "").slice(0, 10),
        payee: String(tx?.full_description || tx?.description || "").trim(),
        description: String(tx?.description || "").trim(),
        amount: round2_(Math.abs(unexpAmt)),
        signedAmount: round2_(unexpAmt),
        direction: unexpAmt < 0 ? "out" : "in",
        type: "Unexplained bank transaction",
      });
    }
  }
  return { accounts, unreconItems };
}
