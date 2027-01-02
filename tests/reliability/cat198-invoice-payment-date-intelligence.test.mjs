import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { aggregateCustomerPaymentStats } from "../../services/customerPaymentStatsService.js";
import {
  MIN_PREDICTION_SAMPLE_COUNT,
  computeOverrideGraceDeadlineYmd,
  computePredictedInvoiceTiming,
  hasOverrideDateLapsed,
  isAutoPlaceholderInvoiceSlot,
  resolveExpectedPaymentDateMode,
  resolveInvoicePaymentDates,
  resolveTenantDefaultDaysToPay,
  formatPaymentDateSourceShortLabel,
} from "../../utils/invoicePaymentDateEngine.js";
import { assembleUnifiedPortalInvoices } from "../../utils/portalInvoicesHelpers.js";
import {
  compactPortalInvoicesForWire,
  hydratePortalInvoicesPayload,
} from "../../utils/portalPayloadCompact.js";
import {
  compileWeeklyCashflowModel,
  extractUpcomingUnpaidInvoices,
} from "../../services/weeklyCashflowEngine.js";
import {
  extractSandboxCandidateInvoices,
  buildTermsComparisonShiftsMap,
  applyWhatIfSandboxToMonthly,
} from "../../utils/cashWhatIfSandboxHelper.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "../..");

test("Cat198.1: aggregateCustomerPaymentStats computes slippage median/p75 and respects < 3 threshold", () => {
  const refDate = new Date("2026-12-23T00:00:00Z");
  const rows = [
    // Acme Ltd: 4 paid invoices, contractual 30d, actual 35, 38, 40, 120 -> median slippage +9, p75 slippage +30
    { contact_name: "Acme Ltd", status: "PAID", invoice_type: "ACCREC", record_kind: "invoice", total: 1000, issue_date: "2026-06-01", due_date: "2026-07-01", fully_paid_date: "2026-07-06" }, // 35d (+5)
    { contact_name: "Acme Limited", status: "PAID", invoice_type: "ACCREC", record_kind: "invoice", total: 1500, issue_date: "2026-07-01", due_date: "2026-07-31", fully_paid_date: "2026-08-08" }, // 38d (+8)
    { contact_name: "ACME", status: "PAID", invoice_type: "ACCREC", record_kind: "invoice", total: 1200, issue_date: "2026-08-01", due_date: "2026-08-31", fully_paid_date: "2026-09-10" }, // 40d (+10)
    { contact_name: "Acme Ltd", status: "PAID", invoice_type: "ACCREC", record_kind: "invoice", total: 2000, issue_date: "2026-09-01", due_date: "2026-10-01", fully_paid_date: "2026-12-30" }, // 120d (+90)
    // SparseCo: only 2 paid invoices (< MIN_PREDICTION_SAMPLE_COUNT = 3)
    { contact_name: "SparseCo", status: "PAID", invoice_type: "ACCREC", record_kind: "invoice", total: 500, issue_date: "2026-08-01", due_date: "2026-08-31", fully_paid_date: "2026-09-15" },
    { contact_name: "SparseCo", status: "PAID", invoice_type: "ACCREC", record_kind: "invoice", total: 500, issue_date: "2026-09-01", due_date: "2026-10-01", fully_paid_date: "2026-10-16" },
  ];

  const stats = aggregateCustomerPaymentStats(rows, { referenceDate: refDate });
  assert.equal(MIN_PREDICTION_SAMPLE_COUNT, 3);
  assert.ok(stats.acme);
  assert.equal(stats.acme.sampleCount, 4);
  assert.equal(stats.acme.slippageSampleCount, 4);
  assert.equal(stats.acme.medianSlippageDays, 9);
  assert.equal(stats.acme.p75SlippageDays, 30);

  // Short-term 7d deposit invoice predicts 7 + 9 = 16d (not raw 39d median!)
  const depositPred = computePredictedInvoiceTiming({
    sendDateYmd: "2026-12-01",
    termsDays: 7,
    termsDueDateYmd: "2026-12-08",
    customerStat: stats.acme,
  });
  assert.equal(depositPred.hasPrediction, true);
  assert.equal(depositPred.usedSlippage, true);
  assert.equal(depositPred.predictedDaysToPay, 16);
  assert.equal(depositPred.predictedPaymentDateYmd, "2026-12-17");

  // SparseCo (< 3 paid) yields no prediction
  const sparsePred = computePredictedInvoiceTiming({
    sendDateYmd: "2026-12-01",
    termsDays: 30,
    customerStat: stats.sparseco,
  });
  assert.equal(sparsePred.hasPrediction, false);
});

test("Cat198.2: resolveExpectedPaymentDateMode defaults to predicted and respects terms & legacy flag", () => {
  assert.equal(resolveExpectedPaymentDateMode(null), "predicted");
  assert.equal(resolveExpectedPaymentDateMode({}), "predicted");
  assert.equal(resolveExpectedPaymentDateMode({ expected_payment_date_mode: "terms" }), "terms");
  assert.equal(
    resolveExpectedPaymentDateMode({ automation_config: { invoices: { expectedPaymentDateMode: "terms" } } }),
    "terms"
  );
  assert.equal(
    resolveExpectedPaymentDateMode({
      expected_payment_date_mode: "predicted",
      key_info_extra: { useHistoricalCustomerDaysOnPlaceholders: false },
    }),
    "predicted"
  );
  // Legacy test compat: explicit false without expectedPaymentDateMode
  assert.equal(
    resolveExpectedPaymentDateMode({ keyInfoExtra: { useHistoricalCustomerDaysOnPlaceholders: false } }),
    "terms"
  );
});

test("Cat198.3: resolveInvoicePaymentDates handles overrides, Mon-Thu/Fri-Sun grace, lapse, early payer, terms overdue, p75, and roll", () => {
  // Grace deadlines: Wed -> Thu (+1d), Fri -> Mon (+3d), Sat -> Mon (+2d), Sun -> Mon (+1d)
  assert.equal(computeOverrideGraceDeadlineYmd("2026-12-23"), "2026-12-24"); // Wed -> Thu
  assert.equal(computeOverrideGraceDeadlineYmd("2026-12-18"), "2026-12-21"); // Fri -> Mon
  assert.equal(computeOverrideGraceDeadlineYmd("2026-12-19"), "2026-12-21"); // Sat -> Mon
  assert.equal(computeOverrideGraceDeadlineYmd("2026-12-20"), "2026-12-21"); // Sun -> Mon
  assert.equal(hasOverrideDateLapsed("2026-12-18", "2026-12-21"), false);
  assert.equal(hasOverrideDateLapsed("2026-12-18", "2026-12-22"), true);

  const slowStat = {
    sampleCount: 5,
    slippageSampleCount: 5,
    medianDaysToPay: 45,
    p75DaysToPay: 55,
    medianSlippageDays: 15,
    p75SlippageDays: 25,
  };
  const earlyStat = {
    sampleCount: 5,
    slippageSampleCount: 5,
    medianDaysToPay: 15,
    p75DaysToPay: 20,
    medianSlippageDays: -15,
    p75SlippageDays: -10,
  };

  // A) Active override beats predicted & terms
  const activeOv = resolveInvoicePaymentDates({
    status: "Sent",
    sendDateYmd: "2026-12-01",
    acctDueDateYmd: "2026-12-31",
    expectedPaymentDateMode: "predicted",
    customerStat: slowStat,
    overridePaymentDateYmd: "2027-01-25",
    overrideNote: "CFO confirmed Jan payment run",
    todayYmd: "2026-12-23",
    stalePushDays: 7,
  });
  assert.equal(activeOv.effectivePaymentDateYmd, "2027-01-25");
  assert.equal(activeOv.paymentDateSource, "override");
  assert.equal(activeOv.hasActiveOverride, true);
  assert.equal(activeOv.overrideStatus, "active");
  assert.equal(formatPaymentDateSourceShortLabel(activeOv.paymentDateSource), "Custom");

  // B) Override on Friday held during Monday grace day (clamped to todayYmd for cashflow)
  const graceOv = resolveInvoicePaymentDates({
    status: "Sent",
    sendDateYmd: "2026-11-20",
    acctDueDateYmd: "2026-12-20",
    overridePaymentDateYmd: "2026-12-18", // Fri
    overrideNote: "Promised Friday",
    todayYmd: "2026-12-21", // Mon (grace day)
    stalePushDays: 7,
    rollPastDueToFuture: true,
  });
  assert.equal(graceOv.hasActiveOverride, true);
  assert.equal(graceOv.hasLapsedOverride, false);
  assert.equal(graceOv.effectivePaymentDateYmd, "2026-12-21");
  assert.equal(graceOv.paymentDateSource, "override");

  // C) Override lapses Tuesday -> preserves promised date/note & rolls to today + stalePushDays
  const lapsedOv = resolveInvoicePaymentDates({
    status: "Sent",
    sendDateYmd: "2026-11-20",
    acctDueDateYmd: "2026-12-20",
    overridePaymentDateYmd: "2026-12-18",
    overrideNote: "Promised Friday",
    todayYmd: "2026-12-22", // Tue (past Mon grace)
    stalePushDays: 7,
    rollPastDueToFuture: true,
  });
  assert.equal(lapsedOv.hasLapsedOverride, true);
  assert.equal(lapsedOv.overrideStatus, "lapsed");
  assert.equal(lapsedOv.overridePaymentDateYmd, "2026-12-18");
  assert.equal(lapsedOv.overrideNote, "Promised Friday");
  assert.equal(lapsedOv.paymentDateSource, "lapsed_override_rolled");
  assert.equal(lapsedOv.effectivePaymentDateYmd, "2026-12-29");
  assert.equal(lapsedOv.isOverdue, true);
  assert.equal(lapsedOv.overdueDays, 2);

  // D) Early payer predicted date passed, contractual terms still ahead -> falls back to terms
  const earlyFallback = resolveInvoicePaymentDates({
    status: "Sent",
    sendDateYmd: "2026-12-01",
    acctDueDateYmd: "2026-12-31",
    expectedPaymentDateMode: "predicted",
    customerStat: earlyStat,
    todayYmd: "2026-12-23",
    stalePushDays: 7,
  });
  assert.equal(earlyFallback.effectivePaymentDateYmd, "2026-12-31");
  assert.equal(earlyFallback.paymentDateSource, "terms");
  assert.equal(earlyFallback.isOverdue, false);

  // E) Terms passed, predicted still in future -> overdue vs terms, cashflow keeps predicted
  const termsPassedPredAhead = resolveInvoicePaymentDates({
    status: "Sent",
    sendDateYmd: "2026-11-15",
    acctDueDateYmd: "2026-12-15", // 8d overdue on 23 Dec
    expectedPaymentDateMode: "predicted",
    customerStat: slowStat, // 15 Nov + 45d = 30 Dec
    todayYmd: "2026-12-23",
    stalePushDays: 7,
  });
  assert.equal(termsPassedPredAhead.isOverdue, true);
  assert.equal(termsPassedPredAhead.overdueDays, 8);
  assert.equal(termsPassedPredAhead.effectivePaymentDateYmd, "2026-12-30");
  assert.equal(termsPassedPredAhead.paymentDateSource, "predicted");

  // F) Both terms and median predicted passed, p75 still ahead -> steps to p75
  const stepToP75 = resolveInvoicePaymentDates({
    status: "Sent",
    sendDateYmd: "2026-11-05",
    acctDueDateYmd: "2026-12-05",
    expectedPaymentDateMode: "predicted",
    customerStat: slowStat, // median 20 Dec (past), p75 30 Dec (ahead)
    todayYmd: "2026-12-23",
    stalePushDays: 7,
  });
  assert.equal(stepToP75.effectivePaymentDateYmd, "2026-12-30");
  assert.equal(stepToP75.paymentDateSource, "predicted");

  // G) Terms, median, and p75 all passed -> rolls to today + stalePushDays
  const allPastRolled = resolveInvoicePaymentDates({
    status: "Sent",
    sendDateYmd: "2026-10-01",
    acctDueDateYmd: "2026-10-31",
    expectedPaymentDateMode: "predicted",
    customerStat: slowStat,
    todayYmd: "2026-12-23",
    stalePushDays: 10,
    rollPastDueToFuture: true,
  });
  assert.equal(allPastRolled.effectivePaymentDateYmd, "2027-01-02");
  assert.equal(allPastRolled.paymentDateSource, "rolled");
});

test("Cat198.4: Portal invoices assembly, wire compaction, weekly cashflow, and bidirectional comparison skip overrides", () => {
  const stats = {
    acme: {
      key: "acme",
      customerName: "Acme Ltd",
      sampleCount: 5,
      slippageSampleCount: 5,
      medianDaysToPay: 45,
      p75DaysToPay: 55,
      medianSlippageDays: 15,
      p75SlippageDays: 25,
    },
  };

  const rows = assembleUnifiedPortalInvoices({
    confirmedJobs: [
      {
        id: "confirmed-1",
        jobUuid: "j-1",
        rowNumber: 2,
        type: "Confirmed",
        client: "Acme Ltd",
        jobName: "Website build",
        projectRetainer: "Project",
        vat: "Yes",
        revenue: "10000",
        startDate: "2026-12-01",
        endDate: "2026-12-31",
        invoices: [
          {
            amount: "10000",
            ref: "INV-500",
            sendDate: "2026-12-01",
            days: "30",
            status: "Sent",
            overridePaymentDate: "2027-01-20",
            overrideNote: "Agreed with AP",
            overrideStatus: "active",
            paymentDateSource: "override",
          },
        ],
      },
    ],
    pipelineJobs: [],
    accountingInvoices: [
      {
        id: "acct-unassigned",
        invoiceNumber: "INV-501",
        contactName: "Acme Ltd",
        issueDate: "2026-11-10",
        dueDate: "2026-12-10",
        status: "AUTHORISED",
        subTotalGbp: 2000,
        taxTotalGbp: 400,
        totalGbp: 2400,
        amountPaidGbp: 0,
        amountDueGbp: 2400,
        overridePaymentDate: "2026-12-15",
        overrideNote: "Promised mid-Dec",
        overrideStatus: "lapsed",
      },
    ],
    todayYmd: "2026-12-23",
    customerPaymentStats: stats,
    expectedPaymentDateMode: "predicted",
    stalePushDays: 7,
  });

  assert.equal(rows.length, 2);
  const assigned = rows.find((r) => r.invoiceNo === "INV-500");
  const unassigned = rows.find((r) => r.invoiceNo === "INV-501");
  assert.equal(assigned.paymentDate, "2027-01-20");
  assert.equal(assigned.hasActiveOverride, true);
  assert.ok(assigned._searchText.includes("custom"));
  assert.ok(assigned._searchText.includes("agreed with ap"));
  assert.equal(unassigned.hasLapsedOverride, true);
  assert.equal(unassigned.isOverdue, true);
  assert.ok(unassigned._searchText.includes("missed"));

  // Round-trip wire compaction preserves timing fields & search text
  const compacted = compactPortalInvoicesForWire({
    _schemaV: 6,
    invoices: rows,
    jobsById: {},
  });
  const hydrated = hydratePortalInvoicesPayload(compacted);
  assert.equal(hydrated.invoices[0].paymentDate, assigned.paymentDate);
  assert.ok(hydrated.invoices.find((r) => r.invoiceNo === "INV-500")._searchText.includes("custom"));
  assert.ok(hydrated.invoices.find((r) => r.invoiceNo === "INV-501")._searchText.includes("missed"));

  // Weekly cashflow keeps past-due unpaid invoice in open 13-week forecast (never drops out)
  const weeklyJobs = [
    { id: "j1", tab_type: "confirmed", customer_name: "Acme Ltd", job_name: "Retainer", vat_applicable: "Yes" },
  ];
  const weeklyInvs = [
    { id: "i-ov", job_id: "j1", amount: 5000, send_date: "2026-12-01", days_to_pay: 50, status: "Sent", override_payment_date: "2027-01-20", override_status: "active", payment_date_source: "override" },
    { id: "i-past", job_id: "j1", amount: 3000, send_date: "2026-10-01", days_to_pay: 30, status: "Sent" },
  ];
  const model = compileWeeklyCashflowModel({
    todayYmd: "2026-12-23",
    basisKey: "confirmed",
    expectedPaymentDateMode: "predicted",
    stalePushDays: 7,
    customerPaymentStats: stats,
    jobs: weeklyJobs,
    invoices: weeklyInvs,
  });
  const allInflows = model.weeks.flatMap((w) => w.items || []).filter((e) => e.bucket === "inflow");
  assert.equal(allInflows.some((e) => e.id === "inv_i-ov"), true);
  assert.equal(allInflows.some((e) => e.id === "inv_i-past"), true);

  const upcoming = extractUpcomingUnpaidInvoices({
    todayYmd: "2026-12-23",
    expectedPaymentDateMode: "predicted",
    stalePushDays: 7,
    customerPaymentStats: stats,
    jobs: weeklyJobs,
    invoices: weeklyInvs,
  });
  const candidates = extractSandboxCandidateInvoices({
    rawWeeklyRoot: { todayYmd: "2026-12-23", upcomingUnpaidInvoices: upcoming },
    statsByCustomer: stats,
    todayYmd: "2026-12-23",
  });
  // Bidirectional shift toward "terms" skips active override i-ov
  const toTerms = buildTermsComparisonShiftsMap(candidates, "terms", { todayYmd: "2026-12-23" });
  assert.equal(Object.prototype.hasOwnProperty.call(toTerms.shiftsById, "inv_i-ov"), false);
  // Shift toward "predicted" also skips active override i-ov
  const toPred = buildTermsComparisonShiftsMap(candidates, "predicted", { todayYmd: "2026-12-23" });
  assert.equal(Object.prototype.hasOwnProperty.call(toPred.shiftsById, "inv_i-ov"), false);
});

test("Cat198.5: API route security guards (Rule 15 + Phase 12 lazy sheets) and Portal UI hygiene", () => {
  const apiSrc = fs.readFileSync(path.join(APP_ROOT, "pages/api/portal/invoice-payment-date.js"), "utf8");
  for (const guard of [
    "resolveLiveSessionUser",
    "assertTrustedOrigin",
    "isReadOnlySession",
    "checkRateLimit",
    "installSheetIdBoundary",
    "resolveAuthorizedApiTenant",
    "assertClientPortalLive",
    "isSupabaseControlPlaneActive",
    "sanitizeSpreadsheetTerms",
  ]) {
    assert.equal(apiSrc.includes(guard), true, `invoice-payment-date API must call ${guard}`);
  }
  assert.equal(apiSrc.includes("spreadsheets.values."), false);

  for (const rel of [
    "components/portal/PortalInvoicesView.jsx",
    "components/portal/PortalInvoiceDetailModal.jsx",
    "components/portal/cashflow/CashflowSurfaceSection.jsx",
  ]) {
    const src = fs.readFileSync(path.join(APP_ROOT, rel), "utf8");
    assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(src), false, `${rel} must not contain emojis`);
    assert.equal(/fontSize:\s*["']16px["']/.test(src), false, `${rel} must not override input font-size to 16px`);
  }
});

test("Cat198.6: settled Part-paid (received)/(paid) tranches resolve to actual receipt date and are excluded from open 13-week cashflow", () => {
  // 1) Part-paid (received) resolves to sendDate + existingDaysToPay as actual settled date
  const receivedRes = resolveInvoicePaymentDates({
    status: "Part-paid (received)",
    sendDateYmd: "2026-12-13",
    existingDaysToPay: 3,
    acctDueDateYmd: "2026-12-28",
    acctPaidDateYmd: "",
    todayYmd: "2026-12-24",
    rollPastDueToFuture: true,
  });
  assert.equal(receivedRes.paymentDateKind, "actual");
  assert.equal(receivedRes.paymentDateSource, "actual");
  assert.equal(receivedRes.effectivePaymentDateYmd, "2026-12-16");
  assert.equal(receivedRes.effectiveDaysToPay, 3);
  assert.equal(receivedRes.isOverdue, false);

  // Even when parent accounting doc carries a later final paid date, the partial tranche keeps its own receipt lag
  const receivedWithParentPaid = resolveInvoicePaymentDates({
    status: "Part-paid (received)",
    sendDateYmd: "2026-12-13",
    existingDaysToPay: 3,
    acctDueDateYmd: "2026-12-28",
    acctPaidDateYmd: "2026-12-30",
    todayYmd: "2026-12-31",
  });
  assert.equal(receivedWithParentPaid.effectivePaymentDateYmd, "2026-12-16");
  assert.equal(receivedWithParentPaid.effectiveDaysToPay, 3);

  // 2) Part-paid (balance) and composite "Part-paid" remain unpaid due items
  const balDue = resolveInvoicePaymentDates({
    status: "Part-paid (balance)",
    sendDateYmd: "2026-12-13",
    acctDueDateYmd: "2026-12-28",
    todayYmd: "2026-12-24",
    rollPastDueToFuture: true,
  });
  assert.equal(balDue.paymentDateKind, "due");
  assert.equal(balDue.effectivePaymentDateYmd, "2026-12-28");
  assert.equal(balDue.isOverdue, false);

  const balOverdue = resolveInvoicePaymentDates({
    status: "Part-paid (balance)",
    sendDateYmd: "2026-12-13",
    acctDueDateYmd: "2026-12-28",
    todayYmd: "2026-12-30",
    rollPastDueToFuture: true,
    stalePushDays: 7,
  });
  assert.equal(balOverdue.paymentDateKind, "due");
  assert.equal(balOverdue.paymentDateSource, "rolled");
  assert.equal(balOverdue.effectivePaymentDateYmd, "2027-01-06");
  assert.equal(balOverdue.isOverdue, true);

  const compositeDue = resolveInvoicePaymentDates({
    status: "Part-paid",
    sendDateYmd: "2026-12-13",
    acctDueDateYmd: "2026-12-28",
    todayYmd: "2026-12-24",
  });
  assert.equal(compositeDue.paymentDateKind, "due");
  assert.equal(compositeDue.effectivePaymentDateYmd, "2026-12-28");

  // 3) Weekly 13-week cashflow & extractUpcomingUnpaidInvoices exclude settled tranches and keep only unpaid balances
  const acctMap = new Map([
    ["acct-2250", { id: "acct-2250", contact_name: "Harvey Nash", due_date: "2026-12-28", status: "AWAITING_PAYMENT" }],
  ]);
  const jobs = [
    { id: "j-hn", tab_type: "confirmed", customer_name: "Harvey Nash", job_name: "USA Landing Pages", vat_applicable: "No" },
  ];
  const invoices = [
    { id: "i-rec", job_id: "j-hn", accounting_invoice_id: "acct-2250", invoice_ref: "2250", amount: 3918, send_date: "2026-12-13", days_to_pay: 3, status: "Part-paid (received)" },
    { id: "i-bal", job_id: "j-hn", accounting_invoice_id: "acct-2250", invoice_ref: "2250", amount: 12, send_date: "2026-12-13", days_to_pay: 15, status: "Part-paid (balance)" },
  ];
  const jobExpenses = [
    { id: "e-paid", job_id: "j-hn", description: "Supplier P1", amount: 500, received_date: "2026-12-13", days_to_pay: 15, vat_applicable: "No", status: "Part-paid (paid)" },
    { id: "e-bal", job_id: "j-hn", description: "Supplier bal", amount: 200, received_date: "2026-12-13", days_to_pay: 15, vat_applicable: "No", status: "Part-paid (balance)" },
  ];
  const contractorEntries = [
    { id: "c-paid", outgoing_item_id: "o-1", description: "Contractor P1", amount: 300, payment_date: "2026-12-28", status: "Part-paid (paid)" },
    { id: "c-bal", outgoing_item_id: "o-1", description: "Contractor bal", amount: 100, payment_date: "2026-12-28", status: "Part-paid (balance)" },
  ];

  const upcoming = extractUpcomingUnpaidInvoices({
    todayYmd: "2026-12-24",
    horizonDays: 91,
    vatRate: 0.2,
    expectedPaymentDateMode: "terms",
    accountingInvoicesById: acctMap,
    jobs,
    invoices,
  });
  assert.deepEqual(upcoming.map((u) => u.id), ["inv_i-bal"]);
  assert.equal(upcoming[0].unweightedGrossAmount, 12);
  assert.equal(upcoming[0].expectedDateYmd, "2026-12-28");

  const model = compileWeeklyCashflowModel({
    todayYmd: "2026-12-24",
    basisKey: "confirmed",
    vatRate: 0.2,
    expectedPaymentDateMode: "terms",
    accountingInvoicesById: acctMap,
    jobs,
    invoices,
    jobExpenses,
    contractorEntries,
  });
  const items = model.weeks.flatMap((w) => w.items || []);
  assert.equal(items.some((e) => e.id === "inv_i-rec"), false);
  assert.equal(items.some((e) => e.id === "inv_i-bal" && e.amount === 12 && e.dateYmd === "2026-12-28"), true);
  assert.equal(items.some((e) => e.id === "jexp_e-paid"), false);
  assert.equal(items.some((e) => e.id === "jexp_e-bal" && e.amount === -200), true);
  assert.equal(items.some((e) => e.id === "con_c-paid"), false);
  assert.equal(items.some((e) => e.id === "con_c-bal" && e.amount === -100), true);
});

test("Cat198.7: Auto-placeholder terms isolation, dual-mode shifts (incl. >30d & >250 items), rolled-overdue neutrality, inflow deltas, and automator stats", () => {
  // 1) resolveTenantDefaultDaysToPay reads automation_config.invoices.defaultDaysToPay
  assert.equal(resolveTenantDefaultDaysToPay(null, 30), 30);
  assert.equal(resolveTenantDefaultDaysToPay({ automation_config: { invoices: { defaultDaysToPay: "21" } } }, 30), 21);
  assert.equal(resolveTenantDefaultDaysToPay({ default_days_to_pay: 14, automation_config: { invoices: { defaultDaysToPay: "21" } } }, 30), 14);

  // 2) isAutoPlaceholderInvoiceSlot protects manual blank-ref and linked/sent/paid slots
  assert.equal(isAutoPlaceholderInvoiceSlot({ invoice_ref: "PLACE-INV-Jan-27-1234", status: "" }), true);
  assert.equal(isAutoPlaceholderInvoiceSlot({ invoice_ref: "UNRECON-GAP-1", status: "" }), true);
  assert.equal(isAutoPlaceholderInvoiceSlot({ invoice_ref: "PLACEHOLDER", status: "" }), false);
  assert.equal(isAutoPlaceholderInvoiceSlot({ invoice_ref: "", status: "" }), false);
  assert.equal(isAutoPlaceholderInvoiceSlot({ invoice_ref: "MANUAL-INV-1", status: "" }), false);
  assert.equal(isAutoPlaceholderInvoiceSlot({ invoice_ref: "PLACE-INV-Jan-27-1234", status: "Sent" }), false);
  assert.equal(isAutoPlaceholderInvoiceSlot({ invoice_ref: "PLACE-INV-Jan-27-1234", status: "", accounting_invoice_id: "acct-1" }), false);

  const stats = {
    "riverside": {
      key: "riverside",
      customerName: "Riverside",
      sampleCount: 20,
      slippageSampleCount: 20,
      medianDaysToPay: 63,
      p75DaysToPay: 84,
      medianSlippageDays: 42,
      p75SlippageDays: 63,
    },
    "historemix": {
      key: "historemix",
      customerName: "Historemix",
      sampleCount: 17,
      slippageSampleCount: 17,
      medianDaysToPay: 7,
      p75DaysToPay: 10,
      medianSlippageDays: -14,
      p75SlippageDays: -11,
    },
  };

  // 3) Auto-placeholder with existingDaysToPay = 33 must keep termsDaysToPay = 30 (no double-slippage!)
  const autoPhPred = resolveInvoicePaymentDates({
    status: "",
    isPlaceholder: true,
    sendDateYmd: "2027-02-01",
    defaultDaysToPay: 30,
    expectedPaymentDateMode: "predicted",
    customerStat: stats.riverside,
    todayYmd: "2027-01-02",
    existingDaysToPay: 63,
  });
  assert.equal(autoPhPred.termsDaysToPay, 30);
  assert.equal(autoPhPred.predictedDaysToPay, 72); // 30 + 42, NOT 63 + 42!
  assert.equal(autoPhPred.effectiveDaysToPay, 72);

  // Manual blank-ref placeholder preserves custom existingDaysToPay as terms
  const manualPhTerms = resolveInvoicePaymentDates({
    status: "",
    isPlaceholder: false,
    sendDateYmd: "2027-02-01",
    defaultDaysToPay: 30,
    expectedPaymentDateMode: "terms",
    todayYmd: "2027-01-02",
    existingDaysToPay: 45,
  });
  assert.equal(manualPhTerms.termsDaysToPay, 45);
  assert.equal(manualPhTerms.effectiveDaysToPay, 45);

  // 4) Dual-mode extraction + >30d shift + >250 items + overdue rolled invoice stays unshifted
  const jobs = [
    { id: "j-riv", tab_type: "confirmed", customer_name: "Riverside", job_name: "Retainer", vat_applicable: "No" },
    { id: "j-his", tab_type: "confirmed", customer_name: "Historemix", job_name: "Retainer", vat_applicable: "No" },
    { id: "j-pipe", tab_type: "pipeline", customer_name: "Riverside", job_name: "Pipeline deal", vat_applicable: "No", likelihood_pct: 0.5 },
  ];
  const acctMap = new Map([
    ["acct-ovd", { id: "acct-ovd", contact_name: "Riverside", due_date: "2026-12-22", status: "AUTHORISED" }],
  ]);
  const invoices = [
    // Slow payer placeholder currently stored at 72d (predicted: 2027-04-14, terms: 2027-03-03 -> -42d shift!)
    { id: "i-riv-ph", job_id: "j-riv", invoice_ref: "PLACE-INV-Feb-27-1001", amount: 1000, send_date: "2027-02-01", days_to_pay: 72, status: "", is_placeholder: true },
    // Early payer placeholder currently stored at 16d (predicted: 2027-02-17, terms: 2027-03-03 -> +14d shift!)
    { id: "i-his-ph", job_id: "j-his", invoice_ref: "PLACE-INV-Feb-27-1002", amount: 1800, send_date: "2027-02-01", days_to_pay: 16, status: "", is_placeholder: true },
    // Already-rolled overdue Sent invoice (both modes roll to 2027-01-12 -> 0d shift!)
    { id: "i-ovd", job_id: "j-riv", accounting_invoice_id: "acct-ovd", invoice_ref: "6591", amount: 1200, send_date: "2026-12-01", days_to_pay: 42, status: "Sent", terms_due_date: "2026-12-22", terms_days_to_pay: 21, payment_date_source: "rolled" },
    // Pipeline slow payer placeholder (currently at 72d -> terms 30d)
    { id: "i-pipe-ph", job_id: "j-pipe", invoice_ref: "PLACE-INV-Feb-27-1003", amount: 2000, send_date: "2027-02-01", days_to_pay: 72, status: "", is_placeholder: true },
  ];
  // Add 260 tiny placeholders to verify extractSandboxCandidateInvoices keeps >250 items
  for (let idx = 0; idx < 260; idx++) {
    invoices.push({
      id: `i-filler-${idx}`,
      job_id: "j-riv",
      invoice_ref: `PLACE-INV-Mar-27-${String(2000 + idx)}`,
      amount: 10,
      send_date: "2027-03-01",
      days_to_pay: 72,
      status: "",
      is_placeholder: true,
    });
  }

  const upcoming = extractUpcomingUnpaidInvoices({
    todayYmd: "2027-01-02",
    horizonDays: 400,
    vatRate: 0.2,
    defaultDaysToPay: 30,
    expectedPaymentDateMode: "predicted",
    stalePushDays: 10,
    customerPaymentStats: stats,
    accountingInvoicesById: acctMap,
    jobs,
    invoices,
    useCanonicalBaselineDates: true,
  });
  const candidates = extractSandboxCandidateInvoices({
    rawWeeklyRoot: { todayYmd: "2027-01-02", upcomingUnpaidInvoices: upcoming },
    basisKey: "weighted",
    statsByCustomer: stats,
    defaultDaysToPay: 30,
    todayYmd: "2027-01-02",
    firstOpenMonthYm: "2027-01",
  });
  assert.ok(candidates.length > 250, `Expected >250 candidates, got ${candidates.length}`);

  const toTerms = buildTermsComparisonShiftsMap(candidates, "terms", {
    todayYmd: "2027-01-02",
    openFloorYmd: "2027-01-01",
  });
  assert.equal(toTerms.shiftsById["inv_i-riv-ph"], -42, "Slow payer must shift full -42d (not truncated at -30d)");
  assert.equal(toTerms.shiftsById["inv_i-his-ph"], 14, "Early payer must shift +14d from Feb 17 to Mar 3");
  assert.equal(Object.prototype.hasOwnProperty.call(toTerms.shiftsById, "inv_i-ovd"), false, "Overdue Sent invoice rolling in both modes must not spuriously shift to today");

  // 5) applyWhatIfSandboxToMonthly emits confirmedInflowDeltas & pipelineInflowDeltas summing to monthlyDeltas
  const sbMonthly = applyWhatIfSandboxToMonthly({
    baseOpeningNums: [0, 0, 0, 0],
    baseNetNums: [0, 1800, 0, 2000],
    baseClosingNums: [0, 1800, 1800, 3800],
    windowMonthKeys: ["2027-01", "2027-02", "2027-03", "2027-04"],
    hasActualClosingForLatest: false,
    invoiceShiftsById: toTerms.shiftsById,
    candidateInvoices: candidates.filter((c) => ["inv_i-riv-ph", "inv_i-his-ph", "inv_i-pipe-ph"].includes(c.id)),
    seriesMode: "weighted",
  });
  assert.equal(sbMonthly.hasActiveMutations, true);
  for (let i = 0; i < sbMonthly.monthlyDeltas.length; i++) {
    assert.equal(
      Math.round((sbMonthly.confirmedInflowDeltas[i] + sbMonthly.pipelineInflowDeltas[i] + sbMonthly.customDeltas[i]) * 100) / 100,
      sbMonthly.monthlyDeltas[i]
    );
  }
  assert.equal(sbMonthly.confirmedInflowDeltas[1], -1800); // Historemix leaves Feb
  assert.equal(sbMonthly.confirmedInflowDeltas[2], 2800);  // Historemix + Riverside enter Mar
  assert.equal(sbMonthly.confirmedInflowDeltas[3], -1000); // Riverside leaves Apr
  assert.equal(sbMonthly.pipelineInflowDeltas[2], 1000);   // 50% weighted Riverside pipeline enters Mar
  assert.equal(sbMonthly.pipelineInflowDeltas[3], -1000);  // 50% weighted Riverside pipeline leaves Apr

  // 6) Verify ensureRepoCustomerPaymentStats_ is defined and called by runPureInvoiceSequenceDirect & pureCrmAutomatorService
  const pureInvHelpersSrc = fs.readFileSync(path.join(APP_ROOT, "services/automators/pureInvoiceAutomatorHelpers.js"), "utf8");
  assert.ok(
    pureInvHelpersSrc.includes("export async function ensureRepoCustomerPaymentStats_") &&
      pureInvHelpersSrc.includes("loadClientCustomerPaymentStats"),
    "pureInvoiceAutomatorHelpers.js must define ensureRepoCustomerPaymentStats_ calling loadClientCustomerPaymentStats"
  );
  const pureInvSrc = fs.readFileSync(path.join(APP_ROOT, "services/automators/pureInvoiceAutomatorService.js"), "utf8");
  const seqIdx = pureInvSrc.indexOf("export async function runPureInvoiceSequenceDirect");
  assert.ok(seqIdx > 0);
  const seqBody = pureInvSrc.slice(seqIdx, seqIdx + 6000);
  assert.ok(seqBody.includes("ensureRepoCustomerPaymentStats_"), "runPureInvoiceSequenceDirect must call ensureRepoCustomerPaymentStats_");
  const pureCrmSrc = fs.readFileSync(path.join(APP_ROOT, "services/automators/pureCrmAutomatorService.js"), "utf8");
  const gapCallIdx = pureCrmSrc.indexOf("auditInvoiceGapsOnRepo(repo,");
  assert.ok(gapCallIdx > 0 && pureCrmSrc.slice(Math.max(0, gapCallIdx - 800), gapCallIdx).includes("ensureRepoCustomerPaymentStats_"), "pureCrmAutomatorService must call ensureRepoCustomerPaymentStats_ before auditInvoiceGapsOnRepo");

  // 7) Verify reconciliation CLI defaults to --dry-run
  const cliSrc = fs.readFileSync(path.join(APP_ROOT, "scripts/reconcile-invoice-payment-timing.mjs"), "utf8");
  assert.ok(cliSrc.includes("let apply = false;"));
});
