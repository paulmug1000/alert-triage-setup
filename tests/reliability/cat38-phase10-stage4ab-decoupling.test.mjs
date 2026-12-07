import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
  makeClientRowRecord,
} from "./fixtures/format-v2-snapshots.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..", "..");

const {
  ymdToSerial,
  serialToYMD,
  edateSerial,
  eomonthSerial,
  toSerialOrNull,
  utcDateToSerial,
  serialToYmdTuple,
  strictEomonthSerial,
  strictEdateSerial,
  datedifSerial,
  parseDateValueString,
  roundHalfAwayFromZero,
} = await import("../../services/utils/sheetPrimitives.js");

const { evaluateYear0Data } = await import("../../services/calcEngine/year0Calc.js");
const {
  collectClientRelationalSnapshotData,
} = await import("../../services/supabaseBackupService.js");
const {
  seedNewClientTemplatesToSupabase,
  getStage2Status,
  getVirtualTabForInspector,
} = await import("../../services/masterEngineAdminService.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineCore.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const {
  evaluateNativeMasterComparisonsInMemory,
  invalidateClientNativeMasterCompCache,
} = await import("../../services/nativeMasterComparisonService.js");
const { checkAndNotifyTabErrors } = await import("../../services/dailyAlertsNotifier.js");
const {
  collectAndPersistSystemIntegrityTelemetry,
  getSystemHealthSummary,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");
const { PHASE9_BURNIN_TELEMETRY_KEY } = await import("../../services/phase9BurnInWatchdogService.js");
const {
  isCellInEditableBridgePosition,
  computeThreeWayTabMerge,
} = await import("../../services/clientSheetBridgeService.js");

test("Stage4A.1: sheetPrimitives preserves Master object vs Client strict tuple/error semantics", () => {
  // Master convention: object return & null-safe ""
  const ser = ymdToSerial(2025, 4, 1);
  assert.equal(utcDateToSerial(2025, 4, 1), ser);
  assert.deepEqual(serialToYMD(ser), { year: 2025, month1: 4, day: 1 });
  assert.equal(eomonthSerial(null, 1), "");
  assert.equal(edateSerial("", 1), "");
  assert.equal(toSerialOrNull("2025-04-01"), ser);

  // Client strict convention: tuple [y, m, d] return & strict SheetError throws on bad dates
  assert.deepEqual(serialToYmdTuple(ser), [2025, 4, 1]);
  assert.equal(strictEomonthSerial(ser, 0), utcDateToSerial(2025, 4, 30));
  assert.equal(strictEdateSerial(utcDateToSerial(2024, 1, 31), 1), utcDateToSerial(2024, 2, 29));
  assert.equal(datedifSerial(utcDateToSerial(2025, 1, 15), utcDateToSerial(2025, 4, 10), "m"), 2);
  assert.equal(parseDateValueString("Feb-27"), utcDateToSerial(2027, 2, 1));
  assert.throws(() => parseDateValueString(""));
  assert.throws(() => strictEomonthSerial("not-a-date", 0));

  // IEEE-754 half-away-from-zero rounding edge case
  assert.equal(roundHalfAwayFromZero(1.005, 2), 1.01);
  assert.equal(roundHalfAwayFromZero(-1.005, 2), -1.01);
});

test("Stage4A.2: evaluateYear0Data in year0Calc computes Year0Data P&L and headers", () => {
  const fyStartSerial = ymdToSerial(2025, 4, 1);
  const ki = [];
  ki[1] = ["", fyStartSerial];
  ki[14] = ["", "Revenue"]; // B15
  ki[15] = ["", "Yes"]; // B16

  ki[1][52] = "Sales";
  ki[18] = [];
  ki[18][52] = "Subcontractors";
  ki[58] = [];
  ki[58][56] = "Software";

  const y0 = Array.from({ length: 90 }, () => []);
  const y0Pl = [
    ["Category", edateSerial(fyStartSerial, -12), edateSerial(fyStartSerial, -11)],
    ["Sales", 10000, 12000],
    ["Subcontractors", 2000, 3000],
    ["Software", 500, 500],
  ];

  evaluateYear0Data({ Year0Data: y0, KeyInfo: ki, Year0PLFromApp: y0Pl });

  assert.equal(y0[0][6], edateSerial(fyStartSerial, -12));
  assert.equal(y0[0][19], "FY25 total");
  assert.equal(y0[8][6], 10000); // Total Revenue M1
  assert.equal(y0[11][6], 2000); // CoS M1
  assert.equal(y0[17][6], 8000); // Gross profit M1
  assert.equal(y0[25][6], 500); // Overheads M1
  assert.equal(y0[29][6], 7500); // Operating profit M1
  assert.equal(y0[8][19], 22000); // Total Revenue FY25
});

test("Stage4A.3: active pure-relational / pure-entity services have zero gasRuntime/ imports", () => {
  const decoupledDirs = [
    path.join(appRoot, "services", "automators"),
    path.join(appRoot, "services", "calcEngine"),
    path.join(appRoot, "services", "sheetBridge"),
  ];
  const decoupledFiles = [
    path.join(appRoot, "services", "nativeAccountingPullService.js"),
    path.join(appRoot, "services", "year0SetupService.js"),
    path.join(appRoot, "services", "relationalComparisonEngine.js"),
    path.join(appRoot, "services", "relationalMasterPlTimeService.js"),
    path.join(appRoot, "services", "relationalTriageService.js"),
    path.join(appRoot, "services", "relationalAccountingInvariantsService.js"),
    path.join(appRoot, "services", "triageActionsService.js"),
    path.join(appRoot, "services", "triageAnalyzerService.js"),
    path.join(appRoot, "services", "triageShared.js"),
    path.join(appRoot, "services", "triageSweepService.js"),
    path.join(appRoot, "services", "portalHorizonAdapter.js"),
    path.join(appRoot, "services", "externalSheetLinksService.js"),
    path.join(appRoot, "services", "eomReportingControlService.js"),
    path.join(appRoot, "services", "eomRevenueCheckService.js"),
  ];

  for (const dir of decoupledDirs) {
    for (const entry of fs.readdirSync(dir)) {
      if (entry.endsWith(".js")) decoupledFiles.push(path.join(dir, entry));
    }
  }

  for (const filePath of decoupledFiles) {
    const src = fs.readFileSync(filePath, "utf8");
    assert.equal(
      /from\s+["'][^"']*gasRuntime\/|import\s*\(\s*["'][^"']*gasRuntime\//.test(src),
      false,
      `${path.relative(appRoot, filePath)} must not import from gasRuntime/`
    );
  }
});

test("Stage4B.1: supabaseBackupService skips pulse_client_tab_blueprints on export and preserves client data count", async () => {
  invalidateSheetContextCache();
  const fixture = buildPureRelationalPhase9TenantFixture();
  const h = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });

  const clientRow = fixture.tables.clients[0];
  const relSnap = await collectClientRelationalSnapshotData(h.supabase, clientRow);
  assert.deepEqual(relSnap.tables.pulse_client_tab_blueprints, []);
  assert.equal(relSnap.tableCounts.pulse_client_tab_blueprints, 0);
  assert.ok(relSnap.totalRelationalRows > 0);
  assert.equal(
    h.supabase.__opLog.some((c) => c.table === "pulse_client_tab_blueprints"),
    false,
    "Format v2 backup collection must not query pulse_client_tab_blueprints"
  );
});

test("Stage4B.2: seedNewClientTemplatesToSupabase seeds pure-relational SQL tables directly with zero grids/blueprints", async () => {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalMasterCache();

  const clientId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01";
  const clientName = "Stage4B Onboard Client";
  const normalizedKey = "stage4b_onboard_client";

  const makeBlankGrid = (rows = 5, cols = 10) =>
    Array.from({ length: rows }, () => Array.from({ length: cols }, () => ""));

  const masterKeyInfo = makeBlankGrid(18, 60);
  masterKeyInfo[7][6] = "Lines"; // G8
  const dataChgAlert = makeBlankGrid(5, 26);
  dataChgAlert[1][24] = "Daily";
  dataChgAlert[2][24] = "Daily";
  dataChgAlert[3][24] = "Daily";

  const clientOutgoings = makeBlankGrid(130, 50);
  clientOutgoings[0][0] = "Expense item";
  clientOutgoings[111][0] = "20%";
  clientOutgoings[124][0] = "Software";

  const masterSnapTabs = [
    "KeyInfo",
    "DataChgAlert",
    "InvFromApp",
    "InvAppList",
    "InvDashList",
    "InvComp",
    "RevFromApp",
    "JnlsFromApp",
    "JnlAppList",
    "DirDashList",
    "DirComp",
    "PLFromApp",
    "Year0PLFromApp",
    "DataFromCRM",
    "CRMList",
    "CRMComp",
    "DataFromTime",
    "ProjectsFromTime",
    "PLAdds",
    "PLComp",
    "TimeComp",
    "Year0Data",
  ];
  const reconSnapTabs = ["KeyInfo", "PLAdds", "Data", "Template"];
  const clientSnapTabs = [
    "KeyInfo",
    "Welcome",
    "Confirmed",
    "Pipeline",
    "ConfCalcs",
    "PipeCalcs",
    "Salaries",
    "Outgoings",
    "OutgNotes",
    "NBtoFind",
    "Budget",
    "Cash",
    "Performance",
    "Dashboard",
    "GPbyPL",
    "Year0Data",
    "VAT",
    "Calcs",
    "ErrorCheck",
  ];

  const systemConfigRows = [
    {
      key: "template_snapshot_meta",
      value: {
        clientTemplateId: "tpl-client-1",
        masterTemplateId: "tpl-master-1",
        reconTemplateId: "tpl-recon-1",
        clientTabCount: clientSnapTabs.length,
        masterTabCount: masterSnapTabs.length,
        reconTabCount: reconSnapTabs.length,
        masterTabs: masterSnapTabs,
        reconTabs: reconSnapTabs,
        clientTabs: clientSnapTabs,
        outNotesMap: {},
        anchorFormulas: {},
      },
    },
    ...masterSnapTabs.map((tabName) => {
      const grid =
        tabName === "KeyInfo"
          ? masterKeyInfo
          : tabName === "DataChgAlert"
            ? dataChgAlert
            : makeBlankGrid(4, 10);
      return {
        key: `template_snapshot::master::${tabName}`,
        value: {
          templateId: "tpl-master-1",
          tabName,
          valuesGrid: grid,
          formulasGrid: grid,
        },
      };
    }),
    ...reconSnapTabs.map((tabName) => ({
      key: `template_snapshot::recon::${tabName}`,
      value: {
        templateId: "tpl-recon-1",
        tabName,
        valuesGrid: makeBlankGrid(4, 6),
        formulasGrid: makeBlankGrid(4, 6),
      },
    })),
    ...clientSnapTabs.map((tabName) => {
      const grid = tabName === "Outgoings" ? clientOutgoings : makeBlankGrid(20, 50);
      return {
        key: `template_snapshot::client::${tabName}`,
        value: {
          templateId: "tpl-client-1",
          tabName,
          valuesGrid: grid,
          formulasGrid: grid,
        },
      };
    }),
  ];

  const h = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: clientId,
          client_name: clientName,
          normalized_key: normalizedKey,
          status: "live",
          client_mode: "supabase",
          master_mode: "supabase",
          client_sheet_id: "sb-client-stage4b-onboard",
          master_sheet_id: "sb-master-stage4b-onboard",
          recon_sheet_id: "sb-recon-stage4b-onboard",
          metadata: {},
        },
      ],
      system_config: systemConfigRows,
    },
    supabaseOptions: { strictSchema: true },
  });

  const res = await seedNewClientTemplatesToSupabase(null, {
    clientId,
    clientName,
    normalizedKey,
    clientMode: "supabase",
    masterMode: "supabase",
    clientSheetId: "sb-client-stage4b-onboard",
    masterSheetId: "sb-master-stage4b-onboard",
    reconSheetId: "sb-recon-stage4b-onboard",
    accountingTool: "Xero",
    crmTool: "HubSpot",
    crmDrives: "Confirmed & Pipeline",
    clientTemplateId: "tpl-client-1",
    masterTemplateId: "tpl-master-1",
    reconTemplateId: "tpl-recon-1",
  });

  assert.equal(res.success, true);
  assert.equal(h.supabase.__getRows("master_sheet_grids").length, 0);
  assert.equal(h.supabase.__getRows("pulse_client_tab_blueprints").length, 0);
  assert.equal(h.supabase.__getRows("pulse_master_comparisons").length, 0);

  const clientRow = h.supabase.__getRows("clients").find((c) => c.id === clientId);
  assert.equal(clientRow.phase9_calc_mode, "pure_relational");
  assert.equal(clientRow.bridge_codec_mode, "direct_sql");
  assert.equal(clientRow.grid_storage_retired, true);
  assert.equal(clientRow.metadata.stage1_read_mode, "pure_entity");
  assert.equal(clientRow.metadata.stage2_write_mode, "pure_entity");
  assert.equal(clientRow.metadata.stage3_automator_mode, "pure_entity");
  assert.ok(h.supabase.__getRows("tenant_key_info").some((r) => r.client_id === clientId));
  assert.ok(h.supabase.__getRows("pulse_master_sync_configs").some((r) => r.client_id === clientId));
  assert.ok(h.supabase.__getRows("pulse_financial_configs").some((r) => r.client_id === clientId));

  // Verify Stage 2 status & Inspector work without pulse_client_tab_blueprints or master_sheet_grids
  const status = await getStage2Status(clientName);
  const stClient = status.clients.find((c) => c.id === clientId);
  assert.ok(stClient.clientTabCount > 0);
  const inspOut = await getVirtualTabForInspector({
    clientName,
    sheetRole: "client",
    tabName: "Outgoings",
    maxRows: 30,
    maxCols: 10,
  });
  assert.equal(inspOut.readSource, "relational");
});

test("Stage4E.1: services/gasRuntime is removed and RETIRED_TABLES covers all decommissioned Phase 10 grid/blueprint/comparison tables", async () => {
  assert.equal(
    fs.existsSync(path.join(appRoot, "services", "gasRuntime")),
    false,
    "services/gasRuntime directory must be completely deleted in Stage 4E"
  );
  const { RETIRED_TABLES } = await import("../../scripts/lib/supabaseSchemaParser.mjs");
  for (const tbl of [
    "client_tab_records",
    "pulse_client_tab_blueprints",
    "master_sheet_grids",
    "pulse_master_comparisons",
  ]) {
    assert.ok(RETIRED_TABLES.has(tbl), `RETIRED_TABLES must include "${tbl}"`);
  }
});

test("Stage4E.2: post-Stage-4E parity monitor entityInputs, live SQL checkAndNotifyTabErrors, and pure_relational watchdog hydration/staleness checks", async () => {
  const clientId = makeSyntheticUuid(48001);
  const clientName = "Stage4E Health Tenant";
  const apptestId = makeSyntheticUuid(48002);
  const jobId = makeSyntheticUuid(48010);
  const invId = makeSyntheticUuid(48011);
  const oldIso = new Date(Date.now() - 4 * 3600 * 1000).toISOString();
  const staleSchedIso = new Date(Date.now() - 10 * 3600 * 1000).toISOString();
  const nowIso = new Date().toISOString();

  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateSystemHealthCache();

  const invHeaderRow = [
    "Client",
    "Job",
    "Total incl VAT",
    "Total excl VAT",
    "VAT included",
    "Invoice no",
    "Sent date",
    "Due date",
    "Fully paid on",
    "Status",
    "Type",
    "Currency",
  ];
  const emptyInvHeader0 = new Array(20).fill("");
  const seedTables = {
    clients: [
      {
        ...makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId: "sb-client-stage4e2",
          masterSheetId: "sb-master-stage4e2",
          modes: { sheet_bridge_mode: "off" },
        }),
        phase9_calc_mode: "pure_relational",
      },
      {
        ...makeClientRowRecord({
          clientId: apptestId,
          clientName: "APPTEST",
          clientSheetId: "sb-client-apptest-4e2",
          masterSheetId: "sb-master-apptest-4e2",
          modes: { sheet_bridge_mode: "off" },
        }),
        phase9_calc_mode: "pure_relational",
      },
    ],
    client_setup_state: [
      { client_name: clientName, setup_status: "live" },
      { client_name: "APPTEST", setup_status: "live" },
    ],
    tenant_key_info: [
      {
        client_id: clientId,
        fy_start_date: 45748,
        currency_symbol: "£",
        vat_rate: 0.2,
        direct_costs_mode: "Contractors",
        revenue_or_income_mode: "Revenue",
      },
    ],
    pulse_master_sync_configs: [
      {
        client_id: clientId,
        client_name: clientName,
        master_key_info_grid: [],
        data_chg_alert_grid: [[], [], [], []],
        inv_app_list_meta: {
          headerRows: [emptyInvHeader0, invHeaderRow],
          dashHeaderRows: [[], invHeaderRow],
        },
        updated_at: nowIso,
      },
    ],
    pulse_jobs: [
      {
        id: jobId,
        client_id: clientId,
        tab_type: "confirmed",
        sheet_row_num: 2,
        sort_order: 2,
        customer_name: "Acme Ltd",
        job_name: "Website Build",
        project_code: "ACME-1",
        start_date: "2026-06-01",
        end_date: "2026-05-01", // inverted date triggers SQL Confirmed tab error
        vat_applicable: "Yes",
        job_kind: "Project",
        revenue: 1200,
      },
      {
        id: makeSyntheticUuid(48012),
        client_id: apptestId,
        tab_type: "confirmed",
        sheet_row_num: 2,
        sort_order: 2,
        customer_name: "Test Co",
        job_name: "Broken Test Job",
        start_date: "1970-01-01", // test client must be excluded from production AMD emails
        end_date: "2026-02-01",
      },
    ],
    pulse_job_invoices: [
      {
        id: invId,
        client_id: clientId,
        job_id: jobId,
        row_offset: 0,
        slot_index: 1,
        amount: 1200,
        invoice_ref: "INV-4801",
        send_date: "2026-05-15",
        days_to_pay: 30,
        status: "Sent",
      },
    ],
    pulse_outgoing_items: [],
    pulse_contractor_entries: [],
    pulse_financial_statements: [],
    pulse_cashflow_lines: [],
    pulse_vat_schedules: [],
    pulse_discrepancies: [],
    sync_schedules: [
      {
        id: makeSyntheticUuid(48020),
        client_id: clientId,
        client_name: clientName,
        automation_enabled: true,
        inv_freq: "1 hr",
        last_inv_run: staleSchedIso,
        flags: {},
      },
    ],
    system_config: [
      { key: "supabase_cron_clock", value: { lastWebhookReceivedAt: nowIso } },
      { key: "parity_monitor_telemetry", value: { lastCompletedAt: nowIso } },
      { key: "system_watchdog_state", value: { activeIncidents: {}, transientCounts: {} } },
      { key: "amd_tab_error_notifications", value: { clients: { [clientName]: { confirmed: "", pipeline: "" } } } },
      {
        key: PHASE9_BURNIN_TELEMETRY_KEY,
        value: {
          checkedAt: nowIso,
          productionDrifts: [{ track: "live_sheets", clientName, totalMismatchCount: 2, maxDiff: 15 }],
        },
      },
    ],
  };

  const { supabase } = resetOfflineHarness({
    supabaseSeed: seedTables,
    supabaseOptions: { strictSchema: true },
  });

  // 1. evaluateNativeMasterComparisonsInMemory loads entityInputs cleanly when clientCalcsMap is empty
  const memComp = await evaluateNativeMasterComparisonsInMemory(clientName, {
    source: "db",
    domains: ["inv"],
  });
  assert.ok(
    (memComp.grids.InvDashList?.length || 0) >= 3,
    "evaluateNativeMasterComparisonsInMemory must populate InvDashList from entityInputs without virtual ConfCalcs"
  );
  assert.equal(memComp.summary.confirmedInvoicesScanned, 1);

  // 2. checkAndNotifyTabErrors reads SQL pulse_jobs errors, excludes APPTEST, and clears once fixed
  const tabErr1 = await checkAndNotifyTabErrors({ dryRunEmail: true });
  assert.deepEqual(tabErr1.errorDetails, [`${clientName}: Confirmed tab error`]);
  assert.equal(tabErr1.wouldEmail, true);

  supabase.__setRows("pulse_jobs", [
    { ...supabase.__getRows("pulse_jobs")[0], end_date: "2026-07-01" },
    supabase.__getRows("pulse_jobs")[1],
  ]);
  const tabErrFixed = await checkAndNotifyTabErrors({
    dryRunEmail: false,
    persistState: true,
  });
  assert.deepEqual(tabErrFixed.errorDetails, []);
  const savedAmdState = supabase.__getRows("system_config").find((r) => r.key === "amd_tab_error_notifications");
  assert.equal(savedAmdState?.value?.clients?.[clientName]?.confirmed, "");

  // 3. Watchdog Checks #3 (dca fallback), #10 (relational hydration), #13 (Live Google Sheet title), & integrity_monitor_stale
  const intTelemetry = await collectAndPersistSystemIntegrityTelemetry({ sb: supabase });
  assert.ok(
    intTelemetry.wipedFormulaIssues.some(
      (w) => w.clientName === clientName && w.tab === "Dashboard" && w.kind === "unhydrated_relational_table"
    ),
    "pure_relational tenant with empty pulse_financial_statements must be flagged in wipedFormulaIssues"
  );

  // Age system_integrity_telemetry past 180m threshold
  const cfgRows = supabase.__getRows("system_config").map((r) =>
    r.key === "system_integrity_telemetry"
      ? { ...r, value: { ...r.value, checkedAt: oldIso } }
      : r
  );
  supabase.__setRows("system_config", cfgRows);
  invalidateSystemHealthCache();

  const summary = await getSystemHealthSummary({ bypassCache: true });
  const issueById = new Map(summary.issues.map((i) => [i.id, i]));
  assert.ok(issueById.has("wiped_formulas_and_hydration"), "Missing relational tables surface Check #10");
  assert.match(issueById.get("wiped_formulas_and_hydration").title, /^Unhydrated relational views or wiped formulas/);
  assert.ok(issueById.has("integrity_monitor_stale"), "Stale integrity telemetry surfaces integrity_monitor_stale");
  assert.ok(issueById.has("master_sync_failures"), "Blank dcaGrid col 24 falls back to sync_schedules.inv_freq");
  assert.match(issueById.get("master_sync_failures").detail, /Overdue schedules: Stage4E Health Tenant \(Invoices/);
  assert.ok(issueById.has("phase9_burnin_parity_drift"), "Live Sheet drift surfaces Check #13");
  assert.match(issueById.get("phase9_burnin_parity_drift").title, /^Live Google Sheet parity drift detected/);
});

test("Stage4E.3: Outgoings bridge includes non-operating income/expense rows (R262..R271, R282..R291) while protecting total formula rows", () => {
  // Data rows (r0=261..270 and 281..290) are editable on cols 0..5 and month cols 6..17, 21..32, 36..47
  for (const r0 of [261, 270, 281, 290]) {
    for (const c0 of [0, 1, 2, 3, 4, 5, 6, 17, 21, 24, 32, 36, 47]) {
      assert.equal(
        isCellInEditableBridgePosition("Outgoings", r0, c0),
        true,
        `Outgoings r0=${r0} c0=${c0} must be editable by Sheet Bridge`
      );
    }
    // FY total formula cols 19 (T), 34 (AI), 49 (AX) remain protected
    for (const totalCol of [18, 19, 20, 33, 34, 35, 48, 49]) {
      assert.equal(
        isCellInEditableBridgePosition("Outgoings", r0, totalCol),
        false,
        `Outgoings r0=${r0} col=${totalCol} must remain protected`
      );
    }
  }
  // Spacer rows (260, 271, 280, 291) and total formula rows (r0=272 -> R273, r0=292 -> R293) remain non-editable
  for (const protectedRow0 of [259, 260, 271, 272, 279, 280, 291, 292]) {
    assert.equal(
      isCellInEditableBridgePosition("Outgoings", protectedRow0, 24),
      false,
      `Outgoings r0=${protectedRow0} c0=24 must never be editable`
    );
  }

  // Upgrade from baselineNoteBoundsVersion=3 seeds matching R262 metadata without diffs and emits Y262 outbound write
  const mkRow = () => new Array(50).fill("");
  const sheetRow262 = mkRow();
  sheetRow262[0] = "Bank interest - received";
  sheetRow262[1] = "No";
  sheetRow262[2] = "Curr";
  sheetRow262[3] = "Curr";
  sheetRow262[4] = 0;

  const supaRow262 = [...sheetRow262];
  supaRow262[24] = 12.79; // Outgoings!Y262

  const sheetValues = Array.from({ length: 275 }, () => []);
  sheetValues[261] = sheetRow262;
  const sheetFormulas = Array.from({ length: 275 }, () => []);
  sheetFormulas[261] = [...sheetRow262];
  sheetFormulas[261][19] = "=SUM(G262:S262)";
  sheetFormulas[272] = mkRow();
  sheetFormulas[272][24] = "=sum(Y261:Y272)";
  sheetValues[272] = mkRow();
  sheetValues[272][24] = 0;

  const supaValues = Array.from({ length: 275 }, () => []);
  supaValues[261] = supaRow262;
  supaValues[272] = mkRow();
  supaValues[272][24] = 12.79;
  const supaFormulas = Array.from({ length: 275 }, () => []);
  supaFormulas[261] = [...supaRow262];

  const merge = computeThreeWayTabMerge({
    tabName: "Outgoings",
    baselineValues: [],
    baselineNotes: {},
    sheetValues,
    sheetFormulas,
    sheetNotes: {},
    supaValues,
    supaFormulas,
    supaNotes: {},
    applyOutboundToBaseline: true,
    allowInbound: true,
    directRelationalProjection: true,
    baselineNoteBoundsVersion: 3,
  });

  assert.equal(merge.conflicts.length, 0);
  assert.equal(merge.inboundCellChanges.length, 0);
  assert.deepEqual(
    merge.outboundCellChanges.map((c) => ({ cellA1: c.cellA1, to: c.to })),
    [{ cellA1: "Y262", to: 12.79 }]
  );
  assert.equal(merge.nextBaselineValues[261][0], "Bank interest - received");
  assert.equal(merge.nextBaselineValues[261][4], 0);
  assert.equal(merge.nextBaselineValues[261][24], 12.79);
});
