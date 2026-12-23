import test from "node:test";
import assert from "node:assert/strict";

import {
  analyzeRetainerInvoiceMixedLines_,
  buildAccountingInvoiceLineItemsIndex_,
  hasExplicitMultiMonthDescription_,
  resolveFixedRetainerChildSchedule_,
  checkRevenueMismatchFromEntities_,
  checkRetainerScheduleAnomaliesFromEntities_,
  checkSheetBridgeRetainerEditsFromEntities_,
} from "../../services/proactiveEntityChecks.js";
import { inspectInboundRetainerInvoiceEdits_ } from "../../services/clientSheetBridgeService.js";
import { buildProactiveFinancialImpactNote } from "../../utils/proactiveFinancialImpact.js";
import { ADMIN_ONLY_PROACTIVE_TYPES, PROACTIVE_TYPE_LABELS } from "../../utils/helpers.js";

function mkBucket(rowOffset, sheetRow, invoices) {
  return {
    rowOffset,
    sheetRow,
    invoices: invoices.map((inv, idx) => ({
      id: inv.id || `inv-${rowOffset}-${idx}`,
      accountingInvoiceId: inv.accountingInvoiceId || null,
      rowOffset,
      slotIndex: idx,
      amountRaw: inv.amount,
      amountNum: Number(inv.amount),
      rechargedRaw: inv.recharged || 0,
      rechargedNum: Number(inv.recharged || 0),
      invoiceRef: inv.invoiceRef || "",
      sendDateRaw: inv.sendDate || "",
      daysToPayRaw: inv.daysToPay ?? 30,
      status: inv.status || "Paid",
      hasSlotData: true,
    })),
    expenses: [],
  };
}

test("Cat189.1: analyzeRetainerInvoiceMixedLines_ detects single-line, subset, and skips multi-month identical retainer lines", () => {
  // Single-line match (Eleven #1647 shape)
  const mixedSingle = analyzeRetainerInvoiceMixedLines_(
    [
      { a: 1250, d: "Ongoing Success Retainer", r: false, ac: "200", an: "Sales" },
      { a: 1375, d: "Additional hours - design", r: false, ac: "200", an: "Sales" },
    ],
    1250
  );
  assert.equal(mixedSingle.isMixedRetainerInvoice, true);
  assert.equal(mixedSingle.matchType, "single_line");
  assert.equal(mixedSingle.retainerTotal, 1250);
  assert.equal(mixedSingle.extraTotal, 1375);

  // Subset match (2 retainer lines summing to £1,250 + extra line)
  const mixedSubset = analyzeRetainerInvoiceMixedLines_(
    [
      { a: 750, d: "Monthly support tier A", r: false, ac: "200", an: "Sales" },
      { a: 500, d: "Monthly maintenance tier B", r: false, ac: "200", an: "Sales" },
      { a: 400, d: "Ad-hoc emergency fix", r: false, ac: "200", an: "Sales" },
    ],
    1250
  );
  assert.equal(mixedSubset.isMixedRetainerInvoice, true);
  assert.equal(mixedSubset.matchType, "subset");
  assert.equal(mixedSubset.retainerTotal, 1250);
  assert.equal(mixedSubset.extraTotal, 400);

  // Genuine multi-month retainer split into identical monthly retainer lines -> NOT mixed
  const multiMonthSame = analyzeRetainerInvoiceMixedLines_(
    [
      { a: 1250, d: "Monthly retainer", r: false, ac: "200", an: "Sales" },
      { a: 1250, d: "Monthly retainer", r: false, ac: "200", an: "Sales" },
      { a: 1250, d: "Monthly retainer", r: false, ac: "200", an: "Sales" },
    ],
    1250
  );
  assert.equal(multiMonthSame.isMixedRetainerInvoice, false);
});

test("Cat189.2: resolveFixedRetainerChildSchedule_ catches Eleven-style overbill and preserves Goodman Masson & STEM", () => {
  // Eleven Lousin Apparel: 3m retainer [1, 2.1, 1] -> Nov 2026 expectedMult=1, scheduleOverflow=true
  const elevenSched = resolveFixedRetainerChildSchedule_({
    effectiveBuckets: [
      mkBucket(1, 407, [{ invoiceRef: "INV-1615", amount: 1250, sendDate: "19-Oct-26" }]),
      mkBucket(2, 408, [{ invoiceRef: "INV-1647", amount: 2625, sendDate: "15-Nov-26" }]),
      mkBucket(3, 409, [{ invoiceRef: "INV-1648", amount: 1250, sendDate: "15-Dec-26" }]),
    ],
    feeBudget: 1250,
    startDate: new Date(2026, 9, 1), // Oct 2026
    endDate: new Date(2026, 11, 31), // Dec 2026 (3 months)
    jobEndFinite: true,
    seriesInterval: 1,
  });
  assert.equal(elevenSched.contractMonths, 3);
  assert.equal(elevenSched.scheduleOverflow, true);
  assert.equal(elevenSched.entries[1].expectedMult, 1);
  assert.equal(elevenSched.entries[1].periodLabel, "Nov 2026");
  assert.equal(elevenSched.entries[2].periodLabel, "Dec 2026");

  // Thrive Goodman Masson: 6m retainer [3, 3] with seriesInterval=1 -> preserved (0 shifts, no overflow)
  const gmSched = resolveFixedRetainerChildSchedule_({
    effectiveBuckets: [
      mkBucket(1, 10, [{ invoiceRef: "GM-1", amount: 47490, sendDate: "01-Jul-26" }]),
      mkBucket(2, 11, [{ invoiceRef: "GM-2", amount: 47490, sendDate: "01-Oct-26" }]),
    ],
    feeBudget: 15830,
    startDate: new Date(2026, 6, 1),
    endDate: new Date(2026, 11, 31),
    jobEndFinite: true,
    seriesInterval: 1,
  });
  assert.equal(gmSched.scheduleOverflow, false);
  assert.equal(gmSched.shiftedPeriodsCount, 0);
  assert.equal(gmSched.entries[0].expectedMult, 3);
  assert.equal(gmSched.entries[1].expectedMult, 3);

  // Thrive STEM: 9m retainer [3, 3, 1] with seriesInterval=1 -> preserved (0 shifts, no overflow)
  const stemSched = resolveFixedRetainerChildSchedule_({
    effectiveBuckets: [
      mkBucket(1, 20, [{ invoiceRef: "ST-1", amount: 3450, sendDate: "01-Aug-25" }]),
      mkBucket(2, 21, [{ invoiceRef: "ST-2", amount: 3450, sendDate: "01-Nov-25" }]),
      mkBucket(3, 22, [{ invoiceRef: "ST-3", amount: 1150, sendDate: "01-Feb-26" }]),
    ],
    feeBudget: 1150,
    startDate: new Date(2025, 7, 1),
    endDate: new Date(2026, 3, 30),
    jobEndFinite: true,
    seriesInterval: 1,
  });
  assert.equal(stemSched.scheduleOverflow, false);
  assert.equal(stemSched.shiftedPeriodsCount, 0);
  assert.equal(stemSched.entries[0].expectedMult, 3);
  assert.equal(stemSched.entries[1].expectedMult, 3);
  assert.equal(stemSched.entries[2].expectedMult, 1);
});

test("Cat189.3: checkRevenueMismatchFromEntities_ emits mixed-line heading, Nov 2026 period, and commission metadata", () => {
  const jobId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const seriesId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const accInvId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const bundle = {
    confirmedJobs: [
      {
        id: jobId,
        retainer_series_id: seriesId,
        sheet_row_num: 406,
        sheet_child_row_count: 3,
        customer_name: "Lousin Apparel Limited",
        job_name: "Development, Web Design, Ecommerce",
        project_code: "869E82R3A",
        revenue: 1250,
        direct_costs: 0,
        recharged_expenses: 0,
        job_type: "Retainer",
        start_date: "19-Oct-26",
        end_date: "31-Dec-26",
        raw_scalars: {},
      },
    ],
    pipelineJobs: [],
    invoicesByJobId: new Map([
      [jobId, [
        { id: "ji-1", job_id: jobId, row_offset: 1, slot_index: 0, amount: 1250, invoice_ref: "INV-1615", send_date: "19-Oct-26", status: "Paid", days_to_pay: 10 },
        { id: "ji-2", job_id: jobId, accounting_invoice_id: accInvId, row_offset: 2, slot_index: 0, amount: 2625, invoice_ref: "INV-1647", send_date: "15-Nov-26", status: "Paid", days_to_pay: 23 },
        { id: "ji-3", job_id: jobId, row_offset: 3, slot_index: 0, amount: 1250, invoice_ref: "INV-1648", send_date: "15-Dec-26", status: "Sent", days_to_pay: 30 },
      ]],
    ]),
    expensesByJobId: new Map(),
    retainerPeriodsByJobId: new Map(),
    seriesById: new Map([[seriesId, { id: seriesId, billing_interval_months: 1 }]]),
    commissionsByJobId: new Map(),
    commissionsBySeriesId: new Map([[seriesId, [{ id: "cm-1", calc_basis: "percentage", rate_pct: 15, payee_display_name: "MNC" }]]]),
    accountingInvoices: [
      {
        id: accInvId,
        contact_name: "Lousin Apparel Limited",
        invoice_number: "INV-1647",
        line_items: [
          { a: 1250, d: "Ongoing Success", r: false, ac: "200", an: "Retainer" },
          { a: 1375, d: "Additional Hours", r: false, ac: "200", an: "Ad-hoc" },
        ],
      },
    ],
    automationLogEntries: [],
  };

  const alerts = checkRevenueMismatchFromEntities_("Eleven", { relationalBundle: bundle, now: new Date("2026-12-22T00:00:00Z") });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].heading, "Retainer invoice includes extra ad-hoc items");
  assert.equal(alerts[0].periodLabel, "Nov 2026");
  assert.equal(alerts[0].billableBudget, "1250.00");
  assert.equal(alerts[0].totalInvoiced, "2625.00");
  assert.equal(alerts[0].mixedRetainerSplit.isMixedRetainerInvoice, true);
  assert.equal(alerts[0].mixedRetainerSplit.extraTotal, 1375);
  assert.equal(alerts[0].hasRetainerCommission, true);
  assert.equal(alerts[0].primaryJobInvoiceId, "ji-2");
});

test("Cat189.4: checkRetainerScheduleAnomaliesFromEntities_ handles duplicate months, split-ref dedupe, ended cutoff, and date-shift auto-resolve", () => {
  const jobId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const oldJobId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const bundle = {
    confirmedJobs: [
      {
        id: jobId,
        sheet_row_num: 10,
        sheet_child_row_count: 4,
        customer_name: "Acme Ltd",
        job_name: "Monthly Retainer",
        project_code: "ACME-1",
        revenue: 1000,
        job_type: "Retainer",
        start_date: "01-Oct-26",
        end_date: "31-Jan-27",
        raw_scalars: {},
      },
      {
        id: oldJobId,
        sheet_row_num: 20,
        sheet_child_row_count: 2,
        customer_name: "Old Co",
        job_name: "Historic Retainer",
        project_code: "OLD-1",
        revenue: 1000,
        job_type: "Retainer",
        start_date: "01-Jan-25",
        end_date: "31-Mar-25",
        raw_scalars: {},
      },
    ],
    pipelineJobs: [],
    invoicesByJobId: new Map([
      [jobId, [
        { id: "j1", job_id: jobId, row_offset: 1, slot_index: 0, amount: 1000, invoice_ref: "INV-101", send_date: "05-Nov-26", status: "Paid" },
        { id: "j2", job_id: jobId, row_offset: 2, slot_index: 0, amount: 500, invoice_ref: "INV-102", send_date: "20-Nov-26", status: "Sent" },
        // Weekend-slip pair 27 days apart on adjacent rows must NOT trigger duplicate_month_invoices
        { id: "j3", job_id: jobId, row_offset: 3, slot_index: 0, amount: 1000, invoice_ref: "INV-103", send_date: "01-Sep-26", status: "Paid" },
        { id: "j4", job_id: jobId, row_offset: 4, slot_index: 0, amount: 1000, invoice_ref: "INV-104", send_date: "28-Sep-26", status: "Paid" },
      ]],
      [oldJobId, [
        { id: "o1", job_id: oldJobId, row_offset: 1, slot_index: 0, amount: 1000, invoice_ref: "INV-OLD-1", send_date: "01-Feb-25", status: "Paid" },
        { id: "o2", job_id: oldJobId, row_offset: 2, slot_index: 0, amount: 1000, invoice_ref: "INV-OLD-2", send_date: "25-Feb-25", status: "Paid" },
      ]],
    ]),
    expensesByJobId: new Map(),
    retainerPeriodsByJobId: new Map(),
    seriesById: new Map(),
    accountingInvoices: [],
    automationLogEntries: [
      {
        timestampFormatted: "20-Dec-26",
        category: "Invoices",
        summary: "Updated invoice",
        details: "[Retainer Date Shift] Invoice INV-101 on Acme Ltd | Monthly Retainer [ACME-1] (RowOffset 1): send date shifted by 30 days (05-Oct-26 -> 05-Nov-26) to match accounting.",
      },
      {
        timestampFormatted: "20-Dec-26",
        category: "Invoices",
        summary: "Removed invoice",
        details: "[Retainer Date Shift] Invoice INV-GONE on Acme Ltd | Monthly Retainer [ACME-1] (RowOffset 1): send date shifted by 30 days (05-Oct-26 -> 05-Nov-26) to match accounting.",
      },
    ],
  };

  const alerts = checkRetainerScheduleAnomaliesFromEntities_("Eleven", { relationalBundle: bundle, now: new Date("2026-12-22T00:00:00Z") });
  const kinds = alerts.map((a) => `${a.endClientName}:${a.anomalyKind}:${a.invoiceRef || a.periodYm}`).sort();
  assert.deepEqual(kinds, [
    "Acme Ltd:duplicate_month_invoices:2026-11",
    "Acme Ltd:full_month_date_shift:INV-101",
  ]);
});

test("Cat189.5 & 189.6: inspectInboundRetainerInvoiceEdits_ & checkSheetBridgeRetainerEditsFromEntities_ detect and auto-resolve", () => {
  const jobId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const accInvId = "99999999-9999-4999-8999-999999999999";
  const rowVals = new Array(65).fill("");
  rowVals[41] = 2625;
  rowVals[42] = "INV-1647";
  rowVals[43] = "15-Nov-26";
  rowVals[45] = "Paid";
  const mergedValues = [];
  mergedValues[407] = rowVals;

  const findings = inspectInboundRetainerInvoiceEdits_({
    confirmedMergeResult: {
      tabName: "Confirmed",
      merge: {
        mergedValues,
        inboundCellChanges: [
          { tabName: "Confirmed", row0: 407, col0: 41, from: 1250, to: 2625 },
          { tabName: "Confirmed", row0: 407, col0: 42, from: "INV-TO-SEND", to: "INV-1647" },
        ],
      },
    },
    confirmedJobs: [{
      id: jobId,
      sheet_row_num: 406,
      sheet_child_row_count: 3,
      customer_name: "Lousin Apparel Limited",
      job_name: "Ecommerce Retainer",
      project_code: "869E82R3A",
      revenue: 1250,
      job_type: "Retainer",
      start_date: "19-Oct-26",
      end_date: "31-Dec-26",
    }],
    invoicesByJobId: new Map([[jobId, [
      { id: "ji-2", job_id: jobId, accounting_invoice_id: accInvId, row_offset: 2, slot_index: 0, amount: 1250, invoice_ref: "INV-TO-SEND", send_date: "15-Nov-26", status: "Placeholder" },
    ]]]),
    retainerSeriesById: new Map(),
    accountingInvoices: [{
      id: accInvId,
      contact_name: "Lousin Apparel Limited",
      invoice_number: "INV-1647",
      line_items: [
        { a: 1250, d: "Ongoing Success", r: false, ac: "200", an: "Sales" },
        { a: 1375, d: "Additional Hours", r: false, ac: "200", an: "Sales" },
      ],
    }],
  });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].editKind, "mixed_or_overbilled_invoice");
  assert.equal(findings[0].mixedRetainerSplit.isMixedRetainerInvoice, true);

  // Active bridge edit alert when live invoice is still £2,625
  const activeBundle = {
    confirmedJobs: [{
      id: jobId,
      sheet_row_num: 406,
      sheet_child_row_count: 3,
      customer_name: "Lousin Apparel Limited",
      job_name: "Ecommerce Retainer",
      project_code: "869E82R3A",
      revenue: 1250,
      job_type: "Retainer",
      start_date: "19-Oct-26",
      end_date: "31-Dec-26",
      raw_scalars: {},
    }],
    pipelineJobs: [],
    invoicesByJobId: new Map([[jobId, [
      { id: "ji-2", job_id: jobId, accounting_invoice_id: accInvId, row_offset: 2, slot_index: 0, amount: 2625, invoice_ref: "INV-1647", send_date: "15-Nov-26", status: "Paid" },
    ]]]),
    expensesByJobId: new Map(),
    retainerPeriodsByJobId: new Map(),
    seriesById: new Map(),
    accountingInvoices: [],
    automationLogEntries: [{
      timestampFormatted: "21-Dec-26",
      category: "Sheet Bridge",
      summary: "Direct sheet edit on retainer invoice",
      details: `[Sheet Bridge Retainer Guard] job=${jobId}|inv=INV-1647|off=2|kind=mixed_or_overbilled_invoice|client=Lousin Apparel Limited|name=Ecommerce Retainer|code=869E82R3A|msg=Direct edit detected`,
    }],
  };
  const liveAlerts = checkSheetBridgeRetainerEditsFromEntities_("Eleven", { relationalBundle: activeBundle, retainerDurationMode: "10-day up bias", now: new Date("2026-12-22T00:00:00Z") });
  assert.equal(liveAlerts.length, 1);

  // Auto-resolves once split down to £1,250
  const clearedBundle = {
    ...activeBundle,
    _cachedProactiveEntities: undefined,
    invoicesByJobId: new Map([[jobId, [
      { id: "ji-2", job_id: jobId, accounting_invoice_id: accInvId, row_offset: 2, slot_index: 0, amount: 1250, invoice_ref: "INV-1647", send_date: "15-Nov-26", status: "Paid" },
    ]]]),
  };
  const clearedAlerts = checkSheetBridgeRetainerEditsFromEntities_("Eleven", { relationalBundle: clearedBundle, retainerDurationMode: "10-day up bias", now: new Date("2026-12-22T00:00:00Z") });
  assert.equal(clearedAlerts.length, 0);
});

test("Cat189.7: Rule 13 isolation — admin-only guard and zero spreadsheet jargon in non-admin notes", () => {
  assert.equal(ADMIN_ONLY_PROACTIVE_TYPES.has("sheet_bridge_retainer_edit"), true);
  assert.equal(ADMIN_ONLY_PROACTIVE_TYPES.has("retainer_schedule_anomaly"), false);
  assert.ok(PROACTIVE_TYPE_LABELS.retainer_schedule_anomaly);
  assert.ok(PROACTIVE_TYPE_LABELS.sheet_bridge_retainer_edit);

  const notes = [
    buildProactiveFinancialImpactNote({
      alertType: "retainer_schedule_anomaly",
      metadata: { anomalyKind: "schedule_overflow", contractMonths: 3, inferredMonths: 4 },
    }),
    buildProactiveFinancialImpactNote({
      alertType: "retainer_schedule_anomaly",
      metadata: { anomalyKind: "duplicate_month_invoices", periodLabel: "Nov 2026" },
    }),
    buildProactiveFinancialImpactNote({
      alertType: "retainer_schedule_anomaly",
      metadata: { anomalyKind: "full_month_date_shift", invoiceRef: "INV-101", shiftDays: 30 },
    }),
  ];
  for (const n of notes) {
    assert.ok(n && n.headline && n.detail);
    const combined = `${n.headline} ${n.detail}`;
    assert.equal(/\b(sheet|spreadsheet|tab|cell|workbook|row)\b/i.test(combined), false, `Found sheet jargon: ${combined}`);
  }
});

test("Cat189.8: hasExplicitMultiMonthDescription_ handles explicit month phrases and skips lowercase 'may'", () => {
  assert.equal(hasExplicitMultiMonthDescription_("Marketing Retainer Services - October, November and December"), true);
  assert.equal(hasExplicitMultiMonthDescription_("Marketing Retainer Services - January and February 2026"), true);
  assert.equal(hasExplicitMultiMonthDescription_("Quarterly retainer Q1"), true);
  assert.equal(hasExplicitMultiMonthDescription_("Marketing retainer - April (may vary)"), false);
  assert.equal(hasExplicitMultiMonthDescription_("Marketing retainer - April and May"), true);
  assert.equal(hasExplicitMultiMonthDescription_("Monthly retainer - March 2026"), false);
});

test("Cat189.9: Martina Quinn Finance [3, 2, 1, 1] produces 0 shifts and 0 revenue_mismatch alerts; [3, 1, 1, 1] & [1, 1, 2, 1] behave accurately", () => {
  // 1) Martina Quinn Finance [3, 2, 1, 1] (9-month contract, 1 Aug 2025 – 30 Apr 2026, £1,150/mo)
  const mqJobId = "11111111-1111-4111-8111-111111111111";
  const mqSeriesId = "22222222-2222-4222-8222-222222222222";
  const mqBundle = {
    confirmedJobs: [
      {
        id: mqJobId,
        retainer_series_id: mqSeriesId,
        sheet_row_num: 100,
        sheet_child_row_count: 4,
        customer_name: "Martina Quinn Finance",
        job_name: "RMO outsourcing",
        project_code: "",
        revenue: 1150,
        direct_costs: 0,
        recharged_expenses: 0,
        job_type: "Retainer",
        start_date: "1-Aug-25",
        end_date: "30-Apr-26",
        raw_scalars: {},
      },
    ],
    pipelineJobs: [],
    invoicesByJobId: new Map([
      [mqJobId, [
        { id: "mq-1", job_id: mqJobId, accounting_invoice_id: "ac-1", row_offset: 1, slot_index: 0, amount: 3450, invoice_ref: "2008-1", send_date: "1-Oct-25", status: "Paid", days_to_pay: 44 },
        { id: "mq-2", job_id: mqJobId, accounting_invoice_id: "ac-2", row_offset: 2, slot_index: 0, amount: 2300, invoice_ref: "2071-1", send_date: "9-Jan-26", status: "Paid", days_to_pay: 14 },
        { id: "mq-3", job_id: mqJobId, accounting_invoice_id: "ac-3", row_offset: 3, slot_index: 0, amount: 1150, invoice_ref: "2092-1", send_date: "1-Mar-26", status: "Paid", days_to_pay: 51 },
        { id: "mq-4", job_id: mqJobId, accounting_invoice_id: "ac-4", row_offset: 4, slot_index: 0, amount: 1150, invoice_ref: "2119-1", send_date: "1-Apr-26", status: "Paid", days_to_pay: 29 },
      ]],
    ]),
    expensesByJobId: new Map(),
    retainerPeriodsByJobId: new Map(),
    seriesById: new Map([[mqSeriesId, { id: mqSeriesId, billing_interval_months: 1 }]]),
    accountingInvoices: [
      { id: "ac-1", contact_name: "Martina Quinn Finance", invoice_number: "2008-1", description: "Marketing Retainer Services - October, November and December", line_items: [{ a: 3450, d: "Marketing Retainer Services - October, November and December", r: 0 }] },
      { id: "ac-2", contact_name: "Martina Quinn Finance", invoice_number: "2071-1", description: "Marketing Retainer Services - January and February 2026", line_items: [{ a: 2300, d: "Marketing Retainer Services - January and February 2026", r: 0 }] },
      { id: "ac-3", contact_name: "Martina Quinn Finance", invoice_number: "2092-1", description: "Marketing Retainer - March 2026", line_items: [{ a: 1150, d: "Marketing Retainer - March 2026", r: 0 }] },
      { id: "ac-4", contact_name: "Martina Quinn Finance", invoice_number: "2119-1", description: "Marketing Retainer fee - April,", line_items: [{ a: 1150, d: "Marketing Retainer fee - April,", r: 0 }] },
    ],
    automationLogEntries: [],
  };

  const mqLineIdx = buildAccountingInvoiceLineItemsIndex_({ relationalBundle: mqBundle });
  const mqSched = resolveFixedRetainerChildSchedule_({
    effectiveBuckets: [
      mkBucket(1, 101, [{ id: "mq-1", accountingInvoiceId: "ac-1", invoiceRef: "2008-1", amount: 3450, sendDate: "1-Oct-25" }]),
      mkBucket(2, 102, [{ id: "mq-2", accountingInvoiceId: "ac-2", invoiceRef: "2071-1", amount: 2300, sendDate: "9-Jan-26" }]),
      mkBucket(3, 103, [{ id: "mq-3", accountingInvoiceId: "ac-3", invoiceRef: "2092-1", amount: 1150, sendDate: "1-Mar-26" }]),
      mkBucket(4, 104, [{ id: "mq-4", accountingInvoiceId: "ac-4", invoiceRef: "2119-1", amount: 1150, sendDate: "1-Apr-26" }]),
    ],
    feeBudget: 1150,
    startDate: new Date(2025, 7, 1),
    endDate: new Date(2026, 3, 30),
    jobEndFinite: true,
    seriesInterval: 1,
    customerName: "Martina Quinn Finance",
    lineItemsIndex: mqLineIdx,
  });
  assert.equal(mqSched.shiftedPeriodsCount, 0);
  assert.deepEqual(mqSched.entries.map((e) => e.expectedMult), [3, 2, 1, 1]);

  const mqAlerts = checkRevenueMismatchFromEntities_("Thrive Recruitment Marketing", {
    relationalBundle: mqBundle,
    now: new Date("2026-12-23T00:00:00Z"),
  });
  assert.equal(mqAlerts.length, 0);

  // 2) Quarterly-then-monthly switch [3, 1, 1, 1] protected by forward send-date gap
  const switchSched = resolveFixedRetainerChildSchedule_({
    effectiveBuckets: [
      mkBucket(1, 10, [{ invoiceRef: "SW-1", amount: 3000, sendDate: "01-Oct-25" }]),
      mkBucket(2, 11, [{ invoiceRef: "SW-2", amount: 1000, sendDate: "01-Jan-26" }]),
      mkBucket(3, 12, [{ invoiceRef: "SW-3", amount: 1000, sendDate: "01-Feb-26" }]),
      mkBucket(4, 13, [{ invoiceRef: "SW-4", amount: 1000, sendDate: "01-Mar-26" }]),
    ],
    feeBudget: 1000,
    startDate: new Date(2025, 9, 1),
    endDate: new Date(2026, 8, 30),
    jobEndFinite: true,
    seriesInterval: 1,
  });
  assert.equal(switchSched.shiftedPeriodsCount, 0);
  assert.equal(switchSched.entries[0].expectedMult, 3);

  // 3) Accidental double-bill on monthly cadence [1, 1, 2, 1] is STILL caught with metadata
  const dblJobId = "33333333-3333-4333-8333-333333333333";
  const dblSeriesId = "44444444-4444-4444-8444-444444444444";
  const dblBundle = {
    confirmedJobs: [
      {
        id: dblJobId,
        retainer_series_id: dblSeriesId,
        sheet_row_num: 50,
        sheet_child_row_count: 4,
        customer_name: "Beta Co",
        job_name: "Monthly Retainer",
        project_code: "",
        revenue: 1000,
        direct_costs: 0,
        recharged_expenses: 0,
        job_type: "Retainer",
        start_date: "01-Jan-26",
        end_date: "31-Dec-26",
        raw_scalars: {},
      },
    ],
    pipelineJobs: [],
    invoicesByJobId: new Map([
      [dblJobId, [
        { id: "d-1", job_id: dblJobId, accounting_invoice_id: "da-1", row_offset: 1, slot_index: 0, amount: 1000, invoice_ref: "DB-1", send_date: "01-Jan-26", status: "Paid" },
        { id: "d-2", job_id: dblJobId, accounting_invoice_id: "da-2", row_offset: 2, slot_index: 0, amount: 1000, invoice_ref: "DB-2", send_date: "01-Feb-26", status: "Paid" },
        { id: "d-3", job_id: dblJobId, accounting_invoice_id: "da-3", row_offset: 3, slot_index: 0, amount: 2000, invoice_ref: "DB-3", send_date: "01-Mar-26", status: "Paid" },
        { id: "d-4", job_id: dblJobId, accounting_invoice_id: "da-4", row_offset: 4, slot_index: 0, amount: 1000, invoice_ref: "DB-4", send_date: "01-Apr-26", status: "Paid" },
      ]],
    ]),
    expensesByJobId: new Map(),
    retainerPeriodsByJobId: new Map(),
    seriesById: new Map([[dblSeriesId, { id: dblSeriesId, billing_interval_months: 1 }]]),
    accountingInvoices: [
      { id: "da-3", contact_name: "Beta Co", invoice_number: "DB-3", description: "Monthly retainer - March", line_items: [{ a: 2000, d: "Monthly retainer - March", r: 0 }] },
    ],
    automationLogEntries: [],
  };
  const dblAlerts = checkRevenueMismatchFromEntities_("Beta Client", {
    relationalBundle: dblBundle,
    now: new Date("2026-12-23T00:00:00Z"),
  });
  assert.equal(dblAlerts.length, 1);
  assert.equal(dblAlerts[0].periodLabel, "Mar 2026");
  assert.equal(dblAlerts[0].isExactRetainerMultiple, true);
  assert.equal(dblAlerts[0].primaryInvoiceDescription, "Monthly retainer - March");
  assert.equal(dblAlerts[0].recognizedSpreadPeriodLabel, "Mar 2026–Apr 2026");
  assert.equal(dblAlerts[0].recognizedMonthlyRevenue, "1000.00");
  assert.equal(dblAlerts[0].metadata.isExactRetainerMultiple, true);
  assert.equal(dblAlerts[0].metadata.primaryInvoiceDescription, "Monthly retainer - March");
  assert.equal(dblAlerts[0].metadata.recognizedSpreadPeriodLabel, "Mar 2026–Apr 2026");
  assert.equal(dblAlerts[0].metadata.recognizedMonthlyRevenue, "1000.00");
});

test("Cat189.10: buildProactiveFinancialImpactNote reconciles monthly spread rate and omits shift warning when unshifted", () => {
  const note = buildProactiveFinancialImpactNote({
    alertType: "revenue_mismatch",
    jobType: "Retainer",
    isRetainer: true,
    isFixedRetainerPeriod: true,
    recognitionSource: "period_invoices",
    recognisedRevenue: "2625.00",
    feeRevenue: "1250.00",
    periodLabel: "Nov 2026",
    recognizedSpreadPeriodLabel: "Nov 2026–Dec 2026",
    spreadMonthMismatch: true,
    recognizedSpreadMonths: 2,
    expectedPeriodMonths: 1,
    scheduleOverflow: false,
    shiftedPeriodsCount: 0,
  });
  assert.ok(note);
  assert.match(note.headline, /£1,312\.50\/month/);
  assert.match(note.headline, /2 months \(Nov 2026–Dec 2026\)/);
  assert.match(note.headline, /1 month \(Nov 2026\)/);
  assert.doesNotMatch(note.detail, /shift|pushed forward/i);
  assert.doesNotMatch(`${note.headline} ${note.detail}`, /\b(sheet|spreadsheet|tab|cell|workbook|row|slot|formula)\b/i);
  assert.doesNotMatch(`${note.headline} ${note.detail}`, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
});
