import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";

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
