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
  scoreClientMatch_,
  normalizeClientMatchText_,
  findSlotWithTolerance_,
} = await import("../../services/nativeInvoiceAutomatorService.js");
const { evaluateMultiJobLineGuard_ } = await import("../../services/invoiceMatchingHelpers.js");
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

function makeFullConfirmedHeaders() {
  const h = new Array(105).fill("");
  h[0] = "Client";
  h[1] = "Job name";
  h[2] = "Project code";
  h[17] = "Recharged expenses (excl VAT)";
  h[32] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  h[33] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
  h[34] = "VAT?";
  h[35] = "Project / retainer";
  h[37] = "Start date";
  h[38] = "End date";
  h[41] = "Project invoice 1 / monthly retainer (excl VAT)";
  h[42] = "Inv 1 ref";
  h[43] = "Inv 1 SEND date";
  h[44] = "Inv 1 days to pay";
  h[45] = "Inv 1 status";
  h[48] = "Project invoice 2 (excl VAT)";
  h[49] = "Inv 2 ref";
  h[50] = "Inv 2 SEND date";
  h[51] = "Inv 2 days to pay";
  h[52] = "Inv 2 status";
  h[55] = "Project invoice 3 (excl VAT)";
  h[56] = "Inv 3 ref";
  h[57] = "Inv 3 SEND date";
  h[58] = "Inv 3 days to pay";
  h[59] = "Inv 3 status";
  return h;
}

function buildHeaderMap(headers) {
  const map = Object.create(null);
  headers.forEach((h, idx) => {
    if (h) map[String(h).trim().replace(/\s+/g, " ")] = idx;
  });
  return map;
}

function makeConfRow({
  client,
  jobName,
  projectCode = "",
  revenue = 0,
  recharged = 0,
  startDate = "",
  endDate = "",
  type = "Project",
  vat = "No",
  slot1 = null,
  slot2 = null,
  slot3 = null,
}) {
  const r = new Array(105).fill("");
  r[0] = client;
  r[1] = jobName;
  r[2] = projectCode;
  r[17] = recharged;
  r[32] = revenue;
  r[33] = 0;
  r[34] = vat;
  r[35] = type;
  r[37] = startDate;
  r[38] = endDate;
  const slots = [
    { data: slot1, base: 41 },
    { data: slot2, base: 48 },
    { data: slot3, base: 55 },
  ];
  for (const { data, base } of slots) {
    if (!data) continue;
    if (data.amt !== undefined) r[base] = data.amt;
    if (data.ref !== undefined) r[base + 1] = data.ref;
    if (data.sendDate !== undefined) r[base + 2] = data.sendDate;
    if (data.days !== undefined) r[base + 3] = data.days;
    if (data.status !== undefined) r[base + 4] = data.status;
  }
  return r;
}

function makeLookThenCreateHarness({
  extraJobs = [],
  extraJobInvoices = [],
  accountingInvoices = [],
  retainerSeries = [],
  missingHandling = "Look then create",
} = {}) {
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
  alert[38][0] = "Missing invoice?";
  alert[38][1] = "Include";
  alert[38][3] = missingHandling;
  alert[38][5] = 1;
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
  const buHeaders = [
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
    "Currency",
  ];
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
        invoices: {
          ...((extracted.automation_config || {}).invoices || {}),
          autoMatchDrafts: "Yes",
          handlingMethod: missingHandling,
        },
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
    invoice_send_day: 28,
    no_end_date: true,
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
    date_confirmed: "01-Feb-26",
    lead_source: "",
    job_type: "Project",
    product_line: "",
    vat_applicable: "No",
    direct_costs: 0,
    recharged_expenses: 0,
    start_date: "01-Feb-26",
    end_date: "31-Dec-50",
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
    days_to_pay: 30,
    status: "",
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
    issue_date: "2026-12-28",
    due_date: "2027-01-25",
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

test("Cat266.1: Guard 1C recognises composite job names split across multiple invoice lines (CubeOwl regression)", () => {
  const headers = makeFullConfirmedHeaders();
  const headerMap = buildHeaderMap(headers);
  const confirmedData = [
    headers,
    makeConfRow({
      client: "CubeOwl Pte Ltd",
      jobName: "Hudson Hifi and Aquabliss",
      revenue: 3960,
      startDate: new Date(2026, 1, 1),
      endDate: new Date(2050, 11, 31),
      type: "Retainer",
    }),
    makeConfRow({
      client: "CubeOwl Pte Ltd",
      jobName: "Hudson Hifi and Aquabliss",
      slot1: { amt: 3960, ref: "", sendDate: new Date(2026, 10, 28), status: "Paid" },
    }),
    makeConfRow({
      client: "CubeOwl Pte Ltd",
      jobName: "Hudson Hifi and Aquabliss",
      slot1: { amt: 3960, ref: "", sendDate: new Date(2026, 11, 28) },
    }),
  ];
  confirmedData[2][42] = "INV-1983";

  const inv2034 = {
    client: "CubeOwl Pte Ltd",
    job: "Klaviyo Phase two",
    invoiceNo: "INV-2034",
    totalExclVat: 3960,
    sentDate: new Date(2026, 11, 28),
    status: "Sent",
    rawStatus: "AUTHORISED",
    currency: "GBP",
    lineItems: [
      { id: "li-1", a: 1980, d: "Hudson Hifi", r: 0, ac: "200", an: "Retainer Work" },
      { id: "li-2", a: 1980, d: "Aquabliss", r: 0, ac: "200", an: "Retainer Work" },
    ],
  };

  const guardRes = evaluateMultiJobLineGuard_({
    invoiceData: inv2034,
    confirmedData,
    headerMap,
    invoiceMethod: "Whole",
    candidateRow: confirmedData[1],
    candidateParentIdx: 1,
    sourceAmountPence: 396000,
    scoreClientMatchFn: scoreClientMatch_,
    normalizeTextFn: normalizeClientMatchText_,
  });
  assert.deepEqual(guardRes, { blocked: false });

  const match = findSlotWithTolerance_(inv2034, confirmedData, headerMap, 1, "Yes", "GBP");
  assert.deepEqual(match, { row: 4, invSection: 1, matchType: "Full" });

  // Variant with billing boilerplate words on the uncovered component line
  const invBoilerplate = {
    ...inv2034,
    lineItems: [
      { id: "li-1", a: 1980, d: "Hudson Hifi", r: 0 },
      { id: "li-2", a: 1980, d: "Aquabliss - December retainer", r: 0 },
    ],
  };
  assert.deepEqual(
    findSlotWithTolerance_(invBoilerplate, confirmedData, headerMap, 1, "Yes", "GBP"),
    { row: 4, invSection: 1, matchType: "Full" }
  );
});

test("Cat266.2: Guard 1C still blocks true contradictions, separate open jobs, foreign codes, and bare boilerplate lines", () => {
  const headers = makeFullConfirmedHeaders();
  const headerMap = buildHeaderMap(headers);
  const parentRow = makeConfRow({
    client: "CubeOwl Pte Ltd",
    jobName: "Hudson Hifi and Aquabliss",
    revenue: 3960,
    startDate: new Date(2026, 1, 1),
    endDate: new Date(2050, 11, 31),
    type: "Retainer",
  });
  const decChild = makeConfRow({
    client: "CubeOwl Pte Ltd",
    jobName: "Hudson Hifi and Aquabliss",
    slot1: { amt: 3960, ref: "", sendDate: new Date(2026, 11, 28) },
  });

  // 1) Composite retainer + extra ad-hoc line -> blocked
  const baseData = [headers, parentRow, decChild];
  const mixedRes = evaluateMultiJobLineGuard_({
    invoiceData: {
      client: "CubeOwl Pte Ltd",
      job: "Klaviyo Phase two",
      invoiceNo: "INV-2099",
      totalExclVat: 5460,
      lineItems: [
        { a: 1980, d: "Hudson Hifi", r: 0 },
        { a: 1980, d: "Aquabliss", r: 0 },
        { a: 1500, d: "Custom Klaviyo Migration", r: 0 },
      ],
    },
    confirmedData: baseData,
    headerMap,
    invoiceMethod: "Whole",
    candidateRow: parentRow,
    candidateParentIdx: 1,
    sourceAmountPence: 546000,
    scoreClientMatchFn: scoreClientMatch_,
    normalizeTextFn: normalizeClientMatchText_,
  });
  assert.equal(mixedRes.blocked, true);
  assert.equal(mixedRes.reason, "candidate_line_amount_contradiction");

  // 2) Separate open Confirmed job named "Aquabliss" alongside composite job -> still blocked
  const separateAquablissJob = makeConfRow({
    client: "CubeOwl Pte Ltd",
    jobName: "Aquabliss",
    revenue: 1980,
    startDate: new Date(2026, 11, 1),
    endDate: new Date(2026, 11, 31),
    type: "Project",
    slot1: { amt: 1980, ref: "", sendDate: new Date(2026, 11, 28) },
  });
  const sepRes = evaluateMultiJobLineGuard_({
    invoiceData: {
      client: "CubeOwl Pte Ltd",
      job: "Klaviyo Phase two",
      invoiceNo: "INV-2034",
      totalExclVat: 3960,
      lineItems: [
        { a: 1980, d: "Hudson Hifi", r: 0 },
        { a: 1980, d: "Aquabliss", r: 0 },
      ],
    },
    confirmedData: [headers, parentRow, decChild, separateAquablissJob],
    headerMap,
    invoiceMethod: "Whole",
    candidateRow: parentRow,
    candidateParentIdx: 1,
    sourceAmountPence: 396000,
    scoreClientMatchFn: scoreClientMatch_,
    normalizeTextFn: normalizeClientMatchText_,
  });
  assert.equal(sepRes.blocked, true);
  assert.equal(sepRes.reason, "candidate_line_amount_contradiction");

  // 3) Foreign project code on unmatched line -> still blocked
  const foreignCodeRes = evaluateMultiJobLineGuard_({
    invoiceData: {
      client: "CubeOwl Pte Ltd",
      job: "Klaviyo Phase two",
      invoiceNo: "INV-2034",
      totalExclVat: 3960,
      lineItems: [
        { a: 1980, d: "Hudson Hifi", r: 0 },
        { a: 1980, d: "Aquabliss CRM-999", r: 0 },
      ],
    },
    confirmedData: baseData,
    headerMap,
    invoiceMethod: "Whole",
    candidateRow: parentRow,
    candidateParentIdx: 1,
    sourceAmountPence: 396000,
    scoreClientMatchFn: scoreClientMatch_,
    normalizeTextFn: normalizeClientMatchText_,
  });
  assert.equal(foreignCodeRes.blocked, true);
  assert.equal(foreignCodeRes.reason, "candidate_line_amount_contradiction");

  // 4) Bare boilerplate word ("Support") when candidate matched only by project code -> still blocked
  const codedJob = makeConfRow({
    client: "Acme Ltd",
    jobName: "CRM Support Retainer",
    projectCode: "ACM-100",
    revenue: 4000,
    startDate: new Date(2026, 11, 1),
    endDate: new Date(2026, 11, 31),
    type: "Project",
  });
  const boilerRes = evaluateMultiJobLineGuard_({
    invoiceData: {
      client: "Acme Ltd",
      job: "December billing",
      invoiceNo: "INV-3000",
      totalExclVat: 4000,
      lineItems: [
        { a: 2000, d: "ACM-100 onboarding", r: 0 },
        { a: 2000, d: "Support", r: 0 },
      ],
    },
    confirmedData: [headers, codedJob],
    headerMap,
    invoiceMethod: "Whole",
    candidateRow: codedJob,
    candidateParentIdx: 1,
    sourceAmountPence: 400000,
    scoreClientMatchFn: scoreClientMatch_,
    normalizeTextFn: normalizeClientMatchText_,
  });
  assert.equal(boilerRes.blocked, true);
  assert.equal(boilerRes.reason, "candidate_line_amount_contradiction");
});

test("Cat266.3: runPureInvoiceSequenceDirect under Look then create matches CubeOwl INV-2034 into retainer without creating a duplicate job", async () => {
  const seriesId = makeSyntheticUuid(266001);
  const retJobId = makeSyntheticUuid(266002);
  const novInvId = makeSyntheticUuid(266003);
  const decInvId = makeSyntheticUuid(266004);
  const acctNovId = makeSyntheticUuid(266005);
  const acctDecId = makeSyntheticUuid(266006);

  const { fixture, harness } = makeLookThenCreateHarness({
    retainerSeries: [
      {
        id: seriesId,
        series_key: "fr::r723::cubeowl pte ltd::hudson hifi and aquabliss",
        customer_name: "CubeOwl Pte Ltd",
        series_name: "Hudson Hifi and Aquabliss",
        base_revenue: 3960,
        start_date: "1-Feb-26",
        end_date: "31-Dec-50",
        no_end_date: true,
      },
    ],
    extraJobs: [
      {
        id: retJobId,
        retainer_series_id: seriesId,
        customer_name: "CubeOwl Pte Ltd",
        job_name: "Hudson Hifi and Aquabliss",
        job_type: "Retainer",
        revenue: 3960,
        sheet_row_num: 723,
        sheet_child_row_count: 2,
        start_date: "1-Feb-26",
        end_date: "31-Dec-50",
        no_end_date: true,
      },
    ],
    extraJobInvoices: [
      {
        id: novInvId,
        job_id: retJobId,
        accounting_invoice_id: acctNovId,
        row_offset: 1,
        slot_index: 0,
        amount: 3960,
        invoice_ref: "INV-1983",
        send_date: "28-Nov-26",
        status: "Paid",
      },
      {
        id: decInvId,
        job_id: retJobId,
        accounting_invoice_id: null,
        row_offset: 2,
        slot_index: 0,
        amount: 3960,
        invoice_ref: "",
        send_date: "28-Dec-26",
        status: "",
        is_placeholder: true,
      },
    ],
    accountingInvoices: [
      {
        id: acctNovId,
        external_id: "x-1983",
        invoice_number: "INV-1983",
        contact_name: "CubeOwl Pte Ltd",
        reference: "Klaviyo Phase two",
        description: "Klaviyo Phase two",
        status: "PAID",
        issue_date: "2026-11-28",
        due_date: "2026-12-26",
        fully_paid_date: "2026-12-17",
        sub_total: 3960,
        tax_total: 0,
        total: 3960,
        line_items: [
          { id: "li-nov-1", a: 1980, d: "Hudson Hifi", r: 0, ac: "200", an: "Retainer Work" },
          { id: "li-nov-2", a: 1980, d: "Aquabliss", r: 0, ac: "200", an: "Retainer Work" },
        ],
      },
      {
        id: acctDecId,
        external_id: "x-2034",
        invoice_number: "INV-2034",
        contact_name: "CubeOwl Pte Ltd",
        reference: "Klaviyo Phase two",
        description: "Klaviyo Phase two",
        status: "AUTHORISED",
        issue_date: "2026-12-28",
        due_date: "2027-01-25",
        sub_total: 3960,
        tax_total: 0,
        total: 3960,
        line_items: [
          { id: "li-dec-1", a: 1980, d: "Hudson Hifi", r: 0, ac: "200", an: "Retainer Work" },
          { id: "li-dec-2", a: 1980, d: "Aquabliss", r: 0, ac: "200", an: "Retainer Work" },
        ],
      },
    ],
  });

  const sbCtx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const res = await runPureInvoiceSequenceDirect(sbCtx, {
    skipPull: true,
    nowDate: new Date("2026-12-28T00:50:00Z"),
  });

  const allJobs = harness.supabase.__getRows("pulse_jobs");
  assert.equal(allJobs.length, 1, "Must NOT create a duplicate Project job for INV-2034");
  const decRow = harness.supabase.__getRows("pulse_job_invoices").find((r) => r.id === decInvId);
  assert.equal(decRow.invoice_ref, "INV-2034");
  assert.equal(decRow.accounting_invoice_id, acctDecId);
  assert.equal(Number(decRow.amount), 3960);
  assert.equal(decRow.status, "Sent");
  assert.ok((res.logs || []).some((l) => l.includes("Matched Missing Invoice INV-2034 (Full)")));
});

test("Cat266.4: runPureInvoiceSequenceDirect under Look then create holds candidate-level Guard 1C blocks in Triage", async () => {
  const seriesId = makeSyntheticUuid(266011);
  const retJobId = makeSyntheticUuid(266012);
  const decInvId = makeSyntheticUuid(266013);
  const acctMixedId = makeSyntheticUuid(266014);

  const { fixture, harness } = makeLookThenCreateHarness({
    retainerSeries: [
      {
        id: seriesId,
        series_key: "fr::r723::cubeowl pte ltd::hudson hifi and aquabliss",
        customer_name: "CubeOwl Pte Ltd",
        series_name: "Hudson Hifi and Aquabliss",
        base_revenue: 3960,
        start_date: "1-Feb-26",
        end_date: "31-Dec-50",
        no_end_date: true,
      },
    ],
    extraJobs: [
      {
        id: retJobId,
        retainer_series_id: seriesId,
        customer_name: "CubeOwl Pte Ltd",
        job_name: "Hudson Hifi and Aquabliss",
        job_type: "Retainer",
        revenue: 3960,
        sheet_row_num: 723,
        sheet_child_row_count: 1,
        start_date: "1-Feb-26",
        end_date: "31-Dec-50",
        no_end_date: true,
      },
    ],
    extraJobInvoices: [
      {
        id: decInvId,
        job_id: retJobId,
        accounting_invoice_id: null,
        row_offset: 1,
        slot_index: 0,
        amount: 3960,
        invoice_ref: "",
        send_date: "28-Dec-26",
        status: "",
        is_placeholder: true,
      },
    ],
    accountingInvoices: [
      {
        id: acctMixedId,
        external_id: "x-2099",
        invoice_number: "INV-2099",
        contact_name: "CubeOwl Pte Ltd",
        reference: "Klaviyo Phase two",
        description: "Klaviyo Phase two",
        status: "AUTHORISED",
        issue_date: "2026-12-28",
        due_date: "2027-01-25",
        sub_total: 5460,
        tax_total: 0,
        total: 5460,
        line_items: [
          { id: "li-m1", a: 1980, d: "Hudson Hifi", r: 0, ac: "200", an: "Retainer Work" },
          { id: "li-m2", a: 1980, d: "Aquabliss", r: 0, ac: "200", an: "Retainer Work" },
          { id: "li-m3", a: 1500, d: "Ad-hoc Migration", r: 0, ac: "200", an: "Project Work" },
        ],
      },
    ],
  });

  const sbCtx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const res = await runPureInvoiceSequenceDirect(sbCtx, {
    skipPull: true,
    nowDate: new Date("2026-12-28T00:50:00Z"),
  });

  const allJobs = harness.supabase.__getRows("pulse_jobs");
  assert.equal(allJobs.length, 1, "Must hold mixed invoice in Triage instead of creating a duplicate Project job");
  assert.ok(
    (res.logs || []).some((l) => l.includes("Held multi-job invoice INV-2099") && l.includes("candidate_line_amount_contradiction"))
  );
});

test("Cat266.5: runPureInvoiceSequenceDirect under Look then create holds consolidated-client multi-line blocks in Triage", async () => {
  const jobA = makeSyntheticUuid(266021);
  const jobB = makeSyntheticUuid(266022);
  const jobC = makeSyntheticUuid(266023);
  const acctNew = makeSyntheticUuid(266029);

  const { fixture, harness } = makeLookThenCreateHarness({
    extraJobs: [
      {
        id: jobA,
        customer_name: "Gong cha Ltd",
        job_name: "General Support",
        job_type: "Project",
        revenue: 10000,
        start_date: "1-Sep-26",
        end_date: "31-Dec-26",
      },
      {
        id: jobB,
        customer_name: "Gong cha Ltd",
        job_name: "SEO Retainer",
        job_type: "Project",
        revenue: 10000,
        start_date: "1-Sep-26",
        end_date: "31-Dec-26",
      },
      {
        id: jobC,
        customer_name: "Gong cha Ltd",
        job_name: "Store Locator",
        job_type: "Project",
        revenue: 17040,
        start_date: "1-Dec-26",
        end_date: "31-Dec-26",
      },
    ],
    extraJobInvoices: [
      // Prior split invoices 1209 & 1219 mark Gong cha Ltd as consolidated
      { id: makeSyntheticUuid(266024), job_id: jobA, slot_index: 0, amount: 2000, invoice_ref: "INV-1209", send_date: "10-Sep-26", status: "Paid" },
      { id: makeSyntheticUuid(266025), job_id: jobB, slot_index: 0, amount: 2000, invoice_ref: "INV-1209", send_date: "10-Sep-26", status: "Paid" },
      { id: makeSyntheticUuid(266026), job_id: jobA, slot_index: 1, amount: 2000, invoice_ref: "INV-1219", send_date: "10-Oct-26", status: "Paid" },
      { id: makeSyntheticUuid(266027), job_id: jobB, slot_index: 1, amount: 2000, invoice_ref: "INV-1219", send_date: "10-Oct-26", status: "Paid" },
      { id: makeSyntheticUuid(266028), job_id: jobC, slot_index: 0, amount: 17040, invoice_ref: "", send_date: "28-Dec-26", status: "", is_placeholder: true },
    ],
    accountingInvoices: [
      {
        id: acctNew,
        external_id: "x-1234",
        invoice_number: "INV-1234",
        contact_name: "Gong cha Ltd",
        reference: "December billing",
        description: "December billing",
        status: "AUTHORISED",
        issue_date: "2026-12-28",
        due_date: "2027-01-25",
        sub_total: 17040,
        tax_total: 0,
        total: 17040,
        line_items: [
          { id: "li-c1", a: 9040, d: "November phase deliverables", r: 0 },
          { id: "li-c2", a: 8000, d: "Additional milestone billing", r: 0 },
        ],
      },
    ],
  });

  const sbCtx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const res = await runPureInvoiceSequenceDirect(sbCtx, {
    skipPull: true,
    nowDate: new Date("2026-12-28T00:50:00Z"),
  });

  const allJobs = harness.supabase.__getRows("pulse_jobs");
  assert.equal(allJobs.length, 3, "Must hold consolidated-client multi-line invoice in Triage instead of creating a new job");
  assert.ok(
    (res.logs || []).some((l) => l.includes("Held multi-job invoice INV-1234") && l.includes("consolidated_client_multi_line"))
  );
});

test("Cat266.6: Closed/out-of-window historical project does NOT block Look then create for a new multi-line invoice", async () => {
  const oldJobId = makeSyntheticUuid(266031);
  const oldAcctId = makeSyntheticUuid(266032);
  const newAcctId = makeSyntheticUuid(266033);

  const { fixture, harness } = makeLookThenCreateHarness({
    extraJobs: [
      {
        id: oldJobId,
        customer_name: "Heritage Co",
        job_name: "Brand Redesign",
        job_type: "Project",
        revenue: 5000,
        date_confirmed: "01-Jan-24",
        start_date: "01-Jan-24",
        end_date: "31-Mar-24",
      },
    ],
    extraJobInvoices: [
      {
        id: makeSyntheticUuid(266034),
        job_id: oldJobId,
        accounting_invoice_id: oldAcctId,
        slot_index: 0,
        amount: 5000,
        invoice_ref: "INV-0100",
        send_date: "15-Mar-24",
        status: "Paid",
      },
    ],
    accountingInvoices: [
      {
        id: oldAcctId,
        external_id: "x-0100",
        invoice_number: "INV-0100",
        contact_name: "Heritage Co",
        reference: "Brand Redesign",
        status: "PAID",
        issue_date: "2024-03-15",
        due_date: "2024-04-14",
        fully_paid_date: "2024-04-01",
        sub_total: 5000,
        tax_total: 0,
        total: 5000,
        line_items: [{ id: "li-old", a: 5000, d: "Brand Redesign", r: 0 }],
      },
      {
        id: newAcctId,
        external_id: "x-2500",
        invoice_number: "INV-2500",
        contact_name: "Heritage Co",
        reference: "2026 Refresh",
        description: "2026 Refresh",
        status: "AUTHORISED",
        issue_date: "2026-12-28",
        due_date: "2027-01-25",
        sub_total: 3000,
        tax_total: 0,
        total: 3000,
        line_items: [
          { id: "li-n1", a: 2000, d: "Brand Redesign", r: 0 },
          { id: "li-n2", a: 1000, d: "Hosting", r: 0 },
        ],
      },
    ],
  });

  const sbCtx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const res = await runPureInvoiceSequenceDirect(sbCtx, {
    skipPull: true,
    nowDate: new Date("2026-12-28T00:50:00Z"),
  });

  const allJobs = harness.supabase.__getRows("pulse_jobs");
  assert.equal(allJobs.length, 2, "Closed 2024 job must NOT prevent Look then create for a brand-new Dec 2026 invoice");
  assert.ok(allJobs.some((j) => j.job_name === "2026 Refresh"));
  assert.ok((res.logs || []).some((l) => l.includes("Created New Job for Unmatched Invoice INV-2500")));
});
