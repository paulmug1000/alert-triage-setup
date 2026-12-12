import test from "node:test";
import assert from "node:assert/strict";

const {
  normalizeAllocatedInvRef_,
  shouldPassMissingInvoiceCandidateGate_,
} = await import("../../services/triageAnalyzerService.js");
const {
  formatAccountingToolName_,
  deduplicateProactiveJobAlerts_,
  computeQuickProactiveJobAdjustment_,
  checkUnallocatedCreditNotes_,
} = await import("../../services/proactiveChecks.js");
const {
  getAlertPriorityTier,
  computeSnoozePresetIso,
  formatSnoozePresetShortDate,
} = await import("../../utils/helpers.js");
const {
  computeDigestDayOverDayDelta_,
  buildDigestHtml,
} = await import("../../services/dailyAlertsNotifier.js");
const {
  classifyAgingBucket_,
  evaluateOverdueInvoicesRows_,
  evaluateStalePipelineJobsRows_,
} = await import("../../services/alertsOperationalViewsService.js");

test("Cat93.1: credit note missing-invoice candidate gate & ref normalization", () => {
  assert.equal(normalizeAllocatedInvRef_("'#INV-0042 "), "inv-0042");
  assert.equal(normalizeAllocatedInvRef_("INV-900"), "inv-900");

  // Standard invoice with uninvoicedRevenue <= 0.01 is excluded even with open non-real slot
  assert.equal(
    shouldPassMissingInvoiceCandidateGate_({
      isCreditNote: false,
      uninvoicedRevenue: 0,
      nonRealSlotsCount: 1,
      hasAllocatedRefMatch: true,
    }),
    false
  );

  // Credit note bypasses uninvoicedRevenue <= 0.01 gate when non-real slot or allocated invoice matches
  assert.equal(
    shouldPassMissingInvoiceCandidateGate_({
      isCreditNote: true,
      uninvoicedRevenue: 0,
      nonRealSlotsCount: 1,
      hasAllocatedRefMatch: false,
    }),
    true
  );
  assert.equal(
    shouldPassMissingInvoiceCandidateGate_({
      isCreditNote: true,
      uninvoicedRevenue: 0,
      nonRealSlotsCount: 0,
      hasAllocatedRefMatch: true,
    }),
    true
  );
  assert.equal(
    shouldPassMissingInvoiceCandidateGate_({
      isCreditNote: true,
      uninvoicedRevenue: 500,
      nonRealSlotsCount: 0,
      hasAllocatedRefMatch: false,
    }),
    false
  );
});

test("Cat93.2: proactive deduplication & dynamic accounting tool labels", () => {
  assert.equal(formatAccountingToolName_("Xero"), "Xero");
  assert.equal(formatAccountingToolName_("QuickBooks Online"), "QuickBooks");
  assert.equal(formatAccountingToolName_("freeagent"), "FreeAgent");
  assert.equal(formatAccountingToolName_(""), "your accounting system");
  assert.equal(formatAccountingToolName_("None"), "your accounting system");

  const alerts = [
    {
      alertType: "uninvoiced_revenue",
      clientName: "Acme Ltd",
      stableJobKey: "job-1",
      totalInvoiced: "500.00",
      billableBudget: "1000.00",
    },
    {
      alertType: "uninvoiced_new_job",
      clientName: "Acme Ltd",
      stableJobKey: "job-1",
    },
    {
      // Under-invoiced revenue_mismatch suppressed when uninvoiced_revenue is present
      alertType: "revenue_mismatch",
      clientName: "Acme Ltd",
      stableJobKey: "job-1",
      totalInvoiced: "500.00",
      billableBudget: "1000.00",
      rechargedOnlyMismatch: false,
    },
    {
      // Over-invoiced revenue_mismatch is preserved
      alertType: "revenue_mismatch",
      clientName: "Acme Ltd",
      stableJobKey: "job-2",
      totalInvoiced: "1500.00",
      billableBudget: "1000.00",
      rechargedOnlyMismatch: false,
    },
    {
      // Recharged-only mismatch preserved even alongside uninvoiced_revenue
      alertType: "revenue_mismatch",
      clientName: "Acme Ltd",
      stableJobKey: "job-1",
      totalInvoiced: "500.00",
      billableBudget: "1000.00",
      rechargedOnlyMismatch: true,
    },
  ];

  const deduped = deduplicateProactiveJobAlerts_(alerts);
  assert.equal(deduped.length, 3);
  assert.deepEqual(
    deduped.map((a) => `${a.alertType}:${a.stableJobKey}`).sort(),
    [
      "revenue_mismatch:job-1",
      "revenue_mismatch:job-2",
      "uninvoiced_revenue:job-1",
    ]
  );
});

test("Cat93.3: extended quick-adjust computation across revenue, direct costs & uninvoiced new job", () => {
  const revAdj = computeQuickProactiveJobAdjustment_({
    alertType: "revenue_mismatch",
    mode: "match_invoiced_revenue",
    currentFeeRevenue: 2000,
    currentRechargedExpenses: 100,
    liveFeeInvoiced: 1500,
    liveRechargedInvoiced: 100,
    liveTotalRealInvoiced: 1600,
  });
  assert.equal(revAdj.valid, true);
  assert.equal(revAdj.resolved, true);
  assert.equal(revAdj.updates.feeRevenue, 1500);
  assert.equal(revAdj.diff, 0);

  const dcAdj = computeQuickProactiveJobAdjustment_({
    alertType: "direct_costs_mismatch",
    mode: "match_expenses_budget",
    currentDirectCosts: 1200,
    liveTotalExpenses: 950,
  });
  assert.equal(dcAdj.valid, true);
  assert.equal(dcAdj.resolved, true);
  assert.equal(dcAdj.updates.directCosts, 950);

  const unrecAdj = computeQuickProactiveJobAdjustment_({
    alertType: "unreceived_expenses",
    mode: "zero_direct_costs",
    currentDirectCosts: 400,
    liveTotalRealReceived: 0,
  });
  assert.equal(unrecAdj.valid, true);
  assert.equal(unrecAdj.resolved, true);
  assert.equal(unrecAdj.updates.directCosts, 0);

  const startAdj = computeQuickProactiveJobAdjustment_({
    alertType: "uninvoiced_new_job",
    mode: "push_start_date",
    currentStartDate: "01-Jan-2026",
    currentEndDate: "15-Jan-2026",
    newStartDate: "2026-12-20",
    today: new Date(2026, 11, 12),
  });
  assert.equal(startAdj.valid, true);
  assert.equal(startAdj.resolved, true);
  assert.equal(startAdj.updates.startDateSheet, "20-Dec-26");
  assert.ok(startAdj.updates.endDateSheet);
});

test("Cat93.4: alert priority tiers & snooze preset helpers", () => {
  assert.equal(getAlertPriorityTier("autolog_error"), "action_required");
  assert.equal(getAlertPriorityTier("invoiceDashboardDiscr"), "action_required");
  assert.equal(getAlertPriorityTier("uninvoiced_revenue"), "financial_check");
  assert.equal(getAlertPriorityTier("unallocated_credit_note"), "financial_check");
  assert.equal(getAlertPriorityTier("retroactive_outgoings_update"), "info");
  assert.equal(getAlertPriorityTier({ flagType: "invoiceStaleUnsentChanges", isInfo: true }), "info");

  const refNow = new Date(2026, 11, 12, 9, 30, 0);
  const oneWeek = computeSnoozePresetIso("1_week", refNow);
  assert.equal(oneWeek, "2026-12-19T07:00:00");
  assert.equal(formatSnoozePresetShortDate(oneWeek), "19 Dec");

  const monthEnd = computeSnoozePresetIso("month_end", refNow);
  assert.equal(monthEnd, "2026-12-31T07:00:00");

  const nextMonth = computeSnoozePresetIso("next_month", refNow);
  assert.equal(nextMonth, "2027-01-01T07:00:00");
});

test("Cat93.5: daily digest delta computation & HTML priority deep-linking", () => {
  const alerts = [
    { fingerprintHash: "fp-old-1", clientName: "Beta Co", alertType: "uninvoiced_revenue", detail: "Old check" },
    { fingerprintHash: "fp-new-2", clientName: "Beta Co", alertType: "deleted_invoice", detail: "New action required" },
  ];
  const delta = computeDigestDayOverDayDelta_(alerts, new Set(["fp-old-1"]));
  assert.equal(delta.hasPreviousSnapshot, true);
  assert.equal(delta.newTodayCount, 1);
  assert.equal(delta.carriedOverCount, 1);
  assert.equal(delta.isNewByFp.has("fp-new-2"), true);
  assert.equal(delta.isNewByFp.has("fp-old-1"), false);

  const html = buildDigestHtml({
    user: { name: "Alex" },
    formattedDate: "12 Dec 2026",
    totalAlerts: 2,
    appUrl: "https://app.pulsedashboard.co.uk",
    deltaSummary: delta,
    clientSummaries: [
      {
        clientName: "Beta Co",
        totalClientAlerts: 2,
        actionRequiredCount: 1,
        financialCheckCount: 1,
        infoCount: 0,
        invoiceCount: 0,
        expenseCount: 0,
        crmCount: 0,
        proactiveCount: 2,
        taskCount: 0,
        clientNotesCount: 0,
        alerts: [
          { summary: "Deleted invoice INV-10", priorityTier: "action_required", isNewToday: true },
          { summary: "Uninvoiced revenue £500", priorityTier: "financial_check", isNewToday: false },
        ],
      },
    ],
  });

  assert.ok(html.includes("1</strong> new since yesterday"));
  assert.ok(html.includes("Action required: 1"));
  assert.ok(html.includes("https://app.pulsedashboard.co.uk/pma/alerts?client=Beta%20Co"));
  assert.ok(html.includes("https://app.pulsedashboard.co.uk/pma/alerts"));
  assert.ok(html.includes(">New<"));
});

test("Cat93.6: unallocated_credit_note detection incl. Xero Lines deduplication & thresholds", async () => {
  const relBundle = {
    accountingInvoices: [
      // Multi-line Xero credit note (>14 days old, unallocated remaining balance) -> should emit 1 alert
      {
        id: "ai-1",
        external_id: "cn-ext-1",
        invoice_number: "CN-1001-1",
        contact_name: "Big Customer Ltd",
        issue_date: "2026-11-01",
        status: "AUTHORISED",
        invoice_type: "ACCRECCREDIT",
        total: -600,
        amount_due: -600,
        currency_code: "GBP",
        raw_row: [
          "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "",
          JSON.stringify({
            isCreditNote: true,
            allocatedInvoiceNumbers: ["INV-200"],
            remainingCredit: 750,
          }),
        ],
      },
      {
        id: "ai-2",
        external_id: "cn-ext-1",
        invoice_number: "CN-1001-2",
        contact_name: "Big Customer Ltd",
        issue_date: "2026-11-01",
        status: "AUTHORISED",
        invoice_type: "ACCRECCREDIT",
        total: -400,
        amount_due: -400,
        currency_code: "GBP",
        raw_row: [
          "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "",
          JSON.stringify({
            isCreditNote: true,
            allocatedInvoiceNumbers: ["INV-200"],
            remainingCredit: 750,
          }),
        ],
      },
      // Paid credit note -> excluded
      {
        id: "ai-3",
        external_id: "cn-ext-2",
        invoice_number: "CN-1002",
        contact_name: "Paid Customer",
        issue_date: "2026-10-01",
        status: "PAID",
        invoice_type: "CREDITMEMO",
        total: -200,
        amount_due: 0,
        currency_code: "GBP",
        raw_row: [],
      },
      // Recent credit note (<=14 days old) -> excluded
      {
        id: "ai-4",
        external_id: "cn-ext-3",
        invoice_number: "CN-1003",
        contact_name: "Fresh Customer",
        issue_date: "2026-12-05",
        status: "AUTHORISED",
        invoice_type: "CREDITMEMO",
        total: -300,
        amount_due: -300,
        currency_code: "GBP",
        raw_row: [],
      },
    ],
    confirmedJobs: [
      { id: "job-cn-1", customer_name: "Big Customer Ltd", job_name: "Website Build" },
    ],
    pipelineJobs: [],
    invoicesByJobId: new Map([
      ["job-cn-1", [{ invoice_ref: "CN-1001", is_placeholder: false }]],
    ]),
  };

  const alerts = await checkUnallocatedCreditNotes_(
    "Agency Test",
    "sb-client",
    "sb-master",
    { accountingTool: "Xero", relationalBundle: relBundle },
    null,
    { now: new Date(2026, 11, 12) }
  );

  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].alertType, "unallocated_credit_note");
  assert.equal(alerts[0].creditNoteNumber, "CN-1001");
  assert.equal(alerts[0].remainingCredit, "750.00");
  assert.equal(alerts[0].totalAmount, "1000.00");
  assert.equal(alerts[0].placedInPulse, true);
  assert.equal(alerts[0].accountingTool, "Xero");
  assert.deepEqual(alerts[0].metadata.allocatedInvoiceNumbers, ["INV-200"]);
});

test("Cat93.7: overdue invoices aging evaluation & Rule 13 stripping", () => {
  assert.equal(classifyAgingBucket_(5), "1_30");
  assert.equal(classifyAgingBucket_(45), "31_60");
  assert.equal(classifyAgingBucket_(75), "61_90");
  assert.equal(classifyAgingBucket_(120), "90_plus");

  const clientMap = new Map([["c1", { id: "c1", client_name: "Studio One" }]]);
  const jobsById = new Map([
    ["j1", { id: "j1", client_id: "c1", customer_name: "EndClient A", job_name: "Brand Refresh", project_code: "PRJ-1", sheet_row_num: 14 }],
  ]);

  const input = {
    accountingInvoices: [
      {
        id: "inv-1",
        client_id: "c1",
        invoice_number: "INV-501",
        contact_name: "EndClient A",
        issue_date: "2026-09-01",
        due_date: "2026-10-01",
        status: "AUTHORISED",
        invoice_type: "ACCREC",
        record_kind: "invoice",
        total: 2400,
        amount_paid: 400,
        amount_due: 2000,
        currency_code: "GBP",
      },
      // Credit note must be excluded
      {
        id: "cn-1",
        client_id: "c1",
        invoice_number: "CN-9",
        contact_name: "EndClient A",
        issue_date: "2026-09-01",
        due_date: "2026-10-01",
        status: "AUTHORISED",
        invoice_type: "ACCRECCREDIT",
        record_kind: "invoice",
        total: -200,
        amount_due: -200,
        currency_code: "GBP",
      },
      // Paid invoice must be excluded
      {
        id: "inv-paid",
        client_id: "c1",
        invoice_number: "INV-502",
        due_date: "2026-10-01",
        status: "PAID",
        invoice_type: "ACCREC",
        record_kind: "invoice",
        amount_due: 500,
      },
    ],
    jobInvoices: [
      { id: "ji-1", client_id: "c1", job_id: "j1", accounting_invoice_id: "inv-1", invoice_ref: "INV-501", send_date: "2026-09-01", days_to_pay: 30, is_placeholder: false },
    ],
    jobsById,
    clientMapById: clientMap,
    todayDate: new Date(2026, 11, 12),
    isAdmin: false,
  };

  const nonAdminRes = evaluateOverdueInvoicesRows_(input);
  assert.equal(nonAdminRes.summary.totalCount, 1);
  assert.equal(nonAdminRes.summary.totalAmountDue, 2000);
  assert.equal(nonAdminRes.items[0].agingBucket, "61_90");
  assert.equal(nonAdminRes.items[0].pulseExpectedPayDate, "2026-10-01");
  assert.equal("sheetRow" in nonAdminRes.items[0], false);

  const adminRes = evaluateOverdueInvoicesRows_({ ...input, isAdmin: true });
  assert.equal(adminRes.items[0].sheetRow, 14);
});

test("Cat93.8: stale pipeline evaluation, likelihood normalization & Rule 13 stripping", () => {
  const clientMap = new Map([["c1", { id: "c1", client_name: "Studio One" }]]);
  const pipelineJobs = [
    {
      id: "pj-1",
      client_id: "c1",
      tab_type: "pipeline",
      sheet_row_num: 22,
      customer_name: "Client X",
      job_name: "Q4 Campaign",
      revenue: 10000,
      recharged_expenses: 0,
      likelihood_pct: 0.75, // decimal stored 0..1 -> 75%
      start_date: "2026-11-01", // past today (2026-12-12)
      copied_to_confirmed: "",
      updated_at: "2026-10-01T10:00:00Z", // >30d untouched too
    },
    {
      id: "pj-0pct",
      client_id: "c1",
      tab_type: "pipeline",
      customer_name: "Dead Deal",
      job_name: "Lost",
      revenue: 5000,
      likelihood_pct: 0,
      start_date: "2026-09-01",
      updated_at: "2026-09-01T10:00:00Z",
    },
    {
      id: "pj-copied",
      client_id: "c1",
      tab_type: "pipeline",
      customer_name: "Copied Deal",
      job_name: "Moved",
      revenue: 5000,
      likelihood_pct: 80,
      start_date: "2026-09-01",
      copied_to_confirmed: "Yes",
      updated_at: "2026-09-01T10:00:00Z",
    },
  ];

  const nonAdminRes = evaluateStalePipelineJobsRows_({
    pipelineJobs,
    clientMapById: clientMap,
    todayDate: new Date(2026, 11, 12),
    isAdmin: false,
  });

  assert.equal(nonAdminRes.summary.totalCount, 1);
  assert.equal(nonAdminRes.items[0].likelihoodPct, 75);
  assert.equal(nonAdminRes.items[0].weightedRevenue, 7500);
  assert.equal(nonAdminRes.items[0].staleReason, "both");
  assert.equal("sheetRow" in nonAdminRes.items[0], false);

  const adminRes = evaluateStalePipelineJobsRows_({
    pipelineJobs,
    clientMapById: clientMap,
    todayDate: new Date(2026, 11, 12),
    isAdmin: true,
  });
  assert.equal(adminRes.items[0].sheetRow, 22);
});
