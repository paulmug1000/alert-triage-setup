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
  checkStage4SchemaStatus,
  invalidateStage4SchemaStatusCache,
  isMissingStage4SchemaError,
} = await import("../../services/stage4SchemaStatus.js");
const {
  synthesizeAccountingInvoiceRow,
  synthesizeDirectCostRow,
  synthesizePlLineRow,
  synthesizeCrmDealRow,
  synthesizeTimeEntryRow,
  projectAccountingInvoicesToGrid,
  projectDirectCostsToGrid,
  projectCrmDealsToDataFromCrmGrid,
  projectTimeDataToGrid,
} = await import("../../services/relationalMasterService.js");
const {
  loadExternalCrmGrid,
  saveExternalCrmGrid,
} = await import("../../services/nativeCrmPullService.js");
const { runNativeRevenueComparisonDirect } = await import("../../services/nativeAccountingPullService.js");
const { evaluateRelationalPLCompDirect } = await import("../../services/relationalMasterPlTimeService.js");
const {
  evaluateRelationalInvDomain,
  evaluateRelationalDirDomain,
  evaluateRelationalCrmDomain,
  computeAndPersistRelationalDiscrepancies,
} = await import("../../services/relationalComparisonEngine.js");
const {
  isReconPeriodComplete,
  parseReconPeriodTab,
  projectReconPeriodToGrid,
  computeReconLearningMapFromItems,
  buildPlAddsGridFromAdjustments,
  preloadClientRelationalReconBundle,
  reconcileClientReconFromGrids,
  invalidateClientRelationalReconCache,
} = await import("../../services/relationalReconService.js");
const {
  pushOutgoingsPureEntity,
  syncExpenseTransactionBreakdownPureEntity,
} = await import("../../services/automators/pureOutgoingsAutomatorService.js");
const { loadPureAutomatorRepo } = await import("../../services/automators/relationalAutomatorRepo.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { buildOutgoingsLookupGridFromBundle_ } = await import("../../services/triageAnalyzerService.js");
const {
  readInvCompAlerts,
  readDirCompAlerts,
  readCRMCompAlerts,
} = await import("../../services/triageSweepService.js");

function clearCaches() {
  invalidateStage4SchemaStatusCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalReconCache();
  invalidateSheetContextCache();
}

test("Cat42.1: Master ingestion synthesizers match populated raw_row across Inv/Dir/CRM/PL/Time", async () => {
  clearCaches();
  const invHeaders = [
    "InvoiceID",
    "ContactName",
    "InvoiceNumber",
    "Reference",
    "Type",
    "Date",
    "DueDate",
    "Status",
    "AmountDue",
    "AmountPaid",
    "Total",
    "FullyPaidOnDate",
    "SentToContact",
    "SubTotal",
    "TotalTax",
    "CurrencyCode",
    "CurrencyRate",
    "RechargedAmount",
    "LineBreakdown",
  ];
  const invRec = {
    id: makeSyntheticUuid(42001),
    record_kind: "invoice",
    sheet_row_num: 2,
    sort_order: 2,
    external_id: "inv-ext-1",
    contact_name: "Acme Ltd",
    invoice_number: "INV-1001",
    reference: "Retainer Jan",
    invoice_type: "ACCREC",
    issue_date: "2026-11-01",
    due_date: "2026-12-01",
    status: "AUTHORISED",
    amount_due: 1200,
    amount_paid: 0,
    total: 1200,
    fully_paid_date: "",
    sent_to_contact: "True",
    sub_total: 1000,
    tax_total: 200,
    currency_code: "GBP",
    currency_rate: 1,
    recharged_amount: 0,
    line_items: [{ Description: "Consulting", LineAmount: 1000 }],
    raw_row: [],
  };
  const invRawRow = synthesizeAccountingInvoiceRow(invRec, invHeaders);
  assert.equal(invRawRow[2], "INV-1001");
  assert.equal(invRawRow[10], 1200);
  assert.equal(invRawRow[13], 1000);
  assert.deepEqual(
    projectAccountingInvoicesToGrid({ headers: invHeaders, records: [invRec] }),
    projectAccountingInvoicesToGrid({ headers: invHeaders, records: [{ ...invRec, raw_row: invRawRow }] })
  );

  const jnlHeaders = [
    "Date",
    "Description",
    "Net (Excl VAT)",
    "VAT",
    "Gross (Incl VAT)",
    "Reference",
    "AccountName",
    "Status",
    "TransactionID",
    "DatePaid",
    "CurrencyCode",
    "CurrencyRate",
    "AmountDue",
    "AmountPaid",
    "DueDate",
  ];
  const costRec = {
    id: makeSyntheticUuid(42002),
    sheet_row_num: 2,
    sort_order: 2,
    external_id: "bill-ext-1",
    cost_type: "contractor",
    supplier_name: "Contractor Co",
    description: "Contractor Co",
    account_name: "Contractors",
    txn_date: "2026-11-05",
    due_date: "2026-11-25",
    paid_date: "2026-11-20",
    net_amount: 500,
    vat_amount: 100,
    gross_amount: 600,
    amount_due: 0,
    amount_paid: 600,
    status: "PAID",
    reference: "BILL-55",
    currency_code: "GBP",
    currency_rate: 1,
    raw_row: [],
  };
  const jnlRawRow = synthesizeDirectCostRow(costRec, jnlHeaders);
  assert.equal(jnlRawRow[1], "Contractor Co");
  assert.equal(jnlRawRow[2], 500);
  assert.equal(jnlRawRow[8], "bill-ext-1");
  assert.deepEqual(
    projectDirectCostsToGrid({ headers: jnlHeaders, records: [costRec] }),
    projectDirectCostsToGrid({ headers: jnlHeaders, records: [{ ...costRec, raw_row: jnlRawRow }] })
  );

  const crmHeaders = ["ID", "Deal Name", "Col_3", "Company", "Stage", "Amount"];
  const crmRec = {
    id: makeSyntheticUuid(42003),
    sheet_row_num: 2,
    sort_order: 2,
    external_id: "crm-deal-1",
    deal_name: "Website Launch",
    company_name: "Beta Corp",
    status: "Closed Won",
    revenue: 5000,
    raw_payload: {
      ID: "crm-deal-1",
      "Deal Name": "Website Launch",
      Company: "Beta Corp",
      Stage: "Closed Won",
      Amount: 5000,
      __proto__: { polluted: true },
    },
    raw_row: [],
  };
  const crmRawRow = synthesizeCrmDealRow(crmRec, crmHeaders);
  assert.deepEqual(crmRawRow, ["crm-deal-1", "Website Launch", "", "Beta Corp", "Closed Won", 5000]);
  assert.deepEqual(
    projectCrmDealsToDataFromCrmGrid({ headers: crmHeaders, records: [crmRec] }),
    projectCrmDealsToDataFromCrmGrid({ headers: crmHeaders, records: [{ ...crmRec, raw_row: crmRawRow }] })
  );

  const plRec = { account_name: "Software", monthly_amounts: [120, 140, 160], raw_row: [] };
  assert.deepEqual(synthesizePlLineRow(plRec), ["Software", 120, 140, 160]);

  const timeCfgRec = {
    entry_kind: "staff_config",
    sheet_row_num: 12,
    staff_name: "Alex Smith",
    fte: 1,
    util_target_pct: 0.8,
    days_pattern: "Mon-Fri",
    is_included: true,
    monthly_overrides: { "6": 21, "19": 22 },
    raw_row: [],
  };
  const timeRow = synthesizeTimeEntryRow(timeCfgRec);
  assert.equal(timeRow[0], "Alex Smith");
  assert.equal(timeRow[6], 21);
  assert.equal(timeRow[19], 22);
  assert.deepEqual(
    projectTimeDataToGrid({ headers: [], records: [timeCfgRec], entryKind: "staff_config", minRows: 12 }),
    projectTimeDataToGrid({
      headers: [],
      records: [{ ...timeCfgRec, raw_row: timeRow }],
      entryKind: "staff_config",
      minRows: 12,
    })
  );

  // Verify typed comparisons produce identical discrepancy counts with raw_row: [] vs populated raw_row
  const clientId = makeSyntheticUuid(42009);
  const keyInfoGrid = Array.from({ length: 12 }, () => new Array(50).fill(""));
  keyInfoGrid[1][1] = 46023;
  keyInfoGrid[3][16] = "Xero";
  const masterBase = {
    config: {
      inv_headers: invHeaders,
      jnl_headers: jnlHeaders,
      crm_raw_headers: crmHeaders,
      inv_app_list_meta: { headerRows: [["", "", "", "", "", "Full"]] },
    },
  };
  const invTyped = evaluateRelationalInvDomain({
    clientId,
    clientName: "Cat42 Tenant",
    masterBundle: { ...masterBase, accountingInvoices: [invRec] },
    keyInfoGrid,
  });
  const invLegacy = evaluateRelationalInvDomain({
    clientId,
    clientName: "Cat42 Tenant",
    masterBundle: { ...masterBase, accountingInvoices: [{ ...invRec, raw_row: invRawRow }] },
    keyInfoGrid,
  });
  assert.equal(invTyped.flaggedRows.length, invLegacy.flaggedRows.length);

  const dirTyped = evaluateRelationalDirDomain({
    clientId,
    clientName: "Cat42 Tenant",
    masterBundle: { ...masterBase, accountingDirectCosts: [costRec] },
    keyInfoGrid,
  });
  const dirLegacy = evaluateRelationalDirDomain({
    clientId,
    clientName: "Cat42 Tenant",
    masterBundle: { ...masterBase, accountingDirectCosts: [{ ...costRec, raw_row: jnlRawRow }] },
    keyInfoGrid,
  });
  assert.equal(dirTyped.flaggedRows.length, dirLegacy.flaggedRows.length);
});

test("Cat42.2: pulse_external_crm_rows paginated >1050 round-trip & RevComp script_properties persistence", async () => {
  clearCaches();
  const fixture = buildPureRelationalPhase9TenantFixture();
  const { supabase } = resetOfflineHarness({ supabaseSeed: fixture.tables });

  const status = await checkStage4SchemaStatus({ supabase, bypassCache: true });
  assert.deepEqual(status, {
    externalCrmRowsReady: true,
    timeOverridesReady: true,
    reconNormalizedReady: true,
    discrepancyEntityReady: true,
  });

  const ctx = {
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    syncOrchestratorMode: "native",
    masterIngestionMode: "relational",
    connectorPullMode: "native",
    gridStorageRetired: true,
  };

  // Seed >1,050 CRM bridge rows across 2 paginated pages
  const bigGrid = [["ID", "Deal Name", "Amount", "__proto__"]];
  for (let i = 1; i <= 1054; i++) {
    bigGrid.push([`deal-${i}`, `Project ${i}`, i * 10, "ignored-proto"]);
  }
  await saveExternalCrmGrid(supabase, ctx, "excel_bridge", bigGrid);
  const loadedGrid = await loadExternalCrmGrid(supabase, ctx.clientId, "excel_bridge");
  assert.equal(loadedGrid.length, 1055);
  assert.deepEqual(loadedGrid[0], ["ID", "Deal Name", "Amount", "__proto__"]);
  assert.deepEqual(loadedGrid[1054], ["deal-1054", "Project 1054", 10540, "ignored-proto"]);

  // Verify row_object sanitized away __proto__
  const row1054 = (supabase.__tables.get("pulse_external_crm_rows") || []).find((r) => r.row_order === 1054);
  assert.ok(row1054);
  assert.equal(Object.hasOwn(row1054.row_object, "__proto__"), false);
  assert.equal(row1054.row_object["Deal Name"], "Project 1054");

  // Save shorter grid & verify stale row truncation
  await saveExternalCrmGrid(supabase, ctx, "excel_bridge", bigGrid.slice(0, 10));
  const prunedGrid = await loadExternalCrmGrid(supabase, ctx.clientId, "excel_bridge");
  assert.equal(prunedGrid.length, 10);

  // RevComp target month persistence into script_properties with master_rev_comp_grid: []
  if (!supabase.__tables.has("accounting_invoices")) supabase.__tables.set("accounting_invoices", []);
  const invTable = supabase.__tables.get("accounting_invoices");
  invTable.push({
    id: makeSyntheticUuid(42020),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    record_kind: "revenue_line",
    sheet_row_num: 2,
    external_id: "rev-line-1",
    invoice_number: "INV-1",
    contact_name: "Alpha Ltd",
    description: "Monthly retainer",
    issue_date: "2026-11-15",
    status: "AUTHORISED",
    sub_total: 1000,
    total: 1000,
    draft_amount: 0,
    raw_row: [],
  });
  const cfgRow = (supabase.__tables.get("pulse_master_sync_configs") || []).find(
    (c) => c.client_id === fixture.clientId
  );
  if (cfgRow) {
    cfgRow.accounting_coa_categories = [{ AccountID: "acc-1", Code: "200", Name: "Sales", Type: "REVENUE" }];
    cfgRow.script_properties = { ...(cfgRow.script_properties || {}) };
  }

  const tkiRows = supabase.__tables.get("tenant_key_info") || [];
  if (tkiRows[0]) tkiRows[0].accounting_tool = "Xero";
  const kiOv = Array.from({ length: 12 }, () => new Array(25).fill(""));
  kiOv[3][16] = "Xero";

  const mGridOv = Array.from({ length: 7 }, () => new Array(10).fill(""));
  mGridOv[0][0] = 46327;
  mGridOv[4][0] = "Alpha Ltd";
  mGridOv[4][1] = "Retainer";
  mGridOv[4][3] = 1000;

  const revRes1 = await runNativeRevenueComparisonDirect(ctx, {
    customTargetMonth: "2026-11",
    persistToDb: true,
    tokenOverride: { accessToken: "fake-token", tenantId: "xero-t1" },
    keyInfoOverride: kiOv,
    monthlyGridOverride: mGridOv,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ Invoices: [] }),
    }),
  });
  assert.equal(revRes1.success, true);
  assert.equal(revRes1.targetMonth, "2026-11");

  const updatedCfg = (supabase.__tables.get("pulse_master_sync_configs") || []).find(
    (c) => c.client_id === fixture.clientId
  );
  assert.equal(updatedCfg.script_properties?.rev_comp_target_month, "2026-11-01");
  assert.deepEqual(updatedCfg.master_rev_comp_grid, []);

  // Re-run without customTargetMonth or revCompGridOverride -> reads from script_properties.rev_comp_target_month
  const revRes2 = await runNativeRevenueComparisonDirect(ctx, {
    persistToDb: false,
    tokenOverride: { accessToken: "fake-token", tenantId: "xero-t1" },
    keyInfoOverride: kiOv,
    monthlyGridOverride: mGridOv,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ Invoices: [] }),
    }),
  });
  assert.equal(revRes2.success, true);
  assert.equal(revRes2.targetMonth, "2026-11");
});

test("Cat42.3: Pure Outgoings Non-Op items, unpinned sheet_row_num=null & typed recon bundle synthesis", async () => {
  clearCaches();
  const fixture = buildPureRelationalPhase9TenantFixture();
  const { supabase } = resetOfflineHarness({ supabaseSeed: fixture.tables });

  const ctx = {
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    inputsMode: "relational",
    inputsReadMode: "relational",
    jobsMode: "relational",
    jobsReadMode: "relational",
    sheetBridgeMode: "off",
  };

  // Add an unpinned contractor item (`sheet_row_num: null`) to repo
  if (!supabase.__tables.has("pulse_outgoing_items")) supabase.__tables.set("pulse_outgoing_items", []);
  const outgoingTbl = supabase.__tables.get("pulse_outgoing_items");
  const unpinnedId = makeSyntheticUuid(42031);
  outgoingTbl.push({
    id: unpinnedId,
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    section: "contractor",
    sort_order: 200,
    sheet_row_num: null,
    name: "Unpinned Freelancer Ltd",
    vat_applicable: "Yes",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 1,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: { "6": 750 },
    monthly_ym_amounts: { "2026-11": 750 },
    raw_scalars: { "0": "Unpinned Freelancer Ltd", "1": "Yes" },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {
      "ym:2026-11":
        "{App ID: EXT-99}{Amt: 750}{Description: Design}{Rec date: 05-Nov-26}{Pay date: 20-Nov-26}{Status: PAID}",
    },
  });

  const repo = await loadPureAutomatorRepo(ctx, {
    includeConfirmed: false,
    includePipeline: false,
    includeOutgoings: true,
    includeMasterTables: ["plLines"],
  });
  repo.reconcileContractorEntriesFromItemNotes();
  const createdEntries = repo.contractorEntries.filter((e) => e.outgoing_item_id === unpinnedId);
  assert.equal(createdEntries.length, 1);
  assert.equal(createdEntries[0].amount, 750);

  // Push Non-Op Income & Non-Op Expense lines onto PLComp -> persisted into pulse_outgoing_items with sheet_row_num=null when bridge='off'
  const targetMonthHdr =
    repo.nbToFindRow?.outgoings_rollups?.rows?.["0"]?.["7"] ?? repo.bridgeFyCalendar?.months?.[0]?.startSerial;
  const plCompGrid = Array.from({ length: 185 }, () => new Array(12).fill(""));
  plCompGrid[0][5] = targetMonthHdr;
  plCompGrid[86][5] = true; // F87 month checkbox
  plCompGrid[51][4] = "Grant Income";
  plCompGrid[51][5] = 2500;
  plCompGrid[64][4] = "Loan Interest";
  plCompGrid[64][5] = 180;

  const pushRes = await pushOutgoingsPureEntity(ctx, {
    dryRun: true,
    selectedCheckboxes: [true, false, false, false, false, false],
    repoOverride: repo,
    plCompGridOverride: plCompGrid,
  });
  assert.equal(pushRes.success, true);
  assert.ok(
    pushRes.newRowsCount > 0,
    `Expected newRowsCount > 0, got: ${JSON.stringify({ msg: pushRes.message, warn: pushRes.warnings, newRows: pushRes.newRowsCount, nonOpReady: repo.stage3SchemaStatus?.nonOpSectionsReady, hdr: targetMonthHdr })}`
  );
  const nonOpIncItem = repo.outgoingItems.find((x) => x.name === "Grant Income");
  assert.ok(nonOpIncItem, "Non-operating income item should be created in repo.outgoingItems");
  assert.equal(nonOpIncItem.section, "non_op_income");
  assert.equal(nonOpIncItem.sheet_row_num, null);

  const nonOpExpItem = repo.outgoingItems.find((x) => x.name === "Loan Interest");
  assert.ok(nonOpExpItem, "Non-operating expense item should be created in repo.outgoingItems");
  assert.equal(nonOpExpItem.section, "non_op_expense");
  assert.equal(nonOpExpItem.sheet_row_num, null);

  // Typed reconBundleOverride with raw_row: [] & period_frame: {} in syncExpenseTransactionBreakdownPureEntity
  const reconBundleOverride = {
    periodByMonth: new Map([
      [
        "2611",
        {
          month_key: "2611",
          is_complete: false,
          completion_value: "TRUE",
          header_meta: { headerRows: [["Account", "Type", "Date", "Payee", "Particulars", "Amt"]] },
          raw_cr2: null,
          period_frame: {},
        },
      ],
    ]),
    itemsByMonth: new Map([
      [
        "2611",
        [
          {
            item_type: "unreconciled",
            row_index: 65,
            account_name: "Rent",
            is_non_cash: false,
            txn_date: "10-Nov-26",
            payee: "Landlord Co",
            particulars: "Nov office rent",
            out_amount: 1200,
            in_amount: 0,
            category: "Other expenses",
            vat_applies: "No",
            cp_flag_value: "CP",
            raw_row: [],
            raw_cp: null,
          },
        ],
      ],
    ]),
  };
  assert.equal(isReconPeriodComplete({ is_complete: false, completion_value: "TRUE", raw_cr2: null }), true);
  const breakdownRes = await syncExpenseTransactionBreakdownPureEntity(ctx, {
    dryRun: true,
    skipBankAutoRecon: true,
    skipComparisonRecompute: true,
    repoOverride: repo,
    plCompGridOverride: plCompGrid,
    reconBundleOverride,
    connStateOverride: { tki: repo.tenantKeyInfo, keyInfoGrid: [] },
  });
  assert.equal(breakdownRes.success, true);
});

test("Cat42.4: Normalized recon breakdowns (>120 lines), P&L adjustments, learning map & pre-0041 fallback", async () => {
  clearCaches();
  const fixture = buildPureRelationalPhase9TenantFixture();
  const { supabase } = resetOfflineHarness({ supabaseSeed: fixture.tables });

  const ctx = {
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    reconMode: "relational",
    reconReadMode: "relational",
  };

  // Build YYMM recon grid with 125 revenue breakdown lines (rows 3..127 -> uncapped past 104!) + 2 P&L adds
  const reconGrid = Array.from({ length: 130 }, () => new Array(106).fill(""));
  reconGrid[0][0] = "Reconciled";
  reconGrid[0][104] = "Xero";
  reconGrid[1][95] = true;
  reconGrid[2][1] = "05/11/2026";
  reconGrid[2][2] = "Main Bank";
  reconGrid[2][3] = "Adobe Cloud";
  reconGrid[2][4] = "Adobe subscription software";
  reconGrid[2][8] = 60;
  reconGrid[2][16] = "Other expenses";
  for (let i = 0; i < 125; i++) {
    reconGrid[3 + i][25] = `Client ${i + 1}`;
    reconGrid[3 + i][26] = `INV-${100 + i}`;
    reconGrid[3 + i][27] = 100 + i;
  }
  reconGrid[2][103] = "Accruals Adj";
  reconGrid[2][104] = 450;
  reconGrid[3][103] = "Prepayments Adj";
  reconGrid[3][104] = -150;

  const parsed = parseReconPeriodTab({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    monthKey: "2611",
    grid: reconGrid,
  });
  assert.equal(parsed.breakdownRows.filter((b) => b.breakdown_kind === "revenue").length, 125);
  assert.equal(parsed.plAdjustmentRows.length, 2);

  await reconcileClientReconFromGrids(ctx, ["2611"], {
    forceFullUpsert: true,
    recordsOverride: {
      "2611": { values_grid: reconGrid, row_count: reconGrid.length, col_count: 106 },
    },
  });

  clearCaches();
  const bundle = await preloadClientRelationalReconBundle(ctx);
  assert.equal(bundle.breakdownsByMonth.get("2611")?.revenue?.length, 125);
  assert.equal(bundle.plAdjustmentsByMonth.get("2611")?.length, 2);

  // Build PLAdds purely from pulse_pl_adjustments (zero pl_adds_grid fallback)
  const plAddsGrid = buildPlAddsGridFromAdjustments({
    plAdjustments: bundle.plAdjustments,
    plAddsGridFallback: [],
    periods: bundle.periods,
  });
  assert.ok(plAddsGrid.length >= 4);
  assert.equal(plAddsGrid[1][0], "Accruals Adj");
  assert.equal(plAddsGrid[1][1], 450);
  assert.equal(plAddsGrid[3][0], "[Total for month]");
  assert.equal(plAddsGrid[3][1], 300);

  // Also test typed projectReconPeriodToGrid and computeReconLearningMapFromItems with raw_row: []
  const typedPeriod = {
    month_key: "2611",
    is_complete: false,
    platform_tag: "Xero",
    completion_value: "TRUE",
    header_meta: { headerRows: [["H1"]] },
    row_count: 5,
  };
  const typedItem = {
    month_key: "2611",
    item_type: "reconciled",
    row_index: 3,
    txn_date: "05/11/2026",
    account_name: "Main Bank",
    payee: "Adobe Cloud",
    particulars: "Adobe subscription software",
    out_amount: 60,
    in_amount: 0,
    category: "Outgoings",
    raw_row: [],
  };
  const projGrid = projectReconPeriodToGrid(typedPeriod, [typedItem]);
  assert.equal(projGrid[0][104], "Xero");
  assert.equal(projGrid[1][95], "TRUE");
  assert.equal(projGrid[2][8], 60);
  assert.equal(projGrid[2][16], "Outgoings");

  const learned = computeReconLearningMapFromItems({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    completedMonthKeys: ["2611"],
    reconciledItems: [typedItem, { ...typedItem, row_index: 4 }],
  });
  assert.ok(learned.some((r) => r.match_pattern === "adobe" && r.category === "Outgoings"));

  // Graceful pre-0041 fallback when 0041 tables/columns are dropped
  const origFrom = supabase.from.bind(supabase);
  const missingTables = new Set(["pulse_bank_recon_breakdowns", "pulse_pl_adjustments"]);
  supabase.from = (tbl) => {
    if (missingTables.has(tbl)) {
      const err = { code: "PGRST205", message: `Could not find the table '${tbl}' in the schema cache` };
      const errChain = {
        select: () => errChain,
        eq: () => errChain,
        in: () => errChain,
        order: () => errChain,
        range: async () => ({ data: null, error: err }),
        limit: async () => ({ data: null, error: err }),
        then: (resolve) => resolve({ data: null, error: err }),
      };
      return errChain;
    }
    return origFrom(tbl);
  };
  invalidateStage4SchemaStatusCache();
  const preStatus = await checkStage4SchemaStatus({ supabase, bypassCache: true });
  assert.equal(preStatus.reconNormalizedReady, false);
  await reconcileClientReconFromGrids(ctx, ["2611"], {
    recordsOverride: {
      "2611": { values_grid: reconGrid.slice(0, 10), row_count: 10, col_count: 106 },
    },
  });
  supabase.from = origFrom;
});

test("Cat42.5: Overflow contractors in DirComp, typed pulse_discrepancies, & triage entityMeta", async () => {
  clearCaches();
  const fixture = buildPureRelationalPhase9TenantFixture();
  const { supabase } = resetOfflineHarness({ supabaseSeed: fixture.tables });

  const clientId = fixture.clientId;
  const ctx = {
    clientId,
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    masterMode: "supabase",
    comparisonExecMode: "relational",
    inputsMode: "relational",
    jobsMode: "relational",
  };

  // Overflow contractor (`sheet_row_num: null`, `section: 'contractor'`) in entityInputs DirComp evaluation
  const overflowContractor = {
    id: makeSyntheticUuid(42050),
    section: "contractor",
    sheet_row_num: null,
    name: "Overflow Contractor",
    vat_applicable: "Yes",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 1,
    monthly_amounts: { "6": 800 },
    monthly_ym_amounts: { "2026-12": 800 },
    field_notes: {
      "ym:2026-12":
        "{App ID: OVF-1}{Amt: 800}{Description: Design}{Rec date: 15-Dec-26}{Pay date: 20-Dec-26}{Status: PAID}",
    },
  };
  const dirHdrCols = ["C0", "C1", "Desc", "Gross", "Net", "Vat", "Rec", "Pay", "Status", "AppID", "Source"];
  const dirDashListSeed = [[], []];
  for (let i = 0; i < dirHdrCols.length; i++) dirDashListSeed[1][204 + i] = dirHdrCols[i];
  const dirCompSeed = Array.from({ length: 5 }, () => []);
  for (let i = 0; i < dirHdrCols.length; i++) dirCompSeed[4][110 + i] = dirHdrCols[i];

  const dirEval = evaluateRelationalDirDomain({
    clientId,
    clientName: ctx.clientName,
    masterBundle: {
      config: { jnl_headers: [], inv_app_list_meta: { headerRows: [["", "", "", "", "", "Full"]] } },
      accountingDirectCosts: [],
    },
    dirDashListSeed,
    dirCompSeed,
    entityInputs: {
      preferEntityInputs: true,
      confirmedJobs: [],
      outgoingItems: [overflowContractor],
      contractorEntries: null,
      fyCalendar: { months: [{ ym: "2026-12", startSerial: 46357 }] },
      tenantKeyInfo: { accounting_tool: "Xero", direct_costs_mode: "Contractors", fy_start_date: "2026-11-01" },
    },
  });
  const matchedPulseRow = dirEval.flaggedRows.find(
    (r) => r.side === "pulse_vs_app" && String(r.pulse_snapshot?.appId || "").includes("OVF-1")
  );
  assert.ok(matchedPulseRow, "Overflow unpinned contractor should produce DirComp pulse_vs_app row");

  // Compute & persist discrepancies and verify typed entity_type & period_ym columns
  await computeAndPersistRelationalDiscrepancies(ctx, { domains: ["inv", "dir"], source: "db" });
  const persistedRows = supabase.__tables.get("pulse_discrepancies") || [];
  assert.ok(persistedRows.length >= 2);
  assert.ok(persistedRows.some((r) => r.side === "meta" && r.entity_type === "meta"));

  // Check buildOutgoingsLookupGridFromBundle_ includes unpinned contractor rows cleanly
  const outLookup = buildOutgoingsLookupGridFromBundle_({
    outgoingItems: [overflowContractor],
    contractorEntries: [],
    fyCalendar: { months: [{ ym: "2026-12", startSerial: 46357 }] },
  });
  assert.equal(outLookup.valuesGrid[12][0], "Overflow Contractor");
  assert.equal(outLookup.valuesGrid[12][6], 800);

  // Verify Triage readers preserve rowNumber/data/summary and attach entityMeta
  const expId = makeSyntheticUuid(42051);
  const jobId = makeSyntheticUuid(42052);
  const futureIso = new Date(Date.now() + 60_000).toISOString();
  if (!supabase.__tables.has("pulse_discrepancies")) supabase.__tables.set("pulse_discrepancies", []);
  const discTbl = supabase.__tables.get("pulse_discrepancies");
  for (const row of discTbl) {
    if (row.side === "meta") {
      row.computed_at = futureIso;
      row.updated_at = futureIso;
    }
  }
  discTbl.push(
    {
      id: makeSyntheticUuid(42059),
      client_id: clientId,
      client_name: ctx.clientName,
      domain: "crm",
      crm_mode: "Pipeline",
      side: "meta",
      row_index: 0,
      entity_key: "meta:crm:Pipeline",
      entity_type: "meta",
      is_flagged: false,
      discrepancy_flags: {},
      app_snapshot: { crmDiscrepancyCount: 1, persistedFlaggedCount: 1 },
      pulse_snapshot: {},
      action_payload: {},
      ignored: false,
      computed_at: futureIso,
      updated_at: futureIso,
    },
    {
      id: makeSyntheticUuid(42060),
      client_id: clientId,
      client_name: ctx.clientName,
      domain: "inv",
      crm_mode: "",
      side: "app_vs_pulse",
      row_index: 1,
      entity_key: "inv:ext-1",
      job_id: jobId,
      job_invoice_id: makeSyntheticUuid(42061),
      accounting_id: makeSyntheticUuid(42062),
      entity_type: "job_invoice",
      period_ym: "2026-11",
      is_flagged: true,
      discrepancy_flags: { missing: true },
      app_snapshot: { client: "Alpha", job: "Job A", gross: 1200, net: 1000, vat: 200, invNo: "INV-9", sentDate: "01/11/2026", status: "AUTHORISED" },
      pulse_snapshot: {},
      action_payload: {},
      ignored: false,
      computed_at: futureIso,
      updated_at: futureIso,
    },
    {
      id: makeSyntheticUuid(42070),
      client_id: clientId,
      client_name: ctx.clientName,
      domain: "dir",
      crm_mode: "",
      side: "app_vs_pulse",
      row_index: 1,
      entity_key: "dir:ext-1",
      job_id: jobId,
      job_expense_id: expId,
      entity_type: "job_expense",
      period_ym: "2026-11",
      is_flagged: true,
      discrepancy_flags: { missing: true },
      app_snapshot: { client: "Sup Co", job: "Contractor", gross: 600, net: 500, vat: 100, appId: "BILL-1", recDate: "05/11/2026", category: "Contractors", status: "PAID" },
      pulse_snapshot: {},
      action_payload: {},
      ignored: false,
      computed_at: futureIso,
      updated_at: futureIso,
    },
    {
      id: makeSyntheticUuid(42080),
      client_id: clientId,
      client_name: ctx.clientName,
      domain: "crm",
      crm_mode: "Pipeline",
      side: "app_vs_pulse",
      row_index: 1,
      entity_key: "crm:deal-1",
      crm_deal_id: makeSyntheticUuid(42081),
      entity_type: "crm_deal",
      period_ym: "2026-11",
      is_flagged: true,
      discrepancy_flags: { missingInDash: true },
      app_snapshot: { client: "Beta", job: "Pitch", projectCode: "P-9", revenue: 3000 },
      pulse_snapshot: {},
      action_payload: {},
      ignored: false,
      computed_at: futureIso,
      updated_at: futureIso,
    }
  );

  const [invAlerts, dirAlerts, crmAlerts] = await Promise.all([
    readInvCompAlerts(globalThis.__pulseOfflineSheets, fixture.masterSheetId),
    readDirCompAlerts(globalThis.__pulseOfflineSheets, fixture.masterSheetId),
    readCRMCompAlerts(globalThis.__pulseOfflineSheets, fixture.masterSheetId, "Pipeline", ["crmPipeDashDiscr"]),
  ]);

  const matchedInv = invAlerts.find((a) => a.entityMeta?.entityType === "job_invoice");
  assert.ok(matchedInv);
  assert.equal(matchedInv.rowNumber, 7);
  assert.equal(matchedInv.entityMeta.periodYm, "2026-11");

  const matchedDir = dirAlerts.find((a) => a.entityMeta?.entityType === "job_expense");
  assert.ok(matchedDir);
  assert.equal(matchedDir.rowNumber, 8);
  assert.equal(matchedDir.entityMeta.jobExpenseId, expId);

  const matchedCrm = crmAlerts.find((a) => a.entityMeta?.entityType === "crm_deal");
  assert.ok(matchedCrm);
  assert.equal(matchedCrm.rowNumber, 8);
  assert.equal(matchedCrm.entityMeta.domain, "crm");

  assert.equal(isMissingStage4SchemaError({ code: "PGRST205", message: "missing" }), true);
});
