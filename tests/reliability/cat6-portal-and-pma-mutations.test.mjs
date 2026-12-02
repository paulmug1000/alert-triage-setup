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
  makeTemplateBlankRow,
  buildBloated5012TenantFixture,
  buildOrphanChild1178TenantFixture,
} from "./fixtures/format-v2-snapshots.mjs";

const saveTableDataHandler = (await import("../../pages/api/portal/save-table-data.js")).default;
const deleteJobHandler = (await import("../../pages/api/portal/delete-job.js")).default;
const confirmJobHandler = (await import("../../pages/api/portal/confirm-job.js")).default;
const { moveAccountingItemToJob } = await import("../../services/accountingCatalogService.js");
const {
  collectAndPersistSystemIntegrityTelemetry,
  recordCircuitBreakerTripTelemetry,
  getSystemHealthSummary,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");
const {
  retFindRetainerJobs,
  retFindVariableRetainerSeries,
  buildRetainerChildPlaceholderSlot,
  buildRetainerChildRowsWritePlan,
  evaluateRetainerSendDatesMovedIntoFuture,
  executeChangeRetainerEndDate,
  handleSaveVariableRetainerSeries_,
} = await import("../../services/retainers.js");
const {
  insertChildJobRow_,
  handleAssignExpenseToJob,
} = await import("../../services/workspaces.js");
const {
  parseTabGridToRelationalModel,
  projectRelationalModelToTabGrid,
  projectPhase8ModelToTabGrid,
  preloadClientRelationalJobsBundle,
} = await import("../../services/relationalJobsService.js");
const {
  allocateSheetRowsAtomic,
  addNewJobDirect,
  updateExpenseSlotDirect,
  verifyDirectRelationalWriteParity,
} = await import("../../services/relationalWorkspaceService.js");
const {
  reconcileInboundSheetJobSlotsWithBridgeMap,
  syncJobBridgeLayoutAfterDirectWrite,
} = await import("../../services/phase8BridgeLayoutService.js");
const {
  sanitizeFormulaInput,
  sanitizeJobSlice,
} = await import("../../services/userPermissions.js");
const { invalidateMasterEngineCache, resolveSupabaseSheetContext } = await import(
  "../../services/masterEngineService.js"
);
const { invalidateClientNativeCalcCache } = await import("../../services/nativeClientCalcService.js");
const {
  loadBaselineRecord_,
  saveBaselineRecord_,
  clearPendingStructuralOpsById_,
} = await import("../../services/clientSheetBridgeService.js");

function makeVarRetainerRow(row1, { client, seriesName, monthIso, tagRev = 1000, colCount = 107 } = {}) {
  const row = new Array(colCount).fill("");
  row[0] = client;
  row[1] = `${seriesName} - ${monthIso}`;
  row[2] = "VR-01";
  row[30] = `[VarRetainer] ${seriesName} | baseRev:${tagRev} | baseDc:0 | sendDay:28 | end:2026-04-30`;
  row[32] = tagRev;
  row[34] = "Yes";
  row[35] = "Retainer";
  const [y, m] = monthIso.split("-").map(Number);
  const startSer = Math.round((Date.UTC(y, m - 1, 1) - Date.UTC(1899, 11, 30)) / 86400000);
  const endSer = Math.round((Date.UTC(y, m, 0) - Date.UTC(1899, 11, 30)) / 86400000);
  row[36] = startSer;
  row[37] = startSer;
  row[38] = endSer;
  return row;
}

test("F6.1 (Guarded): handleSaveVariableRetainerSeries_ shifts newlyInserted overflow rows on bottom-up insertDimension; pure retainer invariants", async () => {
  const clientName = "Client Cat6 F61";
  const clientId = makeSyntheticUuid(6101);
  const clientSheetId = "sheet-cat6-f61-client";
  const masterSheetId = "sheet-cat6-f61-master";

  const headers = makeConfirmedHeaders(107);
  headers[45] = "Inv 1 no";
  headers[46] = "Inv 1 status";
  headers[47] = "Inv 1 of which rechgd";
  headers[48] = "Inv 1 cost month";

  // Month 1 (row 3, r0=2), Month 2 (row 4, r0=3), plus a following row 5 (r0=4)
  const vals = [
    headers,
    new Array(107).fill(""),
    makeVarRetainerRow(3, { client: "Var Client", seriesName: "Monthly Ret", monthIso: "2026-02" }),
    makeVarRetainerRow(4, { client: "Var Client", seriesName: "Monthly Ret", monthIso: "2026-03" }),
    new Array(107).fill(""),
  ];
  const forms = vals.map((r) => [...r]);

  const masterKi = Array.from({ length: 40 }, () => new Array(30).fill(""));
  masterKi[27][23] = clientName;

  const { rawSheets } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { client_mode: "sheet", master_mode: "sheet", sheet_bridge_mode: "off" },
        }),
      ],
    },
    sheetsBooks: {
      [clientSheetId]: {
        tabs: {
          Confirmed: { sheetId: 1, values: vals, formulas: forms, rowCount: 40, colCount: 107 },
          KeyInfo: { sheetId: 2, values: masterKi, rowCount: 40, colCount: 30 },
        },
      },
      [masterSheetId]: {
        tabs: {
          KeyInfo: { sheetId: 10, values: masterKi, rowCount: 40, colCount: 30 },
          Alert: { sheetId: 11, values: Array.from({ length: 60 }, () => new Array(10).fill("")), rowCount: 60, colCount: 10 },
        },
      },
    },
  });
  invalidateMasterEngineCache();

  // Both Month 1 (row 3) and Month 2 (row 4) get 4 invoices -> each needs 1 extra overflow row!
  // Bottom-up insertion inserts after row 4 first (newlyInserted overflow row at 5), then after row 3
  // (shifting Month 2 parent 4->5, while !ov.newlyInserted leaves Month 2's newlyInserted overflow row at 5!).
  const invoices = [];
  for (let i = 1; i <= 4; i++) {
    invoices.push({ monthRowNumber: 3, amount: 250, ref: `M1-INV-${i}`, sendDate: "2026-02-15", days: "30", status: "Paid" });
    invoices.push({ monthRowNumber: 4, amount: 250, ref: `M2-INV-${i}`, sendDate: "2026-03-15", days: "30", status: "Paid" });
  }

  const { req, res } = createMockReqRes({
    body: {
      clientSheetId,
      masterSheetId,
      clientName,
      job: {
        client: "Var Client",
        jobName: "Monthly Ret",
        originalClient: "Var Client",
        originalSeriesName: "Monthly Ret",
        revenue: 1000,
        directCosts: 0,
        endDate: "2026-03-31",
        sendDay: 28,
        invoices,
        directExpenses: [],
      },
    },
  });

  await handleSaveVariableRetainerSeries_(req, res, rawSheets, { verifiedClientName: clientName });
  assert.equal(res.statusCode, 200);

  // Inspect Confirmed book: Month 2 parent stays at row 5 (r0=4) with M2-INV-1, and M2-INV-4 lands on overflow row 6 (r0=5)!
  const afterConfirmed = rawSheets.__getBook(clientSheetId).sheets.find((s) => s.properties.title === "Confirmed");
  assert.equal(
    afterConfirmed.values[4][42],
    "M2-INV-1",
    "F6.1: Month 2 parent row slot 1 retained M2-INV-1"
  );
  assert.equal(
    afterConfirmed.values[5][42],
    "M2-INV-4",
    "F6.1: Month 2's 4th invoice (M2-INV-4) landed on shifted overflow row 6 without colliding with Month 2 parent"
  );

  // Pure retainer invariants
  const retRows = [headers, new Array(107).fill("")];
  const pRet = makePopulatedJobRow(3, { client: "Fixed Co", jobName: "Fixed Ret", revenue: 1500, isRetainer: true });
  retRows.push(pRet.vals);
  const foundRet = retFindRetainerJobs(retRows);
  assert.equal(foundRet.length, 1);

  const foundVar = retFindVariableRetainerSeries(vals);
  assert.equal(foundVar.length, 1);
  assert.equal(foundVar[0].months.length, 2);

  const phSlot = buildRetainerChildPlaceholderSlot({
    parentRow: pRet.vals,
    childRows: [{ rowNum: 4, row: new Array(107).fill("") }],
    targetRowNum: 4,
    tolerance: { defaultDaysToPay: 30 },
  });
  assert.ok(phSlot && typeof phSlot === "object");

  const writePlan = buildRetainerChildRowsWritePlan({
    parentRowNum: 3,
    client: "Fixed Co",
    jobName: "Fixed Ret",
    monthlyRevenue: 1500,
    vat: "Yes",
    startDate: new Date(2026, 0, 1),
    endDate: new Date(2026, 2, 31),
    invoiceFrequency: "Monthly",
    invoiceSendDay: 28,
    b51TargetDay: 28,
    defaultDaysToPay: 30,
    retainerDurationMode: "Start date",
    initialInvoices: [],
    confirmedTabTitle: "Confirmed",
  });
  assert.ok(writePlan.rowsToCreate >= 2);

  const futureEval = evaluateRetainerSendDatesMovedIntoFuture(
    [{ prevDate: new Date(2026, 0, 1), newDate: new Date(2099, 4, 1), formattedDate: "1-May-2099" }],
    new Date(2026, 0, 1),
    new Date(2026, 0, 15)
  );
  assert.equal(futureEval.movedIntoFuture, true);
});

test("F6.2 (Guarded): insertChildJobRow_ skips occupied job rows on stale cachedAllRows; handleAssignExpenseToJob splices liveGroup.allRows cleanly", async () => {
  const clientSheetId = "sheet-cat6-f62-client";
  const headers = makeConfirmedHeaders(96);
  const allRows = [headers, new Array(96).fill("")];
  // Job 1 at row 3 (r0=2), Occupied Job 2 at row 4 (r0=3), followed by 210 blank rows
  const j1 = makePopulatedJobRow(3, { client: "Client 1", jobName: "Job 1", revenue: 1000, colCount: 96 });
  const j2 = makePopulatedJobRow(4, { client: "Client 2", jobName: "Occupied Job 2", revenue: 2000, colCount: 96 });
  allRows.push(j1.vals, j2.vals);
  for (let r = 4; r < 220; r++) {
    allRows.push(new Array(96).fill(""));
  }

  resetOfflineHarness({
    sheetsBooks: {
      [clientSheetId]: {
        tabs: {
          Confirmed: { sheetId: 1, values: allRows, rowCount: 250, colCount: 96 },
        },
      },
    },
  });
  const rawSheets = globalThis.__pulseOfflineSheets;

  // Simulate handleUpdateJobFields:4197-4212 passing unmutated 220-row cachedAllRows across 2 iterations:
  // trueLastRow in cachedAllRows is 4 (r0=3), so iteration 1 puts child at row 5 (moving blank row 5 -> 5),
  // AND iteration 2 reads the SAME stale trueLastRow=4 and moves sourceStartRow=4 (0-based 4 = row 5!) or row 4!
  // Let's seed trueLastRow at row 5 (Job 2 at row 5) and Job 1 at row 3 so iteration 1 shifts Job 2 -> row 6,
  // and iteration 2 with stale cachedAllRows (where trueLastRow was 5) moves row 6 (Occupied Job 2)!
  const rows2 = [headers, new Array(96).fill("")];
  rows2.push(j1.vals, new Array(96).fill(""), j2.vals); // Job 1 at row 3, blank row 4, Occupied Job 2 at row 5
  for (let r = 5; r < 220; r++) rows2.push(new Array(96).fill(""));

  rawSheets.__setBook(clientSheetId, {
    tabs: { Confirmed: { sheetId: 1, values: rows2, rowCount: 250, colCount: 96 } },
  });

  // Iteration 1: Job 1 (lastRow=3) -> trueLastRow=5 -> moves source row 6 (index 5) -> index 3 (row 4).
  // Caller splices cachedAllRows (like workspaces.js:4211) so rows2 matches live sheet: row 3=Job1, row 4=child1, row 5=blank, row 6=Occupied Job 2!
  await insertChildJobRow_(rawSheets, clientSheetId, 3, "Client 1", "Job 1", {
    cachedAllRows: rows2,
    deferValueWrites: true,
    tabName: "Confirmed",
  });
  rows2.splice(3, 0, ["Client 1", "Job 1"]);
  // Iteration 2: Job 1 lastRow=4 -> sourceRowIndex0=5 is Occupied Job 2, so insertChildJobRow_ advances past occupied row 6 and moves blank row 7!
  await insertChildJobRow_(rawSheets, clientSheetId, 4, "Client 1", "Job 1", {
    cachedAllRows: rows2,
    deferValueWrites: true,
    tabName: "Confirmed",
  });

  const bookAfter = rawSheets.__getBook(clientSheetId).sheets[0];
  assert.equal(
    bookAfter.values[4][1],
    "",
    "F6.2: Iteration 2 skipped occupied row and moved a blank row into Job 1's child row 5"
  );
  assert.equal(
    bookAfter.values[6][1],
    "Occupied Job 2",
    "F6.2: Occupied Job 2 remained intact at shifted row 7"
  );

  // Part B: handleAssignExpenseToJob overwrites liveGroup.allRows[currRowNum - 1] instead of splicing
  // With 4 expenses, Batch Exp 1 inserts row 4 (pushing Other Job -> row 5 and Other Job's child row -> row 6).
  // Because workspaces.js:7219 overwrites liveGroup.allRows[3] instead of splicing, liveGroup.allRows[4] still holds
  // Other Job's unnamed child row, so Batch Exp 4 spills onto row 5 and overwrites Other Job's expense slot!
  const clientNameExp = "Client Cat6 F62 Exp";
  const expSheetId = "sheet-cat6-f62-exp";
  const expMasterId = "sheet-cat6-f62-exp-master";
  const expRows = [headers, new Array(96).fill("")];
  const ej1 = makePopulatedJobRow(3, { client: "Exp Client", jobName: "Exp Job", revenue: 1000, colCount: 96 });
  // Fill all 3 expense slots with real IDs on row 3 (cols 75..95) so Batch Exp 1 must insert child row 4!
  ej1.vals[75] = "Existing 1"; ej1.vals[76] = 100; ej1.vals[81] = "EXP-1";
  ej1.vals[82] = "Existing 2"; ej1.vals[83] = 100; ej1.vals[88] = "EXP-2";
  ej1.vals[89] = "Existing 3"; ej1.vals[90] = 100; ej1.vals[95] = "EXP-3";
  const ej2 = makePopulatedJobRow(4, { client: "Other Client", jobName: "Other Job", revenue: 500, colCount: 96 });
  const ej2Child = new Array(96).fill("");
  ej2Child[41] = 250; // Other Job's unnamed child row at row 5 (r0=4) with invoice slot data & empty expense slots
  ej2Child[42] = "OTH-INV-1";
  expRows.push(ej1.vals, ej2.vals, ej2Child, new Array(96).fill(""), new Array(96).fill(""));

  const { rawSheets: expSheets } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId: makeSyntheticUuid(6102),
          clientName: clientNameExp,
          clientSheetId: expSheetId,
          masterSheetId: expMasterId,
          modes: { client_mode: "sheet", master_mode: "sheet", sheet_bridge_mode: "off" },
        }),
      ],
    },
    sheetsBooks: {
      [expSheetId]: { tabs: { Confirmed: { sheetId: 1, values: expRows, rowCount: 30, colCount: 96 } } },
      [expMasterId]: { tabs: { KeyInfo: { sheetId: 2, values: [[""]], rowCount: 35, colCount: 30 } } },
    },
  });
  invalidateMasterEngineCache();

  const { req: reqExp, res: resExp } = createMockReqRes({
    body: {
      clientSheetId: expSheetId,
      masterSheetId: expMasterId,
      rowNum: 3,
      slotNum: 1,
      jobClient: "Exp Client",
      jobName: "Exp Job",
      expenses: [
        { description: "Batch Exp 1", amount: 50, date: "2026-02-01", appId: "APP-1" },
        { description: "Batch Exp 2", amount: 60, date: "2026-02-02", appId: "APP-2" },
        { description: "Batch Exp 3", amount: 70, date: "2026-02-03", appId: "APP-3" },
        { description: "Batch Exp 4", amount: 80, date: "2026-02-04", appId: "APP-4" },
      ],
    },
  });
  await handleAssignExpenseToJob(reqExp, resExp, expSheets);
  assert.equal(resExp.statusCode, 200);
  const expBookAfter = expSheets.__getBook(expSheetId).sheets[0];
  assert.equal(expBookAfter.values[3][75], "Batch Exp 1", "Child row 4 slot 1 got Batch Exp 1");
  assert.equal(expBookAfter.values[3][82], "Batch Exp 2", "Child row 4 slot 2 got Batch Exp 2");
  assert.equal(expBookAfter.values[3][89], "Batch Exp 3", "Child row 4 slot 3 got Batch Exp 3");
  assert.equal(expBookAfter.values[4][75], "Batch Exp 4", "F6.2 Part B: Spliced liveGroup.allRows placed Batch Exp 4 on Exp Job's own child row 5");
  assert.equal(expBookAfter.values[5][0], "Other Client", "Other Job shifted cleanly to row 6 (r0=5)");
  assert.equal(expBookAfter.values[5][1], "Other Job", "Row 6 (r0=5) is Other Job");
  assert.equal(expBookAfter.values[5][75], "", "Other Job's expense slot 1 untouched");
});

test("F6.3 (Guarded): /api/portal/save-table-data permits NBtoFind input rows 5 & 10 in month cols and rejects formula row 12 / total col T with 403", async () => {
  const clientName = "Client Cat6 F63";
  const clientId = makeSyntheticUuid(6103);
  const clientSheetId = "sheet-cat6-f63-client";
  const masterSheetId = "sheet-cat6-f63-master";

  const nbGrid = Array.from({ length: 26 }, () => new Array(50).fill(""));
  nbGrid[0][0] = "Category";
  nbGrid[0][6] = "2026-01";
  nbGrid[2][0] = "Manual revenue targets";
  nbGrid[4][0] = "Manual direct costs";
  nbGrid[9][0] = "Total income targets";
  nbGrid[11][0] = "Budget targets";
  nbGrid[19][0] = "NB direct costs %";

  const adminUser = {
    email: "admin@example.test",
    name: "Admin Test",
    role: "Admin",
    isAdmin: true,
    isReadOnly: false,
    assignedClients: "*",
    _liveVerifiedAt: Date.now(),
  };

  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { client_mode: "sheet", master_mode: "sheet", sheet_bridge_mode: "off" },
        }),
      ],
      pma_users: [
        { email: "admin@example.test", name: "Admin Test", role: "Admin", status: "Active", assigned_clients: "*" },
      ],
    },
    sheetsBooks: {
      [clientSheetId]: {
        tabs: {
          NBtoFind: { sheetId: 1, values: nbGrid, rowCount: 30, colCount: 50 },
        },
      },
      ["1x_mock_ac_sheet"]: {},
    },
  });
  invalidateMasterEngineCache();

  // Seed AutoUpdates sheet mapping in global sheets or via AutoUpdates tab on canonical AC sheet
  const { getCanonicalAcSheetId } = await import("../../services/userPermissions.js");
  const acId = getCanonicalAcSheetId();
  globalThis.__pulseOfflineSheets.__setBook(acId, {
    tabs: {
      AutoUpdates: {
        values: [
          ["Client", "", "", "", "", "", "", "", "", "Recon", "", "Client", "Master"],
          [clientName, "", "", "", "", "", "", "", "", "", "", clientSheetId, masterSheetId],
        ],
      },
    },
  });

  // 1. Valid NBtoFind input row 5 (manual_direct_costs) in month col G is ALLOWED with 200
  const { req: reqRow5, res: resRow5 } = createMockReqRes({
    method: "POST",
    sessionUser: adminUser,
    body: {
      clientSheetId,
      clientName,
      sheetName: "NBtoFind",
      updates: [{ range: "NBtoFind!G5", value: 1200 }],
    },
  });
  await saveTableDataHandler(reqRow5, resRow5);
  assert.equal(resRow5.statusCode, 200, "F6.3: Valid input row 5 permitted with 200");

  // 2. Valid NBtoFind input row 10 (total_income_targets) in month col G is ALLOWED with 200
  const { req: reqRow10, res: resRow10 } = createMockReqRes({
    method: "POST",
    sessionUser: adminUser,
    body: {
      clientSheetId,
      clientName,
      sheetName: "NBtoFind",
      updates: [{ range: "NBtoFind!G10", value: 5000 }],
    },
  });
  await saveTableDataHandler(reqRow10, resRow10);
  assert.equal(resRow10.statusCode, 200, "F6.3: Valid input row 10 permitted with 200");

  // 3. Formula row 12 + total col T is REJECTED with 403
  const { req: reqRow12, res: resRow12 } = createMockReqRes({
    method: "POST",
    sessionUser: adminUser,
    body: {
      clientSheetId,
      clientName,
      sheetName: "NBtoFind",
      updates: [{ range: "NBtoFind!T12", value: 99999 }],
    },
  });
  await saveTableDataHandler(reqRow12, resRow12);
  assert.equal(resRow12.statusCode, 403, "F6.3: Formula row 12 + total col T rejected with HTTP 403!");
});

test("F6.4 (Guarded): parseTabGridToRelationalModel ignores blank template rows (AI='Yes'/AS=30/AG=0), preventing pulse_jobs bloat and row collisions", async () => {
  const clientName = "Client Cat6 F64";
  const clientId = makeSyntheticUuid(6104);
  const clientSheetId = "sheet-cat6-f64-client";

  // Build 1,050-row grid: 5 real jobs + 1,045 blank template rows (AI="Yes", AS=30, AG=0-formula)
  const vals = [makeConfirmedHeaders(107), new Array(107).fill("")];
  const forms = [new Array(107).fill(""), new Array(107).fill("")];
  for (let r = 2; r < 1052; r++) {
    if (r < 7) {
      const pop = makePopulatedJobRow(r + 1, {
        client: `Real Co ${r - 1}`,
        jobName: `Real Job ${r - 1}`,
        revenue: 2000,
        colCount: 107,
      });
      vals.push(pop.vals);
      forms.push(pop.forms);
    } else {
      const blank = makeTemplateBlankRow(r + 1, 107);
      vals.push(blank.vals);
      forms.push(blank.forms);
    }
  }

  const parsed = parseTabGridToRelationalModel({
    clientId,
    clientName,
    tabName: "Confirmed",
    valuesGrid: vals,
    formulasGrid: forms,
    notesGrid: {},
  });
  assert.equal(
    parsed.jobs.length,
    5,
    `F6.4: Blank template defaults ignored; materialized only ${parsed.jobs.length} real pulse_jobs rows`
  );

  // Feed materialized rows into Supabase and verify allocateSheetRowsAtomic allocates row 8 without collision
  resetOfflineHarness({
    supabaseSeed: {
      clients: [makeClientRowRecord({ clientId, clientName, clientSheetId, masterSheetId: "sheet-cat6-f64-master" })],
      pulse_jobs: parsed.jobs,
    },
  });
  invalidateMasterEngineCache();
  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });
  const alloc = await allocateSheetRowsAtomic(ctx, "Confirmed", 1, 2, 5000);
  assert.equal(
    parsed.jobs.some((j) => j.sheet_row_num === alloc[0]),
    false,
    `F6.4: allocateSheetRowsAtomic allocated free row ${alloc[0]} without collision`
  );

  // Round-trip projection invariants on real jobs (using bloated fixture)
  const bloatFixture = buildBloated5012TenantFixture();
  const activeJobs = bloatFixture.tables.pulse_jobs.slice(0, 5).map((j) => ({
    ...j,
    tab_type: "confirmed",
  }));
  const projV1 = projectRelationalModelToTabGrid({
    tabName: "Confirmed",
    jobs: activeJobs,
    invoicesByJobId: new Map(),
    expensesByJobId: new Map(),
    baseValuesGrid: [makeConfirmedHeaders(107), new Array(107).fill("")],
    baseFormulasGrid: [new Array(107).fill(""), new Array(107).fill("")],
    baseNotesGrid: {},
  });
  assert.equal(projV1.valuesGrid[1][0], "Customer 1");

  const projPhase8 = projectPhase8ModelToTabGrid({
    tabName: "Confirmed",
    jobs: activeJobs,
    invoicesByJobId: new Map(),
    expensesByJobId: new Map(),
    retainerPeriodsByJobId: new Map(),
    bridgeLayoutByEntityKey: new Map(),
    baseValuesGrid: [makeConfirmedHeaders(107), new Array(107).fill("")],
    baseFormulasGrid: [new Array(107).fill(""), new Array(107).fill("")],
    baseNotesGrid: {},
  });
  assert.equal(projPhase8.valuesGrid[1][0], "Customer 1");
});

test("F6.5 (Guarded): executeChangeRetainerEndDate shrink auto-expands grid; updateExpenseSlotDirect & addNewJobDirect use canonicalizeExpenseStatus; CWE-1236 sanitizeFormulaInput & sanitizeJobSlice", async () => {
  // 1. executeChangeRetainerEndDate shrink destinationIndex > currentMaxRows
  const clientSheetId = "sheet-cat6-f65-client";
  const masterSheetId = "sheet-cat6-f65-master";
  const headers = makeConfirmedHeaders(107);
  headers[45] = "Inv 1 no";
  headers[46] = "Inv 1 status";

  // Retainer parent at row 3 (Jan-Apr 2026 -> 4 rows: 3, 4, 5, 6), plus job at row 7 (trueLastRow = 7, grid rowCount = 7!)
  const pRet = makePopulatedJobRow(3, { client: "Shrink Co", jobName: "Shrink Ret", revenue: 1000, isRetainer: true });
  pRet.vals[36] = 46023; // 2026-01-01
  pRet.vals[37] = 46023;
  pRet.vals[38] = 46142; // 2026-04-30
  const c1 = new Array(107).fill("");
  c1[0] = "Shrink Co"; c1[1] = "Shrink Ret"; c1[41] = 1000; c1[42] = "PLACE-INV"; c1[43] = 46054;
  const c2 = new Array(107).fill("");
  c2[0] = "Shrink Co"; c2[1] = "Shrink Ret"; c2[41] = 1000; c2[42] = "PLACE-INV"; c2[43] = 46082;
  const c3 = new Array(107).fill("");
  c3[0] = "Shrink Co"; c3[1] = "Shrink Ret"; c3[41] = 1000; c3[42] = "PLACE-INV"; c3[43] = 46113;
  const jAfter = makePopulatedJobRow(7, { client: "After Co", jobName: "After Job", revenue: 500 });

  const vals = [headers, new Array(107).fill(""), pRet.vals, c1, c2, c3, jAfter.vals];

  const { rawSheets } = resetOfflineHarness({
    sheetsBooks: {
      [clientSheetId]: {
        tabs: {
          Confirmed: { sheetId: 1, values: vals, formulas: vals, rowCount: 7, colCount: 107 },
        },
      },
      [masterSheetId]: {
        tabs: {
          KeyInfo: { sheetId: 10, values: Array.from({ length: 30 }, () => new Array(30).fill("")), rowCount: 30, colCount: 30 },
          Alert: { sheetId: 11, values: Array.from({ length: 60 }, () => new Array(10).fill("")), rowCount: 60, colCount: 10 },
        },
      },
    },
  });

  // Shrink end date from 2026-04-30 to 2026-01-31 (trimLen = 2, trueLastRow = 7 -> auto-expands grid before moveDimension)
  const shrinkRes = await executeChangeRetainerEndDate(rawSheets, {
    clientSheetId,
    masterSheetId,
    client: "Shrink Co",
    jobName: "Shrink Ret",
    parentRowNum: 3,
    newEndDate: "2026-01-31",
    noEndDate: false,
  });
  assert.equal(shrinkRes.success, true, "F6.5: Shrink succeeded cleanly by inserting rows before moveDimension");

  // 2. updateExpenseSlotDirect calls canonicalizeInvoiceStatus on pulse_job_expenses
  const clientName = "Client Cat6 F65 Exp";
  const clientId = makeSyntheticUuid(6105);
  const expJobId = makeSyntheticUuid(6501);
  const expSlotId = makeSyntheticUuid(6502);
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId: "sheet-cat6-f65-exp",
          masterSheetId: "sheet-cat6-f65-exp-master",
          modes: { jobs_write_mode: "relational_direct", jobs_mode: "relational", jobs_read_mode: "relational", sheet_bridge_mode: "shadow" },
        }),
      ],
      pulse_jobs: [
        {
          id: expJobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 3,
          sheet_child_row_count: 0,
          customer_name: "Co",
          job_name: "Job",
          job_type: "Project",
          status: "Confirmed",
        },
      ],
      pulse_job_expenses: [
        {
          id: expSlotId,
          client_id: clientId,
          job_id: expJobId,
          row_offset: 0,
          slot_index: 0,
          amount: 100,
          days_to_pay: 30,
          is_placeholder: false,
          custom_formulas: {},
        },
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          row_count: 5,
          col_count: 107,
          base_values_grid: [headers, new Array(107).fill(""), jAfter.vals],
          formulas_blueprint: [],
          notes_meta: {},
          blueprint_format_version: 2,
          updated_at: "2026-02-01T00:00:00.000Z",
        },
      ],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const updExpRes = await updateExpenseSlotDirect({
    clientSheetId: "sheet-cat6-f65-exp",
    tabName: "Confirmed",
    rowNum: 3,
    slotNum: 1,
    expense: { description: "Travel", amount: 100, vat: "No", date: "2026-02-01", daysToPay: 30, status: "Part paid", transactionId: "TX-1" },
  });
  assert.equal(updExpRes.handled, true);
  assert.equal(updExpRes.success, true);
  const updatedExp = supabase.__getRows("pulse_job_expenses").find((e) => e.id === expSlotId);
  assert.ok(updatedExp, "F6.5: pulse_job_expenses row updated");
  assert.equal(
    updatedExp.status,
    "Part-paid (paid)",
    "F6.5: updateExpenseSlotDirect used canonicalizeExpenseStatus ('Part paid' -> 'Part-paid (paid)')"
  );
  assert.equal(
    supabase.__opLog.some((op) => op.table === "pulse_job_expenses" && op.op === "update" && !op.error),
    true,
    "F6.5: pulse_job_expenses update committed"
  );
  assert.ok(
    supabase.__getRows("pulse_sheet_bridge_layout_map").some((lm) => lm.entity_id === expSlotId),
    "F6.5: syncJobBridgeLayoutAfterDirectWrite populated pulse_sheet_bridge_layout_map without PostgrestFilterBuilder.catch TypeError"
  );

  // Also verify addNewJobDirect exhibits canonicalizeInvoiceStatus (line 3014) on pulse_job_expenses
  const addJobRes = await addNewJobDirect({
    clientSheetId: "sheet-cat6-f65-exp",
    targetTab: "Confirmed",
    jobData: {
      client: "New Exp Co",
      jobName: "New Exp Job",
      revenue: 500,
      directCosts: 250,
      vat: "Yes",
      projectRetainer: "Project",
      startDate: "2026-02-01",
      endDate: "2026-02-28",
      expenses: [{ description: "Subcontractor", amount: 250, vat: "No", date: "2026-02-05", daysToPay: 30, status: "Part paid", transactionId: "TX-2" }],
    },
  });
  assert.equal(addJobRes.handled, true);
  assert.equal(addJobRes.success, true);
  const insertedExp = supabase.__getRows("pulse_job_expenses").find((e) => e.description === "Subcontractor");
  assert.ok(insertedExp, "F6.5: addNewJobDirect inserted pulse_job_expenses row");
  assert.equal(
    insertedExp.status,
    "Part-paid (paid)",
    "F6.5: addNewJobDirect also used canonicalizeExpenseStatus ('Part paid' -> 'Part-paid (paid)')"
  );
  assert.ok(
    supabase.__getRows("pulse_sheet_bridge_layout_map").some((lm) => lm.entity_id === insertedExp.id),
    "F6.5: addNewJobDirect synced pulse_sheet_bridge_layout_map cleanly"
  );
  const offCtx = { clientId, clientName, sheetBridgeMode: "off" };
  const skippedOffRes = await syncJobBridgeLayoutAfterDirectWrite(supabase, offCtx, { tabName: "Confirmed", jobId: expJobId });
  assert.deepEqual(skippedOffRes, { synced: false, skipped: true, reason: "bridge_off" }, "F6.5: syncJobBridgeLayoutAfterDirectWrite skips when sheetBridgeMode is off");

  // 3. CWE-1236 sanitizeFormulaInput & sanitizeJobSlice invariants
  assert.equal(sanitizeFormulaInput("-500"), "-500", "Finite negative number preserved");
  assert.equal(sanitizeFormulaInput("+25.5"), "+25.5", "Finite positive number preserved");
  assert.equal(sanitizeFormulaInput('=HYPERLINK("https://evil.test")'), '\'=HYPERLINK("https://evil.test")', "Dangerous formula prefixed with '");
  assert.equal(sanitizeFormulaInput("  @SUM(A1)"), "'@SUM(A1)", "Leading whitespace + @ neutralized");

  const sanitizedSlice = sanitizeJobSlice(
    ['=IMPORTXML("https://evil.test","//a")', "100", "=SUM(A1:A2)"],
    { isJobCosting: true, isPrimaryRange: true, canEnterFormulas: false, rangeKind: "other" }
  );
  assert.equal(sanitizedSlice[0], '\'=IMPORTXML("https://evil.test","//a")', "IMPORTXML neutralized even in job slice");
  assert.equal(sanitizedSlice[1], "100");
  assert.equal(sanitizedSlice[2], "'=SUM(A1:A2)", "Non-privileged formula neutralized when canEnterFormulas=false");
});

test("M1 Archetype (buildOrphanChild1178TenantFixture): 1,178 pulse_jobs pagination, 2,002 layout map entries, and 2 orphan Pipeline child rows (rows 111-112)", async () => {
  const orphanFixture = buildOrphanChild1178TenantFixture({
    clientName: "Client Cat6 Orphan1178",
    clientId: makeSyntheticUuid(6106),
    clientSheetId: "sheet-cat6-orphan-client",
    masterSheetId: "sheet-cat6-orphan-master",
  });

  // 1. parseTabGridToRelationalModel on Pipeline grid with 2 contiguous orphan child rows (rows 111 & 112)
  const parsedContig = parseTabGridToRelationalModel({
    clientId: orphanFixture.clientId,
    clientName: orphanFixture.clientName,
    tabName: "Pipeline",
    valuesGrid: orphanFixture.pipelineGrid.values,
    formulasGrid: [],
    notesGrid: {},
  });
  const parentAt110 = parsedContig.jobs.find((j) => j.sheet_row_num === 110);
  assert.ok(parentAt110, "Parent Pipeline job at row 110 parsed");
  assert.equal(
    parentAt110.sheet_child_row_count,
    2,
    "Contiguous orphan rows 111-112 are absorbed into row 110 (sheet_child_row_count=2 vs DB 0 drift)"
  );
  assert.equal(parentAt110.invoices.length, 2, "Orphan rows 111-112 invoice slots captured on row 110");
  assert.equal(parentAt110.expenses.length, 2, "Orphan rows 111-112 expense slots captured on row 110");

  // 2. When separated from row 110 by a blank row, rows 111-112 become 2 standalone nameless orphan pulse_jobs!
  const gappedVals = orphanFixture.pipelineGrid.values.map((r) => [...r]);
  gappedVals[109] = new Array(108).fill(""); // blank row 110 breaks contiguity before orphanRowNums [111, 112]
  const parsedGapped = parseTabGridToRelationalModel({
    clientId: orphanFixture.clientId,
    clientName: orphanFixture.clientName,
    tabName: "Pipeline",
    valuesGrid: gappedVals,
    formulasGrid: [],
    notesGrid: {},
  });
  const orphanJobs = parsedGapped.jobs.filter((j) => orphanFixture.orphanRowNums.includes(j.sheet_row_num));
  assert.equal(orphanJobs.length, 1, "Non-contiguous orphan row 111 materializes as a standalone nameless job and absorbs contiguous row 112");
  assert.equal(orphanJobs[0].sheet_row_num, 111, "Orphan parent starts at row 111");
  assert.equal(orphanJobs[0].sheet_child_row_count, 1, "Orphan row 111 absorbs contiguous orphan row 112");
  assert.equal(orphanJobs[0].customer_name, "", "Orphan row 111 has empty customer_name");
  assert.equal(orphanJobs[0].job_name, "", "Orphan row 111 has empty job_name");
  assert.equal(orphanJobs[0].invoices.length, 2, "Both orphan rows' invoice slots captured");
  assert.equal(orphanJobs[0].expenses.length, 2, "Both orphan rows' expense slots captured");

  // 3. Seed all 1,178 pulse_jobs + 2,002 pulse_sheet_bridge_layout_map entries into offline Supabase
  const seededJobs = orphanFixture.tables.pulse_jobs.map((j) => ({
    ...j,
    tab_type: String(j.tab_type || "").toLowerCase(),
  }));
  // Inject a duplicate Pipeline job coordinate matching seededJobs[1100].sheet_row_num (job index > 1000 overall)
  const dupPipeRow = seededJobs[1100].sheet_row_num;
  seededJobs.push({
    ...seededJobs[1100],
    id: makeSyntheticUuid(69999),
    tab_type: "pipeline",
    sheet_row_num: dupPipeRow,
  });

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: orphanFixture.tables.clients,
      pulse_jobs: seededJobs,
      pulse_sheet_bridge_layout_map: orphanFixture.tables.pulse_sheet_bridge_layout_map,
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const ctx = await resolveSupabaseSheetContext({
    clientName: orphanFixture.clientName,
    spreadsheetId: orphanFixture.clientSheetId,
  });

  // Paginated preloadClientRelationalJobsBundle retrieves all 1,179 seeded jobs (194 Confirmed + 985 Pipeline)
  const bundle = await preloadClientRelationalJobsBundle(ctx);
  assert.equal(bundle.jobsByTab.Confirmed.length, 194, "Paginated loader retrieves all 194 Confirmed jobs");
  assert.equal(bundle.jobsByTab.Pipeline.length, 985, "Paginated loader retrieves all 985 Pipeline jobs");

  // Paginated verifyDirectRelationalWriteParity catches Pipeline duplicate past row 1,000!
  const parity = await verifyDirectRelationalWriteParity({ clientName: orphanFixture.clientName });
  const entry = parity.results.find((r) => r.clientName === orphanFixture.clientName);
  assert.ok(entry, "Parity result entry returned for 1,178-row orphan tenant");
  assert.ok(
    entry.issues.some((msg) => msg.includes("Duplicate job coordinate") && msg.includes(String(dupPipeRow))),
    `Paginated verifyDirectRelationalWriteParity detected Pipeline duplicate at row ${dupPipeRow} past 1,000 rows`
  );

  // Check paginated vs unpaginated bridge layout map (2,002 entries) and reconcileInboundSheetJobSlotsWithBridgeMap
  const unpaginatedLayout = await supabase
    .from("pulse_sheet_bridge_layout_map")
    .select("*")
    .eq("client_id", orphanFixture.clientId);
  assert.equal(unpaginatedLayout.data.length, 1000, "Unpaginated query caps at 1,000; paginated layout map handles all 2,002");

  const recon = reconcileInboundSheetJobSlotsWithBridgeMap({
    existingJobs: bundle.jobsByTab.Pipeline.slice(0, 103),
    bridgeLayoutRows: orphanFixture.tables.pulse_sheet_bridge_layout_map,
    liveParsedJobs: parsedContig.jobs,
  });
  assert.ok(recon.matchedCount >= 100, `reconcileInboundSheetJobSlotsWithBridgeMap matched ${recon.matchedCount} Pipeline jobs across 2,002 layout map entries`);
});

test("Stage 1 DeepInvestigator & Watchdog Guards: moveAccountingItemToJob Outgoings safety, delete-job variable retainer anchor, confirm-job _skipFormulaRecompute, and Watchdog integrity telemetry", async () => {
  // 1. moveAccountingItemToJob Case 2: Outgoings removal is NOT committed when Confirmed write fails
  const clientName = "Client Move Guard";
  const clientId = makeSyntheticUuid(6201);
  const clientSheetId = "sheet-move-guard-client";
  const masterSheetId = "sheet-move-guard-master";

  const confHeaders = makeConfirmedHeaders(107);
  const jobRow = makePopulatedJobRow(3, { client: "Dest Co", jobName: "Dest Job", revenue: 1000, colCount: 107 }).vals;
  const confVals = [confHeaders, new Array(107).fill(""), jobRow];

  const outgVals = Array.from({ length: 120 }, () => new Array(50).fill(""));
  outgVals[0][6] = new Date(2026, 1, 1); // G1 = Feb 2026
  outgVals[12][0] = "Contractor Bob";
  outgVals[12][6] = 400;
  const outgNotes = {
    "12:6": "{App ID: APP-MOVE-1}{Amt: 400}{Status: Received}{Rec date: 10-Feb-26}{Pay date:}{Description: Dev work}",
  };

  const jnlHeaders = ["Date", "Description", "Amount", "Reference", "Account Name", "Status", "Transaction ID", "Date Paid", "VAT", "Gross", "Currency"];
  const jnlRows = [
    jnlHeaders,
    ["10-Feb-26", "Dev work", 400, "REF-1", "Contractors", "AUTHORISED", "APP-MOVE-1", "", 0, 400, "GBP"],
  ];
  const jnlGrid = Array.from({ length: 5 }, (_, r) => {
    const row = new Array(95).fill("");
    if (r >= 2 && r < 4) {
      const src = jnlRows[r - 2];
      for (let c = 0; c < src.length; c++) row[78 + c] = src[c]; // CA = col 78
    }
    return row;
  });

  const { rawSheets: moveSheets } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { client_mode: "sheet", master_mode: "sheet", sheet_bridge_mode: "off" },
        }),
      ],
    },
    sheetsBooks: {
      [clientSheetId]: {
        tabs: {
          Confirmed: { sheetId: 1, values: confVals, formulas: confVals, rowCount: 30, colCount: 107 },
          Outgoings: { sheetId: 2, values: outgVals, formulas: outgVals, notes: outgNotes, rowCount: 120, colCount: 50 },
          OutgNotes: { sheetId: 3, values: Array.from({ length: 120 }, () => new Array(50).fill("")), rowCount: 120, colCount: 50 },
        },
      },
      [masterSheetId]: {
        tabs: {
          JnlAppList: { sheetId: 10, values: jnlGrid, rowCount: 10, colCount: 95 },
          KeyInfo: { sheetId: 11, values: Array.from({ length: 42 }, () => new Array(50).fill("")), rowCount: 42, colCount: 50 },
          Alert: { sheetId: 12, values: Array.from({ length: 60 }, () => new Array(10).fill("")), rowCount: 60, colCount: 10 },
        },
      },
    },
  });
  invalidateMasterEngineCache();

  // Wrap sheets.spreadsheets.values.batchUpdate to fail ONLY when writing Confirmed!
  const failingConfirmedSheets = {
    spreadsheets: {
      get: moveSheets.spreadsheets.get,
      batchUpdate: moveSheets.spreadsheets.batchUpdate,
      values: {
        get: moveSheets.spreadsheets.values.get,
        batchGet: moveSheets.spreadsheets.values.batchGet,
        update: moveSheets.spreadsheets.values.update,
        clear: moveSheets.spreadsheets.values.clear,
        batchClear: moveSheets.spreadsheets.values.batchClear,
        append: moveSheets.spreadsheets.values.append,
        async batchUpdate(params) {
          const ranges = (params?.requestBody?.data || []).map((d) => String(d.range || ""));
          if (ranges.some((r) => r.startsWith("Confirmed!"))) {
            throw new Error("Simulated Confirmed slot write failure");
          }
          return moveSheets.spreadsheets.values.batchUpdate(params);
        },
      },
    },
  };

  await assert.rejects(
    () =>
      moveAccountingItemToJob({
        sheets: failingConfirmedSheets,
        clientSheetId,
        masterSheetId,
        clientName,
        itemType: "directCost",
        itemKey: "APP-MOVE-1",
        sourceType: "outgoings",
        targetJob: { client: "Dest Co", jobName: "Dest Job", rowNum: 3 },
      }),
    /Simulated Confirmed slot write failure/
  );

  // Verify Outgoings value (400) and {App ID: APP-MOVE-1} note are COMPLETELY UNTOUCHED!
  const outgAfterFail = moveSheets.__getBook(clientSheetId).sheets.find((s) => s.properties.title === "Outgoings");
  assert.equal(outgAfterFail.values[12][6], 400, "Outgoings value preserved when Confirmed write failed");
  assert.ok(String(outgAfterFail.notes["12:6"] || "").includes("APP-MOVE-1"), "Outgoings note preserved when Confirmed write failed");

  // 2. delete-job variable retainer resolves authoritative jobUuid anchor when rowNumber is stale
  const varClientName = "Client Var Del";
  const varClientId = makeSyntheticUuid(6202);
  const varClientSheetId = "sheet-var-del-client";
  const varMasterSheetId = "sheet-var-del-master";
  const varJobUuid = makeSyntheticUuid(6299);
  const varRows = [
    makeConfirmedHeaders(107),
    new Array(107).fill(""),
    makePopulatedJobRow(3, { client: "Other Co", jobName: "Other Job", revenue: 500 }).vals,
    ...Array.from({ length: 6 }, () => new Array(107).fill("")),
    makeVarRetainerRow(10, { client: "Var Del Co", seriesName: "Target Var Series", monthIso: "2026-02" }),
    makeVarRetainerRow(11, { client: "Var Del Co", seriesName: "Target Var Series", monthIso: "2026-03" }),
  ];
  const adminUser = {
    email: "admin@example.test",
    name: "Admin Test",
    role: "Admin",
    isAdmin: true,
    isReadOnly: false,
    assignedClients: "*",
    _liveVerifiedAt: Date.now(),
  };
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId: varClientId,
          clientName: varClientName,
          clientSheetId: varClientSheetId,
          masterSheetId: varMasterSheetId,
          modes: { client_mode: "sheet", master_mode: "sheet", jobs_mode: "relational", sheet_bridge_mode: "off" },
        }),
      ],
      pma_users: [{ email: "admin@example.test", name: "Admin Test", role: "Admin", status: "Active", assigned_clients: "*" }],
      pulse_jobs: [
        {
          id: varJobUuid,
          client_id: varClientId,
          client_name: varClientName,
          tab_type: "confirmed",
          sheet_row_num: 10,
          sheet_child_row_count: 0,
          customer_name: "Var Del Co",
          job_name: "Target Var Series - 2026-02",
          uneven_split: "[VarRetainer] Target Var Series | baseRev:1000 | baseDc:0 | sendDay:28 | end:2026-04-30",
          status: "Confirmed",
        },
      ],
    },
    sheetsBooks: {
      [varClientSheetId]: {
        tabs: {
          Confirmed: { sheetId: 1, values: varRows, formulas: varRows, rowCount: 30, colCount: 107 },
        },
      },
      [varMasterSheetId]: { tabs: { KeyInfo: { sheetId: 2, values: [[""]], rowCount: 30, colCount: 30 } } },
    },
  });
  const { getCanonicalAcSheetId } = await import("../../services/userPermissions.js");
  globalThis.__pulseOfflineSheets.__setBook(getCanonicalAcSheetId(), {
    tabs: {
      AutoUpdates: {
        values: [
          ["Client", "", "", "", "", "", "", "", "", "Recon", "", "Client", "Master"],
          [varClientName, "", "", "", "", "", "", "", "", "", "", varClientSheetId, varMasterSheetId],
        ],
      },
    },
  });
  invalidateMasterEngineCache();

  // Pass STALE rowNumber=3 (points to Other Co!) with authoritative jobUuid pointing to row 10!
  const { req: delReq, res: delRes } = createMockReqRes({
    method: "POST",
    sessionUser: adminUser,
    body: {
      clientSheetId: varClientSheetId,
      clientName: varClientName,
      tabName: "confirmed",
      rowNumber: 3, // stale!
      jobUuid: varJobUuid,
      isVariableRetainerSeries: true,
    },
  });
  await deleteJobHandler(delReq, delRes);
  assert.equal(delRes.statusCode, 200, "delete-job resolved authoritative variable retainer anchor at row 10");
  assert.equal(delRes.body.deletedRowNumber, 10);
  assert.equal(delRes.body.clearedRowsCount, 2);
  const varBookAfter = globalThis.__pulseOfflineSheets.__getBook(varClientSheetId).sheets[0];
  assert.equal(varBookAfter.values[2][0], "Other Co", "Other Co at stale row 3 was NOT touched");
  assert.equal(varBookAfter.values[9][0], "", "Variable retainer at authoritative row 10 was cleared");

  // 3. confirm-job pre-write row-grouping batchUpdate sets _skipFormulaRecompute: true cleanly in supabase mode
  const confClientName = "Client Confirm Skip";
  const confClientId = makeSyntheticUuid(6203);
  const confClientSheetId = "sheet-conf-skip-client";
  const confMasterSheetId = "sheet-conf-skip-master";
  const pipeParent = makePopulatedJobRow(3, { client: "Pipe Co", jobName: "Pipe Proj", revenue: 1200, colCount: 108 }).vals;
  const pipeChild = new Array(108).fill("");
  pipeChild[0] = "Pipe Co";
  pipeChild[1] = "Pipe Proj";
  pipeChild[41] = 600;
  pipeChild[42] = "INV-C1";
  const confStartRows = Array.from({ length: 10 }, (_, i) =>
    i === 0 ? makeConfirmedHeaders(107) : new Array(107).fill("")
  );
  const pipeStartRows = Array.from({ length: 10 }, (_, i) => {
    if (i === 0) return makeConfirmedHeaders(108);
    if (i === 2) return pipeParent;
    if (i === 3) return pipeChild;
    return new Array(108).fill("");
  });
  const { supabase: sbConf } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId: confClientId,
          clientName: confClientName,
          clientSheetId: confClientSheetId,
          masterSheetId: confMasterSheetId,
          modes: { client_mode: "supabase", master_mode: "sheet", sheet_bridge_mode: "off" },
        }),
      ],
      pulse_jobs: [
        {
          id: makeSyntheticUuid(62031),
          client_id: confClientId,
          client_name: confClientName,
          tab_type: "pipeline",
          sheet_row_num: 3,
          sheet_child_row_count: 1,
          customer_name: "Pipe Co",
          job_name: "Pipe Proj",
          revenue: 1200,
          job_status: "Active",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: confClientId,
          client_name: confClientName,
          tab_name: "Confirmed",
          sheet_id: 1,
          row_count: confStartRows.length,
          col_count: 107,
          base_values_grid: confStartRows,
          formulas_blueprint: confStartRows,
          notes_meta: {},
        },
        {
          client_id: confClientId,
          client_name: confClientName,
          tab_name: "Pipeline",
          sheet_id: 2,
          row_count: pipeStartRows.length,
          col_count: 108,
          base_values_grid: pipeStartRows,
          formulas_blueprint: pipeStartRows,
          notes_meta: {},
        },
        {
          client_id: confClientId,
          client_name: confClientName,
          tab_name: "KeyInfo",
          sheet_id: 3,
          row_count: 35,
          col_count: 30,
          base_values_grid: Array.from({ length: 35 }, () => new Array(30).fill("")),
          formulas_blueprint: Array.from({ length: 35 }, () => new Array(30).fill("")),
          notes_meta: {},
        },
      ],
      pma_users: [{ email: "admin@example.test", name: "Admin Test", role: "Admin", status: "Active", assigned_clients: "*" }],
    },
  });
  globalThis.__pulseOfflineSheets.__setBook(getCanonicalAcSheetId(), {
    tabs: {
      AutoUpdates: {
        values: [
          ["Client", "", "", "", "", "", "", "", "", "Recon", "", "Client", "Master"],
          [confClientName, "", "", "", "", "", "", "", "", "", "", confClientSheetId, confMasterSheetId],
        ],
      },
    },
  });
  invalidateMasterEngineCache();
  const { req: confReq, res: confRes } = createMockReqRes({
    method: "POST",
    sessionUser: adminUser,
    body: { clientSheetId: confClientSheetId, clientName: confClientName, pipelineRow: 3 },
  });
  await confirmJobHandler(confReq, confRes);
  assert.equal(confRes.statusCode, 200, "confirm-job succeeds with _skipFormulaRecompute: true in supabase client_mode");
  const { data: updatedConfRows } = await sbConf
    .from("pulse_client_tab_blueprints")
    .select("*")
    .eq("client_name", confClientName)
    .eq("tab_name", "Confirmed");
  const updatedConfBp = updatedConfRows?.[0];
  assert.ok(updatedConfBp, "Confirmed blueprint persisted after confirm-job");
  const confPersistedRows = updatedConfBp.base_values_grid || [];
  assert.ok(
    confPersistedRows.some((r) => String(r?.[0] || "") === "Pipe Co" && String(r?.[1] || "") === "Pipe Proj"),
    "confirm-job moved Pipe Proj cleanly into Confirmed blueprint"
  );

  // 4. Patch 04: systemHealthWatchdog integrity telemetry & circuit breaker surfacing
  const wdClientId = makeSyntheticUuid(6204);
  const wdClientName = "Client Watchdog Test";
  const archivedClientId = makeSyntheticUuid(6205);
  const archivedClientName = "Archived Watchdog Client";
  const retainerSeriesId = makeSyntheticUuid(6206);
  const bloatedJobs = Array.from({ length: 1005 }, (_, i) => ({
    id: makeSyntheticUuid(68000 + i),
    client_id: wdClientId,
    client_name: wdClientName,
    tab_type: "confirmed",
    retainer_series_id: i === 0 ? retainerSeriesId : null,
    sheet_row_num: i === 1004 ? 2 : i + 2, // duplicate row 2 + >1,000 blank rows
    sheet_child_row_count: 0,
    customer_name: i === 0 ? "Real Co" : "",
    job_name: i === 0 ? "Real Job" : "",
    revenue: i === 0 ? 1000 : 0,
    direct_costs: 0,
    recharged_expenses: 0,
  }));
  const confRowValues = new Array(45).fill("");
  confRowValues[32] = 1000; // AG > 0.05
  confRowValues[41] = 0; // AP collapsed to 0
  const confRowFormulas = new Array(45).fill("");
  confRowFormulas[41] = ""; // AP lost formula
  const { supabase: wdSb, redis: wdRedis } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId: wdClientId,
          clientName: wdClientName,
          clientSheetId: "sheet-wd-client",
          masterSheetId: "sheet-wd-master",
          modes: { sheet_bridge_mode: "live" },
        }),
        {
          ...makeClientRowRecord({
            clientId: archivedClientId,
            clientName: archivedClientName,
            clientSheetId: "sheet-arch-client",
            masterSheetId: "sheet-arch-master",
          }),
          status: "archived",
        },
      ],
      client_setup_state: [{ client_name: wdClientName, setup_status: "live" }],
      pulse_jobs: bloatedJobs,
      pulse_client_tab_blueprints: [
        {
          client_id: wdClientId,
          client_name: wdClientName,
          tab_name: "ConfCalcs",
          row_count: 2,
          col_count: 2,
          base_values_grid: [["#REF!", ""]],
          formulas_blueprint: [["", ""]],
          notes_meta: {},
        },
        {
          client_id: wdClientId,
          client_name: wdClientName,
          tab_name: "OutgNotes",
          row_count: 2,
          col_count: 90,
          base_values_grid: [["", ""]],
          formulas_blueprint: [new Array(90).fill("")], // CH:HG wiped!
          notes_meta: {},
        },
        {
          client_id: wdClientId,
          client_name: wdClientName,
          tab_name: "Confirmed",
          row_count: 2,
          col_count: 45,
          base_values_grid: [new Array(45).fill(""), confRowValues],
          formulas_blueprint: [new Array(45).fill(""), confRowFormulas],
          notes_meta: { __confirmedApFormulaRows: { "2": true } },
        },
        {
          client_id: archivedClientId,
          client_name: archivedClientName,
          tab_name: "ConfCalcs",
          row_count: 2,
          col_count: 2,
          base_values_grid: [["#VALUE!", ""]],
          formulas_blueprint: [["", ""]],
          notes_meta: {},
        },
      ],
      pulse_master_comparisons: [
        {
          client_id: wdClientId,
          comparison_type: "pl_comp",
          rows_grid: [["#NUM!", ""]],
        },
      ],
      pulse_master_sync_configs: [
        {
          client_id: wdClientId,
          master_key_info_grid: [["#NAME?", ""]],
        },
      ],
      system_config: [],
      pulse_execution_logs: [],
      parity_check_runs: [],
      pulse_audit_logs: [],
    },
  });
  invalidateSystemHealthCache();
  const telemetry = await collectAndPersistSystemIntegrityTelemetry({ sb: wdSb });
  assert.equal(telemetry.clientsEvaluated, 1, "Watchdog ignores archived clients");
  assert.equal(telemetry.bloatedClients.length, 1, "Watchdog detected >1,000 pulse_jobs bloat");
  assert.equal(telemetry.driftClients.length, 1, "Watchdog detected duplicate coordinate drift");
  assert.equal(telemetry.criticalErrorClients.length, 1, "Watchdog detected #REF!/#NUM!/#NAME? formula errors on active client only");
  assert.ok(
    telemetry.criticalErrorClients[0].samples.some((s) => s.startsWith("pl_comp!")),
    "Watchdog scans pulse_master_comparisons.rows_grid"
  );
  assert.ok(
    telemetry.criticalErrorClients[0].samples.some((s) => s.startsWith("MasterKeyInfo!")),
    "Watchdog scans pulse_master_sync_configs.master_key_info_grid"
  );
  assert.ok(telemetry.wipedFormulaIssues.some((w) => w.kind === "outgnotes_ch_hg_wiped"));
  assert.ok(telemetry.wipedFormulaIssues.some((w) => w.kind === "unhydrated_calcs_formula"));
  assert.ok(telemetry.wipedFormulaIssues.some((w) => w.kind === "confirmed_ap_formula_regression"));

  await wdRedis.set(
    "pulse:triage_refresh_status",
    JSON.stringify({
      status: "running",
      step: "sweep",
      progress: "Scanning ANRPR (2/13)...",
      updatedAt: Date.now() - 240000,
    })
  );

  await recordCircuitBreakerTripTelemetry({
    clientName: wdClientName,
    subsystem: "sheet_bridge",
    tabName: "Confirmed",
    reason: "Row-shift circuit breaker tripped on Confirmed",
  });
  const healthSummary = await getSystemHealthSummary({ bypassCache: true });
  const issueIds = new Set(healthSummary.issues.map((i) => i.id));
  assert.ok(issueIds.has("pulse_jobs_bloat"));
  assert.ok(issueIds.has("bridge_alignment_drift"));
  assert.ok(issueIds.has("critical_formula_errors"));
  assert.ok(issueIds.has("wiped_formulas_and_hydration"));
  assert.ok(issueIds.has("circuit_breaker_and_automator_aborts"));
  const stalledIssue = healthSummary.issues.find((i) => i.id === "flag_sweep_health");
  assert.equal(stalledIssue?.title, "Background alert refresh appears stalled");
  assert.ok(stalledIssue?.detail.includes("sweep — Scanning ANRPR (2/13)..."));

  // Compact V2 (__BP_V2__ + __compact_meta) watchdog parity without 5,000-row expansion
  const cmpClientId = makeSyntheticUuid(6207);
  const cmpClientName = "Client Watchdog Compact V2";
  const cmpRetainerRow = new Array(45).fill("");
  cmpRetainerRow[32] = 500;
  cmpRetainerRow[41] = 0;
  cmpRetainerRow[5] = "#ERROR!";
  const { supabase: cmpSb } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId: cmpClientId,
          clientName: cmpClientName,
          clientSheetId: "sheet-cmp-client",
          masterSheetId: "sheet-cmp-master",
        }),
      ],
      client_setup_state: [{ client_name: cmpClientName, setup_status: "live" }],
      pulse_jobs: [
        {
          id: makeSyntheticUuid(69001),
          client_id: cmpClientId,
          client_name: cmpClientName,
          tab_type: "confirmed",
          retainer_series_id: makeSyntheticUuid(69002),
          sheet_row_num: 200,
          sheet_child_row_count: 0,
          customer_name: "Compact Co",
          job_name: "Compact Retainer",
          revenue: 500,
          direct_costs: 0,
          recharged_expenses: 0,
        },
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: cmpClientId,
          client_name: cmpClientName,
          tab_name: "ConfCalcs",
          row_count: 500,
          col_count: 10,
          base_values_grid: [["", ""], ["", ""], ["", ""], ["", ""]],
          formulas_blueprint: ["__BP_V2__", { rows: 4, cols: 10, lits: [[0, 0, "=MAP(A1:A2,LAMBDA(x,x))"]], vRuns: [], hRuns: [], b77: [] }],
          notes_meta: { __compact_meta: { totalRows: 500, templateRowIdx: 2 } },
        },
        {
          client_id: cmpClientId,
          client_name: cmpClientName,
          tab_name: "Confirmed",
          row_count: 500,
          col_count: 45,
          base_values_grid: [new Array(45).fill(""), new Array(45).fill(""), cmpRetainerRow, new Array(45).fill("")],
          formulas_blueprint: ["__BP_V2__", { rows: 4, cols: 45, lits: [], vRuns: [], hRuns: [], b77: [] }],
          notes_meta: { __compact_meta: { totalRows: 500, templateRowIdx: 2 } },
        },
      ],
      system_config: [],
      pulse_execution_logs: [],
      parity_check_runs: [],
      pulse_audit_logs: [],
    },
  });
  invalidateSystemHealthCache();
  const cmpTelemetry = await collectAndPersistSystemIntegrityTelemetry({ sb: cmpSb });
  assert.ok(
    !cmpTelemetry.wipedFormulaIssues.some((w) => w.kind === "unhydrated_calcs_formula" && w.tab === "ConfCalcs"),
    "Compact __BP_V2__ ConfCalcs A1 formula is recognized without full grid expansion"
  );
  assert.ok(
    cmpTelemetry.wipedFormulaIssues.some((w) => w.kind === "confirmed_ap_formula_regression" && w.count === 1),
    "Compact Confirmed!AP regression is detected for retainer rows inside compacted range"
  );
  assert.equal(
    cmpTelemetry.criticalErrorClients[0]?.criticalCount,
    497,
    "Compact template error multiplicity matches expanded 500-row count (rows 3..499)"
  );

  // 5. Tightened watchdog detectors:
  //    (a) multi-row fixed retainer parent with blank AP and populated child AP is NOT flagged
  //    (b) >1,000 multi-entity layout rows with <=1,000 jobs and <200 orphans is NOT flagged as bloat
  //    (c) non-core legacy tabs (DataForReport/Report/Monthly/Welcome) go to legacyFormulaErrorClients, not criticalErrorClients
  //    (d) fail-closed DB error guard throws instead of writing clientsEvaluated: 0
  const okClientId = makeSyntheticUuid(6210);
  const okClientName = "Client Watchdog Clean Retainer";
  const multiEntityLayout = [
    ...Array.from({ length: 100 }, (_, i) => ({
      id: makeSyntheticUuid(71000 + i),
      client_id: okClientId,
      tab_name: "Confirmed",
      entity_type: "job",
      entity_id: makeSyntheticUuid(72000 + i),
      sheet_row_num: i + 3,
    })),
    ...Array.from({ length: 600 }, (_, i) => ({
      id: makeSyntheticUuid(73000 + i),
      client_id: okClientId,
      tab_name: "Confirmed",
      entity_type: "job_invoice",
      entity_id: makeSyntheticUuid(74000 + i),
      sheet_row_num: 3,
    })),
    ...Array.from({ length: 500 }, (_, i) => ({
      id: makeSyntheticUuid(75000 + i),
      client_id: okClientId,
      tab_name: "Confirmed",
      entity_type: "retainer_period",
      entity_id: makeSyntheticUuid(76000 + i),
      sheet_row_num: 4,
    })),
  ];
  const okJobs = Array.from({ length: 100 }, (_, i) => ({
    id: makeSyntheticUuid(72000 + i),
    client_id: okClientId,
    client_name: okClientName,
    tab_type: "confirmed",
    retainer_series_id: i === 0 ? makeSyntheticUuid(77001) : null,
    sheet_row_num: i === 0 ? 3 : i + 10,
    sheet_child_row_count: i === 0 ? 2 : 0,
    customer_name: `Client ${i}`,
    job_name: `Job ${i}`,
    revenue: 1300,
    direct_costs: 0,
    recharged_expenses: 0,
  }));
  const fixedRetParent = new Array(45).fill("");
  fixedRetParent[0] = "Client 0";
  fixedRetParent[1] = "Retainer 0";
  fixedRetParent[32] = 1300; // AG fee on parent
  fixedRetParent[41] = "";   // AP intentionally blank on multi-row parent
  const fixedRetChild = new Array(45).fill("");
  fixedRetChild[0] = "Client 0";
  fixedRetChild[1] = "Retainer 0";
  fixedRetChild[41] = 1300; // AP sits on child row
  const invoicedRetRow = new Array(48).fill("");
  invoicedRetRow[0] = "Client 1";
  invoicedRetRow[1] = "Retainer 1";
  invoicedRetRow[32] = 3246;
  invoicedRetRow[41] = 3246;
  invoicedRetRow[42] = "9586"; // AQ invoice 1 no
  invoicedRetRow[45] = "Sent"; // AT invoice 1 status
  const okConfVals = [
    new Array(48).fill(""),
    new Array(48).fill(""),
    fixedRetParent,
    fixedRetChild,
    fixedRetChild,
    invoicedRetRow,
  ];
  const okConfForms = [
    new Array(48).fill(""),
    new Array(48).fill(""),
    new Array(48).fill(""),
    new Array(48).fill(""),
    new Array(48).fill(""),
    new Array(48).fill(""),
  ];
  okJobs[1] = {
    ...okJobs[1],
    retainer_series_id: makeSyntheticUuid(77002),
    sheet_row_num: 6,
    sheet_child_row_count: 0,
    revenue: 3246,
  };

  const orphanBloatId = makeSyntheticUuid(6211);
  const orphanBloatName = "Client Watchdog Orphan Layout";
  const orphanLayout = Array.from({ length: 250 }, (_, i) => ({
    id: makeSyntheticUuid(78000 + i),
    client_id: orphanBloatId,
    tab_name: "Confirmed",
    entity_type: "job",
    entity_id: makeSyntheticUuid(79000 + i), // missing from pulse_jobs
    sheet_row_num: i + 3,
  }));

  const { supabase: tightSb } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId: okClientId,
          clientName: okClientName,
          clientSheetId: "sheet-ok-client",
          masterSheetId: "sheet-ok-master",
        }),
        makeClientRowRecord({
          clientId: orphanBloatId,
          clientName: orphanBloatName,
          clientSheetId: "sheet-orph-client",
          masterSheetId: "sheet-orph-master",
        }),
      ],
      client_setup_state: [
        { client_name: okClientName, setup_status: "live" },
        { client_name: orphanBloatName, setup_status: "live" },
      ],
      pulse_jobs: okJobs,
      pulse_sheet_bridge_layout_map: [...multiEntityLayout, ...orphanLayout],
      pulse_client_tab_blueprints: [
        {
          client_id: okClientId,
          client_name: okClientName,
          tab_name: "Confirmed",
          row_count: 6,
          col_count: 48,
          base_values_grid: okConfVals,
          formulas_blueprint: okConfForms,
          notes_meta: { __confirmedApFormulaRows: { "6": true } },
        },
        {
          client_id: okClientId,
          client_name: okClientName,
          tab_name: "DataForReport",
          row_count: 2,
          col_count: 2,
          base_values_grid: [["#REF!", ""]],
          formulas_blueprint: [["", ""]],
          notes_meta: {},
        },
        {
          client_id: okClientId,
          client_name: okClientName,
          tab_name: "Report",
          row_count: 2,
          col_count: 2,
          base_values_grid: [["#REF!", ""]],
          formulas_blueprint: [["", ""]],
          notes_meta: {},
        },
        {
          client_id: okClientId,
          client_name: okClientName,
          tab_name: "Monthly",
          row_count: 1,
          col_count: 13,
          base_values_grid: [[...new Array(12).fill(""), "#REF! (Reference does not exist.)"]],
          formulas_blueprint: [[...new Array(13).fill("")]],
          notes_meta: {},
        },
        {
          client_id: okClientId,
          client_name: okClientName,
          tab_name: "Welcome",
          row_count: 3,
          col_count: 2,
          base_values_grid: [[""], [""], ["", "#REF!"]],
          formulas_blueprint: [[""], [""], ["", ""]],
          notes_meta: {},
        },
      ],
      system_config: [],
      pulse_execution_logs: [],
      parity_check_runs: [],
      pulse_audit_logs: [],
    },
  });
  invalidateSystemHealthCache();
  const tightTelemetry = await collectAndPersistSystemIntegrityTelemetry({ sb: tightSb });
  assert.equal(
    tightTelemetry.wipedFormulaIssues.some((w) => w.kind === "confirmed_ap_formula_regression"),
    false,
    "Multi-row fixed retainer parent with child AP is NOT flagged as confirmed_ap_formula_regression"
  );
  assert.equal(
    tightTelemetry.bloatedClients.some((b) => b.clientName === okClientName),
    false,
    "Healthy 1,200-entry multi-entity layout map (100 jobs, 0 orphans) is NOT flagged as pulse_jobs_bloat"
  );
  assert.equal(
    tightTelemetry.bloatedClients.some((b) => b.clientName === orphanBloatName && b.orphanJobLayout === 250),
    true,
    "Orphaned job layout rows (>=200) ARE still flagged in bloatedClients"
  );
  assert.equal(
    tightTelemetry.criticalErrorClients.length,
    0,
    "Non-core legacy tabs (DataForReport/Report/Monthly/Welcome) do NOT populate criticalErrorClients"
  );
  assert.equal(
    tightTelemetry.legacyFormulaErrorClients?.find((e) => e.clientName === okClientName)?.criticalCount,
    4,
    "Non-core legacy tab errors are tracked cleanly in legacyFormulaErrorClients"
  );

  const tightSummary = await getSystemHealthSummary({ bypassCache: true });
  const tightIds = new Set(tightSummary.issues.map((i) => i.id));
  assert.equal(tightIds.has("critical_formula_errors"), false, "Legacy-tab errors do NOT fire critical_formula_errors issue");
  assert.equal(tightIds.has("wiped_formulas_and_hydration"), false);

  // Fail-closed DB error guard does not overwrite cached integrity telemetry with clientsEvaluated: 0
  const failingSb = {
    from(table) {
      if (table === "clients") {
        return {
          select: async () => ({ data: null, error: { message: "521 Cloudflare" } }),
        };
      }
      if (table === "client_setup_state") {
        return {
          select: async () => ({ data: [], error: null }),
        };
      }
      throw new Error(`Unexpected write to ${table} on failed query`);
    },
  };
  await assert.rejects(
    () => collectAndPersistSystemIntegrityTelemetry({ sb: failingSb }),
    /clients query failed: 521 Cloudflare/
  );
});

test("F6.8: Watchdog hasDriveLag grace window & bridge structural-op non-resurrection", async () => {
  const lagClientId = makeSyntheticUuid(6801);
  const lagClientName = "Client Watchdog DriveLag";
  const lagClientSheetId = "sheet-cat6-f68-client";
  const lagMasterSheetId = "sheet-cat6-f68-master";
  const recentIso = new Date().toISOString();
  const staleIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();

  const baseLagClient = makeClientRowRecord({
    clientId: lagClientId,
    clientName: lagClientName,
    clientSheetId: lagClientSheetId,
    masterSheetId: lagMasterSheetId,
    modes: { sheet_bridge_mode: "live" },
  });

  const { supabase: lagSb } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          ...baseLagClient,
          metadata: {
            ...baseLagClient.metadata,
            sheet_bridge_state: {
              lastSyncedDriveVersion: "2082",
            },
          },
        },
      ],
      client_setup_state: [{ client_name: lagClientName, setup_status: "live" }],
      pulse_sheet_bridge_baselines: [
        {
          client_id: lagClientId,
          client_name: lagClientName,
          drive_version: "2090",
          note_bounds_version: 2,
          updated_at: recentIso,
          tabs: {
            __pending_structural_ops: [
              {
                opId: "op_cos_1",
                tabName: "Cash",
                req: {
                  repeatCell: {
                    range: {
                      sheetId: 0,
                      startRowIndex: 6,
                      endRowIndex: 7,
                      startColumnIndex: 2,
                      endColumnIndex: 3,
                    },
                  },
                },
              },
            ],
          },
        },
      ],
      system_config: [],
      pulse_execution_logs: [],
      parity_check_runs: [],
      pulse_audit_logs: [],
    },
  });
  invalidateMasterEngineCache();

  // 1. Mid-sync race within 10m grace window must NOT raise hasDriveLag
  invalidateSystemHealthCache();
  const freshTelemetry = await collectAndPersistSystemIntegrityTelemetry({ sb: lagSb });
  assert.equal(
    freshTelemetry.driftClients.length,
    0,
    "Recent drive_version update within 10m grace window must not trigger false hasDriveLag"
  );

  // 2. Persistent mismatch >10m flags driveLag as warning with needsEmail=false
  await lagSb
    .from("pulse_sheet_bridge_baselines")
    .update({ updated_at: staleIso })
    .eq("client_id", lagClientId);
  invalidateSystemHealthCache();
  const staleTelemetry = await collectAndPersistSystemIntegrityTelemetry({ sb: lagSb });
  assert.equal(staleTelemetry.driftClients.length, 1);
  assert.equal(staleTelemetry.driftClients[0].hasDriveLag, true);

  const summary = await getSystemHealthSummary({ bypassCache: true });
  const driftIssue = summary.issues.find((i) => i.id === "bridge_alignment_drift");
  assert.ok(driftIssue, "Expected bridge_alignment_drift issue for >10m persistent lag");
  assert.equal(driftIssue.severity, "warning");
  assert.equal(driftIssue.immediateEmail, false);
  assert.equal(driftIssue.needsEmail, false);

  // 3. Clearing __pending_structural_ops then saving baseline without stale queue must NOT resurrect ops
  const bridgeKey = String(lagClientName).trim().toLowerCase();
  await clearPendingStructuralOpsById_(bridgeKey, new Set(["op_cos_1"]), { clientName: lagClientName });
  const ctx = await resolveSupabaseSheetContext({ clientName: lagClientName });
  await saveBaselineRecord_(lagSb, ctx, {
    driveVersion: "9602",
    tabs: {},
    noteBoundsVersion: 2,
  });
  const reloadedBaseline = await loadBaselineRecord_(lagSb, ctx);
  assert.equal(
    reloadedBaseline.pendingStructuralOps.length,
    0,
    "Cleared structural op must not be resurrected by saveBaselineRecord_"
  );
  assert.ok(
    reloadedBaseline.executedStructOpIds.includes("op_cos_1"),
    "Cleared opId remains recorded in executedStructOpIds"
  );
});
