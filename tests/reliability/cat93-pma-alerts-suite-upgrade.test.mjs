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
  sumInvSlotBreakdown_,
  checkRevenueMismatch_,
} = await import("../../services/proactiveChecks.js");
const {
  getAlertPriorityTier,
  computeSnoozePresetIso,
  formatSnoozePresetShortDate,
  getAlertSnoozePresets,
  classifyRevenueMismatchInvoiceSlot,
} = await import("../../utils/helpers.js");
const {
  hydrateRevenueMismatchPlaceholderInfo_,
} = await import("../../services/triageShared.js");
const {
  apportionAmountProportionally,
  planManualPlaceholderProportionalScaling,
  clearInvoiceAmountFormulas_,
} = await import("../../services/utils/manualPlaceholderScaleHelper.js");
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
  assert.equal(computeSnoozePresetIso("tomorrow", refNow), "2026-12-13T07:00:00");
  assert.equal(computeSnoozePresetIso("tomorrow", new Date(2026, 11, 31, 9, 30, 0)), "2027-01-01T07:00:00");

  assert.equal(computeSnoozePresetIso("2_days", refNow), "2026-12-14T07:00:00");
  assert.equal(computeSnoozePresetIso("2_days", new Date(2026, 11, 30, 9, 30, 0)), "2027-01-01T07:00:00");

  // Next week (following Monday strictly after refNow across all 7 weekdays)
  assert.equal(computeSnoozePresetIso("next_week", new Date(2026, 11, 13, 9, 0, 0)), "2026-12-14T07:00:00"); // Sun -> Mon
  assert.equal(computeSnoozePresetIso("next_week", new Date(2026, 11, 14, 9, 0, 0)), "2026-12-21T07:00:00"); // Mon -> next Mon
  assert.equal(computeSnoozePresetIso("next_week", new Date(2026, 11, 15, 9, 0, 0)), "2026-12-21T07:00:00"); // Tue -> Mon
  assert.equal(computeSnoozePresetIso("next_week", new Date(2026, 11, 16, 9, 0, 0)), "2026-12-21T07:00:00"); // Wed -> Mon
  assert.equal(computeSnoozePresetIso("next_week", new Date(2026, 11, 17, 9, 0, 0)), "2026-12-21T07:00:00"); // Thu -> Mon
  assert.equal(computeSnoozePresetIso("next_week", new Date(2026, 11, 18, 9, 0, 0)), "2026-12-21T07:00:00"); // Fri -> Mon
  assert.equal(computeSnoozePresetIso("next_week", new Date(2026, 11, 19, 9, 0, 0)), "2026-12-21T07:00:00"); // Sat -> Mon

  const oneWeek = computeSnoozePresetIso("1_week", refNow);
  assert.equal(oneWeek, "2026-12-19T07:00:00");
  assert.equal(formatSnoozePresetShortDate(oneWeek), "19 Dec");

  const monthEnd = computeSnoozePresetIso("month_end", refNow);
  assert.equal(monthEnd, "2026-12-31T07:00:00");

  // Next month (first working day Mon-Fri of the following month)
  const nextMonth = computeSnoozePresetIso("next_month", refNow);
  assert.equal(nextMonth, "2027-01-01T07:00:00"); // Jan 1 2027 is Friday
  assert.equal(computeSnoozePresetIso("next_month", new Date(2027, 3, 15, 9, 0, 0)), "2027-05-03T07:00:00"); // May 1 2027 is Saturday -> Mon 3 May
  assert.equal(computeSnoozePresetIso("next_month", new Date(2026, 9, 15, 9, 0, 0)), "2026-11-02T07:00:00"); // Nov 1 2026 is Sunday -> Mon 2 Nov
  assert.equal(computeSnoozePresetIso("next_month", new Date(2027, 6, 15, 9, 0, 0)), "2027-08-02T07:00:00"); // Aug 1 2027 is Sunday -> Mon 2 Aug
  assert.equal(computeSnoozePresetIso("next_month", new Date(2026, 0, 31, 9, 0, 0)), "2026-02-02T07:00:00"); // Feb 1 2026 is Sunday -> Mon 2 Feb

  const presets = getAlertSnoozePresets(new Date(2026, 11, 16, 9, 0, 0));
  assert.deepEqual(
    presets.map((p) => p.key),
    ["tomorrow", "2_days", "next_week", "1_week", "next_month"]
  );
  assert.deepEqual(
    presets.map((p) => p.title),
    ["Tomorrow", "In two days", "Next week", "One week's time", "Next month"]
  );
  assert.deepEqual(
    presets.map((p) => p.label),
    [
      "Tomorrow (17 Dec)",
      "In two days (18 Dec)",
      "Next week (21 Dec)",
      "One week's time (23 Dec)",
      "Next month (1 Jan)",
    ]
  );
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

test("Cat93.8: stale pipeline evaluation (start date passed only), likelihood normalization & Rule 13 stripping", () => {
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
      updated_at: "2026-10-01T10:00:00Z",
    },
    {
      id: "pj-future-untouched",
      client_id: "c1",
      tab_type: "pipeline",
      customer_name: "Future Client",
      job_name: "Q1 Retainer",
      revenue: 8000,
      likelihood_pct: 60,
      start_date: "2027-02-01", // future start date -> NOT stale even if untouched >30d
      copied_to_confirmed: "",
      updated_at: "2026-09-01T10:00:00Z",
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
  assert.equal(nonAdminRes.items[0].staleReason, "past_start_date");
  assert.equal("sheetRow" in nonAdminRes.items[0], false);
  assert.equal(nonAdminRes.byClient.length, 1);
  assert.equal(nonAdminRes.byClient[0].clientName, "Studio One");
  assert.equal(nonAdminRes.byClient[0].totalWeightedRevenue, 7500);
  assert.equal(nonAdminRes.byClient[0].totalRevenue, 10000);

  const adminRes = evaluateStalePipelineJobsRows_({
    pipelineJobs,
    clientMapById: clientMap,
    todayDate: new Date(2026, 11, 12),
    isAdmin: true,
  });
  assert.equal(adminRes.items[0].sheetRow, 22);
});

test("Cat93.9: classifyRevenueMismatchInvoiceSlot distinguishes real, auto, and manual placeholders", () => {
  assert.deepEqual(classifyRevenueMismatchInvoiceSlot("INV-1001", "Sent"), {
    isPlaceholder: false,
    isAutoPlaceholder: false,
    isManualPlaceholder: false,
  });
  assert.deepEqual(classifyRevenueMismatchInvoiceSlot("INV-1002", "Draft"), {
    isPlaceholder: false,
    isAutoPlaceholder: false,
    isManualPlaceholder: false,
  });
  assert.deepEqual(classifyRevenueMismatchInvoiceSlot("CN-005", "Authorised"), {
    isPlaceholder: false,
    isAutoPlaceholder: false,
    isManualPlaceholder: false,
  });
  // Blank ref explicitly marked Paid/Sent/Overdue is treated as real, not a manual placeholder
  assert.deepEqual(classifyRevenueMismatchInvoiceSlot("", "Paid"), {
    isPlaceholder: false,
    isAutoPlaceholder: false,
    isManualPlaceholder: false,
  });
  assert.deepEqual(classifyRevenueMismatchInvoiceSlot("", "Sent"), {
    isPlaceholder: false,
    isAutoPlaceholder: false,
    isManualPlaceholder: false,
  });

  // Auto placeholder
  assert.deepEqual(classifyRevenueMismatchInvoiceSlot("PLACE-INV-Jan-26-1234", ""), {
    isPlaceholder: true,
    isAutoPlaceholder: true,
    isManualPlaceholder: false,
  });

  // Manual placeholders
  for (const [ref, st] of [
    ["MANUAL-INV-100", ""],
    ["", ""],
    ["", "Placeholder"],
    ["NO REF", ""],
    ["REF", ""],
    ["-", ""],
    ["PLACEHOLDER", ""],
  ]) {
    assert.deepEqual(
      classifyRevenueMismatchInvoiceSlot(ref, st),
      {
        isPlaceholder: true,
        isAutoPlaceholder: false,
        isManualPlaceholder: true,
      },
      `Expected manual placeholder for ref="${ref}" status="${st}"`
    );
  }
});

test("Cat93.10: sumInvSlotBreakdown_ and checkRevenueMismatch_ emit manual placeholder & actuals breakdown", async () => {
  const rowParent = new Array(65).fill("");
  rowParent[0] = "Gong cha Ltd";
  rowParent[1] = "GC: General account management - 2026";
  rowParent[2] = "RSC-1640";
  rowParent[17] = 500; // recharged budget
  rowParent[32] = 22700; // fee budget -> billableBudget = 23200
  rowParent[35] = "Project";
  rowParent[37] = "01-Jan-26";
  rowParent[38] = "30-Nov-26";
  // Slot 1: real invoice
  rowParent[41] = 23200;
  rowParent[42] = "INV-1001";
  rowParent[45] = "Paid";
  rowParent[46] = 500;
  // Slot 2: manual placeholder (blank ref)
  rowParent[48] = 2900;
  rowParent[49] = "";
  rowParent[45 + 7] = "";
  rowParent[53] = 0;

  const bd = sumInvSlotBreakdown_(rowParent);
  assert.equal(bd.total, 26100);
  assert.equal(bd.rechargedTotal, 500);
  assert.equal(bd.actualTotal, 23200);
  assert.equal(bd.actualRechargedTotal, 500);
  assert.equal(bd.actualFeeTotal, 22700);
  assert.equal(bd.manualPlaceholderCount, 1);
  assert.equal(bd.manualPlaceholderTotal, 2900);
  assert.equal(bd.manualPlaceholderRecharged, 0);
  assert.equal(bd.manualPlaceholderFeeTotal, 2900);
  assert.equal(bd.autoPlaceholderCount, 0);

  // Zero-budget branch row
  const rowZero = new Array(65).fill("");
  rowZero[0] = "Zero Co";
  rowZero[1] = "Zero Job";
  rowZero[2] = "Z-1";
  rowZero[32] = 0;
  rowZero[35] = "Project";
  rowZero[37] = "01-Jan-26";
  rowZero[38] = "30-Nov-26";
  rowZero[41] = 1000;
  rowZero[42] = "MANUAL-INV-1";
  rowZero[48] = 500;
  rowZero[49] = "INV-2";
  rowZero[52] = "Sent";

  const alerts = await checkRevenueMismatch_("Test Client", "sheet-1", {
    confirmedData: [new Array(65).fill("Header"), rowParent, rowZero],
    confirmedJobsByRow: new Map([[2, { id: "job-uuid-2" }], [3, { id: "job-uuid-3" }]]),
  });

  assert.equal(alerts.length, 2);
  const gongCha = alerts.find((a) => a.endClientName === "Gong cha Ltd");
  assert.ok(gongCha);
  assert.equal(gongCha.jobUuid, "job-uuid-2");
  assert.equal(gongCha.totalInvoiced, "26100.00");
  assert.equal(gongCha.manualPlaceholderCount, 1);
  assert.equal(gongCha.manualPlaceholderTotal, "2900.00");
  assert.equal(gongCha.manualPlaceholderFee, "2900.00");
  assert.equal(gongCha.manualPlaceholderRecharged, "0.00");
  assert.equal(gongCha.actualTotalInvoiced, "23200.00");
  assert.equal(gongCha.actualFeeInvoiced, "22700.00");
  assert.equal(gongCha.actualRechargedInvoiced, "500.00");

  const zeroAlert = alerts.find((a) => a.endClientName === "Zero Co");
  assert.ok(zeroAlert);
  assert.equal(zeroAlert.jobUuid, "job-uuid-3");
  assert.equal(zeroAlert.manualPlaceholderCount, 1);
  assert.equal(zeroAlert.manualPlaceholderTotal, "1000.00");
  assert.equal(zeroAlert.actualTotalInvoiced, "500.00");
  assert.equal(zeroAlert.actualFeeInvoiced, "500.00");
});

test("Cat93.11: computeQuickProactiveJobAdjustment_ match_actual_invoices_remove_placeholders", () => {
  // Case 1: Budget already equals actual invoices, removing manual placeholder resolves alert
  const alreadyMatched = computeQuickProactiveJobAdjustment_({
    alertType: "revenue_mismatch",
    mode: "match_actual_invoices_remove_placeholders",
    currentFeeRevenue: 23200,
    currentRechargedExpenses: 0,
    liveFeeInvoiced: 26100,
    liveRechargedInvoiced: 0,
    liveTotalRealInvoiced: 26100,
    liveActualFeeInvoiced: 23200,
    liveActualRechargedInvoiced: 0,
    liveActualTotalInvoiced: 23200,
    liveManualPlaceholderCount: 1,
    liveManualPlaceholderTotal: 2900,
  });
  assert.equal(alreadyMatched.valid, true);
  assert.equal(alreadyMatched.resolved, true);
  assert.equal(alreadyMatched.removeManualPlaceholders, true);
  assert.equal(alreadyMatched.updates.feeRevenue, 23200);
  assert.equal(alreadyMatched.manualPlaceholderCount, 0);
  assert.equal(alreadyMatched.totalInvoiced, 23200);
  assert.equal(alreadyMatched.diff, 0);

  // Case 2: Budget differs and recharged expenses differ, includeRecharged: true
  const withRecharged = computeQuickProactiveJobAdjustment_({
    alertType: "revenue_mismatch",
    mode: "match_actual_invoices_remove_placeholders",
    currentFeeRevenue: 10000,
    currentRechargedExpenses: 200,
    liveActualFeeInvoiced: 9500,
    liveActualRechargedInvoiced: 350,
    liveActualTotalInvoiced: 9850,
    includeRecharged: true,
  });
  assert.equal(withRecharged.valid, true);
  assert.equal(withRecharged.resolved, true);
  assert.equal(withRecharged.updates.feeRevenue, 9500);
  assert.equal(withRecharged.updates.rechargedExpenses, 350);
  assert.equal(withRecharged.billableBudget, 9850);

  // Case 3: £0 actuals (only manual placeholders existed) -> feeRevenue = 0, resolved = true
  const zeroActuals = computeQuickProactiveJobAdjustment_({
    alertType: "revenue_mismatch",
    mode: "match_actual_invoices_remove_placeholders",
    currentFeeRevenue: 1500,
    currentRechargedExpenses: 0,
    liveActualFeeInvoiced: 0,
    liveActualRechargedInvoiced: 0,
    liveActualTotalInvoiced: 0,
  });
  assert.equal(zeroActuals.valid, true);
  assert.equal(zeroActuals.resolved, true);
  assert.equal(zeroActuals.updates.feeRevenue, 0);
  assert.equal(zeroActuals.totalInvoiced, 0);
});

test("Cat93.12: hydrateRevenueMismatchPlaceholderInfo_ hydrates cached alerts without mutating inputs", async () => {
  const cachedAlert = {
    alertType: "revenue_mismatch",
    clientName: "Acme Agency",
    endClientName: "Gong cha Ltd",
    jobName: "GC: General account management - 2026",
    projectCode: "RSC-1640",
    confirmedRow: 12,
    revenue: "23200.00",
    totalInvoiced: "26100.00",
    metadata: {
      endClientName: "Gong cha Ltd",
      jobName: "GC: General account management - 2026",
      projectCode: "RSC-1640",
      confirmedRow: 12,
    },
  };
  const alreadyHydrated = {
    alertType: "revenue_mismatch",
    clientName: "Acme Agency",
    manualPlaceholderCount: 0,
    metadata: { manualPlaceholderCount: 0 },
  };
  const unmatchedAlert = {
    alertType: "revenue_mismatch",
    clientName: "Unknown Co",
    endClientName: "Missing",
    jobName: "Missing",
  };

  const mockData = {
    clients: [{ id: "client-1", client_name: "Acme Agency" }],
    pulse_jobs: [
      {
        id: "job-1",
        client_id: "client-1",
        tab_type: "confirmed",
        sheet_row_num: 12,
        customer_name: "Gong cha Ltd",
        job_name: "GC: General account management - 2026",
        project_code: "RSC-1640",
      },
    ],
    pulse_job_invoices: [
      { id: "inv-1", client_id: "client-1", job_id: "job-1", invoice_ref: "INV-100", status: "Paid", amount: 23200, of_which_recharged: 0 },
      { id: "inv-2", client_id: "client-1", job_id: "job-1", invoice_ref: "", status: "", amount: 2900, of_which_recharged: 0 },
    ],
  };

  const makeBuilder = (table) => {
    const state = { filters: {} };
    const exec = () => {
      let rows = [...(mockData[table] || [])];
      if (state.filters.eq) {
        for (const [k, v] of state.filters.eq) rows = rows.filter((r) => r[k] === v);
      }
      if (state.filters.in) {
        for (const [k, vals] of state.filters.in) rows = rows.filter((r) => vals.includes(r[k]));
      }
      if (state.range) {
        rows = rows.slice(state.range[0], state.range[1] + 1);
      }
      return Promise.resolve({ data: rows, error: null });
    };
    const builder = {
      select() { return builder; },
      eq(k, v) { (state.filters.eq ||= []).push([k, v]); return builder; },
      in(k, vals) { (state.filters.in ||= []).push([k, vals]); return builder; },
      order() { return builder; },
      limit() { return exec(); },
      range(from, to) { state.range = [from, to]; return exec(); },
    };
    return builder;
  };

  const mockSupabase = { from: (table) => makeBuilder(table) };
  const inputArr = [cachedAlert, alreadyHydrated, unmatchedAlert];
  const out = await hydrateRevenueMismatchPlaceholderInfo_(inputArr, { supabase: mockSupabase });

  assert.equal(out.length, 3);
  // Original cached alert was not mutated
  assert.equal(cachedAlert.manualPlaceholderCount, undefined);
  assert.equal(cachedAlert.metadata.manualPlaceholderCount, undefined);

  assert.equal(out[0].jobUuid, "job-1");
  assert.equal(out[0].manualPlaceholderCount, 1);
  assert.equal(out[0].manualPlaceholderTotal, "2900.00");
  assert.equal(out[0].actualTotalInvoiced, "23200.00");
  assert.equal(out[0].metadata.manualPlaceholderCount, 1);
  assert.equal(out[0].metadata.actualTotalInvoiced, "23200.00");

  // Already hydrated & unmatched preserved
  assert.strictEqual(out[1], alreadyHydrated);
  assert.strictEqual(out[2], unmatchedAlert);
});

test("Cat93.13: apportionAmountProportionally distributes pennies deterministically and monotonically", () => {
  // Equal split of screenshot target 10784.02 across 2 equal placeholders totaling 14378.70
  const eq = apportionAmountProportionally([7189.35, 7189.35], 10784.02);
  assert.deepEqual(eq, [5392.01, 5392.01]);

  // Unequal split of screenshot target 10784.02 across 10000 + 4378.70
  const uneq = apportionAmountProportionally([10000, 4378.7], 10784.02);
  assert.equal(Math.round((uneq[0] + uneq[1]) * 100) / 100, 10784.02);
  assert.equal(uneq[0], 7500);
  assert.equal(uneq[1], 3284.02);
  assert.ok(uneq[0] <= 10000 && uneq[1] <= 4378.7);

  // 3-way repeating decimal penny apportionment
  const threeWay = apportionAmountProportionally([100, 100, 100], 100);
  assert.deepEqual(threeWay, [33.34, 33.33, 33.33]);
  assert.equal(Math.round((threeWay[0] + threeWay[1] + threeWay[2]) * 100) / 100, 100);

  // Zero slots remain zero while positive slots sum cleanly
  const withZero = apportionAmountProportionally([0, 200, 100], 150);
  assert.deepEqual(withZero, [0, 100, 50]);

  // Monotonicity on edge rounding with tiny remainders
  const tiny = apportionAmountProportionally([1.0, 1.0, 1.0], 2.99);
  assert.deepEqual(tiny, [1.0, 1.0, 0.99]);
  assert.ok(tiny.every((v) => v >= 0 && v <= 1.0));
  assert.deepEqual(apportionAmountProportionally([], 100), []);
  assert.deepEqual(apportionAmountProportionally([0, 0], 50), [0, 0]);
});

test("Cat93.14: planManualPlaceholderProportionalScaling handles screenshot scenario, auto removal, recharged, negatives, and rejections", () => {
  // Exact screenshot scenario
  const plan = planManualPlaceholderProportionalScaling({
    invoices: [
      { id: "real-1", invoice_ref: "INV-100", status: "Paid", amount: 10784.03, of_which_recharged: 0 },
      { id: "ph-1", invoice_ref: "", status: "", amount: 10000, of_which_recharged: 0 },
      { id: "ph-2", invoice_ref: "MANUAL-INV-1", status: "", amount: 4378.7, of_which_recharged: 0 },
      { id: "auto-1", invoice_ref: "PLACE-INV-Jan-27-1234", status: "", amount: 500, of_which_recharged: 0 },
      { id: "real-blank-sent", invoice_ref: "", status: "Sent", amount: 0, of_which_recharged: 0 },
    ],
    billableBudget: 21568.05,
    rechargedExpenses: 0,
    tabName: "Confirmed",
  });
  assert.equal(plan.valid, true);
  assert.equal(plan.resolved, true);
  assert.equal(plan.scaledCount, 2);
  assert.equal(plan.removedAutoCount, 1);
  assert.deepEqual(plan.autoPlaceholderIndices, [3]);
  assert.equal(plan.updates[0].id, "ph-1");
  assert.equal(plan.updates[0].newAmount, 7500);
  assert.equal(plan.updates[1].id, "ph-2");
  assert.equal(plan.updates[1].newAmount, 3284.02);
  assert.equal(plan.manualPlaceholderTotal, 10784.02);
  assert.equal(plan.totalInvoiced, 21568.05);
  assert.equal(plan.diff, 0);

  // Blank-ref Sent/Paid treated as actual and untouched
  const blankSentPlan = planManualPlaceholderProportionalScaling({
    invoices: [
      { id: "real-blank", invoice_ref: "", status: "Paid", amount: 5000, of_which_recharged: 0 },
      { id: "ph-1", invoice_ref: "", status: "", amount: 4000, of_which_recharged: 0 },
    ],
    billableBudget: 7000,
    rechargedExpenses: 0,
    tabName: "Confirmed",
  });
  assert.equal(blankSentPlan.valid, true);
  assert.equal(blankSentPlan.scaledCount, 1);
  assert.equal(blankSentPlan.updates[0].id, "ph-1");
  assert.equal(blankSentPlan.updates[0].newAmount, 2000);
  assert.equal(blankSentPlan.actualTotalInvoiced, 5000);

  // Recharged expenses on manual placeholders scaled/capped cleanly (newRech <= newAmt)
  const rechPlan = planManualPlaceholderProportionalScaling({
    invoices: [
      { id: "real-1", invoice_ref: "INV-200", status: "Paid", amount: 1000, of_which_recharged: 100 },
      { id: "ph-1", invoice_ref: "", status: "", amount: 600, of_which_recharged: 400 },
      { id: "ph-2", invoice_ref: "", status: "", amount: 400, of_which_recharged: 200 },
    ],
    billableBudget: 1400,
    rechargedExpenses: 300,
    tabName: "Confirmed",
  });
  assert.equal(rechPlan.valid, true);
  assert.equal(rechPlan.totalInvoiced, 1400);
  assert.equal(rechPlan.rechargedInvoiced, 300);
  assert.equal(rechPlan.resolved, true);
  for (const u of rechPlan.updates) {
    assert.ok(u.newRecharged <= u.newAmount, `Expected newRecharged ${u.newRecharged} <= newAmount ${u.newAmount}`);
  }

  // Negative manual placeholder stays untouched; only positive manual placeholders scale
  const negPlan = planManualPlaceholderProportionalScaling({
    invoices: [
      { id: "real-1", invoice_ref: "INV-300", status: "Sent", amount: 1000, of_which_recharged: 0 },
      { id: "ph-neg", invoice_ref: "", status: "", amount: -200, of_which_recharged: 0 },
      { id: "ph-pos-1", invoice_ref: "", status: "", amount: 600, of_which_recharged: 0 },
      { id: "ph-pos-2", invoice_ref: "", status: "", amount: 600, of_which_recharged: 0 },
    ],
    billableBudget: 1500,
    rechargedExpenses: 0,
    tabName: "Confirmed",
  });
  assert.equal(negPlan.valid, true);
  assert.equal(negPlan.scaledCount, 2);
  assert.equal(negPlan.updates[0].newAmount, 350);
  assert.equal(negPlan.updates[1].newAmount, 350);
  assert.equal(negPlan.totalInvoiced, 1500);
  assert.equal(negPlan.manualPlaceholderCount, 3);
  assert.equal(negPlan.manualPlaceholderTotal, 500);

  // Rejection cases
  assert.equal(
    planManualPlaceholderProportionalScaling({
      invoices: [
        { id: "real-1", invoice_ref: "INV-1", status: "Paid", amount: 1200, of_which_recharged: 0 },
        { id: "ph-1", invoice_ref: "", status: "", amount: 300, of_which_recharged: 0 },
      ],
      billableBudget: 1000,
    }).valid,
    false
  );
  assert.equal(
    planManualPlaceholderProportionalScaling({
      invoices: [
        { id: "real-1", invoice_ref: "INV-1", status: "Paid", amount: 500, of_which_recharged: 0 },
        { id: "ph-1", invoice_ref: "", status: "", amount: 300, of_which_recharged: 0 },
      ],
      billableBudget: 1000,
    }).valid,
    false
  );
  assert.equal(
    planManualPlaceholderProportionalScaling({
      invoices: [
        { id: "real-1", invoice_ref: "INV-1", status: "Paid", amount: 1500, of_which_recharged: 0 },
      ],
      billableBudget: 1000,
    }).valid,
    false
  );
});

test("Cat93.15: clearInvoiceAmountFormulas_ strips amount formulas while preserving fg:* and other fields", () => {
  const inv = {
    field_formulas: { amount: "=100+200", of_which_recharged: "=50", send_date: "=TODAY()" },
    custom_formulas: {
      "0": "=100+200",
      "1:0": "=50+50",
      "5": "=50",
      "fg:0": "#ff0000",
      "fg:1:0": "#00ff00",
      "2": "=TODAY()",
    },
    semantic_formulas: {
      amount: "100+200",
      of_which_recharged: "50",
      days_to_pay: "30",
      _exact: { amount: 300.1234, of_which_recharged: 50.55 },
    },
  };
  clearInvoiceAmountFormulas_(inv, { clearRecharged: false });
  assert.equal(inv.field_formulas.amount, undefined);
  assert.equal(inv.field_formulas.of_which_recharged, "=50");
  assert.equal(inv.field_formulas.send_date, "=TODAY()");
  assert.equal(inv.custom_formulas["0"], undefined);
  assert.equal(inv.custom_formulas["1:0"], undefined);
  assert.equal(inv.custom_formulas["5"], "=50");
  assert.equal(inv.custom_formulas["fg:0"], "#ff0000");
  assert.equal(inv.custom_formulas["fg:1:0"], "#00ff00");
  assert.equal(inv.custom_formulas["2"], "=TODAY()");
  assert.equal(inv.semantic_formulas.amount, undefined);
  assert.equal(inv.semantic_formulas.of_which_recharged, "50");
  assert.equal(inv.semantic_formulas._exact.amount, undefined);
  assert.equal(inv.semantic_formulas._exact.of_which_recharged, 50.55);

  clearInvoiceAmountFormulas_(inv, { clearRecharged: true });
  assert.equal(inv.field_formulas.of_which_recharged, undefined);
  assert.equal(inv.custom_formulas["5"], undefined);
  assert.equal(inv.semantic_formulas.of_which_recharged, undefined);
  assert.equal(inv.semantic_formulas._exact, undefined);
});

test("Cat93.16: computeQuickProactiveJobAdjustment_ match_placeholders_to_revenue", () => {
  const valid = computeQuickProactiveJobAdjustment_({
    alertType: "revenue_mismatch",
    mode: "match_placeholders_to_revenue",
    currentFeeRevenue: 21568.05,
    currentRechargedExpenses: 0,
    liveActualTotalInvoiced: 10784.03,
    liveActualFeeInvoiced: 10784.03,
    liveActualRechargedInvoiced: 0,
    liveManualPlaceholderCount: 2,
    liveManualPlaceholderTotal: 14378.7,
    liveManualPlaceholderRecharged: 0,
  });
  assert.equal(valid.valid, true);
  assert.equal(valid.scaleManualPlaceholders, true);
  assert.deepEqual(valid.updates, {});
  assert.equal(valid.billableBudget, 21568.05);
  assert.equal(valid.manualPlaceholderTotal, 10784.02);
  assert.equal(valid.totalInvoiced, 21568.05);
  assert.equal(valid.diff, 0);
  assert.equal(valid.resolved, true);

  // Rejects when actuals >= budget
  const overActual = computeQuickProactiveJobAdjustment_({
    alertType: "revenue_mismatch",
    mode: "match_placeholders_to_revenue",
    currentFeeRevenue: 10000,
    currentRechargedExpenses: 0,
    liveActualTotalInvoiced: 10500,
    liveManualPlaceholderCount: 1,
    liveManualPlaceholderTotal: 2000,
  });
  assert.equal(overActual.valid, false);

  // Rejects when under-invoiced
  const underInv = computeQuickProactiveJobAdjustment_({
    alertType: "revenue_mismatch",
    mode: "match_placeholders_to_revenue",
    currentFeeRevenue: 10000,
    currentRechargedExpenses: 0,
    liveActualTotalInvoiced: 5000,
    liveManualPlaceholderCount: 1,
    liveManualPlaceholderTotal: 3000,
  });
  assert.equal(underInv.valid, false);

  // Rejects when zero manual placeholders
  const noPh = computeQuickProactiveJobAdjustment_({
    alertType: "revenue_mismatch",
    mode: "match_placeholders_to_revenue",
    currentFeeRevenue: 10000,
    currentRechargedExpenses: 0,
    liveActualTotalInvoiced: 8000,
    liveManualPlaceholderCount: 0,
    liveManualPlaceholderTotal: 0,
  });
  assert.equal(noPh.valid, false);
});
