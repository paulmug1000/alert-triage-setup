/**
 * Cat289: QuickBooks Payment Allocations, Part-Paid Tranche Date Sync & InvComp Parity
 *
 * Covers:
 *   Cat289.1 — extractQuickBooksPaymentAllocations_ & buildQuickBooksLinkedPaymentsList_
 *              extract per-invoice (Payment.Line) and per-bill (BillPayment.Line) amounts,
 *              deduplicate repeated LinkedTxn IDs, and fall back to txn.Amount when Line is absent
 *   Cat289.2 — synthesizeAccountingInvoiceRow projects rec.payments into col 20, and
 *              compareInvoiceRowsEqual_ detects "" -> non-empty payments JSON while treating
 *              "" and "[]" as equal (zero churn on unpaid rows)
 *   Cat289.3 — compileAccountingPaymentsToTranches falls back to remainingDueDateYmd when prior
 *              expected_or_paid_date is "", preserves future remaining_balance dates, rolls
 *              past-due non-overridden remaining_balance dates forward, and preserves overrides
 *   Cat289.4 — runPureUpdatePartPaidInvoicesDirect aligns parent days_to_pay with the open
 *              tranche date (no daily drift while future; rolls both in lockstep when past-due
 *              using tenant stalePushDays)
 *   Cat289.5 — evaluateRelationalInvDomain suppresses app_vs_pulse payDateMismatch (settled tranche),
 *              pulse_vs_app statusMismatch (Sent vs Part-paid), and pulse_vs_app payDateMismatch
 *              (settled tranche when Paid), while still flagging Paid vs Part-paid statusMismatch
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  NATIVE_INVOICE_DEFAULT_HEADERS,
  compareInvoiceRowsEqual_,
  extractQuickBooksPaymentAllocations_,
  buildQuickBooksLinkedPaymentsList_,
} from "../../services/nativeAccountingPullService.js";
import { synthesizeAccountingInvoiceRow } from "../../services/relationalMasterService.js";
import { compileAccountingPaymentsToTranches } from "../../utils/paymentTranchesEngine.js";
import { runPureUpdatePartPaidInvoicesDirect } from "../../services/automators/pureInvoiceAutomatorService.js";
import { evaluateRelationalInvDomain } from "../../services/relationalComparisonEngine.js";

test("Cat289.1 — extractQuickBooksPaymentAllocations_ & buildQuickBooksLinkedPaymentsList_ extract per-doc amounts and deduplicate LinkedTxn", () => {
  const paymentDocs = [
    {
      Id: 101,
      TxnDate: "2026-06-25",
      Line: [
        {
          Amount: 1999.6,
          LinkedTxn: [{ TxnType: "Invoice", TxnId: "3287" }],
        },
        {
          Amount: 500.0,
          LinkedTxn: [{ TxnType: "Invoice", TxnId: "9999" }],
        },
      ],
    },
    {
      Id: "102",
      TxnDate: "2026-07-02",
      Line: [
        {
          Amount: 200.0,
          LinkedTxn: [
            { TxnType: "Invoice", TxnId: "3287" },
            { TxnType: "Invoice", TxnId: "8888" },
          ],
        },
      ],
    },
  ];

  const invAlloc = extractQuickBooksPaymentAllocations_(paymentDocs, "Invoice");
  assert.equal(invAlloc.dateMap.get("101"), "2026-06-25");
  assert.equal(invAlloc.dateMap.get("102"), "2026-07-02");
  assert.equal(invAlloc.amountByPaymentAndTarget.get("101::3287"), 1999.6);
  assert.equal(invAlloc.amountByPaymentAndTarget.get("101::9999"), 500);
  assert.equal(invAlloc.amountByPaymentAndTarget.get("102::3287"), 100);
  assert.equal(invAlloc.amountByPaymentAndTarget.get("102::8888"), 100);

  // Deduplicates repeated LinkedTxn references and falls back to txn.Amount when Line is absent
  const list = buildQuickBooksLinkedPaymentsList_({
    linkedTxns: [
      { TxnType: "Payment", TxnId: "101" },
      { TxnType: "Payment", TxnId: 101 },
      { TxnType: "Payment", TxnId: "102" },
      { TxnType: "Payment", TxnId: "103", Amount: 42.5 },
      { TxnType: "CreditMemo", TxnId: "555", Amount: 100 },
    ],
    txnType: "Payment",
    targetDocId: "3287",
    dateMap: invAlloc.dateMap,
    amountByPaymentAndTarget: invAlloc.amountByPaymentAndTarget,
    scaleRatio: 1,
  });
  assert.deepEqual(list, [
    { paymentId: "101", date: "2026-06-25", amount: 1999.6 },
    { paymentId: "102", date: "2026-07-02", amount: 100 },
    { paymentId: "103", date: "", amount: 42.5 },
  ]);

  // Lines mode scaling
  const scaled = buildQuickBooksLinkedPaymentsList_({
    linkedTxns: [{ TxnType: "Payment", TxnId: "101" }],
    txnType: "Payment",
    targetDocId: "3287",
    dateMap: invAlloc.dateMap,
    amountByPaymentAndTarget: invAlloc.amountByPaymentAndTarget,
    scaleRatio: 0.5,
  });
  assert.equal(scaled[0].amount, 999.8);

  // BillPayment prefix matching + currencyRate preservation
  const bpAlloc = extractQuickBooksPaymentAllocations_(
    [
      {
        Id: "BP-77",
        TxnDate: "2026-08-01",
        Line: [{ Amount: 360, LinkedTxn: [{ TxnType: "Bill", TxnId: "B-12" }] }],
      },
    ],
    "Bill"
  );
  const bpList = buildQuickBooksLinkedPaymentsList_({
    linkedTxns: [
      { TxnType: "BillPaymentCheck", TxnId: "BP-77" },
      { TxnType: "BillPaymentCreditCard", TxnId: "BP-77" },
    ],
    txnType: "BillPayment",
    targetDocId: "B-12",
    dateMap: bpAlloc.dateMap,
    amountByPaymentAndTarget: bpAlloc.amountByPaymentAndTarget,
    currencyRate: 1.25,
  });
  assert.deepEqual(bpList, [
    { paymentId: "BP-77", date: "2026-08-01", amount: 360, currencyRate: 1.25 },
  ]);
});

test("Cat289.2 — synthesizeAccountingInvoiceRow projects col 20 payments and compareInvoiceRowsEqual_ avoids empty churn", () => {
  const payments = [{ paymentId: "101", date: "2026-06-25", amount: 1999.6 }];
  const rec = {
    record_kind: "invoice",
    external_id: "3287",
    invoice_number: "5448",
    contact_name: "Charing Cross Productions",
    status: "OVERDUE",
    invoice_type: "INVOICE",
    issue_date: "46174",
    due_date: "46195",
    fully_paid_date: "46198",
    total: 2000.4,
    sub_total: 1667,
    tax_total: 333.4,
    amount_paid: 1999.6,
    amount_due: 0.8,
    currency_code: "GBP",
    currency_rate: 1,
    payments,
    raw_row: [
      "3287", "Charing Cross Productions", "5448", "", "INVOICE",
      46174, 46195, "OVERDUE", 0.8, 1999.6, 2000.4, 46198, true,
      1667, 333.4, "GBP", 1, 0, "[]",
    ],
  };

  const projected = synthesizeAccountingInvoiceRow(rec, NATIVE_INVOICE_DEFAULT_HEADERS);
  assert.equal(projected.length, 21);
  assert.equal(projected[20], JSON.stringify(payments));

  const baseRow = [...projected];
  baseRow[20] = "";
  assert.equal(compareInvoiceRowsEqual_(baseRow, projected), false, "Must detect backfilled payments JSON on col 20");

  const emptyArrRow = [...projected];
  emptyArrRow[20] = "[]";
  assert.equal(compareInvoiceRowsEqual_(baseRow, emptyArrRow), true, "Must treat '' and '[]' as equal to prevent churn");

  assert.equal(compareInvoiceRowsEqual_(projected, [...projected]), true, "Identical payments JSON must compare equal");
});

test("Cat289.3 — compileAccountingPaymentsToTranches handles blank, future, past-due, and overridden remaining_balance dates", () => {
  const baseArgs = {
    parentNetAmount: 1667,
    parentGrossAmount: 2000.4,
    vatRate: 0.2,
    vatApplicable: true,
    payments: [{ paymentId: "101", date: "2026-06-25", amount: 1999.6 }],
    amountPaidGross: 1999.6,
    amountDueGross: 0.8,
    remainingDueDateYmd: "2027-01-16",
    todayYmd: "2027-01-06",
  };

  // Blank previous expected_or_paid_date falls back to remainingDueDateYmd
  const fromBlank = compileAccountingPaymentsToTranches({
    ...baseArgs,
    existingOpenTranches: [{ tranche_kind: "remaining_balance", expected_or_paid_date: "", override_payment_date: "", status: "scheduled" }],
  });
  assert.equal(fromBlank.nextOpenDateYmd, "2027-01-16");

  // Future previous date is preserved (no drift)
  const keepFuture = compileAccountingPaymentsToTranches({
    ...baseArgs,
    todayYmd: "2027-01-02",
    existingOpenTranches: [{ tranche_kind: "remaining_balance", expected_or_paid_date: "2027-01-05", override_payment_date: "", status: "scheduled" }],
  });
  assert.equal(keepFuture.nextOpenDateYmd, "2027-01-05");

  // Past-due non-overridden remaining_balance rolls forward to remainingDueDateYmd
  const rolledPast = compileAccountingPaymentsToTranches({
    ...baseArgs,
    todayYmd: "2027-01-06",
    existingOpenTranches: [{ tranche_kind: "remaining_balance", expected_or_paid_date: "2027-01-05", override_payment_date: "", status: "scheduled" }],
  });
  assert.equal(rolledPast.nextOpenDateYmd, "2027-01-16");

  // Explicit override_payment_date is preserved even when expected_or_paid_date is in the past
  const keepOverride = compileAccountingPaymentsToTranches({
    ...baseArgs,
    todayYmd: "2027-01-06",
    existingOpenTranches: [{ tranche_kind: "remaining_balance", expected_or_paid_date: "2027-01-05", override_payment_date: "2027-01-20", status: "scheduled" }],
  });
  assert.equal(keepOverride.tranches[1].expectedOrPaidDate, "2027-01-05");
  assert.equal(keepOverride.tranches[1].overridePaymentDate, "2027-01-20");
  assert.equal(keepOverride.nextOpenDateYmd, "2027-01-20");
});

test("Cat289.4 — runPureUpdatePartPaidInvoicesDirect syncs parent days_to_pay with open tranche and uses tenant stalePushDays", async () => {
  const makeRepo = (trancheOpenDate, parentDays) => {
    const inv = {
      id: "ji-5448",
      job_id: "j-5448",
      accounting_invoice_id: "ai-5448",
      invoice_ref: "5448",
      send_date: "1-Jun-26",
      days_to_pay: parentDays,
      amount: 1667,
      of_which_recharged: 0,
      status: "Part-paid",
      raw_cells: [1667, "5448", "1-Jun-26", parentDays, "Part-paid", "", ""],
      custom_formulas: {},
      field_formulas: {},
      semantic_formulas: {},
      field_notes: {},
    };
    let tranches = [
      {
        id: "tr-0",
        domain: "ar_invoice",
        job_invoice_id: "ji-5448",
        accounting_invoice_id: "ai-5448",
        tranche_index: 0,
        tranche_kind: "actual_settled",
        amount_net: 1666.33,
        amount_vat: 333.27,
        amount_gross: 1999.6,
        expected_or_paid_date: "",
        override_payment_date: "",
        status: "paid",
      },
      {
        id: "tr-1",
        domain: "ar_invoice",
        job_invoice_id: "ji-5448",
        accounting_invoice_id: "ai-5448",
        tranche_index: 1,
        tranche_kind: "remaining_balance",
        amount_net: 0.67,
        amount_vat: 0.13,
        amount_gross: 0.8,
        expected_or_paid_date: trancheOpenDate,
        override_payment_date: "",
        status: "scheduled",
      },
    ];
    const job = {
      id: "j-5448",
      customer_name: "Charing Cross Productions",
      job_name: "Dark of the Moon",
      vat_applicable: "Yes",
    };
    return {
      clientId: "c-1",
      clientName: "ANRPR",
      paymentTranchesReady: true,
      tenantKeyInfo: {
        accounting_tool: "Quickbooks",
        vat_rate: 0.2,
        automation_config: {
          invoices: {
            stalePushDays: 10,
            invoiceNumberFormatting: "Full",
          },
        },
      },
      confirmedJobs: [job],
      masterBundle: {
        config: { inv_headers: NATIVE_INVOICE_DEFAULT_HEADERS },
        accountingInvoices: [
          {
            id: "ai-5448",
            record_kind: "invoice",
            invoice_number: "5448",
            invoice_type: "INVOICE",
            status: "OVERDUE",
            issue_date: "46174",
            due_date: "46195",
            fully_paid_date: "46198",
            sub_total: 1667,
            tax_total: 333.4,
            total: 2000.4,
            amount_paid: 1999.6,
            amount_due: 0.8,
            currency_code: "GBP",
            currency_rate: 1,
            sent_to_contact: "true",
            payments: [],
            raw_row: [
              "3287", "Charing Cross Productions", "5448", "", "INVOICE",
              46174, 46195, "OVERDUE", 0.8, 1999.6, 2000.4, 46198, true,
              1667, 333.4, "GBP", 1, 0, "[]",
            ],
          },
        ],
      },
      getInvoicesForJob: () => [inv],
      getTranchesForParent: () => tranches,
      setTranchesForParent: (_dom, _pid, next) => { tranches = next; },
      syncInvoiceRawCells: (row) => { row.raw_cells[3] = row.days_to_pay; row.raw_cells[4] = row.status; },
      upsertInvoice: () => {},
      markJobTabDirty: () => {},
      getState: () => ({ inv, tranches }),
    };
  };

  // Case A: future open tranche (2027-01-05) on 2027-01-02 -> stays at 2027-01-05, parent days_to_pay = 218
  const repoFuture = makeRepo("2027-01-05", 224);
  await runPureUpdatePartPaidInvoicesDirect(
    { clientId: "c-1", clientName: "ANRPR" },
    { dryRun: true, nowDate: new Date("2027-01-02T08:00:00Z"), repoOverride: repoFuture }
  );
  const stFuture = repoFuture.getState();
  assert.equal(stFuture.tranches[0].expected_or_paid_date, "2026-06-25");
  assert.equal(stFuture.tranches[1].expected_or_paid_date, "2027-01-05");
  assert.equal(stFuture.inv.days_to_pay, 218, "2026-06-01 -> 2027-01-05 is 218 days");

  // Case B: past-due open tranche (2027-01-05) on 2027-01-06 with stalePushDays=10 -> rolls both to 2027-01-16 (229 days)
  const repoPast = makeRepo("2027-01-05", 218);
  await runPureUpdatePartPaidInvoicesDirect(
    { clientId: "c-1", clientName: "ANRPR" },
    { dryRun: true, nowDate: new Date("2027-01-06T08:00:00Z"), repoOverride: repoPast }
  );
  const stPast = repoPast.getState();
  assert.equal(stPast.tranches[0].expected_or_paid_date, "2026-06-25");
  assert.equal(stPast.tranches[1].expected_or_paid_date, "2027-01-16");
  assert.equal(stPast.inv.days_to_pay, 229, "2026-06-01 -> 2027-01-16 is 229 days");
});

test("Cat289.5 — evaluateRelationalInvDomain suppresses Sent vs Part-paid and tranche-matched pay dates on both sides, while flagging Paid vs Part-paid", () => {
  const buildAndEval = ({ acctStatus, pulseStatus, acctPaidDateSerial = 46198, tranches = [] }) => {
    const masterBundle = {
      config: { inv_headers: NATIVE_INVOICE_DEFAULT_HEADERS },
      accountingInvoices: [
        {
          id: "ai-5448",
          record_kind: "invoice",
          external_id: "3287",
          invoice_number: "5448",
          contact_name: "Charing Cross Productions",
          invoice_type: "INVOICE",
          status: acctStatus,
          issue_date: "46174",
          due_date: "46195",
          fully_paid_date: String(acctPaidDateSerial),
          sub_total: 1667,
          tax_total: 333.4,
          total: 2000.4,
          amount_paid: acctStatus === "PAID" ? 2000.4 : 1999.6,
          amount_due: acctStatus === "PAID" ? 0 : 0.8,
          currency_code: "GBP",
          currency_rate: 1,
          sent_to_contact: "true",
        },
      ],
      tenantKeyInfo: { accounting_tool: "Quickbooks", fy_start_date: "2026-01-01", vat_rate: 0.2 },
    };
    const buHeaders = ["Client", "Job", "Invoice amount", "Total excl VAT", "VAT included", "Invoice no", "Sent date", "Due date", "Fully paid on", "Status", "Currency"];
    const invDashH = ["Client", "Job", "Invoice amount", "Total excl VAT", "VAT included", "Invoice no", "Sent date", "Pay date", "Status", "InvSeq", "CellRef"];
    const invAppListSeed = Array.from({ length: 4 }, () => new Array(90).fill(""));
    invAppListSeed[0][5] = "Full";
    invAppListSeed[0][78] = "Yes";
    buHeaders.forEach((h, i) => {
      invAppListSeed[1][27 + i] = h;
      invAppListSeed[2][72 + i] = h;
    });
    const invDashRow = new Array(90).fill("");
    for (const off of [0, 15, 30, 76]) {
      invDashH.forEach((h, i) => { invDashRow[off + i] = h; });
    }
    const invDashListSeed = [new Array(90).fill(""), invDashRow];
    const invCompSeed = Array.from({ length: 6 }, () => new Array(80).fill(""));
    invCompSeed[1][0] = "All";
    invCompSeed[1][4] = true;
    buHeaders.forEach((h, i) => { invCompSeed[4][i] = h; });
    invDashH.forEach((h, i) => { invCompSeed[4][45 + i] = h; });

    const confirmedJob = {
      id: "j-5448",
      tab_type: "confirmed",
      customer_name: "Charing Cross Productions",
      job_name: "Dark of the Moon",
      vat_applicable: "Yes",
    };
    const jobInv = {
      id: "ji-5448",
      job_id: "j-5448",
      accounting_invoice_id: "ai-5448",
      invoice_ref: "5448",
      amount: 1667,
      send_date: "1-Jun-26",
      days_to_pay: 218,
      status: pulseStatus,
      raw_cells: [1667, "5448", "1-Jun-26", 218, pulseStatus, "", ""],
    };
    const entityInputs = {
      preferEntityInputs: true,
      confirmedJobs: [confirmedJob],
      pipelineJobs: [],
      invoicesByJobId: new Map([["j-5448", [jobInv]]]),
      expensesByJobId: new Map(),
      tenantKeyInfo: masterBundle.tenantKeyInfo,
      paymentTranches: tranches,
    };

    return evaluateRelationalInvDomain({
      clientId: "c-1",
      clientName: "ANRPR",
      masterBundle,
      confCalcsGrid: [],
      keyInfoGrid: [],
      invAppListSeed,
      invDashListSeed,
      invCompSeed,
      entityInputs,
    });
  };

  const settledAndOpenTranches = [
    { domain: "ar_invoice", job_invoice_id: "ji-5448", expected_or_paid_date: "2026-06-25", override_payment_date: "", status: "paid" },
    { domain: "ar_invoice", job_invoice_id: "ji-5448", expected_or_paid_date: "2027-01-05", override_payment_date: "", status: "scheduled" },
  ];

  // 1. OVERDUE (Sent) vs Part-paid with settled tranche date -> ZERO discrepancies on BOTH sides
  const cleanRes = buildAndEval({
    acctStatus: "OVERDUE",
    pulseStatus: "Part-paid",
    tranches: settledAndOpenTranches,
  });
  assert.equal(cleanRes.flaggedRows.length, 0, `Expected 0 flagged rows, got ${JSON.stringify(cleanRes.flaggedRows)}`);

  // 2. PAID vs Part-paid with settled tranche matching 2026-06-25 -> flags statusMismatch on both sides, NOT payDateMismatch
  const paidRes = buildAndEval({
    acctStatus: "PAID",
    pulseStatus: "Part-paid",
    tranches: settledAndOpenTranches,
  });
  const leftFlag = paidRes.flaggedRows.find((r) => r.side === "app_vs_pulse");
  const rightFlag = paidRes.flaggedRows.find((r) => r.side === "pulse_vs_app");
  assert.ok(leftFlag, "Expected app_vs_pulse flag for PAID vs Part-paid");
  assert.ok(rightFlag, "Expected pulse_vs_app flag for PAID vs Part-paid");
  assert.equal(leftFlag.discrepancy_flags.statusMismatch, true);
  assert.equal(leftFlag.discrepancy_flags.payDateMismatch, false);
  assert.equal(rightFlag.discrepancy_flags.statusMismatch, true);
  assert.equal(rightFlag.discrepancy_flags.payDateMismatch, false, "pulse_vs_app must honor settled tranche paid date");
});
