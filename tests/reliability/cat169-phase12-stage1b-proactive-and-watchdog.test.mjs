import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const { SYSTEM_VERSION } = await import("../../config/version.js");
const {
  preloadClientRelationalProactiveBundle,
  runRelationalProactiveChecksForClient,
  buildRelationalSharedDataFromBundle,
  isInvoicePlaceholderActiveFromBundle,
  isExpensePlaceholderActiveFromBundle,
} = await import("../../services/relationalProactiveService.js");
const {
  checkRetainerInvoices_,
  checkCRMWipe_,
  checkCrmSyncBlocked_,
  checkCrmIllegalDataCorrections_,
  checkRevenueMismatch_,
  checkDirectCostsMismatch_,
  checkPipelineConfirmedOverlap_,
  checkRetainerShrinkBlocked_,
  checkUninvoicedNewJobs_,
  checkUninvoicedRevenue_,
  checkJobStructureErrors_,
  checkUnreceivedExpenses_,
  checkAutoLogErrors_,
  checkRetroactiveOutgoingsChanges_,
  checkAutoLogInfiniteLoops_,
  checkStaleUnreconGapExpenses_,
  checkQuarantinedPLCategories_,
  checkPartPaidBalances_,
  checkSalaryForecastInActualMonth_,
} = await import("../../services/proactiveChecks.js");
const {
  reconcileClientPulseAlerts,
} = await import("../../services/relationalAlertsService.js");
const {
  resetPulseAlertsSchemaStatusCache,
} = await import("../../services/pulseAlertsSchemaStatus.js");
const {
  collectAndPersistAlertsBurnInTelemetry,
  ALERTS_BURNIN_TELEMETRY_KEY,
} = await import("../../services/alertsParityWatchdogService.js");
const {
  collectAndPersistSystemIntegrityTelemetry,
  getSystemHealthSummary,
  checkAndNotifySystemHealth,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");
const {
  runParityMonitorWorkerSuite,
} = await import("../../services/dailyAlertsNotifier.js");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import(
  "./fixtures/format-v2-snapshots.mjs"
);

function padRow(len, entries) {
  const row = Array.from({ length: len }, () => "");
  for (const [idx, val] of Object.entries(entries)) {
    row[Number(idx)] = val;
  }
  return row;
}

function makeRichStage1bSeed() {
  const CLIENT_ID = makeSyntheticUuid(1100);
  const CLIENT_NAME = "Stage1B TestCo";
  const JOB_PROJ_ID = makeSyntheticUuid(1101);
  const JOB_NEW_ID = makeSyntheticUuid(1102);
  const JOB_PIPE_ID = makeSyntheticUuid(1103);
  const INV_1 = makeSyntheticUuid(1111);
  const INV_2 = makeSyntheticUuid(1112);
  const INV_3 = makeSyntheticUuid(1113);
  const INV_4 = makeSyntheticUuid(1114);
  const INV_5 = makeSyntheticUuid(1115);
  const EXP_1 = makeSyntheticUuid(1121);
  const EXP_2 = makeSyntheticUuid(1122);
  const EXP_3 = makeSyntheticUuid(1123);
  const EXP_4 = makeSyntheticUuid(1124);
  const OUTG_OVERFLOW = makeSyntheticUuid(1131);
  const EMP_PINNED = makeSyntheticUuid(1141);
  const EMP_OVERFLOW_1 = makeSyntheticUuid(1142);
  const EMP_OVERFLOW_2 = makeSyntheticUuid(1143);

  const seedColsAtoE = Array.from({ length: 250 }, () => ["", ""]);
  seedColsAtoE[244] = ["", "499 - Quantum Compute"];

  return {
    CLIENT_ID,
    CLIENT_NAME,
    JOB_PROJ_ID,
    JOB_NEW_ID,
    JOB_PIPE_ID,
    OUTG_OVERFLOW,
    EMP_PINNED,
    EMP_OVERFLOW_1,
    EMP_OVERFLOW_2,
    supabaseSeed: {
      clients: [
        {
          id: CLIENT_ID,
          client_name: CLIENT_NAME,
          status: "live",
          master_sheet_id: "sb-master-stage1b",
          client_sheet_id: "sb-client-stage1b",
          recon_sheet_id: "sb-recon-stage1b",
          alerts_exec_mode: "shadow",
          metadata: {
            master_mode: "supabase",
            client_mode: "supabase",
            jobs_mode: "relational",
            inputs_mode: "relational",
            phase8_mode: "pure_relational",
            phase9_calc_mode: "pure_relational",
            proactive_exec_mode: "relational",
            comparison_exec_mode: "relational",
            sheet_bridge_mode: "off",
            statusOverride: "live",
            setup_status: "complete",
          },
        },
      ],
      client_setup_state: [{ client_name: CLIENT_NAME, setup_status: "complete" }],
      tenant_key_info: [
        {
          client_id: CLIENT_ID,
          client_name: CLIENT_NAME,
          fy_start_date: "2026-04-01",
          fy_count: 4,
          crm_tool: "HubSpot",
          crm_drives: "Pipeline",
          accounting_tool: "Xero",
          revenue_or_income_mode: "Revenue",
          direct_costs_mode: "Contractors",
          contractor_categories: ["Contractors"],
          passthrough_categories: [],
          accounting_category_mappings: {},
          automation_config: {},
          date_adjustment_rules: { retainerDur: "Raw date rounding" },
          connector_state: {
            script_properties: {
              CRM_SYNC_SWING_BLOCK_JSON: JSON.stringify({
                crmTool: "HubSpot",
                existingCount: 10,
                incomingCount: 20,
                thresholdPct: 25,
                blockedAt: "2026-10-01T10:00:00Z",
              }),
              CRM_ILLEGAL_DATA_CORRECTIONS_JSON: JSON.stringify([
                {
                  projectCode: "PRJ-FIX",
                  rawFingerprint: "fp-1",
                  clientName: "Acme",
                  jobName: "Website",
                  crmTool: "HubSpot",
                  stage: "Pipeline",
                  status: "auto_corrected",
                  confidence: "high",
                  reason: "Adjusted end date",
                  rawValues: { startDate: "2026-01-01", endDate: "2025-12-01" },
                },
              ]),
            },
            pl_comp_meta: {
              seedColsAtoE,
              extraCells: [],
            },
            inv_headers: [],
            inv_app_list_meta: { headerRows: [["", "", "", "", "", "Full"]], rowCount: 1 },
            inv_comp_controls: { headerRows: [], rowCount: 5 },
          },
        },
      ],
      sync_schedules: [
        {
          client_id: CLIENT_ID,
          client_name: CLIENT_NAME,
          automation_enabled: true,
          inv_freq: "15m",
          crm_freq: "15m",
          exp_freq: "15m",
          flags: {},
        },
      ],
      pulse_automation_logs: [
        {
          id: makeSyntheticUuid(1151),
          client_id: CLIENT_ID,
          sort_seq: 1,
          raw_timestamp_cell: null,
          timestamp_display: "2026-10-01 10:00",
          category: "INVOICES",
          summary: "Error: Failed invoice sync",
          details: "Error: Failed invoice sync timeout",
        },
        {
          id: makeSyntheticUuid(1152),
          client_id: CLIENT_ID,
          sort_seq: 2,
          raw_timestamp_cell: null,
          timestamp_display: "2026-10-01 09:00",
          category: "EXPENSES",
          summary: "P&L Outgoings Updated: Software",
          details: "Added £120 in Sep 26",
        },
      ],
      pulse_jobs: [
        {
          id: JOB_PROJ_ID,
          client_id: CLIENT_ID,
          tab_type: "confirmed",
          sort_order: 0,
          sheet_row_num: 2,
          sheet_child_row_count: 1,
          customer_name: "Acme Ltd",
          job_name: "Big Build",
          project_code: "ACME-01",
          revenue: 5000,
          direct_costs: 2000,
          recharged_expenses: 0,
          job_type: "Project",
          start_date: "2026-01-01",
          end_date: "2026-03-31",
          raw_scalars: {},
        },
        {
          id: JOB_NEW_ID,
          client_id: CLIENT_ID,
          tab_type: "confirmed",
          sort_order: 1,
          sheet_row_num: 4,
          sheet_child_row_count: 0,
          customer_name: "Beta Co",
          job_name: "Discovery",
          project_code: "BETA-01",
          revenue: 3000,
          direct_costs: 0,
          recharged_expenses: 0,
          job_type: "Project",
          start_date: "2026-08-01",
          end_date: "2026-12-31",
          raw_scalars: {},
        },
        {
          id: JOB_PIPE_ID,
          client_id: CLIENT_ID,
          tab_type: "pipeline",
          sort_order: 0,
          sheet_row_num: 2,
          sheet_child_row_count: 0,
          customer_name: "Beta Co",
          job_name: "Discovery",
          project_code: "BETA-01",
          revenue: 3000,
          likelihood_pct: 50,
          copied_to_confirmed: "No",
          raw_scalars: {},
        },
      ],
      pulse_job_invoices: [
        { id: INV_1, client_id: CLIENT_ID, job_id: JOB_PROJ_ID, row_offset: 0, slot_index: 0, slot_order: 0, amount: 1000, invoice_ref: "INV-1", send_date: "2026-02-01", days_to_pay: 30, status: "Paid", of_which_recharged: 0 },
        { id: INV_2, client_id: CLIENT_ID, job_id: JOB_PROJ_ID, row_offset: 0, slot_index: 1, slot_order: 1, amount: 1000, invoice_ref: "INV-2", send_date: "2026-02-15", days_to_pay: 30, status: "Paid", of_which_recharged: 0 },
        { id: INV_3, client_id: CLIENT_ID, job_id: JOB_PROJ_ID, row_offset: 0, slot_index: 2, slot_order: 2, amount: 1000, invoice_ref: "INV-3", send_date: "2026-03-01", days_to_pay: 30, status: "Paid", of_which_recharged: 0 },
        { id: INV_4, client_id: CLIENT_ID, job_id: JOB_PROJ_ID, row_offset: 1, slot_index: 0, slot_order: 3, amount: 500, invoice_ref: "INV-4", send_date: "2026-03-15", days_to_pay: 30, status: "Part-paid (balance)", of_which_recharged: 0 },
        { id: INV_5, client_id: CLIENT_ID, job_id: JOB_PROJ_ID, row_offset: 1, slot_index: 1, slot_order: 4, amount: 400, invoice_ref: "PLACE-INV-5", send_date: "2026-03-20", days_to_pay: 30, status: "Unsent", of_which_recharged: 0, is_placeholder: true },
      ],
      pulse_job_expenses: [
        { id: EXP_1, client_id: CLIENT_ID, job_id: JOB_PROJ_ID, row_offset: 0, slot_index: 0, slot_order: 0, description: "Sub 1", amount: 300, received_date: "2026-02-01", status: "Paid", external_app_id: "BILL-1" },
        { id: EXP_2, client_id: CLIENT_ID, job_id: JOB_PROJ_ID, row_offset: 0, slot_index: 1, slot_order: 1, description: "Sub 2", amount: 300, received_date: "2026-02-15", status: "Paid", external_app_id: "BILL-2" },
        { id: EXP_3, client_id: CLIENT_ID, job_id: JOB_PROJ_ID, row_offset: 0, slot_index: 2, slot_order: 2, description: "Sub 3", amount: 300, received_date: "2026-03-01", status: "Paid", external_app_id: "BILL-3" },
        { id: EXP_4, client_id: CLIENT_ID, job_id: JOB_PROJ_ID, row_offset: 1, slot_index: 0, slot_order: 3, description: "Sub 4", amount: 250, received_date: "2026-03-10", status: "Draft", external_app_id: "PLACE-EXP-4", is_placeholder: true },
      ],
      pulse_retainer_periods: [],
      pulse_retainer_series: [],
      pulse_sheet_bridge_layout_map: [],
      pulse_employees: [
        {
          id: EMP_PINNED,
          client_id: CLIENT_ID,
          sheet_row_num: 10,
          employee_name: "Alice Pinned",
          role_title: "Director",
          monthly_ym_overrides: { "2026-09:salary": 5000, "2029-05:salary": 5200 },
          monthly_ym_forecasts: { "2026-09:salary": 5000, "2029-05:salary": 5200 },
          raw_scalars: {},
        },
        {
          id: EMP_OVERFLOW_1,
          client_id: CLIENT_ID,
          sheet_row_num: null,
          employee_name: "Bob Overflow",
          role_title: "Engineer",
          monthly_ym_overrides: {},
          monthly_ym_forecasts: { "2026-09:salary": 3000, "2026-09:er_nic": 300, "2026-09:er_pension": 100 },
          raw_scalars: {},
        },
        {
          id: EMP_OVERFLOW_2,
          client_id: CLIENT_ID,
          sheet_row_num: 58,
          employee_name: "Cara FY4",
          role_title: "Analyst",
          monthly_ym_overrides: {},
          monthly_ym_forecasts: { "2029-05:salary": 4000, "2029-05:er_nic": 400 },
          raw_scalars: {},
        },
      ],
      pulse_outgoing_items: [
        {
          id: OUTG_OVERFLOW,
          client_id: CLIENT_ID,
          sheet_row_num: null,
          section: "contractor",
          name: "Overflow Freelancer",
          raw_scalars: {},
          monthly_amounts: {},
          monthly_ym_amounts: { "2029-05": 1800 },
          cell_notes: {},
          field_notes: {
            "ym:2029-05": "{App ID: UNRECON-GAP-FY4}{Amt: £1000.00}{Status: Unpaid}{Rec date: 01-Feb-29}{Pay date: 28-May-29}{Description: Gap}{App ID: BILL-PP-1}{Amt: £800.00}{Status: Part-paid (balance)}{Rec date: 05-May-29}{Pay date: 28-May-29}",
          },
        },
      ],
      pulse_contractor_entries: [],
      pulse_nb_to_find: [],
      pulse_financial_statements: [],
      accounting_invoices: [],
      accounting_pl_lines: [
        { id: makeSyntheticUuid(1161), client_id: CLIENT_ID, source_tab: "PLFromApp", sheet_row_num: 1, sort_order: 0, account_name: "Operating Expenses", raw_row: ["Operating Expenses"] },
        { id: makeSyntheticUuid(1162), client_id: CLIENT_ID, source_tab: "PLFromApp", sheet_row_num: 420, sort_order: 1, account_name: "499 - Quantum Compute", raw_row: ["499 - Quantum Compute"] },
      ],
      pulse_discrepancies: [],
      pulse_alerts: [],
      alert_memory: [],
      pma_tasks: [],
      system_config: [],
    },
  };
}

test("Cat169.1: SYSTEM_VERSION bumped to >= 2.985", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 2.985);
});

test("Cat169.2: Relational proactive sweep never triggers lazy 2D grid getters", async () => {
  const { CLIENT_ID, CLIENT_NAME, supabaseSeed } = makeRichStage1bSeed();
  resetOfflineHarness({ supabaseSeed, strictSchema: true });

  const ctx = {
    clientId: CLIENT_ID,
    clientName: CLIENT_NAME,
    masterSheetId: "sb-master-stage1b",
    clientSheetId: "sb-client-stage1b",
    masterMode: "supabase",
    clientMode: "supabase",
    jobsMode: "relational",
    phase8Mode: "pure_relational",
    phase9CalcMode: "pure_relational",
    comparisonExecMode: "relational",
    sheetBridgeMode: "off",
  };

  const bundle = await preloadClientRelationalProactiveBundle(ctx);

  const gridAccessLog = [];
  for (const prop of ["confirmedData", "pipelineData", "outgoingsData", "salaryCheckData", "plCompQuarantineRows"]) {
    const orig = Object.getOwnPropertyDescriptor(bundle, prop);
    Object.defineProperty(bundle, prop, {
      enumerable: true,
      configurable: true,
      get() {
        gridAccessLog.push(prop);
        return orig.get.call(this);
      },
    });
  }

  const out = await runRelationalProactiveChecksForClient(ctx, {
    hasCRM: true,
    hasInvoice: true,
    hasExpense: true,
    gasLocks: { invoice: {}, expense: {}, crm: {} },
    bundle,
    sheets: null,
  });

  // Also test placeholder liveness helpers on the same bundle
  assert.equal(
    isInvoicePlaceholderActiveFromBundle(
      "[Confirmed] Stale Invoice - Row 2, Acme Ltd | Big Build (Project), Slot 5: placeholder",
      bundle
    ),
    true
  );
  assert.equal(
    isExpensePlaceholderActiveFromBundle(
      "[Confirmed] Stale Expense - Row 2, Acme Ltd | Big Build (Project), Slot 4: placeholder",
      bundle
    ),
    true
  );

  assert.deepEqual(
    gridAccessLog,
    [],
    `Pure-entity proactive sweep must NEVER access lazy 2D grid getters (accessed: ${gridAccessLog.join(", ")})`
  );
  assert.ok(out.allAlerts.length > 0, "Should emit proactive alerts from pure entities");
});

test("Cat169.3: Uncapped entity coverage lifts 50-emp, 36m, 350-Outgoings, 50-PLComp, 350-PLFromApp & 3-slot caps and deduplicates uncappedExtras", async () => {
  const { CLIENT_ID, CLIENT_NAME, EMP_OVERFLOW_1, EMP_OVERFLOW_2, OUTG_OVERFLOW, supabaseSeed } =
    makeRichStage1bSeed();
  const harness = resetOfflineHarness({ supabaseSeed, strictSchema: true });
  resetPulseAlertsSchemaStatusCache();

  const ctx = {
    clientId: CLIENT_ID,
    clientName: CLIENT_NAME,
    masterSheetId: "sb-master-stage1b",
    clientSheetId: "", // Verify empty clientSheetId does NOT suppress checkPartPaidBalances_
    masterMode: "supabase",
    clientMode: "supabase",
    jobsMode: "relational",
    phase8Mode: "pure_relational",
    phase9CalcMode: "pure_relational",
    comparisonExecMode: "relational",
    sheetBridgeMode: "off",
  };

  const bundle = await preloadClientRelationalProactiveBundle(ctx);
  const sharedData = buildRelationalSharedDataFromBundle(bundle, { invoice: {}, expense: {}, crm: {} });
  sharedData.now = new Date("2026-10-20T12:00:00Z");

  // 1. Overflow employee in Sep 26 (>50 employees, sheet_row_num = null)
  const salAlerts2026 = await checkSalaryForecastInActualMonth_(
    CLIENT_NAME,
    "",
    ctx.masterSheetId,
    sharedData,
    null
  );
  assert.ok(
    salAlerts2026.some((a) => a.employeeUuid === EMP_OVERFLOW_1 && a.monthKey === "2026-09"),
    "Overflow employee (sheet_row_num = null) flagged in 2026-09"
  );

  // 2. FY4 month (2029-05) beyond 36-month cap: Employee row 58 + Outgoings overflow item (stale gap + part-paid)
  sharedData.now = new Date("2029-06-20T12:00:00Z");
  const salAlerts2029 = await checkSalaryForecastInActualMonth_(
    CLIENT_NAME,
    "",
    ctx.masterSheetId,
    sharedData,
    null
  );
  assert.ok(
    salAlerts2029.some((a) => a.employeeUuid === EMP_OVERFLOW_2 && a.monthKey === "2029-05"),
    "FY4 overflow employee (row 58) flagged in 2029-05"
  );

  const staleGapAlerts = await checkStaleUnreconGapExpenses_(CLIENT_NAME, "", sharedData, null);
  assert.ok(
    staleGapAlerts.some((a) => a.outgoingItemUuid === OUTG_OVERFLOW && a.periodYm === "2029-05"),
    "Overflow Outgoings item UNRECON-GAP in FY4 flagged"
  );

  const partPaidAlerts = await checkPartPaidBalances_(CLIENT_NAME, "", ctx.masterSheetId, sharedData, null);
  assert.ok(
    partPaidAlerts.some((a) => a.itemType === "invoice" && a.rawRef === "INV-4"),
    "Part-paid invoice in child row (slot 4) flagged even with empty clientSheetId"
  );
  assert.ok(
    partPaidAlerts.some((a) => a.itemType === "expense" && a.outgoingItemUuid === OUTG_OVERFLOW && a.periodYm === "2029-05"),
    "Part-paid expense in overflow Outgoings item FY4 flagged even with empty clientSheetId"
  );

  // 3. Job with 5 invoices & 4 expenses includes ALL items beyond 3-slot cap
  const revAlerts = await checkRevenueMismatch_(CLIENT_NAME, "", sharedData);
  const projRev = revAlerts.find((a) => a.projectCode === "ACME-01");
  assert.ok(projRev, "Revenue mismatch detected on 5-invoice job");
  assert.equal(projRev.totalInvoiced, "3900.00", "Sums ALL 5 invoices (1000+1000+1000+500+400)");

  const uninvRevAlerts = await checkUninvoicedRevenue_(CLIENT_NAME, "", sharedData);
  const projUninv = uninvRevAlerts.find((a) => a.projectCode === "ACME-01");
  assert.ok(projUninv, "Uninvoiced revenue detected on 5-invoice job");
  assert.equal(projUninv.totalInvoiced, "3500.00", "Real Sent/Paid/Part-paid sum across all 5 invoices (excl PLACE-INV-5)");

  const dcAlerts = await checkDirectCostsMismatch_(CLIENT_NAME, "", sharedData);
  const projDc = dcAlerts.find((a) => a.projectCode === "ACME-01");
  assert.ok(projDc, "Direct costs mismatch detected on 4-expense job");
  assert.equal(projDc.totalExpenses, "1150.00", "Sums ALL 4 expenses (300+300+300+250)");

  const unrecAlerts = await checkUnreceivedExpenses_(CLIENT_NAME, "", sharedData);
  const projUnrec = unrecAlerts.find((a) => a.projectCode === "ACME-01");
  assert.ok(projUnrec, "Unreceived expenses detected on 4-expense job");
  assert.equal(projUnrec.unreceivedAmount, "1100.00", "2000 budget - 900 real received (excl PLACE-EXP-4)");

  // 4. Quarantined P&L category at row 245 (>229) + PLFromApp line at row 420 (>350)
  const qAlerts = await checkQuarantinedPLCategories_(CLIENT_NAME, ctx.masterSheetId, sharedData, null);
  const qHit = qAlerts.find((a) => a.categoryName === "499 - Quantum Compute");
  assert.ok(qHit, "Quarantined category beyond row 229 flagged");
  assert.equal(qHit.quarantineRow, 245);
  assert.equal(qHit.suggestedClassification, "non_delivery_expense", "Matched PLFromApp row 420 under Operating Expenses");

  // 5. Reconcile deduplicates uncappedExtras when checkSalaryForecastInActualMonth_ already emitted EMP_OVERFLOW_1
  const recRes = await reconcileClientPulseAlerts(harness.supabase, {
    clientId: CLIENT_ID,
    clientName: CLIENT_NAME,
    sweepItems: [
      {
        clientName: CLIENT_NAME,
        alertType: "salary_forecast_in_actual_month",
        category: "proactive",
        alerts: salAlerts2026.filter((a) => a.monthKey === "2026-09"),
      },
    ],
    includeUncappedAdditions: true,
    nowIso: "2026-10-20T12:00:00Z",
  });
  assert.equal(recRes.skipped, false);
  const savedAlerts = harness.supabase.__getRows("pulse_alerts");
  const bobRows = savedAlerts.filter((r) => r.employee_id === EMP_OVERFLOW_1);
  assert.equal(bobRows.length, 1, "Overflow employee must not be duplicated between sweepItems and uncappedExtras");
});

test("Cat169.4: Verbatim alert parity between pure-entity and legacy 2D-grid evaluators on in-cap fixtures", async () => {
  const { CLIENT_ID, CLIENT_NAME, supabaseSeed } = makeRichStage1bSeed();
  resetOfflineHarness({ supabaseSeed, strictSchema: true });

  const confHeader = padRow(96, { 0: "Client", 1: "Job name", 2: "Project code", 32: "Revenue", 33: "Direct costs", 35: "Job type", 37: "Start", 38: "End" });
  const confRow = padRow(96, {
    0: "Beta Co",
    1: "Discovery",
    2: "BETA-01",
    32: 3000,
    35: "Project",
    37: "2026-08-01",
    38: "2026-12-31",
  });
  const pipeHeader = padRow(108, { 0: "Client", 1: "Job name", 2: "Project code", 39: "Likelihood", 107: "Copied to confirmed?" });
  const pipeRow = padRow(108, { 0: "Beta Co", 1: "Discovery", 2: "BETA-01", 39: 50, 107: "No" });
  const fixedNow = new Date("2026-10-20T12:00:00Z");

  const ctx = {
    clientId: CLIENT_ID,
    clientName: CLIENT_NAME,
    masterSheetId: "sb-master-stage1b",
    clientSheetId: "sb-client-stage1b",
    masterMode: "supabase",
    clientMode: "supabase",
    jobsMode: "relational",
    phase8Mode: "pure_relational",
    phase9CalcMode: "pure_relational",
    comparisonExecMode: "relational",
    sheetBridgeMode: "off",
  };
  const bundle = await preloadClientRelationalProactiveBundle(ctx);
  const relShared = buildRelationalSharedDataFromBundle(bundle, { invoice: {}, expense: {}, crm: {} });
  relShared.now = fixedNow;

  const legShared = {
    confirmedData: [confHeader, confRow],
    confirmedDataWide: [confHeader, confRow],
    pipelineData: [pipeHeader, pipeRow],
    autoLogData: bundle.masterMeta.autoLog,
    scriptProperties: bundle.masterMeta.scriptProperties,
    crmMode: bundle.masterMeta.crmMode,
    gasLocks: { invoice: {}, expense: {}, crm: {} },
    now: fixedNow,
  };

  // Pipeline overlap parity
  const relOv = await checkPipelineConfirmedOverlap_(CLIENT_NAME, ctx.clientSheetId, relShared);
  const legOv = await checkPipelineConfirmedOverlap_(CLIENT_NAME, ctx.clientSheetId, legShared);
  assert.equal(relOv.length, 1);
  assert.equal(legOv.length, 1);
  assert.equal(relOv[0].heading, legOv[0].heading);
  assert.equal(relOv[0].detail, legOv[0].detail);

  // AutoLog error parity
  const relErr = await checkAutoLogErrors_(CLIENT_NAME, ctx.masterSheetId, relShared);
  const legErr = await checkAutoLogErrors_(CLIENT_NAME, ctx.masterSheetId, legShared);
  assert.equal(relErr.length, legErr.length);
  assert.equal(relErr[0].alertKey, legErr[0].alertKey);

  // Retroactive outgoings parity
  const relRetro = await checkRetroactiveOutgoingsChanges_(CLIENT_NAME, ctx.masterSheetId, relShared);
  const legRetro = await checkRetroactiveOutgoingsChanges_(CLIENT_NAME, ctx.masterSheetId, legShared);
  assert.equal(relRetro.length, legRetro.length);
  assert.equal(relRetro[0].alertKey, legRetro[0].alertKey);

  // CRM sync blocked & illegal corrections parity
  const relBlk = await checkCrmSyncBlocked_(CLIENT_NAME, ctx.masterSheetId, relShared);
  const legBlk = await checkCrmSyncBlocked_(CLIENT_NAME, ctx.masterSheetId, legShared);
  assert.deepEqual(relBlk, legBlk);

  const relCorr = await checkCrmIllegalDataCorrections_(CLIENT_NAME, ctx.masterSheetId, relShared);
  const legCorr = await checkCrmIllegalDataCorrections_(CLIENT_NAME, ctx.masterSheetId, legShared);
  assert.deepEqual(relCorr, legCorr);

  // Empty-result parity on checks without triggers
  assert.deepEqual(await checkCRMWipe_(CLIENT_NAME, ctx.masterSheetId, relShared), []);
  assert.deepEqual(await checkRetainerShrinkBlocked_(CLIENT_NAME, ctx.masterSheetId, relShared), []);
  assert.deepEqual(await checkAutoLogInfiniteLoops_(CLIENT_NAME, ctx.masterSheetId, relShared), []);
  assert.deepEqual(await checkRetainerInvoices_(CLIENT_NAME, ctx.clientSheetId, ctx.masterSheetId, relShared, null), []);
  assert.deepEqual(await checkJobStructureErrors_(CLIENT_NAME, ctx.clientSheetId, relShared), []);

  // Uninvoiced new job check
  const relNew = await checkUninvoicedNewJobs_(CLIENT_NAME, ctx.clientSheetId, relShared);
  assert.ok(relNew.some((a) => a.projectCode === "BETA-01"));
});

test("Cat169.5: System health watchdog, retention check, pulse_alerts integrity, burn-in metadata & parity worker suite", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const cId = fixture.clientId;
  const cName = fixture.clientName;
  const staleIso = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  const freshIso = new Date().toISOString();

  let harness = resetOfflineHarness({
    supabaseSeed: {
      ...fixture.tables,
      clients: [
        {
          ...fixture.tables.clients[0],
          alerts_exec_mode: "shadow",
        },
      ],
      pulse_alerts: [
        {
          id: makeSyntheticUuid(1171),
          client_id: cId,
          client_name: cName,
          category: "proactive",
          alert_type: "revenue_mismatch",
          subject_key: "orphan-job-key",
          condition_hash: "cond-1",
          status: "snoozed",
          snoozed_until: staleIso,
          job_id: makeSyntheticUuid(1172),
          last_rechecked_at: staleIso,
          payload: {},
          history: [],
        },
      ],
      alert_memory: [],
      pma_tasks: [],
      system_config: [
        {
          key: "supabase_cron_clock",
          value: { lastWebhookReceivedAt: freshIso },
        },
        {
          key: "daily_log_retention_state",
          value: { lastRunAt: staleIso },
        },
        {
          key: "system_watchdog_sweep_telemetry",
          value: { lastRunAt: freshIso, lastRunClientsChecked: 1, lastRunExpectedClients: 1, lastRunErrorsCount: 0 },
        },
      ],
    },
    strictSchema: true,
  });
  resetPulseAlertsSchemaStatusCache();
  invalidateSystemHealthCache();

  // 1. Collect integrity telemetry — should flag orphan FK + overdue snoozed alert on pulse_alerts
  const integrity = await collectAndPersistSystemIntegrityTelemetry({ sb: harness.supabase });
  assert.ok(Array.isArray(integrity.pulseAlertsIntegrityIssues));
  assert.equal(integrity.pulseAlertsIntegrityIssues.length, 1);
  assert.equal(integrity.pulseAlertsIntegrityIssues[0].orphanFkCount, 1);
  assert.equal(integrity.pulseAlertsIntegrityIssues[0].overdueSnoozedCount, 1);
  assert.equal(integrity.pulseAlertsIntegrityIssues[0].overduePendingCount, 0);

  // 1b. Quiet unchanged active alert with old last_rechecked_at and valid/null FKs must NOT false-positive
  const quietHarness = resetOfflineHarness({
    supabaseSeed: {
      ...fixture.tables,
      clients: [
        {
          ...fixture.tables.clients[0],
          alerts_exec_mode: "shadow",
        },
      ],
      pulse_alerts: [
        {
          id: makeSyntheticUuid(1173),
          client_id: cId,
          client_name: cName,
          category: "proactive",
          alert_type: "revenue_mismatch",
          subject_key: "quiet-steady-state-key",
          condition_hash: "cond-quiet",
          status: "active",
          job_id: null,
          last_rechecked_at: staleIso,
          payload: {},
          history: [],
        },
      ],
      alert_memory: [],
      pma_tasks: [],
      system_config: [
        {
          key: "supabase_cron_clock",
          value: { lastWebhookReceivedAt: freshIso },
        },
        {
          key: "daily_log_retention_state",
          value: { lastRunAt: staleIso },
        },
        {
          key: "system_watchdog_sweep_telemetry",
          value: { lastRunAt: freshIso, lastRunClientsChecked: 1, lastRunExpectedClients: 1, lastRunErrorsCount: 0 },
        },
      ],
    },
    strictSchema: true,
  });
  resetPulseAlertsSchemaStatusCache();
  const quietIntegrity = await collectAndPersistSystemIntegrityTelemetry({ sb: quietHarness.supabase });
  assert.deepEqual(
    quietIntegrity.pulseAlertsIntegrityIssues,
    [],
    "Quiet unchanged active alerts with stale last_rechecked_at must not trigger false-positive watchdog issues"
  );

  // Restore primary harness state for summary + email + burn-in checks
  harness = resetOfflineHarness({
    supabaseSeed: {
      ...fixture.tables,
      clients: [
        {
          ...fixture.tables.clients[0],
          alerts_exec_mode: "shadow",
        },
      ],
      pulse_alerts: [
        {
          id: makeSyntheticUuid(1171),
          client_id: cId,
          client_name: cName,
          category: "proactive",
          alert_type: "revenue_mismatch",
          subject_key: "orphan-job-key",
          condition_hash: "cond-1",
          status: "snoozed",
          snoozed_until: staleIso,
          job_id: makeSyntheticUuid(1172),
          last_rechecked_at: staleIso,
          payload: {},
          history: [],
        },
      ],
      alert_memory: [],
      pma_tasks: [],
      system_config: [
        {
          key: "supabase_cron_clock",
          value: { lastWebhookReceivedAt: freshIso },
        },
        {
          key: "daily_log_retention_state",
          value: { lastRunAt: staleIso },
        },
        {
          key: "system_watchdog_sweep_telemetry",
          value: { lastRunAt: freshIso, lastRunClientsChecked: 1, lastRunExpectedClients: 1, lastRunErrorsCount: 0 },
        },
      ],
    },
    strictSchema: true,
  });
  resetPulseAlertsSchemaStatusCache();
  invalidateSystemHealthCache();
  await collectAndPersistSystemIntegrityTelemetry({ sb: harness.supabase });

  // 2. getSystemHealthSummary should surface all 3 new health gates
  const summary = await getSystemHealthSummary({ bypassCache: true, sb: harness.supabase });
  const ids = new Set(summary.issues.map((i) => i.id));
  assert.ok(ids.has("daily_jobs_health"), "Flags overdue daily_log_retention_state (>36h)");
  assert.ok(ids.has("alerts_shadow_monitor_stale"), "Flags missing pulse_alerts_burnin_telemetry when shadow clients active");
  assert.ok(ids.has("pulse_alerts_integrity"), "Flags orphan FK and overdue snoozed alert on pulse_alerts");

  // 3. Dry-run watchdog email includes /pma link and sentence-case title
  const notifyRes = await checkAndNotifySystemHealth({ dryRunEmail: true, persistState: false });
  assert.ok(notifyRes.emailHtml.includes("/pma"));
  assert.ok(notifyRes.emailHtml.includes("Relational alerts integrity or sweep freshness issue detected"));

  // 4. Burn-in telemetry persists schemaStatus, uncappedAdditionsTotal, and systemVersion
  const burnIn = await collectAndPersistAlertsBurnInTelemetry({
    triggerSource: "test",
    supabase: harness.supabase,
    dryRunEmail: true,
  });
  assert.equal(burnIn.systemVersion, SYSTEM_VERSION);
  assert.equal(burnIn.schemaStatus?.alertsTableReady, true);
  assert.equal(typeof burnIn.uncappedAdditionsTotal, "number");
  const persistedBurnIn = harness.supabase
    .__getRows("system_config")
    .find((r) => r.key === ALERTS_BURNIN_TELEMETRY_KEY)?.value;
  assert.equal(persistedBurnIn?.systemVersion, SYSTEM_VERSION);
  assert.equal(persistedBurnIn?.schemaStatus?.alertsTableReady, true);

  // 5. Parity monitor worker suite runs "Relational alerts" cleanly when pulseAlertsReady is true
  const workerRes = await runParityMonitorWorkerSuite({
    suiteGroup: "relational_and_master",
    phaseFlags: { pulseAlertsReady: true },
  });
  assert.ok(Array.isArray(workerRes?.reports?.alertsParityRep?.results));
  assert.equal(workerRes.reports.alertsParityRep.results.length, 1);
});
