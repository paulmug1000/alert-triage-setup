import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  makeSyntheticUuid,
  makeClientRowRecord,
  makeConfirmedHeaders,
  buildBloated5012TenantFixture,
  buildRefValueErrorTenantFixture,
  buildFormulaWipeZoneFixture,
  buildVirtualSupabaseOnlyTenantFixture,
} from "./fixtures/format-v2-snapshots.mjs";

const {
  expandClientTabFromStorage_,
  invalidateMasterEngineCache,
  resolveSupabaseSheetContext,
} = await import("../../services/masterEngineService.js");
const {
  saveNativeClientTabBlueprint,
  loadNativeClientTabRecordsBatch,
  invalidateClientNativeCalcCache,
} = await import("../../services/nativeClientCalcService.js");
const {
  hydrateDerivedClientTabsOnDemand,
  evaluateIncrementalFinancialCore,
  stripRedundantBlueprintBaseValues_,
} = await import("../../services/relationalCalcService.js");
const { evaluateRelationalInvDomain, computeAndPersistRelationalDiscrepancies } = await import("../../services/relationalComparisonEngine.js");
const {
  MASTER_COMP_TYPE_BY_TAB,
  evaluateNativeMasterComparisonsInMemory,
  computeAndPersistNativeMasterComparisons,
  loadPersistedOrEvaluateMasterComparisonTab,
  invalidateClientNativeMasterCompCache,
} = await import("../../services/nativeMasterComparisonService.js");
const { recalculateClientGrids } = await import("../../services/gasRuntime/clientFormulaEngine.js");
const { evaluateInvDashList } = await import("../../services/gasRuntime/masterFormulaEngine.js");
const { computePullOutgoingsNotesGrid_ } = await import("../../services/nativeOutgoingsSyncService.js");
const {
  parseOutgNotesTabToContractorEntries,
  projectContractorEntriesToOutgNotesGrid,
  parseCashTabToAdjustments,
  projectCashAdjustmentsToGrid,
} = await import("../../services/relationalInputsService.js");
const {
  computeReconLearningMapFromItems,
} = await import("../../services/relationalReconService.js");
const {
  computeRelationalOutgoingsTabDelta_,
  syncOutgNotesFromOutgoingsDirectSQL_,
  syncOutgoingsContractorEntriesForCells_,
} = await import("../../services/relationalAutomatorCore.js");

test("F4.1 (Guarded): hydrateDerivedClientTabsOnDemand checks closureSet instead of fullCoreSet, preserving cross-tab refs outside closure", async () => {
  const clientName = "Client Cat4 F41";
  const clientId = makeSyntheticUuid(4101);
  const clientSheetId = "sheet-cat4-f41-client";

  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId: "sheet-cat4-f41-master",
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });

  // Monthly references Calcs!A1 (a CORE tab NOT in Monthly's hydration closure!)
  // Because hydrateDerivedClientTabsOnDemand checks fullCoreSet instead of closureSet,
  // Calcs is treated as "present", cached value 4200 is wiped to "", and Monthly!A1 collapses!
  const hydrated = await hydrateDerivedClientTabsOnDemand(ctx, ["Monthly"], {
    source: "in_memory",
    rawRecordsOverride: {
      Confirmed: { values_grid: [["Client", "Job"], ["", ""]], formulas_grid: [["", ""], ["", ""]], notes_grid: {} },
      Pipeline: { values_grid: [["Client", "Job"], ["", ""]], formulas_grid: [["", ""], ["", ""]], notes_grid: {} },
      OutgNotes: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
      ConfCalcs: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
      PipeCalcs: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
      Monthly: {
        values_grid: [[4200]],
        formulas_grid: [["=Calcs!A1"]],
        notes_grid: {},
      },
    },
  });

  // Because hydrateDerivedClientTabsOnDemand checks closureSet, =Calcs!A1 (outside Monthly's closure)
  // preserves its cached value 4200 instead of wiping it!
  const monthlyVal = hydrated.Monthly?.values_grid?.[0]?.[0];
  assert.equal(
    monthlyVal,
    4200,
    `F4.1: Monthly!A1 cached value 4200 preserved because Calcs is outside closureSet (got ${monthlyVal})`
  );

  // Contrast: evaluateIncrementalFinancialCore explicitly preserves/evaluates with preloadedRecordsByTab including Calcs
  const coreEval = await evaluateIncrementalFinancialCore(ctx, ["Calcs"], {
    source: "in_memory",
    preloadedRecordsByTab: {
      Calcs: { values_grid: [[4200]], formulas_grid: [[4200]], notes_grid: {} },
      Monthly: { values_grid: [[""]], formulas_grid: [["=Calcs!A1"]], notes_grid: {} },
      Confirmed: { values_grid: [["Client", "Job"]], formulas_grid: [["", ""]], notes_grid: {} },
      Pipeline: { values_grid: [["Client", "Job"]], formulas_grid: [["", ""]], notes_grid: {} },
      Outgoings: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
      OutgNotes: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
      Salaries: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
      NBtoFind: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
      Budget: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
      Cash: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
      KeyInfo: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
      Performance: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
      Dashboard: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
      Year0Data: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
      VAT: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
      ErrorCheck: { values_grid: [["No"], ["No"], ["No"], ["No"]], formulas_grid: [[""], [""], [""], [""]], notes_grid: {} },
      ConfCalcs: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
      PipeCalcs: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
    },
  });
  assert.equal(coreEval.grids.Monthly.values[0][0], 4200, "Full core evaluation resolves =Calcs!A1 to 4200");
});

test("F4.2 (Guarded): saveNativeClientTabBlueprint preserves formulas_blueprint & notes_meta on static formulasGrid, <5 user notes, memoryOnly, and throws on DB read error", async () => {
  const clientName = "Client Cat4 F42";
  const clientId = makeSyntheticUuid(4102);
  const clientSheetId = "sheet-cat4-f42-client";

  const existingNotes = {
    "2:1": "Note 1",
    "3:1": "Note 2",
    "4:1": "Note 3",
  };
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId: "sheet-cat4-f42-master",
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          row_count: 5,
          col_count: 3,
          base_values_grid: [["H1", "H2", "H3"], ["", "", ""], ["A", 10, 10]],
          formulas_blueprint: [["", "", ""], ["", "", ""], ["", "", "=B3"]],
          notes_meta: existingNotes,
          blueprint_format_version: 2,
          updated_at: "2026-12-01T00:00:00.000Z",
        },
      ],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });

  // 1. Static non-empty formulasGrid preserves =B3 AND preserves <5 existing user notes (3 notes)
  const resStatic = await saveNativeClientTabBlueprint(
    ctx,
    "Confirmed",
    [["H1", "H2", "H3"], ["", "", ""], ["A", 10, 10]],
    [["H1", "H2", "H3"], ["", "", ""], ["A", 10, 10]], // static non-empty formulasGrid
    {}
  );
  assert.equal(
    JSON.stringify(resStatic.formulas_blueprint).includes("=B3"),
    true,
    "F4.2: Static non-empty formulasGrid preserved =B3 formula"
  );
  assert.equal(resStatic.notes_meta["2:1"], "Note 1", "F4.2: <5 existing user notes (3) preserved on empty-notes save");

  // 2. Restore formula + 5 notes, then inject DB read error on pulse_client_tab_blueprints.select
  invalidateClientNativeCalcCache();
  supabase.__setRows("pulse_client_tab_blueprints", [
    {
      client_id: clientId,
      client_name: clientName,
      tab_name: "Confirmed",
      row_count: 5,
      col_count: 3,
      base_values_grid: [["H1", "H2", "H3"], ["", "", ""], ["A", 10, 10]],
      formulas_blueprint: [["", "", ""], ["", "", ""], ["", "", "=B3"]],
      notes_meta: { "2:1": "N1", "2:2": "N2", "3:1": "N3", "3:2": "N4", "4:1": "N5" },
      blueprint_format_version: 2,
      updated_at: "2026-12-01T00:00:00.000Z",
    },
  ]);

  supabase.__failNext({
    table: "pulse_client_tab_blueprints",
    op: "select",
    error: "Simulated transient DB read failure",
  });
  await assert.rejects(
    () =>
      saveNativeClientTabBlueprint(
        ctx,
        "Confirmed",
        [["H1", "H2", "H3"], ["", "", ""], ["A", 10, 10]],
        null,
        null,
        { valuesOnly: true }
      ),
    /pulse_client_tab_blueprints read failed before save/
  );

  // 3. options.memoryOnly still preserves cached formulas_blueprint
  await saveNativeClientTabBlueprint(
    ctx,
    "Confirmed",
    [["H1", "H2", "H3"], ["", "", ""], ["A", 10, 10]],
    null,
    null,
    { valuesOnly: true }
  );
  const resMemOnly = await saveNativeClientTabBlueprint(
    ctx,
    "Confirmed",
    [["H1", "H2", "H3"], ["", "", ""], ["A", 99, 99]],
    null,
    {},
    { memoryOnly: true }
  );
  assert.equal(
    JSON.stringify(resMemOnly.formulas_blueprint).includes("=B3"),
    true,
    "F4.2: options.memoryOnly preserved cached =B3 formula"
  );
});

test("F4.3 (Guarded): computeAndPersistRelationalDiscrepancies & evaluateNativeMasterComparisonsInMemory abort on collapsed or #REF! ConfCalcs", async () => {
  const clientId = makeSyntheticUuid(4103);
  const clientName = "Client Cat4 F43";

  // Master has 2 invoices on accounting_invoices, KeyInfo has start date & Xero configured
  const ki = Array.from({ length: 30 }, () => new Array(30).fill(""));
  ki[3][16] = "Xero"; // Q4
  ki[16][1] = 45658; // B17 tracker start date
  const masterBundle = {
    config: { master_key_info_grid: ki },
    invoices: [
      { id: "inv-1", external_id: "x1", invoice_number: "INV-001", contact_name: "Alpha", total: 1000, date_serial: 46023, status: "AUTHORISED", raw_row: ["Alpha", "INV-001", 46023, "", 1000] },
      { id: "inv-2", external_id: "x2", invoice_number: "INV-002", contact_name: "Beta", total: 2000, date_serial: 46024, status: "AUTHORISED", raw_row: ["Beta", "INV-002", 46024, "", 2000] },
    ],
  };

  // 1. Guarded loadDomainContextData_ (via computeAndPersistRelationalDiscrepancies) aborts on empty or #REF! ConfCalcs when Confirmed jobs exist
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId: "sheet-cat4-f43-client",
          masterSheetId: "sheet-cat4-f43-master",
          modes: { comparison_exec_mode: "relational", sheet_bridge_mode: "off" },
        }),
      ],
      pulse_jobs: [
        {
          id: makeSyntheticUuid(41301),
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 3,
          customer_name: "Alpha",
          job_name: "Alpha Job",
          status: "Confirmed",
        },
      ],
      pulse_master_sync_configs: [{ client_id: clientId, master_key_info_grid: ki }],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "ConfCalcs",
          row_count: 1,
          col_count: 1,
          base_values_grid: [["#REF! (Array result was not expanded because it would overwrite data in A2.)"]],
          formulas_blueprint: [[""]],
          notes_meta: {},
        },
      ],
      pulse_discrepancies: [],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();
  invalidateClientNativeMasterCompCache();

  await assert.rejects(
    () => computeAndPersistRelationalDiscrepancies(clientName, { domains: ["inv"], source: "db" }),
    /Collapsed\/unhydrated ConfCalcs/
  );
  assert.equal(
    supabase.__getRows("pulse_discrepancies").length,
    0,
    "F4.3: Aborted discrepancy run did NOT persist false missing rows when ConfCalcs had #REF!"
  );

  // 2. Guarded evaluateNativeMasterComparisonsInMemory aborts on #REF! ConfCalcs when useDb=true
  const ctxF43 = await resolveSupabaseSheetContext({ clientName, spreadsheetId: "sheet-cat4-f43-client" });
  await assert.rejects(
    () =>
      evaluateNativeMasterComparisonsInMemory(ctxF43, {
        source: "db",
        domains: ["inv"],
        masterBundleOverride: masterBundle,
        clientCalcsMapOverride: {
          ConfCalcs: {
            values_grid: [["#REF! (Array result was not expanded because it would overwrite data in A2.)"]],
          },
        },
        contextGridsOverride: { KeyInfo: ki },
      }),
    /Collapsed\/blocked ConfCalcs!A1/
  );

  // 3. Direct pure helper invariants (if called directly without loader guard)
  const invEmpty = evaluateRelationalInvDomain({
    clientId,
    clientName,
    masterBundle,
    confCalcsGrid: [],
    keyInfoGrid: ki,
  });
  assert.equal(invEmpty.meta.app_snapshot.confirmedInvoicesScanned, 0, "F4.3: Pure helper on empty ConfCalcs scans 0 invoices");

  const grids = {
    ConfCalcs: [],
    InvDashList: [[""], [""]],
  };
  evaluateInvDashList(grids);
  assert.ok(grids.InvDashList.length <= 2, "F4.3: evaluateInvDashList emits 0 data rows when ConfCalcs is unhydrated");
});

test("F4.4 (Guarded): computeAndPersistNativeMasterComparisons preserves untouchedCompTypes computed_at and loadPersistedOrEvaluateMasterComparisonTab detects Salaries/Budget edits", async () => {
  const clientName = "Client Cat4 F44";
  const clientId = makeSyntheticUuid(4104);
  const clientSheetId = "sheet-cat4-f44-client";
  const masterSheetId = "sheet-cat4-f44-master";

  const oldIso = "2026-11-01T00:00:00.000Z";
  const newerSalariesIso = "2026-11-15T00:00:00.000Z";

  const makeAllCompRows = () =>
    Object.values(MASTER_COMP_TYPE_BY_TAB).map((comparison_type) => ({
      client_id: clientId,
      client_name: clientName,
      comparison_type,
      rows_grid: [[`OLD_${comparison_type}`]],
      computed_at: oldIso,
    }));

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { comparison_exec_mode: "grid_virtual", sheet_bridge_mode: "off" },
        }),
      ],
      pulse_master_comparisons: makeAllCompRows(),
      pulse_master_sync_configs: [{ client_id: clientId, master_key_info_grid: [], updated_at: "2026-10-01T00:00:00.000Z" }],
      pulse_recon_configs: [{ client_id: clientId, updated_at: "2026-10-01T00:00:00.000Z" }],
      pulse_client_tab_blueprints: [
        { client_id: clientId, client_name: clientName, tab_name: "Confirmed", updated_at: "2026-10-01T00:00:00.000Z", row_count: 2, col_count: 2, base_values_grid: [], formulas_blueprint: [], notes_meta: {} },
        { client_id: clientId, client_name: clientName, tab_name: "Salaries", updated_at: newerSalariesIso, row_count: 2, col_count: 2, base_values_grid: [], formulas_blueprint: [], notes_meta: {} },
      ],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();
  invalidateClientNativeMasterCompCache();

  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });
  ctx.comparisonExecMode = "grid_virtual";

  // 1. Salaries updated AFTER oldIso, so loadPersistedOrEvaluateMasterComparisonTab rejects stale PLComp and re-evaluates
  const loadedPl = await loadPersistedOrEvaluateMasterComparisonTab(ctx, "PLComp");
  assert.notDeepEqual(
    loadedPl,
    [["OLD_pl_comp"]],
    "F4.4: loadPersistedOrEvaluateMasterComparisonTab detected newer Salaries updated_at instead of serving stale PLComp"
  );

  // 1b. Subsequent PLComp read after cache clear serves persisted PLComp (no infinite recompute due to stale untouched inv_comp)
  const upsertCountBefore = supabase.__opLog.filter((op) => op.table === "pulse_master_comparisons" && op.op === "upsert").length;
  invalidateClientNativeMasterCompCache();
  const reloadedPl = await loadPersistedOrEvaluateMasterComparisonTab(ctx, "PLComp");
  const upsertCountAfter = supabase.__opLog.filter((op) => op.table === "pulse_master_comparisons" && op.op === "upsert").length;
  assert.deepEqual(reloadedPl, loadedPl, "F4.4: Reloaded PLComp matches freshly persisted PLComp");
  assert.equal(upsertCountAfter, upsertCountBefore, "F4.4: Scoped PLComp freshness check did not redundantly recompute due to older untouched inv_comp");

  // 2. Scoped computeAndPersistNativeMasterComparisons(["pl"]) preserves computed_at on untouchedCompTypes (inv/dir/crm/time)
  const midRows = supabase.__getRows("pulse_master_comparisons");
  const invBeforeScoped = midRows.find((r) => r.comparison_type === "inv_comp")?.computed_at;
  invalidateClientNativeMasterCompCache();
  await computeAndPersistNativeMasterComparisons(ctx, { domains: ["pl"], source: "in_memory" });
  const afterRows = supabase.__getRows("pulse_master_comparisons");
  const invCompRow = afterRows.find((r) => r.comparison_type === "inv_comp");
  assert.equal(
    invCompRow.computed_at,
    invBeforeScoped,
    "F4.4: Scoped PL recompute preserved computed_at on untouched inv_comp row"
  );

  // 3. evaluateNativeMasterComparisonsInMemory skips hydration on source: "in_memory"
  const inMemRes = await evaluateNativeMasterComparisonsInMemory(ctx, {
    source: "in_memory",
    domains: ["inv"],
    masterBundleOverride: { config: { master_key_info_grid: [] }, invoices: [] },
    clientCalcsMapOverride: { ConfCalcs: { values_grid: [] } },
    contextGridsOverride: { KeyInfo: [] },
  });
  assert.ok(inMemRes.grids.InvComp);
});

test("Invariant (Cat 4): stripRedundantBlueprintBaseValues_ strips derived bodies while preserving #REF! Array sentinels, and recalculateClientGrids propagates error cells", async () => {
  const vFixture = buildVirtualSupabaseOnlyTenantFixture({
    clientName: "Client Cat4 Virtual",
    clientId: makeSyntheticUuid(4105),
    clientSheetId: "sheet-cat4-virtual-client",
    masterSheetId: "sheet-cat4-virtual-master",
  });
  assert.equal(vFixture.tables.pulse_client_tab_blueprints[0].notes_meta.__derived_values_stripped, true);

  // Exercise virtual Supabase-only fixture (client_mode="supabase", sheet_bridge_mode="off")
  // through real hydrateDerivedClientTabsOnDemand, loadNativeClientTabRecordsBatch, and evaluateNativeMasterComparisonsInMemory
  resetOfflineHarness({
    supabaseSeed: {
      ...vFixture.tables,
      pulse_master_sync_configs: [{ client_id: vFixture.clientId, master_key_info_grid: [] }],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();
  invalidateClientNativeMasterCompCache();

  const vCtx = await resolveSupabaseSheetContext({
    clientName: vFixture.clientName,
    spreadsheetId: vFixture.clientSheetId,
  });
  assert.equal(vCtx.clientMode, "supabase");
  assert.equal(vCtx.sheetBridgeMode, "off");

  const dbCalcsLoaded = await loadNativeClientTabRecordsBatch(vCtx, ["ConfCalcs"], { source: "db" });
  assert.equal(dbCalcsLoaded.ConfCalcs.notes_grid.__derived_values_stripped, true);

  const rawRecordsForVirtual = {
    Confirmed: { values_grid: [makeConfirmedHeaders(107), new Array(107).fill("")], formulas_grid: [], notes_grid: {} },
    Pipeline: { values_grid: [makeConfirmedHeaders(108), new Array(108).fill("")], formulas_grid: [], notes_grid: {} },
    OutgNotes: { values_grid: [[""]], formulas_grid: [[""]], notes_grid: {} },
    ConfCalcs: {
      values_grid: vFixture.tables.pulse_client_tab_blueprints[0].base_values_grid,
      formulas_grid: vFixture.tables.pulse_client_tab_blueprints[0].formulas_blueprint,
      notes_grid: vFixture.tables.pulse_client_tab_blueprints[0].notes_meta,
    },
    PipeCalcs: {
      values_grid: vFixture.tables.pulse_client_tab_blueprints[1].base_values_grid,
      formulas_grid: vFixture.tables.pulse_client_tab_blueprints[1].formulas_blueprint,
      notes_grid: vFixture.tables.pulse_client_tab_blueprints[1].notes_meta,
    },
  };
  const vHydrated = await hydrateDerivedClientTabsOnDemand(vCtx, ["ConfCalcs"], {
    source: "in_memory",
    rawRecordsOverride: rawRecordsForVirtual,
  });
  assert.ok(vHydrated.ConfCalcs, "Virtual Supabase-only tenant ConfCalcs hydrated in memory");

  const vComp = await evaluateNativeMasterComparisonsInMemory(vCtx, {
    source: "in_memory",
    domains: ["inv"],
    masterBundleOverride: { config: { master_key_info_grid: [] }, invoices: [] },
    clientCalcsMapOverride: { ConfCalcs: vHydrated.ConfCalcs },
    contextGridsOverride: { KeyInfo: [] },
  });
  assert.ok(Array.isArray(vComp.grids.InvComp), "Virtual Supabase-only tenant produced InvComp grid");

  // 1. ConfCalcs stripped completely with __derived_values_stripped: true
  const confRes = stripRedundantBlueprintBaseValues_("ConfCalcs", [["A", "B"], [1, 2]], [["", ""], ["=1", "=2"]], {});
  assert.deepEqual(confRes.strippedValues, []);
  assert.equal(confRes.notesGrid.__derived_values_stripped, true);

  // 2. Monthly preserves static labels & #REF! (Array result was not expanded...) sentinels in body rows
  const monthlyVals = [
    ["Header", "Val", "", "", "", "", "Data"],
    ["Static Label", 100, "", "", "", "", ""],
    ["Row2", 0, "", "", "", "", ""],
    ["Row3", 0, "", "", "", "", ""],
    ["Row4", 0, "", "", "", "", ""],
    ["Row5", 0, "", "", "", "", ""],
    ["Row6", 0, "", "", "", "", ""],
    ["Row7", 0, "", "", "", "", ""],
    ["Row8", 0, "", "", "", "", ""],
    ["Row9", 0, "", "", "", "", ""],
    ["Body", 0, "", "", "", "", "#REF! (Array result was not expanded because it would overwrite data in G11.)"],
    ["TOTAL:", 999, "", "", "", "", ""],
  ];
  const monthlyForms = monthlyVals.map((r, i) =>
    i === 10 ? ["", "", "", "", "", "", "=ARRAYFORMULA(A1:A10)"] : i === 1 ? ["", "=SUM(A1:A1)", "", "", "", "", ""] : ["", "", "", "", "", "", ""]
  );
  const monthlyRes = stripRedundantBlueprintBaseValues_("Monthly", monthlyVals, monthlyForms, {});
  assert.equal(monthlyRes.notesGrid.__derived_values_stripped, true);
  assert.equal(
    monthlyRes.strippedValues[10][6],
    "#REF! (Array result was not expanded because it would overwrite data in G11.)"
  );
  assert.equal(monthlyRes.strippedValues[11][0], "TOTAL:");

  // 3. Feed buildRefValueErrorTenantFixture() grids directly into recalculateClientGrids
  const refFixture = buildRefValueErrorTenantFixture();
  assert.equal(refFixture.salariesVals[359][8], "#REF!");
  assert.equal(refFixture.dashboardVals[108][41], "#DIV/0!");

  const salForms = refFixture.salariesVals.map((r) => [...r]);
  const keyForms = refFixture.keyInfoVals.map((r) => [...r]);
  const dashVals = refFixture.dashboardVals.map((r) => [...r]);
  const dashForms = refFixture.dashboardVals.map((r) => [...r]);
  // Add formulas referencing the exact M1 error coordinates Salaries!I360, KeyInfo!I32, and Dashboard!AP109
  dashForms[0][0] = "=Salaries!I360";
  dashForms[0][1] = "=KeyInfo!I32";
  dashForms[0][2] = "=Dashboard!AP109";

  const refGrids = {
    Salaries: { values: refFixture.salariesVals.map((r) => [...r]), formulas: salForms, notes: {} },
    KeyInfo: { values: refFixture.keyInfoVals.map((r) => [...r]), formulas: keyForms, notes: {} },
    Dashboard: { values: dashVals, formulas: dashForms, notes: {} },
  };
  recalculateClientGrids(refGrids, {
    changedTabs: ["Salaries", "KeyInfo", "Dashboard"],
    onlyTabs: new Set(["Salaries", "KeyInfo", "Dashboard"]),
  });
  assert.ok(String(refGrids.Dashboard.values[0][0]).startsWith("#REF!"), "Salaries!I360 #REF! propagated");
  assert.ok(String(refGrids.Dashboard.values[0][1]).startsWith("#REF!"), "KeyInfo!I32 #REF! propagated");
  assert.ok(String(refGrids.Dashboard.values[0][2]).startsWith("#DIV/0!"), "Dashboard!AP109 #DIV/0! propagated");
});

test("M1 Formula-Wipe Zones (OutgNotes!CH:HG & Pipeline!AL): values-only save preserves CH:HG while static formulasGrid wipes it, and wiped Pipeline!AL stays stale in recalculateClientGrids", async () => {
  const wipeFixture = buildFormulaWipeZoneFixture({
    clientName: "Client Cat4 WipeZones",
    clientId: makeSyntheticUuid(4106),
    clientSheetId: "sheet-cat4-wipe-client",
    masterSheetId: "sheet-cat4-wipe-master",
  });
  const bloatedFixture = buildBloated5012TenantFixture({
    clientName: "Client Cat4 WipeZones",
    clientId: makeSyntheticUuid(4106),
    clientSheetId: "sheet-cat4-wipe-client",
    masterSheetId: "sheet-cat4-wipe-master",
  });

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId: wipeFixture.clientId,
          clientName: wipeFixture.clientName,
          clientSheetId: wipeFixture.clientSheetId,
          masterSheetId: wipeFixture.masterSheetId,
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      pulse_client_tab_blueprints: [],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const ctx = await resolveSupabaseSheetContext({
    clientName: wipeFixture.clientName,
    spreadsheetId: wipeFixture.clientSheetId,
  });

  // 1. OutgNotes!CH:HG (c0 = 85): save intact formulas, verify stripRedundantBlueprintBaseValues_ + valuesOnly save preserves CH:HG
  const outgNotesVals = wipeFixture.outgNotes.values.map((r) => [...r]);
  outgNotesVals[2][0] = "Note Mirror A";
  const outgStripped = stripRedundantBlueprintBaseValues_(
    "OutgNotes",
    outgNotesVals,
    wipeFixture.outgNotes.formulasIntact,
    {}
  );
  assert.equal(outgStripped.notesGrid.__derived_values_stripped, undefined, "OutgNotes keeps bridge-synced input status");
  assert.equal(outgStripped.strippedValues[2][0], "Note Mirror A", "OutgNotes!A3 static note preserved");
  assert.equal(outgStripped.strippedValues[2][85], undefined, "OutgNotes!CH3 trailing empty value trimmed");

  await saveNativeClientTabBlueprint(
    ctx,
    "OutgNotes",
    outgNotesVals,
    wipeFixture.outgNotes.formulasIntact,
    { "2:0": "Outg note 1" }
  );

  // Normal values-only save preserves CH:HG parser formulas!
  const outgValuesOnlyRes = await saveNativeClientTabBlueprint(
    ctx,
    "OutgNotes",
    outgNotesVals,
    null,
    null,
    { valuesOnly: true }
  );
  const outgExpandedOk = expandClientTabFromStorage_(
    {
      row_count: outgValuesOnlyRes.row_count,
      col_count: outgValuesOnlyRes.col_count,
      values_grid: outgValuesOnlyRes.base_values_grid,
      formulas_grid: outgValuesOnlyRes.formulas_blueprint,
      notes_grid: outgValuesOnlyRes.notes_meta,
    },
    "OutgNotes"
  );
  assert.equal(
    outgExpandedOk.formulas_grid[2][85],
    '=IF(A3="","",A3)',
    "OutgNotes!CH3 parser formula survived values-only blueprint save"
  );

  // Static non-empty formulasWiped save preserves OutgNotes!CH:HG parser formulas!
  const outgWipedRes = await saveNativeClientTabBlueprint(
    ctx,
    "OutgNotes",
    outgNotesVals,
    wipeFixture.outgNotes.formulasWiped,
    {}
  );
  const outgExpandedWiped = expandClientTabFromStorage_(
    {
      row_count: outgWipedRes.row_count,
      col_count: outgWipedRes.col_count,
      values_grid: outgWipedRes.base_values_grid,
      formulas_grid: outgWipedRes.formulas_blueprint,
      notes_grid: outgWipedRes.notes_meta,
    },
    "OutgNotes"
  );
  assert.equal(
    outgExpandedWiped.formulas_grid[2][85],
    '=IF(A3="","",A3)',
    "F4.2: Static formulasWiped grid preserved OutgNotes!CH3 parser formula"
  );
  const mirrorOutg = computePullOutgoingsNotesGrid_({ outgoingsNotesGrid: { "2:0": "Outg note 1" } });
  assert.equal(mirrorOutg.safeNotes[2][0], "Outg note 1");

  // 2. Pipeline!AL static serial wipe (bloatedFixture AL56 & wipeFixture.pipelineAl)
  const pipeBp = bloatedFixture.tables.pulse_client_tab_blueprints.find((b) => b.tab_name === "Pipeline");
  const expandedPipe = expandClientTabFromStorage_(
    {
      row_count: pipeBp.row_count,
      col_count: pipeBp.col_count,
      values_grid: pipeBp.base_values_grid.map((r) => [...r]),
      formulas_grid: pipeBp.formulas_blueprint.map((r) => [...r]),
      notes_grid: { ...pipeBp.notes_meta },
    },
    "Pipeline"
  );
  assert.equal(
    expandedPipe.formulas_grid[55][37],
    46053,
    "Pipeline!AL56 (r0=55) formula was wiped to static serial 46053 in bloated M1 fixture"
  );
  assert.equal(expandedPipe.formulas_grid[56][37], "=F57", "Pipeline!AL57 (r0=56) formula =F57 is intact");

  // Feed Pipeline!AL intact vs wiped rows into recalculateClientGrids after updating Start date col F (c0=5)
  const pipeGridVals = [
    makeConfirmedHeaders(108),
    new Array(108).fill(""),
    new Array(108).fill(""),
    new Array(108).fill(""),
    [...wipeFixture.pipelineAl.intact.vals],
    [...wipeFixture.pipelineAl.wiped.vals],
  ];
  const pipeGridForms = [
    new Array(108).fill(""),
    new Array(108).fill(""),
    new Array(108).fill(""),
    new Array(108).fill(""),
    [...wipeFixture.pipelineAl.intact.forms],
    [...wipeFixture.pipelineAl.wiped.forms],
  ];
  // Change F5 (r0=4, c0=5) & F6 (r0=5, c0=5) from 46023 -> 46100
  pipeGridVals[4][5] = 46100;
  pipeGridVals[5][5] = 46100;
  pipeGridForms[5][37] = ""; // AL6 wiped static 46023 (vs AL5 =F5)

  const calcGrids = {
    Pipeline: { values: pipeGridVals, formulas: pipeGridForms, notes: {} },
  };
  recalculateClientGrids(calcGrids, { changedTabs: ["Pipeline"], onlyTabs: new Set(["Pipeline"]) });
  assert.equal(calcGrids.Pipeline.values[4][37], 46100, "Intact Pipeline!AL5 (=F5) recalculated to 46100");
  assert.equal(calcGrids.Pipeline.values[5][37], 46053, "Wiped Pipeline!AL6 remained stale static serial 46053");

  // Also verify saving wiped Pipeline!AL through saveNativeClientTabBlueprint loses =F5
  const pipeSaved = await saveNativeClientTabBlueprint(
    ctx,
    "Pipeline",
    [makeConfirmedHeaders(108), new Array(108).fill(""), new Array(108).fill(""), new Array(108).fill(""), wipeFixture.pipelineAl.wiped.vals],
    [new Array(108).fill(""), new Array(108).fill(""), new Array(108).fill(""), new Array(108).fill(""), wipeFixture.pipelineAl.wiped.forms],
    {}
  );
  const pipeSavedExpanded = expandClientTabFromStorage_(
    {
      row_count: pipeSaved.row_count,
      col_count: pipeSaved.col_count,
      values_grid: pipeSaved.base_values_grid,
      formulas_grid: pipeSaved.formulas_blueprint,
      notes_grid: pipeSaved.notes_meta,
    },
    "Pipeline"
  );
  assert.notEqual(
    String(pipeSavedExpanded.formulas_grid[4][37] ?? ""),
    "=F5",
    "Wiped Pipeline!AL5 static save has no =F5 formula"
  );
  assert.equal(pipeSavedExpanded.formulas_grid[4][37], 46053, "Wiped Pipeline!AL5 static save stored serial 46053");
  assert.equal(supabase.__getRows("pulse_client_tab_blueprints").length, 2);
});

test("F4.5 (Guarded): Outgoings cell formulas never leak into pulse_contractor_entries or OutgNotes!G13:AV111", async () => {
  const clientId = makeSyntheticUuid(4109);
  const clientName = "Client Cat4 OutgNotes";
  const clientSheetId = "sheet-cat4-outgnotes-client";
  const masterSheetId = "sheet-cat4-outgnotes-master";
  const itemId = makeSyntheticUuid(4901);
  const dcId1 = makeSyntheticUuid(4902);
  const dcId2 = makeSyntheticUuid(4903);
  const block1 = "{App ID: f1fc9544-e552-4c08-9e77-4d6064fa740f-3}{Amt: 175}{Status: Paid}{Rec date: 23-Sep-26}{Pay date: 26-Oct-26}{Description: Enrique Rovira Cubillo (Pioneer Animation August)}";
  const block2 = "{App ID: b7beb4da-1eb3-4850-b803-0cc720afb5b5}{Amt: 22.5}{Status: Paid}{Rec date: 23-Sep-26}{Pay date: 26-Oct-26}{Description: Enrique Rovira Cubillo (Feeling Safer Animation amends August)}";
  const combinedNote = `${block1}\n\n${block2}`;
  const blockJul = "{App ID: f1fc9544-e552-4c08-9e77-4d6064fa740f-2}{Amt: 218.75}{Status: Paid}{Rec date: 23-Sep-26}{Pay date: 26-Oct-26}{Description: Enrique Rovira Cubillo (Pioneer Animation July)}";

  const outHeader = [];
  outHeader[27] = 46204; // 2026-07-01
  outHeader[28] = 46235; // 2026-08-01
  const outVals = Array.from({ length: 20 }, () => []);
  outVals[0] = outHeader;
  outVals[15][0] = "Enrique Rovira";
  outVals[15][28] = 197.5;
  const outForms = Array.from({ length: 20 }, () => []);
  outForms[15][28] = "=175+22.5";

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { client_mode: "supabase", inputs_mode: "relational", inputs_read_mode: "relational", sheet_bridge_mode: "off" },
        }),
      ],
      accounting_direct_costs: [
        { id: dcId1, client_id: clientId, external_id: "f1fc9544-e552-4c08-9e77-4d6064fa740f-3" },
        { id: dcId2, client_id: clientId, external_id: "b7beb4da-1eb3-4850-b803-0cc720afb5b5" },
      ],
      pulse_outgoing_items: [
        {
          id: itemId,
          client_id: clientId,
          client_name: clientName,
          sheet_row_num: 16,
          name: "Enrique Rovira",
          section: "contractor",
          monthly_amounts: { 28: 197.5 },
          monthly_ym_amounts: { "2026-08": 197.5 },
          custom_formulas: { 28: "=175+22.5" },
          field_formulas: { "ym:2026-08": "=175+22.5" },
          cell_notes: { 28: combinedNote },
          field_notes: { "ym:2026-08": combinedNote },
        },
      ],
      pulse_nb_to_find: [
        {
          client_id: clientId,
          client_name: clientName,
          outgoings_rollups: { rows: { 0: { 27: 46204, 28: 46235 } } },
        },
      ],
      pulse_contractor_entries: [
        {
          id: makeSyntheticUuid(4904),
          client_id: clientId,
          client_name: clientName,
          outgoing_item_id: itemId,
          sheet_row_num: 16,
          sheet_col_idx: 28,
          fy_index: 2,
          month_index: 7,
          period_ym: "2026-08",
          block_order: 0,
          entry_type: "note",
          external_app_id: "",
          amount: 197.5,
          raw_block: "197.5",
          custom_formula: "=175+22.5",
        },
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Outgoings",
          row_count: 20,
          col_count: 50,
          base_values_grid: outVals,
          formulas_blueprint: outForms,
          notes_meta: { "15:28": combinedNote },
        },
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "OutgNotes",
          row_count: 20,
          col_count: 50,
          base_values_grid: [outHeader],
          formulas_blueprint: [],
          notes_meta: {},
        },
      ],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });

  // 1. Direct SQL repair replaces corrupted formula entry with clean {App ID:} bill rows and resolves FKs
  const syncRes = await syncOutgNotesFromOutgoingsDirectSQL_(ctx, {
    outgoingsRec: { values_grid: outVals, formulas_grid: outForms, notes_grid: { "15:28": combinedNote } },
    dryRun: false,
    triggerRecompute: false,
  });
  assert.equal(syncRes.success, true);

  const repairedEntries = supabase
    .__getRows("pulse_contractor_entries")
    .filter((e) => e.sheet_row_num === 16 && e.sheet_col_idx === 28)
    .sort((a, b) => a.block_order - b.block_order);
  assert.equal(repairedEntries.length, 2, "F4.5: Replaced corrupted numeric entry with 2 bill blocks");
  assert.equal(repairedEntries[0].entry_type, "bill");
  assert.equal(repairedEntries[0].external_app_id, "f1fc9544-e552-4c08-9e77-4d6064fa740f-3");
  assert.equal(repairedEntries[0].accounting_direct_cost_id, dcId1);
  assert.equal(repairedEntries[0].custom_formula, "", "F4.5: custom_formula cleared on repaired block 0");
  assert.equal(repairedEntries[1].external_app_id, "b7beb4da-1eb3-4850-b803-0cc720afb5b5");
  assert.equal(repairedEntries[1].accounting_direct_cost_id, dcId2);
  assert.equal(repairedEntries[1].custom_formula, "", "F4.5: custom_formula cleared on repaired block 1");

  // 1b. Calling syncOutgNotesFromOutgoingsDirectSQL_ without outgoingsRec preserves existing UUIDs with 0 duplicates
  invalidateMasterEngineCache(ctx.clientName);
  invalidateClientNativeCalcCache(ctx.clientName);
  const secondSync = await syncOutgNotesFromOutgoingsDirectSQL_(ctx, { dryRun: false, triggerRecompute: false });
  assert.equal(secondSync.success, true);
  assert.equal(secondSync.contractorDelta.preservedCount, 2, "F4.5: Second sync without outgoingsRec preserved both entries");
  assert.equal(secondSync.contractorDelta.inserts.length, 0, "F4.5: No duplicate inserts on idempotent resync");
  assert.equal(secondSync.contractorDelta.updates.length, 0, "F4.5: No spurious updates on idempotent resync");
  assert.equal(secondSync.contractorDelta.deleteIds.length, 0, "F4.5: No spurious deletes on idempotent resync");
  const afterSecondSync = supabase
    .__getRows("pulse_contractor_entries")
    .filter((e) => e.sheet_row_num === 16 && e.sheet_col_idx === 28);
  assert.equal(afterSecondSync.length, 2, "F4.5: Total entries for row 16 col 28 remains 2");

  // 2. Projector strips legacy `=` custom_formula and recalculateClientGrids preserves note text
  const projLegacy = projectContractorEntriesToOutgNotesGrid({
    entries: [{ ...repairedEntries[0], raw_block: combinedNote, custom_formula: "=175+22.5" }],
    outgoingItems: [{ id: itemId, sheet_row_num: 16 }],
    baseValuesGrid: Array.from({ length: 20 }, (_, r) => (r === 0 ? [...outHeader] : [])),
    baseFormulasGrid: Array.from({ length: 20 }, (_, r) => (r === 0 ? [...outHeader] : [])),
  });
  assert.equal(projLegacy.valuesGrid[15][28], combinedNote, "F4.5: Projected OutgNotes value preserves combined {App ID:} blocks");
  assert.notEqual(projLegacy.formulasGrid[15]?.[28], "=175+22.5", "F4.5: Projector never emits '=' formula into OutgNotes!G13:AV111");

  const calcGrids = {
    Outgoings: { values: outVals, formulas: outForms, notes: { "15:28": combinedNote } },
    OutgNotes: { values: projLegacy.valuesGrid, formulas: projLegacy.formulasGrid, notes: {} },
  };
  recalculateClientGrids(calcGrids, { changedTabs: ["Outgoings", "OutgNotes"], onlyTabs: new Set(["OutgNotes"]) });
  assert.equal(calcGrids.OutgNotes.values[15][28], combinedNote, "F4.5: recalculateClientGrids preserves OutgNotes {App ID:} text");

  // 3. computeRelationalOutgoingsTabDelta_, syncOutgoingsContractorEntriesForCells_, and parseOutgNotesTabToContractorEntries all drop Outgoings formulas
  const julFormGrid = Array.from({ length: 20 }, () => []);
  julFormGrid[15][27] = "=218.75";
  const julValGrid = Array.from({ length: 20 }, () => []);
  julValGrid[0] = outHeader;
  julValGrid[15][0] = "Enrique Rovira";
  julValGrid[15][27] = 218.75;
  const deltaRes = computeRelationalOutgoingsTabDelta_(
    ctx,
    { valuesGrid: julValGrid, formulasGrid: julFormGrid, notesGrid: { "15:27": blockJul, "15:28": combinedNote } },
    {
      ymLookups: { Outgoings: { colToYm: new Map([[27, "2026-07"], [28, "2026-08"]]) } },
      originalItemsByRow: new Map([[16, { id: itemId, sheet_row_num: 16, name: "Enrique Rovira", section: "contractor" }]]),
      originalEntriesByCell: new Map(),
      originalEntries: [],
      origNoteByCell: new Map(),
      originalNbRecord: { outgoings_rollups: {} },
      headerRow: outHeader,
    },
    { syncNotes: true }
  );
  const julInsert = deltaRes.contractorDelta.inserts.find((r) => r.sheet_col_idx === 27);
  assert.ok(julInsert, "F4.5: computeRelationalOutgoingsTabDelta_ emitted Col 27 contractor insert");
  assert.equal(julInsert.custom_formula, "", "F4.5: computeRelationalOutgoingsTabDelta_ did not copy '=218.75' into custom_formula");

  await syncOutgoingsContractorEntriesForCells_(
    supabase,
    ctx,
    { Outgoings: { colToYm: new Map([[27, "2026-07"]]) } },
    [{ outgoingItemId: itemId, rowNum: 16, colIdx: 27, noteStr: blockJul, customFormula: "=218.75" }],
    outHeader
  );
  const col27Rows = supabase.__getRows("pulse_contractor_entries").filter((e) => e.sheet_row_num === 16 && e.sheet_col_idx === 27);
  assert.equal(col27Rows.length, 1);
  assert.equal(col27Rows[0].custom_formula, "", "F4.5: syncOutgoingsContractorEntriesForCells_ ignores Outgoings customFormula");

  const parsedWithFormula = parseOutgNotesTabToContractorEntries({
    clientId,
    clientName,
    valuesGrid: [outHeader, ...Array.from({ length: 14 }, () => []), Object.assign([], { 27: blockJul })],
    formulasGrid: [outHeader, ...Array.from({ length: 14 }, () => []), Object.assign([], { 27: "=218.75" })],
    outgoingItemByRow: new Map([[16, { id: itemId }]]),
  });
  assert.equal(parsedWithFormula[0].custom_formula, "", "F4.5: parseOutgNotesTabToContractorEntries never stores '=' formula from formulasGrid");
});

test("F4.6 (Guarded): parseCashTabToAdjustments -> projectCashAdjustmentsToGrid preserves Cash rows 14, 19, 21 formulas and secondary >= 43 section keys", () => {
  const clientId = makeSyntheticUuid(4601);
  const clientName = "Client Cat4 F46";
  const valuesGrid = Array.from({ length: 76 }, () => new Array(37).fill(""));
  const formulasGrid = Array.from({ length: 76 }, () => new Array(37).fill(""));

  valuesGrid[0][1] = 45658; // 2025-01
  valuesGrid[0][2] = 45689; // 2025-02
  valuesGrid[0][3] = 45717; // 2025-03
  valuesGrid[13][0] = "Direct costs outgoing";
  valuesGrid[18][0] = "Corporation tax";
  valuesGrid[20][0] = "VAT";
  valuesGrid[42][0] = "Secondary Cashflow"; // row 43 (>= 43 secondary)
  valuesGrid[60][0] = "Cash balance";

  formulasGrid[13][1] = "=-Calcs!$AB$2";
  valuesGrid[13][1] = -1200;
  formulasGrid[13][2] = "=-Calcs!$AB$3";
  valuesGrid[13][2] = -1500;
  formulasGrid[18][2] = '=if(KeyInfo!$B$10="Transfers",-Performance!G63,0)';
  valuesGrid[18][2] = -400;
  formulasGrid[20][1] = '=if(KeyInfo!$B$10="Transfers",0,if(KeyInfo!$B$8="Accrual",VAT!G$32,VAT!G$34))';
  valuesGrid[20][1] = 0;
  formulasGrid[20][2] = '=if(KeyInfo!$B$10="Transfers",if(KeyInfo!$B$8="Accrual",-VAT!G$8,-VAT!G$22),if(KeyInfo!$B$8="Accrual",VAT!H$32,VAT!H$34))';
  valuesGrid[20][2] = -2500;

  const parsed = parseCashTabToAdjustments({
    clientId,
    clientName,
    valuesGrid,
    formulasGrid,
    notesGrid: { "43:1": "Sec note" },
  });

  const r14 = parsed.filter((r) => r.sheet_row_num === 14);
  const r19 = parsed.filter((r) => r.sheet_row_num === 19);
  const r21 = parsed.filter((r) => r.sheet_row_num === 21);
  const sec44 = parsed.find((r) => r.sheet_row_num === 44 && r.sheet_col_idx === 1);
  assert.equal(r14.length, 2, "F4.6: Row 14 formulas captured");
  assert.equal(r19.length, 1, "F4.6: Row 19 formula captured");
  assert.equal(r21.length, 2, "F4.6: Row 21 formulas captured");
  assert.equal(sec44?.section_key, "secondary", "F4.6: Row 44 maps to secondary section (>= 43)");

  const blankedVals = valuesGrid.map((r) => [...r]);
  const blankedForms = formulasGrid.map((r) => [...r]);
  const projected = projectCashAdjustmentsToGrid({
    adjustments: parsed,
    baseValuesGrid: blankedVals,
    baseFormulasGrid: blankedForms,
    baseNotesGrid: {},
  });

  assert.equal(projected.formulasGrid[13][1], "=-Calcs!$AB$2", "F4.6: Row 14 B formula preserved");
  assert.equal(projected.valuesGrid[13][1], -1200, "F4.6: Row 14 B value preserved");
  assert.equal(projected.formulasGrid[18][2], '=if(KeyInfo!$B$10="Transfers",-Performance!G63,0)', "F4.6: Row 19 C formula preserved");
  assert.equal(projected.valuesGrid[18][2], -400, "F4.6: Row 19 C value preserved");
  assert.equal(projected.formulasGrid[20][2], '=if(KeyInfo!$B$10="Transfers",if(KeyInfo!$B$8="Accrual",-VAT!G$8,-VAT!G$22),if(KeyInfo!$B$8="Accrual",VAT!H$32,VAT!H$34))', "F4.6: Row 21 C formula preserved");
  assert.equal(projected.notesGrid["43:1"], "Sec note", "F4.6: Row 44 note preserved across secondary section projection");
});

test("F4.7 (Guarded): computeReconLearningMapFromItems excludes placeholder future YYMM tabs (e.g. 2912) from latest-6 window", () => {
  const clientId = makeSyntheticUuid(4701);
  const clientName = "Client Cat4 F47";
  const rows = computeReconLearningMapFromItems({
    clientId,
    clientName,
    periodMonthKeys: ["2605", "2606", "2607", "2608", "2609", "2610", "2611", "2912"],
    reconciledItems: [
      { month_key: "2606", item_type: "reconciled", row_index: 3, out_amount: 0, in_amount: 100, category: "Revenue", raw_row: ["", "01/06/2026", "", "DrinkCo", "DrinkCo", "DrinkCo", "DrinkCo", "", "", "100", "", "", "", "", "", "", "Revenue"] },
      { month_key: "2607", item_type: "reconciled", row_index: 3, out_amount: 0, in_amount: 100, category: "Revenue", raw_row: ["", "01/07/2026", "", "DrinkCo", "DrinkCo", "DrinkCo", "DrinkCo", "", "", "100", "", "", "", "", "", "", "Revenue"] },
      { month_key: "2608", item_type: "reconciled", row_index: 3, out_amount: 0, in_amount: 100, category: "Revenue", raw_row: ["", "01/08/2026", "", "DrinkCo", "DrinkCo", "DrinkCo", "DrinkCo", "", "", "100", "", "", "", "", "", "", "Revenue"] },
      { month_key: "2609", item_type: "reconciled", row_index: 3, out_amount: 50, in_amount: 0, category: "Outgoings", raw_row: ["", "01/09/2026", "", "DrinkCo", "DrinkCo", "DrinkCo", "DrinkCo", "", "50", "", "", "", "", "", "", "", "Outgoings"] },
    ],
  });
  const drinkRule = rows.find((r) => r.match_pattern === "drinkco");
  assert.ok(drinkRule, "F4.7: Learned rule created for drinkco");
  assert.equal(drinkRule.total_occurrences, 4, "F4.7: Month 2606 remained inside latest 6 tabs when 2912 was present");
  assert.equal(drinkRule.probability, 0.75, "F4.7: Probability is 3/4 = 0.75 (2606 not displaced by 2912)");
});
