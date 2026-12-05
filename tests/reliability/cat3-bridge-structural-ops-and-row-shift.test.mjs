import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  makeSyntheticUuid,
  makeClientRowRecord,
  makeConfirmedHeaders,
  makePopulatedJobRow,
  buildPureRelationalPhase9TenantFixture,
} from "./fixtures/format-v2-snapshots.mjs";

const {
  detectOutboundRowShiftHazard_,
  computeThreeWayTabMerge,
  applyCoreRowShiftOpsToTabBaseline_,
  reconcileCosmeticGroupRequestsAgainstLiveGroups,
  buildOutgNotesMirrorUpdates,
  recordBridgeStructuralRequests,
  checkAndSyncClientSheetBridge,
  repackIdleBridgedClientSheetsIfDue,
} = await import("../../services/clientSheetBridgeService.js");
const {
  commitDirectRelationalProjectionToEngine_,
  invalidateMasterEngineCache,
  resolveSupabaseSheetContext,
} = await import("../../services/masterEngineService.js");
const { invalidateClientNativeCalcCache } = await import("../../services/nativeClientCalcService.js");
const { ungroupClearedProjectRowsIfNeeded_ } = await import("../../services/workspaces.js");
const {
  packTabJobsToVirtualLayout,
  reconcileInboundSheetJobSlotsWithBridgeMap,
  rewriteSheetFormulaForRowAndSlotShift,
} = await import("../../services/phase8BridgeLayoutService.js");

function makeJobRowsGrid(count, { offsetShift = 0, prefix = "Job" } = {}) {
  const vals = [makeConfirmedHeaders(50), new Array(50).fill("")];
  const forms = [new Array(50).fill(""), new Array(50).fill("")];
  for (let i = 0; i < offsetShift; i++) {
    vals.push(new Array(50).fill(""));
    forms.push(new Array(50).fill(""));
  }
  for (let i = 0; i < count; i++) {
    const p = makePopulatedJobRow(vals.length + 1, {
      client: `Client ${i + 1}`,
      jobName: `${prefix} ${i + 1}`,
      revenue: 1000 + i * 100,
      colCount: 50,
    });
    vals.push(p.vals);
    forms.push(p.forms);
  }
  return { vals, forms };
}

test("F3.1 (Guarded): detectOutboundRowShiftHazard_ catches all 7 tabs, >5 row shifts, and 1-4 row shifts; checkAndSyncClientSheetBridge trips BEFORE inbound commit", async () => {
  // 1. Guards Outgoings, Salaries, Budget, NBtoFind, Cash
  const outgGrid = Array.from({ length: 15 }, (_, r) => [`Vendor ${r}`, r * 100]);
  const outgShifted = [[], [], [], ...outgGrid];
  const outgDiffs = Array.from({ length: 10 }, (_, i) => ({ row0: i + 2, col0: 0, oldVal: "A", newVal: "B" }));
  // Note: Outgoings minRow0 is 12, Salaries minRow0 is 3, Budget minRow0 is 58, NBtoFind minRow0 is 0, Cash minRow0 is 0
  const tabCases = [
    {
      tabName: "Outgoings",
      supaValues: Array.from({ length: 25 }, (_, r) => [r >= 12 ? `Vendor ${r}` : "", r * 100]),
      sheetValues: [
        ...Array.from({ length: 12 }, () => ["", ""]),
        [], [], [],
        ...Array.from({ length: 13 }, (_, r) => [`Vendor ${r + 12}`, (r + 12) * 100]),
      ],
      diffs: Array.from({ length: 6 }, (_, i) => ({ row0: i + 12, col0: 0, oldVal: "A", newVal: "B" })),
    },
    {
      tabName: "Salaries",
      supaValues: Array.from({ length: 15 }, (_, r) => [r >= 3 ? `Emp ${r}` : "", "Role"]),
      sheetValues: [[], [], [], [], [], [], ...Array.from({ length: 12 }, (_, r) => [`Emp ${r + 3}`, "Role"])],
      diffs: Array.from({ length: 6 }, (_, i) => ({ row0: i + 3, col0: 0, oldVal: "A", newVal: "B" })),
    },
    {
      tabName: "Budget",
      supaValues: Array.from({ length: 70 }, (_, r) => [r >= 58 ? `Cat ${r}` : "", "Type"]),
      sheetValues: [
        ...Array.from({ length: 58 }, () => ["", ""]),
        [], [], [],
        ...Array.from({ length: 12 }, (_, r) => [`Cat ${r + 58}`, "Type"]),
      ],
      diffs: Array.from({ length: 6 }, (_, i) => ({ row0: i + 58, col0: 0, oldVal: "A", newVal: "B" })),
    },
    {
      tabName: "NBtoFind",
      supaValues: outgGrid,
      sheetValues: outgShifted,
      diffs: outgDiffs,
    },
    {
      tabName: "Cash",
      supaValues: outgGrid,
      sheetValues: outgShifted,
      diffs: outgDiffs,
    },
  ];
  for (const tc of tabCases) {
    const res = detectOutboundRowShiftHazard_(tc.tabName, {
      outboundCellChanges: tc.diffs,
      formulaCellsProtectedCount: 10,
      supaValues: tc.supaValues,
      sheetValues: tc.sheetValues,
    });
    assert.equal(res.tripped, true, `F3.1: ${tc.tabName} trips row-shift circuit breaker`);
  }

  // 2. Catches 6+ row shift on Confirmed
  const supa6 = makeJobRowsGrid(6, { offsetShift: 0 });
  const sheet6 = makeJobRowsGrid(6, { offsetShift: 6 });
  const diffs6 = Array.from({ length: 6 }, (_, i) => ({ row0: i + 2, col0: 0, oldVal: "", newVal: `Client ${i + 1}` }));
  const res6 = detectOutboundRowShiftHazard_("Confirmed", {
    outboundCellChanges: diffs6,
    formulaCellsProtectedCount: 4,
    supaValues: supa6.vals,
    sheetValues: sheet6.vals,
  });
  assert.equal(res6.tripped, true, "F3.1: 6-row shift detected beyond [-5..+5]");
  assert.equal(res6.shiftedMatchCount, 6);
  assert.equal(res6.dominantOffset, 6);

  // 3. Catches small 2-row shift
  const supa2 = makeJobRowsGrid(2, { offsetShift: 0 });
  const sheet2 = makeJobRowsGrid(2, { offsetShift: 1 });
  const diffs2 = [
    { row0: 2, col0: 0, oldVal: "", newVal: "Client 1" },
    { row0: 3, col0: 0, oldVal: "", newVal: "Client 2" },
  ];
  const res2 = detectOutboundRowShiftHazard_("Confirmed", {
    outboundCellChanges: diffs2,
    formulaCellsProtectedCount: 2,
    supaValues: supa2.vals,
    sheetValues: sheet2.vals,
  });
  assert.equal(res2.tripped, true, "F3.1: Small 2-row shift trips row-shift circuit breaker");

  // 3b. Does NOT false-positive on same-client duplicate job renames + new append with distinct invoice/project anchors
  const makeSparseRow = (len = 96) => new Array(len).fill("");
  const sheetThrive3 = [makeSparseRow(), makeSparseRow()];
  const supaThrive3 = [makeSparseRow(), makeSparseRow()];
  while (sheetThrive3.length <= 401) {
    sheetThrive3.push(makeSparseRow());
    supaThrive3.push(makeSparseRow());
  }
  sheetThrive3[398][0] = "Usercentrics A/S";
  sheetThrive3[398][1] = "Reverse Charge";
  sheetThrive3[398][2] = "2238-1";
  sheetThrive3[398][42] = "INV-2238";
  sheetThrive3[399][0] = "Usercentrics A/S";
  sheetThrive3[399][1] = "Reverse Charge";
  sheetThrive3[399][2] = "2239-1";
  sheetThrive3[399][42] = "INV-2239";

  supaThrive3[398][0] = "Usercentrics A/S";
  supaThrive3[398][1] = "Reverse Charge 2";
  supaThrive3[398][2] = "2238-1";
  supaThrive3[398][42] = "INV-2238";
  supaThrive3[399][0] = "Usercentrics A/S";
  supaThrive3[399][1] = "Reverse Charge 3";
  supaThrive3[399][2] = "2239-1";
  supaThrive3[399][42] = "INV-2239";
  supaThrive3[400][0] = "Usercentrics A/S";
  supaThrive3[400][1] = "Reverse Charge";
  supaThrive3[400][2] = "2240-1";
  supaThrive3[400][42] = "INV-2240";

  const resThrive3 = detectOutboundRowShiftHazard_("Confirmed", {
    outboundCellChanges: [
      { row0: 398, col0: 1, oldVal: "Reverse Charge", newVal: "Reverse Charge 2" },
      { row0: 399, col0: 1, oldVal: "Reverse Charge", newVal: "Reverse Charge 3" },
      { row0: 400, col0: 0, oldVal: "", newVal: "Usercentrics A/S" },
      { row0: 400, col0: 1, oldVal: "", newVal: "Reverse Charge" },
    ],
    formulaCellsProtectedCount: 1,
    supaValues: supaThrive3,
    sheetValues: sheetThrive3,
  });
  assert.equal(resThrive3.tripped, false, "F3.1: Renamed sibling rows + newly appended duplicate-named job do not trip circuit breaker");
  assert.equal(resThrive3.shiftedMatchCount, 0);

  // 3c. Intermediate 2-row rename + new append (row 400 unchanged, row 401 new with distinct invoice/project anchor)
  const supaThrive2 = supaThrive3.map((r) => [...r]);
  supaThrive2[399][1] = "Reverse Charge";
  const resThrive2 = detectOutboundRowShiftHazard_("Confirmed", {
    outboundCellChanges: [
      { row0: 398, col0: 1, oldVal: "Reverse Charge", newVal: "Reverse Charge 2" },
      { row0: 400, col0: 0, oldVal: "", newVal: "Usercentrics A/S" },
      { row0: 400, col0: 1, oldVal: "", newVal: "Reverse Charge" },
    ],
    formulaCellsProtectedCount: 0,
    supaValues: supaThrive2,
    sheetValues: sheetThrive3,
  });
  assert.equal(resThrive2.tripped, false, "F3.1: Unchanged sibling row + newly appended distinct-anchor row do not trip");
  assert.equal(resThrive2.shiftedMatchCount, 0);

  // 3d. Real shifted row sharing the same invoice/project anchor STILL trips circuit breaker
  const sheetRealShift = sheetThrive3.map((r) => [...r]);
  sheetRealShift[399][42] = "INV-2240";
  const supaRealShift = supaThrive3.map((r) => [...r]);
  supaRealShift[399] = makeSparseRow();
  const resRealAnchorShift = detectOutboundRowShiftHazard_("Confirmed", {
    outboundCellChanges: [
      { row0: 400, col0: 0, oldVal: "", newVal: "Usercentrics A/S" },
      { row0: 400, col0: 1, oldVal: "", newVal: "Reverse Charge" },
    ],
    formulaCellsProtectedCount: 0,
    supaValues: supaRealShift,
    sheetValues: sheetRealShift,
  });
  assert.equal(resRealAnchorShift.tripped, true, "F3.1: Real shifted row sharing anchor INV-2240 trips circuit breaker");
  assert.equal(resRealAnchorShift.shiftedMatchCount, 1);
  assert.equal(resRealAnchorShift.dominantOffset, -1);

  // 3e. Anchorless Pipeline duplicate-named job renamed in place + new append does NOT trip when high-signal payload matches
  const pipeSheet = [makeSparseRow(), makeSparseRow(), makeSparseRow(), makeSparseRow(), makeSparseRow()];
  const pipeSupa = [makeSparseRow(), makeSparseRow(), makeSparseRow(), makeSparseRow(), makeSparseRow()];
  pipeSheet[2][0] = "Acme Ltd";
  pipeSheet[2][1] = "Retainer";
  pipeSheet[2][32] = "5000";
  pipeSheet[2][37] = "1-Jan-26";

  pipeSupa[2][0] = "Acme Ltd";
  pipeSupa[2][1] = "Retainer (Phase 1)";
  pipeSupa[2][32] = "5000";
  pipeSupa[2][37] = "1-Jan-26";
  pipeSupa[3][0] = "Acme Ltd";
  pipeSupa[3][1] = "Retainer";
  pipeSupa[3][32] = "7500";
  pipeSupa[3][37] = "1-Feb-26";

  const resPipeRename = detectOutboundRowShiftHazard_("Pipeline", {
    outboundCellChanges: [
      { row0: 2, col0: 1, oldVal: "Retainer", newVal: "Retainer (Phase 1)" },
      { row0: 3, col0: 0, oldVal: "", newVal: "Acme Ltd" },
      { row0: 3, col0: 1, oldVal: "", newVal: "Retainer" },
    ],
    formulaCellsProtectedCount: 0,
    supaValues: pipeSupa,
    sheetValues: pipeSheet,
  });
  assert.equal(resPipeRename.tripped, false, "F3.1: Anchorless Pipeline in-place rename + append does not false-positive");
  assert.equal(resPipeRename.shiftedMatchCount, 0);

  // 3f. Real 1-row shift of anchorless Pipeline jobs STILL trips circuit breaker
  const pipeRealShiftSupa = [makeSparseRow(), makeSparseRow(), makeSparseRow(), makeSparseRow(), makeSparseRow()];
  pipeRealShiftSupa[3][0] = "Acme Ltd";
  pipeRealShiftSupa[3][1] = "Retainer";
  pipeRealShiftSupa[3][32] = "5000";
  pipeRealShiftSupa[3][37] = "1-Jan-26";
  const resPipeRealShift = detectOutboundRowShiftHazard_("Pipeline", {
    outboundCellChanges: [
      { row0: 3, col0: 0, oldVal: "", newVal: "Acme Ltd" },
      { row0: 3, col0: 1, oldVal: "", newVal: "Retainer" },
    ],
    formulaCellsProtectedCount: 0,
    supaValues: pipeRealShiftSupa,
    sheetValues: pipeSheet,
  });
  assert.equal(resPipeRealShift.tripped, true, "F3.1: Real 1-row shift of anchorless Pipeline row trips circuit breaker");
  assert.equal(resPipeRealShift.dominantOffset, -1);

  // 3g. Salaries placeholder rename in place + new placeholder append does NOT trip, whereas real shift DOES trip
  const makeSalRow = (len = 24) => new Array(len).fill("");
  const salSheet = Array.from({ length: 10 }, () => makeSalRow());
  const salSupa = Array.from({ length: 10 }, () => makeSalRow());
  salSheet[4][0] = "TBC";
  salSheet[4][1] = "Developer";
  salSheet[4][4] = "50000";
  salSheet[4][12] = "4166.67";

  salSupa[4][0] = "Alice Smith";
  salSupa[4][1] = "Developer";
  salSupa[4][4] = "50000";
  salSupa[4][12] = "4166.67";
  salSupa[5][0] = "TBC";
  salSupa[5][1] = "Developer";
  salSupa[5][4] = "55000";
  salSupa[5][12] = "4583.33";

  const resSalRename = detectOutboundRowShiftHazard_("Salaries", {
    outboundCellChanges: [
      { row0: 4, col0: 0, oldVal: "TBC", newVal: "Alice Smith" },
      { row0: 5, col0: 0, oldVal: "", newVal: "TBC" },
      { row0: 5, col0: 1, oldVal: "", newVal: "Developer" },
    ],
    formulaCellsProtectedCount: 0,
    supaValues: salSupa,
    sheetValues: salSheet,
  });
  assert.equal(resSalRename.tripped, false, "F3.1: Salaries in-place placeholder rename + append does not false-positive");

  const salShiftSupa = Array.from({ length: 10 }, () => makeSalRow());
  salShiftSupa[5][0] = "TBC";
  salShiftSupa[5][1] = "Developer";
  salShiftSupa[5][4] = "50000";
  const resSalShift = detectOutboundRowShiftHazard_("Salaries", {
    outboundCellChanges: [
      { row0: 5, col0: 0, oldVal: "", newVal: "TBC" },
      { row0: 5, col0: 1, oldVal: "", newVal: "Developer" },
    ],
    formulaCellsProtectedCount: 0,
    supaValues: salShiftSupa,
    sheetValues: salSheet,
  });
  assert.equal(resSalShift.tripped, true, "F3.1: Real Salaries row shift STILL trips circuit breaker");

  // 3h. Outgoings rename sharing {App ID: ...} note + new append does NOT trip, whereas real shift DOES trip
  const makeOutgRow = (len = 24) => new Array(len).fill("");
  const outgSheet = Array.from({ length: 20 }, () => makeOutgRow());
  const outgSupa = Array.from({ length: 20 }, () => makeOutgRow());
  outgSheet[14][0] = "Contractor A";
  outgSheet[14][1] = "Yes";
  outgSheet[14][6] = "1200";
  outgSupa[14][0] = "Contractor A Ltd";
  outgSupa[14][1] = "Yes";
  outgSupa[14][6] = "1200";
  outgSupa[15][0] = "Contractor A";
  outgSupa[15][1] = "Yes";
  outgSupa[15][6] = "900";
  const resOutgRename = detectOutboundRowShiftHazard_("Outgoings", {
    outboundCellChanges: [
      { row0: 14, col0: 0, oldVal: "Contractor A", newVal: "Contractor A Ltd" },
      { row0: 15, col0: 0, oldVal: "", newVal: "Contractor A" },
    ],
    formulaCellsProtectedCount: 0,
    supaValues: outgSupa,
    sheetValues: outgSheet,
    supaNotes: { "14:6": "Work\n{App ID: exp-100}" },
    sheetNotes: { "14:6": "Work\n{App ID: exp-100}" },
  });
  assert.equal(resOutgRename.tripped, false, "F3.1: Outgoings row rename sharing App ID note + append does not false-positive");

  const outgShiftSupa = Array.from({ length: 20 }, () => makeOutgRow());
  outgShiftSupa[15][0] = "Contractor A";
  outgShiftSupa[15][1] = "Yes";
  const resOutgShift = detectOutboundRowShiftHazard_("Outgoings", {
    outboundCellChanges: [{ row0: 15, col0: 0, oldVal: "", newVal: "Contractor A" }],
    formulaCellsProtectedCount: 0,
    supaValues: outgShiftSupa,
    sheetValues: outgSheet,
    supaNotes: { "15:6": "Work\n{App ID: exp-100}" },
    sheetNotes: { "14:6": "Work\n{App ID: exp-100}" },
  });
  assert.equal(resOutgShift.tripped, true, "F3.1: Real Outgoings row shift sharing App ID note STILL trips circuit breaker");

  // 4. checkAndSyncClientSheetBridge commits inbound writes to Supabase BEFORE tripping hazard on Confirmed
  const clientName = "Client Cat3 F31";
  const clientId = makeSyntheticUuid(3101);
  const clientSheetId = "sheet-cat3-f31-client";
  const masterSheetId = "sheet-cat3-f31-master";

  const baseConf = makeJobRowsGrid(6, { offsetShift: 0 });
  const supaConf = makeJobRowsGrid(6, { offsetShift: 0 });
  const sheetConf = makeJobRowsGrid(6, { offsetShift: 1 }); // shifted down 1 row on sheet
  // Add an inbound change on Pipeline so shouldApplyInboundNow is true for Pipeline while Confirmed trips outbound hazard
  const basePipe = makeJobRowsGrid(2, { offsetShift: 0, prefix: "Pipe" });
  const sheetPipe = makeJobRowsGrid(2, { offsetShift: 0, prefix: "Pipe" });
  sheetPipe.vals[2][1] = "Inbound Edited Pipe Job";

  // Make Confirmed formula cells protected in sheetConf (non-editable system formula col 12) vs supaConf
  for (let r = 2; r < 9; r++) {
    sheetConf.forms[r][12] = `=AG${r + 1}`;
    sheetConf.vals[r][12] = 1000;
  }

  const pulseJobsSeed = [];
  for (let i = 0; i < 6; i++) {
    pulseJobsSeed.push({
      id: makeSyntheticUuid(3900 + i),
      client_id: clientId,
      client_name: clientName,
      tab_type: "confirmed",
      sheet_row_num: i + 3,
      sheet_child_row_count: 0,
      customer_name: `Client ${i + 1}`,
      job_name: `Job ${i + 1}`,
      revenue: 1000 + i * 100,
      status: "Confirmed",
      extra_fields: {},
    });
  }
  for (let i = 0; i < 2; i++) {
    pulseJobsSeed.push({
      id: makeSyntheticUuid(3950 + i),
      client_id: clientId,
      client_name: clientName,
      tab_type: "pipeline",
      sheet_row_num: i + 3,
      sheet_child_row_count: 0,
      customer_name: `Client ${i + 1}`,
      job_name: `Pipe ${i + 1}`,
      revenue: 1000 + i * 100,
      status: "Pipeline",
      extra_fields: {},
    });
  }

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { sheet_bridge_mode: "live", jobs_mode: "grid", jobs_read_mode: "grid" },
        }),
      ],
      pulse_jobs: pulseJobsSeed,
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          row_count: supaConf.vals.length,
          col_count: 50,
          base_values_grid: supaConf.vals,
          formulas_blueprint: supaConf.forms,
          notes_meta: {},
          updated_at: "2026-12-01T00:00:00.000Z",
        },
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Pipeline",
          row_count: basePipe.vals.length,
          col_count: 50,
          base_values_grid: basePipe.vals,
          formulas_blueprint: basePipe.forms,
          notes_meta: {},
          updated_at: "2026-12-01T00:00:00.000Z",
        },
      ],
      pulse_sheet_bridge_baselines: [
        {
          client_id: clientId,
          client_name: clientName,
          drive_version: "1",
          note_bounds_version: 2,
          tabs: {
            Confirmed: { values: sheetConf.vals, notes: {} },
            Pipeline: { values: basePipe.vals, notes: {} },
          },
        },
      ],
    },
    sheetsBooks: {
      [clientSheetId]: {
        tabs: {
          Confirmed: { sheetId: 1, values: sheetConf.vals, formulas: sheetConf.forms, rowCount: 30, colCount: 50 },
          Pipeline: { sheetId: 2, values: sheetPipe.vals, formulas: sheetPipe.forms, rowCount: 30, colCount: 50 },
        },
      },
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  // Trigger outbound diffs by mutating supaConf (rows 2..7) relative to baseline/sheetConf (shifted at 3..8)
  const bps = supabase.__getRows("pulse_client_tab_blueprints");
  const confBp = bps.find((b) => b.tab_name === "Confirmed");
  for (let r = 2; r < 8; r++) {
    confBp.base_values_grid[r][12] = 9999; // triggers formulaCellsProtectedCount on sheetConf col 12
  }
  supabase.__setRows("pulse_client_tab_blueprints", bps);

  await assert.rejects(
    () => checkAndSyncClientSheetBridge(clientName, { direction: "both", force: true }),
    /Row-shift circuit breaker tripped/
  );

  // Inbound Pipeline edit was NOT committed because outbound row-shift breaker tripped BEFORE inbound writes!
  const afterBps = supabase.__getRows("pulse_client_tab_blueprints");
  const pipeAfter = afterBps.find((b) => b.tab_name === "Pipeline");
  assert.equal(
    pipeAfter.base_values_grid[2][1],
    "Pipe 1",
    "F3.1: Inbound edit was NOT committed when pre-write outbound row-shift breaker tripped"
  );
});

test("F3.2 (Guarded): ungroupClearedProjectRowsIfNeeded_ routes through virtual sheets proxy in live-bridge mode instead of rawSheets", async () => {
  const clientName = "Client Cat3 F32";
  const clientId = makeSyntheticUuid(3102);
  const clientSheetId = "sheet-cat3-f32-client";

  const { rawSheets } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId: "sheet-cat3-f32-master",
          modes: { client_mode: "supabase", sheet_bridge_mode: "live" },
        }),
      ],
    },
    sheetsBooks: {
      [clientSheetId]: {
        tabs: {
          Confirmed: {
            sheetId: 1,
            values: [["Client", "Job"], ["", ""], ["A", "B"], ["", ""], ["", ""]],
            rowGroups: [{ range: { sheetId: 1, dimension: "ROWS", startIndex: 3, endIndex: 5 }, depth: 1 }],
            hiddenRows: [3, 4],
            rowCount: 20,
            colCount: 10,
          },
        },
      },
    },
  });
  invalidateMasterEngineCache();

  // workspaces.js:12812 passes `{ clientSheetId: sheetIdClean }` to `resolveSupabaseSheetContext({ spreadsheetId })`
  // so supaCtx resolves null and falls back to `sheets` (when resolved, 12821 calls rawSheets directly).
  let virtualProxyCalls = 0;
  const spyVirtualSheets = {
    spreadsheets: {
      async get() {
        virtualProxyCalls++;
        return { data: { sheets: [] } };
      },
      async batchUpdate() {
        virtualProxyCalls++;
        return { data: {} };
      },
    },
  };

  await ungroupClearedProjectRowsIfNeeded_(spyVirtualSheets, clientSheetId, "Confirmed", [4, 5]);
  assert.equal(
    virtualProxyCalls,
    1,
    "F3.2: ungroupClearedProjectRowsIfNeeded_ routes through virtual sheets proxy"
  );
  assert.equal(rawSheets.__calls.length, 0);
});

test("F3.3 (Guarded): commitDirectRelationalProjectionToEngine_ and recordBridgeStructuralRequests accept plain { Confirmed: 1 } gid map", async () => {
  const clientName = "Client Cat3 F33";
  const clientId = makeSyntheticUuid(3103);
  const clientSheetId = "sheet-cat3-f33-client";

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId: "sheet-cat3-f33-master",
          modes: { client_mode: "supabase", sheet_bridge_mode: "live" },
        }),
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          row_count: 4,
          col_count: 10,
          base_values_grid: [makeConfirmedHeaders(10), new Array(10).fill(""), new Array(10).fill(""), new Array(10).fill("")],
          formulas_blueprint: [],
          notes_meta: {},
        },
      ],
      pulse_sheet_bridge_baselines: [
        {
          client_id: clientId,
          client_name: clientName,
          drive_version: "1",
          note_bounds_version: 2,
          tabs: {},
        },
      ],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  // 1. Direct call with plain { Confirmed: 1 } object succeeds without TypeError
  await recordBridgeStructuralRequests(
    clientName,
    [{ insertDimension: { range: { sheetId: 1, dimension: "ROWS", startIndex: 2, endIndex: 3 } } }],
    { Confirmed: 1 }
  );

  // 2. End-to-end commitDirectRelationalProjectionToEngine_ preserves & records structuralRequests
  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });
  await commitDirectRelationalProjectionToEngine_(ctx, ["Confirmed"], {
    structuralRequests: [
      { insertDimension: { range: { sheetId: 1, dimension: "ROWS", startIndex: 4, endIndex: 5 } } },
    ],
    sheetGidByTabName: { Confirmed: 1 },
    deferBackgroundRecompute: true,
  });

  const baselines = supabase.__getRows("pulse_sheet_bridge_baselines");
  const pending = baselines[0]?.tabs?.__pending_structural_ops || [];
  assert.equal(pending.length, 2, "F3.3: Structural requests resolved plain gid map and persisted durably");
});

test("F3.4 (Guarded): checkAndSyncClientSheetBridge fails closed when redisClient.isOpen=false on live outbound sync", async () => {
  const clientName = "Client Cat3 F34";
  const clientId = makeSyntheticUuid(3104);
  const clientSheetId = "sheet-cat3-f34-client";
  const baseConf = makeJobRowsGrid(3);

  resetOfflineHarness({
    redisOpen: false, // Redis offline!
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId: "sheet-cat3-f34-master",
          modes: { sheet_bridge_mode: "live", jobs_mode: "grid", jobs_read_mode: "grid" },
        }),
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          row_count: baseConf.vals.length,
          col_count: 50,
          base_values_grid: baseConf.vals,
          formulas_blueprint: baseConf.forms,
          notes_meta: {},
          updated_at: "2026-12-01T00:00:00.000Z",
        },
      ],
      pulse_sheet_bridge_baselines: [
        {
          client_id: clientId,
          client_name: clientName,
          drive_version: "1",
          note_bounds_version: 2,
          tabs: { Confirmed: { values: baseConf.vals, notes: {} } },
        },
      ],
    },
    sheetsBooks: {
      [clientSheetId]: {
        tabs: {
          Confirmed: { sheetId: 1, values: baseConf.vals, formulas: baseConf.forms, rowCount: 20, colCount: 50 },
        },
      },
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  // Without force=true, live outbound sync fails closed when Redis lock is unavailable
  const res = await checkAndSyncClientSheetBridge(clientName, { direction: "both" });
  assert.equal(res.skipped, true, "F3.4: Bridge skipped when Redis lock unavailable");
  assert.equal(res.lockUnavailable, true, "F3.4: Bridge failed closed with lockUnavailable=true");
});

test("F3.5 (Guarded): packTabJobsToVirtualLayout pushes pinned job past growing job & overflows >3 fixed-retainer items; reconcileInboundSheetJobSlotsWithBridgeMap preserves UUID on codeless rename", () => {
  const jobA = { id: makeSyntheticUuid(3501), sheet_row_num: 2, customer_name: "Alpha", job_name: "Ret A", job_type: "Retainer" };
  const jobB = { id: makeSyntheticUuid(3502), sheet_row_num: 4, customer_name: "Beta", job_name: "Proj B", job_type: "Project" };

  const periodsA = [
    { id: "p1", job_id: jobA.id, period_index: 0 },
    { id: "p2", job_id: jobA.id, period_index: 1 },
    { id: "p3", job_id: jobA.id, period_index: 2 },
  ];
  const invoicesA = [
    { id: "i1", job_id: jobA.id, retainer_period_id: "p1", slot_order: 0 },
    { id: "i2", job_id: jobA.id, retainer_period_id: "p1", slot_order: 1 },
    { id: "i3", job_id: jobA.id, retainer_period_id: "p1", slot_order: 2 },
    { id: "i4", job_id: jobA.id, retainer_period_id: "p1", slot_order: 3 }, // overflows to rowOffset 2, slot 0!
  ];
  const bridgeLayoutByEntityKey = new Map([
    [`job:${jobA.id}`, { sheet_row_num: 2 }],
    [`job:${jobB.id}`, { sheet_row_num: 4 }],
  ]);

  const placements = packTabJobsToVirtualLayout({
    jobs: [jobA, jobB],
    invoicesByJobId: new Map([[jobA.id, invoicesA]]),
    retainerPeriodsByJobId: new Map([[jobA.id, periodsA]]),
    bridgeLayoutByEntityKey,
    honorPinnedBridgeLayout: true,
  });

  const pA = placements.find((p) => p.job.id === jobA.id);
  const pB = placements.find((p) => p.job.id === jobB.id);
  // jobA starts at row 2 with childRowCount=4 (occupies rows 2..6), so jobB is pushed to row 7 (> 6)
  assert.ok(pB.sheetRowNum > pA.sheetRowNum + pA.childRowCount, "F3.5: Pinned jobB pushed past growing jobA span without collision");
  // 4th invoice overflows to rowOffset=2, slotIndex=0 while first 3 sit on rowOffset=1
  const slotPlacementsP1 = pA.invPlacements.map((x) => `${x.rowOffset}:${x.slotIndex}`);
  assert.deepEqual(slotPlacementsP1, ["1:0", "1:1", "1:2", "2:0"], "F3.5: >3 fixed-retainer invoices overflow to next rowOffset cleanly");

  // Codeless rename at same sheet_row_num preserves UUID in reconcileInboundSheetJobSlotsWithBridgeMap
  const recon = reconcileInboundSheetJobSlotsWithBridgeMap({
    existingJobs: [{ id: jobB.id, customer_name: "Beta", job_name: "Proj B", project_code: "", sheet_row_num: 4 }],
    liveParsedJobs: [{ customer_name: "Beta", job_name: "Proj B Renamed", project_code: "", sheet_row_num: 4, invoices: [], expenses: [] }],
  });
  assert.equal(recon.matchedCount, 1, "F3.5: Codeless rename matched existing job via row fallback");
  assert.deepEqual(recon.deletedJobIds, []);
});

test("Invariant (Cat 3): applyCoreRowShiftOpsToTabBaseline_, reconcileCosmeticGroupRequestsAgainstLiveGroups, computeThreeWayTabMerge, buildOutgNotesMirrorUpdates, and rewriteSheetFormulaForRowAndSlotShift", () => {
  // 1. detectOutboundRowShiftHazard_ trips on Confirmed 5+ shifted rows within [-5..+5]
  const supa5 = makeJobRowsGrid(5, { offsetShift: 0 });
  const sheet5 = makeJobRowsGrid(5, { offsetShift: 1 });
  const diffs5 = Array.from({ length: 5 }, (_, i) => ({ row0: i + 2, col0: 0, oldVal: "", newVal: `Client ${i + 1}` }));
  const hazardOk = detectOutboundRowShiftHazard_("Confirmed", {
    outboundCellChanges: diffs5,
    formulaCellsProtectedCount: 2,
    supaValues: supa5.vals,
    sheetValues: sheet5.vals,
  });
  assert.equal(hazardOk.tripped, true);
  assert.equal(hazardOk.dominantOffset, 1);

  // 2. applyCoreRowShiftOpsToTabBaseline_ remaps values & r0:c0 notes
  const baseTab = {
    values: [["H"], ["A"], ["B"], ["C"]],
    notes: { "2:0": "Note on B" },
  };
  const shiftedBase = applyCoreRowShiftOpsToTabBaseline_(baseTab, [
    { insertDimension: { range: { dimension: "ROWS", startIndex: 2, endIndex: 3 } } },
  ]);
  assert.equal(shiftedBase.values.length, 5);
  assert.equal(shiftedBase.values[3][0], "B");
  assert.equal(shiftedBase.notes["3:0"], "Note on B");

  // 3. reconcileCosmeticGroupRequestsAgainstLiveGroups drops duplicate add & non-existent delete
  const liveGroups = new Map([
    [1, [{ range: { sheetId: 1, dimension: "ROWS", startIndex: 5, endIndex: 8 }, depth: 1 }]],
  ]);
  const reconciledOps = reconcileCosmeticGroupRequestsAgainstLiveGroups(
    [
      { addDimensionGroup: { range: { sheetId: 1, dimension: "ROWS", startIndex: 5, endIndex: 8 } } },
      { deleteDimensionGroup: { range: { sheetId: 1, dimension: "ROWS", startIndex: 20, endIndex: 22 } } },
      { updateDimensionProperties: { range: { sheetId: 1, dimension: "ROWS", startIndex: 5, endIndex: 8 }, properties: { hiddenByUser: true } } },
    ],
    liveGroups
  );
  assert.equal(reconciledOps.length, 1);
  assert.ok(reconciledOps[0].updateDimensionProperties);

  // 4. computeThreeWayTabMerge protects externally linked cells & system formula cells (e.g. col 12)
  const makeRow = (c0, c1, c12) => {
    const r = new Array(35).fill("");
    r[0] = c0;
    r[1] = c1;
    r[12] = c12;
    return r;
  };
  const merge = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: [makeRow("Client", "Job", "Calc"), makeRow("C1", "J1", 100), makeRow("C2", "J2", 200)],
    baselineNotes: {},
    sheetValues: [makeRow("Client", "Job", "Calc"), makeRow("C1", "J1", 100), makeRow("C2", "J2", 200)],
    sheetFormulas: [makeRow("", "", ""), makeRow("", "", ""), makeRow("", "", "=AG3")],
    sheetNotes: {},
    supaValues: [makeRow("Client", "Job", "Calc"), makeRow("C1", "J1", 100), makeRow("C2", "J2", 888)],
    supaFormulas: [makeRow("", "", ""), makeRow("", "", ""), makeRow("", "", "")],
    supaNotes: {},
  });
  assert.equal(merge.formulaCellsProtectedCount, 1, "System formula cell 2:12 protected");

  const extRowBase = makeRow("C1", "J1", 0);
  extRowBase[32] = 100;
  const extRowSheet = makeRow("C1", "J1", 0);
  extRowSheet[32] = 555;
  const extRowSupa = makeRow("C1", "J1", 0);
  extRowSupa[32] = 999;
  const extMerge = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: [makeRow("Client", "Job", "Calc"), extRowBase],
    baselineNotes: {},
    sheetValues: [makeRow("Client", "Job", "Calc"), extRowSheet],
    sheetFormulas: [makeRow("", "", ""), makeRow("", "", "")],
    sheetNotes: {},
    supaValues: [makeRow("Client", "Job", "Calc"), extRowSupa],
    supaFormulas: [makeRow("", "", ""), makeRow("", "", "")],
    supaNotes: {},
    externallyLinkedCells: new Set(["1:32"]),
  });
  assert.equal(extMerge.mergedValues[1][32], 999, "Externally linked cell 1:32 Supabase value wins over Sheet edit");
  assert.equal(extMerge.inboundCellChanges.length, 0, "Externally linked cell 1:32 blocks inbound overwrite");

  // 5. buildOutgNotesMirrorUpdates escapes leading formula characters (CWE-1236)
  const mirrorUpdates = buildOutgNotesMirrorUpdates(
    [{ row0: 2, col0: 1, to: "=HYPERLINK(\"https://evil.test\")" }],
    []
  );
  assert.equal(mirrorUpdates.length, 1);
  assert.ok(String(mirrorUpdates[0].values[0][0]).startsWith("'="));

  // 6. rewriteSheetFormulaForRowAndSlotShift preserves $ anchors, quoted strings, and cross-tab refs
  const rewritten = rewriteSheetFormulaForRowAndSlotShift('=SUM(AG5,$AG$5,"AG5",KeyInfo!D5)', {
    oldRow1: 5,
    newRow1: 8,
  });
  assert.equal(rewritten, '=SUM(AG8,$AG$5,"AG5",KeyInfo!D5)');
});

test("F3.6 (Guarded): repackIdleBridgedClientSheetsIfDue completes quiet-window repack cleanly after Sheet deletes Invoice 2 of 4 and pushes compacted Slots 1-3 outbound", async () => {
  const clientName = "Client Cat3 F36";
  const clientId = makeSyntheticUuid(3106);
  const clientSheetId = "sheet-cat3-f36-client";
  const masterSheetId = "sheet-cat3-f36-master";
  const jobAId = makeSyntheticUuid(3601);
  const jobBId = makeSyntheticUuid(3602);
  const inv1Id = makeSyntheticUuid(3611);
  const inv3Id = makeSyntheticUuid(3613);
  const inv4Id = makeSyntheticUuid(3614);

  const fixture = buildPureRelationalPhase9TenantFixture({
    clientId,
    clientName,
    clientSheetId,
    masterSheetId,
    includeTabHeaders: true,
  });

  fixture.tables.clients[0] = {
    ...fixture.tables.clients[0],
    sheet_bridge_mode: "live",
    metadata: {
      ...(fixture.tables.clients[0].metadata || {}),
      sheet_bridge_mode: "live",
    },
  };

  fixture.tables.pulse_jobs = [
    {
      id: jobAId,
      client_id: clientId,
      client_name: clientName,
      tab_type: "confirmed",
      sort_order: 0,
      sheet_row_num: 10,
      sheet_child_row_count: 1,
      customer_name: "Acme",
      job_name: "Website",
      project_code: "ACME-1",
      revenue: 4000,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "1-Apr-26",
      end_date: "30-Jun-26",
      raw_scalars: {},
      custom_formulas: {},
      field_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
    },
    {
      id: jobBId,
      client_id: clientId,
      client_name: clientName,
      tab_type: "confirmed",
      sort_order: 1,
      sheet_row_num: 12,
      sheet_child_row_count: 0,
      customer_name: "Beta",
      job_name: "Audit",
      project_code: "BETA-1",
      revenue: 2000,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "1-Apr-26",
      end_date: "30-Jun-26",
      raw_scalars: {},
      custom_formulas: {},
      field_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
    },
  ];
  fixture.tables.pulse_job_invoices = [
    {
      id: inv1Id,
      client_id: clientId,
      client_name: clientName,
      job_id: jobAId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 1000,
      of_which_recharged: 0,
      invoice_ref: "INV-101",
      send_date: "1-Apr-26",
      days_to_pay: 30,
      status: "Sent",
      cost_month: "",
      is_placeholder: false,
      raw_cells: [1000, "INV-101", "1-Apr-26", 30, "Sent", "", ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
    {
      id: inv3Id,
      client_id: clientId,
      client_name: clientName,
      job_id: jobAId,
      row_offset: 0,
      slot_index: 2,
      slot_order: 1,
      amount: 1000,
      of_which_recharged: 0,
      invoice_ref: "INV-103",
      send_date: "1-May-26",
      days_to_pay: 30,
      status: "Sent",
      cost_month: "",
      is_placeholder: false,
      raw_cells: [1000, "INV-103", "1-May-26", 30, "Sent", "", ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
    {
      id: inv4Id,
      client_id: clientId,
      client_name: clientName,
      job_id: jobAId,
      row_offset: 1,
      slot_index: 0,
      slot_order: 2,
      amount: 1000,
      of_which_recharged: 0,
      invoice_ref: "INV-104",
      send_date: "1-Jun-26",
      days_to_pay: 30,
      status: "Sent",
      cost_month: "",
      is_placeholder: false,
      raw_cells: [1000, "INV-104", "1-Jun-26", 30, "Sent", "", ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
  ];
  fixture.tables.pulse_job_expenses = [];
  fixture.tables.pulse_retainer_series = [];
  fixture.tables.pulse_retainer_periods = [];

  const staleEditIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  fixture.tables.pulse_sheet_bridge_layout_map = [
    {
      id: makeSyntheticUuid(3621),
      client_id: clientId,
      client_name: clientName,
      tab_name: "Confirmed",
      entity_type: "job",
      entity_id: jobAId,
      parent_entity_id: null,
      sheet_row_num: 10,
      child_row_count: 1,
      row_offset: 0,
      slot_index: null,
      sheet_cell_formulas: {},
      sheet_cell_notes: {},
      needs_repack: true,
      last_human_edit_at: staleEditIso,
      layout_metadata: {},
    },
    {
      id: makeSyntheticUuid(3622),
      client_id: clientId,
      client_name: clientName,
      tab_name: "Confirmed",
      entity_type: "job_invoice",
      entity_id: inv1Id,
      parent_entity_id: jobAId,
      sheet_row_num: 10,
      child_row_count: 0,
      row_offset: 0,
      slot_index: 0,
      sheet_cell_formulas: {},
      sheet_cell_notes: {},
      needs_repack: true,
      last_human_edit_at: staleEditIso,
      layout_metadata: {},
    },
    {
      id: makeSyntheticUuid(3623),
      client_id: clientId,
      client_name: clientName,
      tab_name: "Confirmed",
      entity_type: "job_invoice",
      entity_id: inv3Id,
      parent_entity_id: jobAId,
      sheet_row_num: 10,
      child_row_count: 0,
      row_offset: 0,
      slot_index: 2,
      sheet_cell_formulas: {},
      sheet_cell_notes: {},
      needs_repack: true,
      last_human_edit_at: staleEditIso,
      layout_metadata: {},
    },
    {
      id: makeSyntheticUuid(3624),
      client_id: clientId,
      client_name: clientName,
      tab_name: "Confirmed",
      entity_type: "job_invoice",
      entity_id: inv4Id,
      parent_entity_id: jobAId,
      sheet_row_num: 11,
      child_row_count: 0,
      row_offset: 1,
      slot_index: 0,
      sheet_cell_formulas: {},
      sheet_cell_notes: {},
      needs_repack: true,
      last_human_edit_at: staleEditIso,
      layout_metadata: {},
    },
    {
      id: makeSyntheticUuid(3625),
      client_id: clientId,
      client_name: clientName,
      tab_name: "Confirmed",
      entity_type: "job",
      entity_id: jobBId,
      parent_entity_id: null,
      sheet_row_num: 12,
      child_row_count: 0,
      row_offset: 0,
      slot_index: null,
      sheet_cell_formulas: {},
      sheet_cell_notes: {},
      needs_repack: false,
      last_human_edit_at: null,
      layout_metadata: {},
    },
  ];

  const headers = makeConfirmedHeaders(108);
  const blankRow = () => new Array(108).fill("");
  const confGrid = Array.from({ length: 14 }, () => blankRow());
  confGrid[0] = headers;

  // Row 10 (r0 = 9): Job A + Inv 1 (AP..AV) + blank hole (AW..BC) + Inv 3 (BD..BJ)
  confGrid[9][0] = "Acme";
  confGrid[9][1] = "Website";
  confGrid[9][2] = "ACME-1";
  confGrid[9][32] = 4000;
  confGrid[9][34] = "Yes";
  confGrid[9][35] = "Project";
  confGrid[9][37] = "1-Apr-26";
  confGrid[9][38] = "30-Jun-26";
  confGrid[9][41] = 1000;
  confGrid[9][42] = "INV-101";
  confGrid[9][43] = "1-Apr-26";
  confGrid[9][44] = 30;
  confGrid[9][45] = "Sent";
  confGrid[9][55] = 1000;
  confGrid[9][56] = "INV-103";
  confGrid[9][57] = "1-May-26";
  confGrid[9][58] = 30;
  confGrid[9][59] = "Sent";

  // Row 11 (r0 = 10): child row with A11/B11/AI11 + Inv 4 (AP..AV)
  confGrid[10][0] = "Acme";
  confGrid[10][1] = "Website";
  confGrid[10][34] = "Yes";
  confGrid[10][41] = 1000;
  confGrid[10][42] = "INV-104";
  confGrid[10][43] = "1-Jun-26";
  confGrid[10][44] = 30;
  confGrid[10][45] = "Sent";

  // Row 12 (r0 = 11): Job B
  confGrid[11][0] = "Beta";
  confGrid[11][1] = "Audit";
  confGrid[11][2] = "BETA-1";
  confGrid[11][32] = 2000;
  confGrid[11][34] = "Yes";
  confGrid[11][35] = "Project";
  confGrid[11][37] = "1-Apr-26";
  confGrid[11][38] = "30-Jun-26";

  fixture.tables.pulse_sheet_bridge_baselines = [
    {
      client_id: clientId,
      client_name: clientName,
      drive_version: "1",
      note_bounds_version: 3,
      tabs: {
        Confirmed: { values: confGrid.map((r) => [...r]), notes: {} },
      },
    },
  ];

  const { supabase, rawSheets } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    sheetsBooks: {
      [clientSheetId]: {
        tabs: {
          Confirmed: {
            sheetId: 1,
            values: confGrid.map((r) => [...r]),
            formulas: confGrid.map(() => blankRow()),
            rowCount: 25,
            colCount: 108,
          },
          Pipeline: { sheetId: 2, values: [headers], rowCount: 10, colCount: 108 },
          Outgoings: { sheetId: 3, values: [["Category"]], rowCount: 10, colCount: 50 },
          OutgNotes: { sheetId: 4, values: [[""]], rowCount: 10, colCount: 50 },
          Salaries: { sheetId: 5, values: [["Name"]], rowCount: 10, colCount: 65 },
          Budget: { sheetId: 6, values: [["Category"]], rowCount: 10, colCount: 50 },
          NBtoFind: { sheetId: 7, values: [["Label"]], rowCount: 30, colCount: 50 },
          Cash: { sheetId: 8, values: [["Cashflow"]], rowCount: 80, colCount: 40 },
          Performance: { sheetId: 9, values: [["P&L"]], rowCount: 75, colCount: 50 },
          KeyInfo: { sheetId: 10, values: [["v2.519"]], rowCount: 30, colCount: 10 },
          Delivered: { sheetId: 11, values: [["Delivered"]], rowCount: 10, colCount: 10 },
        },
      },
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const res = await repackIdleBridgedClientSheetsIfDue({ quietWindowMs: 10 * 60 * 1000 });
  assert.equal(res.repacked, 1, "F3.6: Quiet-window repack should succeed for 1 client");
  assert.equal(res.results[0]?.repacked, true);
  assert.equal(res.results[0]?.error, undefined);

  const jobsAfter = supabase.__getRows("pulse_jobs");
  const jobAAfter = jobsAfter.find((j) => j.id === jobAId);
  const jobBAfter = jobsAfter.find((j) => j.id === jobBId);
  assert.equal(jobAAfter.sheet_row_num, 10);
  assert.equal(jobAAfter.sheet_child_row_count, 0, "F3.6: Job A child row count compacted to 0");
  assert.equal(jobBAfter.sheet_row_num, 12, "F3.6: Job B remains pinned at Row 12");

  const invsAfter = supabase.__getRows("pulse_job_invoices").sort((a, b) => a.slot_order - b.slot_order);
  assert.deepEqual(
    invsAfter.map((i) => ({ id: i.id, row_offset: i.row_offset, slot_index: i.slot_index, slot_order: i.slot_order })),
    [
      { id: inv1Id, row_offset: 0, slot_index: 0, slot_order: 0 },
      { id: inv3Id, row_offset: 0, slot_index: 1, slot_order: 1 },
      { id: inv4Id, row_offset: 0, slot_index: 2, slot_order: 2 },
    ],
    "F3.6: Remaining 3 invoices keep exact UUIDs and pack into Slots 1-3 on Row 10"
  );

  const layoutAfter = supabase.__getRows("pulse_sheet_bridge_layout_map").filter((l) => l.client_id === clientId);
  assert.equal(
    layoutAfter.some((l) => l.needs_repack),
    false,
    "F3.6: All bridge layout rows have needs_repack=false after repack"
  );

  const sheetConf = rawSheets.__getBook(clientSheetId).sheets.find((s) => s.properties.title === "Confirmed").values;
  assert.equal(sheetConf[9][42], "INV-101", "F3.6: Row 10 Slot 1 retains INV-101");
  assert.equal(sheetConf[9][49], "INV-103", "F3.6: Row 10 Slot 2 compacted to INV-103");
  assert.equal(sheetConf[9][56], "INV-104", "F3.6: Row 10 Slot 3 compacted to INV-104");
  assert.equal(sheetConf[10][0], "", "F3.6: Old child Row 11 col A cleared");
  assert.equal(sheetConf[10][1], "", "F3.6: Old child Row 11 col B cleared");
  assert.equal(sheetConf[10][34], "", "F3.6: Old child Row 11 col AI cleared");
  assert.equal(sheetConf[10][41], "", "F3.6: Old child Row 11 Slot 1 amount cleared");
  assert.equal(sheetConf[10][42], "", "F3.6: Old child Row 11 Slot 1 ref cleared");
  assert.equal(sheetConf[11][0], "Beta", "F3.6: Row 12 Job B untouched on live sheet");
  assert.equal(sheetConf[11][1], "Audit", "F3.6: Row 12 Job B untouched on live sheet");
});
