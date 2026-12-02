import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  makeSyntheticUuid,
  makeClientRowRecord,
  makeConfirmedHeaders,
  makePopulatedJobRow,
} from "./fixtures/format-v2-snapshots.mjs";

const {
  parseTabGridToRelationalModel,
  isDeadBlankFormulaSlot_,
  projectPhase8ModelToTabGrid,
} = await import("../../services/relationalJobsService.js");
const {
  buildEmptyProjectChildRowClearWrites_,
} = await import("../../services/workspacesShared.js");
const {
  cleanupEmptyTrailingProjectChildRows_,
} = await import("../../services/nativeInvoiceAutomatorService.js");
const {
  NativeGridTab,
} = await import("../../services/nativeGridWorkspace.js");
const {
  isEmptyGhostFormulaSlot_,
  packTabJobsToVirtualLayout,
  repackClientBridgeLayoutMap,
  syncJobBridgeLayoutAfterDirectWrite,
} = await import("../../services/phase8BridgeLayoutService.js");
const {
  computeThreeWayTabMerge,
  isHarmlessEmptySlotFormulaDrift_,
} = await import("../../services/clientSheetBridgeService.js");
const {
  collectAndPersistSystemIntegrityTelemetry,
  getSystemHealthSummary,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");
const {
  invalidateMasterEngineCache,
} = await import("../../services/masterEngineService.js");
const {
  invalidateClientNativeCalcCache,
} = await import("../../services/nativeClientCalcService.js");

function makeBlankRow(cols = 110) {
  return new Array(cols).fill("");
}

test("Step 1: parseTabGridToRelationalModel ignores dead blank-evaluating slot formulas on empty/child rows while preserving real parent & non-zero child formulas", () => {
  const headers = makeConfirmedHeaders(110);
  const vGrid = [headers];
  const fGrid = [[...headers]];

  // Row 2 (idx 1): Yondr May 2026 parent with real paid invoice #9562 (=AG2)
  const p45 = makePopulatedJobRow(2, {
    client: "Yondr | Editorial",
    jobName: "Editorial work - May 2026",
    revenue: 3756.3,
    colCount: 110,
  });
  p45.vals[41] = 3756.3;
  p45.forms[41] = "=AG2";
  p45.vals[42] = "9562";
  p45.vals[43] = 46170;
  p45.vals[44] = 29;
  p45.vals[45] = "Paid";
  vGrid.push(p45.vals);
  fGrid.push(p45.forms);

  // Row 3 (idx 2): Empty retired child row with stray AP3 = "=AG3" (evaluates to "")
  const vGhostRow = makeBlankRow(110);
  const fGhostRow = makeBlankRow(110);
  fGhostRow[41] = "=AG3";
  vGrid.push(vGhostRow);
  fGrid.push(fGhostRow);

  // Row 4 (idx 3): Parent job with legitimate £0 formula on slot 0 (Rascal Ventures pattern)
  const pZero = makePopulatedJobRow(4, {
    client: "Rascal Client",
    jobName: "Zero Rev Job",
    revenue: 0,
    colCount: 110,
  });
  pZero.vals[32] = 0;
  pZero.vals[41] = 0;
  pZero.forms[41] = "=$AG4*0.5";
  pZero.vals[43] = 46100;
  pZero.forms[43] = "=AL4";
  vGrid.push(pZero.vals);
  fGrid.push(pZero.forms);

  // Row 5 (idx 4): Child row with real expense in BX5 + stray dead AP5 = "=AG5"
  const vChildMixed = makeBlankRow(110);
  const fChildMixed = makeBlankRow(110);
  vChildMixed[75] = "Contractor Work";
  vChildMixed[76] = 500;
  vChildMixed[80] = "Received";
  vChildMixed[81] = "8001";
  fChildMixed[41] = "=AG5"; // dead stray formula on same child row
  vGrid.push(vChildMixed);
  fGrid.push(fChildMixed);

  // Row 6 (idx 5): Child row with legitimate non-zero parent-referencing formula (=AG4/5 = 9590)
  const vChildRealInv = makeBlankRow(110);
  const fChildRealInv = makeBlankRow(110);
  vChildRealInv[41] = 9590;
  fChildRealInv[41] = "=AG4/5";
  vGrid.push(vChildRealInv);
  fGrid.push(fChildRealInv);

  const parsed = parseTabGridToRelationalModel({
    clientId: makeSyntheticUuid(9001),
    clientName: "Test Client",
    tabName: "Confirmed",
    valuesGrid: vGrid,
    formulasGrid: fGrid,
    notesGrid: {},
  });

  assert.equal(parsed.jobs.length, 2, "Empty Row 3 must not become a separate job or child row");
  const yondrJob = parsed.jobs[0];
  assert.equal(yondrJob.sheet_child_row_count, 0);
  assert.equal(yondrJob.invoices.length, 1);
  assert.equal(yondrJob.invoices[0].invoice_ref, "9562");

  const rascalJob = parsed.jobs[1];
  assert.equal(rascalJob.sheet_child_row_count, 2, "Mixed expense child + real formula child kept");
  assert.equal(rascalJob.expenses.length, 1);
  assert.equal(rascalJob.invoices.length, 2, "Legitimate £0 parent formula + non-zero child formula preserved; dead AP5 skipped");
  assert.equal(rascalJob.invoices[0].custom_formulas["0"], "=$AG4*0.5");
  assert.equal(rascalJob.invoices[1].amount, 9590);
  assert.equal(rascalJob.invoices[1].custom_formulas["0"], "=AG4/5");

  assert.equal(
    isDeadBlankFormulaSlot_(2, vGhostRow, fGhostRow, null, { slotIndex: 0, startCol: 41, colCount: 7 }, false, {
      isEmptyRow: true,
      rowOffset: 1,
    }),
    true
  );

  // Verify projectPhase8ModelToTabGrid scrubs stray =AG3 on unoccupied blueprint rows
  // even when occupiedRowRangesToClear does not include that row (e.g. Eleven Row 131 pattern).
  const proj = projectPhase8ModelToTabGrid({
    tabName: "Confirmed",
    jobs: parsed.jobs,
    baseValuesGrid: vGrid,
    baseFormulasGrid: fGrid,
    baseNotesGrid: {},
    occupiedRowRangesToClear: [],
  });
  assert.equal(
    proj.formulasGrid[2]?.[41] ?? "",
    "",
    "projectPhase8ModelToTabGrid must scrub stray dead blank-evaluating =AG formula from unoccupied blueprint row"
  );
  assert.equal(
    proj.formulasGrid[1][41],
    "=AG2",
    "Parent job formula AP2 must remain intact"
  );
});

test("Step 2: buildEmptyProjectChildRowClearWrites_ and cleanupEmptyTrailingProjectChildRows_ clear invoice & expense slot cells without touching Pipeline AU:AV/BB:BC", () => {
  // Confirmed tab via buildEmptyProjectChildRowClearWrites_
  const confAllRows = [makeConfirmedHeaders(110), makeBlankRow(110), makeBlankRow(110)];
  confAllRows[1][0] = "Yondr | Editorial";
  confAllRows[1][1] = "Editorial work - May 2026";
  confAllRows[1][32] = 3756.3;
  confAllRows[2][0] = "Yondr | Editorial";
  confAllRows[2][1] = "Editorial work - May 2026";
  confAllRows[2][34] = "Yes";

  const confGroup = {
    parentRowNum: 2,
    lastRowNum: 3,
    allRowNums: [2, 3],
    allRows: confAllRows,
  };
  const confRes = buildEmptyProjectChildRowClearWrites_(confGroup, "Confirmed");
  assert.deepEqual(confRes.trailingEmptyChildRows, [3]);
  const confRanges = confRes.clearWrites.map((w) => w.range);
  assert.ok(confRanges.includes("Confirmed!A3:B3"));
  assert.ok(confRanges.includes("Confirmed!AI3"));
  assert.ok(confRanges.includes("Confirmed!AP3:AV3"));
  assert.ok(confRanges.includes("Confirmed!AW3:BC3"));
  assert.ok(confRanges.includes("Confirmed!BD3:BJ3"));
  assert.ok(confRanges.includes("Confirmed!BX3:CD3"));
  assert.ok(confRanges.includes("Confirmed!CE3:CK3"));
  assert.ok(confRanges.includes("Confirmed!CL3:CR3"));

  // Pipeline tab via cleanupEmptyTrailingProjectChildRows_ (must use 5-col invoice slots, NOT AU:AV / BB:BC)
  const pipeVals = [makeConfirmedHeaders(110), makeBlankRow(110), makeBlankRow(110)];
  const pipeForms = [makeConfirmedHeaders(110), makeBlankRow(110), makeBlankRow(110)];
  pipeVals[1][0] = "Yondr | Editorial";
  pipeVals[1][1] = "ESG Project";
  pipeVals[1][32] = 5000;
  pipeVals[2][0] = "Yondr | Editorial";
  pipeVals[2][1] = "ESG Project";
  pipeVals[2][34] = "Yes";
  pipeVals[2][46] = "KEEP_AU";
  pipeVals[2][53] = "KEEP_BB";
  pipeForms[2][41] = "=AG3";

  const pipeTab = new NativeGridTab({
    name: "Pipeline",
    valuesGrid: pipeVals.map((r) => [...r]),
    formulasGrid: pipeForms.map((r) => [...r]),
    notesGrid: {},
  });
  const clearedRanges = [];
  const cleaned = cleanupEmptyTrailingProjectChildRows_(
    pipeTab,
    "Pipeline",
    pipeVals,
    1,
    1,
    { colClient: 0, colJobName: 1, colVAT: 34, colType: 35, colStart: 37, colRevenue: 32 },
    clearedRanges,
    []
  );
  assert.equal(cleaned, 1);
  assert.ok(clearedRanges.includes("AP3:AT3"));
  assert.ok(clearedRanges.includes("AW3:BA3"));
  assert.ok(clearedRanges.includes("BD3:BH3"));
  assert.ok(clearedRanges.includes("BX3:CD3"));
  assert.equal(clearedRanges.some((r) => /AU|AV|BB|BC/.test(r)), false, "Pipeline non-slot cols AU:AV/BB:BC must not be cleared");

  // Direct tab.clearRange mode also wipes formulasGrid =AG3 while keeping AU3/BB3
  const pipeValsDirect = [makeConfirmedHeaders(110), makeBlankRow(110), makeBlankRow(110)];
  pipeValsDirect[1][0] = "Yondr | Editorial";
  pipeValsDirect[1][1] = "ESG Project";
  pipeValsDirect[1][32] = 5000;
  pipeValsDirect[2][0] = "Yondr | Editorial";
  pipeValsDirect[2][1] = "ESG Project";
  pipeValsDirect[2][34] = "Yes";
  pipeValsDirect[2][46] = "KEEP_AU";
  pipeValsDirect[2][53] = "KEEP_BB";
  const pipeTabDirect = new NativeGridTab({
    name: "Pipeline",
    valuesGrid: pipeValsDirect,
    formulasGrid: pipeForms.map((r) => [...r]),
    notesGrid: {},
  });
  const cleanedDirect = cleanupEmptyTrailingProjectChildRows_(
    pipeTabDirect,
    "Pipeline",
    pipeTabDirect.getValues(),
    1,
    1,
    { colClient: 0, colJobName: 1, colVAT: 34, colType: 35, colStart: 37, colRevenue: 32 },
    null,
    []
  );
  assert.equal(cleanedDirect, 1);
  assert.equal(pipeTabDirect.getFormula(3, 42), "", "AP3 formula =AG3 cleared on child row retirement");
  assert.equal(pipeTabDirect.getValue(3, 47), "KEEP_AU");
  assert.equal(pipeTabDirect.getValue(3, 54), "KEEP_BB");
});

test("Step 3: Ghost slots are pruned during layout packing/sync and child->parent =AG46->=AG45 scalar rebinding is forbidden while whole-job shifts still rewrite", async () => {
  const clientId = makeSyntheticUuid(9002);
  const clientName = "Client Ghost Step3";
  const jobId = makeSyntheticUuid(9010);
  const realInvId = makeSyntheticUuid(9011);
  const ghostInvId = makeSyntheticUuid(9012);

  const ghostInv = {
    id: ghostInvId,
    client_id: clientId,
    job_id: jobId,
    row_offset: 1,
    slot_index: 0,
    slot_order: 1,
    amount: 0,
    invoice_ref: "",
    send_date: "",
    status: "",
    of_which_recharged: 0,
    cost_month: "",
    is_placeholder: true,
    custom_formulas: { "0": "=AG46" },
    cell_notes: {},
    field_notes: {},
  };
  assert.equal(isEmptyGhostFormulaSlot_(ghostInv, "invoice"), true);
  assert.equal(
    isEmptyGhostFormulaSlot_({ ...ghostInv, row_offset: 0, custom_formulas: { "0": "=$AG68*0.5" } }, "invoice"),
    false,
    "Parent-row £0 formulas are never treated as child-row ghosts"
  );

  // packTabJobsToVirtualLayout strips ghost and keeps childRowCount = 0
  const job = {
    id: jobId,
    client_id: clientId,
    client_name: clientName,
    tab_type: "confirmed",
    sheet_row_num: 45,
    sheet_child_row_count: 1,
    customer_name: "Yondr | Editorial",
    job_name: "Editorial work - May 2026",
    revenue: 3756.3,
    extra_fields: {},
    custom_formulas: {},
    cell_notes: {},
  };
  const realInv = {
    id: realInvId,
    client_id: clientId,
    job_id: jobId,
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    amount: 3756.3,
    invoice_ref: "9562",
    send_date: "28-May-26",
    status: "Paid",
    of_which_recharged: 0,
    cost_month: "",
    is_placeholder: false,
    custom_formulas: { "0": "=AG45" },
    cell_notes: {},
    field_notes: {},
  };
  const packed = packTabJobsToVirtualLayout({
    jobs: [job],
    invoicesByJobId: new Map([[jobId, [realInv, ghostInv]]]),
    expensesByJobId: new Map(),
    retainerPeriodsByJobId: new Map(),
    seriesById: new Map(),
    honorPinnedBridgeLayout: false,
    startRowNum: 45,
  });
  assert.equal(packed[0].childRowCount, 0);
  assert.equal(packed[0].invPlacements.length, 1);
  assert.equal(packed[0].invPlacements[0].invoice.id, realInvId);

  // Full syncJobBridgeLayoutAfterDirectWrite deletes the ghost and shrinks child count
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId: "sheet-ghost-step3",
          masterSheetId: "master-ghost-step3",
          modes: { sheet_bridge_mode: "live", jobs_mode: "relational", phase8_mode: "pure_relational" },
        }),
      ],
      pulse_jobs: [job],
      pulse_job_invoices: [realInv, ghostInv],
      pulse_job_expenses: [],
      pulse_sheet_bridge_layout_map: [
        {
          id: makeSyntheticUuid(9020),
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          entity_type: "job",
          entity_id: jobId,
          parent_entity_id: null,
          sheet_row_num: 45,
          child_row_count: 1,
          row_offset: 0,
          slot_index: null,
        },
        {
          id: makeSyntheticUuid(9021),
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          entity_type: "job_invoice",
          entity_id: ghostInvId,
          parent_entity_id: jobId,
          sheet_row_num: 46,
          child_row_count: 0,
          row_offset: 1,
          slot_index: 0,
          sheet_cell_formulas: { "0": "=AG46" },
        },
      ],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const ctx = { clientId, clientName, sheetBridgeMode: "live" };
  const syncRes = await syncJobBridgeLayoutAfterDirectWrite(supabase, ctx, {
    tabName: "Confirmed",
    jobId,
    repackSlots: true,
  });
  assert.equal(syncRes.synced, true);
  assert.equal(syncRes.childRowCount, 0);
  const invRowsAfter = supabase.__getRows("pulse_job_invoices");
  assert.equal(invRowsAfter.length, 1);
  assert.equal(invRowsAfter[0].id, realInvId);

  // Whole-job row shift (e.g. Confirmed Row 45 -> Row 2 via repackClientBridgeLayoutMap) STILL rewrites =AG45 -> =AG2
  const dummyRealChild = {
    id: makeSyntheticUuid(9013),
    client_id: clientId,
    client_name: clientName,
    job_id: jobId,
    row_offset: 1,
    slot_index: 0,
    slot_order: 1,
    amount: 0,
    invoice_ref: "9563", // real non-ghost item shifting from off=1 -> off=0
    send_date: "29-May-26",
    status: "Sent",
    of_which_recharged: 0,
    cost_month: "",
    is_placeholder: false,
    custom_formulas: { "0": "=AG46" }, // self-scalar ref from child row must be dropped instead of rebonding to parent
    cell_notes: {},
    field_notes: {},
  };
  supabase.__setRows("pulse_job_invoices", [realInv, dummyRealChild]);
  const repackRes = await repackClientBridgeLayoutMap(ctx, {
    tabNames: ["Confirmed"],
    recompute: false,
  });
  assert.equal(repackRes.success, true);
  const repackedInvs = supabase.__getRows("pulse_job_invoices");
  const shiftedParentInv = repackedInvs.find((i) => i.id === realInvId);
  const shiftedChildInv = repackedInvs.find((i) => i.id === dummyRealChild.id);
  assert.equal(shiftedParentInv.custom_formulas["0"], "=AG45");
  assert.equal(shiftedChildInv.row_offset, 0);
  assert.equal(shiftedChildInv.custom_formulas["0"], undefined, "Child->parent =AG46->=AG45 rebind must be blocked");
});

test("Step 4: computeThreeWayTabMerge breaks the blank->blank formula pull loop while keeping legitimate active-row formulas", () => {
  const headers = makeConfirmedHeaders(96);
  const baseRow45 = makeBlankRow(96);
  baseRow45[0] = "Yondr | Editorial";
  baseRow45[1] = "Editorial work - May 2026";
  baseRow45[32] = 3756.3;
  baseRow45[41] = 3756.3;
  baseRow45[42] = "9562";

  const baseRow46 = makeBlankRow(96);
  const sheetVal46 = makeBlankRow(96);
  const sheetForm46 = makeBlankRow(96);
  sheetForm46[41] = "=AG46"; // stray formula on empty Row 46 evaluating to ""

  const mergeGhost = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: [headers, baseRow45, baseRow46],
    sheetValues: [headers, baseRow45, sheetVal46],
    sheetFormulas: [headers, baseRow45, sheetForm46],
    supaValues: [headers, baseRow45, baseRow46],
    supaFormulas: [headers, baseRow45, baseRow46],
    allowInbound: true,
  });
  assert.equal(mergeGhost.inboundCellChanges.length, 0, "Empty Row 46 AP46='=AG46' must NOT trigger inbound pull");
  assert.equal(mergeGhost.outboundCellChanges.length, 0);

  // Legitimate human formula on active Row 45 (AG45=3756.3, AP45='=AG45') STILL pulls inbound when Supabase lacked the formula
  const sheetForm45 = [...baseRow45];
  sheetForm45[41] = "=AG2";
  const mergeHuman = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: [headers, baseRow45],
    sheetValues: [headers, baseRow45],
    sheetFormulas: [headers, sheetForm45],
    supaValues: [headers, baseRow45],
    supaFormulas: [headers, baseRow45],
    allowInbound: true,
  });
  assert.equal(mergeHuman.inboundCellChanges.length, 1);
  assert.equal(mergeHuman.inboundCellChanges[0].cellA1, "AP2");

  assert.equal(
    isHarmlessEmptySlotFormulaDrift_({
      tabName: "Confirmed",
      r: 2,
      c: 41,
      baseVal: "",
      sheetVal: "",
      sheetForm: "=AG3",
      supaVal: "",
      supaForm: "",
      sRow: sheetVal46,
      sfRow: sheetForm46,
    }),
    true
  );
});

test("Step 5: Watchdog flags ghost formula-only slots and duplicate =AG/=AH clones", async () => {
  const clientId = makeSyntheticUuid(9050);
  const clientName = "Client Watchdog Ghost";
  const jobId = makeSyntheticUuid(9051);
  const headers = makeConfirmedHeaders(96);
  const row45 = makePopulatedJobRow(2, {
    client: "Yondr | Editorial",
    jobName: "Editorial work - May 2026",
    revenue: 3756.3,
    colCount: 96,
  });

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId: "sheet-watchdog-ghost",
          masterSheetId: "master-watchdog-ghost",
          modes: { status: "live", sheet_bridge_mode: "live", phase8_mode: "pure_relational" },
        }),
      ],
      client_setup_state: [{ client_name: clientName, setup_status: "completed" }],
      pulse_jobs: [
        {
          id: jobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 45,
          sheet_child_row_count: 1,
          customer_name: "Yondr | Editorial",
          job_name: "Editorial work - May 2026",
          revenue: 3756.3,
          extra_fields: {},
        },
      ],
      pulse_job_invoices: [
        {
          id: makeSyntheticUuid(9052),
          client_id: clientId,
          job_id: jobId,
          row_offset: 0,
          slot_index: 0,
          amount: 3756.3,
          invoice_ref: "9562",
          is_placeholder: false,
          custom_formulas: { "0": "=AG45" },
        },
        {
          id: makeSyntheticUuid(9053),
          client_id: clientId,
          job_id: jobId,
          row_offset: 0,
          slot_index: 1,
          amount: 3756.3,
          invoice_ref: "",
          is_placeholder: true,
          custom_formulas: { "0": "=AG45" },
        },
        {
          id: makeSyntheticUuid(9054),
          client_id: clientId,
          job_id: jobId,
          row_offset: 1,
          slot_index: 0,
          amount: 0,
          invoice_ref: "",
          is_placeholder: true,
          custom_formulas: { "0": "=AG46" },
        },
      ],
      pulse_job_expenses: [],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          row_count: 2,
          col_count: 96,
          base_values_grid: [headers, row45.vals],
          formulas_blueprint: [headers, row45.forms],
          notes_meta: {},
          updated_at: new Date().toISOString(),
        },
      ],
    },
  });
  invalidateSystemHealthCache();

  const telemetry = await collectAndPersistSystemIntegrityTelemetry({ sb: supabase });
  assert.equal(telemetry.ghostSlotIssues.length, 1);
  assert.equal(telemetry.ghostSlotIssues[0].clientName, clientName);
  assert.equal(telemetry.ghostSlotIssues[0].ghostCount, 1);
  assert.equal(telemetry.ghostSlotIssues[0].duplicateCloneCount, 1);

  const summary = await getSystemHealthSummary({ bypassCache: true });
  const issue = summary.issues.find((i) => i.id === "ghost_formula_slots");
  assert.ok(issue, "Watchdog summary surfaces ghost_formula_slots issue");
  assert.equal(issue.severity, "critical");
  assert.equal(issue.immediateEmail, true);
});
