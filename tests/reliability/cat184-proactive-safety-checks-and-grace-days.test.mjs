import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const makeSyntheticUuid = (n) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const { SYSTEM_VERSION } = await import("../../config/version.js");
const {
  DEFAULT_POST_MONTH_END_ALERT_DAYS,
  parsePostMonthEndAlertDays,
  isPlaceholderExpense,
  sanitizeSpreadsheetTerms,
  PROACTIVE_TYPE_LABELS,
  getProactiveCardTitle,
} = await import("../../utils/helpers.js");
const {
  checkRetainerInvoices_,
  checkUninvoicedNewJobs_,
  checkUninvoicedRevenue_,
  checkUnreceivedExpenses_,
  checkRevenueMismatch_,
  isFinishedUninvoicedNewJobAlert,
  handleAdjustUninvoicedRevenue,
  handleQuickAdjustProactiveJob,
  handleQuickAdjustOutgoingsGap,
} = await import("../../services/proactiveChecks.js");
const {
  checkRetainerInvoicesFromEntities_,
  checkUninvoicedNewJobsFromEntities_,
  checkUninvoicedRevenueFromEntities_,
  checkUnreceivedExpensesFromEntities_,
  checkRevenueMismatchFromEntities_,
  checkStaleUnreconGapExpensesFromEntities_,
} = await import("../../services/proactiveEntityChecks.js");
const {
  updateFixedRetainerPeriodRevenueDirect,
} = await import("../../services/relationalRetainersService.js");
const {
  savePortalJobDirect,
} = await import("../../services/relationalPortalJobsService.js");
const {
  filterAlertMemoryRowsForDigestFallback,
} = await import("../../services/dailyAlertsNotifier.js");

const CLIENT_ID = makeSyntheticUuid(18400);
const CLIENT_NAME = "SafetyAuditCo";
const SHEET_ID = "sb-client-184";
const MASTER_ID = "sb-master-184";

function makeBaseSeed(extraTables = {}) {
  return {
    clients: [
      {
        id: CLIENT_ID,
        client_name: CLIENT_NAME,
        client_sheet_id: SHEET_ID,
        master_sheet_id: MASTER_ID,
        status: "active",
        client_mode: "supabase",
        master_mode: "supabase",
        jobs_mode: "relational",
        phase8_mode: "pure_relational",
        phase9_calc_mode: "pure_relational",
        comparison_exec_mode: "relational",
        proactive_exec_mode: "relational",
        sheet_bridge_mode: "off",
      },
    ],
    tenant_key_info: [
      {
        client_id: CLIENT_ID,
        client_name: CLIENT_NAME,
        normalized_key: CLIENT_NAME.toLowerCase(),
        fy_start_date: "2026-04-01",
        automation_config: {
          postMonthEndAlertDays: "5",
          invoices: { defaultDaysToPay: "30", defaultRetainerInvoiceDate: "28" },
          expenses: { defaultRetainerExpenseDate: "28" },
        },
        portal_feature_flags: {},
      },
    ],
    pulse_jobs: [],
    pulse_job_invoices: [],
    pulse_job_expenses: [],
    pulse_retainer_series: [],
    pulse_retainer_periods: [],
    pulse_outgoing_items: [],
    pulse_contractor_entries: [],
    pulse_financial_statements: [],
    pulse_cashflow_lines: [],
    pulse_vat_schedules: [],
    pulse_job_monthly_rollups: [],
    pulse_alerts: [],
    alert_memory: [],
    ...extraTables,
  };
}

function makeBundleFromJobsAndOutgoings({
  confirmedJobs = [],
  invoicesByJobId = new Map(),
  expensesByJobId = new Map(),
  retainerPeriodsByJobId = new Map(),
  outgoingItems = [],
  contractorEntriesByItemId = new Map(),
  colToYm = new Map(),
  ymToCol = new Map(),
  postMonthEndAlertDays = 5,
} = {}) {
  return {
    clientId: CLIENT_ID,
    clientName: CLIENT_NAME,
    confirmedJobs,
    pipelineJobs: [],
    invoicesByJobId,
    expensesByJobId,
    retainerPeriodsByJobId,
    outgoingItems,
    contractorEntriesByItemId,
    ymLookups: { Outgoings: { colToYm, ymToCol } },
    masterMeta: { postMonthEndAlertDays },
  };
}

test("Cat184.1: SYSTEM_VERSION bumped to >= 3.030 and parsePostMonthEndAlertDays handles defaults and bounds", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.03);
  assert.equal(DEFAULT_POST_MONTH_END_ALERT_DAYS, 5);
  assert.equal(parsePostMonthEndAlertDays(undefined), 5);
  assert.equal(parsePostMonthEndAlertDays(null), 5);
  assert.equal(parsePostMonthEndAlertDays(""), 5);
  assert.equal(parsePostMonthEndAlertDays("0"), 0);
  assert.equal(parsePostMonthEndAlertDays(10), 10);
  assert.equal(parsePostMonthEndAlertDays("-3"), 5);
  assert.equal(parsePostMonthEndAlertDays("150"), 90);
  assert.equal(parsePostMonthEndAlertDays("abc"), 5);

  assert.equal(PROACTIVE_TYPE_LABELS.stale_unrecon_gap, "Stale placeholder expenses");
  const scrubbed = sanitizeSpreadsheetTerms("Stale UNRECON-GAP expense on Outgoings tab");
  assert.ok(!/UNRECON-GAP/i.test(scrubbed));
  assert.ok(!/\btab\b/i.test(scrubbed));
  assert.equal(scrubbed, "Stale placeholder expenses on Outgoings");
});

test("Cat184.2: Static wiring checks for UI grace setting, PlaceInvoiceModal credit notes, and split card", () => {
  const autoPanel = fs.readFileSync(
    path.join(process.cwd(), "components/AutomationSettingsPanel.jsx"),
    "utf8"
  );
  assert.ok(autoPanel.includes("postMonthEndAlertDays"), "AutomationSettingsPanel exposes postMonthEndAlertDays");
  assert.ok(autoPanel.includes("setting-automation-postMonthEndAlertDays"));

  const placeModal = fs.readFileSync(
    path.join(process.cwd(), "components/PlaceInvoiceModal.jsx"),
    "utf8"
  );
  assert.ok(placeModal.includes("showFixedRetCreditPrompt"));
  assert.ok(placeModal.includes("reduce_period_only"));
  assert.ok(placeModal.includes("keep_expected_period_fee"));

  const splitCard = fs.readFileSync(
    path.join(process.cwd(), "components/alerts/MultiLineInvoiceSplitCard.jsx"),
    "utf8"
  );
  assert.ok(splitCard.includes("expectedSlotFee"));
  assert.ok(splitCard.includes("Differs from expected period fee"));

  const outgGapQa = fs.readFileSync(
    path.join(process.cwd(), "components/alerts/OutgoingsGapQuickActions.jsx"),
    "utf8"
  );
  assert.ok(outgGapQa.includes("quick_adjust_outgoings_gap"));
  assert.ok(!/\bsheet\b|\bspreadsheet\b|\bworkbook\b/i.test(outgGapQa));

  const triageApi = fs.readFileSync(
    path.join(process.cwd(), "pages/api/triage.js"),
    "utf8"
  );
  assert.ok(triageApi.includes('action === "quick_adjust_outgoings_gap"'));

  const settingsView = fs.readFileSync(
    path.join(process.cwd(), "config/pmaAlertDefinitionsCatalog.js"),
    "utf8"
  );
  assert.ok(settingsView.includes('"Stale placeholder expenses"'));
  assert.ok(!settingsView.includes("Stale UNRECON-GAP expenses"));
});

test("Cat184.3: Fixed & Variable Retainer uninvoiced_revenue respects postMonthEndAlertDays and skips wholly unbilled periods", async () => {
  const fixJobId = makeSyntheticUuid(18401);
  const fixP1Id = makeSyntheticUuid(18402);
  const fixP2Id = makeSyntheticUuid(18403);
  const varJobId = makeSyntheticUuid(18404);

  const fixJob = {
    id: fixJobId,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 2,
    sheet_child_row_count: 2,
    customer_name: "Judilica",
    job_name: "Retainer Fixed",
    project_code: "FIX-1",
    revenue: 10000,
    direct_costs: 0,
    recharged_expenses: 0,
    job_type: "Retainer",
    start_date: "2026-11-01",
    end_date: "2026-12-31",
    raw_scalars: {},
    extra_fields: {},
  };

  const varJob = {
    id: varJobId,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 6,
    sheet_child_row_count: 0,
    customer_name: "Acme",
    job_name: "Var Ret - Nov 26",
    project_code: "VAR-1",
    revenue: 8000,
    direct_costs: 2000,
    recharged_expenses: 0,
    job_type: "Retainer",
    start_date: "2026-11-01",
    end_date: "2026-11-30",
    uneven_split: "[VarRetainer] var1|sendDay:28",
    raw_scalars: { 30: "[VarRetainer] var1|sendDay:28" },
    extra_fields: { unevenSplit: "[VarRetainer] var1|sendDay:28" },
  };

  const invoicesByJobId = new Map([
    [
      fixJobId,
      [
        // Period 1 (Nov 2026): partial real invoice £4,000 + PLACE-INV £6,000
        { id: makeSyntheticUuid(18411), job_id: fixJobId, retainer_period_id: fixP1Id, row_offset: 1, slot_index: 0, amount: 4000, of_which_recharged: 0, invoice_ref: "INV-100", send_date: "2026-11-28", status: "Sent" },
        { id: makeSyntheticUuid(18412), job_id: fixJobId, retainer_period_id: fixP1Id, row_offset: 1, slot_index: 1, amount: 6000, of_which_recharged: 0, invoice_ref: "PLACE-INV-1", send_date: "2026-12-10", status: "" },
        // Period 2 (Dec 2026): wholly unbilled placeholder (must NOT fire uninvoiced_revenue)
        { id: makeSyntheticUuid(18413), job_id: fixJobId, retainer_period_id: fixP2Id, row_offset: 2, slot_index: 0, amount: 10000, of_which_recharged: 0, invoice_ref: "PLACE-INV-2", send_date: "2026-12-28", status: "" },
      ],
    ],
    [
      varJobId,
      [
        { id: makeSyntheticUuid(18414), job_id: varJobId, row_offset: 0, slot_index: 0, amount: 3000, of_which_recharged: 0, invoice_ref: "INV-200", send_date: "2026-11-28", status: "Sent" },
        { id: makeSyntheticUuid(18415), job_id: varJobId, row_offset: 0, slot_index: 1, amount: 5000, of_which_recharged: 0, invoice_ref: "PLACE-INV-3", send_date: "2026-12-10", status: "" },
      ],
    ],
  ]);
  const retainerPeriodsByJobId = new Map([
    [
      fixJobId,
      [
        { id: fixP1Id, job_id: fixJobId, period_index: 0, period_ym: "2026-11", metadata: { sourceRowOffset: 1 } },
        { id: fixP2Id, job_id: fixJobId, period_index: 1, period_ym: "2026-12", metadata: { sourceRowOffset: 2 } },
      ],
    ],
  ]);

  const bundle5 = makeBundleFromJobsAndOutgoings({
    confirmedJobs: [fixJob, varJob],
    invoicesByJobId,
    retainerPeriodsByJobId,
    postMonthEndAlertDays: 5,
  });

  // At 2026-12-07 (7 days after Nov 30): fires under default 5 days
  const alertsDay7 = checkUninvoicedRevenueFromEntities_(CLIENT_NAME, {
    relationalBundle: bundle5,
    postMonthEndAlertDays: 5,
    now: new Date("2026-12-07T12:00:00Z"),
  });
  const fixAlert = alertsDay7.find((a) => a.jobUuid === fixJobId && a.periodYm === "2026-11");
  const varAlert = alertsDay7.find((a) => a.jobUuid === varJobId);
  assert.ok(fixAlert, "Fixed Retainer partial invoice period fires after 5 days");
  assert.equal(fixAlert.uninvoicedAmount, "6000.00");
  assert.equal(fixAlert.isFixedRetainerPeriod, true);
  assert.ok(varAlert, "Variable Retainer partial invoice month fires after 5 days");
  assert.equal(varAlert.uninvoicedAmount, "5000.00");
  assert.equal(varAlert.isVariableRetainer, true);
  assert.ok(!alertsDay7.some((a) => a.periodYm === "2026-12"), "Wholly unbilled period does not duplicate retainer_invoice");

  // With client grace setting = 10 days: suppressed at day 7, fires at day 11
  const alertsGrace10Day7 = checkUninvoicedRevenueFromEntities_(CLIENT_NAME, {
    relationalBundle: bundle5,
    postMonthEndAlertDays: 10,
    now: new Date("2026-12-07T12:00:00Z"),
  });
  assert.equal(alertsGrace10Day7.length, 0, "Suppressed at day 7 when grace is 10 days");

  const alertsGrace10Day11 = checkUninvoicedRevenueFromEntities_(CLIENT_NAME, {
    relationalBundle: bundle5,
    postMonthEndAlertDays: 10,
    now: new Date("2026-12-11T12:00:00Z"),
  });
  assert.equal(alertsGrace10Day11.length, 2, "Fires at day 11 when grace is 10 days");

  // Fixed retainer over-billing & recharged mismatch
  const fixOverJob = { ...fixJob, recharged_expenses: 500 };
  const overInvs = new Map([
    [
      fixJobId,
      [
        { id: makeSyntheticUuid(18416), job_id: fixJobId, retainer_period_id: fixP1Id, row_offset: 1, slot_index: 0, amount: 12000, of_which_recharged: 200, invoice_ref: "INV-OVR", send_date: "2026-11-28", status: "Sent" },
      ],
    ],
  ]);
  const revMisAlerts = checkRevenueMismatchFromEntities_(CLIENT_NAME, {
    relationalBundle: makeBundleFromJobsAndOutgoings({
      confirmedJobs: [fixOverJob],
      invoicesByJobId: overInvs,
      retainerPeriodsByJobId,
    }),
    now: new Date("2026-12-10T12:00:00Z"),
  });
  assert.ok(revMisAlerts.some((a) => a.rechargedOnlyMismatch === true && a.jobUuid === fixJobId), "Flags Fixed Retainer recharged mismatch");
  assert.ok(revMisAlerts.some((a) => a.isFixedRetainerPeriod === true && a.periodYm === "2026-11" && a.diff === "1800.00"), "Flags Fixed Retainer period over-billing");
});

test("Cat184.4: Variable Retainer unreceived_expenses uses postMonthEndAlertDays + 3-arg isPlaceholderExpense", async () => {
  assert.equal(isPlaceholderExpense("TBD", "Placeholder", "Placeholder"), true);

  const varJobId = makeSyntheticUuid(18421);
  const varJob = {
    id: varJobId,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 2,
    sheet_child_row_count: 0,
    customer_name: "Acme",
    job_name: "Var Ret - Nov 26",
    project_code: "VAR-DC",
    revenue: 8000,
    direct_costs: 4000,
    recharged_expenses: 0,
    job_type: "Retainer",
    start_date: "2026-11-01",
    end_date: "2026-11-30",
    uneven_split: "[VarRetainer] var2|sendDay:28",
    raw_scalars: { 30: "[VarRetainer] var2|sendDay:28" },
    extra_fields: { unevenSplit: "[VarRetainer] var2|sendDay:28" },
  };
  const expensesByJobId = new Map([
    [
      varJobId,
      [
        { id: makeSyntheticUuid(18422), job_id: varJobId, row_offset: 0, slot_index: 0, amount: 2500, external_app_id: "BILL-1", description: "Real bill", status: "Received" },
        // Non-empty dummy ref with Placeholder desc/status — 1-arg call used to miscount this as real!
        { id: makeSyntheticUuid(18423), job_id: varJobId, row_offset: 0, slot_index: 1, amount: 1500, external_app_id: "TBD", description: "Placeholder", status: "Placeholder" },
      ],
    ],
  ]);

  const entityAlerts = checkUnreceivedExpensesFromEntities_(CLIENT_NAME, {
    relationalBundle: makeBundleFromJobsAndOutgoings({
      confirmedJobs: [varJob],
      expensesByJobId,
    }),
    postMonthEndAlertDays: 5,
    now: new Date("2026-12-07T12:00:00Z"),
  });
  assert.equal(entityAlerts.length, 1);
  assert.equal(entityAlerts[0].isVariableRetainer, true);
  assert.equal(entityAlerts[0].unreceivedAmount, "1500.00");
  assert.equal(entityAlerts[0].placeholderCount, "1");

  // Sheet-grid parity check
  const header = new Array(100).fill("");
  const row = new Array(100).fill("");
  row[0] = "Acme"; row[1] = "Var Ret - Nov 26"; row[2] = "VAR-DC";
  row[32] = 8000; row[33] = 4000; row[30] = "[VarRetainer] var2|sendDay:28"; row[35] = "Retainer";
  row[37] = "01-Nov-26"; row[38] = "30-Nov-26";
  row[75] = "Real bill"; row[76] = 2500; row[80] = "Received"; row[81] = "BILL-1";
  row[82] = "Placeholder"; row[83] = 1500; row[87] = "Placeholder"; row[88] = "TBD";

  const gridAlerts = await checkUnreceivedExpenses_(CLIENT_NAME, SHEET_ID, {
    confirmedData: [header, row],
    postMonthEndAlertDays: 5,
    now: new Date("2026-12-07T12:00:00Z"),
  });
  assert.equal(gridAlerts.length, 1, "Sheet-grid path matches entity path");
  assert.equal(gridAlerts[0].unreceivedAmount, "1500.00");
});

test("Cat184.5: Outgoings contractors stale_unrecon_gap fires on UNRECON-GAP & contractor PLACE-EXP after grace days, skips Overhead & future Next-timing", () => {
  const contrItemId = makeSyntheticUuid(18431);
  const expItemId = makeSyntheticUuid(18432);
  const colToYm = new Map([[6, "2026-11"]]);
  const ymToCol = new Map([["2026-11", 6]]);

  const outgoingItems = [
    {
      id: contrItemId,
      name: "Megan McDonough",
      section: "contractor",
      sheet_row_num: 13,
      monthly_ym_amounts: { "2026-11": 5000 },
      field_notes: {
        "ym:2026-11": [
          "{App ID: BILL-99}{Amt: 4000}{Rec date: 30-Nov-26}{Pay date: 28-Dec-26}{Description: Nov work}{Status: Received}",
          "{App ID: PLACE-EXP-Nov-26-Megan-1234}{Amt: 1000}{Rec date: 30-Nov-26}{Pay date: 28-Dec-26}{Description: Placeholder}{Status: }",
        ].join("\n\n"),
      },
    },
    {
      id: expItemId,
      name: "Software Sub",
      section: "expense",
      sheet_row_num: 130,
      monthly_ym_amounts: { "2026-11": 500 },
      field_notes: {
        "ym:2026-11": "{App ID: PLACE-EXP-Nov-26-Soft-9999}{Amt: 500}{Rec date: 30-Nov-26}{Pay date: 28-Dec-26}{Description: Overhead placeholder}{Status: }",
      },
    },
    {
      id: makeSyntheticUuid(18433),
      name: "Arrears Contractor",
      section: "contractor",
      sheet_row_num: 14,
      monthly_ym_amounts: { "2026-11": 1000 },
      field_notes: {
        "ym:2026-11": "{App ID: PLACE-EXP-Nov-26-Arr-4444}{Amt: 1000}{Rec date: 20-Dec-26}{Pay date: 20-Jan-27}{Description: Next-month bill}{Status: }",
      },
    },
  ];

  const alerts = checkStaleUnreconGapExpensesFromEntities_(CLIENT_NAME, {
    relationalBundle: makeBundleFromJobsAndOutgoings({
      outgoingItems,
      colToYm,
      ymToCol,
      postMonthEndAlertDays: 5,
    }),
    now: new Date("2026-12-07T12:00:00Z"),
  });
  assert.equal(alerts.length, 1, "Only past-month contractor placeholder alerts (skips Overhead & future recDate)");
  assert.equal(alerts[0].contractor, "Megan McDonough");
  assert.equal(alerts[0].isGapBlock, false);
  assert.equal(alerts[0].realReceivedTotal, "4000.00");
  assert.equal(alerts[0].daysOverdue, "7");
});

test("Cat184.6: Open-ended and overdue-milestone Confirmed Projects trigger uninvoiced_revenue and unreceived_expenses", async () => {
  const openJobId = makeSyntheticUuid(18441);
  const mileJobId = makeSyntheticUuid(18442);

  const openJob = {
    id: openJobId,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 2,
    sheet_child_row_count: 0,
    customer_name: "OpenCo",
    job_name: "Open Project",
    project_code: "OPEN-1",
    revenue: 10000,
    direct_costs: 4000,
    recharged_expenses: 0,
    job_type: "Project",
    start_date: "2026-06-01",
    end_date: "31-Dec-2050",
    no_end_date: true,
    raw_scalars: {},
  };
  const mileJob = {
    id: mileJobId,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 4,
    sheet_child_row_count: 0,
    customer_name: "MileCo",
    job_name: "6 Month Build",
    project_code: "MILE-1",
    revenue: 30000,
    direct_costs: 10000,
    recharged_expenses: 0,
    job_type: "Project",
    start_date: "2026-10-01",
    end_date: "2027-03-31",
    raw_scalars: {},
  };

  const bundle = makeBundleFromJobsAndOutgoings({
    confirmedJobs: [openJob, mileJob],
    invoicesByJobId: new Map([
      [openJobId, [{ id: makeSyntheticUuid(18443), job_id: openJobId, row_offset: 0, slot_index: 0, amount: 4000, of_which_recharged: 0, invoice_ref: "INV-O1", send_date: "2026-07-01", status: "Sent" }]],
      [mileJobId, [
        { id: makeSyntheticUuid(18444), job_id: mileJobId, row_offset: 0, slot_index: 0, amount: 10000, of_which_recharged: 0, invoice_ref: "INV-M1", send_date: "2026-10-15", status: "Paid" },
        { id: makeSyntheticUuid(18445), job_id: mileJobId, row_offset: 0, slot_index: 1, amount: 10000, of_which_recharged: 0, invoice_ref: "MANUAL-INV-M2", send_date: "2026-11-15", status: "" },
      ]],
    ]),
    expensesByJobId: new Map([
      [openJobId, [{ id: makeSyntheticUuid(18446), job_id: openJobId, row_offset: 0, slot_index: 0, amount: 1000, external_app_id: "EXP-O1", received_date: "2026-07-10", status: "Paid" }]],
      [mileJobId, [
        { id: makeSyntheticUuid(18447), job_id: mileJobId, row_offset: 0, slot_index: 0, amount: 3000, external_app_id: "EXP-M1", received_date: "2026-10-20", status: "Paid" },
        { id: makeSyntheticUuid(18448), job_id: mileJobId, row_offset: 0, slot_index: 1, amount: 3000, external_app_id: "MANUAL-EXP-M2", description: "Contractor milestone", received_date: "2026-11-15", status: "" },
      ]],
    ]),
  });

  const now = new Date("2026-12-10T12:00:00Z");
  const uninv = checkUninvoicedRevenueFromEntities_(CLIENT_NAME, { relationalBundle: bundle, now });
  const unrec = checkUnreceivedExpensesFromEntities_(CLIENT_NAME, { relationalBundle: bundle, now });

  assert.ok(uninv.some((a) => a.jobUuid === openJobId && a.isOpenEndedProject === true), "Open-ended project flags uninvoiced_revenue");
  assert.ok(uninv.some((a) => a.jobUuid === mileJobId && a.isOverdueProjectMilestone === true), "Overdue manual milestone flags uninvoiced_revenue");
  assert.ok(unrec.some((a) => a.confirmedRow === 2 && a.isOpenEndedProject === true), "Open-ended project flags unreceived_expenses");
  assert.ok(unrec.some((a) => a.confirmedRow === 4 && a.isOverdueProjectMilestone === true), "Overdue manual cost milestone flags unreceived_expenses");
});

test("Cat184.7: updateFixedRetainerPeriodRevenueDirect with allowPlacedPeriod updates override without overwriting real invoice", async () => {
  const jobId = makeSyntheticUuid(18451);
  const seriesId = makeSyntheticUuid(18452);
  const p1Id = makeSyntheticUuid(18453);
  const p2Id = makeSyntheticUuid(18454);
  const inv1Id = makeSyntheticUuid(18455);
  const ph1Id = makeSyntheticUuid(18456);
  const inv2Id = makeSyntheticUuid(18457);

  const harness = resetOfflineHarness({
    supabaseSeed: makeBaseSeed({
      pulse_retainer_series: [
        { id: seriesId, client_id: CLIENT_ID, series_name: "Judilica", billing_interval_months: 1, base_monthly_revenue: 10000, status: "active" },
      ],
      pulse_jobs: [
        {
          id: jobId, client_id: CLIENT_ID, client_name: CLIENT_NAME, tab_type: "confirmed",
          sheet_row_num: 2, sheet_child_row_count: 2, customer_name: "Judilica", job_name: "Retainer A",
          revenue: 10000, direct_costs: 0, recharged_expenses: 0, job_type: "Retainer",
          start_date: "01-Nov-26", end_date: "31-Dec-26", retainer_series_id: seriesId, extra_fields: {},
        },
      ],
      pulse_retainer_periods: [
        { id: p1Id, client_id: CLIENT_ID, job_id: jobId, retainer_series_id: seriesId, period_index: 0, period_ym: "2026-11", revenue: 10000, metadata: { sourceRowOffset: 1 } },
        { id: p2Id, client_id: CLIENT_ID, job_id: jobId, retainer_series_id: seriesId, period_index: 1, period_ym: "2026-12", revenue: 10000, metadata: { sourceRowOffset: 2 } },
      ],
      pulse_job_invoices: [
        { id: inv1Id, client_id: CLIENT_ID, client_name: CLIENT_NAME, job_id: jobId, retainer_period_id: p1Id, row_offset: 1, slot_index: 0, amount: 8500, of_which_recharged: 0, invoice_ref: "INV-NOV", send_date: "28-Nov-26", status: "Sent", is_placeholder: false },
        { id: ph1Id, client_id: CLIENT_ID, client_name: CLIENT_NAME, job_id: jobId, retainer_period_id: p1Id, row_offset: 1, slot_index: 1, amount: 1500, of_which_recharged: 0, invoice_ref: "PLACE-INV-NOV", send_date: "28-Dec-26", status: "", is_placeholder: true },
        { id: inv2Id, client_id: CLIENT_ID, client_name: CLIENT_NAME, job_id: jobId, retainer_period_id: p2Id, row_offset: 2, slot_index: 0, amount: 10000, of_which_recharged: 0, invoice_ref: "", send_date: "28-Dec-26", status: "", is_placeholder: true },
      ],
    }),
    strictSchema: true,
  });

  // Aligned in-place override (£8,500 is 0.85x of £10,000 -> rounds to 1 month)
  const res = await updateFixedRetainerPeriodRevenueDirect({
    clientId: CLIENT_ID,
    clientSheetId: SHEET_ID,
    masterSheetId: MASTER_ID,
    clientName: CLIENT_NAME,
    jobUuid: jobId,
    retainerPeriodId: p1Id,
    periodIndex: 0,
    rowOffset: 1,
    periodYm: "2026-11",
    newPeriodRevenue: 8500,
    allowPlacedPeriod: true,
    isSysAdmin: true,
  });
  assert.equal(res.success, true);
  assert.equal(res.mode, "in_place");

  const jobs = harness.supabase.__getRows("pulse_jobs");
  assert.equal(jobs[0].revenue, 10000, "Parent ongoing monthly fee stays £10,000");
  assert.equal(jobs[0].extra_fields._periodRevenueOverrides["0"].amount, 8500);

  const invs = harness.supabase.__getRows("pulse_job_invoices");
  assert.equal(invs.find((i) => i.id === inv1Id).amount, 8500, "Real invoice preserved");
  assert.equal(invs.find((i) => i.id === ph1Id), undefined, "Leftover placeholder removed");
  assert.equal(invs.find((i) => i.id === inv2Id).amount, 10000, "Future period unchanged");

  // Quick-adjust via handleAdjustUninvoicedRevenue works on Fixed Retainer period
  const qaRes = await handleAdjustUninvoicedRevenue(null, {
    clientName: CLIENT_NAME,
    clientSheetId: SHEET_ID,
    masterSheetId: MASTER_ID,
    jobUuid: jobId,
    mode: "custom",
    newFeeRevenue: "9000",
    isFixedRetainerPeriod: true,
    retainerPeriodId: p1Id,
    periodIndex: 0,
    rowOffset: 1,
    periodYm: "2026-11",
    isSysAdmin: true,
  });
  assert.equal(qaRes.success, true);
  assert.equal(qaRes.feeRevenue, 9000);
});

test("Cat184.8: handleQuickAdjustProactiveJob rebalances PLACE-EXP rows after updating retainer direct_costs", async () => {
  const jobId = makeSyntheticUuid(18461);
  const seriesId = makeSyntheticUuid(18462);
  const p1Id = makeSyntheticUuid(18463);
  const realExpId = makeSyntheticUuid(18464);
  const phExpId = makeSyntheticUuid(18465);

  const harness = resetOfflineHarness({
    supabaseSeed: makeBaseSeed({
      pulse_retainer_series: [
        { id: seriesId, client_id: CLIENT_ID, series_name: "IncredibbleTest", billing_interval_months: 1, base_monthly_revenue: 12000, status: "active" },
      ],
      pulse_jobs: [
        {
          id: jobId, client_id: CLIENT_ID, client_name: CLIENT_NAME, tab_type: "confirmed",
          sheet_row_num: 2, sheet_child_row_count: 1, customer_name: "Judilica", job_name: "Retainer DC",
          revenue: 12000, direct_costs: 7375, recharged_expenses: 0, job_type: "Retainer",
          start_date: "01-Nov-26", end_date: "30-Nov-26", retainer_series_id: seriesId, extra_fields: {},
        },
      ],
      pulse_retainer_periods: [
        { id: p1Id, client_id: CLIENT_ID, job_id: jobId, retainer_series_id: seriesId, period_index: 0, period_ym: "2026-11", revenue: 12000, direct_costs: 7375, metadata: { sourceRowOffset: 1 } },
      ],
      pulse_job_invoices: [
        { id: makeSyntheticUuid(18466), client_id: CLIENT_ID, client_name: CLIENT_NAME, job_id: jobId, retainer_period_id: p1Id, row_offset: 1, slot_index: 0, amount: 12000, invoice_ref: "INV-1", send_date: "28-Nov-26", status: "Sent", is_placeholder: false },
      ],
      pulse_job_expenses: [
        { id: realExpId, client_id: CLIENT_ID, client_name: CLIENT_NAME, job_id: jobId, retainer_period_id: p1Id, row_offset: 1, slot_index: 0, amount: 6490, external_app_id: "BILL-1", description: "Megan", received_date: "30-Nov-26", status: "Paid", vat_applicable: "No", is_placeholder: false },
        { id: phExpId, client_id: CLIENT_ID, client_name: CLIENT_NAME, job_id: jobId, retainer_period_id: p1Id, row_offset: 1, slot_index: 1, amount: 885, external_app_id: "PLACE-EXP-NOV", description: "Placeholder", received_date: "28-Dec-26", status: "", vat_applicable: "No", is_placeholder: true },
      ],
    }),
    strictSchema: true,
  });

  const qaRes = await handleQuickAdjustProactiveJob(null, {
    clientName: CLIENT_NAME,
    clientSheetId: SHEET_ID,
    masterSheetId: MASTER_ID,
    alertType: "unreceived_expenses",
    mode: "match_received_expenses",
    jobUuid: jobId,
    confirmedRow: 2,
    retainerPeriodId: p1Id,
    periodIndex: 0,
    rowOffset: 1,
    isSysAdmin: true,
  });
  assert.equal(qaRes.success, true);
  assert.equal(qaRes.directCosts, 6490);

  const expsAfter = harness.supabase.__getRows("pulse_job_expenses");
  assert.ok(!expsAfter.some((e) => e.id === phExpId), "Stale PLACE-EXP placeholder deleted after quick-adjust");
  assert.ok(expsAfter.some((e) => e.id === realExpId && Number(e.amount) === 6490), "Real bill preserved");
});

test("Cat184.9: handleQuickAdjustOutgoingsGap caps contractor month to received bills", async () => {
  const itemId = makeSyntheticUuid(18471);
  const harness = resetOfflineHarness({
    supabaseSeed: makeBaseSeed({
      pulse_outgoing_items: [
        {
          id: itemId,
          client_id: CLIENT_ID,
          client_name: CLIENT_NAME,
          name: "Megan McDonough",
          section: "contractor",
          sheet_row_num: 13,
          monthly_amounts: { 13: 5000 },
          monthly_ym_amounts: { "2026-11": 5000 },
          field_notes: {
            "ym:2026-11": [
              "{App ID: BILL-99}{Amt: 4000}{Rec date: 30-Nov-26}{Pay date: 28-Dec-26}{Description: Nov work}{Status: Received}",
              "{App ID: PLACE-EXP-Nov-26-Megan-1234}{Amt: 1000}{Rec date: 30-Nov-26}{Pay date: 28-Dec-26}{Description: Placeholder}{Status: }",
            ].join("\n\n"),
          },
          cell_notes: {},
        },
      ],
      pulse_contractor_entries: [],
    }),
    strictSchema: true,
  });

  const res = await handleQuickAdjustOutgoingsGap(null, {
    clientName: CLIENT_NAME,
    clientSheetId: SHEET_ID,
    masterSheetId: MASTER_ID,
    outgoingItemUuid: itemId,
    rowNum: 13,
    contractor: "Megan McDonough",
    periodYm: "2026-11",
    month: "Nov 26",
    mode: "cap_to_received",
    isSysAdmin: true,
  });
  assert.equal(res.success, true);
  assert.equal(res.resolved, true);
  assert.equal(res.cellTotal, 4000);
  const updatedItem = harness.supabase.__getRows("pulse_outgoing_items")[0];
  assert.equal(updatedItem.monthly_ym_amounts["2026-11"], 4000);
});

test("Cat184.10: savePortalJobDirect rebalances PLACE-EXP rows after updating Fixed Retainer directCosts", async () => {
  const jobId = makeSyntheticUuid(18481);
  const seriesId = makeSyntheticUuid(18482);
  const p1Id = makeSyntheticUuid(18483);
  const realExpId = makeSyntheticUuid(18484);
  const phExpId = makeSyntheticUuid(18485);

  const harness = resetOfflineHarness({
    supabaseSeed: makeBaseSeed({
      pulse_retainer_series: [
        { id: seriesId, client_id: CLIENT_ID, series_name: "PortalDcTest", billing_interval_months: 1, base_monthly_revenue: 12000, status: "active" },
      ],
      pulse_jobs: [
        {
          id: jobId, client_id: CLIENT_ID, client_name: CLIENT_NAME, tab_type: "confirmed",
          sheet_row_num: 2, sheet_child_row_count: 1, customer_name: "Judilica", job_name: "Portal Retainer DC",
          revenue: 12000, direct_costs: 7375, recharged_expenses: 0, job_type: "Retainer",
          start_date: "01-Nov-26", end_date: "30-Nov-26", retainer_series_id: seriesId, vat_applicable: "Yes", extra_fields: {},
        },
      ],
      pulse_retainer_periods: [
        { id: p1Id, client_id: CLIENT_ID, job_id: jobId, retainer_series_id: seriesId, period_index: 0, period_ym: "2026-11", revenue: 12000, direct_costs: 7375, metadata: { sourceRowOffset: 1 } },
      ],
      pulse_job_invoices: [
        { id: makeSyntheticUuid(18486), client_id: CLIENT_ID, client_name: CLIENT_NAME, job_id: jobId, retainer_period_id: p1Id, row_offset: 1, slot_index: 0, amount: 12000, invoice_ref: "INV-1", send_date: "28-Nov-26", status: "Sent", is_placeholder: false },
      ],
      pulse_job_expenses: [
        { id: realExpId, client_id: CLIENT_ID, client_name: CLIENT_NAME, job_id: jobId, retainer_period_id: p1Id, row_offset: 1, slot_index: 0, amount: 6490, external_app_id: "BILL-1", description: "Megan", received_date: "30-Nov-26", status: "Paid", vat_applicable: "No", is_placeholder: false },
        { id: phExpId, client_id: CLIENT_ID, client_name: CLIENT_NAME, job_id: jobId, retainer_period_id: p1Id, row_offset: 1, slot_index: 1, amount: 885, external_app_id: "PLACE-EXP-NOV", description: "Placeholder", received_date: "28-Dec-26", status: "", vat_applicable: "No", is_placeholder: true },
      ],
    }),
    strictSchema: true,
  });

  const saveRes = await savePortalJobDirect({
    clientSheetId: SHEET_ID,
    masterSheetId: MASTER_ID,
    clientName: CLIENT_NAME,
    job: {
      id: `confirmed-${jobId}`,
      type: "Confirmed",
      sheetName: "Confirmed",
      sourceSheetName: "Confirmed",
      jobUuid: jobId,
      rowNumber: 2,
      lastRowNumber: 3,
      client: "Judilica",
      jobName: "Portal Retainer DC",
      revenue: 12000,
      directCosts: 6490,
      rechargedExpenses: 0,
      vat: "Yes",
      projectRetainer: "Retainer",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      invoices: [
        { amount: "12000", ref: "INV-1", sendDate: "28-Nov-26", days: "30", status: "Sent" },
      ],
      directExpenses: [
        { description: "Megan", amount: "6490", recDate: "30-Nov-26", days: "30", status: "Paid", vat: "No", transactionId: "BILL-1" },
        { description: "Placeholder", amount: "885", recDate: "28-Dec-26", days: "30", status: "", vat: "No", transactionId: "PLACE-EXP-NOV" },
      ],
    },
    isAdmin: true,
    userEmail: "admin@test.co",
  });
  assert.equal(saveRes.success, true);

  const expsAfter = harness.supabase.__getRows("pulse_job_expenses");
  assert.ok(!expsAfter.some((e) => e.id === phExpId), "Stale PLACE-EXP placeholder deleted after Portal save");
  assert.ok(expsAfter.some((e) => e.id === realExpId && Number(e.amount) === 6490), "Real bill preserved");
});

test("Cat184.9b: 10% FX tolerance on FX-billed retainers and future/unstarted Draft period suppression", async () => {
  const fxFixedJobId = makeSyntheticUuid(18491);
  const gbpFixedJobId = makeSyntheticUuid(18492);
  const fxVarJobId = makeSyntheticUuid(18493);
  const gbpVarJobId = makeSyntheticUuid(18494);
  const today = new Date("2026-12-22T12:00:00Z");

  const fxFixedJob = {
    id: fxFixedJobId,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 2,
    sheet_child_row_count: 4,
    customer_name: "Madison's Niche",
    job_name: "Retainer USD",
    project_code: "FX-FIX",
    revenue: 1600,
    direct_costs: 0,
    recharged_expenses: 0,
    job_type: "Retainer",
    start_date: "2026-09-01",
    end_date: "2026-12-31",
    raw_scalars: {},
    extra_fields: {},
  };

  const gbpFixedJob = {
    id: gbpFixedJobId,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 8,
    sheet_child_row_count: 6,
    customer_name: "TRIP DRINK LTD",
    job_name: "Retainer GBP",
    project_code: "GBP-FIX",
    revenue: 5080,
    direct_costs: 0,
    recharged_expenses: 0,
    job_type: "Retainer",
    start_date: "2026-09-01",
    end_date: "2027-02-28",
    raw_scalars: {},
    extra_fields: {},
  };

  const fxVarJob = {
    id: fxVarJobId,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 16,
    sheet_child_row_count: 0,
    customer_name: "Olfactif LLC",
    job_name: "Var USD - Nov 26",
    project_code: "FX-VAR",
    revenue: 2000,
    direct_costs: 0,
    recharged_expenses: 0,
    job_type: "Retainer",
    start_date: "2026-11-01",
    end_date: "2026-11-30",
    uneven_split: "[VarRetainer] fxvar|sendDay:28",
    raw_scalars: { 30: "[VarRetainer] fxvar|sendDay:28" },
    extra_fields: { unevenSplit: "[VarRetainer] fxvar|sendDay:28" },
  };

  const gbpVarJob = {
    id: gbpVarJobId,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 18,
    sheet_child_row_count: 0,
    customer_name: "Local UK",
    job_name: "Var GBP - Nov 26",
    project_code: "GBP-VAR",
    revenue: 2000,
    direct_costs: 0,
    recharged_expenses: 0,
    job_type: "Retainer",
    start_date: "2026-11-01",
    end_date: "2026-11-30",
    uneven_split: "[VarRetainer] gbpvar|sendDay:28",
    raw_scalars: { 30: "[VarRetainer] gbpvar|sendDay:28" },
    extra_fields: { unevenSplit: "[VarRetainer] gbpvar|sendDay:28" },
  };

  const accountingInvoices = [
    // Matched via accounting_invoice_id
    { id: makeSyntheticUuid(18495), invoice_number: "INV-2001", contact_name: "Madison's Niche", currency_code: "USD" },
    // Matched via stripped ref "2002" <-> "INV-2002"
    { id: makeSyntheticUuid(18496), invoice_number: "INV-2002", contact_name: "Madison's Niche", currency_code: "USD" },
    { id: makeSyntheticUuid(18497), invoice_number: "INV-2003", contact_name: "Madison's Niche", currency_code: "USD" },
    { id: makeSyntheticUuid(18498), invoice_number: "INV-2004", contact_name: "Madison's Niche", currency_code: "USD" },
    { id: makeSyntheticUuid(18499), invoice_number: "INV-3001", contact_name: "Olfactif LLC", currency_code: "USD" },
    { id: makeSyntheticUuid(18500), invoice_number: "INV-4001", contact_name: "TRIP DRINK LTD", currency_code: "GBP" },
    { id: makeSyntheticUuid(18501), invoice_number: "INV-4002", contact_name: "Local UK", currency_code: "GBP" },
  ];

  const invoicesByJobId = new Map([
    [
      fxFixedJobId,
      [
        // Sep 2026: 7.29% under-billed (USD) -> suppressed under 10% FX tolerance
        { id: makeSyntheticUuid(18511), job_id: fxFixedJobId, accounting_invoice_id: makeSyntheticUuid(18495), row_offset: 1, slot_index: 0, amount: 1483.29, invoice_ref: "2001", send_date: "2026-09-28", status: "Paid" },
        // Oct 2026: 5.42% over-billed (USD, matched via stripped ref) -> suppressed under 10% FX tolerance
        { id: makeSyntheticUuid(18512), job_id: fxFixedJobId, row_offset: 2, slot_index: 0, amount: 1686.72, invoice_ref: "2002", send_date: "2026-10-28", status: "Paid" },
        // Nov 2026: 12% over-billed (USD) -> STILL fires (> 10%)
        { id: makeSyntheticUuid(18513), job_id: fxFixedJobId, row_offset: 3, slot_index: 0, amount: 1792.00, invoice_ref: "2003", send_date: "2026-11-28", status: "Sent" },
        // Dec 2026 (<= 30 Nov not applicable, but 15% under-billed on Nov? Put in Oct/Nov): use Nov? Better: add 5th row for 15% under-billed!
        { id: makeSyntheticUuid(18514), job_id: fxFixedJobId, row_offset: 4, slot_index: 0, amount: 1360.00, invoice_ref: "2004", send_date: "2026-12-01", status: "Paid" },
      ],
    ],
    [
      gbpFixedJobId,
      [
        // Sep 2026 (historical GBP): £8.00 (0.16%) over-bill Paid -> MUST STILL FIRE (no historical cutoff, £1 GBP tolerance)
        { id: makeSyntheticUuid(18521), job_id: gbpFixedJobId, accounting_invoice_id: makeSyntheticUuid(18500), row_offset: 1, slot_index: 0, amount: 5088, invoice_ref: "4001", send_date: "2026-09-28", status: "Paid" },
        // Oct 2026: £8.00 over-bill Sent -> MUST FIRE
        { id: makeSyntheticUuid(18522), job_id: gbpFixedJobId, row_offset: 2, slot_index: 0, amount: 5088, invoice_ref: "4001", send_date: "2026-10-28", status: "Sent" },
        // Nov 2026: £8.00 over-bill, Draft already due (sendDate 2026-11-28 <= today) -> MUST FIRE
        { id: makeSyntheticUuid(18523), job_id: gbpFixedJobId, row_offset: 3, slot_index: 0, amount: 5088, invoice_ref: "4005", send_date: "2026-11-28", status: "Draft" },
        // Dec 2026: Draft with future sendDate (2026-12-28 > today 2026-12-22) -> SUPPRESSED
        { id: makeSyntheticUuid(18524), job_id: gbpFixedJobId, row_offset: 4, slot_index: 0, amount: 5088, invoice_ref: "4006", send_date: "2026-12-28", status: "Draft" },
        // Jan 2027: Future period (periodStart > today) with Draft -> SUPPRESSED
        { id: makeSyntheticUuid(18525), job_id: gbpFixedJobId, row_offset: 5, slot_index: 0, amount: 5088, invoice_ref: "4007", send_date: "2027-01-28", status: "Draft" },
        // Feb 2027: Future period with Sent invoice -> SUPPRESSED
        { id: makeSyntheticUuid(18526), job_id: gbpFixedJobId, row_offset: 6, slot_index: 0, amount: 5088, invoice_ref: "4008", send_date: "2026-12-15", status: "Sent" },
      ],
    ],
    [
      fxVarJobId,
      [
        // Nov 2026 USD variable retainer: 6% under-billed (£1880 vs £2000) -> suppressed under 10% FX tolerance
        { id: makeSyntheticUuid(18531), job_id: fxVarJobId, row_offset: 0, slot_index: 0, amount: 1880, invoice_ref: "3001", send_date: "2026-11-28", status: "Paid" },
      ],
    ],
    [
      gbpVarJobId,
      [
        // Nov 2026 GBP variable retainer: £8.00 under-billed -> MUST FIRE (£1 GBP tolerance)
        { id: makeSyntheticUuid(18532), job_id: gbpVarJobId, row_offset: 0, slot_index: 0, amount: 1992, invoice_ref: "4002", send_date: "2026-11-28", status: "Paid" },
      ],
    ],
  ]);

  const bundle = makeBundleFromJobsAndOutgoings({
    confirmedJobs: [fxFixedJob, gbpFixedJob, fxVarJob, gbpVarJob],
    invoicesByJobId,
    postMonthEndAlertDays: 5,
  });
  bundle.accountingInvoices = accountingInvoices;
  bundle.tenantKeyInfo = { primary_currency: "GBP" };

  const shared = {
    relationalBundle: bundle,
    accountingInvoices,
    baseCurrency: "GBP",
    postMonthEndAlertDays: 5,
    now: today,
  };

  // 1. Entity revenue_mismatch check
  const revAlerts = checkRevenueMismatchFromEntities_(CLIENT_NAME, shared);
  const fxRevAlerts = revAlerts.filter((a) => a.jobUuid === fxFixedJobId);
  assert.deepEqual(
    fxRevAlerts.map((a) => a.periodYm),
    ["2026-11"],
    "FX fixed retainer suppresses 5.42% over-bill and still fires on 12% over-bill"
  );
  const gbpRevAlerts = revAlerts.filter((a) => a.jobUuid === gbpFixedJobId);
  assert.deepEqual(
    gbpRevAlerts.map((a) => a.periodYm),
    ["2026-09", "2026-10", "2026-11"],
    "GBP fixed retainer fires on historical Sep, Oct, and due-Draft Nov; suppresses future-dated Draft Dec and future Jan/Feb"
  );
  assert.ok(!revAlerts.some((a) => a.jobUuid === fxVarJobId), "USD variable retainer within 10% suppressed");
  assert.ok(revAlerts.some((a) => a.jobUuid === gbpVarJobId), "GBP variable retainer £8 diff still fires");

  // 2. Entity uninvoiced_revenue check (at 2027-01-10 so Dec 2026 15%-short period is also past grace days)
  const uninvAlerts = checkUninvoicedRevenueFromEntities_(CLIENT_NAME, {
    ...shared,
    now: new Date("2027-01-10T12:00:00Z"),
  });
  const fxUninv = uninvAlerts.filter((a) => a.jobUuid === fxFixedJobId);
  assert.deepEqual(
    fxUninv.map((a) => a.periodYm),
    ["2026-12"],
    "FX fixed retainer suppresses 7.29% under-bill and still fires on 15% under-bill"
  );
  assert.ok(!uninvAlerts.some((a) => a.jobUuid === fxVarJobId), "USD variable retainer 6% under-bill suppressed");
  assert.ok(uninvAlerts.some((a) => a.jobUuid === gbpVarJobId), "GBP variable retainer £8 under-bill still fires");

  // 3. Sheet-grid fallback parity check (checkRevenueMismatch_ & checkUninvoicedRevenue_)
  const header = new Array(65).fill("");
  const pRow = new Array(65).fill("");
  pRow[0] = "Madison's Niche"; pRow[1] = "Retainer USD Grid"; pRow[2] = "FXG-1";
  pRow[32] = 1600; pRow[35] = "Retainer"; pRow[37] = "01-Sep-26"; pRow[38] = "31-Oct-26";
  const cSep = new Array(65).fill("");
  cSep[41] = 1483.29; cSep[42] = "2001"; cSep[43] = "28-Sep-26"; cSep[45] = "Paid";
  const cOct = new Array(65).fill("");
  cOct[41] = 1686.72; cOct[42] = "2002"; cOct[43] = "28-Oct-26"; cOct[45] = "Paid";

  const gridShared = {
    confirmedData: [header, pRow, cSep, cOct],
    accountingInvoices,
    baseCurrency: "GBP",
    postMonthEndAlertDays: 5,
    now: today,
  };
  const gridRevAlerts = await checkRevenueMismatch_(CLIENT_NAME, SHEET_ID, gridShared);
  const gridUninvAlerts = await checkUninvoicedRevenue_(CLIENT_NAME, SHEET_ID, gridShared);
  assert.equal(gridRevAlerts.length, 0, "Sheet-grid path suppresses USD 5.42% over-bill");
  assert.equal(gridUninvAlerts.length, 0, "Sheet-grid path suppresses USD 7.29% under-bill");
});

test("Cat184.10b: Completed projects & uninvoiced_new_job hand-off respect postMonthEndAlertDays (entity & grid parity)", async () => {
  const projId = makeSyntheticUuid(18491);
  const newJobId = makeSyntheticUuid(18492);

  const projJob = {
    id: projId,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 2,
    sheet_child_row_count: 0,
    customer_name: "Beta Ltd",
    job_name: "Website Launch",
    project_code: "WEB-99",
    revenue: 5000,
    direct_costs: 2000,
    recharged_expenses: 0,
    job_type: "Project",
    start_date: "2026-10-01",
    end_date: "2026-11-30",
    raw_scalars: {},
  };
  const newJob = {
    id: newJobId,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 4,
    sheet_child_row_count: 0,
    customer_name: "Gamma Ltd",
    job_name: "Uninvoiced Build",
    project_code: "UNI-1",
    revenue: 4000,
    direct_costs: 0,
    recharged_expenses: 0,
    job_type: "Project",
    start_date: "2026-10-01",
    end_date: "2026-11-30",
    raw_scalars: {},
  };

  const makeBundle = (grace) =>
    makeBundleFromJobsAndOutgoings({
      confirmedJobs: [projJob, newJob],
      invoicesByJobId: new Map([
        [
          projId,
          [
            { id: makeSyntheticUuid(18493), job_id: projId, row_offset: 0, slot_index: 0, amount: 2500, of_which_recharged: 0, invoice_ref: "INV-P1", send_date: "2026-10-15", status: "Paid" },
          ],
        ],
      ]),
      expensesByJobId: new Map([
        [
          projId,
          [
            { id: makeSyntheticUuid(18494), job_id: projId, row_offset: 0, slot_index: 0, amount: 500, external_app_id: "EXP-P1", received_date: "2026-10-20", status: "Paid" },
          ],
        ],
      ]),
      postMonthEndAlertDays: grace,
    });

  // Equivalent 2D grid rows (Confirmed!A1:CR5)
  const header = new Array(96).fill("");
  const rProj = new Array(96).fill("");
  rProj[0] = "Beta Ltd"; rProj[1] = "Website Launch"; rProj[2] = "WEB-99";
  rProj[32] = 5000; rProj[33] = 2000; rProj[35] = "Project"; rProj[37] = "1-Oct-26"; rProj[38] = "30-Nov-26";
  rProj[41] = 2500; rProj[42] = "INV-P1"; rProj[43] = "15-Oct-26"; rProj[45] = "Paid";
  rProj[75] = "Dev"; rProj[76] = 500; rProj[78] = "20-Oct-26"; rProj[80] = "Paid"; rProj[81] = "EXP-P1";

  const rNew = new Array(96).fill("");
  rNew[0] = "Gamma Ltd"; rNew[1] = "Uninvoiced Build"; rNew[2] = "UNI-1";
  rNew[32] = 4000; rNew[33] = 0; rNew[35] = "Project"; rNew[37] = "1-Oct-26"; rNew[38] = "30-Nov-26";

  const gridRows = [header, rProj, new Array(96).fill(""), rNew];
  const endDay = new Date("2026-11-30T12:00:00Z");
  const day1 = new Date("2026-12-01T12:00:00Z");
  const day5 = new Date("2026-12-05T12:00:00Z");
  const day6 = new Date("2026-12-06T12:00:00Z");
  const day10 = new Date("2026-12-10T12:00:00Z");
  const day15 = new Date("2026-12-15T12:00:00Z");

  // On the project's end date itself, uninvoiced_new_job still fires on BOTH entity and grid
  assert.equal(checkUninvoicedNewJobsFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(5), postMonthEndAlertDays: 5, now: endDay }).length, 1);
  assert.equal((await checkUninvoicedNewJobs_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 5, now: endDay })).length, 1);

  // Immediately once finished (day 1), uninvoiced_new_job is suppressed on BOTH entity and grid
  assert.equal(checkUninvoicedNewJobsFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(5), postMonthEndAlertDays: 5, now: day1 }).length, 0);
  assert.equal((await checkUninvoicedNewJobs_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 5, now: day1 })).length, 0);

  // Default 5 days: uninvoiced_revenue / unreceived_expenses suppressed at day 5, fire at day 6;
  // uninvoiced_new_job stays suppressed throughout the grace window and beyond
  assert.equal(checkUninvoicedRevenueFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(5), postMonthEndAlertDays: 5, now: day5 }).length, 0);
  assert.equal((await checkUninvoicedRevenue_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 5, now: day5 })).length, 0);
  assert.equal(checkUnreceivedExpensesFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(5), postMonthEndAlertDays: 5, now: day5 }).length, 0);
  assert.equal((await checkUnreceivedExpenses_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 5, now: day5 })).length, 0);
  assert.equal(checkUninvoicedNewJobsFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(5), postMonthEndAlertDays: 5, now: day5 }).length, 0);
  assert.equal((await checkUninvoicedNewJobs_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 5, now: day5 })).length, 0);

  assert.equal(checkUninvoicedRevenueFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(5), postMonthEndAlertDays: 5, now: day6 }).length, 2);
  assert.equal((await checkUninvoicedRevenue_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 5, now: day6 })).length, 2);
  assert.equal(checkUnreceivedExpensesFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(5), postMonthEndAlertDays: 5, now: day6 }).length, 1);
  assert.equal((await checkUnreceivedExpenses_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 5, now: day6 })).length, 1);
  assert.equal(checkUninvoicedNewJobsFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(5), postMonthEndAlertDays: 5, now: day6 }).length, 0);
  assert.equal((await checkUninvoicedNewJobs_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 5, now: day6 })).length, 0);

  // Grace 14 days: uninvoiced_revenue / unreceived_expenses suppressed at day 10, fire at day 15;
  // uninvoiced_new_job stays suppressed throughout the grace window and beyond
  assert.equal(checkUninvoicedRevenueFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(14), postMonthEndAlertDays: 14, now: day10 }).length, 0);
  assert.equal((await checkUninvoicedRevenue_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 14, now: day10 })).length, 0);
  assert.equal(checkUnreceivedExpensesFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(14), postMonthEndAlertDays: 14, now: day10 }).length, 0);
  assert.equal((await checkUnreceivedExpenses_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 14, now: day10 })).length, 0);
  assert.equal(checkUninvoicedNewJobsFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(14), postMonthEndAlertDays: 14, now: day10 }).length, 0);
  assert.equal((await checkUninvoicedNewJobs_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 14, now: day10 })).length, 0);

  assert.equal(checkUninvoicedRevenueFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(14), postMonthEndAlertDays: 14, now: day15 }).length, 2);
  assert.equal((await checkUninvoicedRevenue_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 14, now: day15 })).length, 2);
  assert.equal(checkUnreceivedExpensesFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(14), postMonthEndAlertDays: 14, now: day15 }).length, 1);
  assert.equal((await checkUnreceivedExpenses_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 14, now: day15 })).length, 1);
  assert.equal(checkUninvoicedNewJobsFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(14), postMonthEndAlertDays: 14, now: day15 }).length, 0);
  assert.equal((await checkUninvoicedNewJobs_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 14, now: day15 })).length, 0);
});

test("Cat184.10c: Finished uninvoiced_new_job suppressed immediately while open-ended, ongoing, and retainer alerts remain intact", async () => {
  const today = new Date("2027-01-02T12:00:00Z");

  // Exact screenshot scenario: started 1-Dec-26, ended 31-Dec-26, evaluated 2-Jan-27 (within 5-day grace)
  const finishedJob = {
    id: makeSyntheticUuid(18497),
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 2,
    sheet_child_row_count: 0,
    customer_name: "Bill Kenwright Ltd",
    job_name: "Theatre Royal Windsor - Dec 26",
    project_code: "",
    revenue: 1050,
    direct_costs: 0,
    recharged_expenses: 0,
    job_type: "Project",
    start_date: "2026-12-01",
    end_date: "2026-12-31",
    raw_scalars: {},
  };
  const openEndedNoFlagJob = {
    id: makeSyntheticUuid(18498),
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 4,
    sheet_child_row_count: 0,
    customer_name: "Open Co",
    job_name: "Rolling Project",
    project_code: "OPEN-1",
    revenue: 2500,
    direct_costs: 0,
    recharged_expenses: 0,
    job_type: "Project",
    start_date: "2026-11-01",
    end_date: "31-Dec-2050",
    no_end_date: true,
    raw_scalars: {},
  };
  const blankEndJob = {
    id: makeSyntheticUuid(18499),
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 6,
    sheet_child_row_count: 0,
    customer_name: "BlankEnd Co",
    job_name: "Ongoing Unbounded",
    project_code: "BLNK-1",
    revenue: 1800,
    direct_costs: 0,
    recharged_expenses: 0,
    job_type: "Project",
    start_date: "2026-11-01",
    end_date: "",
    raw_scalars: {},
  };
  const ongoingFutureJob = {
    id: makeSyntheticUuid(18500),
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 8,
    sheet_child_row_count: 0,
    customer_name: "Future Co",
    job_name: "Q1 Campaign",
    project_code: "FUT-1",
    revenue: 3200,
    direct_costs: 0,
    recharged_expenses: 0,
    job_type: "Project",
    start_date: "2026-11-01",
    end_date: "2027-03-31",
    raw_scalars: {},
  };

  const makeSingleGrid = (job) => {
    const header = new Array(96).fill("");
    const row = new Array(96).fill("");
    row[0] = job.customer_name;
    row[1] = job.job_name;
    row[2] = job.project_code;
    row[32] = job.revenue;
    row[33] = 0;
    row[35] = job.job_type;
    row[37] = job.start_date;
    row[38] = job.end_date;
    return [header, row];
  };
  const makeSingleBundle = (job) =>
    makeBundleFromJobsAndOutgoings({ confirmedJobs: [job], postMonthEndAlertDays: 5 });

  // Finished project: suppressed on both entity & grid
  assert.equal(checkUninvoicedNewJobsFromEntities_(CLIENT_NAME, { relationalBundle: makeSingleBundle(finishedJob), postMonthEndAlertDays: 5, now: today }).length, 0);
  assert.equal((await checkUninvoicedNewJobs_(CLIENT_NAME, SHEET_ID, { confirmedData: makeSingleGrid(finishedJob), postMonthEndAlertDays: 5, now: today })).length, 0);

  // Open-ended sentinel, blank end date, and future end date: still fire on both entity & grid
  for (const job of [openEndedNoFlagJob, blankEndJob, ongoingFutureJob]) {
    assert.equal(
      checkUninvoicedNewJobsFromEntities_(CLIENT_NAME, { relationalBundle: makeSingleBundle(job), postMonthEndAlertDays: 5, now: today }).length,
      1,
      `Entity path must keep firing for ${job.job_name}`
    );
    assert.equal(
      (await checkUninvoicedNewJobs_(CLIENT_NAME, SHEET_ID, { confirmedData: makeSingleGrid(job), postMonthEndAlertDays: 5, now: today })).length,
      1,
      `Grid path must keep firing for ${job.job_name}`
    );
  }

  // Shared helper unit checks
  assert.equal(isFinishedUninvoicedNewJobAlert({ alertType: "uninvoiced_new_job", endDate: "31-Dec-26", jobType: "Project" }, today), true);
  assert.equal(isFinishedUninvoicedNewJobAlert({ alertType: "uninvoiced_new_job", endDate: "2026-12-31", jobType: "Project" }, today), true);
  assert.equal(isFinishedUninvoicedNewJobAlert({ alertType: "uninvoiced_new_job", metadata: { endDate: "31-Dec-26" } }, today), true);
  assert.equal(isFinishedUninvoicedNewJobAlert({ alertType: "uninvoiced_new_job", endDate: "2-Jan-27", jobType: "Project" }, today), false);
  assert.equal(isFinishedUninvoicedNewJobAlert({ alertType: "uninvoiced_new_job", endDate: "31-Mar-27", jobType: "Project" }, today), false);
  assert.equal(isFinishedUninvoicedNewJobAlert({ alertType: "uninvoiced_new_job", endDate: "No end date" }, today), false);
  assert.equal(isFinishedUninvoicedNewJobAlert({ alertType: "uninvoiced_new_job", endDate: "31-Dec-2050" }, today), false);
  assert.equal(isFinishedUninvoicedNewJobAlert({ alertType: "uninvoiced_new_job", endDate: "" }, today), false);
  assert.equal(isFinishedUninvoicedNewJobAlert({ alertType: "uninvoiced_new_job", endDate: "31-Dec-26", isRetainer: true }, today), false);
  assert.equal(isFinishedUninvoicedNewJobAlert({ alertType: "uninvoiced_new_job", endDate: "31-Dec-26", jobType: "Retainer" }, today), false);
  assert.equal(isFinishedUninvoicedNewJobAlert({ alertType: "uninvoiced_revenue", endDate: "31-Dec-26" }, today), false);

  // Digest fallback suppresses finished uninvoiced_new_job rows while preserving ongoing ones
  const digestRows = [
    {
      clientName: CLIENT_NAME,
      alertType: "uninvoiced_new_job",
      category: "proactive",
      status: "cached",
      alertSummary: "Finished project",
      dataSnapshot: JSON.stringify({ stableJobKey: "fin-1", endDate: "31-Dec-26", jobType: "Project" }),
    },
    {
      clientName: CLIENT_NAME,
      alertType: "uninvoiced_new_job",
      category: "proactive",
      status: "cached",
      alertSummary: "Ongoing project",
      dataSnapshot: JSON.stringify({ stableJobKey: "ong-1", endDate: "31-Mar-27", jobType: "Project" }),
    },
  ];
  const kept = filterAlertMemoryRowsForDigestFallback(digestRows, new Set(), { now: today });
  assert.equal(kept.length, 1);
  assert.equal(kept[0].stableJobKey, "ong-1");
});

test("Cat184.11: Overdue project milestones respect postMonthEndAlertDays and emit overdueMilestoneDate (entity & grid parity)", async () => {
  const jpJobId = makeSyntheticUuid(18495);
  const jpJob = {
    id: jpJobId,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 2,
    sheet_child_row_count: 0,
    customer_name: "JP Creative Limited",
    job_name: "Coaching - Talia",
    project_code: "",
    revenue: 3000,
    direct_costs: 1500,
    recharged_expenses: 0,
    job_type: "Project",
    start_date: "1-Dec-26",
    end_date: "31-Dec-26",
    raw_scalars: {},
  };

  const makeBundle = (grace) =>
    makeBundleFromJobsAndOutgoings({
      confirmedJobs: [jpJob],
      invoicesByJobId: new Map([
        [
          jpJobId,
          [
            { id: makeSyntheticUuid(18496), job_id: jpJobId, row_offset: 0, slot_index: 0, amount: 3000, of_which_recharged: 0, invoice_ref: "RV-1241", send_date: "16-Dec-26", status: "Draft" },
          ],
        ],
      ]),
      expensesByJobId: new Map([
        [
          jpJobId,
          [
            { id: makeSyntheticUuid(18497), job_id: jpJobId, row_offset: 0, slot_index: 0, amount: 1500, external_app_id: "MANUAL-EXP-1", description: "Coach fee", received_date: "16-Dec-26", status: "" },
          ],
        ],
      ]),
      postMonthEndAlertDays: grace,
    });

  const header = new Array(96).fill("");
  const row = new Array(96).fill("");
  row[0] = "JP Creative Limited"; row[1] = "Coaching - Talia"; row[2] = "";
  row[32] = 3000; row[33] = 1500; row[35] = "Project"; row[37] = "1-Dec-26"; row[38] = "31-Dec-26";
  row[41] = 3000; row[42] = "RV-1241"; row[43] = "16-Dec-26"; row[45] = "Draft";
  row[75] = "Coach fee"; row[76] = 1500; row[78] = "16-Dec-26"; row[80] = ""; row[81] = "MANUAL-EXP-1";
  const gridRows = [header, row];

  const day5 = new Date("2026-12-21T12:00:00Z");
  const day6 = new Date("2026-12-22T12:00:00Z");
  const day15 = new Date("2026-12-31T12:00:00Z");

  // Default 5 days: suppressed at day 5 (21-Dec), fires at day 6 (22-Dec)
  assert.equal(checkUninvoicedRevenueFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(5), postMonthEndAlertDays: 5, now: day5 }).length, 0);
  assert.equal((await checkUninvoicedRevenue_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 5, now: day5 })).length, 0);
  assert.equal(checkUnreceivedExpensesFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(5), postMonthEndAlertDays: 5, now: day5 }).length, 0);
  assert.equal((await checkUnreceivedExpenses_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 5, now: day5 })).length, 0);

  const entRev = checkUninvoicedRevenueFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(5), postMonthEndAlertDays: 5, now: day6 });
  const gridRev = await checkUninvoicedRevenue_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 5, now: day6 });
  const entExp = checkUnreceivedExpensesFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(5), postMonthEndAlertDays: 5, now: day6 });
  const gridExp = await checkUnreceivedExpenses_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 5, now: day6 });

  for (const list of [entRev, gridRev]) {
    assert.equal(list.length, 1);
    assert.equal(list[0].isOverdueProjectMilestone, true);
    assert.equal(list[0].overdueMilestoneDate, "16-Dec-26");
    assert.equal(list[0].metadata.overdueMilestoneDate, "16-Dec-26");
    assert.match(list[0].detail, /over 5 days overdue/i);
    assert.match(list[0].detail, /16-Dec-26/);
  }
  for (const list of [entExp, gridExp]) {
    assert.equal(list.length, 1);
    assert.equal(list[0].isOverdueProjectMilestone, true);
    assert.equal(list[0].overdueMilestoneDate, "16-Dec-26");
    assert.equal(list[0].metadata.overdueMilestoneDate, "16-Dec-26");
    assert.match(list[0].detail, /over 5 days overdue/i);
    assert.match(list[0].detail, /16-Dec-26/);
  }

  // Grace 20 days: suppressed at day 15 (31-Dec) on BOTH entity and grid
  assert.equal(checkUninvoicedRevenueFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(20), postMonthEndAlertDays: 20, now: day15 }).length, 0);
  assert.equal((await checkUninvoicedRevenue_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 20, now: day15 })).length, 0);
  assert.equal(checkUnreceivedExpensesFromEntities_(CLIENT_NAME, { relationalBundle: makeBundle(20), postMonthEndAlertDays: 20, now: day15 }).length, 0);
  assert.equal((await checkUnreceivedExpenses_(CLIENT_NAME, SHEET_ID, { confirmedData: gridRows, postMonthEndAlertDays: 20, now: day15 })).length, 0);
});

test("Cat184.12: getProactiveCardTitle returns accurate sentence-case titles for all uninvoiced_revenue and unreceived_expenses variants", () => {
  const cases = [
    [
      { alertType: "uninvoiced_revenue", metadata: { isOverdueProjectMilestone: true } },
      "Job has an overdue unbilled milestone invoice",
    ],
    [
      { alertType: "uninvoiced_revenue", isOpenEndedProject: true },
      "Open-ended job has uninvoiced revenue remaining",
    ],
    [
      { alertType: "uninvoiced_revenue", isFixedRetainerPeriod: true, periodLabel: "Nov 2026" },
      "Completed retainer billing period (Nov 2026) has uninvoiced revenue remaining",
    ],
    [
      { alertType: "uninvoiced_revenue", metadata: { isFixedRetainerPeriod: true } },
      "Completed retainer billing period has uninvoiced revenue remaining",
    ],
    [
      { alertType: "uninvoiced_revenue", isVariableRetainer: true },
      "Completed retainer month has uninvoiced revenue remaining",
    ],
    [
      { alertType: "uninvoiced_revenue" },
      "Completed job has uninvoiced revenue remaining",
    ],
    [
      { alertType: "unreceived_expenses", metadata: { isOverdueProjectMilestone: true } },
      "Job has an overdue expected direct cost",
    ],
    [
      { alertType: "unreceived_expenses", isOpenEndedProject: true },
      "Open-ended job has unreceived direct cost budget remaining",
    ],
    [
      { alertType: "unreceived_expenses", isFixedRetainerPeriod: true, periodLabel: "Nov 2026" },
      "Completed retainer billing period (Nov 2026) has unreceived direct cost budget remaining",
    ],
    [
      { alertType: "unreceived_expenses", metadata: { isFixedRetainerPeriod: true } },
      "Completed retainer billing period has unreceived direct cost budget remaining",
    ],
    [
      { alertType: "unreceived_expenses", isVariableRetainer: true },
      "Completed retainer month has unreceived direct cost budget remaining",
    ],
    [
      { alertType: "unreceived_expenses" },
      "Completed job has unreceived direct cost budget remaining",
    ],
  ];

  for (const [alert, expected] of cases) {
    assert.equal(getProactiveCardTitle(alert, true), expected);
    assert.equal(getProactiveCardTitle(alert, false), expected);
    assert.doesNotMatch(expected, /\b(sheet|spreadsheet|tab|cell|workbook)\b/i);
  }
});

test("Cat184.13: retainer_invoice (all 3 branches) and uninvoiced_new_job retainer grace respect postMonthEndAlertDays (entity & grid parity)", async () => {
  const mkGridRow = (vals = {}) => {
    const row = new Array(96).fill("");
    for (const [k, v] of Object.entries(vals)) row[Number(k)] = v;
    return row;
  };
  const header = mkGridRow();

  // 1) Branch 1: Scheduled fixed-retainer period (25-Dec-26)
  const b1Id = makeSyntheticUuid(18498);
  const b1Job = {
    id: b1Id,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 2,
    sheet_child_row_count: 2,
    customer_name: "Acme Retainer",
    job_name: "Monthly Support",
    project_code: "",
    revenue: 2000,
    direct_costs: 0,
    recharged_expenses: 0,
    job_type: "Retainer",
    start_date: "1-Nov-26",
    end_date: "31-Mar-27",
    raw_scalars: {},
  };
  const b1Invs = [
    { id: makeSyntheticUuid(18499), job_id: b1Id, row_offset: 1, slot_index: 0, amount: 2000, invoice_ref: "INV-N1", send_date: "25-Nov-26", status: "Paid" },
    { id: makeSyntheticUuid(18500), job_id: b1Id, row_offset: 2, slot_index: 0, amount: 2000, invoice_ref: "", send_date: "25-Dec-26", status: "" },
  ];
  const b1Bundle = (grace) => makeBundleFromJobsAndOutgoings({
    confirmedJobs: [b1Job],
    invoicesByJobId: new Map([[b1Id, b1Invs]]),
    postMonthEndAlertDays: grace,
  });
  const b1Grid = [
    header,
    mkGridRow({ 0: "Acme Retainer", 1: "Monthly Support", 32: 2000, 35: "Retainer", 37: "1-Nov-26", 38: "31-Mar-27" }),
    mkGridRow({ 0: "Acme Retainer", 1: "Monthly Support", 41: 2000, 42: "INV-N1", 43: "25-Nov-26", 45: "Paid" }),
    mkGridRow({ 0: "Acme Retainer", 1: "Monthly Support", 41: 2000, 42: "", 43: "25-Dec-26", 45: "" }),
  ];

  const b1Cases = [
    [5, new Date(2026, 11, 30, 12, 0, 0), 0, "branch1 grace=5 day 5"],
    [5, new Date(2026, 11, 31, 12, 0, 0), 1, "branch1 grace=5 day 6"],
    [10, new Date(2027, 0, 4, 12, 0, 0), 0, "branch1 grace=10 day 10"],
    [10, new Date(2027, 0, 5, 12, 0, 0), 1, "branch1 grace=10 day 11"],
    [0, new Date(2026, 11, 25, 12, 0, 0), 0, "branch1 grace=0 day 0"],
    [0, new Date(2026, 11, 26, 12, 0, 0), 1, "branch1 grace=0 day 1"],
  ];
  for (const [grace, now, expected, label] of b1Cases) {
    const ent = await checkRetainerInvoicesFromEntities_(CLIENT_NAME, { relationalBundle: b1Bundle(grace), postMonthEndAlertDays: grace, now });
    const grd = await checkRetainerInvoices_(CLIENT_NAME, SHEET_ID, MASTER_ID, { confirmedData: b1Grid, postMonthEndAlertDays: grace, now }, null);
    assert.equal(ent.length, expected, `entity ${label}`);
    assert.equal(grd.length, expected, `grid ${label}`);
  }

  // 2) Branch 1 early-sent prior invoice must NOT leak into Branch 2 while scheduled row is within grace
  const b1eId = makeSyntheticUuid(18501);
  const b1eJob = { ...b1Job, id: b1eId, customer_name: "Early Co", job_name: "Early Support" };
  const b1eInvs = [
    { id: makeSyntheticUuid(18502), job_id: b1eId, row_offset: 1, slot_index: 0, amount: 2000, invoice_ref: "INV-E1", send_date: "20-Nov-26", status: "Paid" },
    { id: makeSyntheticUuid(18503), job_id: b1eId, row_offset: 2, slot_index: 0, amount: 2000, invoice_ref: "", send_date: "28-Dec-26", status: "" },
  ];
  const b1eBundle = makeBundleFromJobsAndOutgoings({
    confirmedJobs: [b1eJob],
    invoicesByJobId: new Map([[b1eId, b1eInvs]]),
    postMonthEndAlertDays: 5,
  });
  const b1eGrid = [
    header,
    mkGridRow({ 0: "Early Co", 1: "Early Support", 32: 2000, 35: "Retainer", 37: "1-Nov-26", 38: "31-Mar-27" }),
    mkGridRow({ 0: "Early Co", 1: "Early Support", 41: 2000, 42: "INV-E1", 43: "20-Nov-26", 45: "Paid" }),
    mkGridRow({ 0: "Early Co", 1: "Early Support", 41: 2000, 42: "", 43: "28-Dec-26", 45: "" }),
  ];
  const dec29 = new Date(2026, 11, 29, 12, 0, 0);
  assert.equal((await checkRetainerInvoicesFromEntities_(CLIENT_NAME, { relationalBundle: b1eBundle, postMonthEndAlertDays: 5, now: dec29 })).length, 0, "entity no leak into branch 2");
  assert.equal((await checkRetainerInvoices_(CLIENT_NAME, SHEET_ID, MASTER_ID, { confirmedData: b1eGrid, postMonthEndAlertDays: 5, now: dec29 }, null)).length, 0, "grid no leak into branch 2");

  // 3) Branch 2: Frequency-inferred fallback (no unsent child row)
  const b2Id = makeSyntheticUuid(18504);
  const b2Job = { ...b1Job, id: b2Id, customer_name: "Fallback Co", job_name: "Fallback Retainer", sheet_child_row_count: 1, start_date: "1-Oct-26" };
  const b2Invs = [
    { id: makeSyntheticUuid(18505), job_id: b2Id, row_offset: 1, slot_index: 0, amount: 2000, invoice_ref: "INV-B2", send_date: "1-Nov-26", status: "Paid" },
  ];
  const b2Bundle = (grace) => makeBundleFromJobsAndOutgoings({
    confirmedJobs: [b2Job],
    invoicesByJobId: new Map([[b2Id, b2Invs]]),
    postMonthEndAlertDays: grace,
  });
  const b2Grid = [
    header,
    mkGridRow({ 0: "Fallback Co", 1: "Fallback Retainer", 32: 2000, 35: "Retainer", 37: "1-Oct-26", 38: "31-Mar-27" }),
    mkGridRow({ 0: "Fallback Co", 1: "Fallback Retainer", 41: 2000, 42: "INV-B2", 43: "1-Nov-26", 45: "Paid" }),
  ];
  const b2Cases = [
    [5, new Date(2026, 11, 6, 12, 0, 0), 0, "branch2 grace=5 day 5"],
    [5, new Date(2026, 11, 7, 12, 0, 0), 1, "branch2 grace=5 day 6"],
    [10, new Date(2026, 11, 11, 12, 0, 0), 0, "branch2 grace=10 day 10"],
    [10, new Date(2026, 11, 12, 12, 0, 0), 1, "branch2 grace=10 day 11"],
    [0, new Date(2026, 11, 2, 12, 0, 0), 1, "branch2 grace=0 day 1"],
  ];
  for (const [grace, now, expected, label] of b2Cases) {
    const ent = await checkRetainerInvoicesFromEntities_(CLIENT_NAME, { relationalBundle: b2Bundle(grace), postMonthEndAlertDays: grace, now });
    const grd = await checkRetainerInvoices_(CLIENT_NAME, SHEET_ID, MASTER_ID, { confirmedData: b2Grid, postMonthEndAlertDays: grace, now }, null);
    assert.equal(ent.length, expected, `entity ${label}`);
    assert.equal(grd.length, expected, `grid ${label}`);
  }

  // 4) Branch 3: Variable retainer monthly row (28-Dec-26)
  const b3Id = makeSyntheticUuid(18506);
  const vrTag = "[VarRetainer] VarSeries | baseRev:1500 | sendDay:28";
  const b3Job = {
    id: b3Id,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 2,
    sheet_child_row_count: 0,
    customer_name: "Var Co",
    job_name: "Var Retainer Dec",
    project_code: "",
    revenue: 1500,
    direct_costs: 0,
    recharged_expenses: 0,
    job_type: "Retainer",
    start_date: "1-Dec-26",
    end_date: "31-Dec-26",
    raw_scalars: { 30: vrTag },
  };
  const b3Bundle = (grace) => makeBundleFromJobsAndOutgoings({
    confirmedJobs: [b3Job],
    invoicesByJobId: new Map(),
    postMonthEndAlertDays: grace,
  });
  const b3Grid = [
    header,
    mkGridRow({ 0: "Var Co", 1: "Var Retainer Dec", 30: vrTag, 32: 1500, 35: "Retainer", 37: "1-Dec-26", 38: "31-Dec-26" }),
  ];
  const b3Cases = [
    [5, new Date(2027, 0, 2, 12, 0, 0), 0, "branch3 grace=5 day 5"],
    [5, new Date(2027, 0, 3, 12, 0, 0), 1, "branch3 grace=5 day 6"],
    [10, new Date(2027, 0, 7, 12, 0, 0), 0, "branch3 grace=10 day 10"],
    [10, new Date(2027, 0, 8, 12, 0, 0), 1, "branch3 grace=10 day 11"],
    [0, new Date(2026, 11, 29, 12, 0, 0), 1, "branch3 grace=0 day 1"],
  ];
  for (const [grace, now, expected, label] of b3Cases) {
    const ent = await checkRetainerInvoicesFromEntities_(CLIENT_NAME, { relationalBundle: b3Bundle(grace), postMonthEndAlertDays: grace, now });
    const grd = await checkRetainerInvoices_(CLIENT_NAME, SHEET_ID, MASTER_ID, { confirmedData: b3Grid, postMonthEndAlertDays: grace, now }, null);
    assert.equal(ent.length, expected, `entity ${label}`);
    assert.equal(grd.length, expected, `grid ${label}`);
  }

  // 5) checkUninvoicedNewJobs_ vs checkUninvoicedNewJobsFromEntities_ parity with grace=10 at 7 days overdue
  const unjId = makeSyntheticUuid(18507);
  const unjJob = {
    id: unjId,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 2,
    sheet_child_row_count: 1,
    customer_name: "NewRet Co",
    job_name: "Arrears Retainer",
    project_code: "",
    revenue: 2000,
    direct_costs: 0,
    recharged_expenses: 0,
    job_type: "Retainer",
    start_date: "1-Nov-26",
    end_date: "31-Mar-27",
    raw_scalars: {},
  };
  const unjInvs = [
    { id: makeSyntheticUuid(18508), job_id: unjId, row_offset: 1, slot_index: 0, amount: 2000, invoice_ref: "", send_date: "25-Dec-26", status: "" },
  ];
  const unjBundle = makeBundleFromJobsAndOutgoings({
    confirmedJobs: [unjJob],
    invoicesByJobId: new Map([[unjId, unjInvs]]),
    postMonthEndAlertDays: 10,
  });
  const unjGrid = [
    header,
    mkGridRow({ 0: "NewRet Co", 1: "Arrears Retainer", 32: 2000, 35: "Retainer", 37: "1-Nov-26", 38: "31-Mar-27" }),
    mkGridRow({ 0: "NewRet Co", 1: "Arrears Retainer", 41: 2000, 42: "", 43: "25-Dec-26", 45: "" }),
  ];
  const jan1 = new Date(2027, 0, 1, 12, 0, 0);
  assert.equal(checkUninvoicedNewJobsFromEntities_(CLIENT_NAME, { relationalBundle: unjBundle, postMonthEndAlertDays: 10, now: jan1 }).length, 0, "entity uninvoiced_new_job respects grace=10");
  assert.equal((await checkUninvoicedNewJobs_(CLIENT_NAME, SHEET_ID, { confirmedData: unjGrid, postMonthEndAlertDays: 10, now: jan1 })).length, 0, "grid uninvoiced_new_job respects grace=10");
});
