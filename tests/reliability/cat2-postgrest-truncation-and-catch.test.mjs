import {
  resetOfflineHarness,
  createMockReqRes,
} from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  makeSyntheticUuid,
  makeClientRowRecord,
  makeConfirmedHeaders,
  makePopulatedJobRow,
  buildBloated5012TenantFixture,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateMasterEngineCache, resolveSupabaseSheetContext } = await import(
  "../../services/masterEngineService.js"
);
const { pushSupabaseClientToSheet, checkAndSyncClientSheetBridge } = await import("../../services/clientSheetBridgeService.js");
const {
  allocateSheetRowsAtomic,
  verifyDirectRelationalWriteParity,
} = await import("../../services/relationalWorkspaceService.js");
const {
  computeAndPersistRelationalDiscrepancies,
  loadRelationalDiscrepancies,
} = await import("../../services/relationalComparisonEngine.js");
const {
  reconcileClientRelationalJobsFromGrids,
  preloadClientRelationalJobsBundle,
} = await import("../../services/relationalJobsService.js");
const { getExternalSheetLinksMapForClient } = await import("../../services/externalSheetLinksService.js");
const { backfillPhase8Foundation } = await import("../../services/phase8BridgeLayoutService.js");
const { preloadClientRelationalProactiveBundle } = await import("../../services/relationalProactiveService.js");
const { handleGetInvoicesInbox } = await import("../../services/workspaces.js");

test("F2.1 (Guarded): checkAndSyncClientSheetBridge preserves _externalLinks protection past row 1,000 via paginated loadExternallyLinkedCellsByTab_", async () => {
  const clientName = "Client Cat2 F21";
  const clientId = makeSyntheticUuid(2101);
  const clientSheetId = "sheet-cat2-f21-client";
  const masterSheetId = "sheet-cat2-f21-master";

  // Seed 1,005 Confirmed pulse_jobs matching vals[2..1006] (rows 3..1007); row 1006 (index 1004, r0=1005) has _externalLinks on col 32 (AG)
  const pulseJobs = [];
  for (let i = 0; i < 1005; i++) {
    const rowNum = i + 3;
    const isLinkedTarget = i === 1003;
    pulseJobs.push({
      id: makeSyntheticUuid(21000 + i),
      client_id: clientId,
      client_name: clientName,
      tab_type: "confirmed",
      sheet_row_num: rowNum,
      sheet_child_row_count: 0,
      customer_name: `Cust ${i}`,
      job_name: `Job ${i}`,
      revenue: isLinkedTarget ? 9999 : 1000,
      status: "Confirmed",
      extra_fields: isLinkedTarget
        ? { _externalLinks: { revenue: { spreadsheetId: "ext-sheet-1", cell: "A1" } } }
        : {},
    });
  }

  // Confirmed blueprint has 1,007 rows, with row 1006 (r0=1005, i=1003) having revenue 9999 in Supabase
  const vals = [makeConfirmedHeaders(50), new Array(50).fill("")];
  const forms = [new Array(50).fill(""), new Array(50).fill("")];
  for (let r = 2; r <= 1006; r++) {
    const idx = r - 2;
    const p = makePopulatedJobRow(r + 1, {
      client: `Cust ${idx}`,
      jobName: `Job ${idx}`,
      revenue: idx === 1003 ? 9999 : 1000,
      colCount: 50,
    });
    vals.push(p.vals);
    forms.push(p.forms);
  }
  // Google Sheet has edited/stale value 5555 at row 1006 col AG (c0=32) while baseline & Supabase have 9999
  const sheetVals = vals.map((r) => [...r]);
  const sheetForms = forms.map((r) => [...r]);
  sheetVals[1005][32] = 5555;

  const { supabase, rawSheets } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { sheet_bridge_mode: "live" },
        }),
      ],
      pulse_jobs: pulseJobs,
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          row_count: vals.length,
          col_count: 50,
          base_values_grid: vals,
          formulas_blueprint: forms,
          notes_meta: {},
          blueprint_format_version: 2,
          updated_at: "2026-12-01T00:00:00.000Z",
        },
      ],
      pulse_sheet_bridge_baselines: [
        {
          client_id: clientId,
          client_name: clientName,
          drive_version: "1",
          note_bounds_version: 2,
          tabs: { Confirmed: { values: vals, notes: {} } },
        },
      ],
    },
    sheetsBooks: {
      [clientSheetId]: {
        tabs: {
          Confirmed: {
            sheetId: 1,
            values: sheetVals,
            formulas: sheetForms,
            rowCount: 1050,
            colCount: 50,
          },
        },
      },
    },
  });
  invalidateMasterEngineCache();

  await checkAndSyncClientSheetBridge(clientName, { direction: "both", force: true });

  // Paginated loadExternallyLinkedCellsByTab_ protected row 1006 col AG from inbound overwrite
  // and kept Supabase's external-link value 9999 (pushing 9999 back to Sheet)!
  const bpsAfter = supabase.__getRows("pulse_client_tab_blueprints");
  assert.equal(bpsAfter[0].base_values_grid[1005][32], 9999, "F2.1: Supabase external-link cell 9999 protected past row 1,000");
  const afterBook = rawSheets.__getBook(clientSheetId);
  const confirmedTab = afterBook.sheets.find((s) => s.properties.title === "Confirmed");
  assert.equal(
    confirmedTab.values[1005][32],
    9999,
    "F2.1: Paginated _externalLinks protection restored 9999 to Sheet past row 1,000"
  );
});

test("F2.2 (Guarded): allocateSheetRowsAtomic JS fallback paginates past row 1,000 and verifyDirectRelationalWriteParity catches duplicate coordinates past row 1,000", async () => {
  const fixture = buildBloated5012TenantFixture({
    clientName: "Client Cat2 F22",
    clientId: makeSyntheticUuid(2102),
    clientSheetId: "sheet-cat2-f22-client",
    masterSheetId: "sheet-cat2-f22-master",
  });

  // Add a duplicate Confirmed coordinate at row 1500 (past 1,000-row PostgREST cap)
  const dupJob = {
    ...fixture.tables.pulse_jobs[1498],
    id: makeSyntheticUuid(99999),
    tab_type: "confirmed",
    sheet_row_num: 1500,
  };
  const seededJobs = fixture.tables.pulse_jobs.map((j) => ({
    ...j,
    tab_type: String(j.tab_type || "").toLowerCase(),
  }));
  seededJobs.push(dupJob);

  resetOfflineHarness({
    supabaseSeed: {
      clients: [fixture.clientRow],
      pulse_jobs: seededJobs,
      pulse_client_tab_blueprints: fixture.tables.pulse_client_tab_blueprints,
      pulse_sheet_bridge_layout_map: fixture.tables.pulse_sheet_bridge_layout_map,
    },
  });
  invalidateMasterEngineCache();

  const ctx = await resolveSupabaseSheetContext({
    clientName: fixture.clientName,
    spreadsheetId: fixture.clientSheetId,
  });

  // Paginated JS fallback scans all 4,933 Confirmed rows and allocates row 4935 without colliding!
  const allocated = await allocateSheetRowsAtomic(ctx, "Confirmed", 1, 2, 5000);
  assert.equal(
    allocated[0],
    4935,
    "F2.2: Paginated JS fallback allocated row 4935 after all 4,933 occupied rows"
  );

  // Paginated verifyDirectRelationalWriteParity catches duplicate at row 1500
  const parity = await verifyDirectRelationalWriteParity({ clientName: fixture.clientName });
  const entry = parity.results.find((r) => r.clientName === fixture.clientName);
  assert.ok(entry);
  assert.ok(
    entry.issues.some((msg) => msg.includes("Duplicate job coordinate") && msg.includes("1500")),
    "F2.2: Paginated parity check detected duplicate job coordinate at row 1500"
  );
});

test("F2.3 (Guarded): loadDomainContextData_, handleGetInvoicesInbox, and getExternalSheetLinksMapForClient paginate past 1,000 rows", async () => {
  const clientName = "Client Cat2 F23";
  const clientId = makeSyntheticUuid(2103);
  const clientSheetId = "sheet-cat2-f23-client";
  const masterSheetId = "sheet-cat2-f23-master";

  const pulseJobs = [];
  for (let i = 0; i < 1005; i++) {
    const rowNum = i + 2;
    pulseJobs.push({
      id: makeSyntheticUuid(23000 + i),
      client_id: clientId,
      client_name: clientName,
      tab_type: "confirmed",
      sheet_row_num: rowNum,
      sheet_child_row_count: 0,
      customer_name: `Cust ${i}`,
      job_name: `Job ${i}`,
      revenue: 500,
      status: "Confirmed",
      extra_fields: { _externalLinks: { revenue: { spreadsheetId: `ext-${i}`, cell: "B2" } } },
    });
  }

  // Seed 1,005 accounting_invoices with raw_row so InvComp left side can also evaluate
  const invHeaders = ["Contact", "Inv No", "Date", "Due", "Total", "Net", "VAT", "Paid Date", "Status", "Sent", "Type"];
  const accountingInvoices = [];
  for (let i = 0; i < 1005; i++) {
    const invNo = `INV-${String(i + 1).padStart(4, "0")}`;
    // Make INV-1005 mismatch ConfCalcs amount (100 vs 500) or stay matched until row 1006
    accountingInvoices.push({
      id: makeSyntheticUuid(24000 + i),
      client_id: clientId,
      record_kind: "invoice",
      invoice_number: invNo,
      contact_name: `Cust ${i}`,
      total: 100,
      status: "AUTHORISED",
      sheet_row_num: i + 2,
      raw_row: [`Cust ${i}`, `Job ${i}`, 46023, 46053, 100, 100, 0, "", "AUTHORISED", true, "ACCREC"],
    });
  }

  // ConfCalcs grid with:
  // - Row 3 (r0=2, within first 1,000 pulse_jobs): MISSING-ROW3 (should preserve job_id)
  // - Row 1006 (r0=1005, past 1,000-row pulse_jobs cap): INV-1005 (amount 500 vs 100 / missing, job_id dropped to null!)
  const confCalcsVals = new Array(1006).fill(null).map(() => new Array(190).fill(""));
  confCalcsVals[0][0] = "Start month";
  confCalcsVals[0][1] = "End month";

  confCalcsVals[2][0] = "Cust 1";
  confCalcsVals[2][1] = "Job 1";
  confCalcsVals[2][41] = 500;
  confCalcsVals[2][42] = "MISSING-ROW3";
  confCalcsVals[2][43] = 46023;
  confCalcsVals[2][45] = "Sent";
  confCalcsVals[2][173] = 500;

  confCalcsVals[1005][0] = "Cust 1004";
  confCalcsVals[1005][1] = "Job 1004";
  confCalcsVals[1005][41] = 500;
  confCalcsVals[1005][42] = "INV-1005";
  confCalcsVals[1005][43] = 46023;
  confCalcsVals[1005][45] = "Sent";
  confCalcsVals[1005][173] = 500;

  const ki = Array.from({ length: 40 }, () => new Array(30).fill(""));
  ki[3][16] = "Xero"; // Q4
  ki[16][1] = 45658; // B17 tracker start date

  const dashRow1 = new Array(90).fill("");
  dashRow1[76] = "Client";
  dashRow1[77] = "Job name";
  dashRow1[78] = "Gross";
  dashRow1[79] = "Net";
  dashRow1[80] = "VAT";
  dashRow1[81] = "Inv No";
  dashRow1[82] = "Sent Date";
  dashRow1[83] = "Paid Date";
  dashRow1[84] = "Status";
  dashRow1[85] = "Seq";

  const invCompHeader4 = new Array(56).fill("");
  invCompHeader4[0] = "Client";
  invCompHeader4[1] = "Job name";
  invCompHeader4[2] = "Gross";
  invCompHeader4[5] = "Inv No";
  invCompHeader4[6] = "Sent Date";
  invCompHeader4[9] = "Status";
  invCompHeader4[45] = "Client";
  invCompHeader4[46] = "Job name";
  invCompHeader4[47] = "Gross";
  invCompHeader4[48] = "Net";
  invCompHeader4[49] = "VAT";
  invCompHeader4[50] = "Inv No";
  invCompHeader4[51] = "Sent Date";
  invCompHeader4[52] = "Paid Date";
  invCompHeader4[53] = "Status";
  invCompHeader4[54] = "Seq";

  const invAppHeader1 = ["Contact", "Job", "", "", "", "Inv No", "Date", "Due", "", "", "Type", "", "", "", "Paid Date", "Status", "Sent", "Total", "Net", "VAT"];
  const invAppHeader2 = new Array(85).fill("");
  invAppHeader2[72] = "Client";
  invAppHeader2[73] = "Job name";
  invAppHeader2[74] = "Gross";
  invAppHeader2[77] = "Inv No";
  invAppHeader2[78] = "Sent Date";
  invAppHeader2[81] = "Status";

  const { supabase, rawSheets } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: {
            comparison_exec_mode: "relational",
            master_read_mode: "relational",
            sheet_bridge_mode: "off",
          },
        }),
      ],
      pulse_jobs: pulseJobs,
      pulse_job_invoices: [
        {
          id: makeSyntheticUuid(25001),
          client_id: clientId,
          client_name: clientName,
          job_id: makeSyntheticUuid(23001),
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          amount: 500,
          of_which_recharged: 0,
          invoice_ref: "MISSING-ROW3",
          send_date: "01-Jan-26",
          days_to_pay: 30,
          status: "Sent",
          is_placeholder: false,
        },
        {
          id: makeSyntheticUuid(25002),
          client_id: clientId,
          client_name: clientName,
          job_id: makeSyntheticUuid(23000 + 1004),
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          amount: 500,
          of_which_recharged: 0,
          invoice_ref: "INV-1005",
          send_date: "01-Jan-26",
          days_to_pay: 30,
          status: "Sent",
          is_placeholder: false,
        },
      ],
      accounting_invoices: accountingInvoices,
      pulse_master_sync_configs: [
        {
          client_id: clientId,
          inv_headers: invHeaders,
          master_key_info_grid: ki,
          inv_app_list_meta: {
            headerRows: [["", "", "", "", "", "Full"], invAppHeader1, invAppHeader2],
            rowCount: 3,
            dashHeaderRows: [[], dashRow1],
            dashRowCount: 2,
          },
          inv_comp_controls: {
            headerRows: [
              [],
              ["All", "Sent date", "", "", true],
              [],
              [],
              invCompHeader4,
            ],
            rowCount: 5,
          },
        },
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "ConfCalcs",
          row_count: confCalcsVals.length,
          col_count: 190,
          base_values_grid: confCalcsVals,
          formulas_blueprint: [],
          notes_meta: {},
        },
      ],
      pulse_discrepancies: [],
    },
    sheetsBooks: {
      [masterSheetId]: {
        tabs: {
          KeyInfo: { values: ki },
        },
      },
    },
  });
  invalidateMasterEngineCache();

  // 1. getExternalSheetLinksMapForClient paginates all 1,005 linked rows
  const linksMap = await getExternalSheetLinksMapForClient(clientId);
  assert.equal(
    Object.keys(linksMap.byJobId).length,
    1005,
    "F2.3: getExternalSheetLinksMapForClient retrieved all 1,005 linked rows"
  );

  // 2. handleGetInvoicesInbox paginates all 1,005 accounting_invoices rows
  const { req, res } = createMockReqRes({
    body: { masterSheetId, clientName },
    sessionUser: { email: "admin@example.test", isAdmin: true, role: "Admin" },
  });
  await handleGetInvoicesInbox(req, res, rawSheets);
  assert.equal(res.statusCode, 200);
  const inboxRows = res.body?.inbox || res.body?.invoices || res.body?.data || [];
  assert.equal(
    inboxRows.length,
    1005,
    `F2.3: handleGetInvoicesInbox retrieved all 1,005 rows (got ${inboxRows.length})`
  );

  // 3. computeAndPersistRelationalDiscrepancies -> paginated loadDomainContextData_ preserves job_id for row 1006
  await computeAndPersistRelationalDiscrepancies(clientName, { domains: ["inv"], source: "db" });
  const discs = supabase.__getRows("pulse_discrepancies").filter((d) => d.side !== "meta");
  assert.ok(discs.length >= 2, `F2.3: Expected >=2 discrepancy rows emitted, got ${discs.length}`);
  const row3Disc = discs.find((d) => String(d.entity_key || "") === "MISSING-ROW3");
  assert.ok(row3Disc, "Expected row-3 discrepancy (MISSING-ROW3) to be emitted");
  assert.equal(
    row3Disc.job_id,
    makeSyntheticUuid(23001),
    "Row 3 (<1,000) retains its pulse_jobs job_id"
  );
  const row1006Disc = discs.find((d) => String(d.entity_key || "") === "INV-1005");
  assert.ok(row1006Disc, "Expected row-1006 discrepancy (INV-1005) to be emitted");
  assert.equal(
    row1006Disc.job_id,
    makeSyntheticUuid(23000 + 1004),
    "F2.3: Paginated loadDomainContextData_ preserved job_id past row 1,000"
  );
});

test("F2.4 (Guarded): reconcileClientRelationalJobsFromGrids aborts before deleting obsolete Pipeline job when pulse_notes update fails", async () => {
  const clientName = "Client Cat2 F24";
  const clientId = makeSyntheticUuid(2104);
  const clientSheetId = "sheet-cat2-f24-client";
  const oldPipeJobId = makeSyntheticUuid(24901);
  const noteId = makeSyntheticUuid(24902);

  // Previously Pipeline had PromoJob at row 2; now Confirmed has PromoJob at row 2 and Pipeline is empty
  const confirmedVals = [makeConfirmedHeaders(50), new Array(50).fill("")];
  const confPop = makePopulatedJobRow(3, {
    client: "Promo Client",
    jobName: "Promo Job",
    projectCode: "PRM-001",
    revenue: 4000,
    colCount: 50,
  });
  confirmedVals.push(confPop.vals);
  const pipelineVals = [makeConfirmedHeaders(50), new Array(50).fill("")];

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId: "sheet-cat2-f24-master",
          modes: { jobs_mode: "relational", jobs_read_mode: "relational", sheet_bridge_mode: "off" },
        }),
      ],
      pulse_jobs: [
        {
          id: oldPipeJobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "pipeline",
          sheet_row_num: 2,
          sheet_child_row_count: 0,
          customer_name: "Promo Client",
          job_name: "Promo Job",
          project_code: "PRM-001",
          revenue: 4000,
          status: "Pipeline",
          extra_fields: {},
        },
      ],
      pulse_notes: [
        {
          id: noteId,
          client_id: clientId,
          job_id: oldPipeJobId,
          tab_name: "Pipeline",
          note_text: "Critical pipeline note",
        },
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          row_count: confirmedVals.length,
          col_count: 50,
          base_values_grid: confirmedVals,
          formulas_blueprint: [],
          notes_meta: {},
        },
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Pipeline",
          row_count: pipelineVals.length,
          col_count: 50,
          base_values_grid: pipelineVals,
          formulas_blueprint: [],
          notes_meta: {},
        },
      ],
    },
  });
  invalidateMasterEngineCache();

  // Inject failure on pulse_notes.update during promoRemap
  supabase.__failNext({
    table: "pulse_notes",
    op: "update",
    error: "Simulated pulse_notes update failure",
  });

  await assert.rejects(
    () =>
      reconcileClientRelationalJobsFromGrids(clientName, ["Confirmed", "Pipeline"], {
        source: "db",
        throwOnError: true,
        preloadedGrids: {
          Confirmed: { values: confirmedVals },
          Pipeline: { values: pipelineVals },
        },
      }),
    /Failed remapping promoted Pipeline notes\/links before obsolete job deletion/
  );

  // Obsolete Pipeline job was NOT deleted because promoRemap aborted!
  const jobsAfter = supabase.__getRows("pulse_jobs");
  assert.equal(jobsAfter.some((j) => j.id === oldPipeJobId), true, "F2.4: Obsolete Pipeline job preserved when pulse_notes remap fails");

  // pulse_notes still points to intact oldPipeJobId (zero orphaned notes)
  const notesAfter = supabase.__getRows("pulse_notes");
  assert.equal(
    notesAfter[0].job_id,
    oldPipeJobId,
    "F2.4: pulse_notes remains valid pointing to intact Pipeline job_id"
  );
});

test("F2.5 (Guarded): backfillPhase8Foundation paginates pulse_retainer_periods with orderCol='id' and preloadClientRelationalProactiveBundle paginates >1,000 employees/outgoings", async () => {
  const clientName = "Client Cat2 F25";
  const clientId = makeSyntheticUuid(2105);
  const clientSheetId = "sheet-cat2-f25-client";

  const employees = [];
  const outgoingItems = [];
  for (let i = 0; i < 1005; i++) {
    employees.push({
      id: makeSyntheticUuid(25000 + i),
      client_id: clientId,
      client_name: clientName,
      employee_name: `Employee ${i + 1}`,
      sheet_row_num: i + 4,
    });
    outgoingItems.push({
      id: makeSyntheticUuid(26000 + i),
      client_id: clientId,
      client_name: clientName,
      section: "overheads",
      name: `Expense ${i + 1}`,
      sheet_row_num: i === 1004 ? 105 : i + 1000,
    });
  }

  const retainerPeriods = [];
  for (let i = 0; i < 1005; i++) {
    retainerPeriods.push({
      id: makeSyntheticUuid(28000 + i),
      client_id: clientId,
      job_id: makeSyntheticUuid(27001),
      period_index: 100 + i,
    });
  }

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId: "sheet-cat2-f25-master",
          modes: { inputs_read_mode: "relational", sheet_bridge_mode: "off" },
        }),
      ],
      pulse_employees: employees,
      pulse_outgoing_items: outgoingItems,
      pulse_jobs: [
        {
          id: makeSyntheticUuid(27001),
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 2,
          sheet_child_row_count: 0,
          customer_name: "Retainer Client",
          job_name: "Retainer Job",
          job_type: "Project",
          revenue: 1000,
          status: "Confirmed",
          extra_fields: {},
        },
      ],
      pulse_retainer_series: [],
      pulse_retainer_periods: retainerPeriods,
      pulse_sheet_bridge_layout_map: [],
      pulse_client_tab_blueprints: [],
    },
  });
  invalidateMasterEngineCache();

  // 1. preloadClientRelationalProactiveBundle paginates pulse_employees & pulse_outgoing_items past 1,000 rows
  const proactiveBundle = await preloadClientRelationalProactiveBundle(clientName, {
    includeMasterMeta: false,
    includeJobs: false,
    includeInputs: true,
    includeFinancials: true,
    includeInvoices: false,
    includePl: false,
  });
  const empSelectOps = supabase.__opLog.filter((op) => op.table === "pulse_employees" && op.op === "select");
  const outgSelectOps = supabase.__opLog.filter((op) => op.table === "pulse_outgoing_items" && op.op === "select");
  assert.ok(
    empSelectOps.some((op) => op.hasRange && op.rangeFrom === 0 && op.rangeTo === 999) &&
      empSelectOps.some((op) => op.hasRange && op.rangeFrom >= 1000),
    "F2.5: pulse_employees paginated past 1,000 rows via fetchAllPages_"
  );
  assert.ok(
    outgSelectOps.some((op) => op.hasRange && op.rangeFrom === 0 && op.rangeTo === 999) &&
      outgSelectOps.some((op) => op.hasRange && op.rangeFrom >= 1000),
    "F2.5: pulse_outgoing_items paginated past 1,000 rows via fetchAllPages_"
  );
  assert.equal(
    proactiveBundle.outgoingsData?.[104]?.values?.[0]?.formattedValue,
    "Expense 1005",
    "F2.5: Outgoing item at index 1004 (beyond 1,000-row page boundary) hydrated into outgoingsData"
  );

  // 2. backfillPhase8Foundation with dryRun: false executes orderCol="id" .range() loop on >1,000 pulse_retainer_periods
  const backfillRes = await backfillPhase8Foundation({ clientName, dryRun: false });
  assert.equal(backfillRes.errorCount, 0, "backfillPhase8Foundation(dryRun: false) completed with zero errors");
  const periodSelectOps = supabase.__opLog.filter(
    (op) => op.table === "pulse_retainer_periods" && op.op === "select" && op.hasRange
  );
  assert.ok(
    periodSelectOps.some((op) => op.rangeFrom === 0 && op.rangeTo === 999),
    "F2.5: backfillPhase8Foundation queried page 0 (0..999) of pulse_retainer_periods"
  );
  assert.ok(
    periodSelectOps.some((op) => op.rangeFrom >= 1000),
    "F2.5: backfillPhase8Foundation executed multi-page orderCol='id' .range() pagination past row 1,000"
  );
  assert.equal(
    supabase.__getRows("pulse_retainer_periods").length,
    0,
    "F2.5: All 1,005 stale pulse_retainer_periods rows were fetched across pages and deleted"
  );
});

test("Invariant (Cat 2): paginated loadRelationalDiscrepancies and loadClientRelationalJobs retrieve all >1,000 (up to 5,012) rows", async () => {
  const fixture = buildBloated5012TenantFixture({
    clientName: "Client Cat2 Inv",
    clientId: makeSyntheticUuid(2106),
    clientSheetId: "sheet-cat2-inv-client",
    masterSheetId: "sheet-cat2-inv-master",
  });

  // Seed 2,350 pulse_discrepancies rows + 1 meta row
  const discrepancies = [
    {
      id: makeSyntheticUuid(70000),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      domain: "inv",
      crm_mode: "",
      side: "meta",
      row_index: 0,
      entity_key: "meta",
      is_flagged: false,
      discrepancy_flags: {},
      app_snapshot: {},
      pulse_snapshot: {},
      action_payload: {},
      ignored: false,
      computed_at: "2026-12-01T00:00:00.000Z",
    },
  ];
  for (let i = 0; i < 2350; i++) {
    discrepancies.push({
      id: makeSyntheticUuid(70001 + i),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      domain: "inv",
      crm_mode: "",
      side: "app",
      row_index: i + 1,
      entity_key: `INV-${i + 1}`,
      is_flagged: true,
      discrepancy_flags: { missing: true },
      app_snapshot: {},
      pulse_snapshot: {},
      action_payload: {},
      ignored: false,
      computed_at: "2026-12-01T00:00:00.000Z",
    });
  }

  resetOfflineHarness({
    supabaseSeed: {
      clients: [fixture.clientRow],
      pulse_jobs: fixture.tables.pulse_jobs,
      pulse_discrepancies: discrepancies,
    },
  });
  invalidateMasterEngineCache();

  const ctx = await resolveSupabaseSheetContext({
    clientName: fixture.clientName,
    spreadsheetId: fixture.clientSheetId,
  });

  const loadedDisc = await loadRelationalDiscrepancies(ctx, {
    domain: "inv",
    onlyFlagged: true,
    bypassCache: true,
  });
  assert.equal(loadedDisc.rows.length, 2350, "Paginated loadRelationalDiscrepancies must retrieve all 2,350 rows");

  const loadedJobs = await preloadClientRelationalJobsBundle(ctx);
  assert.equal(loadedJobs.jobsByTab.Confirmed.length, 4933, "Paginated preloadClientRelationalJobsBundle must retrieve all 4,933 Confirmed rows");
  assert.equal(loadedJobs.jobsByTab.Pipeline.length, 79, "Paginated preloadClientRelationalJobsBundle must retrieve all 79 Pipeline rows");
  assert.equal(loadedJobs.jobsByTab.Confirmed.length + loadedJobs.jobsByTab.Pipeline.length, 5012);
});
