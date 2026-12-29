import {
  resetOfflineHarness,
} from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
  setClientStage1ReadMode,
  VALID_STAGE1_READ_MODES,
} = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const {
  preloadClientRelationalJobsBundle,
  buildRelationalFormattedTabRowsFromBundle,
  parsePortalJobsFromFormattedRows,
} = await import("../../services/relationalJobsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const {
  buildPortalJobsDirectFromBundle,
  buildDirectCostsJobsDirectFromBundle,
  buildInvoiceJobsDirectFromBundle,
  buildAllClientJobsDirectFromBundle,
  buildRetainerJobsDirectFromBundle,
  loadAccountingCatalogDirect,
} = await import("../../services/relationalJobReadService.js");
const {
  evaluateRelationalMasterOutgoingsDirect,
  evaluateRelationalPLCompDirect,
  evaluateRelationalTimeCompDirect,
} = await import("../../services/relationalMasterPlTimeService.js");
const {
  evaluateOutgoingsMasterTab,
  compactGrid2D,
} = await import("../../services/utils/sheetPrimitives.js");
const { updateCellNoteDirect } = await import("../../services/relationalViewsService.js");
const { fetchInvoiceDetailsForClient } = await import("../../services/workspacesShared.js");
const { fetchExpenseDetailsForClient } = await import("../../services/expenseDetailsService.js");
const { loadConnectorContextState } = await import("../../services/nativeConnectorUtils.js");
const { buildDeepDiveData } = await import("../../services/deepDiveHelper.js");
const { computeJobVectors, computeCalcsRollups } = await import("../../services/calcEngine/jobVectors.js");
const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const {
  INSPECTABLE_RELATIONAL_TABLES,
  getInspectableRelationalCatalog,
  inspectRelationalDomain,
  inspectSheetBridgeDiagnostics,
  inspectExecutionLogsDirect,
} = await import("../../services/relationalAdminInspectorService.js");
const { parseSupabaseMigrationsSchema, RETIRED_TABLES } = await import(
  "../../scripts/lib/supabaseSchemaParser.mjs"
);

function makeStrictHarness(fixture, extraTables = {}) {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalMasterCache();
  const tables = {
    ...fixture.tables,
    ...extraTables,
  };
  return resetOfflineHarness({
    supabaseSeed: tables,
    supabaseOptions: {
      strictSchema: true,
    },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
}

test("S1.1 Direct typed job & retainer builders match legacy formatted parsers with zero blueprints", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const h = makeStrictHarness(fixture);
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  assert.equal(ctx.clientId, fixture.clientId);
  assert.ok(VALID_STAGE1_READ_MODES.has("pure_entity"));

  const bundle = await preloadClientRelationalJobsBundle(ctx, { includeConfirmed: true, includePipeline: true });
  assert.ok(bundle);

  const legacyConfRows = buildRelationalFormattedTabRowsFromBundle(bundle, "Confirmed", { useCalcsTab: true, maxColLimit: 265 }).rows;
  const legacyConfPortal = parsePortalJobsFromFormattedRows({
    rows: legacyConfRows,
    jobType: "Confirmed",
    relLookup: bundle.relLookup,
  });
  const directConfPortal = buildPortalJobsDirectFromBundle(bundle, "Confirmed");
  assert.deepEqual(directConfPortal, legacyConfPortal);

  const legacyPipeRows = buildRelationalFormattedTabRowsFromBundle(bundle, "Pipeline", { useCalcsTab: true, maxColLimit: 265 }).rows;
  const legacyPipePortal = parsePortalJobsFromFormattedRows({
    rows: legacyPipeRows,
    jobType: "Pipeline",
    relLookup: bundle.relLookup,
  });
  const directPipePortal = buildPortalJobsDirectFromBundle(bundle, "Pipeline");
  assert.deepEqual(directPipePortal, legacyPipePortal);

  const allRes = buildAllClientJobsDirectFromBundle(bundle, {
    tabName: "All",
    sbCtx: ctx,
    shared: { accountingTool: "Xero", crmTool: "None", directCostsMode: "Contractors" },
  });
  assert.equal(allRes.success, true);
  assert.ok(Array.isArray(allRes.jobs));

  const invJobsRes = buildInvoiceJobsDirectFromBundle(bundle, {
    showAll: true,
    sharedMeta: { accountingTool: "Xero", crmTool: "None", crmDrives: "NA" },
  });
  assert.equal(invJobsRes.success, true);

  const dcJobsRes = buildDirectCostsJobsDirectFromBundle(bundle, {
    showAll: true,
    sharedMeta: { directCostsMode: "Contractors" },
  });
  assert.equal(dcJobsRes.success, true);

  const retRes = buildRetainerJobsDirectFromBundle(bundle);
  assert.equal(retRes.success, true);

  // Zero queries to pulse_client_tab_blueprints or master_sheet_grids
  assert.equal(h.supabase.__opLog.filter((op) => op.table === "pulse_client_tab_blueprints").length, 0);
  assert.equal(h.supabase.__opLog.filter((op) => op.table === "master_sheet_grids").length, 0);
});

test("S1.2 UUID-first updateCellNoteDirect (including rowOffset > 0) and detail lookups", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const invId = makeSyntheticUuid(9101);
  const expId = makeSyntheticUuid(9102);
  const acctInvId = makeSyntheticUuid(9103);
  const acctDcId = makeSyntheticUuid(9104);

  const jobRow = fixture.tables.pulse_jobs.find((j) => j.tab_type === "confirmed");
  assert.ok(jobRow, "fixture needs at least one confirmed job");

  const extraTables = {
    clients: fixture.tables.clients.map((c) => ({
      ...c,
      metadata: { ...(c.metadata || {}), stage1_read_mode: "pure_entity" },
    })),
    accounting_invoices: [
      {
        id: acctInvId,
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        record_kind: "invoice",
        external_id: "xero-inv-9103",
        invoice_number: "INV-9103",
        contact_name: jobRow.customer_name,
        reference: jobRow.project_code,
        description: "Stage 1 retainer tranche",
        invoice_type: "ACCREC",
        issue_date: "2026-04-01",
        due_date: "2026-05-01",
        fully_paid_date: "",
        sent_to_contact: "Yes",
        status: "AUTHORISED",
        sub_total: 1000,
        tax_total: 200,
        total: 1200,
        amount_paid: 0,
        amount_due: 1200,
        currency_code: "GBP",
        currency_rate: 1,
        recharged_amount: 0,
        line_items: [{ description: "Consultancy", quantity: 1, unitAmount: 1000, lineAmount: 1000 }],
      },
    ],
    accounting_direct_costs: [
      {
        id: acctDcId,
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        external_id: "xero-dc-9104",
        cost_type: "contractor",
        supplier_name: "Acme Supplier",
        description: "Contractor sprint",
        account_code: "310",
        account_name: "Contractors",
        txn_date: "2026-04-05",
        due_date: "2026-05-05",
        paid_date: "",
        net_amount: 400,
        vat_amount: 0,
        gross_amount: 400,
        amount_paid: 0,
        amount_due: 400,
        status: "AUTHORISED",
        reference: "PO-9104",
        currency_code: "GBP",
        currency_rate: 1,
      },
    ],
    pulse_job_invoices: [
      ...(fixture.tables.pulse_job_invoices || []),
      {
        id: invId,
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        job_id: jobRow.id,
        accounting_invoice_id: acctInvId,
        slot_order: 9,
        row_offset: 1,
        slot_index: 0,
        amount: 1000,
        invoice_ref: "INV-9103",
        send_date: "2026-04-01",
        days_to_pay: 30,
        status: "Sent",
        of_which_recharged: 0,
        cost_month: "",
        is_placeholder: false,
        raw_cells: [1000, "INV-9103", "2026-04-01", 30, "Sent", "", ""],
        custom_formulas: {},
        cell_notes: {},
      },
    ],
    pulse_job_expenses: [
      ...(fixture.tables.pulse_job_expenses || []),
      {
        id: expId,
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        job_id: jobRow.id,
        accounting_direct_cost_id: acctDcId,
        slot_order: 9,
        row_offset: 1,
        slot_index: 0,
        description: "Contractor sprint",
        amount: 400,
        vat_applicable: "No",
        received_date: "2026-04-05",
        days_to_pay: 30,
        status: "Received",
        external_app_id: "xero-dc-9104",
        is_placeholder: false,
        raw_cells: ["Contractor sprint", 400, "No", "2026-04-05", 30, "Received", "xero-dc-9104"],
        custom_formulas: {},
        cell_notes: {},
      },
    ],
  };

  const h = makeStrictHarness(fixture, extraTables);

  // Invoice note by UUID without needing sheet row scan
  const noteInvRes = await updateCellNoteDirect({
    clientSheetId: fixture.clientSheetId,
    masterSheetId: fixture.masterSheetId,
    clientName: fixture.clientName,
    targetTab: "Confirmed",
    rowNum: (jobRow.sheet_row_num || 2) + 1,
    colIdx: 41,
    note: "Verified invoice note",
    invoiceUuid: invId,
    fieldIdx: 0,
  });
  assert.equal(noteInvRes.handled, true);
  const updatedInv = h.supabase.__getRows("pulse_job_invoices").find((r) => r.id === invId);
  assert.equal(updatedInv.cell_notes["0"], "Verified invoice note");

  // Child row job note (rowOffset = 1) saved onto pulse_jobs.cell_notes["1:0"]
  const noteChildJobRes = await updateCellNoteDirect({
    clientSheetId: fixture.clientSheetId,
    masterSheetId: fixture.masterSheetId,
    clientName: fixture.clientName,
    targetTab: "Confirmed",
    rowNum: (jobRow.sheet_row_num || 2) + 1,
    colIdx: 0,
    note: "Child period note",
    jobUuid: jobRow.id,
  });
  assert.equal(noteChildJobRes.handled, true);
  const updatedJob = h.supabase.__getRows("pulse_jobs").find((r) => r.id === jobRow.id);
  assert.equal(updatedJob.cell_notes["1:0"], "Child period note");

  // UUID-first invoice details lookup
  const invDetail = await fetchInvoiceDetailsForClient({
    sheets: null,
    clientSheetId: fixture.clientSheetId,
    masterSheetId: fixture.masterSheetId,
    clientName: fixture.clientName,
    invoiceUuid: invId,
  });
  assert.equal(invDetail.success, true);
  assert.equal(invDetail.foundInAccounting, true);
  assert.equal(invDetail.detail.invoiceNumber, "INV-9103");

  // UUID-first expense details lookup
  const expDetail = await fetchExpenseDetailsForClient({
    sheets: null,
    clientSheetId: fixture.clientSheetId,
    masterSheetId: fixture.masterSheetId,
    clientName: fixture.clientName,
    expenseUuid: expId,
    includeLive: false,
  });
  assert.equal(expDetail.success, true);
  assert.equal(expDetail.foundInAccounting, true);
  assert.equal(expDetail.detail.externalId, "xero-dc-9104");
});

test("S1.3 Pure relational PLComp, TimeComp & Master Outgoings match masterFormulaEngine verbatim", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const baseCfg = (fixture.tables.pulse_master_sync_configs && fixture.tables.pulse_master_sync_configs[0]) || {
    id: makeSyntheticUuid(9200),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
  };
  const kiGrid = Array.from({ length: 220 }, () => Array(60).fill(""));
  kiGrid[1][1] = "2026-04-01"; // B2
  kiGrid[21][1] = 7.5; // B22
  kiGrid[18][52] = "Sales"; // BA19 -> PLComp!B2
  kiGrid[58][52] = "Software"; // BA59 -> PLComp!B30

  const plMetaColsAtoE = Array.from({ length: 185 }, () => ["", "", "", "", ""]);
  plMetaColsAtoE[0] = ["Section", "Category", "", "", "Pulse Category"];
  plMetaColsAtoE[5][0] = "NICs"; // triggers 4-block staff
  plMetaColsAtoE[27][0] = "As-Is";
  plMetaColsAtoE[28][0] = "Fallback Literal";
  plMetaColsAtoE[80][0] = "Sales"; // !Ignore -> uses KeyInfo!BA mapping
  plMetaColsAtoE[97][0] = "Ignore";

  const tcHeaderRows = Array.from({ length: 11 }, () => []);
  tcHeaderRows[7][12] = "Billable hrs logged";

  const plHeaders = ["Account", "", "", "", "", "", "", "Apr-26", "May-26", "Jun-26", "Jul-26", "Aug-26", "Sep-26"];
  const plLines = [
    {
      id: makeSyntheticUuid(9201),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 2,
      month_date: "Apr-26",
      section: "Revenue",
      account_name: "Sales",
      basis: "accrual",
      net_amount: 1000,
      vat_amount: 0,
      monthly_amounts: ["", "", "", "", "", "", 1000, 1500, 0, 0, 0, 0],
      raw_row: ["Sales", "", "", "", "", "", "", 1000, 1500, "", "", "", ""],
    },
    {
      id: makeSyntheticUuid(9202),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 3,
      month_date: "Apr-26",
      section: "Overheads",
      account_name: "Software",
      basis: "accrual",
      net_amount: 200,
      vat_amount: 0,
      monthly_amounts: ["", "", "", "", "", "", 200, "", "", "", "", ""],
      raw_row: ["Software", "", "", "", "", "", "", 200, "", "", "", "", ""],
    },
    {
      id: makeSyntheticUuid(9203),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 4,
      month_date: "Apr-26",
      section: "Overheads",
      account_name: "Unmapped Fee",
      basis: "accrual",
      net_amount: 50,
      vat_amount: 0,
      monthly_amounts: ["", "", "", "", "", "", 50, "", "", "", "", ""],
      raw_row: ["Unmapped Fee", "", "", "", "", "", "", 50, "", "", "", "", ""],
    },
  ];

  const extraTables = {
    tenant_key_info: [
      {
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        normalized_key: "pure_rel_phase9_tenant",
        fy_start_date: "2026-04-01",
        hours_per_workday: 7.5,
        accounting_category_mappings: {
          cosStaffCosts: ["Sales"],
          otherCostOfSale: ["Software"],
        },
      },
    ],
    pulse_master_sync_configs: [
      {
        ...baseCfg,
        pl_headers: plHeaders,
        year0_pl_headers: ["Account"],
        pl_comp_meta: {
          rowCount: 185,
          headerRow: ["Section", "Category", "", "", "Pulse Category"],
          seedColsAtoE: plMetaColsAtoE,
          extraCells: [],
        },
        time_comp_controls: {
          rowCount: 65,
          headerRows: tcHeaderRows,
          extraRowsAfter62: [],
        },
      },
    ],
    accounting_pl_lines: plLines,
    time_entries_raw: [], // triggers #DIV/0! in C10 and blank A10
  };

  makeStrictHarness(fixture, extraTables);
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  // Direct PLComp check
  const plDirect = await evaluateRelationalPLCompDirect(ctx);
  assert.equal(plDirect.isFourBlockStaff, true);
  assert.equal(plDirect.usesKeyInfoBAMapping, true);
  assert.equal(plDirect.grid[1][5], 1000); // Sales Apr-26 F2
  assert.equal(plDirect.grid[29][5], 200); // Software Apr-26 F30
  assert.equal(plDirect.grid[29][19], 200); // Software T30
  assert.equal(plDirect.grid[88][4], "Account"); // E89 (PLFromApp!A1)
  assert.equal(plDirect.grid[89][4], "Unmapped Fee"); // E90

  // Compare TimeComp against masterFormulaEngine directly
  const tcDirect = await evaluateRelationalTimeCompDirect(ctx);
  assert.equal(tcDirect.c10Val, "#DIV/0! (Function DIVIDE parameter 2 cannot be zero.)");
  assert.equal(tcDirect.grid[9][2], "#DIV/0! (Function DIVIDE parameter 2 cannot be zero.)");

  // Compare Master Outgoings serial month headers
  const outDirect = await evaluateRelationalMasterOutgoingsDirect(ctx);
  assert.ok(Array.isArray(outDirect.grid));
  const legacyGrid = { KeyInfo: kiGrid, Outgoings: outDirect.grid.map((r) => [...r]) };
  evaluateOutgoingsMasterTab(legacyGrid);
  assert.deepEqual(outDirect.grid[0], compactGrid2D(legacyGrid.Outgoings)[0]);

  // Verify loadAccountingCatalogDirect executes with zero blueprints
  const catRes = await loadAccountingCatalogDirect({ sbCtx: ctx, itemType: "invoice", lookbackMonths: 3 });
  assert.equal(catRes.success, true);
});

test("S1.4 & S1.5 & S1.6 Connector guards, Stage 1 flag mutation, and Admin Inspector security/clamping", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const logId = makeSyntheticUuid(9301);
  const cfgSeed = (fixture.tables.pulse_master_sync_configs && fixture.tables.pulse_master_sync_configs[0]) || {
    id: makeSyntheticUuid(9300),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
  };
  const extraTables = {
    clients: fixture.tables.clients.map((c) => ({
      ...c,
      grid_storage_retired: true,
      metadata: { ...(c.metadata || {}), stage1_read_mode: "pure_entity" },
    })),
    pulse_master_sync_configs: [
      {
        ...cfgSeed,
        master_key_info_grid: [],
        data_chg_alert_grid: [],
        script_properties: {},
      },
    ],
    pulse_execution_logs: [
      {
        id: logId,
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        sort_seq: 1,
        executed_at: "2026-04-10T10:00:00Z",
        timestamp_display: "10-Apr-2026 10:00",
        function_name: "runNativeMasterSync",
        trigger_source: "cron",
        duration_text: "1.2s",
        status: "Completed",
        summary: "Test execution log entry",
        transcript: "OK",
      },
    ],
    pulse_sheet_bridge_layout_map: [],
    pulse_sheet_bridge_baselines: [
      {
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        drive_version: "2",
        note_bounds_version: 2,
        updated_at: "2026-04-10T10:00:00Z",
      },
    ],
  };

  const h = makeStrictHarness(fixture, extraTables);
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  assert.equal(ctx.stage1ReadMode, "pure_entity");

  // S1.4: loadConnectorContextState must NOT touch master_sheet_grids when pure_entity/gridStorageRetired
  await loadConnectorContextState(ctx);
  assert.equal(h.supabase.__opLog.filter((op) => op.table === "master_sheet_grids").length, 0);

  // S1.5: Inspector domain query with wildcards & limit clamped to 200
  const domRes = await inspectRelationalDomain({
    clientName: fixture.clientName,
    domainTable: "pulse_jobs",
    search: "100%_test,(bad)",
    limit: 9999,
    offset: -5,
    _deps: { ctx, supabase: h.supabase },
  });
  assert.equal(domRes.limit, 200);
  assert.equal(domRes.offset, 0);
  await assert.rejects(
    () => inspectRelationalDomain({ clientName: fixture.clientName, domainTable: "__proto__", _deps: { ctx, supabase: h.supabase } }),
    /Unsupported inspectable table/
  );

  // Bridge diagnostics
  const brRes = await inspectSheetBridgeDiagnostics({
    clientName: fixture.clientName,
    tabName: "Confirmed",
    _deps: {
      ctx,
      supabase: h.supabase,
      projectTab: async () => ({ source: "direct_sql", valuesGrid: [["Client"]], notesGrid: {} }),
    },
  });
  assert.equal(brRes.preview.ok, true);
  assert.equal(brRes.baseline.drive_version, "2");

  // Execution logs direct
  const logRes = await inspectExecutionLogsDirect({
    clientName: fixture.clientName,
    logSource: "execution",
    _deps: { ctx, supabase: h.supabase },
  });
  assert.equal(logRes.rows.length, 1);
  assert.equal(logRes.rows[0].function_name, "runNativeMasterSync");

  // S1.6: setClientStage1ReadMode validation & persistence
  await assert.rejects(() => setClientStage1ReadMode(fixture.clientName, "invalid_mode"), /Invalid stage1_read_mode/);
  const modeUpdate = await setClientStage1ReadMode(fixture.clientName, "shadow_entity", { supabase: h.supabase });
  assert.equal(modeUpdate.stage1ReadMode, "shadow_entity");
});

test("S1.7 Live computeJobVectors overrides stale extra_fields._calcs and populates missing _calcs with 0 deep-dive rounding drift", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  fixture.tables.tenant_key_info[0].fy_start_date = "1-Jan-2027";
  fixture.tables.tenant_key_info[0].date_adjustment_rules = {
    projectStartDate: "5-day adjust",
    projectEndDate: "10-day adjust",
    retainerDates: "10-day min",
    retainerDur: "Raw date rounding",
    moveCrmDatesIfPast: "Yes - to next month",
    noEndDateRetainerMonths: 18,
  };
  fixture.tables.clients[0].metadata.relational_jobs_state = {
    tabHeaders: {
      hasConfCalcs: true,
      hasPipeCalcs: true,
    },
  };

  // Job 1: Pipeline project whose dates changed to 1-Jul-27..29-Feb-28 while _calcs still holds stale 1-Mar-27..31-Oct-27 (serials 46447..46691)
  const stalePipeId = makeSyntheticUuid(9888);
  const newPipeId = makeSyntheticUuid(9889);
  fixture.tables.pulse_jobs = [
    {
      id: stalePipeId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "pipeline",
      sheet_row_num: 2,
      sort_order: 2,
      sheet_child_row_count: 0,
      customer_name: "University of Oxford",
      job_name: "Hearing Voices Fellowship",
      project_code: "HV-88",
      revenue: 55000,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "1-Jul-27",
      end_date: "29-Feb-28",
      likelihood_pct: 0.9,
      copied_to_confirmed: "No",
      raw_scalars: { 0: "University of Oxford", 1: "Hearing Voices Fellowship", 2: "HV-88", 32: 55000, 33: 0, 34: "Yes", 35: "Project", 37: 46569, 38: 46812, 39: 0.9, 107: "No" },
      extra_fields: {
        _calcs: {
          calcs: {
            0: { 146: 46447, 147: 46691, 148: 8, 149: 6875, 150: 6875, 258: 6187.5, 259: 6187.5 },
          },
        },
      },
      custom_formulas: {},
      cell_notes: {},
    },
    {
      // Job 2: Newly created Pipeline project with NO _calcs at all and start/end needing KeyInfo 5-day / 10-day adjustment
      // 28-Feb-27 with 5-day adjust -> shifts start to Mar 27; 5-May-27 with 10-day adjust -> shifts end to Apr 27 (2 months: Mar & Apr 27)
      id: newPipeId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "pipeline",
      sheet_row_num: 3,
      sort_order: 3,
      sheet_child_row_count: 0,
      customer_name: "Birmingham",
      job_name: "BRIGHT animation",
      project_code: "BR-91",
      revenue: 10000,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "28-Feb-27",
      end_date: "5-May-27",
      likelihood_pct: 0.2,
      copied_to_confirmed: "No",
      raw_scalars: { 0: "Birmingham", 1: "BRIGHT animation", 2: "BR-91", 32: 10000, 33: 0, 34: "Yes", 35: "Project", 37: 46446, 38: 46512, 39: 0.2, 107: "No" },
      extra_fields: {},
      custom_formulas: {},
      cell_notes: {},
    },
  ];
  fixture.tables.pulse_job_invoices = [];
  fixture.tables.pulse_job_expenses = [];
  fixture.tables.pulse_retainer_periods = [];

  makeStrictHarness(fixture);
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const bundle = await preloadClientRelationalJobsBundle(ctx, { includeConfirmed: true, includePipeline: true });
  assert.ok(bundle?.tenantKeyInfo?.date_adjustment_rules, "Bundle must carry tenant_key_info date rules");

  const directPipe = buildPortalJobsDirectFromBundle(bundle, "Pipeline");
  const legacyRows = buildRelationalFormattedTabRowsFromBundle(bundle, "Pipeline", { useCalcsTab: true, maxColLimit: 265 }).rows;
  const legacyPipe = parsePortalJobsFromFormattedRows({ rows: legacyRows, jobType: "Pipeline", relLookup: bundle.relLookup });
  assert.deepEqual(directPipe, legacyPipe, "Direct and formatted parsers must stay identical");

  const hv = directPipe.find((j) => j.jobName === "Hearing Voices Fellowship");
  assert.equal(hv.eqStartDate, "2027-07-01");
  assert.equal(hv.erEndDate, "2028-02-29");
  assert.equal(Number(hv.origBaseRev), 6187.5);

  const br = directPipe.find((j) => j.jobName === "BRIGHT animation");
  assert.equal(br.eqStartDate, "2027-03-01");
  assert.equal(br.erEndDate, "2027-04-30");
  assert.equal(Number(br.origBaseRev), 1000);

  // Verify 0 rounding adjustment against computeCalcsRollups across all 12 months of FY27 + FY28
  const fyCalendar = computeFyCalendar({ fyStartRaw: "1-Jan-2027", fyCount: 2 });
  const pipeVecs = computeJobVectors({
    jobs: fixture.tables.pulse_jobs,
    invoices: [],
    expenses: [],
    retainerPeriods: [],
    tenantKeyInfo: fixture.tables.tenant_key_info[0],
    tabType: "pipeline",
  });
  const rollups = computeCalcsRollups({
    confirmedVectors: [],
    pipelineVectors: pipeVecs,
    tenantKeyInfo: fixture.tables.tenant_key_info[0],
    fyCalendar,
  });

  const keyDataStub = { jobs: { all: directPipe, confirmed: [], pipeline: directPipe }, splitEnabled: false };
  for (let m = 0; m < rollups.length; m++) {
    const r = rollups[m];
    const dd = buildDeepDiveData({
      ddType: "pipeRev",
      periodLabel: fyCalendar.months[m].label,
      monthIndex: m % 12,
      yearIndex: Math.floor(m / 12) + 1,
      cellValue: r.pipeline_revenue,
      keyData: keyDataStub,
      isIncomeMode: false,
    });
    const rnd = (dd.items || []).find((it) => it.name === "Rounding adjustment");
    assert.equal(rnd, undefined, `Expected 0 Rounding adjustment in ${fyCalendar.months[m].label}, got ${rnd?.amount}`);
  }
});

test("S1.8 Complete Supabase database inspector covers all non-secret active tables with schema-verified columns & scope filtering", async () => {
  const { tables } = parseSupabaseMigrationsSchema();
  const SECRET_TABLES = new Set(["cron_secrets", "user_credentials", "password_reset_tokens"]);
  const activeNonSecretTables = [...tables.keys()]
    .filter((t) => !RETIRED_TABLES.has(t) && !SECRET_TABLES.has(t))
    .sort();

  const inspectorKeys = Object.keys(INSPECTABLE_RELATIONAL_TABLES).sort();
  assert.deepEqual(
    inspectorKeys,
    activeNonSecretTables,
    "INSPECTABLE_RELATIONAL_TABLES must cover every non-secret active Supabase table"
  );
  for (const secretTable of SECRET_TABLES) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(INSPECTABLE_RELATIONAL_TABLES, secretTable),
      false,
      `${secretTable} must never be exposed in the inspector`
    );
  }

  // Verify sensitive / wide JSONB columns are excluded and every listed column exists in migrations
  assert.equal(INSPECTABLE_RELATIONAL_TABLES.tenant_integrations.cols.includes("encrypted_payload"), false);
  assert.equal(INSPECTABLE_RELATIONAL_TABLES.pulse_calc_dag_states.cols.includes("domain_vectors"), false);
  assert.equal(INSPECTABLE_RELATIONAL_TABLES.pulse_calc_dag_states.cols.includes("statement_inputs"), false);
  assert.equal(INSPECTABLE_RELATIONAL_TABLES.pulse_sheet_bridge_baselines.cols.includes("tabs"), false);

  for (const [tableName, spec] of Object.entries(INSPECTABLE_RELATIONAL_TABLES)) {
    const schemaCols = tables.get(tableName);
    assert.ok(schemaCols, `Missing schema definition for ${tableName}`);
    const selectedCols = spec.cols.split(",").map((c) => c.trim()).filter(Boolean);
    assert.ok(selectedCols.length > 0, `${tableName} must list explicit columns`);
    for (const col of selectedCols) {
      assert.equal(schemaCols.has(col), true, `${tableName}.${col} not found in migrations`);
    }
    for (const ord of spec.orderBy || []) {
      assert.equal(schemaCols.has(ord.col), true, `${tableName} orderBy column ${ord.col} not found in migrations`);
    }
    for (const sCol of spec.searchCols || []) {
      assert.equal(schemaCols.has(sCol), true, `${tableName} searchCols column ${sCol} not found in migrations`);
    }
  }

  const catalog = getInspectableRelationalCatalog();
  assert.equal(catalog.length, activeNonSecretTables.length);

  // Scope & table-kind tests against strictSchema harness
  const fixture = buildPureRelationalPhase9TenantFixture();
  const secondClientId = makeSyntheticUuid(9902);
  const extraTables = {
    clients: [
      ...fixture.tables.clients,
      {
        id: secondClientId,
        client_name: "OTHER_CLIENT",
        normalized_key: "other_client",
        short_code: "OTH",
        service_type: "Managed",
        status: "live",
        client_sheet_id: "sb-client-other",
        master_sheet_id: "sb-master-other",
        recon_sheet_id: "sb-recon-other",
        client_sheet_url: "",
        client_script_id: "",
        drive_folder_id: "",
        reports_folder_id: "",
        version_in_use: "",
        metadata: {},
      },
    ],
    pulse_jobs: [
      ...fixture.tables.pulse_jobs,
      {
        id: makeSyntheticUuid(9903),
        client_id: secondClientId,
        client_name: "OTHER_CLIENT",
        tab_type: "confirmed",
        sort_order: 1,
        sheet_row_num: 3,
        sheet_child_row_count: 1,
        customer_name: "Other Customer",
        job_name: "Other Job",
        project_code: "OTH-1",
        revenue: 500,
        direct_costs: 0,
        recharged_expenses: 0,
        job_type: "Project",
        product_line: "",
        lead_source: "",
        start_date: "2026-04-01",
        end_date: "2026-04-30",
        likelihood_pct: 100,
        copied_to_confirmed: false,
        is_job_costing: false,
      },
    ],
    activity_logs: [
      {
        id: makeSyntheticUuid(9904),
        logged_at: "2026-04-10T10:00:00Z",
        source: "PMA",
        client_name: fixture.clientName,
        category: "SYSTEM",
        action: "TEST_ACTION",
        summary: "Test activity entry",
        details: {},
        user_email: "admin@example.com",
      },
      {
        id: makeSyntheticUuid(9905),
        logged_at: "2026-04-10T11:00:00Z",
        source: "PMA",
        client_name: "OTHER_CLIENT",
        category: "SYSTEM",
        action: "OTHER_ACTION",
        summary: "Other client entry",
        details: {},
        user_email: "admin@example.com",
      },
    ],
    system_config: [
      {
        key: "supabase_cron_clock",
        value: { enabled: true },
        description: "Cron clock config",
        updated_by: "Admin",
        updated_at: "2026-04-10T10:00:00Z",
      },
    ],
  };

  const h = makeStrictHarness(fixture, extraTables);
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  // (a) client_id table with scope: "all" returns both clients' rows
  const allJobsRes = await inspectRelationalDomain({
    clientName: fixture.clientName,
    domainTable: "pulse_jobs",
    scope: "all",
    _deps: { ctx, supabase: h.supabase },
  });
  assert.equal(allJobsRes.scope, "all");
  assert.equal(allJobsRes.rows.some((r) => r.client_id === secondClientId), true);

  // (b) client_self table (clients) with scope: "client" vs scope: "all"
  const oneClientRes = await inspectRelationalDomain({
    clientName: fixture.clientName,
    domainTable: "clients",
    scope: "client",
    _deps: { ctx, supabase: h.supabase },
  });
  assert.equal(oneClientRes.rows.length, 1);
  assert.equal(oneClientRes.rows[0].client_name, fixture.clientName);

  const allClientsRes = await inspectRelationalDomain({
    clientName: fixture.clientName,
    domainTable: "clients",
    scope: "all",
    _deps: { ctx, supabase: h.supabase },
  });
  assert.equal(allClientsRes.rows.length, 2);

  // (c) client_name table (activity_logs)
  const actRes = await inspectRelationalDomain({
    clientName: fixture.clientName,
    domainTable: "activity_logs",
    scope: "client",
    _deps: { ctx, supabase: h.supabase },
  });
  assert.equal(actRes.rows.length, 1);
  assert.equal(actRes.rows[0].action, "TEST_ACTION");

  // (d) global table (system_config) always runs as scope: "all"
  const sysRes = await inspectRelationalDomain({
    clientName: fixture.clientName,
    domainTable: "system_config",
    scope: "client",
    _deps: { ctx, supabase: h.supabase },
  });
  assert.equal(sysRes.scope, "all");
  assert.equal(sysRes.rows.length, 1);
  assert.equal(sysRes.rows[0].key, "supabase_cron_clock");
});
