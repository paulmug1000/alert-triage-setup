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
const {
  extractTypedKeyInfoFromGrids,
  invalidateTenantKeyInfoCache,
  patchMasterGridsFromTenantKeyInfo,
} = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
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
const { projectPhase8ModelToTabGrid } = await import("../../services/relationalJobsService.js");
const {
  pushOutgoingsPureEntity,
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
  runPureInvoiceSequenceDirect,
} = await import("../../services/automators/pureInvoiceAutomatorService.js");
const {
  runPureAuditAllOutgoingsGapsDirect,
  runPurePushExpDetailsDirect,
  runPureUpdatePartPaidExpensesDirect,
  runPureExpenseSequenceDirect,
} = await import("../../services/automators/pureExpenseAutomatorService.js");
const {
  runPureCrmSequenceDirect,
  ensureJobCostingSemanticFormulasLocal_,
} = await import("../../services/automators/pureCrmAutomatorService.js");
const { evaluateJobSemanticFormulasInMemory } = await import("../../services/sheetBridge/sheetBridgeFormulaCompiler.js");
const { syncRelationalJobCustomFormulasDirect_ } = await import("../../services/relationalJobFormulaSyncService.js");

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
  alert[31][1] = "All"; // B32 invoice lookback
  // Invoice rules: A39:B45 + D39, F39, H39 (APPTEST layout)
  alert[38][0] = "Missing invoice?"; alert[38][1] = "Include";
  alert[38][3] = "Create new job"; // D39 missing inv handling
  alert[38][5] = 20; // F39 days window
  alert[38][7] = "Yes"; // H39 look in description
  alert[39][0] = "Client mismatch"; alert[39][1] = "Include";
  alert[40][0] = "Inv amt mismatch?"; alert[40][1] = "Include";
  alert[41][0] = "Sent date mismatch?"; alert[41][1] = "Include";
  alert[42][0] = "Duplicate inv no ?"; alert[42][1] = "Include";
  alert[43][0] = "Fully paid on mismatch?"; alert[43][1] = "Include";
  alert[44][0] = "Status mismatch?"; alert[44][1] = "Include";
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
  // Expense settings A111:B118 & H111/J111 (APPTEST layout)
  alert[100][1] = "All"; // B101 lookback
  alert[110][0] = "Missing cost?"; alert[110][1] = "Include";
  alert[110][7] = "Create"; // H111 missingCostMode
  alert[110][9] = 2; // J111 month tolerance
  alert[111][0] = "Duplicate app ID?"; alert[111][1] = "Include";
  alert[112][0] = "Descr. mismatch?"; alert[112][1] = "Include";
  alert[113][0] = "Amount mismatch?"; alert[113][1] = "Include";
  alert[114][0] = "VAT mismatch?"; alert[114][1] = "Include";
  alert[115][0] = "Rec date mismatch?"; alert[115][1] = "Include";
  alert[116][0] = "Pay date mismatch?"; alert[116][1] = "Include";
  alert[117][0] = "Status mismatch?"; alert[117][1] = "Include";

  const invHeaders = [
    "Contact", "Reference", "Total (Incl Tax)", "Total (Excl Tax)", "TotalTax",
    "InvoiceNumber", "InvoiceDate", "DueDate", "Fully Paid On",
    "Status", "InvoiceID", "SentToContact", "CurrencyCode", "CurrencyRate",
    "Amount Paid", "Amount Due", "Payments",
  ];
  const invAppRows = Array.from({ length: 4 }, () => new Array(93).fill(""));
  invAppRows[0][5] = "Full"; // F1 inv no format
  invAppRows[1][3] = "Xero conv"; // D2
  invAppRows[1][4] = "Date"; // E2
  invAppRows[1][0] = "Contact"; // idxA2
  invAppRows[1][1] = "Reference"; // idxB2
  invAppRows[1][5] = "InvoiceNumber"; // idxF2
  invAppRows[1][6] = "InvoiceDate"; // idxG2
  invAppRows[1][7] = "DueDate"; // idxH2
  invAppRows[1][10] = "InvoiceID"; // idxK2
  invAppRows[1][12] = "CurrencyRate"; // idxM2
  invAppRows[1][14] = "Fully Paid On"; // idxO2
  invAppRows[1][15] = "Status"; // idxP2
  invAppRows[1][16] = "SentToContact"; // idxQ2
  invAppRows[1][17] = "Total (Incl Tax)"; // idxR2
  invAppRows[1][18] = "Total (Excl Tax)"; // idxS2
  invAppRows[1][19] = "TotalTax"; // idxT2
  const invOutH = [
    "Client",
    "Job",
    "Invoice amount",
    "Total excl VAT",
    "VAT included",
    "Invoice no",
    "Sent date",
    "Due date",
    "Fully paid on",
    "Status",
    "Invoice ID",
    "Currency",
  ];
  invOutH.forEach((h, i) => {
    invAppRows[2][i] = h;
    invAppRows[2][72 + i] = h;
  });

  const invDashH = ["Client", "Job", "Invoice amount", "Total excl VAT", "VAT included", "Invoice no", "Sent date", "Pay date", "Status", "InvSeq", "CellRef"];
  const invDashRow = new Array(90).fill("");
  for (const off of [0, 15, 30, 76]) {
    invDashH.forEach((h, i) => { invDashRow[off + i] = h; });
  }
  const invDashRows = [new Array(90).fill(""), invDashRow];

  const invComp = Array.from({ length: 6 }, () => new Array(80).fill(""));
  invComp[1][0] = "All"; // A2
  invComp[1][4] = true; // E2
  invComp[3][27] = "Dashboard compare";
  const icH = ["Client", "Job", "Invoice amount", "Total excl VAT", "VAT included", "Invoice no", "Sent date", "Due date", "Fully paid on", "Status", "Currency"];
  icH.forEach((h, i) => { invComp[4][i] = h; });
  invComp[4][12] = "Invoice no"; invComp[4][13] = "Client"; invComp[4][14] = "Invoice amt"; invComp[4][15] = "Sent date"; invComp[4][16] = "Pay date"; invComp[4][17] = "Status";
  invComp[4][18] = "Missing invoice?"; invComp[4][19] = "Client mismatch"; invComp[4][20] = "Inv amt mismatch?"; invComp[4][21] = "Sent date mismatch?"; invComp[4][22] = "Duplicate inv no ?"; invComp[4][23] = "Fully paid on mismatch?"; invComp[4][24] = "Status mismatch?"; invComp[4][27] = "Push?";
  invDashH.forEach((h, i) => { invComp[4][45 + i] = h; });

  const jnlHeaders = ["Date", "Description", "Amount", "Reference", "Account Name", "Status", "Transaction ID", "Date paid", "VAT", "Gross amount", "CurrencyCode", "CurrencyRate"];
  const jnlAppRows = Array.from({ length: 4 }, () => new Array(93).fill(""));
  jnlAppRows[1][5] = "Xero conv";
  jnlAppRows[1][79] = "Date";
  jnlHeaders.forEach((h, i) => {
    jnlAppRows[1][27 + i] = h;
    jnlAppRows[2][i] = h;
    jnlAppRows[2][78 + i] = h;
  });

  const dirDashH = ["Client", "Job", "Dir cost. description", "Gross Amount", "Total excl VAT", "VAT included", "Rec date", "Pay date", "Status", "App ID", "Source", "Project code"];
  const dirDashRow = new Array(220).fill("");
  for (const off of [0, 24, 48, 149, 204]) {
    dirDashH.forEach((h, i) => { dirDashRow[off + i] = h; });
  }
  const dirDashRows = [new Array(220).fill(""), dirDashRow];

  const dirComp = Array.from({ length: 6 }, () => new Array(180).fill(""));
  dirComp[1][0] = "All"; // A2
  dirComp[1][1] = "Date"; // B2
  dirComp[1][2] = "Costs"; // C2
  dirComp[1][3] = 0;
  dirComp[1][4] = true; // E2
  const dcL = ["Date", "Description", "Amount", "Reference", "Account Name", "Status", "Transaction ID", "Date paid", "VAT", "Gross amount"];
  dcL.forEach((h, i) => { dirComp[4][i] = h; });
  const dcP = ["App ID", "Client", "Job", "Dir cost. description", "Gross amount", "Total excl VAT", "VAT included", "Rec date", "Pay date", "Status", "Source"];
  dcP.forEach((h, i) => {
    dirComp[4][23 + i] = h;
    dirComp[4][110 + i] = h;
  });
  dirComp[4][40] = "Missing cost?"; dirComp[4][41] = "Duplicate app ID?"; dirComp[4][42] = "Descr. mismatch?"; dirComp[4][43] = "Amount mismatch?"; dirComp[4][44] = "VAT mismatch?"; dirComp[4][45] = "Rec date mismatch?"; dirComp[4][46] = "Pay date mismatch?"; dirComp[4][47] = "Status mismatch?"; dirComp[4][55] = "Push?";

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

  return { keyInfo, alert, invHeaders, invAppRows, invDashRows, invComp, jnlHeaders, jnlAppRows, dirDashRows, dirComp, crmRawHeaders, crmList, crmComp };
}

function makeStage3StrictHarness(fixture, { sheetBridgeMode = "off", stage3Mode = "pure_entity" } = {}) {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientYmLookupsCache();

  const tables = JSON.parse(JSON.stringify(fixture.tables));
  const seeds = makeMasterSeedGrids();

  tables.clients = (tables.clients || []).map((c) => ({
    ...c,
    metadata: {
      ...(c.metadata || {}),
      stage1_read_mode: "pure_entity",
      stage2_write_mode: "pure_entity",
      stage3_automator_mode: stage3Mode,
      sheet_bridge_mode: sheetBridgeMode,
    },
  }));
  tables.pulse_client_tab_blueprints = [];

  if (tables.tenant_key_info?.[0]) {
    const prevTki = tables.tenant_key_info[0];
    const extracted = extractTypedKeyInfoFromGrids({
      clientId: fixture.clientId,
      clientName: fixture.clientName,
      normalizedKey: prevTki.normalized_key,
      masterKeyInfoGrid: seeds.keyInfo,
      dataChgAlertGrid: seeds.alert,
      existingTenantKeyInfo: prevTki,
    });
    tables.tenant_key_info[0] = {
      ...extracted,
      ...(prevTki.standard_charge_out_rate ? { standard_charge_out_rate: prevTki.standard_charge_out_rate } : {}),
      ...(prevTki.contractor_day_rate ? { contractor_day_rate: prevTki.contractor_day_rate } : {}),
      ...(prevTki.job_costing_style && prevTki.job_costing_style !== "Standard" ? { job_costing_style: prevTki.job_costing_style } : {}),
    };
  }

  if (!tables.pulse_master_sync_configs || tables.pulse_master_sync_configs.length === 0) {
    tables.pulse_master_sync_configs = [
      {
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        inv_headers: seeds.invHeaders,
        inv_app_list_meta: { headerRows: seeds.invAppRows.slice(0, 3), dashHeaderRows: seeds.invDashRows },
        inv_comp_controls: { headerRows: seeds.invComp.slice(0, 5) },
        jnl_headers: seeds.jnlHeaders,
        jnl_app_list_meta: { headerRows: seeds.jnlAppRows.slice(0, 3), dashHeaderRows: seeds.dirDashRows },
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
      raw_row: ["Alpha Ltd", "P9-001", 6000, 5000, 1000, "INV-9001", "2026-11-15", "2026-12-15", "", "AUTHORISED", "X-INV-9001", true, "GBP", 1],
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
      raw_row: ["Alpha Ltd", "P9-001", 1200, 1000, 200, "INV-9002", "2026-11-20", "2026-12-20", "", "AUTHORISED", "X-INV-9002", true, "GBP", 1],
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
  assert.equal(dirEntity.meta.app_snapshot.dirDiscrepancyCount, 1); // BILL-101 missing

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

  const plCompGridOverride = Array.from({ length: 95 }, () => new Array(10).fill(""));
  plCompGridOverride[90][4] = "600 - Office";
  const pushPlRes = await pushOutgoingsPureEntity(ctx, { dryRun: false, plCompGridOverride });
  assert.equal(pushPlRes.success, true);

  const reconRes = await syncExpenseTransactionBreakdownPureEntity(ctx, {
    dryRun: false,
    skipRecompute: true,
    plCompGridOverride,
    fetchSingleMonthPlFnOverride: async () => ({
      categories: new Map([["600 - office", { name: "600 - Office", actual: 100 }]]),
      depreciation: 0,
    }),
  });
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
      raw_row: ["Alpha Ltd", "P9-001", 2400, 2000, 400, "INV-PART-1", "2026-10-01", "2026-10-31", "2026-10-15", "AUTHORISED", "X-INV-PART-1", true, "GBP", 1, 1200, 1200, [{ Date: "2026-10-15", Amount: 1200 }]],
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
      raw_row: ["External Client", "NEW-EXT", 1200, 1000, 200, "INV-NEW-99", "2026-11-28", "2026-12-28", "", "AUTHORISED", "X-INV-NEW-99", true, "GBP", 1, 0, 1200, []],
    },
  ];

  const harness = makeStage3StrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const fixedNow = new Date("2026-12-07T08:00:00.000Z");

  const staleRes = await runPureRollForwardUnsentStaleInvoicesDirect(ctx, { dryRun: false, nowDate: fixedNow });
  assert.equal(staleRes.count, 1);
  const invAfterStale = harness.supabase.__getRows("pulse_job_invoices").find((i) => i.id === invId);
  assert.notEqual(invAfterStale.send_date, "01-Oct-26");

  // Sequence respects B47 = "No" (does not auto-roll overdue INV-PART-1 in dryRun sequence)
  const seqB47Off = await runPureInvoiceSequenceDirect(ctx, { dryRun: true, skipPull: true, nowDate: fixedNow });
  assert.equal(seqB47Off.logs.some((l) => l.includes("Overdue Invoice (INV-PART-1)")), false);
  // Standalone overdue runner always runs (enforceGate = false)
  const overdueManual = await runPureRollForwardOverdueInvoicesDirect(ctx, { dryRun: true, nowDate: fixedNow });
  assert.equal(overdueManual.count, 1);

  // Part-paid splits INV-PART-1 onto a canonical parent + 2 payment tranches (0074)
  const partRes = await runPureUpdatePartPaidInvoicesDirect(ctx, { dryRun: false, nowDate: fixedNow });
  assert.equal(partRes.count, 1);
  const parts = harness.supabase.__getRows("pulse_job_invoices").filter((i) => String(i.invoice_ref || "").includes("INV-PART-1"));
  assert.equal(parts.length, 1);
  assert.equal(parts[0].status, "Part-paid");
  const partTranches = harness.supabase
    .__getRows("pulse_payment_tranches")
    .filter((t) => t.domain === "ar_invoice" && t.job_invoice_id === parts[0].id);
  assert.equal(partTranches.length, 2);
  assert.deepEqual(partTranches.map((t) => t.status).sort(), ["paid", "scheduled"]);
  const partTrancheSum = Math.round(partTranches.reduce((s, t) => s + Number(t.amount_net || 0), 0) * 100) / 100;
  assert.equal(partTrancheSum, Math.round(Number(parts[0].amount || 0) * 100) / 100);

  // Push missing INV-NEW-99 creates a Confirmed job via sequence auto-tick + push
  const pushRes = await runPureInvoiceSequenceDirect(ctx, { dryRun: false, skipPull: true, nowDate: fixedNow });
  assert.ok(pushRes.updateCount >= 1);
  const createdJob = harness.supabase.__getRows("pulse_jobs").find((j) => j.customer_name === "External Client");
  assert.ok(createdJob);

  // Retainer audit smoke check
  const retRes = await runPureRetainerAuditDirect(ctx, { dryRun: true, nowDate: fixedNow });
  assert.equal(typeof retRes.count, "number");
  assert.ok(Array.isArray(retRes.logs));

  // Repo-level gap audit produces placeholder when revenue > invoiced sum
  const repo = await loadPureAutomatorRepo(ctx, { includeConfirmed: true, includePipeline: true, includeOutgoings: false, includeMasterTables: ["invoices"] });
  const gapRes = auditInvoiceGapsOnRepo(repo, {
    alertGrid: repo.masterBundle.config.data_chg_alert_grid,
    keyInfoGrid: repo.masterBundle.config.master_key_info_grid,
    nowDate: fixedNow,
  });
  assert.ok(gapRes.count >= 0);

  // Multi-offset PLACE-INV adjustments must count every modified slot (matching legacy updateCount)
  const slotFixture = buildPureRelationalPhase9TenantFixture();
  const baseJob = slotFixture.tables.pulse_jobs.find((j) => j.id === slotFixture.jobConfId);
  baseJob.revenue = 12000;
  baseJob.recharged_expenses = 0;
  baseJob.start_date = "2026-11-01";
  baseJob.end_date = "2027-02-28";
  slotFixture.tables.pulse_jobs = [baseJob];
  slotFixture.tables.pulse_job_invoices = [0, 1, 2, 3].map((idx) => ({
    id: makeSyntheticUuid(9960 + idx),
    client_id: slotFixture.clientId,
    client_name: slotFixture.clientName,
    job_id: slotFixture.jobConfId,
    retainer_period_id: null,
    accounting_invoice_id: null,
    row_offset: Math.floor(idx / 3),
    slot_index: idx % 3,
    slot_order: idx,
    amount: 2000,
    invoice_ref: `PLACE-INV-MS-${idx}`,
    send_date: `${10 + idx}-Nov-26`,
    days_to_pay: 30,
    status: "",
    of_which_recharged: 0,
    cost_month: "",
    description: "",
    is_placeholder: true,
    raw_cells: { "0": 2000, "2": `${10 + idx}-Nov-26`, "3": 30, "4": "", "6": `PLACE-INV-MS-${idx}` },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
    semantic_formulas: {},
  }));
  resetOfflineHarness({
    supabaseSeed: slotFixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  const slotCtx = await resolveSupabaseSheetContext({ clientName: slotFixture.clientName });
  const slotRepo = await loadPureAutomatorRepo(slotCtx, {
    includeConfirmed: true,
    includePipeline: false,
    includeOutgoings: false,
    includeMasterTables: ["invoices"],
  });
  const projectedSlot = patchMasterGridsFromTenantKeyInfo(slotRepo.tenantKeyInfo);
  const monthlyAlertGrid = (projectedSlot.dataChgAlertGrid || []).map((r) => (Array.isArray(r) ? [...r] : []));
  while (monthlyAlertGrid.length <= 54) monthlyAlertGrid.push([]);
  monthlyAlertGrid[49][1] = "Even-Split"; // B50 -> Even-Split so all 4 slots (offset 0 & 1) update in-place
  const multiSlotRes = auditInvoiceGapsOnRepo(slotRepo, {
    alertGrid: monthlyAlertGrid,
    keyInfoGrid: projectedSlot.masterKeyInfoGrid || [],
    nowDate: fixedNow,
  });
  assert.equal(multiSlotRes.count, 4);

  // Single-row (prevMaxOffset === 0) multi-slot PLACE-INV adjustments must count once per row (matching legacy processRowGap_)
  const singleFixture = buildPureRelationalPhase9TenantFixture();
  const sJob = singleFixture.tables.pulse_jobs.find((j) => j.id === singleFixture.jobConfId);
  sJob.revenue = 4000;
  sJob.recharged_expenses = 0;
  sJob.start_date = "2026-11-01";
  sJob.end_date = "2026-12-31";
  singleFixture.tables.pulse_jobs = [sJob];
  singleFixture.tables.pulse_job_invoices = [0, 1].map((idx) => ({
    id: makeSyntheticUuid(9970 + idx),
    client_id: singleFixture.clientId,
    client_name: singleFixture.clientName,
    job_id: singleFixture.jobConfId,
    retainer_period_id: null,
    accounting_invoice_id: null,
    row_offset: 0,
    slot_index: idx,
    slot_order: idx,
    amount: 1000,
    invoice_ref: `PLACE-INV-SR-${idx}`,
    send_date: `${10 + idx}-Nov-26`,
    days_to_pay: 30,
    status: "",
    of_which_recharged: 0,
    cost_month: "",
    description: "",
    is_placeholder: true,
    raw_cells: { "0": 1000, "2": `${10 + idx}-Nov-26`, "3": 30, "4": "", "6": `PLACE-INV-SR-${idx}` },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
    semantic_formulas: {},
  }));
  resetOfflineHarness({
    supabaseSeed: singleFixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  const singleCtx = await resolveSupabaseSheetContext({ clientName: singleFixture.clientName });
  const singleRepo = await loadPureAutomatorRepo(singleCtx, {
    includeConfirmed: true,
    includePipeline: false,
    includeOutgoings: false,
    includeMasterTables: ["invoices"],
  });
  const singleRowRes = auditInvoiceGapsOnRepo(singleRepo, {
    alertGrid: singleRepo.masterBundle?.config?.data_chg_alert_grid || [],
    keyInfoGrid: singleRepo.masterBundle?.config?.master_key_info_grid || [],
    nowDate: fixedNow,
  });
  assert.equal(singleRowRes.count, 1);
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

  // 2. Auto-tick + push missing direct cost creates new Outgoings contractor + #ff9900 highlight in pulse_nb_to_find
  const pushRes = await runPureExpenseSequenceDirect(ctx, { dryRun: false, skipPull: true, nowDate: fixedNow });
  assert.ok(pushRes.updateCount >= 1);
  const newContractor = harness.supabase.__getRows("pulse_outgoing_items").find((it) => it.name === "Sprint dev");
  assert.ok(newContractor, "New contractor row created in pulse_outgoing_items");
  assert.ok(
    newContractor.sheet_row_num >= 13 && newContractor.sheet_row_num <= 110,
    `Expected new contractor in rows 13..110, got ${newContractor.sheet_row_num}`
  );
  const createdCe = harness.supabase
    .__getRows("pulse_contractor_entries")
    .find((ce) => ce.outgoing_item_id === newContractor.id && ce.external_app_id === "BILL-NEW-C1");
  assert.ok(createdCe, "New contractor entry persisted in pulse_contractor_entries");
  const nb = harness.supabase.__getRows("pulse_nb_to_find")[0];
  const expectedBgKey = `${Number(newContractor.sheet_row_num) - 1}:0`;
  assert.equal(nb.outgoings_rollups?.bgColors?.[expectedBgKey], "#ff9900");

  // 3. Part-paid smoke check
  const partRes = await runPureUpdatePartPaidExpensesDirect(ctx, { dryRun: true, nowDate: fixedNow });
  assert.equal(typeof partRes.count, "number");
  assert.ok(Array.isArray(partRes.logs));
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
  // Enable copy pipeline won -> confirmed in tenant_key_info.automation_config
  const tkiRow = harness.supabase.__getRows("tenant_key_info")[0];
  await harness.supabase
    .from("tenant_key_info")
    .update({
      automation_config: {
        ...(tkiRow.automation_config || {}),
        crm: { ...(tkiRow.automation_config?.crm || {}), copyWonToConfirmed: "Yes" },
      },
    })
    .eq("client_id", fixture.clientId);
  invalidateTenantKeyInfoCache(fixture.clientId);

  const fixedNow = new Date("2026-12-07T08:00:00.000Z");
  const crmRes = await runPureCrmSequenceDirect(ctx, { dryRun: false, skipPull: true, nowDate: fixedNow });
  assert.equal(crmRes.success, true);

  const jobs = harness.supabase.__getRows("pulse_jobs");
  const alphaConf = jobs.find((j) => j.id === fixture.jobConfId);
  assert.equal(alphaConf.customer_name, "Alpha Ltd", "Confirmed client rename must be locked when real invoice INV-9001 exists");

  const gammaConf = jobs.find((j) => j.project_code === "P9-NEW-PIPE" && j.tab_type === "confirmed");
  assert.ok(gammaConf, "Created won job P9-NEW-PIPE in Confirmed");

  // Switch crm_drives = Pipeline to verify InstantConfirmed creates Pipeline + Confirmed together
  await harness.supabase
    .from("tenant_key_info")
    .update({ crm_drives: "Pipeline" })
    .eq("client_id", fixture.clientId);
  invalidateTenantKeyInfoCache(fixture.clientId);
  const instDeal = {
    id: makeSyntheticUuid(9952),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    project_code: "P9-INST-1",
    company_name: "Delta Instant Co",
    deal_name: "Instant Won Job",
    revenue: 2500,
    direct_costs: 0,
    start_date: "2026-12-01",
    end_date: "2026-12-31",
    likelihood: 1,
    status: "Won",
    deal_type: "Project",
    lead_source: "Inbound",
    date_added: "2026-11-25",
    product_line: "",
    sheet_row_num: 4,
    sort_order: 4,
    raw_row: ["Delta Instant Co", "Instant Won Job", "P9-INST-1", 2500, 0, "2026-12-01", "2026-12-31", 1, "Won", "Project", "Inbound", "2026-11-25", "", "Yes", ""],
  };
  await harness.supabase.from("crm_deals_raw").insert(instDeal);
  invalidateClientRelationalMasterCache(fixture.clientName);
  const crmInstRes = await runPureCrmSequenceDirect(ctx, { dryRun: false, skipPull: true, nowDate: fixedNow });
  assert.equal(crmInstRes.success, true);
  const jobsAfterInst = harness.supabase.__getRows("pulse_jobs");
  assert.ok(jobsAfterInst.some((j) => j.project_code === "P9-INST-1" && j.tab_type === "pipeline"), "InstantConfirmed creates Pipeline job");
  assert.ok(jobsAfterInst.some((j) => j.project_code === "P9-INST-1" && j.tab_type === "confirmed"), "InstantConfirmed copies Pipeline job to Confirmed");
});

test("S3.6b 3D pure CRM automator updates PLACE-INV placeholders on date shifts (forward & earlier) and new Pipeline jobs while keeping past-date floor", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const pipeJobId = fixture.jobPipeId;
  const pipeJob = fixture.tables.pulse_jobs.find((j) => j.id === pipeJobId);
  pipeJob.project_code = "P9-PIPE-DATES";
  pipeJob.customer_name = "Oxford Univ";
  pipeJob.job_name = "Hearing Voices Fellowship";
  pipeJob.revenue = 55000;
  pipeJob.direct_costs = 0;
  pipeJob.start_date = "1-Mar-27";
  pipeJob.end_date = "31-Oct-27";
  pipeJob.likelihood_pct = 0.9;
  pipeJob.raw_scalars = { 0: "Oxford Univ", 1: "Hearing Voices Fellowship", 2: "P9-PIPE-DATES", 32: 55000, 33: 0, 34: "Yes", 35: "Project", 37: 46447, 38: 46691, 39: 0.9, 107: "No" };
  fixture.tables.pulse_jobs = [pipeJob];
  fixture.tables.pulse_job_invoices = [
    {
      id: makeSyntheticUuid(9980),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: pipeJobId,
      retainer_period_id: null,
      accounting_invoice_id: null,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 27500,
      invoice_ref: "PLACE-INV-Nov-26-3039",
      send_date: "1-Mar-27",
      days_to_pay: 30,
      status: "",
      of_which_recharged: 0,
      cost_month: "",
      description: "",
      is_placeholder: true,
      raw_cells: [27500, "PLACE-INV-Nov-26-3039", "1-Mar-27", 30, "", 0, ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    },
    {
      id: makeSyntheticUuid(9981),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: pipeJobId,
      retainer_period_id: null,
      accounting_invoice_id: null,
      row_offset: 0,
      slot_index: 1,
      slot_order: 1,
      amount: 27500,
      invoice_ref: "PLACE-INV-Nov-26-8932",
      send_date: "31-Oct-27",
      days_to_pay: 30,
      status: "",
      of_which_recharged: 0,
      cost_month: "",
      description: "",
      is_placeholder: true,
      raw_cells: [27500, "PLACE-INV-Nov-26-8932", "31-Oct-27", 30, "", 0, ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    },
  ];

  // 1) CRM pushes dates forward (1-Mar-27..31-Oct-27 -> 1-Jul-27..29-Feb-28) + adds brand-new Pipeline job
  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(9982),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "P9-PIPE-DATES",
      company_name: "Oxford Univ",
      deal_name: "Hearing Voices Fellowship",
      revenue: 55000,
      direct_costs: 0,
      start_date: "2027-07-01",
      end_date: "2028-02-29",
      likelihood: 0.9,
      status: "Proposal",
      deal_type: "Project",
      lead_source: "Direct",
      date_added: "2026-11-01",
      product_line: "",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: ["Oxford Univ", "Hearing Voices Fellowship", "P9-PIPE-DATES", 55000, 0, "2027-07-01", "2028-02-29", 0.9, "Proposal", "Project", "Direct", "2026-11-01", "", "Yes", ""],
    },
    {
      id: makeSyntheticUuid(9983),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "P9-PIPE-NEW",
      company_name: "Birmingham Univ",
      deal_name: "BRIGHT animation",
      revenue: 10000,
      direct_costs: 0,
      start_date: "2027-02-08",
      end_date: "2027-06-30",
      likelihood: 0.2,
      status: "New",
      deal_type: "Project",
      lead_source: "Direct",
      date_added: "2026-12-07",
      product_line: "",
      sheet_row_num: 3,
      sort_order: 3,
      raw_row: ["Birmingham Univ", "BRIGHT animation", "P9-PIPE-NEW", 10000, 0, "2027-02-08", "2027-06-30", 0.2, "New", "Project", "Direct", "2026-12-07", "", "Yes", ""],
    },
  ];

  const harness = makeStage3StrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const tkiFwdRow = harness.supabase.__getRows("tenant_key_info")[0];
  await harness.supabase
    .from("tenant_key_info")
    .update({
      crm_drives: "Pipeline",
      automation_config: {
        ...(tkiFwdRow.automation_config || {}),
        invoices: {
          ...(tkiFwdRow.automation_config?.invoices || {}),
          retainerSplitMethod: "50-50",
          defaultRetainerInvoiceDate: "28",
          defaultDaysToPay: "30",
        },
      },
    })
    .eq("client_id", fixture.clientId);
  invalidateTenantKeyInfoCache(fixture.clientId);

  const fixedNow = new Date("2026-12-07T14:30:00.000Z");
  const fwdRes = await runPureCrmSequenceDirect(ctx, { dryRun: false, skipPull: true, nowDate: fixedNow });
  assert.equal(fwdRes.success, true);

  const invsAfterFwd = harness.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === pipeJobId);
  assert.deepEqual(invsAfterFwd.map((i) => i.send_date).sort(), ["1-Jul-27", "29-Feb-28"].sort(), "CRM forward date change must update Pipeline PLACE-INV immediately");

  const newPipeJob = harness.supabase.__getRows("pulse_jobs").find((j) => j.project_code === "P9-PIPE-NEW");
  assert.ok(newPipeJob, "New Pipeline job created");
  const newPipeInvs = harness.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === newPipeJob.id);
  assert.equal(newPipeInvs.length, 2, "New Pipeline job receives initial 50-50 PLACE-INV placeholders during CRM automation");
  assert.deepEqual(newPipeInvs.map((i) => i.send_date).sort(), ["1-Feb-27", "30-Jun-27"].sort());

  // 2) CRM moves future dates EARLIER (1-Jul-27..29-Feb-28 -> 1-Apr-27..30-Nov-27) -> placeholders pull back cleanly
  await harness.supabase
    .from("crm_deals_raw")
    .update({
      start_date: "2027-04-01",
      end_date: "2027-11-30",
      raw_row: ["Oxford Univ", "Hearing Voices Fellowship", "P9-PIPE-DATES", 55000, 0, "2027-04-01", "2027-11-30", 0.9, "Proposal", "Project", "Direct", "2026-11-01", "", "Yes", ""],
    })
    .eq("id", makeSyntheticUuid(9982));
  invalidateClientRelationalMasterCache(fixture.clientName);

  const earlierRes = await runPureCrmSequenceDirect(ctx, { dryRun: false, skipPull: true, nowDate: fixedNow });
  assert.equal(earlierRes.success, true);
  const invsAfterEarlier = harness.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === pipeJobId);
  assert.deepEqual(invsAfterEarlier.map((i) => i.send_date).sort(), ["1-Apr-27", "30-Nov-27"].sort(), "CRM earlier date change on future Pipeline job must pull PLACE-INV earlier");

  // 3) Past planned date guard: if rawPlannedDate < today and existing PLACE-INV is already later than today + pushDays, do NOT pull backward
  await harness.supabase
    .from("pulse_jobs")
    .update({ start_date: "1-Nov-26", end_date: "31-Dec-26" })
    .eq("id", pipeJobId);
  await harness.supabase
    .from("pulse_job_invoices")
    .update({ send_date: "25-Dec-26", raw_cells: [27500, "PLACE-INV-Nov-26-3039", "25-Dec-26", 30, "", 0, ""] })
    .eq("id", makeSyntheticUuid(9980));
  const pastRepo = await loadPureAutomatorRepo(ctx, { includeConfirmed: false, includePipeline: true, includeOutgoings: false, includeMasterTables: [] });
  const projectedPast = patchMasterGridsFromTenantKeyInfo(pastRepo.tenantKeyInfo);
  auditInvoiceGapsOnRepo(pastRepo, {
    alertGrid: projectedPast.dataChgAlertGrid,
    keyInfoGrid: projectedPast.masterKeyInfoGrid,
    nowDate: fixedNow,
    pushDays: 10,
  });
  const pastSlot0 = pastRepo.getInvoicesForJob(pipeJobId).find((i) => i.id === makeSyntheticUuid(9980));
  assert.equal(pastSlot0.send_date, "25-Dec-26", "Past-planned Pipeline PLACE-INV already later than today+10 must not roll backward");
});

// ============================================================================
// S3.7: MULTI-ROW JOB COSTING _child FORMULA ISOLATION
// ============================================================================

test("S3.7 syncRelationalJobCustomFormulasDirect_ resolves _child formulas from child offset extra_fields without parent leak", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  fixture.tables.tenant_key_info[0].job_costing_style = "JobCosting";
  fixture.tables.tenant_key_info[0].standard_charge_out_rate = 2750;
  fixture.tables.tenant_key_info[0].contractor_day_rate = 2000;

  const baseRow = 43;
  const jcJobId = makeSyntheticUuid(9960);
  const jcJob = {
    id: jcJobId,
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    tab_type: "confirmed",
    source_tab: "Confirmed",
    sheet_row_num: baseRow,
    sort_order: baseRow,
    sheet_child_row_count: 2,
    customer_name: "UK Agri-tech Centre Limited",
    job_name: "Initial Phase",
    project_code: "UATC-01",
    is_job_costing: true,
    jc_job_revenue: 27500,
    jc_contractor_costs: 11776,
    jc_external_costs: 0,
    jc_prop_succ_fee_pct: 0.1,
    jc_start_date: "1-Sep-25",
    jc_end_date: "30-Sep-25",
    revenue: 27500,
    direct_costs: 14526,
    recharged_expenses: 0,
    start_date: "1-Sep-25",
    end_date: "30-Sep-25",
    vat_applicable: "Yes",
    raw_scalars: {
      5: "1-Sep-25",
      6: "30-Sep-25",
      8: 27500,
      10: 11776,
      16: 0,
      19: 0.1,
      32: 27500,
      33: 14526,
      37: "1-Sep-25",
      38: "30-Sep-25",
    },
    field_formulas: {},
    custom_formulas: {
      "0:12": `=I${baseRow}/KeyInfo!$D$12`,
      "0:13": `=M${baseRow}*KeyInfo!$D$13`,
      "0:20": `=(I${baseRow}-Q${baseRow})*T${baseRow}`,
      "0:32": `=if(I${baseRow}=0,"",I${baseRow})`,
      "0:33": `=if(K${baseRow}+Q${baseRow}+U${baseRow}=0,"",K${baseRow}+Q${baseRow}+U${baseRow})`,
      "0:37": `=F${baseRow}`,
      "0:38": `=G${baseRow}`,
      "1:12": `=I${baseRow + 1}/KeyInfo!$D$12`,
      "1:13": `=M${baseRow + 1}*KeyInfo!$D$13`,
      "1:20": `=(I${baseRow + 1}-Q${baseRow + 1})*T${baseRow + 1}`,
      "1:32": `=if(I${baseRow + 1}=0,"",I${baseRow + 1})`,
      "1:33": `=if(K${baseRow + 1}+Q${baseRow + 1}+U${baseRow + 1}=0,"",K${baseRow + 1}+Q${baseRow + 1}+U${baseRow + 1})`,
      "1:37": `=F${baseRow + 1}`,
      "1:38": `=G${baseRow + 1}`,
      "2:10": `=M${baseRow + 2}*KeyInfo!$D$13`,
      "2:12": `=I${baseRow + 2}/KeyInfo!$D$12`,
      "2:13": `=M${baseRow + 2}*KeyInfo!$D$13`,
      "2:20": `=(I${baseRow + 2}-Q${baseRow + 2})*T${baseRow + 2}`,
      "2:32": `=if(I${baseRow + 2}=0,"",I${baseRow + 2})`,
      "2:33": `=if(K${baseRow + 2}+Q${baseRow + 2}+U${baseRow + 2}=0,"",K${baseRow + 2}+Q${baseRow + 2}+U${baseRow + 2})`,
      "2:37": `=F${baseRow + 2}`,
      "2:38": `=G${baseRow + 2}`,
    },
    extra_fields: {
      "1:0": "UK Agri-tech Centre Limited",
      "1:1": "Initial Phase",
      "1:12": 10,
      "1:13": 20000,
      "1:20": 2750,
      "1:32": 27500,
      "1:33": 14526,
      "1:37": "1-Sep-25",
      "1:38": "30-Sep-25",
      "2:0": "UK Agri-tech Centre Limited",
      "2:1": "Initial Phase",
      "2:10": 20000,
      "2:12": 10,
      "2:13": 20000,
      "2:20": 2750,
      "2:32": 27500,
      "2:33": 14526,
      "2:37": "1-Sep-25",
      "2:38": "30-Sep-25",
    },
  };
  fixture.tables.pulse_jobs = [jcJob];
  fixture.tables.pulse_job_invoices = [];
  fixture.tables.pulse_job_expenses = [];
  fixture.tables.pulse_retainer_periods = [];

  const harness = makeStage3StrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  await syncRelationalJobCustomFormulasDirect_(harness.supabase, ctx, ["Confirmed"]);

  const afterClean = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === jcJobId);
  assert.equal(afterClean.revenue, 27500, "Parent revenue preserved");
  assert.equal(afterClean.direct_costs, 14526, "Parent direct_costs preserved");
  assert.equal(afterClean.extra_fields["1:32"], undefined, "Polluted child offset 1 col 32 cleared");
  assert.equal(afterClean.extra_fields["1:33"], undefined, "Polluted child offset 1 col 33 cleared");
  assert.equal(afterClean.extra_fields["1:37"], undefined, "Polluted child offset 1 col 37 cleared");
  assert.equal(afterClean.extra_fields["1:38"], undefined, "Polluted child offset 1 col 38 cleared");
  assert.equal(afterClean.extra_fields["2:10"], 0, "Child offset 2 col 10 evaluated from offset 2 col 12 (0)");
  assert.equal(afterClean.extra_fields["2:12"], 0, "Child offset 2 col 12 evaluated from offset 2 col 8 (0)");
  assert.equal(afterClean.extra_fields["2:32"], undefined, "Polluted child offset 2 col 32 cleared");
  assert.equal(afterClean.extra_fields["2:33"], undefined, "Polluted child offset 2 col 33 cleared");
  assert.equal(afterClean.extra_fields["1:0"], "UK Agri-tech Centre Limited", "Child non-formula label preserved");

  // Explicit value in child offset 1 col 8 (jc_job_revenue = 5500) must flow through offset 1 chain only
  await harness.supabase
    .from("pulse_jobs")
    .update({ extra_fields: { ...afterClean.extra_fields, "1:8": 5500, "1:19": 0.1 } })
    .eq("id", jcJobId);
  invalidateSheetContextCache(fixture.clientName);

  await syncRelationalJobCustomFormulasDirect_(harness.supabase, ctx, ["Confirmed"]);

  const afterChildVal = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === jcJobId);
  assert.equal(afterChildVal.revenue, 27500, "Parent revenue unaffected by child offset 1 value");
  assert.equal(afterChildVal.extra_fields["1:12"], 2, "Child offset 1 equiv days = 5500 / 2750");
  assert.equal(afterChildVal.extra_fields["1:20"], 550, "Child offset 1 prop succ fee = 5500 * 0.1");
  assert.equal(afterChildVal.extra_fields["1:32"], 5500, "Child offset 1 revenue propagated to col 32");
  assert.equal(afterChildVal.extra_fields["1:33"], 550, "Child offset 1 direct_costs propagated to col 33");
  assert.equal(afterChildVal.extra_fields["2:32"], undefined, "Child offset 2 remains blank");

  // Drifted slot_order on chained retainer invoices must self-heal from custom_formulas
  await harness.supabase.from("pulse_jobs").update({ sheet_child_row_count: 3 }).eq("id", jcJobId);
  const invChain1Id = makeSyntheticUuid(9961);
  const invChain2Id = makeSyntheticUuid(9962);
  const invChain3Id = makeSyntheticUuid(9963);
  const { error: chainInsErr } = await harness.supabase.from("pulse_job_invoices").insert([
    {
      id: invChain1Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: jcJobId,
      row_offset: 1,
      slot_index: 0,
      slot_order: 2,
      amount: 1000,
      send_date: "1-May-26",
      days_to_pay: 30,
      status: "Planned",
      custom_formulas: {},
      semantic_formulas: {},
      raw_cells: [1000, "", "1-May-26", 30, "Planned", "", ""],
    },
    {
      id: invChain2Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: jcJobId,
      row_offset: 2,
      slot_index: 0,
      slot_order: 0,
      amount: 1000,
      send_date: "1-Dec-25",
      days_to_pay: 30,
      status: "Planned",
      custom_formulas: { 2: `=eomonth(AR${baseRow + 1},0)+1` },
      semantic_formulas: { send_date: "=eomonth(@{inv.0.send_date},0)+1" },
      raw_cells: [1000, "", "1-Dec-25", 30, "Planned", "", ""],
    },
    {
      id: invChain3Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: jcJobId,
      row_offset: 3,
      slot_index: 0,
      slot_order: 1,
      amount: 1000,
      send_date: "1-Jan-26",
      days_to_pay: 30,
      status: "Planned",
      custom_formulas: { 2: `=eomonth(AR${baseRow + 2},0)+1` },
      semantic_formulas: { send_date: "=eomonth(@{inv.1.send_date},0)+1" },
      raw_cells: [1000, "", "1-Jan-26", 30, "Planned", "", ""],
    },
  ]);
  assert.equal(chainInsErr, null, "Chained invoice fixture insert must succeed");
  invalidateSheetContextCache(fixture.clientName);

  await syncRelationalJobCustomFormulasDirect_(harness.supabase, ctx, ["Confirmed"]);

  const invRowsAfter = harness.supabase.__getRows("pulse_job_invoices");
  const chain2After = invRowsAfter.find((r) => r.id === invChain2Id);
  const chain3After = invRowsAfter.find((r) => r.id === invChain3Id);
  assert.equal(chain2After.send_date, "1-Jun-26", "Drifted inv offset 2 self-heals ordinal ref to 1-Jun-26");
  assert.equal(chain3After.send_date, "1-Jul-26", "Drifted inv offset 3 self-heals ordinal ref to 1-Jul-26");
});

// ============================================================================
// S3.8: VERBATIM EXPENSE SLOT COMPACTION & BRIDGE PROJECT CHILD IDENTITY
// ============================================================================

test("S3.8 3C compacts multi-row expense slots, shrinks empty trailing rows, and projects child A/B/AI identity", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const baseJob = {
    ...fixture.tables.pulse_jobs[0],
    sheet_child_row_count: 2,
    revenue: 10000,
    direct_costs: 4000,
    start_date: "2026-11-01",
    end_date: "2026-12-31",
    vat_applicable: "Yes",
    extra_fields: {
      "1:0": fixture.tables.pulse_jobs[0].customer_name,
      "1:1": fixture.tables.pulse_jobs[0].job_name,
      "2:0": fixture.tables.pulse_jobs[0].customer_name,
      "2:1": fixture.tables.pulse_jobs[0].job_name,
    },
  };
  fixture.tables.pulse_jobs = [baseJob];
  fixture.tables.pulse_job_invoices = [];
  fixture.tables.pulse_retainer_periods = [];
  fixture.tables.pulse_job_expenses = [0, 1, 2, 3, 4].map((idx) => ({
    id: makeSyntheticUuid(9970 + idx),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    job_id: baseJob.id,
    retainer_period_id: null,
    row_offset: Math.floor(idx / 3),
    slot_index: idx % 3,
    slot_order: idx,
    description: `Paid contractor ${idx + 1}`,
    amount: 500,
    vat_applicable: "Yes",
    received_date: "15-Nov-26",
    days_to_pay: 30,
    status: "Paid",
    external_app_id: `BILL-PAID-${idx + 1}`,
    is_placeholder: false,
    raw_cells: [`Paid contractor ${idx + 1}`, 500, "Yes", "15-Nov-26", 30, "Paid", `BILL-PAID-${idx + 1}`],
  }));
  // Leave (off=1, slot=2) blank and put placeholder at (off=2, slot=0) with exact remaining amount & future date
  fixture.tables.pulse_job_expenses.push({
    id: makeSyntheticUuid(9976),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    job_id: baseJob.id,
    retainer_period_id: null,
    row_offset: 2,
    slot_index: 0,
    slot_order: 6,
    description: "Placeholder Entry - Project Direct Cost",
    amount: 1500,
    vat_applicable: "No",
    received_date: "31-Dec-26",
    days_to_pay: 30,
    status: "",
    external_app_id: "PLACE-EXP-Dec-26-7777",
    is_placeholder: true,
    raw_cells: ["Placeholder Entry - Project Direct Cost", 1500, "No", "31-Dec-26", 30, "", "PLACE-EXP-Dec-26-7777"],
  });

  const harness = makeStage3StrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const tkiGapRow = harness.supabase.__getRows("tenant_key_info")[0];
  await harness.supabase
    .from("tenant_key_info")
    .update({
      automation_config: {
        ...(tkiGapRow.automation_config || {}),
        expenses: {
          ...(tkiGapRow.automation_config?.expenses || {}),
          placeExpSplitMethod: "100 at end",
          defaultPaymentDayOfMonth: "28",
        },
      },
    })
    .eq("client_id", fixture.clientId);
  invalidateTenantKeyInfoCache(fixture.clientId);

  const fixedNow = new Date("2026-12-07T08:00:00.000Z");
  const auditRes = await runPureAuditAllOutgoingsGapsDirect(ctx, { dryRun: false, nowDate: fixedNow });
  // +2 from compacting slot 6 -> slot 5 + +1 from removing now-empty child offset 2
  assert.equal(auditRes.count, 3, "Compaction (+2) and trailing empty row removal (+1) counted verbatim");

  const updatedJob = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === baseJob.id);
  assert.equal(updatedJob.sheet_child_row_count, 1, "Empty trailing child offset 2 compacted away");
  const updatedPlaceholder = harness.supabase.__getRows("pulse_job_expenses").find((e) => e.id === makeSyntheticUuid(9976));
  assert.equal(updatedPlaceholder.row_offset, 1, "Placeholder compacted to offset 1");
  assert.equal(updatedPlaceholder.slot_index, 2, "Placeholder compacted to slot 2");

  // Bridge projection must also synthesize Col A/B/AI onto occupied project child rows when extra_fields lack them
  const proj = projectPhase8ModelToTabGrid({
    tabName: "Confirmed",
    jobs: [
      {
        ...updatedJob,
        sheet_child_row_count: 2,
        extra_fields: {},
      },
    ],
    invoicesByJobId: new Map(),
    expensesByJobId: new Map([[updatedJob.id, harness.supabase.__getRows("pulse_job_expenses")]]),
    retainerPeriodsByJobId: new Map(),
  });
  const baseR0 = Math.max(2, Number(updatedJob.sheet_row_num) || 2) - 1;
  assert.equal(proj.valuesGrid[baseR0 + 1]?.[0], updatedJob.customer_name, "Projected occupied child row has Col A client");
  assert.equal(proj.valuesGrid[baseR0 + 1]?.[1], updatedJob.job_name, "Projected occupied child row has Col B job name");
  assert.equal(proj.valuesGrid[baseR0 + 1]?.[34], "Yes", "Projected occupied child row has Col AI VAT?");
  assert.equal(proj.valuesGrid[baseR0 + 2]?.[0] ?? "", "", "Projected unoccupied trailing child row keeps Col A blank");
});

test("S3.9 3D pure CRM automator preserves manual JobCosting direct cost overrides on existing Confirmed/Pipeline updates", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  fixture.tables.tenant_key_info[0].job_costing_style = "JobCosting";
  fixture.tables.tenant_key_info[0].standard_charge_out_rate = 2750;
  fixture.tables.tenant_key_info[0].contractor_day_rate = 2000;
  fixture.tables.tenant_key_info[0].crm_drives = "PipeAndConf";

  // Remove default Pipeline job from fixture so only Confirmed JobCosting job is updated
  fixture.tables.pulse_jobs = fixture.tables.pulse_jobs.filter((j) => j.id === fixture.jobConfId);
  const confJob = fixture.tables.pulse_jobs[0];
  Object.assign(confJob, {
    customer_name: "DC Thomson",
    job_name: "121 Coaching",
    project_code: "00E271A8-3B8B-4CB2-9B42-7F05CEFD71D1",
    revenue: 4500,
    direct_costs: 4125,
    start_date: "1-Jan-26",
    end_date: "30-Aug-26",
    is_job_costing: true,
    jc_start_date: "1-Jan-26",
    jc_end_date: "30-Aug-26",
    jc_job_revenue: 4500,
    jc_contractor_costs: 4125, // Manual override (formula would be 3272.73)
    jc_external_costs: 0,
    jc_prop_succ_fee_pct: null,
    raw_scalars: {
      0: "DC Thomson",
      1: "121 Coaching",
      2: "00E271A8-3B8B-4CB2-9B42-7F05CEFD71D1",
      5: 46023,
      6: 46264,
      8: 4500,
      10: 4125,
      12: 1.6363636363636365,
      13: 3272.727272727273,
      14: -852.272727272727,
      16: 0,
      20: 0,
      32: 4500,
      33: 4125,
      34: "Yes",
      35: "Project",
      37: 46023,
      38: 46264,
    },
    custom_formulas: {
      // Notice: NO "0:10" formula!
      "0:12": "=I2/KeyInfo!$D$12",
      "0:13": "=M2*KeyInfo!$D$13",
      "0:14": "=N2-K2",
      "0:20": "=(I2-Q2)*T2",
      "0:32": '=if(I2=0,"",I2)',
      "0:33": '=if(K2+Q2+U2=0,"",K2+Q2+U2)',
      "0:37": "=F2",
      "0:38": "=G2",
    },
    semantic_formulas: {
      revenue: '=if(@{job.jc_job_revenue}=0,"",@{job.jc_job_revenue})',
      direct_costs: '=if(@{job.jc_contractor_costs}+@{job.jc_external_costs}+@{job.jc_prop_succ_fee_amt}=0,"",@{job.jc_contractor_costs}+@{job.jc_external_costs}+@{job.jc_prop_succ_fee_amt})',
      start_date: "=@{job.jc_start_date}",
      end_date: "=@{job.jc_end_date}",
      jc_equiv_days: "=@{job.jc_job_revenue}/@{keyinfo.standard_charge_out_rate}",
      jc_equiv_contractor_costs: "=@{job.jc_equiv_days}*@{keyinfo.contractor_day_rate}",
      jc_contractor_costs_check: "=@{job.jc_equiv_contractor_costs}-@{job.jc_contractor_costs}",
      jc_prop_succ_fee_amt: "=(@{job.jc_job_revenue}-@{job.jc_external_costs})*@{job.jc_prop_succ_fee_pct}",
      jc_date_err_check: '=if(@{job.start_date}>@{job.end_date},"Err","")',
    },
  });

  // Also add an existing JobCosting Confirmed job WITH the default K formula to confirm it still updates normally
  const formulaJobId = makeSyntheticUuid(9981);
  fixture.tables.pulse_jobs.push({
    id: formulaJobId,
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    tab_type: "confirmed",
    sort_order: 20,
    sheet_row_num: 3,
    sheet_child_row_count: 0,
    customer_name: "Formula Co",
    job_name: "Formula Job",
    project_code: "P9-JC-FORMULA",
    revenue: 2750,
    direct_costs: 2000,
    recharged_expenses: 0,
    vat_applicable: "Yes",
    job_type: "Project",
    start_date: "1-Nov-26",
    end_date: "31-Dec-26",
    is_job_costing: true,
    jc_start_date: "1-Nov-26",
    jc_end_date: "31-Dec-26",
    jc_job_revenue: 2750,
    jc_contractor_costs: 2000,
    jc_external_costs: 0,
    jc_prop_succ_fee_pct: null,
    raw_scalars: { 0: "Formula Co", 1: "Formula Job", 2: "P9-JC-FORMULA", 5: 46327, 6: 46387, 8: 2750, 10: 2000, 32: 2750, 33: 2000, 37: 46327, 38: 46387 },
    custom_formulas: {
      "0:10": "=M3*KeyInfo!$D$13",
      "0:12": "=I3/KeyInfo!$D$12",
      "0:13": "=M3*KeyInfo!$D$13",
      "0:14": "=N3-K3",
      "0:20": "=(I3-Q3)*T3",
      "0:32": '=if(I3=0,"",I3)',
      "0:33": '=if(K3+Q3+U3=0,"",K3+Q3+U3)',
      "0:37": "=F3",
      "0:38": "=G3",
    },
    semantic_formulas: {},
  });

  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(9982),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "00E271A8-3B8B-4CB2-9B42-7F05CEFD71D1",
      company_name: "DC Thomson",
      deal_name: "121 Coaching - Chief of Staff",
      revenue: 4500,
      direct_costs: 0,
      start_date: "2026-11-01",
      end_date: "2027-05-01",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "",
      date_added: "",
      product_line: "",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: ["DC Thomson", "121 Coaching - Chief of Staff", "00E271A8-3B8B-4CB2-9B42-7F05CEFD71D1", 4500, 0, "2026-11-01", "2027-05-01", 1, "Won", "Project", "", "", "", "Yes", ""],
    },
    {
      id: makeSyntheticUuid(9983),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "P9-JC-FORMULA",
      company_name: "Formula Co",
      deal_name: "Formula Job",
      revenue: 5500,
      direct_costs: 0,
      start_date: "2026-11-01",
      end_date: "2027-01-31",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "",
      date_added: "",
      product_line: "",
      sheet_row_num: 3,
      sort_order: 3,
      raw_row: ["Formula Co", "Formula Job", "P9-JC-FORMULA", 5500, 0, "2026-11-01", "2027-01-31", 1, "Won", "Project", "", "", "", "Yes", ""],
    },
  ];

  const harness = makeStage3StrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const fixedNow = new Date("2026-12-16T07:00:00.000Z");
  const crmRes = await runPureCrmSequenceDirect(ctx, { dryRun: false, skipPull: true, nowDate: fixedNow });
  assert.equal(crmRes.success, true);

  const afterManual = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === fixture.jobConfId);
  assert.equal(afterManual.job_name, "121 Coaching - Chief of Staff");
  assert.equal(afterManual.start_date, "1-Nov-26");
  assert.equal(afterManual.end_date, "1-May-27");
  assert.equal(afterManual.jc_contractor_costs, 4125, "Manual jc_contractor_costs must NOT be overwritten by default formula");
  assert.equal(afterManual.direct_costs, 4125, "Manual direct_costs must NOT be overwritten by default formula");
  assert.equal(afterManual.semantic_formulas?.jc_contractor_costs, undefined, "Manual job must not gain jc_contractor_costs formula");

  const afterFormula = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === formulaJobId);
  assert.equal(afterFormula.revenue, 5500);
  assert.equal(afterFormula.jc_contractor_costs, 4000, "Job with default K formula recalculates to (5500/2750)*2000 = 4000");
  assert.equal(afterFormula.direct_costs, 4000);

  // Unit checks for zero/null manual Confirmed override, manual Pipeline override, and brand-new Confirmed job
  const zeroManualJob = {
    is_job_costing: true,
    jc_job_revenue: 4500,
    jc_contractor_costs: 0,
    direct_costs: 0,
    raw_scalars: { 10: 0 },
    custom_formulas: {},
    semantic_formulas: {},
  };
  ensureJobCostingSemanticFormulasLocal_(zeroManualJob, true, false, { isExistingJob: true });
  assert.equal(zeroManualJob.semantic_formulas.jc_contractor_costs, undefined, "Static 0 in K must not gain default formula");

  const nullManualJob = {
    is_job_costing: true,
    jc_job_revenue: 4500,
    jc_contractor_costs: null,
    direct_costs: 0,
    raw_scalars: {},
    custom_formulas: {},
    semantic_formulas: {},
  };
  ensureJobCostingSemanticFormulasLocal_(nullManualJob, true, false, { isExistingJob: true });
  assert.equal(nullManualJob.semantic_formulas.jc_contractor_costs, undefined, "Intentionally blank K must not gain default formula");

  const manualPipeJob = {
    is_job_costing: true,
    jc_job_revenue: 10000,
    revenue: 10000,
    direct_costs: 5000,
    raw_scalars: { 32: 10000, 33: 5000 },
    custom_formulas: {},
    semantic_formulas: {},
  };
  ensureJobCostingSemanticFormulasLocal_(manualPipeJob, false, false, { isExistingJob: true });
  assert.equal(manualPipeJob.semantic_formulas.direct_costs, undefined, "Manual Pipeline direct_costs must not gain default formula");

  const brandNewConfJob = {
    is_job_costing: true,
    revenue: 2750,
    jc_contractor_costs: null,
    raw_scalars: {},
    custom_formulas: {},
    semantic_formulas: {},
  };
  ensureJobCostingSemanticFormulasLocal_(brandNewConfJob, true, false);
  assert.equal(brandNewConfJob.semantic_formulas.jc_contractor_costs, "=@{job.jc_equiv_days}*@{keyinfo.contractor_day_rate}");
  const evalNew = evaluateJobSemanticFormulasInMemory({
    job: brandNewConfJob,
    tenantKeyInfo: { standard_charge_out_rate: 2750, contractor_day_rate: 2000 },
  });
  assert.equal(evalNew.job.jc_contractor_costs, 2000);
  assert.equal(evalNew.job.direct_costs, 2000);
});
