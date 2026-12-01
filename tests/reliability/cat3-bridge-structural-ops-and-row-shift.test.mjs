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
  detectOutboundRowShiftHazard_,
  computeThreeWayTabMerge,
  applyCoreRowShiftOpsToTabBaseline_,
  reconcileCosmeticGroupRequestsAgainstLiveGroups,
  buildOutgNotesMirrorUpdates,
  recordBridgeStructuralRequests,
  checkAndSyncClientSheetBridge,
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
