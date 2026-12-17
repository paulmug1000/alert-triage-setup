import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { pullNativeCrmDeals } = await import("../../services/nativeCrmPullService.js");
const { buildCanonicalJobTabHeaderRow } = await import("../../services/relationalJobsService.js");
const {
  computeThreeWayTabMerge,
  areBridgeCellsEquivalent,
  isBridgeTextOnlyCell_,
  isCellInEditableBridgePosition,
} = await import("../../services/clientSheetBridgeService.js");
const { commitInboundBridgeMergesDirect } = await import(
  "../../services/sheetBridge/sheetBridgeInboundCommitter.js"
);
const { repackClientBridgeLayoutMap } = await import("../../services/phase8BridgeLayoutService.js");
const {
  rewriteRow2TemplateFormula_,
  extractCanonicalJobTabFormulaTemplates_,
  buildCanonicalInsertedRowFormulaRequests_,
} = await import("../../services/sheetBridge/sheetBridgeFormattingSync.js");

function makeStrictHarness(fixture) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalMasterCache();
  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
}

test("Cat35.1: loadConnectorContextState loads crm_excel_bridge_grid in pure_entity/native mode and preserves UUIDs", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.tenant_key_info[0].crm_tool = "Excel";
  f.tables.tenant_key_info[0].crm_connection_config = {
    excel: {
      driveId: "drive_excel_1",
      fileId: "file_excel_1",
      worksheetName: "Pipeline",
      columnRow: "1",
      keyHeaders: "Client,Job,Value,Start,End,Status",
    },
  };

  const existingUuid1 = makeSyntheticUuid(9501);
  const existingUuid2 = makeSyntheticUuid(9502);

  const kiGrid = Array.from({ length: 45 }, () => Array(25).fill(""));
  kiGrid[7][16] = "Excel"; // Q8
  kiGrid[35][23] = "drive_excel_1"; // X36
  kiGrid[36][23] = "file_excel_1"; // X37
  kiGrid[37][23] = "Pipeline"; // X38
  kiGrid[39][23] = "1"; // X40
  kiGrid[40][23] = "Client,Job,Value,Start,End,Status"; // X41

  const initialExcelBridge = [
    ["Client", "Job", "Value", "Start", "End", "Status", "System ID (Do Not Edit)"],
    ["Acme Corp", "Retainer Alpha", 5000, "1-Dec-26", "31-Mar-27", "80%", existingUuid1],
    ["Beta Ltd", "Advisory Launch", 12000, "15-Jan-27", "30-Apr-27", "50%", existingUuid2],
  ];

  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      master_key_info_grid: kiGrid,
      data_chg_alert_grid: [],
      crm_google_bridge_grid: [],
      crm_excel_bridge_grid: initialExcelBridge,
    },
  ];

  const harness = makeStrictHarness(f);
  const ctx = {
    clientId: f.clientId,
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    clientMode: "supabase",
    phase9CalcMode: "pure_relational",
    connectorPullMode: "native",
    stage1ReadMode: "pure_entity",
    gridStorageRetired: true,
  };

  // Excel source intentionally lacks System ID (Do Not Edit), just like real Excel CRMs
  const excelUsedRangePayload = {
    text: [
      ["Client", "Job", "Value", "Start", "End", "Status"],
      ["Acme Corp", "Retainer Alpha", "5000", "1-Dec-26", "31-Mar-27", "80%"],
      ["Beta Ltd", "Advisory Launch", "12000", "15-Jan-27", "30-Apr-27", "50%"],
    ],
  };
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(excelUsedRangePayload),
    json: async () => excelUsedRangePayload,
  });

  // Pass 1 (without bridgeGridOverride — must read crm_excel_bridge_grid via loadConnectorContextState)
  const res1 = await pullNativeCrmDeals(ctx, {
    tokenOverride: { accessToken: "fake-ms-token" },
    fetchImpl: mockFetch,
    persistToDb: true,
    skipComparisonRecompute: true,
  });
  assert.equal(res1.success, true);

  // Pass 2
  const res2 = await pullNativeCrmDeals(ctx, {
    tokenOverride: { accessToken: "fake-ms-token" },
    fetchImpl: mockFetch,
    persistToDb: true,
    skipComparisonRecompute: true,
  });
  assert.equal(res2.success, true);

  const { loadExternalCrmGrid } = await import("../../services/nativeCrmPullService.js");
  const savedBridge = await loadExternalCrmGrid(harness.supabase, f.clientId, "excel_bridge");
  assert.equal(savedBridge.length, 3);
  const uuidCol = savedBridge[0].indexOf("System ID (Do Not Edit)");
  assert.ok(uuidCol >= 0);
  assert.equal(savedBridge[1][uuidCol], existingUuid1, "Row 1 Excel bridge UUID must not churn across pulls");
  assert.equal(savedBridge[2][uuidCol], existingUuid2, "Row 2 Excel bridge UUID must not churn across pulls");
});

test("Cat35.2: loadConnectorContextState loads crm_google_bridge_grid in pure_entity/native mode and preserves UUIDs", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.tenant_key_info[0].crm_tool = "Google Sheet";
  f.tables.tenant_key_info[0].crm_connection_config = {
    googleSheetUrl: "https://docs.google.com/spreadsheets/d/1ExternalCrmSheetIdForTest123456/edit",
    googleSheetTab: "Deals",
    googleSheetKeyHeaders: "Client,Job,Revenue,Start date,End date,Likelihood",
    googleSheetHeaderRow: "1",
  };

  const existingUuid1 = makeSyntheticUuid(9511);
  const existingUuid2 = makeSyntheticUuid(9512);

  const kiGrid = Array.from({ length: 45 }, () => Array(25).fill(""));
  kiGrid[7][16] = "Google Sheet"; // Q8
  kiGrid[10][23] = "https://docs.google.com/spreadsheets/d/1ExternalCrmSheetIdForTest123456/edit"; // X11
  kiGrid[11][23] = "Deals"; // X12
  kiGrid[12][23] = "Client,Job,Revenue,Start date,End date,Likelihood"; // X13
  kiGrid[13][23] = "1"; // X14

  const initialGoogleBridge = [
    ["Client", "Job", "Revenue", "Start date", "End date", "Likelihood", "System ID (Do Not Edit)"],
    ["Gamma Partners", "Discovery Sprint", 8000, "1-Feb-27", "28-Feb-27", "75%", existingUuid1],
    ["Delta Studio", "Theme Rebuild", 15000, "1-Mar-27", "30-Apr-27", "50%", existingUuid2],
  ];

  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      master_key_info_grid: kiGrid,
      data_chg_alert_grid: [],
      crm_google_bridge_grid: initialGoogleBridge,
      crm_excel_bridge_grid: [],
    },
  ];

  const harness = makeStrictHarness(f);
  const ctx = {
    clientId: f.clientId,
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    clientMode: "supabase",
    phase9CalcMode: "pure_relational",
    connectorPullMode: "native",
    stage1ReadMode: "pure_entity",
    gridStorageRetired: true,
  };

  const mockFetch = async (url) => {
    const u = String(url || "");
    if (u.includes("fields=sheets.properties.title")) {
      const meta = { sheets: [{ properties: { title: "Deals" } }] };
      return { ok: true, status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify(meta), json: async () => meta };
    }
    const vals = {
      values: [
        ["Client", "Job", "Revenue", "Start date", "End date", "Likelihood"],
        ["Gamma Partners", "Discovery Sprint", "8000", "1-Feb-27", "28-Feb-27", "75%"],
        ["Delta Studio", "Theme Rebuild", "15000", "1-Mar-27", "30-Apr-27", "50%"],
      ],
    };
    return { ok: true, status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify(vals), json: async () => vals };
  };

  const res = await pullNativeCrmDeals(ctx, {
    tokenOverride: { accessToken: "fake-google-token" },
    fetchImpl: mockFetch,
    persistToDb: true,
    skipComparisonRecompute: true,
  });
  assert.equal(res.success, true);

  const { loadExternalCrmGrid } = await import("../../services/nativeCrmPullService.js");
  const savedBridge = await loadExternalCrmGrid(harness.supabase, f.clientId, "google_bridge");
  assert.equal(savedBridge.length, 3);
  const uuidCol = savedBridge[0].indexOf("System ID (Do Not Edit)");
  assert.ok(uuidCol >= 0);
  assert.equal(savedBridge[1][uuidCol], existingUuid1, "Row 1 Google CRM bridge UUID must persist");
  assert.equal(savedBridge[2][uuidCol], existingUuid2, "Row 2 Google CRM bridge UUID must persist");
});

test("Cat35.3: commitInboundBridgeMergesDirect does not map Job Costing '0:10'/'0:12'/'0:32' custom_formulas onto col 0 customer_name", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.tenant_key_info[0].direct_costs_mode = "Job Costing";
  f.tables.tenant_key_info[0].job_costing_style = "JobCosting";
  f.tables.tenant_key_info[0].standard_charge_out_rate = 2200;
  f.tables.tenant_key_info[0].contractor_day_rate = 1600;

  const jcJobId = makeSyntheticUuid(9521);
  f.tables.pulse_jobs = [
    {
      id: jcJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      sort_order: 1,
      sheet_row_num: 2,
      sheet_child_row_count: 0,
      customer_name: "Transform UK",
      job_name: "Jane Barrett Coaching (Q3 2026)",
      project_code: makeSyntheticUuid(9522),
      revenue: 3500,
      direct_costs: 2895.45,
      vat_applicable: "Yes",
      job_type: "Project",
      product_line: "PL6 - 121 Coaching",
      start_date: "1-Sep-26",
      end_date: "31-Dec-26",
      is_job_costing: true,
      jc_start_date: "1-Sep-26",
      jc_end_date: "31-Dec-26",
      jc_job_revenue: 3500,
      jc_contractor_costs: 2545.45,
      jc_external_costs: 0,
      jc_prop_succ_fee_pct: 0.1,
      raw_scalars: {
        0: "Transform UK",
        1: "Jane Barrett Coaching (Q3 2026)",
        5: "1-Sep-26",
        6: "31-Dec-26",
        8: 3500,
        10: 2545.4545454545455,
        19: 0.1,
        32: 3500,
        33: 2895.45,
        34: "Yes",
        35: "Project",
        36: "PL6 - 121 Coaching",
        37: "1-Sep-26",
        38: "31-Dec-26",
      },
      custom_formulas: {
        "0:10": "=M2*KeyInfo!$D$13",
        "0:12": "=I2/KeyInfo!$D$12",
        "0:13": "=M2*KeyInfo!$D$13",
        "0:14": "=N2-K2",
        "0:20": "=(I2-Q2)*T2",
        "0:32": '=if(I2=0,"",I2)',
        "0:33": '=if(K2+Q2+U2=0,"",K2+Q2+U2)',
        "0:37": "=F2",
        "0:38": "=G2",
      },
      field_formulas: {},
      semantic_formulas: {},
      extra_fields: {},
      cell_notes: {},
    },
  ];
  f.tables.pulse_job_invoices = [];
  f.tables.pulse_job_expenses = [];
  f.tables.pulse_retainer_series = [];
  f.tables.pulse_retainer_periods = [];
  f.tables.pulse_sheet_bridge_layout_map = [];

  const harness = makeStrictHarness(f);
  const ctx = {
    clientId: f.clientId,
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    clientMode: "supabase",
    phase9CalcMode: "pure_relational",
    masterComputeMode: "grid",
  };

  const hdr = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: true });
  const rowVals = Array(108).fill("");
  rowVals[0] = "Transform UK";
  rowVals[1] = "Jane Barrett Coaching (Q3 2026)";
  rowVals[2] = f.tables.pulse_jobs[0].project_code;
  rowVals[10] = 3200;
  rowVals[12] = 2;
  rowVals[13] = 3200;
  rowVals[14] = 0;
  rowVals[16] = 0;
  rowVals[32] = 4400; // inbound human edit to unified Col AG triggers Confirmed commit
  rowVals[33] = 3200;
  rowVals[34] = "Yes";
  rowVals[35] = "Project";
  rowVals[36] = "PL6 - 121 Coaching";
  rowVals[37] = "1-Sep-26";
  rowVals[38] = "31-Dec-26";

  const rowForms = [...rowVals];
  rowForms[10] = "=M2*KeyInfo!$D$13";
  rowForms[12] = "=AG2/KeyInfo!$D$12";
  rowForms[13] = "=M2*KeyInfo!$D$13";
  rowForms[14] = "=N2-K2";
  rowForms[33] = '=if(K2+Q2=0,"",K2+Q2)';

  const baseVals = [hdr, [...rowVals]];
  baseVals[1][32] = 3500;

  const merge = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: baseVals,
    baselineNotes: {},
    sheetValues: [hdr, rowVals],
    sheetFormulas: [hdr, rowForms],
    sheetNotes: {},
    supaValues: baseVals,
    supaFormulas: [hdr, rowForms],
    supaNotes: {},
    directRelationalProjection: true,
  });

  await commitInboundBridgeMergesDirect({
    ctx,
    mergeResults: [{ tabName: "Confirmed", merge }],
    inboundAppliedTabs: ["Confirmed"],
    areBridgeCellsEquivalent,
    isBridgeTextOnlyCell: isBridgeTextOnlyCell_,
    isCellInEditableBridgePosition,
  });

  const { data: jobRows } = await harness.supabase
    .from("pulse_jobs")
    .select("id, tab_type, customer_name, custom_formulas, semantic_formulas")
    .eq("client_id", f.clientId)
    .eq("tab_type", "confirmed");
  const storedJob = (jobRows || [])[0];
  assert.ok(storedJob, "Confirmed Job Costing job must exist after inbound commit");
  assert.equal(storedJob.customer_name, "Transform UK", "customer_name must remain 'Transform UK', never numeric formula output");
  assert.equal(storedJob.custom_formulas?.["0:0"], undefined, "custom_formulas['0:0'] must not be corrupted");
  assert.equal(storedJob.semantic_formulas?.customer_name, undefined, "semantic_formulas.customer_name must not be compiled from '0:10'");
  assert.ok(storedJob.semantic_formulas?.jc_contractor_costs, "jc_contractor_costs ('0:10') should compile properly");
  assert.ok(storedJob.semantic_formulas?.jc_equiv_days, "jc_equiv_days ('0:12') should compile properly");
});

test("Cat35.4: spreadsheet CRM bridge circuit breaker recovers UUIDs from crm_deals_raw when bridge grid is empty", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.tenant_key_info[0].crm_tool = "Excel";
  f.tables.tenant_key_info[0].crm_connection_config = {
    excel: {
      driveId: "drive_excel_1",
      fileId: "file_excel_1",
      worksheetName: "Pipeline",
      columnRow: "1",
      keyHeaders: "Client,Job,Value,Start,End,Status",
    },
  };

  const existingUuid1 = makeSyntheticUuid(9531);
  const existingUuid2 = makeSyntheticUuid(9532);

  const kiGrid = Array.from({ length: 45 }, () => Array(25).fill(""));
  kiGrid[7][16] = "Excel";
  kiGrid[35][23] = "drive_excel_1";
  kiGrid[36][23] = "file_excel_1";
  kiGrid[37][23] = "Pipeline";
  kiGrid[39][23] = "1";
  kiGrid[40][23] = "Client,Job,Value,Start,End,Status";

  const crmHeaders = ["Client", "Job", "Value", "Start", "End", "Status", "System ID (Do Not Edit)"];
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      master_key_info_grid: kiGrid,
      data_chg_alert_grid: [],
      crm_raw_headers: crmHeaders,
      crm_google_bridge_grid: [],
      crm_excel_bridge_grid: [], // Simulate unexpectedly empty bridge grid
    },
  ];
  f.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(9533),
      client_id: f.clientId,
      client_name: f.clientName,
      external_id: existingUuid1,
      deal_name: "Retainer Alpha",
      company_name: "Acme Corp",
      project_code: existingUuid1,
      revenue: 5000,
      sheet_row_num: 2,
      sort_order: 2,
      source_record_key: "Acme Corp|acme corp|retainer alpha",
      raw_row: ["Acme Corp", "Retainer Alpha", 5000, "1-Dec-26", "31-Mar-27", "80%", existingUuid1],
    },
    {
      id: makeSyntheticUuid(9534),
      client_id: f.clientId,
      client_name: f.clientName,
      external_id: existingUuid2,
      deal_name: "Advisory Launch",
      company_name: "Beta Ltd",
      project_code: existingUuid2,
      revenue: 12000,
      sheet_row_num: 3,
      sort_order: 3,
      source_record_key: "Beta Ltd|beta ltd|advisory launch",
      raw_row: ["Beta Ltd", "Advisory Launch", 12000, "15-Jan-27", "30-Apr-27", "50%", existingUuid2],
    },
  ];

  const harness = makeStrictHarness(f);
  const ctx = {
    clientId: f.clientId,
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    clientMode: "supabase",
    phase9CalcMode: "pure_relational",
    connectorPullMode: "native",
    stage1ReadMode: "pure_entity",
    gridStorageRetired: true,
  };

  const excelUsedRangePayload = {
    text: [
      ["Client", "Job", "Value", "Start", "End", "Status"],
      ["Acme Corp", "Retainer Alpha", "5000", "1-Dec-26", "31-Mar-27", "80%"],
      ["Beta Ltd", "Advisory Launch", "12000", "15-Jan-27", "30-Apr-27", "50%"],
    ],
  };
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(excelUsedRangePayload),
    json: async () => excelUsedRangePayload,
  });

  const res = await pullNativeCrmDeals(ctx, {
    tokenOverride: { accessToken: "fake-ms-token" },
    fetchImpl: mockFetch,
    persistToDb: true,
    skipComparisonRecompute: true,
  });
  assert.equal(res.success, true);

  const { loadExternalCrmGrid } = await import("../../services/nativeCrmPullService.js");
  const savedBridge = await loadExternalCrmGrid(harness.supabase, f.clientId, "excel_bridge");
  assert.equal(savedBridge.length, 3);
  const uuidCol = savedBridge[0].indexOf("System ID (Do Not Edit)");
  assert.ok(uuidCol >= 0);
  assert.equal(savedBridge[1][uuidCol], existingUuid1, "Recovered Row 1 UUID must match crm_deals_raw");
  assert.equal(savedBridge[2][uuidCol], existingUuid2, "Recovered Row 2 UUID must match crm_deals_raw");
});

test("Cat35.5: spreadsheet CRM bridge circuit breaker fails closed when bridge grid is empty and crm_deals_raw has no recoverable System IDs", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.tenant_key_info[0].crm_tool = "Excel";
  f.tables.tenant_key_info[0].crm_connection_config = {
    excel: {
      driveId: "drive_excel_1",
      fileId: "file_excel_1",
      worksheetName: "Pipeline",
      columnRow: "1",
      keyHeaders: "Client,Job,Value,Start,End,Status",
    },
  };

  const kiGrid = Array.from({ length: 45 }, () => Array(25).fill(""));
  kiGrid[7][16] = "Excel";
  kiGrid[35][23] = "drive_excel_1";
  kiGrid[36][23] = "file_excel_1";
  kiGrid[37][23] = "Pipeline";
  kiGrid[39][23] = "1";
  kiGrid[40][23] = "Client,Job,Value,Start,End,Status";

  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      master_key_info_grid: kiGrid,
      data_chg_alert_grid: [],
      crm_raw_headers: ["Client", "Job", "Value", "Start", "End", "Status"], // Missing System ID column
      crm_google_bridge_grid: [],
      crm_excel_bridge_grid: [],
    },
  ];
  f.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(9541),
      client_id: f.clientId,
      client_name: f.clientName,
      external_id: "legacy-1",
      deal_name: "Retainer Alpha",
      company_name: "Acme Corp",
      project_code: "",
      revenue: 5000,
      sheet_row_num: 2,
      sort_order: 2,
      source_record_key: "Acme Corp|acme corp|retainer alpha",
      raw_row: ["Acme Corp", "Retainer Alpha", 5000, "1-Dec-26", "31-Mar-27", "80%"],
    },
  ];

  const harness = makeStrictHarness(f);
  const ctx = {
    clientId: f.clientId,
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    clientMode: "supabase",
    phase9CalcMode: "pure_relational",
    connectorPullMode: "native",
    stage1ReadMode: "pure_entity",
    gridStorageRetired: true,
  };

  let fetchCalled = false;
  const mockFetch = async () => {
    fetchCalled = true;
    throw new Error("Should not fetch when circuit breaker trips");
  };

  const res = await pullNativeCrmDeals(ctx, {
    tokenOverride: { accessToken: "fake-ms-token" },
    fetchImpl: mockFetch,
    persistToDb: true,
    skipComparisonRecompute: true,
  });

  assert.equal(res.success, false);
  assert.equal(res.blocked, true);
  assert.equal(res.syncBlocked, true);
  assert.match(String(res.lastError || ""), /circuit breaker tripped/i);
  assert.equal(fetchCalled, false, "Must fail closed before fetching external CRM or minting UUIDs");

  const { data: savedCfg } = await harness.supabase
    .from("pulse_master_sync_configs")
    .select("crm_excel_bridge_grid")
    .eq("client_id", f.clientId)
    .maybeSingle();
  assert.deepEqual(savedCfg?.crm_excel_bridge_grid || [], []);
});

test("Cat35.6: directRelationalProjection guards missing JobCosting Confirmed formulas and prevents K=0 cascade", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.tenant_key_info[0].direct_costs_mode = "Contractors";
  f.tables.tenant_key_info[0].job_costing_style = "JobCosting";
  f.tables.tenant_key_info[0].standard_charge_out_rate = 2750;
  f.tables.tenant_key_info[0].contractor_day_rate = 2000;

  const jcJobId = makeSyntheticUuid(9551);
  f.tables.pulse_jobs = [
    {
      id: jcJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      sort_order: 1,
      sheet_row_num: 2,
      sheet_child_row_count: 0,
      customer_name: "Transform UK",
      job_name: "Domains team way forward",
      project_code: makeSyntheticUuid(9552),
      revenue: 16500,
      direct_costs: 13650,
      vat_applicable: "Yes",
      job_type: "Project",
      product_line: "PL2",
      start_date: "1-Jul-26",
      end_date: "15-Sep-26",
      is_job_costing: true,
      jc_start_date: "1-Jul-26",
      jc_end_date: "15-Sep-26",
      jc_job_revenue: 16500,
      jc_contractor_costs: 12000,
      jc_external_costs: 0,
      jc_prop_succ_fee_pct: 0.1,
      raw_scalars: {
        0: "Transform UK",
        1: "Domains team way forward",
        5: "1-Jul-26",
        6: "15-Sep-26",
        8: 16500,
        10: 12000,
        19: 0.1,
        32: 16500,
        33: 13650,
        34: "Yes",
        35: "Project",
        36: "PL2",
        37: "1-Jul-26",
        38: "15-Sep-26",
      },
      custom_formulas: {
        "0:10": "=M2*KeyInfo!$D$13",
        "0:12": "=I2/KeyInfo!$D$12",
        "0:13": "=M2*KeyInfo!$D$13",
        "0:14": "=N2-K2",
        "0:20": "=(I2-Q2)*T2",
        "0:32": '=if(I2=0,"",I2)',
        "0:33": '=if(K2+Q2+U2=0,"",K2+Q2+U2)',
        "0:37": "=F2",
        "0:38": "=G2",
      },
      field_formulas: {},
      semantic_formulas: {},
      extra_fields: {},
      cell_notes: {},
    },
  ];
  f.tables.pulse_job_invoices = [];
  f.tables.pulse_job_expenses = [];
  f.tables.pulse_retainer_series = [];
  f.tables.pulse_retainer_periods = [];
  f.tables.pulse_sheet_bridge_layout_map = [];

  const harness = makeStrictHarness(f);
  const ctx = {
    clientId: f.clientId,
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    clientMode: "supabase",
    phase9CalcMode: "pure_relational",
    masterComputeMode: "grid",
  };

  const hdr = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: true });
  const baseRow = Array(108).fill("");
  baseRow[0] = "Transform UK";
  baseRow[1] = "Domains team way forward";
  baseRow[2] = f.tables.pulse_jobs[0].project_code;
  baseRow[10] = 12000;
  baseRow[12] = 6;
  baseRow[13] = 12000;
  baseRow[14] = 0;
  baseRow[32] = 16500;
  baseRow[33] = 12000;
  baseRow[34] = "Yes";
  baseRow[35] = "Project";
  baseRow[36] = "PL2";
  baseRow[37] = "1-Jul-26";
  baseRow[38] = "15-Sep-26";

  // Simulate broken Sheet: M, N, O, AH formulas were wiped (blank),
  // causing Col K (=M2*KeyInfo!$D$13) to evaluate to 0 on the Sheet while scalars AG/AL/AM remain intact.
  const brokenSheetVals = [...baseRow];
  brokenSheetVals[10] = 0;
  brokenSheetVals[12] = "";
  brokenSheetVals[13] = "";
  brokenSheetVals[14] = "";
  brokenSheetVals[33] = "";

  const brokenSheetForms = [...brokenSheetVals];
  brokenSheetForms[10] = "=M2*KeyInfo!$D$13";

  const supaForms = [...baseRow];
  supaForms[10] = "=M2*KeyInfo!$D$13";
  supaForms[12] = "=AG2/KeyInfo!$D$12";
  supaForms[13] = "=M2*KeyInfo!$D$13";
  supaForms[14] = "=N2-K2";
  supaForms[33] = '=if(K2+Q2=0,"",K2+Q2)';

  const merge = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: [hdr, baseRow],
    baselineNotes: {},
    sheetValues: [hdr, brokenSheetVals],
    sheetFormulas: [hdr, brokenSheetForms],
    sheetNotes: {},
    supaValues: [hdr, baseRow],
    supaFormulas: [hdr, supaForms],
    supaNotes: {},
    directRelationalProjection: true,
  });

  assert.equal(
    merge.inboundCellChanges.some((c) => c.col0 === 10),
    false,
    "Broken Col K (=M2*D13 evaluating to 0 because M2 is blank) must NOT pull 0 inbound"
  );
  assert.equal(merge.mergedValues[1][32], 16500, "Authoritative Supabase revenue must remain 16500");
  assert.equal(merge.mergedValues[1][33], 12000, "Authoritative Supabase direct_costs must remain 12000");
  assert.equal(merge.mergedValues[1][37], "1-Jul-26", "Authoritative Supabase start_date must remain preserved");
  assert.equal(merge.mergedValues[1][38], "15-Sep-26", "Authoritative Supabase end_date must remain preserved");

  await commitInboundBridgeMergesDirect({
    ctx,
    mergeResults: [{ tabName: "Confirmed", merge }],
    inboundAppliedTabs: ["Confirmed"],
    areBridgeCellsEquivalent,
    isBridgeTextOnlyCell: isBridgeTextOnlyCell_,
    isCellInEditableBridgePosition,
  });

  const { data: storedRows } = await harness.supabase
    .from("pulse_jobs")
    .select("revenue, direct_costs, start_date, end_date, jc_contractor_costs")
    .eq("id", jcJobId);
  assert.equal(storedRows?.[0]?.revenue, 16500);
  assert.equal(storedRows?.[0]?.direct_costs, 12000);
  assert.equal(storedRows?.[0]?.jc_contractor_costs, 12000);
  assert.equal(storedRows?.[0]?.start_date, "1-Jul-26");
  assert.equal(storedRows?.[0]?.end_date, "15-Sep-26");
});

test("Cat35.7: directRelationalProjection ignores static non-editable Pipeline AH & retired F:J values on Sheet", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.tenant_key_info[0].job_costing_style = "JobCosting";
  const pipeJobId = makeSyntheticUuid(9561);
  f.tables.pulse_jobs = [
    {
      id: pipeJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "pipeline",
      sort_order: 1,
      sheet_row_num: 3,
      sheet_child_row_count: 0,
      customer_name: "Channel 4",
      job_name: "Commercial Strategy",
      project_code: makeSyntheticUuid(9562),
      revenue: 55000,
      direct_costs: 45500,
      vat_applicable: "Yes",
      job_type: "Project",
      product_line: "PL1",
      start_date: "1-Feb-27",
      end_date: "31-Mar-27",
      is_job_costing: true,
      raw_scalars: { 0: "Channel 4", 1: "Commercial Strategy", 32: 55000, 33: 45500 },
      custom_formulas: {},
      field_formulas: {},
      semantic_formulas: {},
      extra_fields: {},
      cell_notes: {},
    },
  ];
  f.tables.pulse_job_invoices = [];
  f.tables.pulse_job_expenses = [];
  f.tables.pulse_retainer_series = [];
  f.tables.pulse_retainer_periods = [];
  f.tables.pulse_sheet_bridge_layout_map = [];

  const hdr = buildCanonicalJobTabHeaderRow("Pipeline", { isJobCosting: true });
  const supaRow = Array(108).fill("");
  supaRow[0] = "Channel 4";
  supaRow[1] = "Commercial Strategy";
  supaRow[32] = 55000;
  supaRow[33] = 45500;
  supaRow[37] = "1-Feb-27";
  supaRow[38] = "31-Mar-27";

  // Simulate shifted static Sheet row where non-editable AH (33) and retired F:J hold stale numbers
  const sheetRow = [...supaRow];
  sheetRow[8] = 1234;
  sheetRow[33] = 567;

  const merge = computeThreeWayTabMerge({
    tabName: "Pipeline",
    baselineValues: [hdr, [], supaRow],
    sheetValues: [hdr, [], sheetRow],
    sheetFormulas: [hdr, [], sheetRow], // No formulas on non-editable AH / retired F:J
    supaValues: [hdr, [], supaRow],
    supaFormulas: [hdr, [], supaRow],
    directRelationalProjection: true,
  });

  assert.equal(merge.mergedValues[2][32], 55000);
  assert.equal(merge.mergedValues[2][33], 45500, "Shifted static Sheet AH must NOT overwrite Supabase direct_costs");
  assert.equal(merge.mergedValues[2][37], "1-Feb-27");
  assert.equal(merge.mergedValues[2][38], "31-Mar-27");
});

test("Cat35.8: repackClientBridgeLayoutMap preserves Pipeline jobs starting at Row 3 instead of shifting to Row 6", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  const pipeJobId = makeSyntheticUuid(9571);
  f.tables.pulse_jobs = [
    {
      id: pipeJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "pipeline",
      sort_order: 0,
      sheet_row_num: 3,
      sheet_child_row_count: 0,
      customer_name: "Transform UK",
      job_name: "Advisory",
      project_code: makeSyntheticUuid(9572),
      revenue: 50000,
      direct_costs: 5000,
      vat_applicable: "Yes",
      job_type: "Project",
      product_line: "PL1",
      start_date: "1-May-26",
      end_date: "31-May-26",
      raw_scalars: {},
      custom_formulas: {},
      field_formulas: {},
      semantic_formulas: {},
      extra_fields: {},
      cell_notes: {},
    },
  ];
  f.tables.pulse_job_invoices = [];
  f.tables.pulse_job_expenses = [];
  f.tables.pulse_retainer_series = [];
  f.tables.pulse_retainer_periods = [];
  f.tables.pulse_sheet_bridge_layout_map = [
    {
      id: makeSyntheticUuid(9573),
      client_id: f.clientId,
      client_name: f.clientName,
      tab_name: "Pipeline",
      entity_type: "job",
      entity_id: pipeJobId,
      parent_entity_id: null,
      sheet_row_num: 3,
      child_row_count: 0,
      row_offset: 0,
      slot_index: null,
      sheet_cell_formulas: {},
      sheet_cell_notes: {},
      needs_repack: false,
      layout_metadata: {},
    },
  ];

  const harness = makeStrictHarness(f);
  const ctx = {
    clientId: f.clientId,
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    clientMode: "supabase",
    phase9CalcMode: "pure_relational",
    sheetBridgeMode: "live",
    _suppressBridgeOutbound: true,
  };

  const res = await repackClientBridgeLayoutMap(ctx, {
    tabNames: ["Pipeline"],
    recompute: false,
  });
  assert.equal(res.success, true);

  const { data: pipeRows } = await harness.supabase
    .from("pulse_jobs")
    .select("sheet_row_num")
    .eq("id", pipeJobId);
  assert.equal(pipeRows?.[0]?.sheet_row_num, 3, "Pipeline job starting at Row 3 must stay at Row 3");
});

test("Cat35.9: rewriteRow2TemplateFormula_ rewrites relative/col-absolute A1 refs while preserving fixed, cross-sheet, quoted, and numeric tokens", () => {
  const confDcRow2 =
    '=IF(OR(A2="", B2=""), "-",\n' +
    '  IF(AND(LEN(AL2)=0, N(AH2)=0), "-",\n' +
    '    IF(AJ2<>"Project", "NA",\n' +
    '      AH2 - (N(BY2) + N(CF2) + N(CM2)) - (SUMIFS(BY:BY, A:A, A2, B:B, B2, AL:AL, "") + SUMIFS(CF:CF, A:A, A2, B:B, B2, AL:AL, "") + SUMIFS(CM:CM, A:A, A2, B:B, B2, AL:AL, ""))\n' +
    "    )\n" +
    "  )\n" +
    ")";
  const confBwRow2 =
    '=IF(OR(A2="", B2=""), "-",\n' +
    '  IF(AND(LEN(AL2)=0, N(AG2)=0, N(R2)=0), "-",\n' +
    '    IF(AJ2<>"Project", "NA",\n' +
    '      (N(AG2) + N(R2)) - (N(AP2) + N(AW2) + N(BD2)) - (SUMIFS(AP:AP, A:A, A2, B:B, B2, AL:AL, "") + SUMIFS(AW:AW, A:A, A2, B:B, B2, AL:AL, "") + SUMIFS(BD:BD, A:A, A2, B:B, B2, AL:AL, ""))\n' +
    "    )\n" +
    "  )\n" +
    ")";
  const pipeDcRow50 = confDcRow2.replaceAll("2", "50");
  const pipeBwRow50 =
    '=IF(OR(A50="", B50=""), "-",\n' +
    '  IF(AND(LEN(AL50)=0, N(AG50)=0), "-",\n' +
    '    IF(AJ50<>"Project", "NA",\n' +
    '      AG50 - (N(AP50) + N(AW50) + N(BD50)) - (SUMIFS(AP:AP, A:A, A50, B:B, B50, AL:AL, "") + SUMIFS(AW:AW, A:A, A50, B:B, B50, AL:AL, "") + SUMIFS(BD:BD, A:A, A50, B:B, B50, AL:AL, ""))\n' +
    "    )\n" +
    "  )\n" +
    ")";

  for (const target of [3, 51, 800]) {
    const dcOut = rewriteRow2TemplateFormula_(confDcRow2, target, 2);
    assert.ok(dcOut.includes(`OR(A${target}="", B${target}="")`));
    assert.ok(dcOut.includes(`AND(LEN(AL${target})=0, N(AH${target})=0)`));
    assert.ok(dcOut.includes(`AJ${target}<>"Project"`));
    assert.ok(dcOut.includes(`AH${target} - (N(BY${target}) + N(CF${target}) + N(CM${target}))`));
    assert.ok(dcOut.includes(`SUMIFS(CM:CM, A:A, A${target}, B:B, B${target}, AL:AL, "")`));
    assert.equal(/\b[A-Z]+2\b/.test(dcOut), false, `Confirmed DC row ${target} must not retain Row 2 refs`);

    const bwOut = rewriteRow2TemplateFormula_(confBwRow2, target, 2);
    assert.ok(bwOut.includes(`AND(LEN(AL${target})=0, N(AG${target})=0, N(R${target})=0)`));
    assert.ok(bwOut.includes(`(N(AG${target}) + N(R${target})) - (N(AP${target}) + N(AW${target}) + N(BD${target}))`));
    assert.equal(/\b[A-Z]+2\b/.test(bwOut), false, `Confirmed BW row ${target} must not retain Row 2 refs`);

    const pDcOut = rewriteRow2TemplateFormula_(pipeDcRow50, target, 50);
    assert.ok(pDcOut.includes(`OR(A${target}="", B${target}="")`));
    assert.equal(/\b[A-Z]+50\b/.test(pDcOut), false, `Pipeline DC row ${target} must not retain Row 50 refs`);

    const pBwOut = rewriteRow2TemplateFormula_(pipeBwRow50, target, 50);
    assert.ok(pBwOut.includes(`AG${target} - (N(AP${target}) + N(AW${target}) + N(BD${target}))`));
    assert.equal(/\b[A-Z]+50\b/.test(pBwOut), false, `Pipeline BW row ${target} must not retain Row 50 refs`);
  }

  const edgeFormula =
    '=ROUND($A2 + A$2 + $A$2 + A20 + KeyInfo!$D$2 + \'Other Sheet\'!A2 + IF(A2="A2", 2, 0), 2)';
  const edgeOut = rewriteRow2TemplateFormula_(edgeFormula, 15, 2);
  assert.equal(
    edgeOut,
    '=ROUND($A15 + A$2 + $A$2 + A20 + KeyInfo!$D$2 + \'Other Sheet\'!A2 + IF(A15="A2", 2, 0), 2)'
  );

  const logFormula = "=LOG10(A10)+B10";
  assert.equal(rewriteRow2TemplateFormula_(logFormula, 42, 10), "=LOG10(A42)+B42");
});

test("Cat35.10: extractCanonicalJobTabFormulaTemplates_ skips stuck-row formulas and selects self-consistent row", () => {
  const stuckFormula = '=IF(OR(A50="", B50=""), "-", AH50)';
  const goodBwRow4 = '=IF(OR(A4="", B4=""), "-", AG4)';
  const goodDcRow4 = '=IF(OR(A4="", B4=""), "-", AH4)';

  const grid = Array.from({ length: 6 }, () => []);
  grid[1] = []; // Row 2
  grid[1][74] = stuckFormula;
  grid[1][106] = stuckFormula;
  grid[2] = []; // Row 3
  grid[2][74] = stuckFormula;
  grid[2][106] = stuckFormula;
  grid[3] = []; // Row 4
  grid[3][74] = goodBwRow4;
  grid[3][106] = goodDcRow4;

  const picked = extractCanonicalJobTabFormulaTemplates_(grid);
  assert.deepEqual(picked.canonicalBwTemplate, { row1: 4, formula: goodBwRow4 });
  assert.deepEqual(picked.canonicalDcTemplate, { row1: 4, formula: goodDcRow4 });

  const allStuck = Array.from({ length: 5 }, () => []);
  allStuck[1][74] = stuckFormula;
  allStuck[1][106] = stuckFormula;
  const none = extractCanonicalJobTabFormulaTemplates_(allStuck);
  assert.equal(none.canonicalBwTemplate, null);
  assert.equal(none.canonicalDcTemplate, null);
});

test("Cat35.11: buildCanonicalInsertedRowFormulaRequests_ rewrites BW/DC template refs to each inserted row", () => {
  const bwRow2 = '=IF(OR(A2="", B2=""), "-", (N(AG2)+N(R2))-(N(AP2)+N(AW2)+N(BD2)))';
  const dcRow2 = '=IF(OR(A2="", B2=""), "-", AH2-(N(BY2)+N(CF2)+N(CM2)))';
  const reqs = buildCanonicalInsertedRowFormulaRequests_({
    tabName: "Confirmed",
    sheetId: 123,
    startIndex: 155, // Row 156 (0-indexed 155)
    endIndex: 160,   // Rows 156..160
    isJobCosting: true,
    canonicalBwTemplate: { row1: 2, formula: bwRow2 },
    canonicalDcTemplate: { row1: 2, formula: dcRow2 },
  });

  const bwReqs = reqs.filter((r) => r.updateCells?.range?.startColumnIndex === 74);
  const dcReqs = reqs.filter((r) => r.updateCells?.range?.startColumnIndex === 106);
  assert.equal(bwReqs.length, 5);
  assert.equal(dcReqs.length, 5);

  for (let i = 0; i < 5; i++) {
    const r1 = 156 + i;
    const bwF = bwReqs[i].updateCells.rows[0].values[0].userEnteredValue.formulaValue;
    const dcF = dcReqs[i].updateCells.rows[0].values[0].userEnteredValue.formulaValue;
    assert.ok(bwF.includes(`OR(A${r1}="", B${r1}="")`), `BW row ${r1} mismatch: ${bwF}`);
    assert.ok(bwF.includes(`(N(AG${r1})+N(R${r1}))`), `BW row ${r1} AG/R mismatch: ${bwF}`);
    assert.ok(dcF.includes(`OR(A${r1}="", B${r1}="")`), `DC row ${r1} mismatch: ${dcF}`);
    assert.ok(dcF.includes(`AH${r1}-(N(BY${r1})+N(CF${r1})+N(CM${r1}))`), `DC row ${r1} AH/BY mismatch: ${dcF}`);
  }
});

test("Cat35.12 (Phase 1 Unification): Col AG custom formula chain, bridge editability bounds, and BC/FI directCostsMismatch suppression", async () => {
  const { evaluateJobSemanticFormulasInMemory } = await import(
    "../../services/sheetBridge/sheetBridgeFormulaCompiler.js"
  );
  const { evaluateRelationalCrmDomain } = await import("../../services/relationalComparisonEngine.js");
  const { buildMasterComparisonSeedGridsFromBundle } = await import("../../services/relationalMasterService.js");
  const { loadPureAutomatorRepo } = await import("../../services/automators/relationalAutomatorRepo.js");

  // 1. Custom Col AG formula (=9750-AG37 style) feeding M (=AG/D12) -> K (=M*D13) -> AH (=if(K+Q=0,"",K+Q))
  const peerJob = {
    id: makeSyntheticUuid(9590),
    tab_type: "confirmed",
    sheet_row_num: 37,
    is_job_costing: true,
    revenue: 6555,
    raw_scalars: {},
    semantic_formulas: {},
  };
  const customAgJob = {
    id: makeSyntheticUuid(9591),
    tab_type: "confirmed",
    sheet_row_num: 38,
    is_job_costing: true,
    revenue: 0,
    jc_external_costs: 100,
    direct_costs: 0,
    raw_scalars: {},
    custom_formulas: {
      "0:32": "=43750+31500",
    },
    semantic_formulas: {
      revenue: `=9750-@{job_ref.${peerJob.id}.revenue}`,
      jc_equiv_days: "=@{job.revenue}/@{keyinfo.standard_charge_out_rate}",
      jc_contractor_costs: "=@{job.jc_equiv_days}*@{keyinfo.contractor_day_rate}",
      jc_equiv_contractor_costs: "=@{job.jc_equiv_days}*@{keyinfo.contractor_day_rate}",
      jc_contractor_costs_check: "=@{job.jc_equiv_contractor_costs}-@{job.jc_contractor_costs}",
      direct_costs: '=if(@{job.jc_contractor_costs}+@{job.jc_external_costs}=0,"",@{job.jc_contractor_costs}+@{job.jc_external_costs})',
    },
  };
  const evalChain = evaluateJobSemanticFormulasInMemory({
    job: customAgJob,
    tenantKeyInfo: { standard_charge_out_rate: 2750, contractor_day_rate: 2000 },
    peerData: {
      jobsById: new Map([
        [peerJob.id, peerJob],
        [customAgJob.id, customAgJob],
      ]),
    },
  });
  assert.equal(evalChain.job.revenue, 3195, "9750 - 6555 evaluates AG revenue cleanly");
  assert.ok(Math.abs(evalChain.job.jc_contractor_costs - (3195 / 2750) * 2000) < 0.02);
  assert.ok(Math.abs(evalChain.job.direct_costs - ((3195 / 2750) * 2000 + 100)) < 0.02);

  // 2. isCellInEditableBridgePosition allows AG/AL/AM/AN (32,37,38,39) & K/Q/R while blocking retired & formula cols
  for (const editableCol of [10, 16, 17, 32, 37, 38, 39]) {
    assert.equal(
      isCellInEditableBridgePosition("Confirmed", 2, editableCol, { isJobCosting: true }),
      true,
      `Confirmed JC col ${editableCol} must be editable in bridge`
    );
  }
  assert.equal(isCellInEditableBridgePosition("Pipeline", 2, 17, { isJobCosting: true }), false, "Pipeline Col R stays blocked");
  for (const blockedCol of [5, 6, 7, 8, 9, 12, 13, 14, 19, 20, 21, 23, 24, 27, 33]) {
    assert.equal(
      isCellInEditableBridgePosition("Confirmed", 2, blockedCol, { isJobCosting: true }),
      false,
      `Confirmed JC col ${blockedCol} must be blocked in bridge`
    );
  }

  // 3. CRMComp evaluation suppresses directCostsMismatch (BC Left & FI Right) on Job Costing
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.tenant_key_info[0].job_costing_style = "JobCosting";
  const jobIdConf = makeSyntheticUuid(9592);
  const jobIdPipe = makeSyntheticUuid(9593);
  f.tables.pulse_jobs = [
    {
      ...f.tables.pulse_jobs[0],
      id: jobIdConf,
      tab_type: "confirmed",
      sheet_row_num: 2,
      project_code: "JC-CONF-DC",
      revenue: 10000,
      direct_costs: 7272.73,
      start_date: "1-Aug-26",
      end_date: "31-Oct-26",
      is_job_costing: true,
    },
    {
      ...f.tables.pulse_jobs[1],
      id: jobIdPipe,
      tab_type: "pipeline",
      sheet_row_num: 3,
      project_code: "JC-PIPE-DC",
      revenue: 10000,
      direct_costs: 7272.73,
      start_date: "1-Sep-26",
      end_date: "30-Nov-26",
      likelihood_pct: 0.5,
      is_job_costing: true,
    },
  ];
  f.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(9594),
      client_id: f.clientId,
      client_name: f.clientName,
      project_code: "JC-CONF-DC",
      company_name: "Conf Co",
      deal_name: "Conf Job",
      revenue: 10000,
      direct_costs: 0,
      start_date: "2026-08-01",
      end_date: "2026-10-31",
      likelihood: 1,
      stage: "Won",
      deal_type: "Project",
      raw_row: ["Conf Co", "Conf Job", "JC-CONF-DC", 10000, 0, "2026-08-01", "2026-10-31", 1, "Won", "Project", "", "", "", "Yes", ""],
    },
    {
      id: makeSyntheticUuid(9595),
      client_id: f.clientId,
      client_name: f.clientName,
      project_code: "JC-PIPE-DC",
      company_name: "Pipe Co",
      deal_name: "Pipe Job",
      revenue: 10000,
      direct_costs: 0,
      start_date: "2026-09-01",
      end_date: "2026-11-30",
      likelihood: 0.5,
      stage: "Proposal",
      deal_type: "Project",
      raw_row: ["Pipe Co", "Pipe Job", "JC-PIPE-DC", 10000, 0, "2026-09-01", "2026-11-30", 0.5, "Proposal", "Project", "", "", "", "Yes", ""],
    },
  ];

  const { resolveSupabaseSheetContext } = await import("../../services/masterEngineService.js");
  makeStrictHarness(f);
  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  const repo = await loadPureAutomatorRepo(ctx, { includeConfirmed: true, includePipeline: true, includeMasterTables: ["crmDeals"] });
  const seed = buildMasterComparisonSeedGridsFromBundle(repo.masterBundle);
  const crmEval = evaluateRelationalCrmDomain({
    clientId: repo.clientId,
    clientName: repo.clientName,
    masterBundle: repo.masterBundle,
    confCalcsGrid: [],
    pipeCalcsGrid: [],
    dataChgAlertGrid: repo.masterBundle.config.data_chg_alert_grid,
    keyInfoGrid: repo.masterBundle.config.master_key_info_grid,
    crmListSeed: seed.CRMList,
    crmCompSeed: seed.CRMComp,
    crmMode: "Both",
    entityInputs: repo.buildComparisonEntityInputs(),
  });
  for (const row of crmEval.flaggedRows) {
    assert.equal(row.discrepancy_flags.directCostsMismatch, false, `JC row ${row.entity_key} must suppress directCostsMismatch`);
  }
});
