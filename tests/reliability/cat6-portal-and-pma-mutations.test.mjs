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
} = await import("../../services/phase8BridgeLayoutService.js");
const {
  sanitizeFormulaInput,
  sanitizeJobSlice,
} = await import("../../services/userPermissions.js");
const { invalidateMasterEngineCache, resolveSupabaseSheetContext } = await import(
  "../../services/masterEngineService.js"
);
const { invalidateClientNativeCalcCache } = await import("../../services/nativeClientCalcService.js");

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

test("F6.1 (Chaos & Invariant): handleSaveVariableRetainerSeries_ skips !ov.newlyInserted on bottom-up insertDimension, colliding with next month parent row; pure retainer invariants", async () => {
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

  // Inspect Confirmed book: Month 2's 4th invoice (M2-INV-4) collided onto row 5 (r0=4) — Month 2's parent row —
  // overwriting M2-INV-1 instead of writing to row 6 (r0=5)!
  const afterConfirmed = rawSheets.__getBook(clientSheetId).sheets.find((s) => s.properties.title === "Confirmed");
  assert.equal(
    afterConfirmed.values[4][42],
    "M2-INV-4",
    "F6.1: !ov.newlyInserted skipped shifting Month 2's newlyInserted overflow row, overwriting Month 2 parent slot 1 with M2-INV-4"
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

test("F6.2 (Chaos): insertChildJobRow_ with unmutated >=200-row cachedAllRows moves occupied job row; handleAssignExpenseToJob misaligns liveGroup.allRows", async () => {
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
  // Now in sheet: row 3=Job1, row 4=child1, row 5=blank, row 6=Occupied Job 2!
  await insertChildJobRow_(rawSheets, clientSheetId, 3, "Client 1", "Job 1", {
    cachedAllRows: rows2, // NOT mutated between iterations, matching workspaces.js:4206!
    deferValueWrites: true,
    tabName: "Confirmed",
  });
  // Iteration 2: Job 1 lastRow=4 -> stale cachedAllRows still has trueLastRow=5 -> sourceIndex=5 (row 6 = Occupied Job 2!)
  await insertChildJobRow_(rawSheets, clientSheetId, 4, "Client 1", "Job 1", {
    cachedAllRows: rows2,
    deferValueWrites: true,
    tabName: "Confirmed",
  });

  const bookAfter = rawSheets.__getBook(clientSheetId).sheets[0];
  assert.equal(
    bookAfter.values[4][1],
    "Occupied Job 2",
    "F6.2: Iteration 2 with stale cachedAllRows moved Occupied Job 2 out of row 6 into Job 1's child row 5!"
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
  assert.equal(expBookAfter.values[4][0], "Other Client", "Sheet shifted Other Job to row 5 (r0=4)");
  assert.equal(expBookAfter.values[4][1], "Other Job", "Row 5 (r0=4) is Other Job");
  assert.equal(
    expBookAfter.values[4][75],
    "Batch Exp 4",
    "F6.2 Part B: workspaces.js:7219 overwrite instead of splice caused Batch Exp 4 to collide onto Other Job's row 5!"
  );
});

test("F6.3 (Chaos): /api/portal/save-table-data inverts NBtoFind row allowlist (rejects input rows 5 & 10 with 403, permits formula rows 12 & 20)", async () => {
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

  // 1. Valid NBtoFind input row 5 (manual_direct_costs) is REJECTED with 403!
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
  assert.equal(resRow5.statusCode, 403, "F6.3: Valid input row 5 rejected with 403 by inverted ALLOWED_NB_ROWS");

  // 2. Valid NBtoFind input row 10 (total_income_targets) is REJECTED with 403!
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
  assert.equal(resRow10.statusCode, 403, "F6.3: Valid input row 10 rejected with 403 by inverted ALLOWED_NB_ROWS");

  // 3. Formula row 12 (and total col T = col 19) is ALLOWED with 200!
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
  assert.equal(resRow12.statusCode, 200, "F6.3: Formula row 12 + total col T permitted with HTTP 200!");
});

test("F6.4 (Chaos & Invariant): parseTabGridToRelationalModel materializes 1,001+ blank template rows via AI='Yes'/AS=30/AG=0, colliding with allocateSheetRowsAtomic; projection round-trip", async () => {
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
  assert.ok(
    parsed.jobs.length > 1000,
    `F6.4: Blank template defaults materialized ${parsed.jobs.length} pulse_jobs rows (>1,000)!`
  );

  // Feed materialized rows into Supabase and verify allocateSheetRowsAtomic collides at row 1002
  resetOfflineHarness({
    supabaseSeed: {
      clients: [makeClientRowRecord({ clientId, clientName, clientSheetId, masterSheetId: "sheet-cat6-f64-master" })],
      pulse_jobs: parsed.jobs,
    },
  });
  invalidateMasterEngineCache();
  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });
  const alloc = await allocateSheetRowsAtomic(ctx, "Confirmed", 1, 2, 5000);
  assert.ok(
    parsed.jobs.some((j) => j.sheet_row_num === alloc[0]),
    `F6.4: Bloated >1,000 pulse_jobs caused allocateSheetRowsAtomic JS fallback to collide on occupied row ${alloc[0]}`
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

test("F6.5 (Chaos & Invariant): executeChangeRetainerEndDate shrink destinationIndex > rowCount; updateExpenseSlotDirect & addNewJobDirect canonicalizeInvoiceStatus bug; CWE-1236 sanitizeFormulaInput & sanitizeJobSlice", async () => {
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

  // Shrink end date from 2026-04-30 to 2026-01-31 (trimLen = 2, trueLastRow = 7 -> destIdx0 = 9 > rowCount=7!)
  const shrinkRes = await executeChangeRetainerEndDate(rawSheets, {
    clientSheetId,
    masterSheetId,
    client: "Shrink Co",
    jobName: "Shrink Ret",
    parentRowNum: 3,
    newEndDate: "2026-01-31",
    noEndDate: false,
  });
  assert.equal(shrinkRes.success, false);
  assert.match(String(shrinkRes.error || ""), /must be <= rowCount/);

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
          modes: { jobs_write_mode: "relational_direct", jobs_mode: "relational", jobs_read_mode: "relational", sheet_bridge_mode: "off" },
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
    "Part-paid (received)",
    "F6.5: updateExpenseSlotDirect used canonicalizeInvoiceStatus ('Part paid' -> 'Part-paid (received)' instead of 'Part-paid (paid)') on pulse_job_expenses"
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
    "Part-paid (received)",
    "F6.5: addNewJobDirect also used canonicalizeInvoiceStatus ('Part paid' -> 'Part-paid (received)') on pulse_job_expenses"
  );
  assert.ok(
    supabase.__getRows("pulse_sheet_bridge_layout_map").some((lm) => lm.entity_id === insertedExp.id),
    "F6.5: addNewJobDirect synced pulse_sheet_bridge_layout_map cleanly"
  );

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
  // Inject a duplicate Pipeline job coordinate at row 1100 (job index > 1000 overall)
  seededJobs.push({
    ...seededJobs[1100],
    id: makeSyntheticUuid(69999),
    tab_type: "pipeline",
    sheet_row_num: 1100,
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

  // Unpaginated verifyDirectRelationalWriteParity truncates pulse_jobs at 1,000 rows, missing Pipeline row 1100 duplicate!
  const parity = await verifyDirectRelationalWriteParity({ clientName: orphanFixture.clientName });
  const entry = parity.results.find((r) => r.clientName === orphanFixture.clientName);
  assert.ok(entry, "Parity result entry returned for 1,178-row orphan tenant");
  assert.ok(
    !entry.issues.some((msg) => msg.includes("Duplicate job coordinate") && msg.includes("1100")),
    "Unpaginated verifyDirectRelationalWriteParity truncated at 1,000 rows and missed duplicate past row 1,000"
  );

  // Check paginated vs unpaginated bridge layout map (2,002 entries) and reconcileInboundSheetJobSlotsWithBridgeMap
  const unpaginatedLayout = await supabase
    .from("pulse_sheet_bridge_layout_map")
    .select("*")
    .eq("client_id", orphanFixture.clientId);
  assert.equal(unpaginatedLayout.data.length, 1000, "2,002 layout map entries truncate at 1,000 without .range()");

  const recon = reconcileInboundSheetJobSlotsWithBridgeMap({
    existingJobs: bundle.jobsByTab.Pipeline.slice(0, 103),
    bridgeLayoutRows: orphanFixture.tables.pulse_sheet_bridge_layout_map,
    liveParsedJobs: parsedContig.jobs,
  });
  assert.ok(recon.matchedCount >= 100, `reconcileInboundSheetJobSlotsWithBridgeMap matched ${recon.matchedCount} Pipeline jobs across 2,002 layout map entries`);
});
