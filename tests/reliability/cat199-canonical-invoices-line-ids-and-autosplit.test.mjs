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
  summarizeInvoiceLineBreakdown_,
  pullNativeAccountingInvoices,
  NATIVE_INVOICE_DEFAULT_HEADERS,
} = await import("../../services/nativeAccountingPullService.js");
const {
  checkInvoiceLineAllocationsSchemaStatus,
  resetInvoiceLineAllocationsSchemaStatusCache,
  extractJobInvoiceLineIds,
  buildJobInvoiceLineIdsDbPatch,
} = await import("../../services/invoiceLineAllocationsSchemaStatus.js");
const {
  invalidateSheetContextCache,
  resolveSupabaseSheetContext,
} = await import("../../services/masterEngineService.js");
const {
  extractTypedKeyInfoFromGrids,
  invalidateTenantKeyInfoCache,
} = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache, buildMasterComparisonSeedGridsFromBundle } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const { evaluateRelationalInvDomain } = await import("../../services/relationalComparisonEngine.js");
const { buildInvCompCandidatesAndActiveRefs_ } = await import("../../services/relationalProactiveService.js");
const {
  runPureInvoiceSequenceDirect,
  runPurePushInvDetailsDirect,
} = await import("../../services/automators/pureInvoiceAutomatorService.js");
const { loadPureAutomatorRepo } = await import("../../services/automators/relationalAutomatorRepo.js");
const {
  projectPhase8ModelToTabGrid,
  reconcileClientRelationalJobsFromGrids,
} = await import("../../services/relationalJobsService.js");
const { reconcileInboundSheetJobSlotsWithBridgeMap } = await import("../../services/phase8BridgeLayoutService.js");
const { applyTriageSplitInvoiceDirect } = await import("../../services/relationalTriageService.js");
const { formatInvoiceRefForDisplay } = await import("../../utils/helpers.js");
const {
  resolveCanonicalInvoiceMatch,
  buildInvFromAppMetaMap,
  lookupInvFromAppMeta,
  findInvoiceDetailInInvFromApp,
  matchInvoiceRowByNumberAndRule,
} = await import("../../services/sharedHelpers.js");
const {
  assembleUnifiedPortalInvoices,
  matchAccountingInvoiceRecord,
  matchesPortalJobSearch,
} = await import("../../utils/portalInvoicesHelpers.js");
const { checkPartPaidBalancesFromEntities_ } = await import("../../services/proactiveEntitySecondaryChecks.js");
const { checkPartPaidBalances_ } = await import("../../services/proactiveOutgoingsAndPartPaidChecks.js");

function makeMasterSeeds({
  invoiceMethod = "Whole",
  displayRule = "StripPre",
  missingHandling = "Look then create",
  autoTickInvMismatch = "Include",
  accountingTool = "Xero",
} = {}) {
  const keyInfo = Array.from({ length: 30 }, () => new Array(26).fill(""));
  keyInfo[1][1] = "2026-04-01";
  keyInfo[7][1] = "Cash";
  keyInfo[8][1] = 0.2;
  keyInfo[10][3] = "Standard";
  keyInfo[14][3] = "Dates";
  keyInfo[16][1] = "GBP";
  keyInfo[3][16] = accountingTool;
  keyInfo[17][5] = "Raw date rounding";

  const alert = Array.from({ length: 120 }, () => new Array(68).fill(""));
  alert[1][2] = "Confirmed";
  alert[31][1] = "All";
  alert[38][0] = "Missing invoice?"; alert[38][1] = "Include";
  alert[38][3] = missingHandling;
  alert[38][5] = 2; // month tolerance
  alert[38][7] = "Yes";
  alert[39][0] = "Client mismatch"; alert[39][1] = "Include";
  alert[40][0] = "Inv amt mismatch?"; alert[40][1] = autoTickInvMismatch;
  alert[41][0] = "Sent date mismatch?"; alert[41][1] = "Include";
  alert[42][0] = "Duplicate inv no ?"; alert[42][1] = "Include";
  alert[43][0] = "Fully paid on mismatch?"; alert[43][1] = "Include";
  alert[44][0] = "Status mismatch?"; alert[44][1] = "Include";
  alert[46][1] = "No";
  alert[49][1] = "50-50";
  alert[50][1] = 28;
  alert[51][1] = 30;

  const invHeaders = [...NATIVE_INVOICE_DEFAULT_HEADERS];
  const invAppRows = Array.from({ length: 4 }, () => new Array(90).fill(""));
  invAppRows[0][5] = "Full"; // InvAppList!F1 stays Full
  invAppRows[0][78] = "Yes"; // CA1 exclude voided/deleted
  const buHeaders = ["Client", "Job", "Invoice amount", "Total excl VAT", "VAT included", "Invoice no", "Sent date", "Due date", "Fully paid on", "Status", "Currency"];
  buHeaders.forEach((h, i) => {
    invAppRows[1][27 + i] = h;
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

  return { keyInfo, alert, invHeaders, invAppRows, invDashRows, invComp, invoiceMethod, displayRule, accountingTool };
}

function makeStrictHarness({
  invoiceMethod = "Whole",
  displayRule = "StripPre",
  missingHandling = "Look then create",
  accountingTool = "Xero",
  extraJobs = [],
  extraJobInvoices = [],
  accountingInvoices = [],
  sheetBridgeMode = "off",
} = {}) {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientYmLookupsCache();
  resetInvoiceLineAllocationsSchemaStatusCache();

  const fixture = buildPureRelationalPhase9TenantFixture();
  const seeds = makeMasterSeeds({ invoiceMethod, displayRule, missingHandling, accountingTool });
  const tables = JSON.parse(JSON.stringify(fixture.tables));

  tables.clients = (tables.clients || []).map((c) => ({
    ...c,
    sheet_bridge_mode: sheetBridgeMode,
    metadata: {
      ...(c.metadata || {}),
      stage1_read_mode: "pure_entity",
      stage2_write_mode: "pure_entity",
      stage3_automator_mode: "pure_entity",
      sheet_bridge_mode: sheetBridgeMode,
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
    masterKeyInfoGrid: seeds.keyInfo,
    dataChgAlertGrid: seeds.alert,
    existingTenantKeyInfo: prevTki,
  });
  tables.tenant_key_info = [
    {
      ...extracted,
      accounting_tool: accountingTool,
      invoice_method: invoiceMethod,
      primary_currency: "GBP",
      default_days_to_pay: 30,
      automation_config: {
        ...(extracted.automation_config || {}),
        invoiceNumberFormatting: displayRule,
        invoices: {
          ...((extracted.automation_config || {}).invoices || {}),
          autoMatchDrafts: true,
        },
      },
      connector_state: {
        ...(prevTki.connector_state || {}),
        inv_headers: seeds.invHeaders,
        inv_app_list_meta: { headerRows: seeds.invAppRows.slice(0, 3), dashHeaderRows: seeds.invDashRows },
        inv_comp_controls: { headerRows: seeds.invComp.slice(0, 5) },
        script_properties: {},
      },
    },
  ];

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
    date_confirmed: "01-Apr-26",
    lead_source: "",
    job_type: "Project",
    product_line: "",
    vat_applicable: "Yes",
    direct_costs: 0,
    recharged_expenses: 0,
    start_date: "01-Jun-26",
    end_date: "31-Jul-26",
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
    status: "Sent",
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
    issue_date: "2026-06-15",
    due_date: "2026-07-15",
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

  return { fixture, seeds, harness };
}

test("Cat199.1: summarizeInvoiceLineBreakdown_ lifts 25-line cap to 500 with line IDs and pullNativeAccountingInvoices enforces Whole mode for Xero & QuickBooks", async () => {
  // 1a. 35-line invoice (> old 25-line cap), recharged line at index 30
  const lines35 = Array.from({ length: 35 }, (_, i) => ({
    lineId: `xero-li-${i + 1}`,
    description: `Deliverable ${i + 1}`,
    accountCode: i === 30 ? "4010" : "4000",
    netAmount: i === 30 ? 250 : 100,
    taxAmount: i === 30 ? 50 : 20,
    isRecharged: i === 30,
  }));
  const breakdown = summarizeInvoiceLineBreakdown_(lines35);
  assert.equal(breakdown.rechargedAmount, 250);
  const parsed = JSON.parse(breakdown.lineBreakdownJson);
  assert.equal(parsed.length, 35);
  assert.equal(parsed[0].id, "xero-li-1");
  assert.equal(parsed[0].t, 20);
  assert.equal(parsed[30].id, "xero-li-31");
  assert.equal(parsed[30].r, 1);

  // 1b. Omit id/t when empty
  const sparse = summarizeInvoiceLineBreakdown_([{ description: "Plain", netAmount: 50, isRecharged: false }]);
  const parsedSparse = JSON.parse(sparse.lineBreakdownJson);
  assert.equal("id" in parsedSparse[0], false);
  assert.equal("t" in parsedSparse[0], false);

  // 1c. Xero pull forces Whole mode even when invoice_method = "Lines" and bypasses <25% shrink breaker
  const existingLinesRows = Array.from({ length: 12 }, (_, i) => ({
    id: makeSyntheticUuid(199100 + i),
    external_id: `x-old-${i}-L1`,
    invoice_number: `INV-900-${i + 1}`,
    contact_name: "Acme Ltd",
    sub_total: 100,
    tax_total: 20,
    total: 120,
    line_items: [],
  }));
  const xeroCtx = makeStrictHarness({
    invoiceMethod: "Lines",
    accountingTool: "Xero",
    accountingInvoices: existingLinesRows,
  });
  const xeroFetch = async (url) => {
    const u = String(url);
    if (u.includes("/Invoices")) {
      return new Response(
        JSON.stringify({
          Invoices: [
            {
              InvoiceID: "x-inv-whole-1",
              Type: "ACCREC",
              InvoiceNumber: "INV-900",
              Contact: { Name: "Acme Ltd" },
              Status: "AUTHORISED",
              SentToContact: true,
              DateString: "2026-06-15T00:00:00",
              DueDateString: "2026-07-15T00:00:00",
              CurrencyCode: "GBP",
              CurrencyRate: 1,
              SubTotal: 1200,
              TotalTax: 240,
              Total: 1440,
              LineItems: [
                { LineItemID: "uuid-line-1", Description: "Fee A", AccountCode: "200", LineAmount: 700, TaxAmount: 140 },
                { LineItemID: "uuid-line-2", Description: "Fee B", AccountCode: "200", LineAmount: 500, TaxAmount: 100 },
              ],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ Accounts: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const xeroPullRes = await pullNativeAccountingInvoices(
    {
      clientId: xeroCtx.fixture.clientId,
      clientName: xeroCtx.fixture.clientName,
      clientSheetId: xeroCtx.fixture.clientSheetId,
      masterSheetId: xeroCtx.fixture.masterSheetId,
    },
    {
      tokenOverride: { accessToken: "tok", tenantId: "ten-1" },
      fetchImpl: xeroFetch,
      persistToDb: true,
      skipComparisonRecompute: true,
    }
  );
  assert.equal(xeroPullRes.importMode, "Whole");
  const xeroDbRows = xeroCtx.harness.supabase.__getRows("accounting_invoices").filter((r) => r.record_kind === "invoice");
  assert.equal(xeroDbRows.length, 1);
  assert.equal(xeroDbRows[0].invoice_number, "INV-900");
  const xeroLines = Array.isArray(xeroDbRows[0].line_items)
    ? xeroDbRows[0].line_items
    : JSON.parse(xeroDbRows[0].line_items);
  assert.deepEqual(xeroLines.map((l) => l.id), ["uuid-line-1", "uuid-line-2"]);

  // 1d. QuickBooks pull persists formatQBStableLineId_ on Invoice & CreditMemo
  const qbCtx = makeStrictHarness({ invoiceMethod: "Lines", accountingTool: "QuickBooks" });
  const qbFetch = async (url) => {
    const u = String(url);
    if (u.includes("Invoice")) {
      return new Response(
        JSON.stringify({
          QueryResponse: {
            Invoice: [
              {
                Id: "9400",
                DocNumber: "INV-9400",
                TxnDate: "2026-06-10",
                DueDate: "2026-07-10",
                CustomerRef: { name: "Beta Ltd" },
                CurrencyRef: { value: "GBP" },
                ExchangeRate: 1,
                TotalAmt: 1200,
                Balance: 1200,
                Line: [
                  { Id: "1", DetailType: "SalesItemLineDetail", Amount: 400, Description: "Stage 1", SalesItemLineDetail: { ItemRef: { name: "Design" } } },
                  { Id: "2", DetailType: "SalesItemLineDetail", Amount: 600, Description: "Stage 2", SalesItemLineDetail: { ItemRef: { name: "Build" } } },
                  { DetailType: "SubTotalLineDetail", Amount: 1000 },
                ],
                TxnTaxDetail: { TotalTax: 200 },
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.includes("CreditMemo")) {
      return new Response(
        JSON.stringify({
          QueryResponse: {
            CreditMemo: [
              {
                Id: "55",
                DocNumber: "55",
                TxnDate: "2026-06-12",
                CustomerRef: { name: "Beta Ltd" },
                CurrencyRef: { value: "GBP" },
                ExchangeRate: 1,
                TotalAmt: 120,
                RemainingCredit: 0,
                Line: [
                  { Id: "1", DetailType: "SalesItemLineDetail", Amount: 100, Description: "Credit adj", SalesItemLineDetail: { ItemRef: { name: "Design" } } },
                ],
                TxnTaxDetail: { TotalTax: 20 },
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const qbPullRes = await pullNativeAccountingInvoices(
    {
      clientId: qbCtx.fixture.clientId,
      clientName: qbCtx.fixture.clientName,
      clientSheetId: qbCtx.fixture.clientSheetId,
      masterSheetId: qbCtx.fixture.masterSheetId,
    },
    {
      tokenOverride: { accessToken: "tok", realmId: "9130350123456789" },
      fetchImpl: qbFetch,
      persistToDb: true,
      skipComparisonRecompute: true,
    }
  );
  assert.equal(qbPullRes.importMode, "Whole");
  const qbDbRows = qbCtx.harness.supabase.__getRows("accounting_invoices").filter((r) => r.record_kind === "invoice");
  const inv9400 = qbDbRows.find((r) => r.invoice_number === "INV-9400");
  const cm55 = qbDbRows.find((r) => r.invoice_type === "CREDITMEMO" && String(r.invoice_number) === "55");
  assert.ok(inv9400);
  assert.ok(cm55);
  const inv9400Lines = Array.isArray(inv9400.line_items) ? inv9400.line_items : JSON.parse(inv9400.line_items);
  const cm55Lines = Array.isArray(cm55.line_items) ? cm55.line_items : JSON.parse(cm55.line_items);
  assert.deepEqual(inv9400Lines.map((l) => l.id), ["9400-L0001", "9400-L0002"]);
  assert.deepEqual(cm55Lines.map((l) => l.id), ["CM-55-L0001"]);
});

test("Cat199.2: accounting_line_ids schema probe falls back to field_notes._lineAllocations before 0069 and uses typed column after 0069", async () => {
  // Pre-migration simulated 42703 missing column error
  resetInvoiceLineAllocationsSchemaStatusCache();
  const fakeMissingSb = {
    from() {
      return {
        select() { return this; },
        limit() {
          return Promise.resolve({
            data: null,
            error: { code: "42703", message: 'column pulse_job_invoices.accounting_line_ids does not exist' },
          });
        },
      };
    },
  };
  const preStatus = await checkInvoiceLineAllocationsSchemaStatus({ supabase: fakeMissingSb, bypassCache: true });
  assert.equal(preStatus.lineAllocationsReady, false);

  const prePatch = buildJobInvoiceLineIdsDbPatch(
    { accounting_line_ids: ["li-1", "li-2", "li-1"], field_notes: { existingNote: "ok" } },
    { typedReady: preStatus.lineAllocationsReady, existingFieldNotes: { existingNote: "ok" } }
  );
  assert.equal("accounting_line_ids" in prePatch, false);
  assert.deepEqual(prePatch.field_notes._lineAllocations.lineIds, ["li-1", "li-2"]);
  assert.deepEqual(extractJobInvoiceLineIds({ field_notes: prePatch.field_notes }), ["li-1", "li-2"]);

  // Post-migration active typed column (strictSchema: true)
  const { harness } = makeStrictHarness();
  const postStatus = await checkInvoiceLineAllocationsSchemaStatus({ supabase: harness.supabase, bypassCache: true });
  assert.equal(postStatus.lineAllocationsReady, true);

  const postPatch = buildJobInvoiceLineIdsDbPatch(
    { accounting_line_ids: ["li-3", "li-4"], field_notes: { _lineAllocations: { lineIds: ["stale"] }, keep: 1 } },
    { typedReady: postStatus.lineAllocationsReady, existingFieldNotes: { _lineAllocations: { lineIds: ["stale"] }, keep: 1 } }
  );
  assert.deepEqual(postPatch.accounting_line_ids, ["li-3", "li-4"]);
  assert.equal("_lineAllocations" in postPatch.field_notes, false);
  assert.equal(postPatch.field_notes.keep, 1);
  assert.deepEqual(
    extractJobInvoiceLineIds({ accounting_line_ids: postPatch.accounting_line_ids, field_notes: { _lineAllocations: { lineIds: ["old"] } } }),
    ["li-3", "li-4"]
  );
});

test("Cat199.3: unattended multi-job auto-splitting, incomplete-split Triage hold guard, and line-owned amount updates", async () => {
  const jobAId = makeSyntheticUuid(199301);
  const jobBId = makeSyntheticUuid(199302);
  const invSplitId = makeSyntheticUuid(199310);
  const invHoldId = makeSyntheticUuid(199311);

  const { fixture, seeds, harness } = makeStrictHarness({
    invoiceMethod: "Whole",
    displayRule: "StripPre",
    missingHandling: "Look then create",
    extraJobs: [
      {
        id: jobAId,
        customer_name: "Acme Ltd",
        job_name: "Brand Refresh",
        project_code: "PRJ-01",
        revenue: 1500,
        recharged_expenses: 500,
      },
      {
        id: jobBId,
        customer_name: "Acme Ltd",
        job_name: "Web Build",
        project_code: "PRJ-02",
        revenue: 1500,
        recharged_expenses: 0,
      },
    ],
    accountingInvoices: [
      {
        id: invSplitId,
        external_id: "x-inv-2040",
        invoice_number: "INV-2040",
        contact_name: "Acme Ltd",
        reference: "Consolidated",
        sub_total: 3500,
        tax_total: 700,
        total: 4200,
        recharged_amount: 500,
        line_items: [
          { id: "li-2040-1", d: "PRJ-01 fee", a: 1500, t: 300, r: 0 },
          { id: "li-2040-2", d: "PRJ-01 print recharge", a: 500, t: 100, r: 1 },
          { id: "li-2040-3", d: "PRJ-02 web build", a: 1500, t: 300, r: 0 },
        ],
      },
      {
        id: invHoldId,
        external_id: "x-inv-2041",
        invoice_number: "INV-2041",
        contact_name: "Acme Ltd",
        reference: "Partial split",
        sub_total: 2500,
        tax_total: 500,
        total: 3000,
        line_items: [
          { id: "li-2041-1", d: "PRJ-01 extra", a: 1500, t: 300, r: 0 },
          { id: "li-2041-2", d: "PRJ-999 unknown job", a: 1000, t: 200, r: 0 },
        ],
      },
    ],
  });

  const ctx = {
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    clientSheetId: fixture.clientSheetId,
    masterSheetId: fixture.masterSheetId,
  };

  // Run pure invoice sequence (auto-splits INV-2040, holds INV-2041 safely)
  await runPureInvoiceSequenceDirect(ctx, {
    skipPull: true,
    nowDate: new Date("2026-06-20T00:00:00Z"),
  });

  const jobsAfter = harness.supabase.__getRows("pulse_jobs");
  assert.equal(jobsAfter.length, 2, "Incomplete multi-job INV-2041 must NOT auto-create a monolithic Confirmed job");

  const invRowsAfter = harness.supabase.__getRows("pulse_job_invoices").filter((r) => r.invoice_ref === "INV-2040");
  assert.equal(invRowsAfter.length, 2, "INV-2040 should auto-split into 2 Confirmed job slots");
  const slotA = invRowsAfter.find((r) => r.job_id === jobAId);
  const slotB = invRowsAfter.find((r) => r.job_id === jobBId);
  assert.ok(slotA && slotB);
  assert.equal(slotA.row_offset, 0);
  assert.equal(slotB.row_offset, 0);
  assert.equal(slotA.amount, 2000);
  assert.equal(slotA.of_which_recharged, 500);
  assert.equal(slotA.accounting_invoice_id, invSplitId);
  assert.deepEqual(extractJobInvoiceLineIds(slotA), ["li-2040-1", "li-2040-2"]);
  assert.equal(slotB.amount, 1500);
  assert.equal(slotB.accounting_invoice_id, invSplitId);
  assert.deepEqual(extractJobInvoiceLineIds(slotB), ["li-2040-3"]);

  const heldRows = harness.supabase.__getRows("pulse_job_invoices").filter((r) => r.invoice_ref === "INV-2041");
  assert.equal(heldRows.length, 0, "Incomplete multi-job INV-2041 must remain held for Triage");

  // Edit Line 3 in accounting_invoices from £1,500 -> £1,800 and push tick manually on INV-2040
  const sb = harness.supabase;
  await sb
    .from("accounting_invoices")
    .update({
      sub_total: 3800,
      tax_total: 760,
      total: 4560,
      line_items: [
        { id: "li-2040-1", d: "PRJ-01 fee", a: 1500, t: 300, r: 0 },
        { id: "li-2040-2", d: "PRJ-01 print recharge", a: 500, t: 100, r: 1 },
        { id: "li-2040-3", d: "PRJ-02 web build revised", a: 1800, t: 360, r: 0 },
      ],
    })
    .eq("id", invSplitId);
  invalidateClientRelationalMasterCache();

  const repo = await loadPureAutomatorRepo(ctx, { includeMasterTables: ["invoices"] });
  const seedGrids = buildMasterComparisonSeedGridsFromBundle(repo.masterBundle);
  const invCompSeed = (seedGrids.InvComp || []).map((r) => [...r]);
  while (invCompSeed.length <= 4) invCompSeed.push([]);
  while (invCompSeed[1].length <= 4) invCompSeed[1].push("");
  invCompSeed[1][0] = "All";
  invCompSeed[1][4] = true;
  const domainRes = evaluateRelationalInvDomain({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    masterBundle: repo.masterBundle,
    keyInfoGrid: seeds.keyInfo,
    invAppListSeed: seedGrids.InvAppList || [],
    invDashListSeed: seedGrids.InvDashList || [],
    invCompSeed,
    entityInputs: repo.buildComparisonEntityInputs(),
  });
  const rowIdx2040 = (domainRes.leftBaseRows || []).findIndex((r) => r[5] === "INV-2040");
  assert.ok(
    rowIdx2040 >= 0,
    `Expected INV-2040 in leftBaseRows, got ${JSON.stringify((domainRes.leftBaseRows || []).map((r) => r[5]))} | acctCount=${(repo.masterBundle?.accountingInvoices || []).length} | isOff=${domainRes.controls?.isOff}`
  );
  while (invCompSeed.length <= 5 + rowIdx2040) invCompSeed.push(new Array(40).fill(""));
  invCompSeed[5 + rowIdx2040][27] = true;
  const existingCs = sb.__getRows("tenant_key_info")[0].connector_state || {};
  await sb
    .from("tenant_key_info")
    .update({
      connector_state: {
        ...existingCs,
        inv_comp_controls: { headerRows: invCompSeed, rowCount: invCompSeed.length },
      },
    })
    .eq("client_id", fixture.clientId);
  invalidateClientRelationalMasterCache();
  invalidateTenantKeyInfoCache();
  invalidateSheetContextCache();

  const pushRes = await runPurePushInvDetailsDirect(ctx, { nowDate: new Date("2026-06-21T00:00:00Z") });
  void pushRes;

  const afterLineEdit = sb.__getRows("pulse_job_invoices").filter((r) => r.invoice_ref === "INV-2040");
  const slotAAfter = afterLineEdit.find((r) => r.job_id === jobAId);
  const slotBAfter = afterLineEdit.find((r) => r.job_id === jobBId);
  assert.equal(slotAAfter.amount, 2000, "Job A owning lines 1 & 2 must remain untouched at £2,000");
  assert.equal(slotBAfter.amount, 1800, `Job B owning line 3 must update deterministically to £1,800 (pushRes=${JSON.stringify(pushRes)}, rowIdx=${rowIdx2040})`);
});

test("Cat199.4: InvComp suppresses duplicateInvNo (W) for disjoint line IDs, flags overlaps, and matches legacy display refs during transition", async () => {
  const jobAId = makeSyntheticUuid(199401);
  const jobBId = makeSyntheticUuid(199402);
  const invDisjointId = makeSyntheticUuid(199410);
  const invOverlapId = makeSyntheticUuid(199411);
  const invLegacyId = makeSyntheticUuid(199412);

  const { fixture, seeds, harness } = makeStrictHarness({
    invoiceMethod: "Whole",
    displayRule: "StripPre",
    extraJobs: [
      { id: jobAId, customer_name: "Acme Ltd", job_name: "Job A", revenue: 3000 },
      { id: jobBId, customer_name: "Acme Ltd", job_name: "Job B", revenue: 3000 },
    ],
    extraJobInvoices: [
      // Disjoint split INV-2040
      { id: makeSyntheticUuid(199421), job_id: jobAId, row_offset: 0, slot_index: 0, invoice_ref: "INV-2040", amount: 1500, send_date: "15-Jun-26", status: "Sent", accounting_invoice_id: invDisjointId, accounting_line_ids: ["L1"] },
      { id: makeSyntheticUuid(199422), job_id: jobBId, row_offset: 0, slot_index: 0, invoice_ref: "INV-2040", amount: 2000, send_date: "15-Jun-26", status: "Sent", accounting_invoice_id: invDisjointId, accounting_line_ids: ["L2"] },
      // Overlapping duplicate INV-2050
      { id: makeSyntheticUuid(199423), job_id: jobAId, row_offset: 0, slot_index: 1, invoice_ref: "INV-2050", amount: 1000, send_date: "15-Jun-26", status: "Sent", accounting_invoice_id: invOverlapId, accounting_line_ids: ["LX"] },
      { id: makeSyntheticUuid(199424), job_id: jobBId, row_offset: 0, slot_index: 1, invoice_ref: "INV-2050", amount: 1000, send_date: "15-Jun-26", status: "Sent", accounting_invoice_id: invOverlapId, accounting_line_ids: ["LX"] },
      // Legacy stripped ref "1034" matching canonical "INV-01034"
      { id: makeSyntheticUuid(199425), job_id: jobAId, row_offset: 0, slot_index: 2, invoice_ref: "1034", amount: 800, send_date: "15-Jun-26", status: "Sent", accounting_invoice_id: null, accounting_line_ids: [] },
    ],
    accountingInvoices: [
      { id: invDisjointId, external_id: "x-2040", invoice_number: "INV-2040", contact_name: "Acme Ltd", sub_total: 3500, tax_total: 700, total: 4200, line_items: [{ id: "L1", a: 1500 }, { id: "L2", a: 2000 }] },
      { id: invOverlapId, external_id: "x-2050", invoice_number: "INV-2050", contact_name: "Acme Ltd", sub_total: 1000, tax_total: 200, total: 1200, line_items: [{ id: "LX", a: 1000 }] },
      { id: invLegacyId, external_id: "x-1034", invoice_number: "INV-01034", contact_name: "Acme Ltd", sub_total: 800, tax_total: 160, total: 960, line_items: [{ id: "L1034", a: 800 }] },
    ],
  });

  const sb = harness.supabase;
  const invsByJobId = new Map();
  for (const inv of sb.__getRows("pulse_job_invoices")) {
    if (!invsByJobId.has(inv.job_id)) invsByJobId.set(inv.job_id, []);
    invsByJobId.get(inv.job_id).push(inv);
  }
  const domainRes = evaluateRelationalInvDomain({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    masterBundle: {
      config: sb.__getRows("tenant_key_info")[0].connector_state,
      accountingInvoices: sb.__getRows("accounting_invoices"),
    },
    keyInfoGrid: seeds.keyInfo,
    invAppListSeed: seeds.invAppRows,
    invDashListSeed: seeds.invDashRows,
    invCompSeed: seeds.invComp,
    entityInputs: {
      confirmedJobs: sb.__getRows("pulse_jobs"),
      invoicesByJobId: invsByJobId,
      tenantKeyInfo: sb.__getRows("tenant_key_info")[0],
    },
  });

  const findRow = (ref) => {
    const idx = (domainRes.leftBaseRows || []).findIndex((r) => r[5] === ref);
    assert.ok(idx >= 0, `Expected ${ref} in InvComp leftBaseRows`);
    return domainRes.leftEvalRows[idx].compareCells;
  };

  const cmp2040 = findRow("INV-2040");
  assert.ok(!cmp2040[6], "INV-2040 Missing should be falsy/0");
  assert.ok(!cmp2040[8], "INV-2040 Amt mismatch should be falsy/0 (gross £4,200)");
  assert.ok(!cmp2040[10], "INV-2040 Duplicate inv no ? (W) must be suppressed for disjoint line IDs");

  const cmp2050 = findRow("INV-2050");
  assert.equal(cmp2050[10], 1, "INV-2050 overlapping line IDs must still flag Duplicate inv no ? (W=1)");

  const cmp1034 = findRow("INV-01034");
  assert.ok(!cmp1034[6], "Canonical INV-01034 must match legacy display-formatted slot '1034' via StripPre");
});

test("Cat199.5: Google Sheet Bridge display-format codec, formatInvoiceRefForDisplay, and Portal dual-format search", async () => {
  // 5a. Display codec cases
  assert.equal(formatInvoiceRefForDisplay("INV-01034", "StripPre"), "01034");
  assert.equal(formatInvoiceRefForDisplay("INV-01034", "Right4"), "1034");
  assert.equal(formatInvoiceRefForDisplay("INV-01034", "Right3"), "034");
  assert.equal(formatInvoiceRefForDisplay("INV-01034", "Right5"), "01034");
  assert.equal(formatInvoiceRefForDisplay("INV-01034", "Full"), "INV-01034");
  assert.equal(formatInvoiceRefForDisplay("PLACE-INV-1234", "Right4"), "PLACE-INV-1234");
  assert.equal(formatInvoiceRefForDisplay("MANUAL-INV", "Right4"), "MANUAL-INV");
  assert.equal(formatInvoiceRefForDisplay("CN-01034", "Right4"), "CN-1034");
  assert.equal(formatInvoiceRefForDisplay("CN-01034", "StripPre"), "CN-01034");

  // 5b. Outbound Sheet Bridge projection displays formatted ref while DB keeps canonical
  const jobId = makeSyntheticUuid(199501);
  const invId = makeSyntheticUuid(199511);
  const acctInv1034 = makeSyntheticUuid(199521);
  const acctInv1035 = makeSyntheticUuid(199522);

  const { fixture, harness } = makeStrictHarness({
    displayRule: "Right4",
    sheetBridgeMode: "live",
    extraJobs: [
      { id: jobId, customer_name: "Acme Ltd", job_name: "Portal Job", project_code: "PJ-1", revenue: 2000 },
    ],
    extraJobInvoices: [
      {
        id: invId,
        job_id: jobId,
        row_offset: 0,
        slot_index: 0,
        invoice_ref: "INV-01034",
        amount: 1000,
        send_date: "15-Jun-26",
        status: "Sent",
        accounting_invoice_id: acctInv1034,
        accounting_line_ids: ["L-1034"],
      },
    ],
    accountingInvoices: [
      { id: acctInv1034, external_id: "x-1034", invoice_number: "INV-01034", contact_name: "Acme Ltd", sub_total: 1000, tax_total: 200, total: 1200 },
      { id: acctInv1035, external_id: "x-1035", invoice_number: "INV-01035", contact_name: "Acme Ltd", sub_total: 1000, tax_total: 200, total: 1200 },
    ],
  });

  const sb = harness.supabase;
  const proj = projectPhase8ModelToTabGrid({
    tabName: "Confirmed",
    jobs: sb.__getRows("pulse_jobs"),
    invoicesByJobId: new Map([[jobId, sb.__getRows("pulse_job_invoices")]]),
    expensesByJobId: new Map(),
    invDisplayFormatRule: "Right4",
  });
  // Confirmed Slot 1 Ref is col AQ (index 42)
  const projectedRef = proj.valuesGrid[1]?.[42];
  assert.equal(projectedRef, "1034", "Outbound Sheet Bridge must display '1034' under Right4");

  // 5c. Inbound reconciliation matches '1034' back to canonical 'INV-01034' without losing FK/line IDs
  const bridgeRec = reconcileInboundSheetJobSlotsWithBridgeMap({
    existingJobs: sb.__getRows("pulse_jobs"),
    existingInvoices: sb.__getRows("pulse_job_invoices"),
    existingExpenses: [],
    invDisplayFormatRule: "Right4",
    liveParsedJobs: [
      {
        sheet_row_num: 2,
        customer_name: "Acme Ltd",
        job_name: "Portal Job",
        project_code: "PJ-1",
        invoices: [{ row_offset: 0, slot_index: 0, invoice_ref: "1034", amount: 1000, send_date: "15-Jun-26", status: "Sent" }],
        expenses: [],
      },
    ],
  });
  assert.equal(bridgeRec.jobMatches.length, 1);
  assert.equal(bridgeRec.jobMatches[0].invoices.kept[0]?.existingId, invId);

  // Shorthand new ref canonicalizes cleanly
  const resolved1035 = resolveCanonicalInvoiceMatch("1035", sb.__getRows("accounting_invoices"), {
    displayRule: "Right4",
    hintClient: "Acme Ltd",
    hintAmount: 1000,
    hintSendDate: "2026-06-15",
  });
  assert.equal(resolved1035?.canonicalRef, "INV-01035");
  assert.equal(resolved1035?.accountingInvoiceId, acctInv1035);

  // 5d. Portal Invoices & Jobs dual-format search
  const portalInvs = assembleUnifiedPortalInvoices({
    confirmedJobs: [
      {
        id: jobId,
        type: "Confirmed",
        client: "Acme Ltd",
        jobName: "Portal Job",
        invoices: [{ ref: "INV-01034", amount: 1000, sendDate: "2026-06-15", status: "Sent", accountingInvoiceId: acctInv1034 }],
      },
    ],
    pipelineJobs: [],
    accountingInvoices: sb.__getRows("accounting_invoices").map((r) => ({
      id: r.id,
      invoiceNumber: r.invoice_number,
      contactName: r.contact_name,
      subTotal: r.sub_total,
      taxTotal: r.tax_total,
      total: r.total,
      status: r.status,
      issueDate: r.issue_date,
    })),
    invFormatRule: "Right4",
    todayYmd: "2026-06-20",
  });
  const row1034 = portalInvs.find((r) => r.canonicalInvoiceNo === "INV-01034");
  assert.ok(row1034);
  assert.equal(row1034.displayRef, "1034");
  assert.ok(row1034._searchText.includes("1034"));
  assert.ok(row1034._searchText.includes("inv-01034"));

  const jobObj = {
    client: "Acme Ltd",
    jobName: "Portal Job",
    invoices: [{ ref: "INV-01034", amount: 1000 }],
  };
  assert.equal(matchesPortalJobSearch(jobObj, "1034"), true);
  assert.equal(matchesPortalJobSearch(jobObj, "INV-01034"), true);
  assert.ok(fixture.clientId);
});

test("Cat199.6: applyTriageSplitInvoiceDirect persists canonical invoice_ref, accounting_invoice_id, and accounting_line_ids from lineIndices", async () => {
  const jobAId = makeSyntheticUuid(199601);
  const jobBId = makeSyntheticUuid(199602);
  const invId = makeSyntheticUuid(199610);

  const { fixture, harness } = makeStrictHarness({
    displayRule: "Right4",
    extraJobs: [
      { id: jobAId, customer_name: "Acme Ltd", job_name: "Alpha Job", project_code: "ALP-1", revenue: 1000 },
      { id: jobBId, customer_name: "Acme Ltd", job_name: "Beta Job", project_code: "BET-1", revenue: 2000 },
    ],
    accountingInvoices: [
      {
        id: invId,
        external_id: "x-3050",
        invoice_number: "INV-03050",
        contact_name: "Acme Ltd",
        sub_total: 3000,
        tax_total: 600,
        total: 3600,
        line_items: [
          { id: "li-3050-0", d: "Alpha scope", a: 1000, t: 200 },
          { id: "li-3050-1", d: "Beta scope", a: 2000, t: 400 },
        ],
      },
    ],
  });

  const res = await applyTriageSplitInvoiceDirect({
    clientSheetId: fixture.clientSheetId,
    masterSheetId: fixture.masterSheetId,
    clientName: fixture.clientName,
    isSystemAuthorized: true,
    alert: {
      summary: {
        invoiceNo: "3050",
        client: "Acme Ltd",
        amount: 3000,
        sentDate: "15-Jun-26",
        status: "Sent",
      },
      data: {
        accounting: ["Acme Ltd", "", 3600, 3000, 600, "3050", "15-Jun-26", "15-Jul-26", "", "Sent", "GBP"],
      },
    },
    option: {
      invoiceTotal: 3000,
      splitAllocations: [
        { jobUuid: jobAId, jobName: "Alpha Job", amount: 1000, lineIndices: [0], action: "create" },
        { jobUuid: jobBId, jobName: "Beta Job", amount: 2000, lineIndices: [1], action: "create" },
      ],
    },
  });
  assert.equal(res.success, true, res.error || "Expected split placement to succeed");

  const splitRows = harness.supabase.__getRows("pulse_job_invoices").filter((r) => r.accounting_invoice_id === invId);
  assert.equal(splitRows.length, 2);
  const sA = splitRows.find((r) => r.job_id === jobAId);
  const sB = splitRows.find((r) => r.job_id === jobBId);
  assert.ok(sA && sB);
  assert.equal(sA.invoice_ref, "INV-03050");
  assert.equal(sB.invoice_ref, "INV-03050");
  assert.deepEqual(extractJobInvoiceLineIds(sA), ["li-3050-0"]);
  assert.deepEqual(extractJobInvoiceLineIds(sB), ["li-3050-1"]);
});

test("Cat199.7: right-to-left pulse_vs_app matches legacy display-formatted refs and activeAccountingInvRefs includes display variants", async () => {
  const jobId = makeSyntheticUuid(199701);
  const invId = makeSyntheticUuid(199710);
  const { fixture, seeds, harness } = makeStrictHarness({
    invoiceMethod: "Whole",
    displayRule: "StripPre",
    extraJobs: [
      { id: jobId, customer_name: "Acme Ltd", job_name: "Transition Job", revenue: 800 },
    ],
    extraJobInvoices: [
      {
        id: makeSyntheticUuid(199721),
        job_id: jobId,
        row_offset: 0,
        slot_index: 0,
        invoice_ref: "1034",
        amount: 800,
        send_date: "15-Jun-26",
        status: "Sent",
        accounting_invoice_id: null,
        accounting_line_ids: [],
      },
    ],
    accountingInvoices: [
      {
        id: invId,
        external_id: "x-1034",
        invoice_number: "INV-01034",
        contact_name: "Acme Ltd",
        sub_total: 800,
        tax_total: 160,
        total: 960,
        line_items: [{ id: "L1034", a: 800 }],
      },
    ],
  });

  const sb = harness.supabase;
  const tki = sb.__getRows("tenant_key_info")[0];
  const syncCfg = tki.connector_state;
  const acctInvs = sb.__getRows("accounting_invoices");
  const invsByJobId = new Map([[jobId, sb.__getRows("pulse_job_invoices")]]);

  const domainRes = evaluateRelationalInvDomain({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    masterBundle: { config: syncCfg, accountingInvoices: acctInvs },
    keyInfoGrid: seeds.keyInfo,
    invAppListSeed: seeds.invAppRows,
    invDashListSeed: seeds.invDashRows,
    invCompSeed: seeds.invComp,
    entityInputs: {
      confirmedJobs: sb.__getRows("pulse_jobs"),
      invoicesByJobId: invsByJobId,
      tenantKeyInfo: tki,
    },
  });

  const rightMissing = (domainRes.flaggedRows || []).filter(
    (r) => r.side === "pulse_vs_app" && r.discrepancy_flags?.missing
  );
  assert.equal(rightMissing.length, 0, "pulse_vs_app must not falsely flag legacy shorthand '1034' as deleted/missing");

  const { activeAccountingInvRefs } = buildInvCompCandidatesAndActiveRefs_(syncCfg, acctInvs, { tki });
  assert.equal(activeAccountingInvRefs.has("inv-01034"), true);
  assert.equal(activeAccountingInvRefs.has("01034"), true);
  assert.equal(activeAccountingInvRefs.has("1034"), true);
});

test("Cat199.8: user-entered -1/-2 suffixes resolve to canonical ref + line ID, reconcile cleanly in InvComp, and heal in place without overwriting PLACE-INV", async () => {
  // 8a. resolveCanonicalInvoiceMatch maps 2250-1/-2 -> canonical "2250" + line IDs, while exact "2319-35938" and "2026-1" stay verbatim
  const acctWhole = [
    {
      id: makeSyntheticUuid(199801),
      invoice_number: "2250",
      record_kind: "invoice",
      contact_name: "Harvey Nash",
      sub_total: 3930,
      tax_total: 0,
      total: 3930,
      currency_rate: 1,
      issue_date: "2026-12-13",
      line_items: [
        { id: "10165-L0001", a: 3000, d: "USA Landing Pages" },
        { id: "10165-L0002", a: 930, d: "USA SoW Brand & Landing Page" },
      ],
    },
    {
      id: makeSyntheticUuid(199802),
      invoice_number: "2319-35938",
      record_kind: "invoice",
      contact_name: "Theatre Co",
      sub_total: 74.52,
      tax_total: 0,
      total: 74.52,
      currency_rate: 1,
      issue_date: "2026-06-15",
      line_items: [{ id: "li-exact-1", a: 74.52, d: "Fees" }],
    },
    {
      id: makeSyntheticUuid(199803),
      invoice_number: "2026-1",
      record_kind: "invoice",
      contact_name: "Exact Co",
      sub_total: 500,
      tax_total: 0,
      total: 500,
      currency_rate: 1,
      issue_date: "2026-06-15",
      line_items: [{ id: "li-exact-2", a: 500, d: "Fees" }],
    },
  ];

  const m1 = resolveCanonicalInvoiceMatch("2250-1", acctWhole, {
    displayRule: "Full",
    hintClient: "Harvey Nash",
    hintAmount: 3000,
    accountingTool: "QuickBooks",
  });
  assert.equal(m1?.canonicalRef, "2250");
  assert.deepEqual(m1?.matchedLineIds, ["10165-L0001"]);

  const m2 = resolveCanonicalInvoiceMatch("2250-2", acctWhole, {
    displayRule: "Full",
    hintClient: "Harvey Nash",
    hintAmount: 930,
    accountingTool: "QuickBooks",
  });
  assert.equal(m2?.canonicalRef, "2250");
  assert.deepEqual(m2?.matchedLineIds, ["10165-L0002"]);

  const mExactLong = resolveCanonicalInvoiceMatch("2319-35938", acctWhole, { displayRule: "Full" });
  assert.equal(mExactLong?.canonicalRef, "2319-35938");
  assert.equal(mExactLong?.matchedLineIds, undefined);

  const mExactShort = resolveCanonicalInvoiceMatch("2026-1", acctWhole, { displayRule: "Full" });
  assert.equal(mExactShort?.canonicalRef, "2026-1");
  assert.equal(mExactShort?.matchedLineIds, undefined);

  // 8b. InvComp reconciles Whole "2250" against unhealed "2250-1" + "2250-2" with zero discrepancies
  const jobA = makeSyntheticUuid(199811);
  const jobB = makeSyntheticUuid(199812);
  const jobC = makeSyntheticUuid(199813);
  const { fixture, seeds, harness } = makeStrictHarness({
    invoiceMethod: "Whole",
    displayRule: "Full",
    accountingTool: "QuickBooks",
    extraJobs: [
      { id: jobA, customer_name: "Harvey Nash", job_name: "USA Landing Pages", revenue: 3000, vat_applicable: "No" },
      { id: jobB, customer_name: "Harvey Nash", job_name: "USA SoW Brand & Landing Page", revenue: 930, vat_applicable: "No" },
      { id: jobC, customer_name: "Harvey Nash", job_name: "SoW Go-To-Market Programme", revenue: 3930, vat_applicable: "No" },
    ],
    extraJobInvoices: [
      {
        id: makeSyntheticUuid(199821),
        job_id: jobA,
        row_offset: 0,
        slot_index: 0,
        invoice_ref: "2250-1",
        amount: 3000,
        send_date: "13-Dec-26",
        status: "Sent",
        accounting_invoice_id: null,
        accounting_line_ids: [],
      },
      {
        id: makeSyntheticUuid(199822),
        job_id: jobB,
        row_offset: 0,
        slot_index: 0,
        invoice_ref: "2250-2",
        amount: 930,
        send_date: "13-Dec-26",
        status: "Sent",
        accounting_invoice_id: null,
        accounting_line_ids: [],
      },
      {
        id: makeSyntheticUuid(199823),
        job_id: jobC,
        row_offset: 0,
        slot_index: 0,
        invoice_ref: "PLACE-INV-Jan-27-1",
        amount: 3930,
        send_date: "1-Jan-27",
        status: "",
        is_placeholder: true,
        accounting_invoice_id: null,
        accounting_line_ids: [],
      },
    ],
    accountingInvoices: [
      {
        id: acctWhole[0].id,
        external_id: "10165",
        invoice_number: "2250",
        contact_name: "Harvey Nash",
        sub_total: 3930,
        tax_total: 0,
        total: 3930,
        issue_date: "2026-12-13",
        due_date: "2026-12-28",
        status: "AWAITING_PAYMENT",
        line_items: acctWhole[0].line_items,
      },
    ],
  });

  const sb = harness.supabase;
  const tki = sb.__getRows("tenant_key_info")[0];
  const syncCfg = tki.connector_state;
  const acctInvs = sb.__getRows("accounting_invoices");
  const allJobInvs = sb.__getRows("pulse_job_invoices");
  const invsByJobId = new Map();
  for (const r of allJobInvs) {
    if (!invsByJobId.has(r.job_id)) invsByJobId.set(r.job_id, []);
    invsByJobId.get(r.job_id).push(r);
  }

  const domainRes = evaluateRelationalInvDomain({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    masterBundle: { config: syncCfg, accountingInvoices: acctInvs },
    keyInfoGrid: seeds.keyInfo,
    invAppListSeed: seeds.invAppRows,
    invDashListSeed: seeds.invDashRows,
    invCompSeed: seeds.invComp,
    entityInputs: {
      confirmedJobs: sb.__getRows("pulse_jobs"),
      invoicesByJobId: invsByJobId,
      tenantKeyInfo: tki,
    },
  });
  const flags2250 = (domainRes.flaggedRows || []).filter(
    (r) =>
      r.is_flagged &&
      (r.entity_key === "2250" || r.entity_key === "2250-1" || r.entity_key === "2250-2") &&
      (r.side === "app_vs_pulse" || r.discrepancy_flags?.missing)
  );
  assert.equal(flags2250.length, 0, `Expected 0 discrepancies for 2250-1/2250-2 vs Whole 2250, got ${JSON.stringify(flags2250)}`);

  // 8c. runPurePushInvDetailsDirect heals 2250-1 & 2250-2 in place to 2250 + line IDs and leaves jobC placeholder untouched
  const ctx = {
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    clientSheetId: fixture.clientSheetId,
    masterSheetId: fixture.masterSheetId,
  };
  const repo = await loadPureAutomatorRepo(ctx, {
    includeConfirmed: true,
    includePipeline: false,
    includeOutgoings: false,
    includeMasterTables: ["invoices"],
  });
  await runPurePushInvDetailsDirect(ctx, { repoOverride: repo, dryRun: false });
  await repo.commit({ skipRecompute: true, skipComparisonRecompute: true });

  const afterRows = sb.__getRows("pulse_job_invoices");
  const aRow = afterRows.find((r) => r.id === makeSyntheticUuid(199821));
  const bRow = afterRows.find((r) => r.id === makeSyntheticUuid(199822));
  const cRow = afterRows.find((r) => r.id === makeSyntheticUuid(199823));
  assert.equal(aRow.invoice_ref, "2250");
  assert.equal(aRow.accounting_invoice_id, acctWhole[0].id);
  assert.deepEqual(extractJobInvoiceLineIds(aRow), ["10165-L0001"]);
  assert.equal(bRow.invoice_ref, "2250");
  assert.equal(bRow.accounting_invoice_id, acctWhole[0].id);
  assert.deepEqual(extractJobInvoiceLineIds(bRow), ["10165-L0002"]);
  assert.equal(cRow.invoice_ref, "PLACE-INV-Jan-27-1");
  assert.equal(cRow.is_placeholder, true);
});

test("Cat199.9: part_paid_balance preserves custom alphabetic invoice prefixes without double-prefixing INV- while formatting bare numeric refs as INV-<n>", async () => {
  const testCases = [
    { raw: "RV-1161", expected: "RV-1161", amt: 12187.5 },
    { raw: "3LTJ4PNH-0003", expected: "3LTJ4PNH-0003", amt: 300 },
    { raw: "INV-1611", expected: "INV-1611", amt: 3000 },
    { raw: "2250", expected: "INV-2250", amt: 9.16 },
  ];

  // 9a. Entity-native checkPartPaidBalancesFromEntities_
  const jobId = makeSyntheticUuid(199901);
  const invoicesByJobId = new Map([
    [
      jobId,
      testCases.map((tc, idx) => ({
        id: makeSyntheticUuid(199910 + idx),
        job_id: jobId,
        row_offset: Math.floor(idx / 3),
        slot_index: idx % 3,
        amount: tc.amt,
        invoice_ref: tc.raw,
        send_date: "1-Dec-26",
        days_to_pay: 30,
        status: "Part-paid (balance)",
        is_placeholder: false,
      })),
    ],
  ]);
  const entityAlerts = checkPartPaidBalancesFromEntities_(
    "PrefixTestClient",
    "cs-prefix-1",
    "ms-prefix-1",
    {
      relationalBundle: {
        confirmedJobs: [
          {
            id: jobId,
            sheet_row_num: 10,
            customer_name: "Acme Ltd",
            job_name: "Website Build",
            job_type: "Project",
          },
        ],
        pipelineJobs: [],
        outgoingItems: [],
        invoicesByJobId,
        expensesByJobId: new Map(),
        retainerPeriodsByJobId: new Map(),
        seriesById: new Map(),
      },
    }
  );
  assert.equal(entityAlerts.length, testCases.length);
  for (const tc of testCases) {
    const found = entityAlerts.find((a) => a.rawRef === tc.raw);
    assert.ok(found, `Expected entity alert for ${tc.raw}`);
    assert.equal(found.ref, tc.expected);
    assert.ok(found.detail.includes(`invoice ${tc.expected}`), `Expected detail to include "invoice ${tc.expected}", got: ${found.detail}`);
    assert.equal(found.detail.includes("INV-RV-"), false);
  }

  // 9b. Legacy Confirmed-grid checkPartPaidBalances_
  const header = new Array(60).fill("");
  header[0] = "Client";
  header[1] = "Job Name";
  const makeRow = (tc, idx) => {
    const row = new Array(60).fill("");
    row[0] = "Acme Ltd";
    row[1] = `Job ${idx + 1}`;
    row[41] = tc.amt;
    row[42] = tc.raw;
    row[43] = "1-Dec-26";
    row[44] = 30;
    row[45] = "Part-paid (balance)";
    return row;
  };
  const confirmedData = [header, ...testCases.map(makeRow)];
  const legacyAlerts = await checkPartPaidBalances_(
    "PrefixTestClient",
    "cs-prefix-1",
    "ms-prefix-1",
    { confirmedData },
    null
  );
  assert.equal(legacyAlerts.length, testCases.length);
  for (const tc of testCases) {
    const found = legacyAlerts.find((a) => a.rawRef === tc.raw);
    assert.ok(found, `Expected legacy alert for ${tc.raw}`);
    assert.equal(found.ref, tc.expected);
    assert.ok(found.detail.includes(`invoice ${tc.expected}`), `Expected detail to include "invoice ${tc.expected}", got: ${found.detail}`);
    assert.equal(found.detail.includes("INV-RV-"), false);
  }
});

test("Cat199.10: Right3/Right4 matching resolves letter-suffixed invoice refs (e.g. INV-0062b <-> 0062) across portal assembly and sharedHelpers without duplicating into Inbox", () => {
  // 10a. matchAccountingInvoiceRecord matches INV-0062b for "0062" under Right4,
  //      and prefers INV-0062 over INV-0062b regardless of row order.
  const acct62b = {
    id: "acct-62b",
    invoiceNumber: "INV-0062b",
    invoiceType: "ACCREC",
    isCreditNote: false,
    contactName: "Transform UK",
    status: "PAID",
    subTotal: 2950,
    taxTotal: 590,
    total: 3540,
    amountPaid: 3540,
    amountDue: 0,
  };
  const acct62 = {
    id: "acct-62",
    invoiceNumber: "INV-0062",
    invoiceType: "ACCREC",
    isCreditNote: false,
    contactName: "Transform UK",
    status: "PAID",
    subTotal: 1000,
    taxTotal: 200,
    total: 1200,
    amountPaid: 1200,
    amountDue: 0,
  };
  assert.equal(
    matchAccountingInvoiceRecord([acct62b], new Map([["inv-0062b", acct62b]]), "Right4", "0062")?.id,
    "acct-62b"
  );
  assert.equal(
    matchAccountingInvoiceRecord([acct62b, acct62], new Map([["inv-0062b", acct62b], ["inv-0062", acct62]]), "Right4", "0062")?.id,
    "acct-62"
  );

  // Also check Right3 and credit-note handling
  assert.equal(
    matchAccountingInvoiceRecord([acct62b], new Map([["inv-0062b", acct62b]]), "Right3", "062")?.id,
    "acct-62b"
  );
  const cn65 = {
    id: "cn-65",
    invoiceNumber: "CN-00065",
    invoiceType: "ACCRECCREDIT",
    isCreditNote: true,
    contactName: "Transform UK",
    status: "PAID",
  };
  assert.equal(
    matchAccountingInvoiceRecord([cn65], new Map([["cn-00065", cn65]]), "Right4", "CN-0065")?.id,
    "cn-65"
  );

  // 10b. assembleUnifiedPortalInvoices merges unlinked Confirmed slot "0062" with INV-0062b under Right4
  const unified = assembleUnifiedPortalInvoices({
    confirmedJobs: [
      {
        id: "confirmed-76",
        type: "Confirmed",
        rowNumber: 76,
        client: "Transform UK",
        jobName: "Jane Barrett Coaching (Q2 2026) - erroneously raised invoice",
        revenue: 0,
        directCosts: 0,
        vat: "Yes",
        invoices: [
          {
            ref: "0062",
            amount: 2950,
            sendDate: "1-May-26",
            days: 14,
            status: "Paid",
            accountingInvoiceId: null,
          },
        ],
      },
    ],
    pipelineJobs: [],
    accountingInvoices: [acct62b],
    invFormatRule: "Right4",
  });
  assert.equal(unified.length, 1);
  assert.equal(unified.filter((r) => r.isUnassigned).length, 0);
  assert.equal(unified[0].isUnassigned, false);
  assert.equal(unified[0].hasAccountingMatch, true);
  assert.equal(unified[0].accountingInvoiceId, "acct-62b");
  assert.equal(unified[0].canonicalInvoiceNo, "INV-0062b");
  assert.equal(unified[0].displayRef, "0062");

  // 10c. sharedHelpers: buildInvFromAppMetaMap + lookupInvFromAppMeta, findInvoiceDetailInInvFromApp,
  //      and matchInvoiceRowByNumberAndRule all match 0062 -> INV-0062b under Right4 and prefer INV-0062.
  const headerRow = [
    "InvoiceID", "ContactName", "InvoiceNumber", "Reference", "Type",
    "Date", "DueDate", "Status", "AmountDue", "AmountPaid",
    "Total", "FullyPaidOnDate", "SentToContact", "SubTotal", "TotalTax",
    "CurrencyCode", "CurrencyRate", "RechargedAmount", "LineBreakdown", "CreditNoteMeta",
  ];
  const makeAppRow = (id, invNo, subTotal, invType = "ACCREC") => [
    id, "Transform UK", invNo, `Ref for ${invNo}`, invType,
    "2026-05-01", "2026-05-01", "PAID", 0, subTotal * 1.2,
    subTotal * 1.2, "2026-05-15", true, subTotal, subTotal * 0.2,
    "GBP", 1, 0, JSON.stringify([{ d: `Line for ${invNo}`, a: subTotal, ac: "200", an: "Sales", r: 0 }]), "",
  ];
  const row62b = makeAppRow("id-62b", "INV-0062b", 2950);
  const row62 = makeAppRow("id-62", "INV-0062", 1000);

  const metaSingle = buildInvFromAppMetaMap([headerRow, row62b], "Right4");
  assert.equal(lookupInvFromAppMeta(metaSingle, "0062")?.lineItems?.[0]?.description, "Line for INV-0062b");
  const metaBoth = buildInvFromAppMetaMap([headerRow, row62b, row62], "Right4");
  assert.equal(lookupInvFromAppMeta(metaBoth, "0062")?.lineItems?.[0]?.description, "Line for INV-0062");

  const detailSingle = findInvoiceDetailInInvFromApp([headerRow, row62b], "Right4", "0062");
  assert.equal(detailSingle?.invoiceNumber, "INV-0062b");
  const detailBoth = findInvoiceDetailInInvFromApp([headerRow, row62b, row62], "Right4", "0062");
  assert.equal(detailBoth?.invoiceNumber, "INV-0062");

  const dbRow62b = { id: "db-62b", invoice_number: "INV-0062b", invoice_type: "ACCREC" };
  const dbRow62 = { id: "db-62", invoice_number: "INV-0062", invoice_type: "ACCREC" };
  assert.equal(matchInvoiceRowByNumberAndRule([dbRow62b], "Right4", "0062")?.id, "db-62b");
  assert.equal(matchInvoiceRowByNumberAndRule([dbRow62b, dbRow62], "Right4", "0062")?.id, "db-62");
  assert.equal(matchInvoiceRowByNumberAndRule([dbRow62b], "Right3", "062")?.id, "db-62b");
});
