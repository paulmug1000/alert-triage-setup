import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { computeHistoricalArAsOfMonthEnd } from "../../services/utils/historicalArCrossCheckHelper.js";
import {
  fetchAndMapXeroSupplierCreditCostRows_,
  fetchAndMapQBSupplierCreditCostRows_,
} from "../../services/utils/supplierCreditPullHelpers.js";
import {
  computeXeroPaymentBaseAmount_,
  computeXeroBankTransferBaseAmount_,
} from "../../services/xeroService.js";
import { normalizeAccountingInvoiceDbRow } from "../../services/sharedHelpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "../..");

test("cat264.1 computeHistoricalArAsOfMonthEnd handles pre/post CN allocations, partial CNs, refunds, and FX", () => {
  // (a) Invoice £1,000 issued Jan 10, settled CN £400 applied Jan 20, partial cash £200 paid Jan 25 => AR Jan 31 = £400
  const invA = {
    id: "inv-a",
    external_id: "EXT-A",
    invoice_number: "INV-100",
    invoice_type: "ACCREC",
    status: "AUTHORISED",
    issue_date: "2026-01-10",
    fully_paid_date: "",
    total: 1000,
    amount_due: 400,
    currency_rate: 1,
    payments: [{ date: "2026-01-25", amount: 200 }],
  };
  const cnA = {
    id: "cn-a",
    external_id: "CN-EXT-A",
    invoice_number: "CN-100",
    invoice_type: "ACCRECCREDIT",
    status: "PAID",
    issue_date: "2026-01-18",
    fully_paid_date: "2026-01-20",
    total: -400,
    amount_due: 0,
    currency_rate: 1,
    credit_note_meta: {
      isCreditNote: true,
      allocatedInvoiceNumbers: ["INV-100"],
      allocatedInvoiceIds: ["EXT-A"],
      allocationDates: ["2026-01-20"],
      hasCashRefund: false,
      remainingCredit: 0,
    },
  };
  assert.equal(computeHistoricalArAsOfMonthEnd([invA, cnA], "2026-01-31"), 400);

  // (b) Still-open invoice £1,000 issued Jan 10, CN £400 issued & applied Feb 10 => AR Jan 31 = £1,000; AR Feb 28 = £600
  const invB = {
    id: "inv-b",
    external_id: "EXT-B",
    invoice_number: "INV-200",
    invoice_type: "ACCREC",
    status: "AUTHORISED",
    issue_date: "2026-01-10",
    fully_paid_date: "",
    total: 1000,
    amount_due: 600,
    currency_rate: 1,
    payments: [],
  };
  const cnB = {
    id: "cn-b",
    external_id: "CN-EXT-B",
    invoice_number: "CN-200",
    invoice_type: "ACCRECCREDIT",
    status: "PAID",
    issue_date: "2026-02-10",
    fully_paid_date: "2026-02-10",
    total: -400,
    amount_due: 0,
    currency_rate: 1,
    credit_note_meta: {
      isCreditNote: true,
      allocatedInvoiceNumbers: ["INV-200"],
      allocationDates: ["2026-02-10"],
      hasCashRefund: false,
      remainingCredit: 0,
    },
  };
  assert.equal(computeHistoricalArAsOfMonthEnd([invB, cnB], "2026-01-31"), 1000);
  assert.equal(computeHistoricalArAsOfMonthEnd([invB, cnB], "2026-02-28"), 600);

  // (c) Partially-allocated CN with fully_paid_date set keeps -remainingCredit
  const cnPartial = {
    id: "cn-p",
    external_id: "CN-EXT-P",
    invoice_number: "CN-300",
    invoice_type: "ACCRECCREDIT",
    status: "AUTHORISED",
    issue_date: "2026-01-05",
    fully_paid_date: "2026-01-15",
    total: -1000,
    amount_due: -600,
    currency_rate: 1,
    credit_note_meta: {
      isCreditNote: true,
      allocatedInvoiceNumbers: ["INV-OLD"],
      allocationDates: ["2026-01-15"],
      hasCashRefund: false,
      remainingCredit: 600,
    },
  };
  assert.equal(computeHistoricalArAsOfMonthEnd([cnPartial], "2026-01-31"), -600);

  // (d) Cash-refunded CN stays -total before refund date and 0 on/after refund date
  const cnRefund = {
    id: "cn-r",
    external_id: "CN-EXT-R",
    invoice_number: "CN-400",
    invoice_type: "ACCRECCREDIT",
    status: "PAID",
    issue_date: "2026-01-10",
    fully_paid_date: "2026-02-05",
    total: -500,
    amount_due: 0,
    currency_rate: 1,
    credit_note_meta: {
      isCreditNote: true,
      hasCashRefund: true,
      refundPaymentDates: ["2026-02-05"],
      remainingCredit: 0,
    },
  };
  assert.equal(computeHistoricalArAsOfMonthEnd([cnRefund], "2026-01-31"), -500);
  assert.equal(computeHistoricalArAsOfMonthEnd([cnRefund], "2026-02-28"), 0);

  // (e) QuickBooks multiplies FX, Xero divides FX
  const fxInv = {
    id: "inv-fx",
    external_id: "EXT-FX",
    invoice_number: "INV-FX",
    invoice_type: "INVOICE",
    status: "AUTHORISED",
    issue_date: "2026-01-10",
    total: 100,
    amount_due: 100,
    currency_rate: 0.8,
  };
  assert.equal(computeHistoricalArAsOfMonthEnd([fxInv], "2026-01-31", { isQbTool: true }), 80);
  assert.equal(computeHistoricalArAsOfMonthEnd([fxInv], "2026-01-31", { isQbTool: false }), 125);
});

test("cat264.2 Xero ACCPAYCREDIT & QBO VendorCredit ingest only unapplied remainder without double-counting", async () => {
  const accountNameMap = new Map([["400", "Direct Costs"]]);
  const xeroWeakMap = new WeakMap();
  const xeroRows = await fetchAndMapXeroSupplierCreditCostRows_({
    fetchedBillIdSet: new Set(["BILL-FETCHED"]),
    accountNameMap,
    targetCodes: ["400"],
    fetchAllExpenses: true,
    xeroCutoffDtExpr: "DateTime(2026,1,1)",
    headers: {},
    timeZone: "UTC",
    legacyParentIds: null,
    rowMetaWeakMap: xeroWeakMap,
    fetchXeroWithRetry: async () => ({
      ok: true,
      status: 200,
      json: {
        CreditNotes: [
          // 100% netted on fetched bill => 0 rows
          {
            CreditNoteID: "CN-FULL",
            CreditNoteNumber: "SCN-1",
            Status: "PAID",
            Total: 1000,
            RemainingCredit: 0,
            CurrencyCode: "GBP",
            CurrencyRate: 1,
            LineAmountTypes: "Exclusive",
            Allocations: [{ Invoice: { InvoiceID: "BILL-FETCHED" }, Amount: 1000 }],
            LineItems: [{ LineItemID: "L1", AccountCode: "400", LineAmount: 1000, TaxAmount: 0, Description: "Full netted" }],
          },
          // Partially netted (400 on fetched bill, 600 open unapplied), foreign USD rate 1.25 => home = -480
          {
            CreditNoteID: "CN-PART",
            CreditNoteNumber: "SCN-2",
            Status: "AUTHORISED",
            DateString: "2026-01-15",
            Total: 1000,
            SubTotal: 1000,
            TotalTax: 0,
            RemainingCredit: 600,
            CurrencyCode: "USD",
            CurrencyRate: 1.25,
            LineAmountTypes: "Exclusive",
            Contact: { Name: "Acme Supplier" },
            Allocations: [{ Invoice: { InvoiceID: "BILL-FETCHED" }, Amount: 400 }],
            LineItems: [{ LineItemID: "L2", AccountCode: "400", LineAmount: 1000, TaxAmount: 0, Description: "Part credit" }],
          },
        ],
      },
    }),
    parseXeroAmounts: (line) => ({ net: line.LineAmount, vat: line.TaxAmount, gross: line.LineAmount + line.TaxAmount }),
    resolveCostLineId: ({ parentId, stableLineId }) => `${parentId}-${stableLineId}`,
    formatDateYmdTz: (d) => d.toISOString().slice(0, 10),
    parseDateSafe: (s) => new Date(s),
    fetchImpl: null,
    sleepImpl: async () => {},
  });
  assert.equal(xeroRows.length, 1);
  assert.equal(xeroRows[0][2], -480); // net home currency
  assert.equal(xeroRows[0][12], -480); // due home currency
  assert.equal(xeroWeakMap.get(xeroRows[0]).entityType, "ACCPAYCREDIT");

  // QuickBooks VendorCredit: 100% linked skipped, partial emits native currency with currencyRate
  const qbWeakMap = new WeakMap();
  const qbRows = await fetchAndMapQBSupplierCreditCostRows_({
    bills: [{ Id: "B1", LinkedTxn: [{ TxnType: "VendorCredit", TxnId: "VC-FULL", Amount: 500 }, { TxnType: "VendorCredit", TxnId: "VC-PART", Amount: 400 }] }],
    billsById: new Map([["B1", { Id: "B1" }]]),
    queryPaginatedQbEntity: async (_entity, where) => {
      if (where.includes("TxnDate")) {
        return [
          {
            Id: "VC-FULL",
            DocNumber: "VC1",
            TotalAmt: 500,
            Balance: 0,
            TxnDate: "2026-01-10",
            CurrencyRef: { value: "USD" },
            ExchangeRate: 0.8,
            Line: [{ Id: "1", DetailType: "AccountBasedExpenseLineDetail", Amount: 500, AccountBasedExpenseLineDetail: { AccountRef: { value: "7", name: "Contractors" } } }],
          },
          {
            Id: "VC-PART",
            DocNumber: "VC2",
            TotalAmt: 1000,
            Balance: 600,
            TxnDate: "2026-01-20",
            CurrencyRef: { value: "USD" },
            ExchangeRate: 0.8,
            VendorRef: { name: "Global Vendor" },
            Line: [{ Id: "2", DetailType: "AccountBasedExpenseLineDetail", Amount: 1000, AccountBasedExpenseLineDetail: { AccountRef: { value: "7", name: "Contractors" } } }],
          },
        ];
      }
      return [];
    },
    accountMap: new Map([["7", "500"]]),
    itemExpenseAccountMap: new Map(),
    taxCodeRateMap: {},
    targetCodes: ["500"],
    fetchAllExpenses: true,
    cutoffYmd: "2026-01-01",
    legacyParentIds: null,
    rowMetaWeakMap: qbWeakMap,
    formatQBStableLineId: (pid, lid) => `${pid}-L${lid}`,
    resolveCostLineId: ({ stableLineId }) => stableLineId,
  });
  assert.equal(qbRows.length, 1);
  assert.equal(qbRows[0][2], -600); // QBO stores native USD in row columns
  assert.equal(qbRows[0][11], 0.8); // ExchangeRate saved for downstream QBO * rate
  assert.equal(qbRows[0][12], -600); // open due negative
  assert.equal(qbWeakMap.get(qbRows[0]).entityType, "VendorCredit");
});

test("cat264.3 computeXeroPaymentBaseAmount_ & computeXeroBankTransferBaseAmount_ handle non-GBP orgs", () => {
  // USD-base org paying GBP bill from USD bank account uses BankAmount (125 USD, no false / 0.80)
  assert.equal(
    computeXeroPaymentBaseAmount_(
      { BankAmount: 125, Amount: 100, CurrencyRate: 0.8, Invoice: { CurrencyCode: "GBP" } },
      "USD",
      "USD"
    ),
    125
  );
  // USD-base org paying GBP bill from GBP bank account converts 100 / 0.80 = 125 USD
  assert.equal(
    computeXeroPaymentBaseAmount_(
      { BankAmount: 100, Amount: 100, CurrencyRate: 0.8, Invoice: { CurrencyCode: "GBP" } },
      "GBP",
      "USD"
    ),
    125
  );
  // BankTransfer GBP -> USD on GBP org returns £1,000 for BOTH From and To
  const gbpToUsd = { Amount: 1000, CurrencyRate: 1.25, FromBankAccount: { CurrencyCode: "GBP" }, ToBankAccount: { CurrencyCode: "USD" } };
  assert.equal(computeXeroBankTransferBaseAmount_(gbpToUsd, { baseCurrency: "GBP" }), 1000);
  assert.equal(computeXeroBankTransferBaseAmount_(gbpToUsd, { baseCurrency: "GBP", isToFallback: true }), 1000);
  // BankTransfer USD -> GBP on GBP org returns 1250 * 0.80 = £1,000
  const usdToGbp = { Amount: 1250, CurrencyRate: 0.8, FromBankAccount: { CurrencyCode: "USD" }, ToBankAccount: { CurrencyCode: "GBP" } };
  assert.equal(computeXeroBankTransferBaseAmount_(usdToGbp, { baseCurrency: "GBP" }), 1000);
  // Foreign-to-foreign USD -> EUR on GBP org uses transferBaseRateByBtId
  const usdToEur = {
    Amount: 1000,
    CurrencyRate: 0.9,
    FromBankAccount: { CurrencyCode: "USD" },
    ToBankAccount: { CurrencyCode: "EUR" },
    FromBankTransactionID: "BT-FROM",
  };
  assert.equal(
    computeXeroBankTransferBaseAmount_(usdToEur, {
      baseCurrency: "GBP",
      transferBaseRateByBtId: new Map([["BT-FROM", 1.25]]),
    }),
    800
  );
});

test("cat264.4 Google Sheet OAuth nonce cookie path covers legacy /googlesheet/callback alias", () => {
  const connectSrc = fs.readFileSync(path.join(APP_ROOT, "pages/api/integrations/google-sheet/connect.js"), "utf8");
  const callbackSrc = fs.readFileSync(path.join(APP_ROOT, "pages/api/integrations/google-sheet/callback.js"), "utf8");
  assert.ok(connectSrc.includes("Path=/api/integrations; HttpOnly"));
  assert.ok(!connectSrc.includes("Path=/api/integrations/google-sheet; HttpOnly"));
  assert.ok(callbackSrc.includes("Path=/api/integrations; HttpOnly; SameSite=Lax; Max-Age=0"));
  assert.ok(callbackSrc.includes("Path=/api/integrations/google-sheet; HttpOnly; SameSite=Lax; Max-Age=0"));
});

test("cat264.5 normalizeAccountingInvoiceDbRow converts foreign GBP invoice on USD tenant and callers forward baseCurrency", () => {
  const norm = normalizeAccountingInvoiceDbRow(
    {
      external_id: "INV-1",
      invoice_number: "INV-1",
      invoice_type: "ACCREC",
      sub_total: 100,
      tax_total: 20,
      total: 120,
      amount_paid: 0,
      amount_due: 120,
      currency_code: "GBP",
      currency_rate: 0.8,
    },
    { accountingTool: "Xero", baseCurrency: "USD" }
  );
  assert.equal(norm.subTotalGbp, 125);
  assert.equal(norm.totalGbp, 150);

  const sweepSrc = fs.readFileSync(path.join(APP_ROOT, "services/triageSweepService.js"), "utf8");
  assert.ok(sweepSrc.includes("normalizeAccountingInvoiceDbRow(matchedDb, {\n                  accountingTool:") || sweepSrc.includes("baseCurrency: tki?.primary_currency"));

  const wsSrc = fs.readFileSync(path.join(APP_ROOT, "services/workspacesShared.js"), "utf8");
  assert.equal((wsSrc.match(/normalizeAccountingInvoiceDbRow\([^,]+,\s*\{\s*accountingTool:/g) || []).length, 3);
});
