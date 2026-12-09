import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeSyntheticUuid, makeClientRowRecord } from "./fixtures/format-v2-snapshots.mjs";

const {
  SEQUENCE_LOCK_WATCHDOG_MAX_AGE_MS,
  findStuckSequenceLocks_,
  evaluateBridgeCapacityOverflow_,
  compareStage5SeriesParity_,
  collectAndPersistSystemIntegrityTelemetry,
  getSystemHealthSummary,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");

const appRoot = path.resolve(process.cwd());

test("Cat49.1: findStuckSequenceLocks_ & getSystemHealthSummary detect stuck sequence_locks (>35m) while excluding fresh/test/paused clients", async () => {
  const now = Date.parse("2026-12-09T06:00:00.000Z");
  const stuckIso = new Date(now - (SEQUENCE_LOCK_WATCHDOG_MAX_AGE_MS + 10 * 60 * 1000)).toISOString();
  const freshIso = new Date(now - 5 * 60 * 1000).toISOString();
  const liveClientNames = new Set(["acme ltd", "beta ltd", "paused co"]);

  const stuck = findStuckSequenceLocks_({
    now,
    liveClientNames,
    schedules: [
      {
        client_name: "Acme Ltd",
        automation_enabled: true,
        flags: {
          sequence_locks: {
            invoice: { locked: true, locked_at: stuckIso },
            crm: { locked: true, locked_at: freshIso },
            expense: { locked: false, locked_at: stuckIso },
          },
        },
      },
      {
        client_name: "Beta Ltd",
        automation_enabled: true,
        flags: {
          sequence_locks: {
            outgoings: { locked: true, locked_at: "not-a-valid-ts" },
          },
        },
      },
      {
        client_name: "Paused Co",
        automation_enabled: false,
        flags: {
          sequence_locks: { invoice: { locked: true, locked_at: stuckIso } },
        },
      },
      {
        client_name: "APPTEST",
        automation_enabled: true,
        flags: {
          sequence_locks: { invoice: { locked: true, locked_at: stuckIso } },
        },
      },
    ],
  });

  assert.equal(stuck.length, 2);
  assert.deepEqual(
    stuck.map((s) => ({ clientName: s.clientName, domain: s.domain })),
    [
      { clientName: "Acme Ltd", domain: "invoice" },
      { clientName: "Beta Ltd", domain: "outgoings" },
    ]
  );

  const clientId = makeSyntheticUuid(49101);
  const realStuckIso = new Date(Date.now() - (SEQUENCE_LOCK_WATCHDOG_MAX_AGE_MS + 12 * 60 * 1000)).toISOString();
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName: "Acme Lock Tenant",
          clientSheetId: "sb-acme-lock",
          masterSheetId: "sb-master-lock",
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      client_setup_state: [{ client_name: "Acme Lock Tenant", setup_status: "live" }],
      sync_schedules: [
        {
          id: makeSyntheticUuid(49102),
          client_id: clientId,
          client_name: "Acme Lock Tenant",
          automation_enabled: true,
          flags: {
            sequence_locks: {
              crm: { locked: true, locked_at: realStuckIso },
            },
          },
        },
      ],
      system_config: [
        { key: "system_integrity_telemetry", value: { checkedAt: new Date().toISOString() } },
      ],
    },
  });
  invalidateSystemHealthCache();

  const summary = await getSystemHealthSummary({ bypassCache: true });
  const issue = summary.issues.find((i) => i.id === "stuck_sequence_locks");
  assert.ok(issue, "Expected stuck_sequence_locks issue in getSystemHealthSummary");
  assert.equal(issue.severity, "critical");
  assert.equal(issue.immediateEmail, true);
  assert.match(issue.detail, /Acme Lock Tenant \(crm:/);
});

test("Cat49.2: evaluateBridgeCapacityOverflow_ gates strictly on bridgeMode='live', real Client Sheet, and non-test tenant", () => {
  // Bridge off -> null even with unpinned entities
  assert.equal(
    evaluateBridgeCapacityOverflow_({
      clientName: "Pure App Co",
      bridgeMode: "off",
      hasRealClientSheet: false,
      unpinnedJobs: 10,
      overflowEmployees: 5,
    }),
    null
  );

  // APPTEST -> excluded
  assert.equal(
    evaluateBridgeCapacityOverflow_({
      clientName: "APPTEST",
      bridgeMode: "live",
      hasRealClientSheet: true,
      unpinnedJobs: 3,
    }),
    null
  );

  // Live bridged at exact cap (0 overflow / 0 unpinned) -> null
  assert.equal(
    evaluateBridgeCapacityOverflow_({
      clientName: "At Cap Co",
      bridgeMode: "live",
      hasRealClientSheet: true,
      unpinnedJobs: 0,
      overflowEmployees: 0,
      overflowContractors: 0,
      overflowExpenses: 0,
      overflowNonOpIn: 0,
      overflowNonOpEx: 0,
    }),
    null
  );

  // Live bridged with overflow/unpinned items -> warning payload
  const overflow = evaluateBridgeCapacityOverflow_({
    clientName: "Overflow Co",
    bridgeMode: "live",
    hasRealClientSheet: true,
    unpinnedJobs: 2,
    overflowEmployees: 4,
    overflowExpenses: 3,
  });
  assert.deepEqual(overflow, {
    clientName: "Overflow Co",
    reasons: ["unpinnedJobs=2", "employees>50 (4)", "expenses>99 (3)"],
    totalOverflowItems: 9,
  });
});

test("Cat49.3: compareStage5SeriesParity_ returns null on matching values and pinpoints drift", () => {
  const yms = ["2025-07", "2025-08", "2025-09"];
  const cash76Row = { row_index: 76, monthly_values: [1000, 2000, 3000] };
  const msCash76Rows = [
    { period_ym: "2025-07", numeric_value: 1000 },
    { period_ym: "2025-08", numeric_value: 2000 },
    { period_ym: "2025-09", numeric_value: 3000 },
  ];
  const dashStmtRows = [
    { row_index: 12, fy1_months: [500, 600, 700], fy2_months: [], fy3_months: [] },
    { row_index: 40, fy1_months: [100, 200, 300], fy2_months: [], fy3_months: [] },
  ];
  const msDashRows = [
    { row_index: 12, period_ym: "2025-07", numeric_value: 500 },
    { row_index: 12, period_ym: "2025-08", numeric_value: 600 },
    { row_index: 12, period_ym: "2025-09", numeric_value: 700 },
    { row_index: 40, period_ym: "2025-07", numeric_value: 100 },
    { row_index: 40, period_ym: "2025-08", numeric_value: 200 },
    { row_index: 40, period_ym: "2025-09", numeric_value: 300 },
  ];

  assert.equal(
    compareStage5SeriesParity_({
      clientName: "Match Co",
      yms,
      cash76Row,
      msCash76Rows,
      dashStmtRows,
      msDashRows,
    }),
    null
  );

  const drifted = compareStage5SeriesParity_({
    clientName: "Drift Co",
    yms,
    cash76Row,
    msCash76Rows: [
      { period_ym: "2025-07", numeric_value: 1000 },
      { period_ym: "2025-08", numeric_value: 1750 }, // 250 diff
      { period_ym: "2025-09", numeric_value: 3000 },
    ],
    dashStmtRows,
    msDashRows: [
      ...msDashRows.slice(0, 5),
      { row_index: 40, period_ym: "2025-09", numeric_value: 350 }, // 50 diff
    ],
  });

  assert.deepEqual(drifted, {
    clientName: "Drift Co",
    diffCount: 2,
    maxDiff: 250,
    firstDiff: "Cash!R76@2025-08 stmt=2000 ms=1750",
  });
});

test("Cat49.4: collectAndPersistSystemIntegrityTelemetry & getSystemHealthSummary detect Stage 5 DAG/series, Stage 3/4 errors, missing external CRM & Bridge overflow", async () => {
  const staleDagId = makeSyntheticUuid(49401);
  const healthyId = makeSyntheticUuid(49402);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const oldIso = new Date(nowMs - 3 * 3600 * 1000).toISOString();

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId: staleDagId,
          clientName: "Stage11 Drift Co",
          clientSheetId: "1LiveSheetIdForCapacityCheck1234567890",
          masterSheetId: "sb-master-s11",
          modes: { sheet_bridge_mode: "live" },
        }),
        makeClientRowRecord({
          clientId: healthyId,
          clientName: "Stage11 Clean Co",
          clientSheetId: "sb-client-clean",
          masterSheetId: "sb-master-clean",
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      client_setup_state: [
        { client_name: "Stage11 Drift Co", setup_status: "live" },
        { client_name: "Stage11 Clean Co", setup_status: "live" },
      ],
      tenant_key_info: [
        {
          client_id: staleDagId,
          fy_start_date: 45839, // 2025-07-01 -> first month 2025-07
          sheet_fy_start_date: 45839,
          crm_tool: "Excel",
        },
        {
          client_id: healthyId,
          fy_start_date: 45839,
          sheet_fy_start_date: 45839,
          crm_tool: "None",
        },
      ],
      pulse_discrepancies: [
        { id: makeSyntheticUuid(49410), client_id: staleDagId, domain: "inv", side: "meta" },
        { id: makeSyntheticUuid(49411), client_id: healthyId, domain: "inv", side: "meta" },
      ],
      pulse_jobs: [
        {
          id: makeSyntheticUuid(49412),
          client_id: staleDagId,
          tab_type: "confirmed",
          sheet_row_num: null, // Unpinned non-blank job on live bridged client!
          customer_name: "ACME",
          job_name: "Unpinned Job",
          revenue: 5000,
        },
        {
          id: makeSyntheticUuid(49413),
          client_id: healthyId,
          tab_type: "confirmed",
          sheet_row_num: null, // Bridge off -> allowed without overflow warning
          customer_name: "Clean",
          job_name: "Unpinned Allowed",
          revenue: 2000,
        },
      ],
      pulse_employees: [],
      pulse_outgoing_items: [],
      pulse_budget_items: [],
      pulse_financial_statements: [
        {
          id: makeSyntheticUuid(49420),
          client_id: staleDagId,
          statement_type: "dashboard",
          row_index: 12,
          fy1_months: [1000],
          fy2_months: [],
          fy3_months: [],
          updated_at: nowIso,
        },
        {
          id: makeSyntheticUuid(49421),
          client_id: staleDagId,
          statement_type: "performance",
          row_index: 5,
          fy1_months: [1000],
          fy2_months: [],
          fy3_months: [],
          updated_at: nowIso,
        },
        {
          id: makeSyntheticUuid(49422),
          client_id: healthyId,
          statement_type: "dashboard",
          row_index: 12,
          fy1_months: [250],
          fy2_months: [],
          fy3_months: [],
          updated_at: nowIso,
        },
        {
          id: makeSyntheticUuid(49423),
          client_id: healthyId,
          statement_type: "performance",
          row_index: 5,
          fy1_months: [250],
          fy2_months: [],
          fy3_months: [],
          updated_at: nowIso,
        },
      ],
      pulse_cashflow_lines: [
        { id: makeSyntheticUuid(49424), client_id: staleDagId, row_index: 76, monthly_values: [500] },
        { id: makeSyntheticUuid(49425), client_id: healthyId, row_index: 76, monthly_values: [999] },
      ],
      pulse_vat_schedules: [
        { id: makeSyntheticUuid(49426), client_id: staleDagId, row_index: 4, fy1_months: [0], fy2_months: [], fy3_months: [] },
        { id: makeSyntheticUuid(49427), client_id: healthyId, row_index: 4, fy1_months: [0], fy2_months: [], fy3_months: [] },
      ],
      pulse_calc_dag_states: [
        {
          id: makeSyntheticUuid(49430),
          client_id: staleDagId,
          scenario_id: "base",
          fy_start_date: "2025-07-01",
          fy_count: 3,
          computed_at: oldIso, // Lags statements by 3 hours!
          updated_at: oldIso,
        },
        {
          id: makeSyntheticUuid(49431),
          client_id: healthyId,
          scenario_id: "base",
          fy_start_date: "2025-07-01",
          fy_count: 3,
          computed_at: nowIso,
          updated_at: nowIso,
        },
      ],
      pulse_metric_series: [
        // Stale client: only dashboard (missing performance, cashflow, vat) + #REF! + drifted R12 value (800 vs 1000)
        {
          id: makeSyntheticUuid(49440),
          client_id: staleDagId,
          scenario_id: "base",
          statement_scope: "dashboard",
          metric_key: "R12",
          row_index: 12,
          period_ym: "2025-07",
          numeric_value: 800,
          text_value: "#REF!",
        },
        // Healthy client: all 4 core scopes populated + matching R12 & R76 values
        {
          id: makeSyntheticUuid(49441),
          client_id: healthyId,
          scenario_id: "base",
          statement_scope: "dashboard",
          metric_key: "R12",
          row_index: 12,
          period_ym: "2025-07",
          numeric_value: 250,
          text_value: null,
        },
        {
          id: makeSyntheticUuid(49442),
          client_id: healthyId,
          scenario_id: "base",
          statement_scope: "performance",
          metric_key: "R5",
          row_index: 5,
          period_ym: "2025-07",
          numeric_value: 250,
          text_value: null,
        },
        {
          id: makeSyntheticUuid(49443),
          client_id: healthyId,
          scenario_id: "base",
          statement_scope: "cashflow",
          metric_key: "R76",
          row_index: 76,
          period_ym: "2025-07",
          numeric_value: 999,
          text_value: null,
        },
        {
          id: makeSyntheticUuid(49444),
          client_id: healthyId,
          scenario_id: "base",
          statement_scope: "vat",
          metric_key: "R4",
          row_index: 4,
          period_ym: "2025-07",
          numeric_value: 0,
          text_value: null,
        },
      ],
      pulse_job_period_recognitions: [
        // Only seeded for healthyId; staleDagId has an active job without recognitions!
        {
          id: makeSyntheticUuid(49450),
          client_id: healthyId,
          job_id: makeSyntheticUuid(49413),
          scenario_id: "base",
          period_ym: "2025-07",
        },
      ],
      pulse_outgoing_period_transactions: [
        {
          id: makeSyntheticUuid(49451),
          client_id: staleDagId,
          period_ym: "2025-07",
          category: "#ERROR!",
          supplier_desc: "Broken formula",
        },
      ],
      pulse_pl_adjustments: [
        {
          // amount=0 legacy IMPORTRANGE artifact on healthyId -> must be ignored!
          id: makeSyntheticUuid(49452),
          client_id: healthyId,
          month_key: "2507",
          account_name: "#REF! (Please use a desktop web browser)",
          amount: 0,
        },
        {
          // Non-zero error on staleDagId -> must be flagged!
          id: makeSyntheticUuid(49453),
          client_id: staleDagId,
          month_key: "2507",
          account_name: "#VALUE!",
          amount: 120.5,
        },
      ],
      pulse_external_crm_rows: [], // Excel CRM client has 0 rows -> flagged as unhydrated_external_crm_rows
    },
  });
  invalidateSystemHealthCache();

  const telemetry = await collectAndPersistSystemIntegrityTelemetry({ sb: supabase });

  // Healthy client must produce ZERO issues in any Stage 5 / Bridge / formula error bucket
  assert.equal(telemetry.stage5HealthIssues.some((s) => s.clientName === "Stage11 Clean Co"), false);
  assert.equal(telemetry.bridgeCapacityOverflowClients.some((b) => b.clientName === "Stage11 Clean Co"), false);
  assert.equal(telemetry.criticalErrorClients.some((e) => e.clientName === "Stage11 Clean Co"), false);

  // Stale/Drifted client must trigger all Stage 3/4/5 & Bridge overflow signals
  const driftStage5Kinds = new Set(
    telemetry.stage5HealthIssues.filter((s) => s.clientName === "Stage11 Drift Co").map((s) => s.kind)
  );
  assert.equal(driftStage5Kinds.has("stale_calc_dag_state"), true);
  assert.equal(driftStage5Kinds.has("missing_metric_series_scope"), true);
  assert.equal(driftStage5Kinds.has("missing_job_recognitions"), true);
  assert.equal(driftStage5Kinds.has("metric_series_statement_drift"), true);

  assert.equal(
    telemetry.wipedFormulaIssues.some(
      (w) => w.clientName === "Stage11 Drift Co" && w.kind === "unhydrated_external_crm_rows"
    ),
    true
  );

  const driftCrit = telemetry.criticalErrorClients.find((e) => e.clientName === "Stage11 Drift Co");
  assert.ok(driftCrit && driftCrit.criticalCount >= 3);
  assert.equal(telemetry.bridgeCapacityOverflowClients.length, 1);
  assert.equal(telemetry.bridgeCapacityOverflowClients[0].clientName, "Stage11 Drift Co");

  const summary = await getSystemHealthSummary({ bypassCache: true });
  const issueById = new Map(summary.issues.map((i) => [i.id, i]));
  assert.ok(issueById.has("stage5_timeseries_integrity"), "Expected stage5_timeseries_integrity issue");
  assert.ok(issueById.has("bridge_capacity_overflow"), "Expected bridge_capacity_overflow warning");
  assert.equal(issueById.get("bridge_capacity_overflow").severity, "warning");
  assert.ok(issueById.has("critical_formula_errors"), "Expected critical_formula_errors issue");
  assert.ok(issueById.has("wiped_formulas_and_hydration"), "Expected unhydrated_external_crm_rows in Check #10");
});

test("Cat49.5: Housekeeping contracts verify pure Supabase watchdog logging & AutoUpdates fallback removal", () => {
  const watchdogSrc = fs.readFileSync(path.join(appRoot, "services", "systemHealthWatchdog.js"), "utf8");
  assert.equal(/\bgetSheetsClient\b/.test(watchdogSrc), false);
  assert.equal(/\bgetCanonicalAcSheetId\b/.test(watchdogSrc), false);

  const notifierSrc = fs.readFileSync(path.join(appRoot, "services", "dailyAlertsNotifier.js"), "utf8");
  assert.match(notifierSrc, /readSequenceLocksFromFlags/);
  assert.match(notifierSrc, /sequence_locks\.\$\{domain\}/);
  assert.equal(/AutoUpdates!A3:M100/.test(notifierSrc), false);
});
