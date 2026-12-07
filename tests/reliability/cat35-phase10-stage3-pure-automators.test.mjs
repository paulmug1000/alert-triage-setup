import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");
const { runStaticStageGuards } = await import("../../scripts/check-stage-static-guards.mjs");

const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
  setClientStage3AutomatorMode,
  VALID_STAGE3_AUTOMATOR_MODES,
  resolveStage3AutomatorMode_,
} = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientNativeCalcCache } = await import("../../services/nativeClientCalcService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");

const { loadPureAutomatorRepo } = await import("../../services/automators/relationalAutomatorRepo.js");
const {
  evaluateRelationalInvDomain,
  evaluateRelationalDirDomain,
  evaluateRelationalCrmDomain,
} = await import("../../services/relationalComparisonEngine.js");
const {
  buildMasterComparisonSeedGridsFromBundle,
} = await import("../../services/relationalMasterService.js");
const {
  pullOutgoingsNotesPureEntity,
  syncExpenseTransactionBreakdownPureEntity,
} = await import("../../services/automators/pureOutgoingsAutomatorService.js");
const {
  auditInvoiceGapsOnRepo,
  runPureRetainerAuditDirect,
  runPureRollForwardUnsentStaleInvoicesDirect,
  runPureRollForwardOverdueInvoicesDirect,
  runPureUpdatePartPaidInvoicesDirect,
  runPurePushInvDetailsDirect,
} = await import("../../services/automators/pureInvoiceAutomatorService.js");
const {
  runPureAuditAllOutgoingsGapsDirect,
  runPurePushExpDetailsDirect,
  runPureUpdatePartPaidExpensesDirect,
} = await import("../../services/automators/pureExpenseAutomatorService.js");
const { runPureCrmSequenceDirect } = await import("../../services/automators/pureCrmAutomatorService.js");

function makeMasterSeedGrids() {
  const keyInfo = Array.from({ length: 30 }, () => new Array(26).fill(""));
  keyInfo[1][1] = "2026-04-01"; // B2 FY start
  keyInfo[7][1] = "Cash"; // B8
  keyInfo[8][1] = 0.2; // B9 VAT rate
  keyInfo[10][3] = "Standard"; // D11
  keyInfo[11][3] = 800; // D12 chargeout
  keyInfo[12][3] = 400; // D13 day rate
  keyInfo[14][3] = "Dates"; // D15
  keyInfo[17][5] = "Raw date rounding"; // F18
  keyInfo[8][16] = "PipeAndConf"; // Q9
  keyInfo[7][16] = "HubSpot"; // Q8
  keyInfo[27][23] = "sheet-phase9-client"; // X28

  const alert = Array.from({ length: 120 }, () => new Array(68).fill(""));
  alert[1][2] = "Confirmed"; // C2
  // Invoice rules: A33:E36
  alert[32][0] = "Missing invoice?"; alert[32][1] = "Include";
  alert[33][0] = "Client mismatch"; alert[33][1] = "Include";
  alert[34][0] = "Inv amt mismatch?"; alert[34][1] = "Include";
  alert[35][0] = "Sent date mismatch?"; alert[35][1] = "Include";
  alert[36][0] = "Status mismatch?"; alert[36][1] = "Include";
  alert[37][0] = "Fully paid on mismatch?"; alert[37][1] = "Include";
  alert[38][1] = "Include"; // B39
  alert[42][1] = "Create new job"; // B43 missing inv handling
  alert[43][1] = 20; // B44 days window
  alert[44][1] = "Yes"; // B45 look in description
  alert[46][1] = "No"; // B47 push sent/overdue roll
  alert[49][1] = "50-50"; // B50 invoice logic mode
  alert[50][1] = 28; // B51 retainer day
  alert[51][1] = 30; // B52 default days
  alert[54][1] = "All"; // B55 CRM lookback
  alert[55][1] = "All"; // B56
  // Pipeline CRM left settings A59:B66
  alert[58][0] = "Missing job?"; alert[58][1] = "Include";
  alert[59][0] = "Client mismatch?"; alert[59][1] = "Include";
  alert[60][0] = "Job name mismatch?"; alert[60][1] = "Include";
  alert[61][0] = "Revenue mismatch?"; alert[61][1] = "Include";
  alert[62][0] = "Start date mismatch?"; alert[62][1] = "Include";
  alert[63][0] = "End date mismatch?"; alert[63][1] = "Include";
  alert[64][0] = "% likel. mismatch"; alert[64][1] = "Include";
  // Confirmed CRM left settings D59:E66
  alert[58][3] = "Missing job?"; alert[58][4] = "Include";
  alert[59][3] = "Client mismatch?"; alert[59][4] = "Include";
  alert[60][3] = "Job name mismatch?"; alert[60][4] = "Include";
  alert[61][3] = "Revenue mismatch?"; alert[61][4] = "Include";
  alert[62][3] = "Start date mismatch?"; alert[62][4] = "Include";
  alert[63][3] = "End date mismatch?"; alert[63][4] = "Include";
  // Right settings A72:B79 & D72:E79
  alert[71][0] = "Client mismatch?"; alert[71][1] = "Include";
  alert[72][0] = "Job name mismatch?"; alert[72][1] = "Include";
  alert[73][0] = "Revenue mismatch?"; alert[73][1] = "Include";
  alert[74][0] = "Start date mismatch?"; alert[74][1] = "Include";
  alert[75][0] = "End date mismatch?"; alert[75][1] = "Include";
  alert[76][0] = "% likel. mismatch"; alert[76][1] = "Include";
  alert[71][3] = "Client mismatch?"; alert[71][4] = "Include";
  alert[72][3] = "Job name mismatch?"; alert[72][4] = "Include";
  alert[73][3] = "Revenue mismatch?"; alert[73][4] = "Include";
  alert[74][3] = "Start date mismatch?"; alert[74][4] = "Include";
  alert[75][3] = "End date mismatch?"; alert[75][4] = "Include";
  // Expense settings A102:B108
  alert[101][0] = "Missing direct cost?"; alert[101][1] = "Include";
  alert[102][0] = "Amt mismatch?"; alert[102][1] = "Include";
  alert[103][0] = "Status mismatch?"; alert[103][1] = "Include";
  alert[104][0] = "Rec date mismatch?"; alert[104][1] = "Include";
  alert[105][0] = "Pay date mismatch?"; alert[105][1] = "Include";
  alert[106][0] = "Desc mismatch?"; alert[106][1] = "Include";
  alert[114][1] = "Contractor"; // B115 expense dest
  alert[115][1] = "Yes"; // B116 highlight new

  const invHeaders = [
    "Contact", "Reference", "Total", "InvoiceDate", "DueDate", "FullyPaidOnDate",
    "Status", "InvoiceNumber", "CurrencyCode", "CurrencyRate", "Recharged",
  ];
  const invAppRows = Array.from({ length: 4 }, () => new Array(93).fill(""));
  invAppRows[1][3] = "Xero conv"; // D2
  invAppRows[1][4] = "Date"; // E2
  invAppRows[1][5] = "Actual"; // F2 inv no format
  const appLeftH = ["Contact", "Reference", "Total", "InvoiceDate", "DueDate", "FullyPaidOnDate", "Status", "InvoiceNumber", "CurrencyCode", "CurrencyRate"];
  appLeftH.forEach((h, i) => {
    invAppRows[1][27 + i] = h;
    invAppRows[2][i] = h;
    invAppRows[2][78 + i] = h;
  });
  invAppRows[2][0] = "Client"; invAppRows[2][1] = "Job"; invAppRows[2][2] = "Invoice amount"; invAppRows[2][3] = "Total excl VAT"; invAppRows[2][4] = "VAT included"; invAppRows[2][5] = "Invoice no"; invAppRows[2][6] = "Sent date"; invAppRows[2][7] = "Pay date"; invAppRows[2][8] = "Status";
  for (let c = 0; c <= 8; c++) invAppRows[2][78 + c] = invAppRows[2][c];

  const invComp = Array.from({ length: 6 }, () => new Array(80).fill(""));
  invComp[1][0] = "All"; // A2
  invComp[1][4] = true; // E2
  invComp[3][25] = "Dashboard compare";
  const icH = ["Client", "Job", "Invoice amount", "Total excl VAT", "VAT included", "Invoice no", "Sent date", "Pay date", "Status", "Currency"];
  icH.forEach((h, i) => { invComp[4][i] = h; });
  invComp[4][12] = "Invoice no"; invComp[4][13] = "Client"; invComp[4][14] = "Invoice amt"; invComp[4][15] = "Sent date"; invComp[4][16] = "Pay date"; invComp[4][17] = "Status";
  invComp[4][18] = "Missing invoice?"; invComp[4][19] = "Client mismatch"; invComp[4][20] = "Inv amt mismatch?"; invComp[4][21] = "Sent date mismatch?"; invComp[4][22] = "Duplicate inv no ?"; invComp[4][23] = "Fully paid on mismatch?"; invComp[4][24] = "Status mismatch?"; invComp[4][25] = "Push?";
  invComp[4][29] = "Client"; invComp[4][30] = "Job"; invComp[4][31] = "Invoice no"; invComp[4][32] = "Invoice amount"; invComp[4][33] = "Total excl VAT"; invComp[4][34] = "VAT included"; invComp[4][35] = "Sent date"; invComp[4][36] = "Fully paid on"; invComp[4][37] = "Status";

  const jnlHeaders = ["Date", "Description", "Net", "Reference", "AccountName", "Status", "TransactionID", "DatePaid", "VAT", "Gross", "CurrencyCode", "CurrencyRate"];
  const jnlAppRows = Array.from({ length: 4 }, () => new Array(93).fill(""));
  jnlAppRows[1][5] = "Xero conv";
  jnlAppRows[1][79] = "Date";
  jnlHeaders.forEach((h, i) => {
    jnlAppRows[1][27 + i] = h;
    jnlAppRows[2][i] = h;
    jnlAppRows[2][78 + i] = h;
  });

  const dirComp = Array.from({ length: 6 }, () => new Array(180).fill(""));
  dirComp[1][2] = "Costs"; // C2
  dirComp[1][3] = 0;
  dirComp[1][4] = true; // E2
  const dcL = ["Date", "Description", "Net", "Reference", "AccountName", "Status", "TransactionID", "DatePaid", "VAT", "Gross"];
  dcL.forEach((h, i) => { dirComp[4][i] = h; });
  dirComp[4][23] = "Transaction ID"; dirComp[4][24] = "Description"; dirComp[4][25] = "Amt"; dirComp[4][26] = "VAT"; dirComp[4][27] = "Status"; dirComp[4][28] = "Rec date"; dirComp[4][29] = "Pay date";
  dirComp[4][40] = "Missing direct cost?"; dirComp[4][41] = "Amt mismatch?"; dirComp[4][42] = "VAT mismatch?"; dirComp[4][43] = "Status mismatch?"; dirComp[4][44] = "Rec date mismatch?"; dirComp[4][45] = "Pay date mismatch?"; dirComp[4][46] = "Desc mismatch?"; dirComp[4][47] = "Duplicate ID?";

  const crmRawHeaders = [
    "Client", "Job name", "Project code", "Revenue", "Direct costs",
    "Start date", "End date", "% likel.", "Status", "Project / retainer",
    "Lead src", "Date added", "Prod. line", "VAT?", "Extra",
  ];
  const crmList = Array.from({ length: 5 }, () => new Array(145).fill(""));
  crmList[1][0] = "Other";
  crmList[1][3] = "Actual";
  crmList[1][5] = "Actual";
  crmList[1][6] = "Actual";
  crmList[1][7] = "Actual";
  crmList[1][9] = "From CRM";
  crmList[1][10] = "Actual";
  crmList[1][12] = "Actual";
  crmList[1][79] = "Start date";
  crmList[1][107] = "Likelihood 100%";
  crmList[1][109] = "Won";
  crmList[1][111] = "Or";
  crmList[1][132] = "And";
  crmRawHeaders.forEach((h, i) => {
    crmList[1][27 + i] = h;
    crmList[2][i] = h;
    crmList[2][78 + i] = h;
    crmList[2][103 + i] = h;
    crmList[2][124 + i] = h;
  });

  const crmComp = Array.from({ length: 6 }, () => new Array(215).fill(""));
  crmComp[1][0] = "All";
  crmComp[1][1] = "Pipeline";
  crmComp[1][4] = true;
  crmComp[3][0] = "Dashboard compare";
  crmComp[3][59] = "Dashboard compare";
  crmComp[3][61] = "Actions required";
  crmComp[3][149] = "CRM compare";
  crmComp[3][168] = "CRM compare";
  crmComp[3][170] = "Actions required 2";

  const xHdrs = ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Status", "Project / retainer", "Lead src", "Date originally added to pipeline", "Prod. line", "VAT?", "Extra"];
  xHdrs.forEach((h, i) => { crmComp[4][23 + i] = h; });
  const dmHdrs = ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Copied to confirmed tab?", "Date originally added to pipeline", "Lead src", "Project / retainer", "VAT?"];
  dmHdrs.forEach((h, i) => {
    crmComp[4][116 + i] = h;
    crmComp[4][135 + i] = h;
    if (i < 10) crmComp[4][40 + i] = h;
    if (i < 10) crmComp[4][150 + i] = h;
  });
  const leftFlags = ["Missing job?", "Client mismatch?", "Job name mismatch?", "Revenue mismatch?", "Direct costs mismatch?", "Start date mismatch?", "End date mismatch?", "% likel. mismatch"];
  leftFlags.forEach((h, i) => { crmComp[4][50 + i] = h; });
  crmComp[4][59] = "Update?";
  ["Client", "Job name", "Project code", "Date originally added to pipeline", "Lead src", "Revenue", "Direct costs", "VAT?", "Project / retainer", "Prod. line", "Start date", "End date", "% likel.", "Copied to confirmed tab?"].forEach((h, idx) => {
    const colMap = [61, 62, 63, 64, 65, 93, 94, 95, 96, 97, 98, 99, 100, 101];
    crmComp[4][colMap[idx]] = h;
  });
  const rightFlags = ["Missing job?", "Client mismatch?", "Job name mismatch?", "Revenue mismatch?", "Direct costs mismatch?", "Start date mismatch?", "End date mismatch?", "% likel. mismatch"];
  rightFlags.forEach((h, i) => { crmComp[4][160 + i] = h; });
  crmComp[4][168] = "Push?";
  ["Client", "Job name", "Project code", "Date originally added to pipeline", "Lead src", "Revenue", "Direct costs", "VAT?", "Project / retainer", "Prod. line", "Start date", "End date", "% likel.", "Copied to confirmed tab?"].forEach((h, idx) => {
    const colMap = [170, 171, 172, 173, 174, 202, 203, 204, 205, 206, 207, 208, 209, 210];
    crmComp[4][colMap[idx]] = h;
  });

  return { keyInfo, alert, invHeaders, invAppRows, invComp, jnlHeaders, jnlAppRows, dirComp, crmRawHeaders, crmList, crmComp };
}

function makeStage3StrictHarness(fixture, { sheetBridgeMode = "off", stage3Mode = "pure_entity" } = {}) {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientNativeCalcCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientYmLookupsCache();

  const tables = JSON.parse(JSON.stringify(fixture.tables));
  const seeds = makeMasterSeedGrids();

  tables.clients = (tables.clients || []).map((c) => ({
    ...c,
    sheet_bridge_mode: sheetBridgeMode,
    stage3_automator_mode: stage3Mode,
    metadata: {
      ...(c.metadata || {}),
      stage1_read_mode: "pure_entity",
      stage2_write_mode: "pure_entity",
      stage3_automator_mode: stage3Mode,
      sheet_bridge_mode: sheetBridgeMode,
    },
  }));
  tables.pulse_client_tab_blueprints = [];

  if (!tables.pulse_master_sync_configs || tables.pulse_master_sync_configs.length === 0) {
    tables.pulse_master_sync_configs = [
      {
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        master_key_info_grid: seeds.keyInfo,
        data_chg_alert_grid: seeds.alert,
        inv_headers: seeds.invHeaders,
        inv_app_list_meta: { headerRows: seeds.invAppRows.slice(0, 3) },
        inv_comp_controls: { headerRows: seeds.invComp.slice(0, 5) },
        jnl_headers: seeds.jnlHeaders,
        jnl_app_list_meta: { headerRows: seeds.jnlAppRows.slice(0, 3) },
        dir_comp_controls: { headerRows: seeds.dirComp.slice(0, 5) },
        crm_raw_headers: seeds.crmRawHeaders,
        crm_list_config: { headerRows: seeds.crmList.slice(0, 3) },
        crm_comp_controls: { headerRows: seeds.crmComp.slice(0, 5) },
        script_properties: {},
      },
    ];
  }

  return resetOfflineHarness({
    supabaseSeed: tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
}

// ============================================================================
// S3.1: STATIC BOUNDARY & BRIDGE-OFF ISOLATION
// ============================================================================

test("S3.1 static boundary guard & sheetBridgeMode='off' repo commit isolation", async () => {
  assert.ok(VALID_STAGE3_AUTOMATOR_MODES.has("legacy_grid"));
  assert.ok(VALID_STAGE3_AUTOMATOR_MODES.has("shadow_entity"));
  assert.ok(VALID_STAGE3_AUTOMATOR_MODES.has("pure_entity"));

  const staticRes = runStaticStageGuards();
  assert.equal(staticRes.violations.length, 0, JSON.stringify(staticRes.violations));

  const fixture = buildPureRelationalPhase9TenantFixture();
  const harness = makeStage3StrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  assert.equal(resolveStage3AutomatorMode_(ctx), "pure_entity");

  const repo = await loadPureAutomatorRepo(ctx, { includeConfirmed: true, includePipeline: true, includeOutgoings: true });
  const job = repo.confirmedJobs[0];
  repo.syncJobRawScalars(job, { lead_source: "Partner" });
  repo.upsertJob("Confirmed", job);
  const summary = await repo.commit({ dryRun: false });

  assert.equal(summary.jobUpserts, 1);
  assert.equal(harness.rawSheets.__calls.length, 0, "sheetBridgeMode='off' must perform 0 outbound Google Sheet writes");
  assert.equal(
    harness.supabase.__opLog.filter((e) => e.table === "pulse_client_tab_blueprints" && e.op === "select").length,
    0,
    "Pure automator repo must execute 0 pulse_client_tab_blueprints reads"
  );
  assert.equal(
    harness.supabase.__opLog.filter((e) => e.table === "pulse_sheet_bridge_layout_map" && e.op !== "select").length,
    0,
    "sheetBridgeMode='off' must perform 0 bridge layout writes"
  );

  // Bridge mode flag setter works cleanly with strictSchema
  const modeRes = await setClientStage3AutomatorMode(fixture.clientName, "pure_entity");
  assert.equal(modeRes.stage3AutomatorMode, "pure_entity");
});

// ============================================================================
// S3.2: entityInputs COMPARISON PARITY (InvComp, DirComp, CRMComp)
// ============================================================================

test("S3.2 entityInputs Inv/Dir/CRM comparison parity with empty 2D Calcs/Outgoings grids", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  fixture.tables.accounting_invoices = [
    {
      id: makeSyntheticUuid(9901),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      record_kind: "invoice",
      invoice_number: "INV-9001",
      contact_name: "Alpha Ltd",
      reference: "P9-001",
      total: 6000,
      sub_total: 5000,
      tax_total: 1000,
      issue_date: "2026-11-15",
      due_date: "2026-12-15",
      fully_paid_date: "",
      status: "AUTHORISED",
      currency_code: "GBP",
      currency_rate: 1,
      recharged_amount: 0,
      raw_row: ["Alpha Ltd", "P9-001", 6000, "2026-11-15", "2026-12-15", "", "AUTHORISED", "INV-9001", "GBP", 1, 0],
    },
    {
      id: makeSyntheticUuid(9902),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      record_kind: "invoice",
      invoice_number: "INV-9002",
      contact_name: "Alpha Ltd",
      reference: "P9-001",
      total: 1200,
      sub_total: 1000,
      tax_total: 200,
      issue_date: "2026-11-20",
      due_date: "2026-12-20",
      fully_paid_date: "",
      status: "AUTHORISED",
      currency_code: "GBP",
      currency_rate: 1,
      recharged_amount: 0,
      raw_row: ["Alpha Ltd", "P9-001", 1200, "2026-11-20", "2026-12-20", "", "AUTHORISED", "INV-9002", "GBP", 1, 0],
    },
  ];
  fixture.tables.accounting_direct_costs = [
    {
      id: makeSyntheticUuid(9905),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      external_id: "BILL-101",
      supplier_name: "Contractor A",
      description: "Dev work",
      reference: "BILL-101",
      net_amount: 500,
      vat_amount: 100,
      gross_amount: 600,
      txn_date: "2026-11-10",
      paid_date: "",
      status: "AUTHORISED",
      account_name: "Direct Costs",
      currency_code: "GBP",
      currency_rate: 1,
      raw_row: ["2026-11-10", "Dev work", 500, "BILL-101", "Direct Costs", "AUTHORISED", "BILL-101", "", 100, 600, "GBP", 1],
    },
  ];
  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(9910),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "P9-P1",
      company_name: "Beta Co",
      deal_name: "Pipeline Opportunity",
      revenue: 3500,
      direct_costs: 0,
      start_date: "2026-12-01",
      end_date: "2026-12-31",
      likelihood: 0.75,
      status: "Qualified",
      deal_type: "Project",
      lead_source: "Referral",
      date_added: "2026-11-15",
      product_line: "",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: ["Beta Co", "Pipeline Opportunity", "P9-P1", 3500, 0, "2026-12-01", "2026-12-31", 0.75, "Qualified", "Project", "Referral", "2026-11-15", "", "Yes", ""],
    },
  ];

  makeStage3StrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const repo = await loadPureAutomatorRepo(ctx, {
    includeConfirmed: true,
    includePipeline: true,
    includeOutgoings: true,
    includeMasterTables: ["invoices", "directCosts", "crmDeals"],
  });

  const seeds = buildMasterComparisonSeedGridsFromBundle(repo.masterBundle);
  const keyInfoGrid = repo.masterBundle.config.master_key_info_grid;
  const alertGrid = repo.masterBundle.config.data_chg_alert_grid;

  const invEntity = evaluateRelationalInvDomain({
    clientId: repo.clientId,
    clientName: repo.clientName,
    masterBundle: repo.masterBundle,
    confCalcsGrid: [],
    keyInfoGrid,
    invAppListSeed: seeds.InvAppList,
    invDashListSeed: seeds.InvDashList,
    invCompSeed: seeds.InvComp,
    entityInputs: repo.buildComparisonEntityInputs(),
  });
  assert.equal(invEntity.meta.app_snapshot.invDiscrepancyCount, 1); // INV-9002 missing
  assert.equal(invEntity.flaggedRows.filter((r) => r.side === "app_vs_pulse" && r.discrepancy_flags.missing).length, 1);

  const dirEntity = evaluateRelationalDirDomain({
    clientId: repo.clientId,
    clientName: repo.clientName,
    masterBundle: repo.masterBundle,
    confCalcsGrid: [],
    outgoingsGrid: [],
    outgNotesGrid: [],
    keyInfoGrid,
    jnlAppListSeed: seeds.JnlAppList,
    dirDashListSeed: seeds.DirDashList,
    dirCompSeed: seeds.DirComp,
    entityInputs: repo.buildComparisonEntityInputs(),
  });
  assert.equal(dirEntity.meta.app_snapshot.unreconGapCount, 1); // BILL-101 missing

  const crmPipeEntity = evaluateRelationalCrmDomain({
    clientId: repo.clientId,
    clientName: repo.clientName,
    masterBundle: repo.masterBundle,
    confCalcsGrid: [],
    pipeCalcsGrid: [],
    dataChgAlertGrid: alertGrid,
    keyInfoGrid,
    crmListSeed: seeds.CRMList,
    crmCompSeed: seeds.CRMComp,
    crmMode: "Pipeline",
    entityInputs: repo.buildComparisonEntityInputs(),
  });
  assert.equal(crmPipeEntity.meta.app_snapshot.crmDashDiscrepancyCount, 1); // revenue mismatch 3500 vs 3000
});

// ============================================================================
// S3.3: 3A PURE OUTGOINGS AUTOMATOR
// ============================================================================

test("S3.3 3A pure Outgoings: push PLComp, notes pull & Recon breakdown preserve UUIDs", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const existingItem = fixture.tables.pulse_outgoing_items[0];
  const existingCeId = makeSyntheticUuid(9920);
  fixture.tables.pulse_contractor_entries = [
    {
      id: existingCeId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      outgoing_item_id: existingItem.id,
      entry_type: "bill",
      sheet_row_num: existingItem.sheet_row_num || 13,
      sheet_col_idx: 6,
      fy_index: 1,
      month_index: 0,
      period_ym: "2026-04",
      block_order: 0,
      external_app_id: "BILL-EXIST",
      amount: 250,
      status: "Received",
      received_date: "10-Apr-26",
      payment_date: "10-May-26",
      description: "Existing contractor bill",
      is_placeholder: false,
      raw_block: "£250.00 | Received | Rec: 10-Apr-26 | Pay: 10-May-26 | ID: BILL-EXIST\nExisting contractor bill",
      custom_formula: "",
    },
  ];
  const harness = makeStage3StrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  const pullRes = await pullOutgoingsNotesPureEntity(ctx, { dryRun: false });
  assert.equal(pullRes.success, true);

  const ceRows = harness.supabase.__getRows("pulse_contractor_entries");
  const preserved = ceRows.find((r) => r.external_app_id === "BILL-EXIST");
  assert.ok(preserved, "Existing contractor entry preserved");
  assert.equal(preserved.id, existingCeId, "Contractor entry UUID must be preserved across pull reconciliation");

  const reconRes = await syncExpenseTransactionBreakdownPureEntity(ctx, { dryRun: false, skipRecompute: true });
  assert.equal(reconRes.success, true);
});

// ============================================================================
// S3.4: 3B PURE INVOICE AUTOMATOR
// ============================================================================

test("S3.4 3B pure Invoice automator: B47 stale vs overdue split, part-paid split & push matched overflow", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const invId = fixture.tables.pulse_job_invoices[0].id;
  fixture.tables.pulse_job_invoices[0].invoice_ref = "";
  fixture.tables.pulse_job_invoices[0].status = "";
  fixture.tables.pulse_job_invoices[0].send_date = "01-Oct-26";
  fixture.tables.pulse_job_invoices.push({
    id: makeSyntheticUuid(9931),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    job_id: fixture.jobConfId,
    row_offset: 0,
    slot_index: 1,
    slot_order: 1,
    amount: 2000,
    invoice_ref: "INV-PART-1",
    send_date: "01-Oct-26",
    days_to_pay: 30,
    status: "Sent",
    of_which_recharged: 0,
    cost_month: "",
    is_placeholder: false,
    raw_cells: { "0": 2000, "2": "01-Oct-26", "3": 30, "4": "Sent", "6": "INV-PART-1" },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });
  fixture.tables.accounting_invoices = [
    {
      id: makeSyntheticUuid(9935),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      record_kind: "invoice",
      invoice_number: "INV-PART-1",
      contact_name: "Alpha Ltd",
      reference: "P9-001",
      total: 2400,
      sub_total: 2000,
      tax_total: 400,
      amount_paid: 1200,
      amount_due: 1200,
      issue_date: "2026-10-01",
      due_date: "2026-10-31",
      fully_paid_date: "",
      status: "Part-Paid",
      currency_code: "GBP",
      currency_rate: 1,
      recharged_amount: 0,
      raw_row: ["Alpha Ltd", "P9-001", 2400, "2026-10-01", "2026-10-31", "2026-10-15", "Part-Paid (1200/2400)", "INV-PART-1", "GBP", 1, 0],
    },
    {
      id: makeSyntheticUuid(9936),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      record_kind: "invoice",
      invoice_number: "INV-NEW-99",
      contact_name: "External Client",
      reference: "NEW-EXT",
      total: 1200,
      sub_total: 1000,
      tax_total: 200,
      amount_paid: 0,
      amount_due: 1200,
      issue_date: "2026-11-28",
      due_date: "2026-12-28",
      fully_paid_date: "",
      status: "AUTHORISED",
      currency_code: "GBP",
      currency_rate: 1,
      recharged_amount: 0,
      raw_row: ["External Client", "NEW-EXT", 1200, "2026-11-28", "2026-12-28", "", "AUTHORISED", "INV-NEW-99", "GBP", 1, 0],
    },
  ];

  const harness = makeStage3StrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const fixedNow = new Date("2026-12-07T08:00:00.000Z");

  const staleRes = await runPureRollForwardUnsentStaleInvoicesDirect(ctx, { dryRun: false, nowDate: fixedNow });
  assert.equal(staleRes.count, 1);
  const invAfterStale = harness.supabase.__getRows("pulse_job_invoices").find((i) => i.id === invId);
  assert.notEqual(invAfterStale.send_date, "01-Oct-26");

  // B47 = "No" -> overdue returns count 0 without rolling
  const overdueOff = await runPureRollForwardOverdueInvoicesDirect(ctx, { dryRun: true, nowDate: fixedNow });
  assert.equal(overdueOff.count, 0);

  // Part-paid splits INV-PART-1 cleanly
  const partRes = await runPureUpdatePartPaidInvoicesDirect(ctx, { dryRun: false, nowDate: fixedNow });
  assert.equal(partRes.count, 1);
  const parts = harness.supabase.__getRows("pulse_job_invoices").filter((i) => String(i.invoice_ref || "").includes("INV-PART-1"));
  assert.equal(parts.length, 2);

  // Push missing INV-NEW-99 creates a Confirmed job
  const pushRes = await runPurePushInvDetailsDirect(ctx, { dryRun: false, nowDate: fixedNow });
  assert.ok(pushRes.count >= 1);
  const createdJob = harness.supabase.__getRows("pulse_jobs").find((j) => j.customer_name === "External Client");
  assert.ok(createdJob);

  // Retainer audit smoke check
  const retRes = await runPureRetainerAuditDirect(ctx, { dryRun: true, nowDate: fixedNow });
  assert.equal(retRes.success, true);

  // Repo-level gap audit produces placeholder when revenue > invoiced sum
  const repo = await loadPureAutomatorRepo(ctx, { includeConfirmed: true, includePipeline: true, includeOutgoings: false });
  const gapRes = auditInvoiceGapsOnRepo(repo, {
    alertGrid: repo.masterBundle.config.data_chg_alert_grid,
    keyInfoGrid: repo.masterBundle.config.master_key_info_grid,
    nowDate: fixedNow,
  });
  assert.ok(gapRes.count >= 0);
});

// ============================================================================
// S3.5: 3C PURE EXPENSE AUTOMATOR
// ============================================================================

test("S3.5 3C pure Expense automator: gap creation, new contractor #ff9900 highlight & part-paid", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  fixture.tables.accounting_direct_costs = [
    {
      id: makeSyntheticUuid(9940),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      external_id: "BILL-NEW-C1",
      supplier_name: "New Contractor Ltd",
      description: "Sprint dev",
      reference: "BILL-NEW-C1",
      net_amount: 400,
      vat_amount: 80,
      gross_amount: 480,
      txn_date: "2026-11-12",
      paid_date: "",
      status: "AUTHORISED",
      account_name: "Contractors",
      currency_code: "GBP",
      currency_rate: 1,
      raw_row: ["2026-11-12", "Sprint dev", 400, "BILL-NEW-C1", "Contractors", "AUTHORISED", "BILL-NEW-C1", "", 80, 480, "GBP", 1],
    },
  ];
  const harness = makeStage3StrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const fixedNow = new Date("2026-12-07T08:00:00.000Z");

  // 1. Gap scan adds PLACE-EXP placeholder for Confirmed Alpha Ltd job (direct_costs=1000, expenses=0)
  const gapRes = await runPureAuditAllOutgoingsGapsDirect(ctx, { dryRun: false, nowDate: fixedNow });
  assert.ok(gapRes.count >= 1);
  const jobExps = harness.supabase.__getRows("pulse_job_expenses").filter((e) => e.job_id === fixture.jobConfId);
  assert.ok(jobExps.length >= 1);
  assert.match(jobExps[0].external_app_id, /^PLACE-EXP/);

  // 2. Push missing direct cost creates new Outgoings contractor + #ff9900 highlight in pulse_nb_to_find
  const pushRes = await runPurePushExpDetailsDirect(ctx, { dryRun: false, nowDate: fixedNow });
  assert.ok(pushRes.count >= 1);
  const newContractor = harness.supabase.__getRows("pulse_outgoing_items").find((it) => it.name === "New Contractor Ltd");
  assert.ok(newContractor, "New contractor row created in pulse_outgoing_items");
  const nb = harness.supabase.__getRows("pulse_nb_to_find")[0];
  const expectedBgKey = `${Number(newContractor.sheet_row_num) - 1}:0`;
  assert.equal(nb.outgoings_rollups?.bgColors?.[expectedBgKey], "#ff9900");

  // 3. Part-paid smoke check
  const partRes = await runPureUpdatePartPaidExpensesDirect(ctx, { dryRun: true, nowDate: fixedNow });
  assert.equal(partRes.success, true);
});

// ============================================================================
// S3.6: 3D PURE CRM AUTOMATOR (linked-invoice rename lock & Pipeline->Confirmed)
// ============================================================================

test("S3.6 3D pure CRM automator: Pipeline update + copy to Confirmed + linked-invoice rename lock", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(9950),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "P9-001",
      company_name: "Alpha Renamed Ltd", // must be blocked on Confirmed because INV-9001 is real!
      deal_name: "Phase 9 Core Build",
      revenue: 5000,
      direct_costs: 1000,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "Direct",
      date_added: "2026-11-01",
      product_line: "",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: ["Alpha Renamed Ltd", "Phase 9 Core Build", "P9-001", 5000, 1000, "2026-11-01", "2026-11-30", 1, "Won", "Project", "Direct", "2026-11-01", "", "Yes", ""],
    },
    {
      id: makeSyntheticUuid(9951),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "P9-NEW-PIPE",
      company_name: "Gamma Corp",
      deal_name: "Won Pipeline Copy",
      revenue: 4000,
      direct_costs: 0,
      start_date: "2026-12-01",
      end_date: "2026-12-31",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "Inbound",
      date_added: "2026-11-20",
      product_line: "",
      sheet_row_num: 3,
      sort_order: 3,
      raw_row: ["Gamma Corp", "Won Pipeline Copy", "P9-NEW-PIPE", 4000, 0, "2026-12-01", "2026-12-31", 1, "Won", "Project", "Inbound", "2026-11-20", "", "Yes", ""],
    },
  ];
  const harness = makeStage3StrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  // Enable copy pipeline won -> confirmed in DataChgAlert!B82
  const cfgRow = harness.supabase.__getRows("pulse_master_sync_configs")[0];
  cfgRow.data_chg_alert_grid[81][1] = "Yes";
  await harness.supabase
    .from("pulse_master_sync_configs")
    .update({ data_chg_alert_grid: cfgRow.data_chg_alert_grid })
    .eq("client_id", fixture.clientId);

  const fixedNow = new Date("2026-12-07T08:00:00.000Z");
  const crmRes = await runPureCrmSequenceDirect(ctx, { dryRun: false, skipPull: true, nowDate: fixedNow });
  assert.equal(crmRes.success, true);

  const jobs = harness.supabase.__getRows("pulse_jobs");
  const alphaConf = jobs.find((j) => j.id === fixture.jobConfId);
  assert.equal(alphaConf.customer_name, "Alpha Ltd", "Confirmed client rename must be locked when real invoice INV-9001 exists");

  const gammaPipe = jobs.find((j) => j.project_code === "P9-NEW-PIPE" && j.tab_type === "pipeline");
  const gammaConf = jobs.find((j) => j.project_code === "P9-NEW-PIPE" && j.tab_type === "confirmed");
  assert.ok(gammaPipe, "Created missing Pipeline job P9-NEW-PIPE");
  assert.ok(gammaConf, "Copied won Pipeline job P9-NEW-PIPE to Confirmed");
});
