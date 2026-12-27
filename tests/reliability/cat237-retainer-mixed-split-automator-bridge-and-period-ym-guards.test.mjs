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
  invalidateSheetContextCache,
  resolveSupabaseSheetContext,
} = await import("../../services/masterEngineService.js");
const {
  extractTypedKeyInfoFromGrids,
  invalidateTenantKeyInfoCache,
} = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const { resetInvoiceLineAllocationsSchemaStatusCache } = await import("../../services/invoiceLineAllocationsSchemaStatus.js");
const { NATIVE_INVOICE_DEFAULT_HEADERS } = await import("../../services/nativeAccountingPullService.js");
const { runPureInvoiceSequenceDirect } = await import("../../services/automators/pureInvoiceAutomatorService.js");
const { checkRevenueMismatchFromEntities_ } = await import("../../services/proactiveEntityChecks.js");
const { checkRetainerScheduleAnomaliesFromEntities_ } = await import("../../services/proactiveEntitySecondaryChecks.js");
const {
  applyRetainerInboundQuarantineToMerge_,
  inspectInboundRetainerInvoiceEdits_,
} = await import("../../services/clientSheetBridgeService.js");
const { extractFixedRetainerPeriodsForJob } = await import("../../services/phase8BridgeLayoutService.js");

function makeAutomatorHarness({ extraJobs = [], extraJobInvoices = [], accountingInvoices = [], retainerSeries = [] } = {}) {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientYmLookupsCache();
  resetInvoiceLineAllocationsSchemaStatusCache();

  const fixture = buildPureRelationalPhase9TenantFixture();
  const keyInfo = Array.from({ length: 30 }, () => new Array(26).fill(""));
  keyInfo[1][1] = "2026-04-01";
  keyInfo[7][1] = "Cash";
  keyInfo[8][1] = 0.2;
  keyInfo[10][3] = "Standard";
  keyInfo[14][3] = "Dates";
  keyInfo[16][1] = "GBP";
  keyInfo[3][16] = "Xero";
  keyInfo[17][5] = "Raw date rounding";

  const alert = Array.from({ length: 120 }, () => new Array(68).fill(""));
  alert[1][2] = "Confirmed";
  alert[31][1] = "All";
  alert[38][0] = "Missing invoice?"; alert[38][1] = "Include";
  alert[38][3] = "Look for slot";
  alert[38][5] = 2;
  alert[38][7] = "Yes";
  alert[39][0] = "Client mismatch"; alert[39][1] = "Include";
  alert[40][0] = "Inv amt mismatch?"; alert[40][1] = "Include";
  alert[41][0] = "Sent date mismatch?"; alert[41][1] = "Include";
  alert[42][0] = "Duplicate inv no ?"; alert[42][1] = "Ignore";
  alert[43][0] = "Fully paid on mismatch?"; alert[43][1] = "Include";
  alert[44][0] = "Status mismatch?"; alert[44][1] = "Include";
  alert[46][1] = "No";
  alert[49][1] = "50-50";
  alert[50][1] = 28;
  alert[51][1] = 30;

  const invHeaders = [...NATIVE_INVOICE_DEFAULT_HEADERS];
  const invAppRows = Array.from({ length: 4 }, () => new Array(90).fill(""));
  invAppRows[0][5] = "Full";
  invAppRows[0][78] = "Yes";
  const buHeaders = ["Client", "Job", "Invoice amount", "Total excl VAT", "VAT included", "Invoice no", "Sent date", "Due date", "Fully paid on", "Status", "Currency"];
  buHeaders.forEach((h, i) => {
    invAppRows[1][27 + i] = h;
    invAppRows[2][72 + i] = h;
  });

  const invDashH = ["Client", "Job", "Invoice amount", "Total excl VAT", "VAT included", "Invoice no", "Sent date", "Pay date", "Status", "InvSeq", "CellRef"];
  const invDashRow = new Array(90).fill("");
  for (const off of [0, 15, 30, 76]) invDashH.forEach((h, i) => { invDashRow[off + i] = h; });
  const invDashRows = [new Array(90).fill(""), invDashRow];

  const invComp = Array.from({ length: 6 }, () => new Array(80).fill(""));
  invComp[1][0] = "All";
  invComp[1][4] = true;
  invComp[3][27] = "Dashboard compare";
  buHeaders.forEach((h, i) => { invComp[4][i] = h; });
  invComp[4][12] = "Invoice no";
  invComp[4][13] = "Client";
  invComp[4][14] = "Invoice amt";
  invComp[4][15] = "Sent date";
  invComp[4][16] = "Pay date";
  invComp[4][17] = "Status";
  invComp[4][18] = "Missing invoice?";
  invComp[4][19] = "Client mismatch";
  invComp[4][20] = "Inv amt mismatch?";
  invComp[4][21] = "Sent date mismatch?";
  invComp[4][22] = "Duplicate inv no ?";
  invComp[4][23] = "Fully paid on mismatch?";
  invComp[4][24] = "Status mismatch?";
  invComp[4][27] = "Push?";
  invDashH.forEach((h, i) => { invComp[4][45 + i] = h; });

  const tables = JSON.parse(JSON.stringify(fixture.tables));
  tables.clients = (tables.clients || []).map((c) => ({
    ...c,
    sheet_bridge_mode: "off",
    metadata: {
      ...(c.metadata || {}),
      stage1_read_mode: "pure_entity",
      stage2_write_mode: "pure_entity",
      stage3_automator_mode: "pure_entity",
      sheet_bridge_mode: "off",
    },
  }));
  const prevTki = tables.tenant_key_info?.[0] || {
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    normalized_key: fixture.clientName.toLowerCase(),
  };
  const extracted = extractTypedKeyInfoFromGrids({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    normalizedKey: prevTki.normalized_key,
    masterKeyInfoGrid: keyInfo,
    dataChgAlertGrid: alert,
    existingTenantKeyInfo: prevTki,
  });
  tables.tenant_key_info = [
    {
      ...extracted,
      accounting_tool: "Xero",
      invoice_method: "Whole",
      primary_currency: "GBP",
      default_days_to_pay: 30,
      automation_config: {
        ...(extracted.automation_config || {}),
        invoiceNumberFormatting: "Full",
        invoices: { ...((extracted.automation_config || {}).invoices || {}), autoMatchDrafts: true },
      },
      connector_state: {
        ...(prevTki.connector_state || {}),
        inv_headers: invHeaders,
        inv_app_list_meta: { headerRows: invAppRows.slice(0, 3), dashHeaderRows: invDashRows },
        inv_comp_controls: { headerRows: invComp.slice(0, 5) },
        script_properties: {},
      },
    },
  ];
  tables.pulse_retainer_series = retainerSeries.map((s) => ({
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    tab_type: "confirmed",
    series_type: "fixed",
    billing_interval_months: 1,
    invoice_send_day: 1,
    no_end_date: false,
    metadata: {},
    ...s,
  }));
  tables.pulse_jobs = extraJobs.map((j, idx) => ({
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    tab_type: "confirmed",
    retainer_series_id: null,
    retainer_period_ym: "",
    sort_order: idx,
    sheet_row_num: 2 + idx,
    sheet_child_row_count: 0,
    lead_owner: "",
    date_confirmed: "01-Jul-26",
    lead_source: "",
    job_type: "Project",
    product_line: "",
    vat_applicable: "Yes",
    direct_costs: 0,
    recharged_expenses: 0,
    start_date: "01-Jul-26",
    end_date: "31-Mar-27",
    no_end_date: false,
    likelihood_pct: null,
    copied_to_confirmed: "",
    is_job_costing: false,
    uneven_split: "",
    raw_scalars: {},
    extra_fields: {},
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
    semantic_formulas: {},
    ...j,
  }));
  tables.pulse_job_invoices = extraJobInvoices.map((inv) => ({
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    retainer_period_id: null,
    accounting_invoice_id: null,
    accounting_line_ids: [],
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    days_to_pay: 14,
    status: "Draft",
    of_which_recharged: 0,
    cost_month: "",
    description: "",
    is_placeholder: false,
    raw_cells: [],
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
    semantic_formulas: {},
    ...inv,
  }));
  tables.accounting_invoices = accountingInvoices.map((rec, idx) => ({
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    record_kind: "invoice",
    sort_order: idx,
    source_record_key: rec.external_id || rec.invoice_number || `inv-${idx}`,
    currency_code: "GBP",
    currency_rate: 1,
    invoice_type: "ACCREC",
    status: "AUTHORISED",
    sent_to_contact: true,
    issue_date: "2027-01-01",
    due_date: "2027-01-15",
    fully_paid_date: "",
    reference: "",
    description: "",
    tracking_category: "",
    recharged_amount: 0,
    raw_row: [],
    ...rec,
  }));

  const harness = resetOfflineHarness({
    supabaseSeed: tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  return { fixture, harness };
}

test("Cat237.1: pureInvoiceAutomatorService holds expanded/mixed retainer invoice amounts while syncing status", async () => {
  const retSeriesId = makeSyntheticUuid(237001);
  const retJobId = makeSyntheticUuid(237002);
  const retInvId = makeSyntheticUuid(237003);
  const acctInvId = makeSyntheticUuid(237004);
  const projJobId = makeSyntheticUuid(237005);
  const projInvId = makeSyntheticUuid(237006);
  const projAcctId = makeSyntheticUuid(237007);

  const { fixture, harness } = makeAutomatorHarness({
    retainerSeries: [
      {
        id: retSeriesId,
        series_key: "fr::r2::primal::development",
        customer_name: "PRIMAL STRENGTH LIMITED",
        series_name: "Development",
        base_revenue: 3360,
        start_date: "1-Jul-26",
        end_date: "31-Mar-27",
      },
    ],
    extraJobs: [
      {
        id: retJobId,
        retainer_series_id: retSeriesId,
        customer_name: "PRIMAL STRENGTH LIMITED",
        job_name: "Development",
        job_type: "Retainer",
        revenue: 3360,
        sheet_child_row_count: 1,
        start_date: "1-Jul-26",
        end_date: "31-Mar-27",
      },
      {
        id: projJobId,
        customer_name: "Acme Ltd",
        job_name: "Build",
        job_type: "Project",
        revenue: 1000,
        start_date: "1-Nov-26",
        end_date: "30-Nov-26",
      },
    ],
    extraJobInvoices: [
      {
        id: retInvId,
        job_id: retJobId,
        accounting_invoice_id: acctInvId,
        accounting_line_ids: ["li-ret"],
        row_offset: 1,
        slot_index: 0,
        amount: 3360,
        invoice_ref: "INV-1657",
        send_date: "1-Jan-27",
        status: "Draft",
      },
      {
        id: projInvId,
        job_id: projJobId,
        accounting_invoice_id: projAcctId,
        row_offset: 0,
        slot_index: 0,
        amount: 1000,
        invoice_ref: "INV-2001",
        send_date: "1-Nov-26",
        status: "Draft",
      },
    ],
    accountingInvoices: [
      {
        id: acctInvId,
        external_id: "x-1657",
        invoice_number: "INV-1657",
        contact_name: "PRIMAL STRENGTH LIMITED",
        status: "AUTHORISED",
        sent_to_contact: true,
        issue_date: "2027-01-01",
        due_date: "2027-01-15",
        sub_total: 6360,
        tax_total: 1272,
        total: 7632,
        line_items: [
          { id: "li-ret", a: 3360, d: "Shopify Design and Development — Ongoing Success", r: 0, ac: "200", an: "Sales" },
          { id: "li-extra", a: 3000, d: "December Additional Hours", r: 0, ac: "200", an: "Sales" },
        ],
      },
      {
        id: projAcctId,
        external_id: "x-2001",
        invoice_number: "INV-2001",
        contact_name: "Acme Ltd",
        status: "AUTHORISED",
        sent_to_contact: true,
        issue_date: "2026-11-01",
        due_date: "2026-12-01",
        sub_total: 1400,
        tax_total: 280,
        total: 1680,
        line_items: [{ id: "li-p1", a: 1400, d: "Build + scope change", r: 0, ac: "200", an: "Sales" }],
      },
    ],
  });

  const sbCtx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const res = await runPureInvoiceSequenceDirect(sbCtx, {
    skipPull: true,
    nowDate: new Date("2026-12-27T12:00:00Z"),
  });

  const allJobInvs = harness.supabase.__getRows("pulse_job_invoices");
  const retRow = allJobInvs.find((r) => r.id === retInvId);
  const projRow = allJobInvs.find((r) => r.id === projInvId);
  assert.equal(Number(retRow.amount), 3360, "Expanded mixed retainer invoice must NOT overwrite amount");
  assert.equal(retRow.status, "Sent", "Non-amount status update should still sync cleanly");
  assert.equal(Number(projRow.amount), 1000, "Automated sync must NOT piggyback >= £0.05 amount overwrite onto status change");
  assert.equal(projRow.status, "Sent", "Non-amount status update on project should still sync");
  assert.ok((res.logs || []).some((l) => l.includes("Held expanded invoice INV-1657")));
});

test("Cat237.2: future Draft mixed-line retainer invoice raises revenue_mismatch and suppresses schedule_overflow", () => {
  const jobId = makeSyntheticUuid(237010);
  const seriesId = makeSyntheticUuid(237011);
  const acctId = makeSyntheticUuid(237012);
  const normalJobId = makeSyntheticUuid(237013);
  const normalSeriesId = makeSyntheticUuid(237014);

  const bundle = {
    confirmedJobs: [
      {
        id: jobId,
        retainer_series_id: seriesId,
        sheet_row_num: 328,
        sheet_child_row_count: 2,
        customer_name: "PRIMAL STRENGTH LIMITED",
        job_name: "Development",
        project_code: "869CRCBM4",
        revenue: 3360,
        direct_costs: 0,
        recharged_expenses: 0,
        job_type: "Retainer",
        start_date: "1-Dec-26",
        end_date: "31-Jan-27",
        raw_scalars: {},
      },
      {
        id: normalJobId,
        retainer_series_id: normalSeriesId,
        sheet_row_num: 350,
        sheet_child_row_count: 2,
        customer_name: "Clean Co",
        job_name: "Monthly Retainer",
        project_code: "CLEAN-1",
        revenue: 2000,
        direct_costs: 0,
        recharged_expenses: 0,
        job_type: "Retainer",
        start_date: "1-Dec-26",
        end_date: "31-Jan-27",
        raw_scalars: {},
      },
    ],
    pipelineJobs: [],
    invoicesByJobId: new Map([
      [jobId, [
        { id: "p-dec", job_id: jobId, row_offset: 1, slot_index: 0, amount: 3360, invoice_ref: "INV-1568", send_date: "1-Dec-26", status: "Paid" },
        { id: "p-jan", job_id: jobId, accounting_invoice_id: acctId, row_offset: 2, slot_index: 0, amount: 6360, invoice_ref: "INV-1657", send_date: "1-Jan-27", status: "Draft" },
      ]],
      [normalJobId, [
        { id: "c-dec", job_id: normalJobId, row_offset: 1, slot_index: 0, amount: 2000, invoice_ref: "INV-C1", send_date: "1-Dec-26", status: "Paid" },
        { id: "c-jan", job_id: normalJobId, row_offset: 2, slot_index: 0, amount: 2000, invoice_ref: "INV-C2", send_date: "1-Jan-27", status: "Draft" },
      ]],
    ]),
    expensesByJobId: new Map(),
    retainerPeriodsByJobId: new Map(),
    seriesById: new Map([
      [seriesId, { id: seriesId, billing_interval_months: 1 }],
      [normalSeriesId, { id: normalSeriesId, billing_interval_months: 1 }],
    ]),
    accountingInvoices: [
      {
        id: acctId,
        contact_name: "PRIMAL STRENGTH LIMITED",
        invoice_number: "INV-1657",
        line_items: [
          { a: 3360, d: "Ongoing Success", r: 0, ac: "200", an: "Sales" },
          { a: 3000, d: "December Additional Hours", r: 0, ac: "200", an: "Sales" },
        ],
      },
    ],
    automationLogEntries: [],
  };

  const shared = { relationalBundle: bundle, now: new Date("2026-12-27T12:00:00Z") };
  const revAlerts = checkRevenueMismatchFromEntities_("Eleven", shared);
  const schedAlerts = checkRetainerScheduleAnomaliesFromEntities_("Eleven", shared);

  assert.equal(revAlerts.length, 1);
  assert.equal(revAlerts[0].jobUuid, jobId);
  assert.equal(revAlerts[0].heading, "Retainer invoice includes extra ad-hoc items");
  assert.equal(revAlerts[0].mixedRetainerSplit.extraTotal, 3000);
  assert.equal(
    schedAlerts.filter((a) => a.jobUuid === jobId && a.anomalyKind === "schedule_overflow").length,
    0,
    "schedule_overflow must be suppressed when mixed-line revenue_mismatch already fires"
  );
  assert.equal(revAlerts.filter((a) => a.jobUuid === normalJobId).length, 0);
});

test("Cat237.3: applyRetainerInboundQuarantineToMerge_ reverts blocked Sheet amount edits on fixed retainers", () => {
  const jobId = makeSyntheticUuid(237020);
  const acctId = makeSyntheticUuid(237021);
  const rowVals = new Array(65).fill("");
  rowVals[41] = 6360;
  rowVals[42] = "INV-1657";
  rowVals[43] = "1-Jan-27";
  rowVals[45] = "Draft";
  const mergedValues = [];
  mergedValues[334] = [...rowVals];
  const nextBaselineValues = [];
  nextBaselineValues[334] = [...rowVals];

  const confMr = {
    tabName: "Confirmed",
    merge: {
      mergedValues,
      nextBaselineValues,
      inboundCellChanges: [
        { tabName: "Confirmed", row0: 334, col0: 41, from: 3360, to: 6360 },
        { tabName: "Confirmed", row0: 334, col0: 45, from: "Draft", to: "Sent" },
      ],
      outboundCellChanges: [],
      revertedOutboundOnlyEdits: [],
    },
  };

  const findings = inspectInboundRetainerInvoiceEdits_({
    confirmedMergeResult: confMr,
    confirmedJobs: [{
      id: jobId,
      sheet_row_num: 328,
      sheet_child_row_count: 9,
      customer_name: "PRIMAL STRENGTH LIMITED",
      job_name: "Development",
      project_code: "869CRCBM4",
      revenue: 3360,
      job_type: "Retainer",
      start_date: "1-Jul-26",
      end_date: "31-Mar-27",
    }],
    invoicesByJobId: new Map([[jobId, [
      { id: "ji-7", job_id: jobId, accounting_invoice_id: acctId, row_offset: 7, slot_index: 0, amount: 3360, invoice_ref: "INV-1657", send_date: "1-Jan-27", status: "Draft" },
    ]]]),
    retainerSeriesById: new Map(),
    accountingInvoices: [{
      id: acctId,
      contact_name: "PRIMAL STRENGTH LIMITED",
      invoice_number: "INV-1657",
      line_items: [
        { a: 3360, d: "Ongoing Success", r: 0, ac: "200", an: "Sales" },
        { a: 3000, d: "December Additional Hours", r: 0, ac: "200", an: "Sales" },
      ],
    }],
  });

  assert.equal(findings.length, 1);
  assert.equal(findings[0].shouldQuarantineRevert, true);

  const qRes = applyRetainerInboundQuarantineToMerge_(confMr, findings);
  assert.equal(qRes.revertedCount, 1);
  assert.equal(confMr.merge.mergedValues[334][41], 3360);
  assert.equal(confMr.merge.nextBaselineValues[334][41], 3360);
  assert.equal(confMr.merge.inboundCellChanges.some((c) => c.col0 === 41), false);
  assert.equal(confMr.merge.inboundCellChanges.some((c) => c.col0 === 45), true);
  assert.equal(confMr.merge.outboundCellChanges.length, 1);
  assert.equal(confMr.merge.outboundCellChanges[0].to, 3360);
  assert.equal(confMr.merge.revertedOutboundOnlyEdits.length, 1);
});

test("Cat237.4: extractFixedRetainerPeriodsForJob anchors period_ym to contract schedule, preserves valid existing, heals duplicates, and keeps multi-month spacing", () => {
  // 1) Lousin-style re-dated invoices (15-Nov-26, 15-Nov-26, 15-Dec-26 on 19-Oct-26 contract)
  const lousin = extractFixedRetainerPeriodsForJob({
    job: {
      id: "j-lousin",
      client_id: "c-1",
      client_name: "Eleven",
      tab_type: "confirmed",
      retainer_series_id: "s-lousin",
      customer_name: "Lousin Apparel Limited",
      job_name: "OS Retainer",
      job_type: "Retainer",
      start_date: "19-Oct-26",
      end_date: "18-Jan-27",
      revenue: 1250,
      sheet_child_row_count: 3,
      extra_fields: {},
    },
    seriesById: new Map([["s-lousin", { id: "s-lousin", series_type: "fixed", billing_interval_months: 1 }]]),
    invoicesForJob: [
      { id: "i1", row_offset: 1, slot_index: 0, amount: 1250, send_date: "15-Nov-26" },
      { id: "i2", row_offset: 2, slot_index: 0, amount: 1250, send_date: "15-Nov-26" },
      { id: "i3", row_offset: 3, slot_index: 0, amount: 1250, send_date: "15-Dec-26" },
    ],
    existingPeriods: [
      { id: "ep0", period_index: 0, period_ym: "2026-11", metadata: { sourceRowOffset: 1 } },
      { id: "ep1", period_index: 1, period_ym: "2026-11", metadata: { sourceRowOffset: 2 } },
      { id: "ep2", period_index: 2, period_ym: "2026-12", metadata: { sourceRowOffset: 3 } },
    ],
  });
  assert.deepEqual(lousin.periods.map((p) => p.period_ym), ["2026-10", "2026-11", "2026-12"]);

  // 2) Valid unique existing period_ym is preserved even if invoice send_date shifts across month boundary
  const preserved = extractFixedRetainerPeriodsForJob({
    job: {
      id: "j-pres",
      client_id: "c-1",
      client_name: "Eleven",
      tab_type: "confirmed",
      retainer_series_id: "s-pres",
      customer_name: "Stable Co",
      job_name: "Retainer",
      job_type: "Retainer",
      start_date: "1-Oct-26",
      end_date: "31-Dec-26",
      revenue: 1000,
      sheet_child_row_count: 3,
      extra_fields: {},
    },
    seriesById: new Map([["s-pres", { id: "s-pres", series_type: "fixed", billing_interval_months: 1 }]]),
    invoicesForJob: [
      { id: "p1", row_offset: 1, slot_index: 0, amount: 1000, send_date: "15-Nov-26" },
      { id: "p2", row_offset: 2, slot_index: 0, amount: 1000, send_date: "15-Nov-26" },
      { id: "p3", row_offset: 3, slot_index: 0, amount: 1000, send_date: "15-Dec-26" },
    ],
    existingPeriods: [
      { id: "pp0", period_index: 0, period_ym: "2026-10", metadata: { sourceRowOffset: 1 } },
      { id: "pp1", period_index: 1, period_ym: "2026-11", metadata: { sourceRowOffset: 2 } },
      { id: "pp2", period_index: 2, period_ym: "2026-12", metadata: { sourceRowOffset: 3 } },
    ],
  });
  assert.deepEqual(preserved.periods.map((p) => p.period_ym), ["2026-10", "2026-11", "2026-12"]);

  // 3) Multi-month (quarterly) spacing inferred from invoice amount keeps 3-month cadence
  const quarterly = extractFixedRetainerPeriodsForJob({
    job: {
      id: "j-q",
      client_id: "c-1",
      client_name: "Thrive",
      tab_type: "confirmed",
      retainer_series_id: "s-q",
      customer_name: "Quarterly Co",
      job_name: "Retainer",
      job_type: "Retainer",
      start_date: "1-Jul-26",
      end_date: "31-Dec-26",
      revenue: 1000,
      sheet_child_row_count: 2,
      extra_fields: {},
    },
    seriesById: new Map([["s-q", { id: "s-q", series_type: "fixed", billing_interval_months: 1 }]]),
    invoicesForJob: [
      { id: "q1", row_offset: 1, slot_index: 0, amount: 3000, send_date: "1-Jul-26" },
      { id: "q2", row_offset: 2, slot_index: 0, amount: 3000, send_date: "1-Oct-26" },
    ],
  });
  assert.deepEqual(quarterly.periods.map((p) => p.period_ym), ["2026-07", "2026-10"]);
});

test("Cat237.5: duplicate_month_invoices exempts distinct scheduled retainer periods matching monthly fee while still catching ad-hoc, same-row, duplicate-ym, and overflow duplicates", () => {
  const now = new Date("2026-12-27T00:00:00Z");

  function runCase({ jobId, endDate = "31-Dec-26", childCount = 3, periods = [], invoices = [] }) {
    const bundle = {
      confirmedJobs: [
        {
          id: jobId,
          sheet_row_num: 406,
          sheet_child_row_count: childCount,
          customer_name: "Lousin Apparel Limited",
          job_name: "Development, Web Design, Ecommerce",
          project_code: "869E82R3A",
          revenue: 1250,
          job_type: "Retainer",
          start_date: "15-Oct-26",
          end_date: endDate,
          raw_scalars: {},
        },
      ],
      pipelineJobs: [],
      invoicesByJobId: new Map([[jobId, invoices]]),
      expensesByJobId: new Map(),
      retainerPeriodsByJobId: new Map([[jobId, periods]]),
      seriesById: new Map(),
      accountingInvoices: [],
      automationLogEntries: [],
    };
    return checkRetainerScheduleAnomaliesFromEntities_("Eleven", { relationalBundle: bundle, now })
      .filter((a) => a.anomalyKind === "duplicate_month_invoices");
  }

  // 1) Exempt (Lousin pattern): distinct row_offset >= 1, distinct explicit period_ym, each £1,250, no overflow
  const case1 = runCase({
    jobId: "j-dup-1",
    periods: [
      { id: "p-1", job_id: "j-dup-1", period_index: 0, period_ym: "2026-10", metadata: { sourceRowOffset: 1 } },
      { id: "p-2", job_id: "j-dup-1", period_index: 1, period_ym: "2026-11", metadata: { sourceRowOffset: 2 } },
      { id: "p-3", job_id: "j-dup-1", period_index: 2, period_ym: "2026-12", metadata: { sourceRowOffset: 3 } },
    ],
    invoices: [
      { id: "i-1", job_id: "j-dup-1", row_offset: 1, slot_index: 0, amount: 1250, invoice_ref: "INV-1615", send_date: "15-Nov-26", status: "Paid", retainer_period_id: "p-1" },
      { id: "i-2", job_id: "j-dup-1", row_offset: 2, slot_index: 0, amount: 1250, invoice_ref: "INV-1647", send_date: "15-Nov-26", status: "Paid", retainer_period_id: "p-2" },
      { id: "i-3", job_id: "j-dup-1", row_offset: 3, slot_index: 0, amount: 1250, invoice_ref: "INV-1648", send_date: "15-Dec-26", status: "Sent", retainer_period_id: "p-3" },
    ],
  });
  assert.equal(case1.length, 0, "Lousin pattern with distinct scheduled periods matching £1,250 must be exempted");

  // 2) Exempt with recharged costs: amount £1,350, of_which_recharged £100 -> net fee £1,250 = target
  const case2 = runCase({
    jobId: "j-dup-2",
    periods: [
      { id: "p-1", job_id: "j-dup-2", period_index: 0, period_ym: "2026-10", metadata: { sourceRowOffset: 1 } },
      { id: "p-2", job_id: "j-dup-2", period_index: 1, period_ym: "2026-11", metadata: { sourceRowOffset: 2 } },
      { id: "p-3", job_id: "j-dup-2", period_index: 2, period_ym: "2026-12", metadata: { sourceRowOffset: 3 } },
    ],
    invoices: [
      { id: "i-1", job_id: "j-dup-2", row_offset: 1, slot_index: 0, amount: 1350, of_which_recharged: 100, invoice_ref: "INV-1615", send_date: "15-Nov-26", status: "Paid", retainer_period_id: "p-1" },
      { id: "i-2", job_id: "j-dup-2", row_offset: 2, slot_index: 0, amount: 1250, invoice_ref: "INV-1647", send_date: "15-Nov-26", status: "Paid", retainer_period_id: "p-2" },
      { id: "i-3", job_id: "j-dup-2", row_offset: 3, slot_index: 0, amount: 1250, invoice_ref: "INV-1648", send_date: "15-Dec-26", status: "Sent", retainer_period_id: "p-3" },
    ],
  });
  assert.equal(case2.length, 0, "Distinct scheduled periods matching net fee after recharged costs must be exempted");

  // 3) Still fires on non-fee ad-hoc amount (£500 instead of £1,250)
  const case3 = runCase({
    jobId: "j-dup-3",
    periods: [
      { id: "p-1", job_id: "j-dup-3", period_index: 0, period_ym: "2026-10", metadata: { sourceRowOffset: 1 } },
      { id: "p-2", job_id: "j-dup-3", period_index: 1, period_ym: "2026-11", metadata: { sourceRowOffset: 2 } },
      { id: "p-3", job_id: "j-dup-3", period_index: 2, period_ym: "2026-12", metadata: { sourceRowOffset: 3 } },
    ],
    invoices: [
      { id: "i-1", job_id: "j-dup-3", row_offset: 1, slot_index: 0, amount: 1250, invoice_ref: "INV-1615", send_date: "15-Nov-26", status: "Paid", retainer_period_id: "p-1" },
      { id: "i-2", job_id: "j-dup-3", row_offset: 2, slot_index: 0, amount: 500, invoice_ref: "INV-1647", send_date: "15-Nov-26", status: "Paid", retainer_period_id: "p-2" },
      { id: "i-3", job_id: "j-dup-3", row_offset: 3, slot_index: 0, amount: 1250, invoice_ref: "INV-1648", send_date: "15-Dec-26", status: "Sent", retainer_period_id: "p-3" },
    ],
  });
  assert.equal(case3.length, 1, "Non-fee ad-hoc invoice in same month must still fire duplicate_month_invoices");

  // 4) Still fires on same row (both on row_offset 1) on a monthly retainer (expectedCadence === 1)
  const case4 = runCase({
    jobId: "j-dup-4",
    endDate: "31-Jan-27",
    childCount: 3,
    periods: [
      { id: "p-1", job_id: "j-dup-4", period_index: 0, period_ym: "2026-10", metadata: { sourceRowOffset: 1 } },
      { id: "p-2", job_id: "j-dup-4", period_index: 1, period_ym: "2026-11", metadata: { sourceRowOffset: 2 } },
      { id: "p-3", job_id: "j-dup-4", period_index: 2, period_ym: "2026-12", metadata: { sourceRowOffset: 3 } },
    ],
    invoices: [
      { id: "i-1", job_id: "j-dup-4", row_offset: 1, slot_index: 0, amount: 1250, invoice_ref: "INV-1615", send_date: "15-Nov-26", status: "Paid", retainer_period_id: "p-1" },
      { id: "i-2", job_id: "j-dup-4", row_offset: 1, slot_index: 1, amount: 1250, invoice_ref: "INV-1647", send_date: "15-Nov-26", status: "Paid", retainer_period_id: "p-1" },
      { id: "i-3", job_id: "j-dup-4", row_offset: 2, slot_index: 0, amount: 1250, invoice_ref: "INV-1648", send_date: "15-Dec-26", status: "Sent", retainer_period_id: "p-2" },
      { id: "i-4", job_id: "j-dup-4", row_offset: 3, slot_index: 0, amount: 1250, invoice_ref: "INV-1649", send_date: "15-Jan-27", status: "Sent", retainer_period_id: "p-3" },
    ],
  });
  assert.equal(case4.length, 1, "Two same-month invoices on the same row_offset must still fire duplicate_month_invoices");

  // 5) Still fires on duplicate period_ym (both linked to 2026-11)
  const case5 = runCase({
    jobId: "j-dup-5",
    periods: [
      { id: "p-1", job_id: "j-dup-5", period_index: 0, period_ym: "2026-11", metadata: { sourceRowOffset: 1 } },
      { id: "p-2", job_id: "j-dup-5", period_index: 1, period_ym: "2026-11", metadata: { sourceRowOffset: 2 } },
      { id: "p-3", job_id: "j-dup-5", period_index: 2, period_ym: "2026-12", metadata: { sourceRowOffset: 3 } },
    ],
    invoices: [
      { id: "i-1", job_id: "j-dup-5", row_offset: 1, slot_index: 0, amount: 1250, invoice_ref: "INV-1615", send_date: "15-Nov-26", status: "Paid", retainer_period_id: "p-1" },
      { id: "i-2", job_id: "j-dup-5", row_offset: 2, slot_index: 0, amount: 1250, invoice_ref: "INV-1647", send_date: "15-Nov-26", status: "Paid", retainer_period_id: "p-2" },
      { id: "i-3", job_id: "j-dup-5", row_offset: 3, slot_index: 0, amount: 1250, invoice_ref: "INV-1648", send_date: "15-Dec-26", status: "Sent", retainer_period_id: "p-3" },
    ],
  });
  assert.equal(case5.length, 1, "Two same-month invoices with duplicate period_ym must still fire duplicate_month_invoices");

  // 6) Still fires on schedule overflow (4 rows of £1,250 across a 3-month contract)
  const case6 = runCase({
    jobId: "j-dup-6",
    endDate: "31-Dec-26",
    childCount: 4,
    periods: [
      { id: "p-1", job_id: "j-dup-6", period_index: 0, period_ym: "2026-10", metadata: { sourceRowOffset: 1 } },
      { id: "p-2", job_id: "j-dup-6", period_index: 1, period_ym: "2026-11", metadata: { sourceRowOffset: 2 } },
      { id: "p-3", job_id: "j-dup-6", period_index: 2, period_ym: "2026-12", metadata: { sourceRowOffset: 3 } },
      { id: "p-4", job_id: "j-dup-6", period_index: 3, period_ym: "2027-01", metadata: { sourceRowOffset: 4 } },
    ],
    invoices: [
      { id: "i-1", job_id: "j-dup-6", row_offset: 1, slot_index: 0, amount: 1250, invoice_ref: "INV-1615", send_date: "15-Nov-26", status: "Paid", retainer_period_id: "p-1" },
      { id: "i-2", job_id: "j-dup-6", row_offset: 2, slot_index: 0, amount: 1250, invoice_ref: "INV-1647", send_date: "15-Nov-26", status: "Paid", retainer_period_id: "p-2" },
      { id: "i-3", job_id: "j-dup-6", row_offset: 3, slot_index: 0, amount: 1250, invoice_ref: "INV-1648", send_date: "15-Dec-26", status: "Sent", retainer_period_id: "p-3" },
      { id: "i-4", job_id: "j-dup-6", row_offset: 4, slot_index: 0, amount: 1250, invoice_ref: "INV-1649", send_date: "15-Jan-27", status: "Sent", retainer_period_id: "p-4" },
    ],
  });
  assert.equal(case6.length, 1, "Schedule overflow must still fire duplicate_month_invoices");
});
