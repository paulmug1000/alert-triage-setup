import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";

import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache, resolveSupabaseSheetContext } = await import(
  "../../services/masterEngineService.js"
);
const {
  invalidateClientRelationalFinancialsCache,
} = await import("../../services/relationalFinancialsService.js");
const {
  projectRelationalTabsForBridge,
} = await import("../../services/sheetBridge/sheetBridgeProjector.js");
const {
  commitInboundBridgeMergesDirect,
} = await import("../../services/sheetBridge/sheetBridgeInboundCommitter.js");
const {
  buildOutboundSlotFormattingRequests,
  buildJobRowGroupSyncRequests,
} = await import("../../services/sheetBridge/sheetBridgeFormattingSync.js");
const {
  compileJobEntityA1FormulaToSemantic,
  renderJobSemanticFormulaToSheetA1,
  evaluateJobSemanticFormulasInMemory,
} = await import("../../services/sheetBridge/sheetBridgeFormulaCompiler.js");
const {
  computeThreeWayTabMerge,
  reconcileCosmeticGroupRequestsAgainstLiveGroups,
  areBridgeCellsEquivalent,
  isBridgeTextOnlyCell_,
  isCellInEditableBridgePosition,
} = await import("../../services/clientSheetBridgeService.js");

test.after(async () => {
  try {
    const { redisClient } = await import("../../services/redisClient.js");
    if (redisClient?.quit) await redisClient.quit();
    else if (redisClient?.destroy) redisClient.destroy();
  } catch { }
});

test("S0.1: projectRelationalTabsForBridge projects all 10 synced tabs + OutgNotes + headlines with zero blueprints", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  // Completely remove all blueprints and seed metadata.btb_conversations_count + Bridge codec mode
  fixture.tables.pulse_client_tab_blueprints = [];
  fixture.tables.clients[0].bridge_codec_mode = "direct_sql";
  fixture.tables.clients[0].metadata = {
    ...(fixture.tables.clients[0].metadata || {}),
    bridge_codec_mode: "direct_sql",
    btb_conversations_count: 14,
  };

  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache(fixture.clientName);

  const { supabase } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  assert.equal(ctx.bridgeCodecMode, "direct_sql");

  const tabs = await projectRelationalTabsForBridge(
    ctx,
    [
      "Confirmed",
      "Pipeline",
      "Outgoings",
      "OutgNotes",
      "Salaries",
      "NBtoFind",
      "Budget",
      "Cash",
      "Performance",
      "KeyInfo",
      "Delivered",
      "Dashboard",
      "Year0Data",
    ],
    { includeNotes: true, valuesOnly: false, bypassCache: true }
  );

  assert.equal(tabs.Confirmed.values_grid[0][0], "Client");
  assert.ok(tabs.Confirmed.values_grid.length >= 2);
  assert.ok(tabs.Pipeline.values_grid.length >= 1);
  assert.equal(tabs.Outgoings.values_grid[14][4], 1, "Unoccupied contractor row retains default Col E = 1");
  assert.equal(tabs.Outgoings.values_grid[126][4], 0, "Unoccupied expense row retains default Col E = 0");
  assert.equal(tabs.Budget.values_grid[60]?.[4] ?? "", "", "Unoccupied Budget salary row matches nativeClientCalcService (not forcibly backfilled)");
  assert.equal(tabs.KeyInfo.values_grid[0][0], "v2.458", "KeyInfo A1 preserves version from finBundle");
  assert.equal(tabs.KeyInfo.values_grid[3][1], 46023, "KeyInfo B4 renders corp tax deadline");
  assert.equal(tabs.KeyInfo.values_grid[7][1], "Accrual", "KeyInfo B8 renders vat_payment_scheme");
  assert.equal(tabs.KeyInfo.values_grid[8][1], 0.2, "KeyInfo B9 renders vat_rate");
  const tkiFallbackTabs = await projectRelationalTabsForBridge(ctx, ["KeyInfo"], {
    financialsBundleOverride: { config: { tab_meta: {} } },
  });
  assert.equal(tkiFallbackTabs.KeyInfo.values_grid[1][1], 45748, "KeyInfo fallback projects fy_start_date");
  assert.equal(tkiFallbackTabs.KeyInfo.values_grid[8][1], 0.2, "KeyInfo fallback projects vat_rate");
  assert.equal(tabs.Delivered.values_grid[80][3], 14, "Delivered!D81 projects btb_conversations_count");
  assert.ok(tabs.Cash.values_grid.length >= 4);
  assert.ok(tabs.Performance.values_grid.length >= 2);
  assert.ok(tabs.Dashboard.values_grid.length >= 2);
  assert.ok(tabs.Year0Data.values_grid.length >= 2);
  assert.equal(supabase.__getRows("pulse_client_tab_blueprints").length, 0);
});

test("S0.2: computeThreeWayTabMerge with directRelationalProjection keeps system formulas untouched with 0 false diffs", () => {
  const baselineValues = [
    ["Client", "Job name", "Code", "", "", "Start", "End"],
    ["Acme", "Website", "P1", "", "", "01-Apr-26", "30-Apr-26", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", 1000],
  ];
  const sheetValues = [
    ["Client", "Job name", "Code", "", "", "Start", "End"],
    ["Acme", "Website", "P1", "", "", "01-Apr-26", "30-Apr-26", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", 1250],
  ];
  const sheetFormulas = [
    ["Client", "Job name", "Code", "", "", "Start", "End"],
    ["Acme", "Website", "P1", "", "", "=TODAY()", "30-Apr-26", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", 1250],
  ];
  // Direct SQL projection does NOT synthesize sheet formula on non-editable Col 5
  const supaValues = [
    ["Client", "Job name", "Code", "", "", "", ""],
    ["Acme", "Website", "P1", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", 1000],
  ];
  // Simulate row shifted non-editable Col 5 mismatch on baseline vs sheet while col 32 edited by human on Sheet
  const merge = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues,
    sheetValues,
    sheetFormulas,
    supaValues,
    supaFormulas: supaValues,
    applyOutboundToBaseline: true,
    allowInbound: true,
    directRelationalProjection: true,
  });

  // Only editable col 32 should come inbound; non-editable col 5 keeps Sheet formula cleanly with 0 outbound writes or false formula protection counts
  assert.equal(merge.outboundCellChanges.length, 0);
  assert.equal(merge.formulaCellsProtectedCount, 0);
  assert.equal(merge.mergedFormulas[1][5], "=TODAY()");
  assert.deepEqual(
    merge.inboundCellChanges.map((c) => c.col0),
    [32]
  );
  assert.equal(merge.inboundCellChanges[0].to, 1250);
});

test("S0.3: commitInboundBridgeMergesDirect writes inbound edits straight to SQL & passes read-after-write verification without blueprints", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  fixture.tables.pulse_client_tab_blueprints = [];
  fixture.tables.clients[0].bridge_codec_mode = "direct_sql";
  fixture.tables.clients[0].metadata = {
    ...(fixture.tables.clients[0].metadata || {}),
    bridge_codec_mode: "direct_sql",
  };

  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache(fixture.clientName);

  const { supabase } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const beforeTabs = await projectRelationalTabsForBridge(
    ctx,
    ["Confirmed", "Performance"],
    { includeNotes: true, bypassCache: true }
  );

  // Simulate human Google Sheet edit on Confirmed Job row: change Job revenue (col 32) on first Confirmed job
  const firstConfJob = fixture.tables.pulse_jobs.find((j) => j.tab_type === "confirmed");
  assert.ok(firstConfJob, "Fixture must contain a Confirmed job");
  const r0 = Number(firstConfJob.sheet_row_num) - 1;

  const baseVals = beforeTabs.Confirmed.values_grid.map((r) => [...r]);
  const sheetVals = beforeTabs.Confirmed.values_grid.map((r) => [...r]);
  const nextJobName = `${String(sheetVals[r0][1] || "Job")} (Sheet Direct)`;
  sheetVals[r0][1] = nextJobName;

  const confMerge = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: baseVals,
    baselineNotes: beforeTabs.Confirmed.notes_grid,
    sheetValues: sheetVals,
    sheetFormulas: sheetVals,
    sheetNotes: beforeTabs.Confirmed.notes_grid,
    supaValues: beforeTabs.Confirmed.values_grid,
    supaFormulas: beforeTabs.Confirmed.formulas_grid,
    supaNotes: beforeTabs.Confirmed.notes_grid,
    applyOutboundToBaseline: false,
    allowInbound: true,
    directRelationalProjection: true,
  });

  assert.ok(
    confMerge.inboundCellChanges.some((c) => c.row0 === r0 && c.col0 === 1 && c.to === nextJobName)
  );

  const res = await commitInboundBridgeMergesDirect({
    ctx,
    mergeResults: [{ tabName: "Confirmed", merge: confMerge }],
    inboundAppliedTabs: ["Confirmed"],
    sheetNotesFetchFailed: false,
    areBridgeCellsEquivalent,
    isBridgeTextOnlyCell: isBridgeTextOnlyCell_,
    isCellInEditableBridgePosition,
  });

  assert.deepEqual(res.committedTabs, ["Confirmed"]);
  const persistedJob = supabase.__getRows("pulse_jobs").find((j) => j.id === firstConfJob.id);
  assert.equal(persistedJob?.job_name, nextJobName);
  assert.equal(supabase.__getRows("pulse_client_tab_blueprints").length, 0);
});

test("S0.4: buildOutboundSlotFormattingRequests toggles bold+underline for PLACE-INV/PLACE-EXP & formats cleared slots", () => {
  const row2 = new Array(96).fill("");
  // Invoice Slot 1 (41..47): real INV-101; Invoice Slot 2 (48..54): auto PLACE-INV-1 (shifted left!); Invoice Slot 3 (55..61): cleared empty
  row2[41] = 1000; row2[42] = "INV-101"; row2[43] = "01-Apr-26"; row2[44] = 30; row2[45] = "Sent";
  row2[48] = 500; row2[49] = "PLACE-INV-1"; row2[50] = "15-May-26"; row2[51] = 30; row2[52] = "";
  // Expense Slot 1 (75..81): PLACE-EXP-1
  row2[75] = "Placeholder contractor"; row2[76] = 250; row2[77] = "Yes"; row2[78] = "20-May-26"; row2[81] = "PLACE-EXP-1";

  const reqs = buildOutboundSlotFormattingRequests({
    tabName: "Confirmed",
    sheetId: 123,
    supaValues: [[], row2],
    outboundCellChanges: [
      { tabName: "Confirmed", row0: 1, col0: 49 }, // Inv slot 2
      { tabName: "Confirmed", row0: 1, col0: 55 }, // Inv slot 3 cleared
      { tabName: "Confirmed", row0: 1, col0: 76 }, // Exp slot 1
    ],
  });

  const textReqs = reqs.filter((r) => r.repeatCell?.fields?.includes("textFormat"));
  assert.equal(textReqs.length, 3);
  const slot2Txt = textReqs.find((r) => r.repeatCell.range.startColumnIndex === 48);
  const slot3Txt = textReqs.find((r) => r.repeatCell.range.startColumnIndex === 55);
  const exp1Txt = textReqs.find((r) => r.repeatCell.range.startColumnIndex === 75);

  assert.equal(slot2Txt.repeatCell.cell.userEnteredFormat.textFormat.bold, true);
  assert.equal(slot2Txt.repeatCell.cell.userEnteredFormat.textFormat.underline, true);
  assert.equal(slot3Txt.repeatCell.cell.userEnteredFormat.textFormat.bold, false);
  assert.equal(slot3Txt.repeatCell.cell.userEnteredFormat.textFormat.underline, false);
  assert.equal(exp1Txt.repeatCell.cell.userEnteredFormat.textFormat.bold, true);
  assert.equal(exp1Txt.repeatCell.cell.userEnteredFormat.textFormat.underline, true);

  const dateReqs = reqs.filter((r) => r.repeatCell?.cell?.userEnteredFormat?.numberFormat?.type === "DATE");
  assert.equal(dateReqs.length, 3);
  assert.equal(dateReqs[0].repeatCell.cell.userEnteredFormat.numberFormat.pattern, "d-mmm-yy");
});

test("S0.5: buildJobRowGroupSyncRequests shrinks/unhides freed spacer child rows without deleteDimension", () => {
  const sheetId = 99;
  const supaValues = Array.from({ length: 15 }, () => []);
  // Job A on row 10 (r0=9) used to have 2 child rows (r0=10, 11); now child r0=10 still active, r0=11 blank spacer!
  supaValues[9][0] = "Client A"; supaValues[9][1] = "Multi Job";
  supaValues[10][41] = 400; supaValues[10][42] = "INV-4";
  // r0=11 intentionally blank spacer

  const rawReqs = buildJobRowGroupSyncRequests({
    tabName: "Confirmed",
    sheetId,
    jobs: [{ id: "j1", sheet_row_num: 10, sheet_child_row_count: 1, customer_name: "Client A", job_name: "Multi Job" }],
    bridgeLayoutByEntityKey: new Map([["job:j1", { sheet_row_num: 10, child_row_count: 2 }]]),
    supaValues,
    liveRowGroups: [{ range: { sheetId, dimension: "ROWS", startIndex: 10, endIndex: 12 }, depth: 1, collapsed: true }],
    touchedRows0: new Set([10, 11]),
  });

  // Never emits deleteDimension (keeps spacer row in place)
  assert.equal(rawReqs.some((r) => Boolean(r.deleteDimension)), false);

  const reconciled = reconcileCosmeticGroupRequestsAgainstLiveGroups(
    rawReqs,
    new Map([[sheetId, [{ range: { sheetId, dimension: "ROWS", startIndex: 10, endIndex: 12 }, depth: 1, collapsed: true }]]])
  );

  // Freed spacer row r0=11 ([11, 12)) is unhidden and removed from collapsed group, while active r0=10 ([10, 11)) retains collapsed: true!
  assert.ok(reconciled.some((r) => r.deleteDimensionGroup?.range?.startIndex === 10 && r.deleteDimensionGroup?.range?.endIndex === 12));
  assert.ok(reconciled.some((r) => r.addDimensionGroup?.range?.startIndex === 10 && r.addDimensionGroup?.range?.endIndex === 11));
  assert.ok(reconciled.some((r) => r.updateDimensionGroup?.dimensionGroup?.collapsed === true));
  assert.ok(reconciled.some((r) => r.updateDimensionProperties?.range?.startIndex === 11 && r.updateDimensionProperties?.properties?.hiddenByUser === false));
});

test("S0.6: sheetBridgeFormulaCompiler compiles, evaluates & shifts intra-job formulas and protects external tabs", () => {
  const invPlacements = [
    { orderIdx: 0, rowNum: 10, rowOffset: 0, slotIndex: 0 },
    { orderIdx: 1, rowNum: 10, rowOffset: 0, slotIndex: 1 },
  ];
  const compRev = compileJobEntityA1FormulaToSemantic("=AG10*0.5", {
    tabName: "Confirmed",
    isJobCosting: false,
    entityType: "job_invoice",
    parentRow1: 10,
    itemRow1: 10,
    slotIndex: 0,
    invPlacements,
  });
  assert.equal(compRev.kind, "semantic");
  assert.equal(compRev.semanticFormula, "=@{job.revenue}*0.5");

  const compDate = compileJobEntityA1FormulaToSemantic("=AR10+30", {
    tabName: "Confirmed",
    isJobCosting: false,
    entityType: "job_invoice",
    parentRow1: 10,
    itemRow1: 10,
    slotIndex: 0,
    invPlacements,
  });
  assert.equal(compDate.semanticFormula, "=@{self.send_date}+30");

  const compPeer = compileJobEntityA1FormulaToSemantic("=AG10-AP10", {
    tabName: "Confirmed",
    isJobCosting: false,
    entityType: "job_invoice",
    parentRow1: 10,
    itemRow1: 10,
    slotIndex: 1,
    invPlacements,
  });
  assert.equal(compPeer.semanticFormula, "=@{job.revenue}-@{inv.0.amount}");

  // External tab formula must remain Bridge-owned (`bridge_owned_external`)
  const compExt = compileJobEntityA1FormulaToSemantic("=CustomRateCard!B4*2", {
    tabName: "Confirmed",
    isJobCosting: false,
    entityType: "job_invoice",
    parentRow1: 10,
    itemRow1: 10,
    slotIndex: 0,
    invPlacements,
  });
  assert.equal(compExt.kind, "bridge_owned_external");
  assert.equal(compExt.semanticFormula, "");

  // Render after shifting Job from row 10 to row 14 and shifting Inv 0 from slot 0 (AP) to slot 1 (AW)
  const shiftedInvPlacements = [
    { orderIdx: 0, rowNum: 14, rowOffset: 0, slotIndex: 1 },
    { orderIdx: 1, rowNum: 14, rowOffset: 0, slotIndex: 2 },
  ];
  assert.equal(
    renderJobSemanticFormulaToSheetA1(compRev.semanticFormula, {
      tabName: "Confirmed",
      entityType: "job_invoice",
      parentRow1: 14,
      itemRow1: 14,
      slotIndex: 1,
      invPlacements: shiftedInvPlacements,
    }),
    "=AG14*0.5"
  );
  assert.equal(
    renderJobSemanticFormulaToSheetA1(compDate.semanticFormula, {
      tabName: "Confirmed",
      entityType: "job_invoice",
      parentRow1: 14,
      itemRow1: 14,
      slotIndex: 1,
      invPlacements: shiftedInvPlacements,
    }),
    "=AY14+30"
  );
  assert.equal(
    renderJobSemanticFormulaToSheetA1(compPeer.semanticFormula, {
      tabName: "Confirmed",
      entityType: "job_invoice",
      parentRow1: 14,
      itemRow1: 14,
      slotIndex: 2,
      invPlacements: shiftedInvPlacements,
    }),
    "=AG14-AW14"
  );

  // Evaluate in memory without any 2D grid
  const evalRes = evaluateJobSemanticFormulasInMemory({
    job: { id: "j1", revenue: 10000 },
    invoices: [
      { id: "i0", slot_order: 0, send_date: "01-Apr-26", semantic_formulas: { amount: "=@{job.revenue}*0.5" } },
      { id: "i1", slot_order: 1, send_date: "01-Apr-26", semantic_formulas: { amount: "=@{job.revenue}-@{inv.0.amount}" } },
    ],
    expenses: [],
    tenantKeyInfo: { vat_rate: 0.2 },
  });
  assert.equal(evalRes.invoices[0].amount, 5000);
  assert.equal(evalRes.invoices[1].amount, 5000);
});

test("S0.7: directRelationalProjection preserves unoccupied Sheet spacer defaults & blank Budget template formulas without churn", () => {
  // 1. Unoccupied Pipeline/Confirmed spacer rows with Sheet defaults (DD=No, AI=Yes, Job Costing K formula -> 0)
  const pipeHeader = [];
  pipeHeader[0] = "Client";
  pipeHeader[1] = "Job";
  pipeHeader[32] = "Revenue";
  const spacerSheet = [pipeHeader, [], []];
  spacerSheet[1][107] = "No";
  spacerSheet[1][34] = "Yes";
  spacerSheet[2][10] = 0;
  const spacerSheetForm = [[], [], []];
  spacerSheetForm[2][10] = "=M3*KeyInfo!$D$13";
  const spacerBase = [pipeHeader, [], []];
  spacerBase[1][107] = "No";
  spacerBase[1][34] = "Yes";
  spacerBase[2][10] = 0;
  const spacerSupa = [pipeHeader, [], []];

  const spacerMerge = computeThreeWayTabMerge({
    tabName: "Pipeline",
    baselineValues: spacerBase,
    sheetValues: spacerSheet,
    sheetFormulas: spacerSheetForm,
    supaValues: spacerSupa,
    supaFormulas: spacerSupa,
    allowInbound: true,
    directRelationalProjection: true,
  });
  assert.equal(spacerMerge.inboundCellChanges.length, 0);
  assert.equal(spacerMerge.outboundCellChanges.length, 0);

  // If baseline had a job on row 1 (r0=1) that Pulse deleted (supa empty, sheet still has old job), outbound clears MUST fire
  const deletedBase = [pipeHeader, ["Acme", "Removed Job"]];
  const deletedSheet = [pipeHeader, ["Acme", "Removed Job"]];
  const deletedSupa = [pipeHeader, []];
  const deletedMerge = computeThreeWayTabMerge({
    tabName: "Pipeline",
    baselineValues: deletedBase,
    sheetValues: deletedSheet,
    sheetFormulas: deletedSheet,
    supaValues: deletedSupa,
    supaFormulas: deletedSupa,
    allowInbound: true,
    directRelationalProjection: true,
  });
  assert.ok(deletedMerge.outboundCellChanges.some((c) => c.row0 === 1 && c.col0 === 1 && c.to === ""));

  // If Google Sheet adds a new job on previously empty row 1, inbound pulls MUST fire
  const addedBase = [pipeHeader, []];
  const addedSheet = [pipeHeader, ["Beta", "New Job"]];
  const addedSupa = [pipeHeader, []];
  const addedMerge = computeThreeWayTabMerge({
    tabName: "Pipeline",
    baselineValues: addedBase,
    sheetValues: addedSheet,
    sheetFormulas: addedSheet,
    supaValues: addedSupa,
    supaFormulas: addedSupa,
    allowInbound: true,
    directRelationalProjection: true,
  });
  assert.ok(addedMerge.inboundCellChanges.some((c) => c.row0 === 1 && c.col0 === 1 && c.to === "New Job"));

  // 2. Unoccupied Budget salary row (r0=58, row 59) with Sheet template formula evaluating to ""
  const budLen = 60;
  const budBase = Array.from({ length: budLen }, () => []);
  const budSheet = Array.from({ length: budLen }, () => []);
  const budSheetForm = Array.from({ length: budLen }, () => []);
  const budSupa = Array.from({ length: budLen }, () => []);
  budBase[58][6] = "";
  budSheet[58][6] = "";
  budSheetForm[58][6] = '=if($B59=0,"", if(AND($C59<=G$1,OR($D59>G$1,$D59="")),$F59,""))';
  budSupa[58][6] = "";

  const budMerge = computeThreeWayTabMerge({
    tabName: "Budget",
    baselineValues: budBase,
    sheetValues: budSheet,
    sheetFormulas: budSheetForm,
    supaValues: budSupa,
    supaFormulas: budSupa,
    allowInbound: true,
    directRelationalProjection: true,
  });
  assert.equal(budMerge.inboundCellChanges.length, 0);
  assert.equal(budMerge.outboundCellChanges.length, 0);
});
