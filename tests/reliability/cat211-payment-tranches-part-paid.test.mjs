/**
 * Cat211: Unified 1:N Payment/Receipt Tranches (Phase 2 / Migration 0074)
 *
 * Covers:
 *   Cat211.1 — Pure tranche normalization, auto-split instalments, accounting payment compilation
 *   Cat211.2 — Zero-drift equivalence in computeJobVectors & computeContractorCashScheduleFromEntries
 *              (legacy 2-slot Part-paid clones === single canonical parent + 2 tranches across P&L, VAT, Cash)
 *   Cat211.3 — compileWeeklyCashflowModel & extractUpcomingUnpaidInvoices skip settled tranches
 *              and schedule open instalments individually
 *   Cat211.4 — generateCommissionInstalments (`on_client_payment`) pro-rates slices across tranches
 *   Cat211.5 — Sheet Bridge outbound expansion (`expandPaymentTranchesForBridge: true`) produces
 *              multi-slot transient rows while default mode stays 1:1 with canonical DB parent
 *   Cat211.6 — Static security & contract checks on /api/portal/payment-tranches and PaymentTranchesSection.jsx
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  normalizePaymentTranches,
  buildAutoSplitInstalments,
  compileAccountingPaymentsToTranches,
  formatTrancheSummaryLabel,
} from "../../utils/paymentTranchesEngine.js";
import {
  computeJobVectors,
  computeContractorCashScheduleFromEntries,
} from "../../services/calcEngine/jobVectors.js";
import {
  compileWeeklyCashflowModel,
  extractUpcomingUnpaidInvoices,
} from "../../services/weeklyCashflowEngine.js";
import { generateCommissionInstalments } from "../../services/commissionsScheduleEngine.js";
import { projectPhase8ModelToTabGrid } from "../../services/relationalJobsService.js";
import { projectContractorEntriesToOutgNotesGrid } from "../../services/relationalInputsService.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "../..");

test("Cat211.1 — normalizePaymentTranches, buildAutoSplitInstalments, and compileAccountingPaymentsToTranches", () => {
  const split = buildAutoSplitInstalments({
    totalNetAmount: 1000,
    settledTranches: [],
    instalmentCount: 3,
    firstDateYmd: "2026-06-15",
    cadence: "monthly",
    vatRate: 0.2,
    vatApplicable: true,
  });
  assert.equal(split.length, 3);
  const sumSplit = Math.round(split.reduce((s, t) => s + t.amountNet, 0) * 100) / 100;
  assert.equal(sumSplit, 1000);
  assert.equal(split[0].effectiveDateYmd, "2026-06-15");
  assert.equal(split[1].effectiveDateYmd, "2026-07-15");
  assert.equal(split[2].effectiveDateYmd, "2026-08-15");

  const compiled = compileAccountingPaymentsToTranches({
    parentNetAmount: 1000,
    parentGrossAmount: 1200,
    vatRate: 0.2,
    vatApplicable: true,
    payments: [{ paymentId: "pay-1", date: "2026-05-10", amount: 480 }],
    amountPaidGross: 480,
    amountDueGross: 720,
    remainingDueDateYmd: "2026-06-20",
  });
  assert.equal(compiled.tranches.length, 2);
  assert.equal(compiled.paidNetAmount, 400);
  assert.equal(compiled.balanceNetAmount, 600);
  assert.equal(compiled.sumMatchesParent, true);
  assert.equal(compiled.settledCount, 1);
  assert.equal(compiled.openCount, 1);
  assert.equal(compiled.tranches[0].status, "paid");
  assert.equal(compiled.tranches[1].status, "scheduled");
  assert.equal(formatTrancheSummaryLabel(compiled), "1 paid, 1 due");

  const norm = normalizePaymentTranches(compiled.tranches, {
    parentNetAmount: 1000,
    vatRate: 0.2,
    vatApplicable: true,
  });
  assert.equal(norm.sumMatchesParent, true);
  assert.equal(norm.balanceNetAmount, 600);
});

test("Cat211.2 — zero-drift equivalence: legacy 2-slot clones === single parent + 2 tranches", () => {
  const tki = {
    fy_start_date: "2026-01-01",
    vat_rate: 0.2,
    uneven_split: "No",
    use_gross_profit_method: "Yes",
    date_adjustment_rules: {},
  };
  const job = {
    id: "job-1",
    tab_type: "confirmed",
    customer_name: "Acme",
    job_name: "Brand",
    start_date: "2026-02-01",
    end_date: "2026-02-28",
    date_confirmed: "2026-01-15",
    revenue: 1000,
    vat_applicable: "Yes",
    status: "Confirmed",
  };

  // Legacy 2-slot invoice clones (send 2026-02-01, paid £400 on 2026-02-15 [dtp 14], balance £600 on 2026-04-02 [dtp 60])
  const legacyInvs = [
    {
      id: "inv-1a",
      job_id: "job-1",
      slot_index: 0,
      row_offset: 0,
      invoice_ref: "INV-100",
      send_date: "2026-02-01",
      days_to_pay: 14,
      amount: 400,
      status: "Part-paid (received)",
      vat_applicable: "Yes",
    },
    {
      id: "inv-1b",
      job_id: "job-1",
      slot_index: 1,
      row_offset: 0,
      invoice_ref: "INV-100",
      send_date: "2026-02-01",
      days_to_pay: 60,
      amount: 600,
      status: "Part-paid (balance)",
      vat_applicable: "Yes",
    },
  ];
  const modernInvs = [
    {
      id: "inv-1",
      job_id: "job-1",
      slot_index: 0,
      row_offset: 0,
      invoice_ref: "INV-100",
      send_date: "2026-02-01",
      days_to_pay: 60,
      amount: 1000,
      status: "Part-paid",
      vat_applicable: "Yes",
    },
  ];
  const invTranches = [
    {
      id: "tr-1",
      domain: "ar_invoice",
      job_invoice_id: "inv-1",
      tranche_index: 0,
      tranche_kind: "actual_settled",
      amount_net: 400,
      amount_vat: 80,
      amount_gross: 480,
      expected_or_paid_date: "2026-02-15",
      status: "paid",
    },
    {
      id: "tr-2",
      domain: "ar_invoice",
      job_invoice_id: "inv-1",
      tranche_index: 1,
      tranche_kind: "remaining_balance",
      amount_net: 600,
      amount_vat: 120,
      amount_gross: 720,
      expected_or_paid_date: "2026-04-02",
      status: "scheduled",
    },
  ];

  // Legacy 2-slot job expenses (received 2026-02-01, paid £250 on 2026-02-11 [dtp 10], balance £350 on 2026-03-18 [dtp 45])
  const legacyExps = [
    {
      id: "exp-1a",
      job_id: "job-1",
      slot_index: 0,
      row_offset: 0,
      description: "Print",
      received_date: "2026-02-01",
      days_to_pay: 10,
      amount: 250,
      status: "Part-paid (paid)",
      vat_applicable: "Yes",
      external_app_id: "bill-1",
    },
    {
      id: "exp-1b",
      job_id: "job-1",
      slot_index: 1,
      row_offset: 0,
      description: "Print",
      received_date: "2026-02-01",
      days_to_pay: 45,
      amount: 350,
      status: "Part-paid (balance)",
      vat_applicable: "Yes",
      external_app_id: "bill-1",
    },
  ];
  const modernExps = [
    {
      id: "exp-1",
      job_id: "job-1",
      slot_index: 0,
      row_offset: 0,
      description: "Print",
      received_date: "2026-02-01",
      days_to_pay: 45,
      amount: 600,
      status: "Part-paid",
      vat_applicable: "Yes",
      external_app_id: "bill-1",
    },
  ];
  const expTranches = [
    {
      id: "tr-e1",
      domain: "ap_job_expense",
      job_expense_id: "exp-1",
      tranche_index: 0,
      tranche_kind: "actual_settled",
      amount_net: 250,
      amount_vat: 50,
      amount_gross: 300,
      expected_or_paid_date: "2026-02-11",
      status: "paid",
    },
    {
      id: "tr-e2",
      domain: "ap_job_expense",
      job_expense_id: "exp-1",
      tranche_index: 1,
      tranche_kind: "remaining_balance",
      amount_net: 350,
      amount_vat: 70,
      amount_gross: 420,
      expected_or_paid_date: "2026-03-18",
      status: "scheduled",
    },
  ];

  const legacyVecs = computeJobVectors({
    jobs: [job],
    invoices: legacyInvs,
    expenses: legacyExps,
    tenantKeyInfo: tki,
    tabType: "confirmed",
  });
  const modernVecs = computeJobVectors({
    jobs: [job],
    invoices: modernInvs,
    expenses: modernExps,
    tenantKeyInfo: tki,
    tabType: "confirmed",
    paymentTranches: [...invTranches, ...expTranches],
  });

  // Check every vector stream sums identically per month
  assert.equal(legacyVecs.length, modernVecs.length);
  const sumStream = (streams, key, fn) => {
    const out = new Map();
    for (const s of streams || []) {
      const m = fn(s);
      if (!m) continue;
      out.set(m, Math.round(((out.get(m) || 0) + (Number(s?.[key]?.amount) || 0)) * 100) / 100);
    }
    return Object.fromEntries([...out.entries()].sort());
  };
  for (const field of ["cashGross", "vatOnSent", "netOnSent", "netOnPay"]) {
    assert.deepEqual(
      sumStream(modernVecs[0].invoiceStreams, field, (s) => s?.[field]?.start),
      sumStream(legacyVecs[0].invoiceStreams, field, (s) => s?.[field]?.start),
      `invoice stream ${field} must match legacy clones exactly`
    );
  }
  for (const field of ["cashGross", "vatOnRec", "netOnRec"]) {
    assert.deepEqual(
      sumStream(modernVecs[0].expenseStreams, field, (s) => s?.[field]?.start),
      sumStream(legacyVecs[0].expenseStreams, field, (s) => s?.[field]?.start),
      `expense stream ${field} must match legacy clones exactly`
    );
  }

  // Contractor entries cash schedule equivalence
  const fyCalendar = computeFyCalendar("2026-01-01", { fyCount: 3 });
  const outgoingItems = [{ id: "oi-1", name: "Freelancer", section: "contractor", vat_applicable: "Yes" }];
  const legacyCe = [
    {
      id: "ce-1a",
      outgoing_item_id: "oi-1",
      period_ym: "2026-02",
      external_app_id: "c-1",
      amount: 300,
      status: "Part-paid (paid)",
      received_date: "2026-02-01",
      payment_date: "2026-02-15",
      raw_block: "{App ID: c-1}{Amt: 300.00}{Status: Part-paid (paid)}{Rec date: 01/02/2026}{Pay date: 15/02/2026}{Description: Dev}",
    },
    {
      id: "ce-1b",
      outgoing_item_id: "oi-1",
      period_ym: "2026-02",
      external_app_id: "c-1",
      amount: 700,
      status: "Part-paid (balance)",
      received_date: "2026-02-01",
      payment_date: "2026-04-10",
      raw_block: "{App ID: c-1}{Amt: 700.00}{Status: Part-paid (balance)}{Rec date: 01/02/2026}{Pay date: 10/04/2026}{Description: Dev}",
    },
  ];
  const modernCe = [
    {
      id: "ce-1",
      outgoing_item_id: "oi-1",
      period_ym: "2026-02",
      external_app_id: "c-1",
      amount: 1000,
      status: "Part-paid",
      received_date: "2026-02-01",
      payment_date: "2026-04-10",
      raw_block: "{App ID: c-1}{Amt: 1000.00}{Status: Part-paid}{Rec date: 01/02/2026}{Pay date: 10/04/2026}{Description: Dev}",
    },
  ];
  const ceTranches = [
    {
      id: "tr-c1",
      domain: "ap_contractor_entry",
      contractor_entry_id: "ce-1",
      tranche_index: 0,
      tranche_kind: "actual_settled",
      amount_net: 300,
      amount_vat: 60,
      amount_gross: 360,
      expected_or_paid_date: "2026-02-15",
      status: "paid",
    },
    {
      id: "tr-c2",
      domain: "ap_contractor_entry",
      contractor_entry_id: "ce-1",
      tranche_index: 1,
      tranche_kind: "remaining_balance",
      amount_net: 700,
      amount_vat: 140,
      amount_gross: 840,
      expected_or_paid_date: "2026-04-10",
      status: "scheduled",
    },
  ];
  const legOut = computeContractorCashScheduleFromEntries({
    contractorEntries: legacyCe,
    outgoingItems,
    tenantKeyInfo: tki,
    fyCalendar,
  });
  const modOut = computeContractorCashScheduleFromEntries({
    contractorEntries: modernCe,
    outgoingItems,
    tenantKeyInfo: tki,
    fyCalendar,
    paymentTranches: ceTranches,
  });
  assert.deepEqual(modOut.contractorCashByMonth, legOut.contractorCashByMonth);
});

test("Cat211.3 — weeklyCashflowEngine skips settled tranches and schedules open instalments individually", () => {
  const jobs = [
    { id: "j1", tab_type: "confirmed", customer_name: "Acme", job_name: "Build", vat_applicable: "Yes" },
  ];
  const invoices = [
    { id: "i1", job_id: "j1", invoice_ref: "INV-50", send_date: "2026-06-01", days_to_pay: 30, amount: 1000, status: "Part-paid" },
  ];
  const paymentTranches = [
    {
      id: "t1",
      domain: "ar_invoice",
      job_invoice_id: "i1",
      tranche_index: 0,
      tranche_kind: "actual_settled",
      amount_net: 400,
      amount_vat: 80,
      amount_gross: 480,
      expected_or_paid_date: "2026-06-15",
      status: "paid",
    },
    {
      id: "t2",
      domain: "ar_invoice",
      job_invoice_id: "i1",
      tranche_index: 1,
      tranche_kind: "scheduled_instalment",
      amount_net: 300,
      amount_vat: 60,
      amount_gross: 360,
      expected_or_paid_date: "2026-07-05",
      status: "scheduled",
    },
    {
      id: "t3",
      domain: "ar_invoice",
      job_invoice_id: "i1",
      tranche_index: 2,
      tranche_kind: "scheduled_instalment",
      amount_net: 300,
      amount_vat: 60,
      amount_gross: 360,
      expected_or_paid_date: "2026-08-05",
      status: "scheduled",
    },
  ];

  const upcoming = extractUpcomingUnpaidInvoices({
    todayYmd: "2026-06-20",
    vatRate: 0.2,
    jobs,
    invoices,
    paymentTranches,
  });
  assert.equal(upcoming.length, 2);
  assert.equal(upcoming[0].unweightedGrossAmount, 360);
  assert.equal(upcoming[0].expectedDateYmd, "2026-07-05");
  assert.equal(upcoming[1].expectedDateYmd, "2026-08-05");

  const model = compileWeeklyCashflowModel({
    todayYmd: "2026-06-20",
    basisKey: "confirmed",
    openingBalance: 1000,
    vatRate: 0.2,
    jobs,
    invoices,
    paymentTranches,
  });
  const inflowEvents = (model.weeks || []).flatMap((w) =>
    (w.items || []).filter((e) => e.category === "confirmed_in")
  );
  assert.equal(inflowEvents.length, 2);
  assert.equal(inflowEvents[0].amount, 360);
  assert.equal(inflowEvents[0].dateYmd, "2026-07-05");
  assert.equal(inflowEvents[1].dateYmd, "2026-08-05");
});

test("Cat211.4 — generateCommissionInstalments pro-rates on_client_payment slices across tranches", () => {
  const insts = generateCommissionInstalments({
    agreement: {
      id: "agr-1",
      client_id: "c1",
      job_id: "j1",
      tab_type: "confirmed",
      calc_basis: "pct_fee_revenue",
      rate_pct: 10,
      payment_trigger: "on_client_payment",
      payee_type: "contractor",
    },
    job: {
      id: "j1",
      tab_type: "confirmed",
      customer_name: "Acme",
      job_name: "Project",
      date_confirmed: "2026-05-01",
      start_date: "2026-05-01",
      end_date: "2026-05-31",
      revenue: 1000,
    },
    invoices: [
      { id: "i1", job_id: "j1", slot_order: 0, invoice_ref: "INV-1", send_date: "2026-05-01", days_to_pay: 30, amount: 1000, of_which_recharged: 0, status: "Part-paid" },
    ],
    paymentTranches: [
      {
        id: "t1",
        domain: "ar_invoice",
        job_invoice_id: "i1",
        tranche_index: 0,
        tranche_kind: "actual_settled",
        amount_net: 400,
        of_which_recharged: 0,
        expected_or_paid_date: "2026-05-15",
        status: "paid",
      },
      {
        id: "t2",
        domain: "ar_invoice",
        job_invoice_id: "i1",
        tranche_index: 1,
        tranche_kind: "remaining_balance",
        amount_net: 600,
        of_which_recharged: 0,
        expected_or_paid_date: "2026-07-01",
        status: "scheduled",
      },
    ],
    todayYmd: "2026-06-01",
  });
  assert.equal(insts.length, 2);
  assert.equal(insts[0].unweighted_amount, 40);
  assert.equal(insts[0].status, "payable");
  assert.equal(insts[1].unweighted_amount, 60);
  assert.equal(insts[1].status, "scheduled");
});

test("Cat211.5 — Sheet Bridge outbound expansion produces multi-slot rows while default stays 1:1", () => {
  const jobs = [
    { id: "j1", tab_type: "confirmed", customer_name: "Acme", job_name: "Ret", status: "Confirmed", sheet_row_num: 3 },
  ];
  const invoicesByJobId = new Map([
    [
      "j1",
      [
        {
          id: "inv-1",
          job_id: "j1",
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          invoice_ref: "INV-99",
          send_date: "2026-04-01",
          days_to_pay: 60,
          amount: 1000,
          status: "Part-paid",
        },
      ],
    ],
  ]);
  const paymentTranches = [
    {
      id: "t1",
      domain: "ar_invoice",
      job_invoice_id: "inv-1",
      tranche_index: 0,
      tranche_kind: "actual_settled",
      amount_net: 400,
      of_which_recharged: 0,
      expected_or_paid_date: "2026-04-15",
      status: "paid",
    },
    {
      id: "t2",
      domain: "ar_invoice",
      job_invoice_id: "inv-1",
      tranche_index: 1,
      tranche_kind: "remaining_balance",
      amount_net: 600,
      of_which_recharged: 0,
      expected_or_paid_date: "2026-06-01",
      status: "scheduled",
    },
  ];

  const defaultProj = projectPhase8ModelToTabGrid({
    tabName: "Confirmed",
    jobs,
    invoicesByJobId,
    expandPaymentTranchesForBridge: false,
    paymentTranches,
  });
  const bridgeProj = projectPhase8ModelToTabGrid({
    tabName: "Confirmed",
    jobs,
    invoicesByJobId,
    expandPaymentTranchesForBridge: true,
    paymentTranches,
  });
  const defaultInvCount = defaultProj.valuesGrid.slice(2).filter((r) => (r || []).some((c) => String(c || "").includes("INV-99"))).length;
  const bridgeHasBoth = JSON.stringify(bridgeProj.valuesGrid).includes("Part-paid (received)") && JSON.stringify(bridgeProj.valuesGrid).includes("Part-paid (balance)");
  assert.ok(defaultInvCount >= 1);
  assert.equal(JSON.stringify(defaultProj.valuesGrid).includes("Part-paid (received)"), false);
  assert.equal(bridgeHasBoth, true);

  const outgProj = projectContractorEntriesToOutgNotesGrid({
    entries: [
      {
        id: "ce-1",
        outgoing_item_id: "oi-1",
        period_ym: "2026-04",
        sheet_row_num: 13,
        sheet_col_idx: 6,
        block_order: 0,
        external_app_id: "bill-x",
        received_date: "2026-04-01",
        description: "Contractor",
        raw_block: "{App ID: bill-x}{Amt: 1000.00}{Status: Part-paid}{Rec date: 01/04/2026}{Pay date: 01/06/2026}{Description: Contractor}",
      },
    ],
    outgoingItems: [{ id: "oi-1", sheet_row_num: 13, section: "contractor" }],
    paymentTranches: [
      { id: "ct1", domain: "ap_contractor_entry", contractor_entry_id: "ce-1", tranche_index: 0, amount_net: 400, expected_or_paid_date: "2026-04-15", status: "paid" },
      { id: "ct2", domain: "ap_contractor_entry", contractor_entry_id: "ce-1", tranche_index: 1, amount_net: 600, expected_or_paid_date: "2026-06-01", status: "scheduled" },
    ],
    baseValuesGrid: [],
    ymLookups: { Outgoings: { ymToCol: new Map([["2026-04", 6]]) } },
  });
  const noteStr = JSON.stringify(outgProj.valuesGrid);
  assert.ok(noteStr.includes("Part-paid (paid)"));
  assert.ok(noteStr.includes("Part-paid (balance)"));
});

test("Cat211.6 — static security & jargon checks on payment-tranches API and PaymentTranchesSection UI", () => {
  const apiSrc = fs.readFileSync(path.join(ROOT, "pages/api/portal/payment-tranches.js"), "utf8");
  assert.ok(apiSrc.includes("resolveLiveSessionUser"));
  assert.ok(apiSrc.includes("assertTrustedOrigin"));
  assert.ok(apiSrc.includes("isReadOnlySession"));
  assert.ok(apiSrc.includes("checkRateLimit"));
  assert.ok(apiSrc.includes("assertClientPortalLive"));
  assert.ok(apiSrc.includes("sanitizeSpreadsheetTerms"));

  const uiSrc = fs
    .readFileSync(path.join(ROOT, "components/portal/PaymentTranchesSection.jsx"), "utf8")
    .replaceAll("sanitizeSpreadsheetTerms", "");
  for (const banned of ["spreadsheet", "google sheet", "importrange", "cellref", "row_offset", "keyinfo"]) {
    assert.equal(uiSrc.toLowerCase().includes(banned), false, `UI must not contain jargon: ${banned}`);
  }
});
