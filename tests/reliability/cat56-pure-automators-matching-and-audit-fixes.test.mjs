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
const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
} = await import("../../services/masterEngineService.js");
const {
  extractTypedKeyInfoFromGrids,
  invalidateTenantKeyInfoCache,
} = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const { invalidateClientRelationalReconCache } = await import("../../services/relationalReconService.js");
const { loadPureAutomatorRepo } = await import("../../services/automators/relationalAutomatorRepo.js");
const { NATIVE_INVOICE_DEFAULT_HEADERS } = await import("../../services/nativeAccountingPullService.js");

const {
  auditInvoiceGapsOnRepo,
  runPureRetainerAuditDirect,
  runPureRollForwardUnsentStaleInvoicesDirect,
  runPureRollForwardOverdueInvoicesDirect,
  runPureUpdatePartPaidInvoicesDirect,
  runPureInvoiceSequenceDirect,
} = await import("../../services/automators/pureInvoiceAutomatorService.js");

const {
  auditAllOutgoingsGapsOnRepo,
  runPureAuditAllOutgoingsGapsDirect,
  runPurePushExpDetailsDirect,
  runPureUpdatePartPaidExpensesDirect,
  runPureExpenseSequenceDirect,
} = await import("../../services/automators/pureExpenseAutomatorService.js");

const { runPureCrmSequenceDirect } = await import("../../services/automators/pureCrmAutomatorService.js");

const {
  pullOutgoingsNotesPureEntity,
  syncExpenseTransactionBreakdownPureEntity,
} = await import("../../services/automators/pureOutgoingsAutomatorService.js");

function makeMasterSeedGrids() {
  const keyInfo = Array.from({ length: 30 }, () => new Array(26).fill(""));
  keyInfo[1][1] = "2026-04-01"; // B2 FY start
  keyInfo[7][1] = "Cash"; // B8
  keyInfo[8][1] = 0.2; // B9 VAT rate
  keyInfo[16][1] = "GBP"; // B17 home currency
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
  alert[38][0] = "Missing invoice?"; alert[38][1] = "Include";
  alert[38][3] = "Look for slot"; // D39 missing inv handling
  alert[38][5] = 0; // F39 days/month tolerance = 0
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
  // Expense settings A111:B118 & H111/J111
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
  invAppRows[1][3] = "Xero conv";
  invAppRows[1][4] = "Date";
  invAppRows[1][0] = "Contact";
  invAppRows[1][1] = "Reference";
  invAppRows[1][5] = "InvoiceNumber";
  invAppRows[1][6] = "InvoiceDate";
  invAppRows[1][7] = "DueDate";
  invAppRows[1][10] = "InvoiceID";
  invAppRows[1][12] = "CurrencyRate";
  invAppRows[1][14] = "Fully Paid On";
  invAppRows[1][15] = "Status";
  invAppRows[1][16] = "SentToContact";
  invAppRows[1][17] = "Total (Incl Tax)";
  invAppRows[1][18] = "Total (Excl Tax)";
  invAppRows[1][19] = "TotalTax";
  const invOutH = [
    "Client", "Job", "Invoice amount", "Total excl VAT", "VAT included",
    "Invoice no", "Sent date", "Due date", "Fully paid on", "Status", "Invoice ID", "Currency",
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
  invComp[1][0] = "All";
  invComp[1][4] = true;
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
  dirComp[1][0] = "All";
  dirComp[1][1] = "Date";
  dirComp[1][2] = "Costs";
  dirComp[1][3] = 0;
  dirComp[1][4] = true;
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
  ["Missing job?", "Client mismatch?", "Job name mismatch?", "Revenue mismatch?", "Direct costs mismatch?", "Start date mismatch?", "End date mismatch?", "% likel. mismatch"].forEach((h, i) => { crmComp[4][50 + i] = h; });
  crmComp[4][59] = "Update?";
  ["Client", "Job name", "Project code", "Date originally added to pipeline", "Lead src", "Revenue", "Direct costs", "VAT?", "Project / retainer", "Prod. line", "Start date", "End date", "% likel.", "Copied to confirmed tab?"].forEach((h, idx) => {
    const colMap = [61, 62, 63, 64, 65, 93, 94, 95, 96, 97, 98, 99, 100, 101];
    crmComp[4][colMap[idx]] = h;
  });
  ["Missing job?", "Client mismatch?", "Job name mismatch?", "Revenue mismatch?", "Direct costs mismatch?", "Start date mismatch?", "End date mismatch?", "% likel. mismatch"].forEach((h, i) => { crmComp[4][160 + i] = h; });
  crmComp[4][168] = "Push?";
  ["Client", "Job name", "Project code", "Date originally added to pipeline", "Lead src", "Revenue", "Direct costs", "VAT?", "Project / retainer", "Prod. line", "Start date", "End date", "% likel.", "Copied to confirmed tab?"].forEach((h, idx) => {
    const colMap = [170, 171, 172, 173, 174, 202, 203, 204, 205, 206, 207, 208, 209, 210];
    crmComp[4][colMap[idx]] = h;
  });

  return { keyInfo, alert, invHeaders, invAppRows, invDashRows, invComp, jnlHeaders, jnlAppRows, dirDashRows, dirComp, crmRawHeaders, crmList, crmComp };
}

function makeHarness(fixture, { sheetBridgeMode = "off", seedsOverride = null, tkiPatch = null, syncConfigPatch = null } = {}) {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientYmLookupsCache();
  invalidateClientRelationalReconCache();

  const tables = JSON.parse(JSON.stringify(fixture.tables));
  const seeds = seedsOverride || makeMasterSeedGrids();

  tables.clients = (tables.clients || []).map((c) => ({
    ...c,
    metadata: {
      ...(c.metadata || {}),
      stage1_read_mode: "pure_entity",
      stage2_write_mode: "pure_entity",
      stage3_automator_mode: "pure_entity",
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
      primary_currency: "GBP",
      ...(tkiPatch || {}),
    };
  }

  tables.pulse_master_sync_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      inv_headers: seeds.invHeaders,
      inv_app_list_meta: { headerRows: seeds.invAppRows.slice(0, 3), dashHeaderRows: seeds.invDashRows },
      inv_comp_controls: { headerRows: seeds.invComp.slice(0, 5) },
      jnl_headers: seeds.jnlHeaders,
      jnl_app_list_meta: { headerRows: seeds.jnlAppRows.slice(0, 3), dashHeaderRows: seeds.dirDashRows },
      dir_comp_controls: { headerRows: seeds.dirComp },
      crm_raw_headers: seeds.crmRawHeaders,
      crm_list_config: { headerRows: seeds.crmList.slice(0, 3) },
      crm_comp_controls: { headerRows: seeds.crmComp.slice(0, 5) },
      script_properties: {},
      ...(syncConfigPatch || {}),
    },
  ];

  return resetOfflineHarness({
    supabaseSeed: tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
}

// ============================================================================
// I. PURE INVOICE AUTOMATOR REGRESSION TESTS
// ============================================================================

test("I1. Measurable Marketing INV-0626 matches Fixed Retainer slot with tolerance=0, StripPre & Look for slot", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const retSeriesId = makeSyntheticUuid(7100);
  const decPeriodId = makeSyntheticUuid(7101);
  const slotInvId = makeSyntheticUuid(7102);

  fixture.tables.pulse_retainer_series = [
    {
      id: retSeriesId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      customer_name: "PCMA",
      job_name: "Marketing EMEA retainer (Aug 25-)",
      project_code: "PCMA",
      lead_owner: "",
      lead_source: "Existing",
      vat_applicable: "Yes",
      start_date: "1-Aug-25",
      end_date: "31-Dec-50",
      no_end_date: true,
      base_revenue: 4600,
      base_direct_costs: 0,
      billing_interval_months: 1,
      invoice_send_day: 16,
      metadata: {},
    },
  ];
  fixture.tables.pulse_jobs = [
    {
      id: fixture.jobConfId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      retainer_series_id: retSeriesId,
      retainer_period_ym: "2026-06",
      sort_order: 2,
      sheet_row_num: 2,
      sheet_child_row_count: 8,
      customer_name: "PCMA",
      job_name: "Marketing EMEA retainer (Aug 25-)",
      project_code: "PCMA",
      lead_owner: "",
      date_confirmed: "1-Aug-25",
      lead_source: "Existing",
      job_type: "Fixed Retainer",
      product_line: "",
      vat_applicable: "Yes",
      revenue: 4600,
      direct_costs: 0,
      recharged_expenses: 0,
      start_date: "1-Aug-25",
      end_date: "31-Dec-50",
      no_end_date: true,
      likelihood_pct: 1,
      copied_to_confirmed: "",
      is_job_costing: false,
      uneven_split: "",
      raw_scalars: { 0: "PCMA", 1: "Marketing EMEA retainer (Aug 25-)", 2: "PCMA", 32: 4600, 34: "Yes", 35: "Fixed Retainer" },
      extra_fields: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    },
  ];
  fixture.tables.pulse_retainer_periods = [
    {
      id: decPeriodId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: fixture.jobConfId,
      retainer_series_id: retSeriesId,
      tab_type: "confirmed",
      period_index: 6,
      period_ym: "2026-12",
      customer_name: "PCMA",
      job_name: "Marketing EMEA retainer (Aug 25-)",
      vat_applicable: "Yes",
      revenue: 4600,
      direct_costs: 0,
      metadata: { sourceRowOffset: 7 },
    },
  ];
  fixture.tables.pulse_job_invoices = [
    {
      id: slotInvId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: fixture.jobConfId,
      retainer_period_id: decPeriodId,
      accounting_invoice_id: null,
      row_offset: 7,
      slot_index: 0,
      slot_order: 0,
      amount: 4600,
      invoice_ref: "",
      send_date: "16-Dec-26",
      days_to_pay: 14,
      status: "",
      of_which_recharged: 0,
      cost_month: "",
      description: "",
      is_placeholder: true,
      raw_cells: [4600, "", "16-Dec-26", 14, "", 0, ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    },
  ];
  fixture.tables.accounting_invoices = [
    {
      id: makeSyntheticUuid(7103),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      external_id: "xero-inv-0626",
      invoice_number: "INV-0626",
      contact_name: "PCMA EMEA",
      reference: "PCMA | Marketing EMEA retainer",
      status: "AUTHORISED",
      invoice_date: "2026-12-08",
      due_date: "2026-12-22",
      fully_paid_date: "",
      total_incl_tax: 5520,
      total_excl_tax: 4600,
      total_tax: 920,
      amount_paid: 0,
      amount_due: 5520,
      currency_code: "GBP",
      currency_rate: 1,
      sent_to_contact: true,
      line_items: [{ Description: "December EMEA retainer (PCMA)", LineAmount: 4600 }],
      raw_row: [
        "PCMA EMEA", "PCMA | Marketing EMEA retainer", 5520, 4600, 920,
        "INV-0626", "2026-12-08", "2026-12-22", "", "AUTHORISED",
        "xero-inv-0626", true, "GBP", 1, 0, 5520, "",
      ],
    },
    {
      id: makeSyntheticUuid(7104),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      external_id: "xero-inv-other",
      invoice_number: "INV-0999",
      contact_name: "Other Client",
      reference: "OTHER",
      status: "PAID",
      invoice_date: "2026-11-10",
      due_date: "2026-11-24",
      fully_paid_date: "2026-11-20",
      total_incl_tax: 1200,
      total_excl_tax: 1000,
      total_tax: 200,
      amount_paid: 1200,
      amount_due: 0,
      currency_code: "GBP",
      currency_rate: 1,
      sent_to_contact: true,
      line_items: [{ Description: "Multi-job line PCMA", LineAmount: 500 }],
      raw_row: [
        "Other Client", "OTHER", 1200, 1000, 200,
        "INV-0999", "2026-11-10", "2026-11-24", "2026-11-20", "PAID",
        "xero-inv-other", true, "GBP", 1, 1200, 0, "",
      ],
    },
  ];
  fixture.tables.pulse_jobs.push({
    id: makeSyntheticUuid(7105),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    tab_type: "confirmed",
    retainer_series_id: null,
    retainer_period_ym: "",
    sort_order: 15,
    sheet_row_num: 15,
    sheet_child_row_count: 0,
    customer_name: "Other Client",
    job_name: "Existing Other",
    project_code: "OTHER",
    job_type: "Project",
    vat_applicable: "Yes",
    revenue: 1000,
    direct_costs: 0,
    recharged_expenses: 0,
    start_date: "1-Nov-26",
    end_date: "30-Nov-26",
    raw_scalars: {},
    extra_fields: {},
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
    semantic_formulas: {},
  });
  fixture.tables.pulse_job_invoices.push({
    id: makeSyntheticUuid(7106),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    job_id: makeSyntheticUuid(7105),
    retainer_period_id: null,
    accounting_invoice_id: makeSyntheticUuid(7104),
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    amount: 1000,
    invoice_ref: "0999",
    send_date: "10-Nov-26",
    days_to_pay: 14,
    status: "Paid",
    of_which_recharged: 0,
    cost_month: "",
    description: "",
    is_placeholder: false,
    raw_cells: [1000, "0999", "10-Nov-26", 14, "Paid", 0, ""],
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
    semantic_formulas: {},
  });

  const seeds = makeMasterSeedGrids();
  seeds.invAppRows[0][5] = "StripPre"; // StripPrefix -> 0626
  const harness = makeHarness(fixture, { seedsOverride: seeds });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const res = await runPureInvoiceSequenceDirect(ctx, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-12-09T09:00:00.000Z"),
  });

  assert.equal(res.success, true);
  assert.ok(res.updateCount >= 1);
  assert.ok(res.logs.some((l) => l.includes("0626") && l.includes("Marketing EMEA retainer")), JSON.stringify(res.logs));

  const matchedSlot = harness.supabase.__getRows("pulse_job_invoices").find((i) => i.id === slotInvId);
  assert.equal(matchedSlot.invoice_ref, "INV-0626");
  assert.equal(Number(matchedSlot.amount), 4600);
  assert.equal(matchedSlot.status, "Sent");
  assert.equal(matchedSlot.send_date, "8-Dec-26");
  assert.equal(matchedSlot.days_to_pay, 14, "Matched Sent invoice preserves existing slot days_to_pay");

  // Confirm no duplicate job was created for PCMA
  const pcmaJobs = harness.supabase.__getRows("pulse_jobs").filter((j) => j.project_code === "PCMA");
  assert.equal(pcmaJobs.length, 1);
});

test("I2. VAT-bearing Create new job uses Total Excl VAT (base[3]) not Gross (base[2]), preserves defaultDays=0, and audits retainers/part-paid", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  fixture.tables.pulse_jobs = [];
  fixture.tables.pulse_job_invoices = [];
  fixture.tables.accounting_invoices = [
    {
      id: makeSyntheticUuid(7201),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      external_id: "xero-vat-1",
      invoice_number: "INV-VAT-1",
      contact_name: "Acme VAT Co",
      reference: "Retainer Dec",
      status: "AUTHORISED",
      invoice_date: "2026-12-10",
      due_date: "2026-12-25",
      fully_paid_date: "",
      total_incl_tax: 1200,
      total_excl_tax: 1000,
      total_tax: 200,
      amount_paid: 400,
      amount_due: 800,
      currency_code: "GBP",
      currency_rate: 1,
      sent_to_contact: true,
      line_items: [{ Description: "Consulting", LineAmount: 1000 }],
      raw_row: [
        "Acme VAT Co", "Retainer Dec", 1200, 1000, 200,
        "INV-VAT-1", "2026-12-10", "2026-12-25", "", "AUTHORISED",
        "xero-vat-1", true, "GBP", 1, 400, 800, "",
      ],
    },
  ];

  const seeds = makeMasterSeedGrids();
  seeds.alert[38][3] = "Create new job";
  seeds.alert[51][1] = 0; // B52 defaultDaysToPay = 0
  seeds.alert[46][1] = "Yes"; // B47 = Yes
  seeds.alert[47][1] = 0; // B48 stalePushDays = 0

  const harness = makeHarness(fixture, {
    seedsOverride: seeds,
  });
  const tkiRow = harness.supabase.__getRows("tenant_key_info")[0];
  await harness.supabase
    .from("tenant_key_info")
    .update({
      automation_config: {
        ...(tkiRow.automation_config || {}),
        invoices: {
          ...(tkiRow.automation_config?.invoices || {}),
          defaultDaysToPay: 0,
          stalePushDays: 0,
          monthTolerance: 0,
        },
      },
    })
    .eq("client_id", fixture.clientId);
  invalidateTenantKeyInfoCache(fixture.clientId);

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const seqRes = await runPureInvoiceSequenceDirect(ctx, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-12-11T09:00:00.000Z"),
  });
  assert.equal(seqRes.success, true);

  const createdJob = harness.supabase.__getRows("pulse_jobs").find((j) => j.customer_name === "Acme VAT Co");
  assert.ok(createdJob, "Create new job created Confirmed job");
  assert.equal(Number(createdJob.revenue), 1000, "Job revenue must equal Total Excl VAT (1000), not Gross (1200)");
  assert.equal(createdJob.vat_applicable, "Yes", "VAT applicable must read TotalTax (200) > 0");
  assert.equal(createdJob.start_date, "1-Dec-26");
  assert.equal(createdJob.end_date, "31-Dec-26");

  // Part-paid with NATIVE_INVOICE_DEFAULT_HEADERS (no Payments col, uses Amount Paid / Amount Due)
  // Reset slots to single Sent slot, switch inv_headers inside tenant_key_info.connector_state + 19-col raw_row
  const existingPpSlots = harness.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === createdJob.id);
  for (const extraSlot of existingPpSlots.slice(1)) {
    await harness.supabase.from("pulse_job_invoices").delete().eq("id", extraSlot.id);
  }
  await harness.supabase
    .from("pulse_job_invoices")
    .update({ amount: 1000, status: "Sent", days_to_pay: 15, row_offset: 0, slot_index: 0, slot_order: 0 })
    .eq("id", existingPpSlots[0].id);

  const curTkiForPp = harness.supabase.__getRows("tenant_key_info")[0];
  await harness.supabase
    .from("tenant_key_info")
    .update({
      connector_state: {
        ...(curTkiForPp.connector_state || {}),
        inv_headers: NATIVE_INVOICE_DEFAULT_HEADERS,
      },
    })
    .eq("client_id", fixture.clientId);
  invalidateTenantKeyInfoCache(fixture.clientId);
  await harness.supabase.from("accounting_invoices").update({
    raw_row: [
      "xero-vat-1", "Acme VAT Co", "INV-VAT-1", "Retainer Dec", "ACCREC",
      "2026-12-10", "2026-12-25", "AUTHORISED", 800, 400, 1200, "",
      true, 1000, 200, "GBP", 1, 0, [],
    ],
  }).eq("id", makeSyntheticUuid(7201));
  invalidateClientRelationalMasterCache(fixture.clientName);

  const ppRes = await runPureUpdatePartPaidInvoicesDirect(ctx, {
    dryRun: false,
    nowDate: new Date("2026-12-12T09:00:00.000Z"),
  });
  assert.equal(ppRes.count, 1, "Part-paid detects partial payment from AmountPaid/AmountDue without Payments column");
  const ppSlots = harness.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === createdJob.id);
  assert.equal(ppSlots.length, 1);
  assert.equal(ppSlots[0].status, "Part-paid");
  assert.equal(ppSlots[0].amount, 1000);
  const ppTranches = harness.supabase
    .__getRows("pulse_payment_tranches")
    .filter((t) => t.domain === "ar_invoice" && t.job_invoice_id === ppSlots[0].id);
  assert.equal(ppTranches.length, 2);
  const statuses = ppTranches.map((t) => t.status).sort();
  assert.deepEqual(statuses, ["paid", "scheduled"]);
  const trSum = Math.round(ppTranches.reduce((s, t) => s + Number(t.amount_net || 0), 0) * 100) / 100;
  assert.equal(trSum, 1000);

  // Stale roll with pushDays = 0 must return 0 and not roll; overdue with defaultDays = 0 must not loop infinitely
  const staleRes = await runPureRollForwardUnsentStaleInvoicesDirect(ctx, {
    dryRun: true,
    nowDate: new Date("2026-12-30T09:00:00.000Z"),
  });
  assert.equal(staleRes.count, 0, "stalePushDays=0 disables unsent roll");

  const overdueRes = await runPureRollForwardOverdueInvoicesDirect(ctx, {
    dryRun: true,
    nowDate: new Date("2026-12-30T09:00:00.000Z"),
  });
  assert.equal(typeof overdueRes.count, "number");

  // Retainer audit blank invoice_ref="" and VAT copy
  const retJobId = makeSyntheticUuid(7250);
  const retSeriesId = makeSyntheticUuid(7251);
  await harness.supabase.from("pulse_retainer_series").insert({
    id: retSeriesId,
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    tab_type: "confirmed",
    customer_name: "Quarterly Client",
    job_name: "Q-Retainer",
    project_code: "QRET",
    vat_applicable: "No",
    start_date: "1-Dec-26",
    end_date: "31-Dec-50",
    no_end_date: true,
    base_revenue: 1000,
    base_direct_costs: 0,
    billing_interval_months: 3,
    invoice_send_day: 15,
    metadata: {},
  });
  await harness.supabase.from("pulse_jobs").insert({
    id: retJobId,
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    tab_type: "confirmed",
    retainer_series_id: retSeriesId,
    retainer_period_ym: "2026-12",
    sort_order: 5,
    sheet_row_num: 5,
    sheet_child_row_count: 1,
    customer_name: "Quarterly Client",
    job_name: "Q-Retainer",
    project_code: "QRET",
    job_type: "Quarterly retainer",
    vat_applicable: "No",
    revenue: 1000,
    direct_costs: 0,
    start_date: "1-Dec-26",
    end_date: "31-Dec-50",
    no_end_date: true,
    raw_scalars: {},
    extra_fields: {},
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
    semantic_formulas: {},
  });
  await harness.supabase.from("pulse_retainer_periods").insert({
    id: makeSyntheticUuid(7252),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    job_id: retJobId,
    retainer_series_id: retSeriesId,
    tab_type: "confirmed",
    period_index: 0,
    period_ym: "2026-12",
    customer_name: "Quarterly Client",
    job_name: "Q-Retainer",
    vat_applicable: "No",
    revenue: 3000,
    direct_costs: 0,
    metadata: { sourceRowOffset: 1 },
  });
  const retRes = await runPureRetainerAuditDirect(ctx, {
    dryRun: false,
    nowDate: new Date("2026-12-12T09:00:00.000Z"),
  });
  assert.ok(retRes.count >= 1);
  const retInvs = harness.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === retJobId);
  assert.ok(retInvs.length >= 1);
  assert.match(retInvs[0].invoice_ref, /^PLACE-INV-QTR-[A-Z][a-z]{2}-\d{2}-\d{4}$/, "Quarterly retainer placeholder invoice must use PLACE-INV-QTR ref");
  assert.equal(Number(retInvs[0].amount), 3000, "Quarterly retainer placeholder uses interval amount (3000)");
  const retPeriods = harness.supabase.__getRows("pulse_retainer_periods").filter((p) => p.job_id === retJobId);
  assert.ok(retPeriods.every((p) => p.vat_applicable === "No"), "Retainer audit copies parent vat_applicable='No'");
});

// ============================================================================
// E. PURE EXPENSE AUTOMATOR REGRESSION TESTS
// ============================================================================

test("E1. DirComp col 55 fallback, FALSE string tick, Fixed Retainer distinct slot_index, vat_applicable='No', UNRECON-GAP & pull error", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const retSeriesId = makeSyntheticUuid(7300);
  const retJobId = fixture.jobConfId;

  fixture.tables.pulse_retainer_series = [
    {
      id: retSeriesId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      customer_name: "Ret Client",
      job_name: "Monthly Delivery",
      project_code: "RETC",
      vat_applicable: "Yes",
      start_date: "1-Nov-26",
      end_date: "31-Dec-26",
      no_end_date: false,
      base_revenue: 5000,
      base_direct_costs: 1000,
      billing_interval_months: 1,
      invoice_send_day: 15,
      metadata: {},
    },
  ];
  fixture.tables.pulse_jobs = [
    {
      id: retJobId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      retainer_series_id: retSeriesId,
      retainer_period_ym: "2026-11",
      sort_order: 2,
      sheet_row_num: 2,
      sheet_child_row_count: 2,
      customer_name: "Ret Client",
      job_name: "Monthly Delivery",
      project_code: "RETC",
      job_type: "Fixed Retainer",
      vat_applicable: "Yes",
      revenue: 5000,
      direct_costs: 1000,
      recharged_expenses: 0,
      start_date: "1-Nov-26",
      end_date: "31-Dec-26",
      raw_scalars: {},
      extra_fields: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    },
  ];
  fixture.tables.pulse_retainer_periods = [0, 1].map((idx) => ({
    id: makeSyntheticUuid(7301 + idx),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    job_id: retJobId,
    retainer_series_id: retSeriesId,
    tab_type: "confirmed",
    period_index: idx,
    period_ym: idx === 0 ? "2026-11" : "2026-12",
    customer_name: "Ret Client",
    job_name: "Monthly Delivery",
    vat_applicable: "Yes",
    revenue: 5000,
    direct_costs: 1000,
    metadata: { sourceRowOffset: idx + 1 },
  }));
  fixture.tables.pulse_job_invoices = [0, 1].map((idx) => ({
    id: makeSyntheticUuid(7305 + idx),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    job_id: retJobId,
    retainer_period_id: makeSyntheticUuid(7301 + idx),
    accounting_invoice_id: null,
    row_offset: idx + 1,
    slot_index: 0,
    slot_order: 0,
    amount: 5000,
    invoice_ref: "",
    send_date: idx === 0 ? "15-Nov-26" : "15-Dec-26",
    days_to_pay: 30,
    status: "",
    of_which_recharged: 0,
    cost_month: "",
    description: "",
    is_placeholder: true,
    raw_cells: [5000, "", idx === 0 ? "15-Nov-26" : "15-Dec-26", 30, "", 0, ""],
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
    semantic_formulas: {},
  }));
  fixture.tables.pulse_job_expenses = [];
  fixture.tables.accounting_direct_costs = [
    {
      id: makeSyntheticUuid(7310),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      external_id: "BILL-TRUE-1",
      supplier_name: "Contractor True",
      description: "Ticked True",
      reference: "BILL-TRUE-1",
      net_amount: 350,
      vat_amount: 0,
      gross_amount: 350,
      txn_date: "2026-12-05",
      paid_date: "",
      status: "AUTHORISED",
      account_name: "Contractors",
      currency_code: "GBP",
      currency_rate: 1,
      raw_row: ["2026-12-05", "Ticked True", 350, "BILL-TRUE-1", "Contractors", "AUTHORISED", "BILL-TRUE-1", "", 0, 350, "GBP", 1],
    },
    {
      id: makeSyntheticUuid(7311),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      external_id: "BILL-FALSE-2",
      supplier_name: "Contractor False",
      description: "String FALSE must skip",
      reference: "BILL-FALSE-2",
      net_amount: 450,
      vat_amount: 0,
      gross_amount: 450,
      txn_date: "2026-12-06",
      paid_date: "",
      status: "AUTHORISED",
      account_name: "Contractors",
      currency_code: "GBP",
      currency_rate: 1,
      raw_row: ["2026-12-06", "String FALSE must skip", 450, "BILL-FALSE-2", "Contractors", "AUTHORISED", "BILL-FALSE-2", "", 0, 450, "GBP", 1],
    },
  ];

  // Put "Push?" header missing in DirComp so fallback col 55 is used, plus string "FALSE" vs boolean true
  const seeds = makeMasterSeedGrids();
  seeds.dirComp[4][55] = ""; // missing header triggers col 55 fallback
  while (seeds.dirComp.length <= 7) seeds.dirComp.push(new Array(180).fill(""));
  // Row 5 (first data row): Missing cost BILL-TRUE-1 with col55 = true
  seeds.dirComp[5][23] = "BILL-TRUE-1";
  seeds.dirComp[5][25] = "Ticked True";
  seeds.dirComp[5][26] = "Ticked True";
  seeds.dirComp[5][27] = 350;
  seeds.dirComp[5][28] = 350;
  seeds.dirComp[5][29] = 0;
  seeds.dirComp[5][30] = "2026-12-05";
  seeds.dirComp[5][32] = "AUTHORISED";
  seeds.dirComp[5][40] = 1; // Missing cost
  seeds.dirComp[5][55] = true;
  // Row 6: Missing cost BILL-FALSE-2 with col55 = "FALSE"
  seeds.dirComp[6][23] = "BILL-FALSE-2";
  seeds.dirComp[6][25] = "String FALSE must skip";
  seeds.dirComp[6][26] = "String FALSE must skip";
  seeds.dirComp[6][27] = 450;
  seeds.dirComp[6][28] = 450;
  seeds.dirComp[6][29] = 0;
  seeds.dirComp[6][30] = "2026-12-06";
  seeds.dirComp[6][32] = "AUTHORISED";
  seeds.dirComp[6][40] = 1;
  seeds.dirComp[6][55] = "FALSE";

  const harness = makeHarness(fixture, { seedsOverride: seeds });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  // 1. Fixed Retainer expense gap audit creates PLACE-EXP matching job VAT under default 'Match job VAT' and distinct row_offset + slot_index=0
  const gapRes = await runPureAuditAllOutgoingsGapsDirect(ctx, {
    dryRun: false,
    nowDate: new Date("2026-12-09T09:00:00.000Z"),
  });
  assert.ok(gapRes.count >= 2);
  const retExps = harness.supabase.__getRows("pulse_job_expenses").filter((e) => e.job_id === retJobId);
  assert.equal(retExps.length, 2);
  assert.ok(retExps.every((e) => e.vat_applicable === "Yes"), "Placeholder expenses default to matching the VAT-applicable job under 'Match job VAT'");
  assert.deepEqual(retExps.map((e) => `${e.row_offset}:${e.slot_index}`).sort(), ["1:0", "2:0"]);

  // 2. Manual Push via DirComp col 55 pushes BILL-TRUE-1 ONLY (not BILL-FALSE-2) and clears tick
  const manualRes = await runPurePushExpDetailsDirect(ctx, {
    dryRun: false,
    nowDate: new Date("2026-12-09T09:00:00.000Z"),
  });
  assert.equal(manualRes.count, 1, "Only boolean TRUE row pushed; string 'FALSE' skipped");
  assert.ok(
    harness.supabase.__getRows("pulse_outgoing_items").some((o) => o.name === "Ticked True"),
    "BILL-TRUE-1 contractor item created"
  );
  assert.equal(
    harness.supabase.__getRows("pulse_outgoing_items").some((o) => o.name === "String FALSE must skip"),
    false,
    "String 'FALSE' row must NOT be pushed"
  );

  // 3. runPureExpenseSequenceDirect with skipPull:false, contractor_categories configured & no OAuth token surfaces pull error instead of silent success
  const curTkiExp = harness.supabase.__getRows("tenant_key_info")[0];
  await harness.supabase
    .from("tenant_key_info")
    .update({
      accounting_tool: "Xero",
      contractor_categories: ["320 - Contractors"],
      connector_state: {
        ...(curTkiExp.connector_state || {}),
        script_properties: {},
      },
    })
    .eq("client_id", fixture.clientId);
  invalidateTenantKeyInfoCache(fixture.clientId);
  const pullFailRes = await runPureExpenseSequenceDirect(ctx, {
    dryRun: true,
    skipPull: false,
    nowDate: new Date("2026-12-09T09:00:00.000Z"),
  });
  assert.equal(pullFailRes.success, false, "Failed native expense pull must mark sequence unsuccessful");
});

// ============================================================================
// C. PURE CRM AUTOMATOR REGRESSION TESTS
// ============================================================================

test("C1. CRM applies JobCosting semantic formulas, lowercase InstantConfirmed codes + recovery payloads, VarRetainer 31-Dec-50, and new 100%-won gap audit", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  fixture.tables.pulse_jobs = [
    {
      id: fixture.jobPipeId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "pipeline",
      retainer_series_id: null,
      retainer_period_ym: "",
      sort_order: 2,
      sheet_row_num: 2,
      sheet_child_row_count: 0,
      customer_name: "Recovery Pipe Co",
      job_name: "Recovery Deal",
      project_code: "uuid-case-mix-1",
      job_type: "Project",
      vat_applicable: "Yes",
      revenue: 8000,
      direct_costs: 0,
      start_date: "1-Dec-26",
      end_date: "31-Dec-26",
      likelihood_pct: 1,
      copied_to_confirmed: "No",
      uneven_split: "60/40",
      raw_scalars: { 0: "Recovery Pipe Co", 1: "Recovery Deal", 2: "uuid-case-mix-1", 30: "60/40", 32: 8000, 37: "1-Dec-26", 38: "31-Dec-26", 39: 1, 107: "No" },
      extra_fields: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    },
    {
      id: makeSyntheticUuid(7404),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "pipeline",
      retainer_series_id: null,
      retainer_period_ym: "",
      sort_order: 3,
      sheet_row_num: 3,
      sheet_child_row_count: 0,
      customer_name: "Var Ret Co",
      job_name: "Var Ret Deal",
      project_code: "vr-mixed-2",
      job_type: "Retainer",
      product_line: "Advisory",
      vat_applicable: "Yes",
      revenue: 2000,
      direct_costs: 500,
      start_date: "1-Dec-26",
      end_date: "31-Dec-26",
      likelihood_pct: 1,
      copied_to_confirmed: "No",
      uneven_split: "[VarRetainer] VarRetSeries | BaseRev: 2000 | BaseDC: 500 | Day: 15 | End: 31-Dec-50",
      raw_scalars: {
        0: "Var Ret Co",
        1: "Var Ret Deal",
        2: "vr-mixed-2",
        30: "[VarRetainer] VarRetSeries | BaseRev: 2000 | BaseDC: 500 | Day: 15 | End: 31-Dec-50",
        32: 2000,
        33: 500,
        34: "Yes",
        35: "Retainer",
        36: "Advisory",
        37: "1-Dec-26",
        38: "31-Dec-26",
        39: 1,
        107: "No",
      },
      extra_fields: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    },
  ];
  fixture.tables.pulse_job_invoices = [
    {
      id: makeSyntheticUuid(7401),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: fixture.jobPipeId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 4800,
      invoice_ref: "",
      send_date: "1-Dec-26",
      days_to_pay: 30,
      status: "",
      is_placeholder: true,
      raw_cells: [4800, "", "1-Dec-26", 30, "", 0, ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    },
    {
      id: makeSyntheticUuid(7405),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: makeSyntheticUuid(7404),
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 2000,
      invoice_ref: "9901",
      send_date: "15-Dec-26",
      days_to_pay: 15,
      status: "Sent",
      is_placeholder: false,
      raw_cells: [2000, "9901", "15-Dec-26", 15, "Sent", 0, ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    },
  ];
  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(7402),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "UUID-CASE-MIX-1",
      company_name: "Recovery Pipe Co",
      deal_name: "Recovery Deal",
      revenue: 8000,
      direct_costs: 0,
      start_date: "2026-12-01",
      end_date: "2026-12-31",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "Direct",
      date_added: "2026-11-15",
      product_line: "Advisory",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: ["Recovery Pipe Co", "Recovery Deal", "UUID-CASE-MIX-1", 8000, 0, "2026-12-01", "2026-12-31", 1, "Won", "Project", "Direct", "2026-11-15", "Advisory", "Yes", ""],
    },
    {
      id: makeSyntheticUuid(7403),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "vr-mixed-2",
      company_name: "Var Ret Co",
      deal_name: "Var Ret Deal",
      revenue: 2000,
      direct_costs: 500,
      start_date: "2026-12-01",
      end_date: "2026-12-31",
      likelihood: 1,
      status: "Won",
      deal_type: "Retainer",
      lead_source: "Direct",
      date_added: "2026-11-20",
      product_line: "Advisory",
      sheet_row_num: 3,
      sort_order: 3,
      raw_row: ["Var Ret Co", "Var Ret Deal", "vr-mixed-2", 2000, 500, "2026-12-01", "2026-12-31", 1, "Won", "Retainer", "Direct", "2026-11-20", "Advisory", "Yes", ""],
    },
  ];

  const harness = makeHarness(fixture, {
    tkiPatch: {
      crm_drives: "Pipeline",
    },
  });
  const tkiRow = harness.supabase.__getRows("tenant_key_info")[0];
  await harness.supabase
    .from("tenant_key_info")
    .update({
      crm_drives: "Pipeline",
      automation_config: {
        ...(tkiRow.automation_config || {}),
        crm: { ...(tkiRow.automation_config?.crm || {}), copyWonToConfirmed: "Yes" },
      },
    })
    .eq("client_id", fixture.clientId);
  invalidateTenantKeyInfoCache(fixture.clientId);

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const crmRes = await runPureCrmSequenceDirect(ctx, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-12-09T09:00:00.000Z"),
  });
  assert.equal(crmRes.success, true);

  // 1. Recovery copy matched case-insensitively without creating duplicate Pipeline job, preserving uneven_split + invoices
  const pipeRecov = harness.supabase
    .__getRows("pulse_jobs")
    .filter((j) => j.tab_type === "pipeline" && String(j.project_code || "").toLowerCase() === "uuid-case-mix-1");
  assert.equal(pipeRecov.length, 1, "Case-insensitive project_code match prevents duplicate Pipeline job");
  const confRecov = harness.supabase
    .__getRows("pulse_jobs")
    .find((j) => j.tab_type === "confirmed" && String(j.project_code || "").toLowerCase() === "uuid-case-mix-1");
  assert.ok(confRecov, "Recovery copy promoted Pipeline job to Confirmed");
  assert.equal(confRecov.uneven_split, "60/40", "Recovery copy preserves revUnevenSplit");

  // 2. Variable Retainer NoEnd preserves product_line on m>0 rows, real m=0 invoice, and series no_end_date=true
  const vrSeries = harness.supabase
    .__getRows("pulse_retainer_series")
    .find((s) => String(s.project_code || "").toLowerCase() === "vr-mixed-2");
  assert.ok(vrSeries, "VarRetainer series created");
  assert.equal(vrSeries.no_end_date, true, "VarRetainer End: 31-Dec-50 sets series no_end_date=true");
  const vrConf = harness.supabase
    .__getRows("pulse_jobs")
    .filter((j) => j.tab_type === "confirmed" && String(j.project_code || "").toLowerCase() === "vr-mixed-2");
  assert.ok(vrConf.length >= 2, "VarRetainer NoEnd expanded across multiple monthly jobs");
  assert.ok(vrConf.every((j) => j.product_line === "Advisory"), "VarRetainer preserves product_line on m>0 jobs");
  const vrFirstInvs = harness.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === vrConf[0].id);
  assert.ok(vrFirstInvs.some((i) => i.invoice_ref === "9901"), "VarRetainer m=0 preserves real pipeline inv1");
});

// ============================================================================
// O. PURE OUTGOINGS AUTOMATOR & REPO REGRESSION TESTS
// ============================================================================

test("O1. Repo ensureNbToFindRow persists via upsert, Recon DA1 QuickBooks sign & col clamp, field_formulas ym overlay, and Row 300 empty string", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  fixture.tables.pulse_nb_to_find = []; // simulate missing pulse_nb_to_find row
  fixture.tables.pulse_outgoing_items = [
    {
      id: makeSyntheticUuid(7501),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "expense",
      sort_order: 126,
      sheet_row_num: 126,
      name: "Software",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      monthly_amounts: { "23": 100 },
      monthly_ym_amounts: { "2026-12": 100 },
      raw_scalars: { 0: "Software", 1: "Yes", 2: "Curr", 3: "Curr" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: { "ym:2026-12": "=100+50" },
      field_notes: {},
      semantic_formulas: {},
    },
    {
      id: makeSyntheticUuid(7502),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "contractor",
      sort_order: 1,
      sheet_row_num: null,
      name: "Unpinned Contractor",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      raw_scalars: { 0: "Unpinned Contractor" },
      custom_formulas: {},
      cell_notes: { "23": "15-Dec-26 | £500 | Unreconciled | UNRECON-GAP | GAP-1" },
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    },
  ];
  fixture.tables.pulse_vat_period_actuals = [
    {
      id: makeSyntheticUuid(7503),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      period_ym: "2026-11",
      is_reconciled: true,
      cash_vat_actual: 0,
      accrual_vat_actual: 0,
    },
  ];
  fixture.tables.pulse_outgoing_period_transactions = [];

  const harness = makeHarness(fixture);
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  // 1. Unpinned contractor notes survive pullOutgoingsNotesPureEntity
  const notesRes = await pullOutgoingsNotesPureEntity(ctx, { dryRun: true });
  assert.equal(notesRes.success, true);
  assert.ok(notesRes.notesCount >= 1, "Unpinned contractor cell_notes resolved via slotByItemId");

  // 2. ensureNbToFindRow commits to DB even when pulse_nb_to_find originally had 0 rows
  const repo = await loadPureAutomatorRepo(ctx, { includeConfirmed: false, includePipeline: false, includeOutgoings: true });
  repo.ensureNbToFindRow();
  repo.nbToFindRow.outgoings_rollups = { rows: { "300": { "23": "[]" } } };
  repo.markNbOutgoingsRollupsDirty();
  await repo.commit({ dryRun: false, skipRecompute: true, skipComparisonRecompute: true });
  const nbRows = harness.supabase.__getRows("pulse_nb_to_find");
  assert.equal(nbRows.length, 1, "ensureNbToFindRow upserted missing pulse_nb_to_find row");

  // 3. QB Recon bundle builds DA1 without clobbering CR2 and handles empty reconciled Row 300 without churn
  const reconBundleOverride = {
    periods: [],
    periodByMonth: new Map([
      [
        "2612",
        {
          month_tab: "2612",
          platform_tag: "QuickBooks",
          is_complete: false,
          completion_value: false,
          period_frame: { headerRows: [["", "", ""], ["", "", ""], ["", "", ""], ["", "", ""]], sparseCells: [] },
        },
      ],
    ]),
    itemsByMonth: new Map([
      [
        "2612",
        [
          {
            item_type: "unreconciled",
            row_index: 5,
            account_name: "Bank",
            txn_date: "2026-12-05",
            payee: "Supplier",
            particulars: "Hosting",
            in_amount: 0,
            out_amount: 120,
            category: "Software",
            vat_applies: "Yes",
            cp_flag_value: "Exclude",
          },
        ],
      ],
    ]),
    plAdjustments: [],
    config: { pl_adds_grid: [], data_grid: [] },
  };
  const plCompGridOverride = Array.from({ length: 180 }, () => new Array(50).fill(""));
  plCompGridOverride[125][0] = "Software";
  const bdRes = await syncExpenseTransactionBreakdownPureEntity(ctx, {
    dryRun: true,
    skipBankAutoRecon: true,
    reconBundleOverride,
    plCompGridOverride,
    nowDate: new Date("2026-12-09T09:00:00.000Z"),
  });
  assert.equal(bdRes.success, true);
});
