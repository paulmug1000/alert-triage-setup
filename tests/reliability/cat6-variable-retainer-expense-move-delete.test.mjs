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
} from "./fixtures/format-v2-snapshots.mjs";

const { matchJobRecord_ } = await import("../../services/accountingCatalogService.js");
const {
  moveExpenseToJobDirect,
  updateExpenseSlotDirect,
} = await import("../../services/relationalWorkspaceService.js");
const { handleMoveExpenseToJob } = await import("../../services/workspaces.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineService.js");

test("matchJobRecord_ disambiguates variable-rate retainer months sharing the same projectCode", () => {
  const months = [
    {
      client: "Acme Co",
      jobName: "Monthly Support - Jan 2026",
      projectCode: "RET-2026",
      isRetainer: true,
      isVariableRetainer: true,
      parentRowNum: 10,
      rowNums: [10],
    },
    {
      client: "Acme Co",
      jobName: "Monthly Support - Feb 2026",
      projectCode: "RET-2026",
      isRetainer: true,
      isVariableRetainer: true,
      parentRowNum: 11,
      rowNums: [11],
    },
    {
      client: "Acme Co",
      jobName: "Monthly Support - Mar 2026",
      projectCode: "RET-2026",
      isRetainer: true,
      isVariableRetainer: true,
      parentRowNum: 12,
      rowNums: [12],
    },
  ];

  // Exact rowNum resolves Month 2 even when series name is passed (PortalJobsView pattern)
  const byRow = matchJobRecord_(months, {
    client: "Acme Co",
    jobName: "Monthly Support",
    projectCode: "RET-2026",
    rowNum: 11,
  });
  assert.equal(byRow?.parentRowNum, 11);

  // Exact jobName resolves Month 3 when rowNum is omitted
  const byName = matchJobRecord_(months, {
    client: "Acme Co",
    jobName: "Monthly Support - Mar 2026",
    projectCode: "RET-2026",
  });
  assert.equal(byName?.parentRowNum, 12);

  // Single-row Month 1 still resolves cleanly
  const m1 = matchJobRecord_(months, {
    client: "Acme Co",
    jobName: "Monthly Support - Jan 2026",
    projectCode: "RET-2026",
    rowNum: 10,
  });
  assert.equal(m1?.parentRowNum, 10);
});

test("moveExpenseToJobDirect and updateExpenseSlotDirect: move synced part-paid and manual expenses, preserve AH formula on variable retainers, and delete synced tranches", async () => {
  const clientName = "VarRet Expense Direct Test";
  const clientId = makeSyntheticUuid(8101);
  const clientSheetId = "sheet-varret-exp-direct";
  const masterSheetId = "sheet-varret-exp-master";

  const m1JobId = makeSyntheticUuid(8201);
  const m2JobId = makeSyntheticUuid(8202);
  const projJobId = makeSyntheticUuid(8203);

  const expTranche1Id = makeSyntheticUuid(8301);
  const expTranche2Id = makeSyntheticUuid(8302);
  const manualExpId = makeSyntheticUuid(8303);

  const varTag = "[VarRetainer] Editorial work | baseRev:4000 | baseDc:500 | sendDay:28 | end:2026-06-30";
  const headers = makeConfirmedHeaders(108);
  const tabHeadersConfirmed = Object.fromEntries(headers.map((h, i) => [String(i), h]));

  const m1Row = makePopulatedJobRow(10, {
    client: "Yondr",
    jobName: "Editorial work - Jan 2026",
    projectCode: "VR-100",
    revenue: 4000,
    directCosts: 500,
    startDate: "2026-01-01",
    endDate: "2026-01-31",
  });
  m1Row.vals[30] = varTag;
  m1Row.vals[35] = "Retainer";
  // Slot 1 & Slot 2: 2-tranche part-paid synced expense; Slot 3: manual placeholder
  m1Row.vals[75] = "Designer Co";
  m1Row.vals[76] = 300;
  m1Row.vals[77] = "Yes";
  m1Row.vals[78] = "10-Jan-26";
  m1Row.vals[79] = 30;
  m1Row.vals[80] = "Part-paid (paid)";
  m1Row.vals[81] = "BILL-PART-99";

  m1Row.vals[82] = "Designer Co";
  m1Row.vals[83] = 200;
  m1Row.vals[84] = "Yes";
  m1Row.vals[85] = "10-Jan-26";
  m1Row.vals[86] = 30;
  m1Row.vals[87] = "Part-paid (balance)";
  m1Row.vals[88] = "BILL-PART-99";

  m1Row.vals[89] = "Stock photos";
  m1Row.vals[90] = 150;
  m1Row.vals[91] = "No";
  m1Row.vals[92] = "15-Jan-26";
  m1Row.vals[93] = 30;
  m1Row.vals[94] = "";
  m1Row.vals[95] = "MANUAL-EXP-1001";

  const m2Row = makePopulatedJobRow(11, {
    client: "Yondr",
    jobName: "Editorial work - Feb 2026",
    projectCode: "VR-100",
    revenue: 4000,
    directCosts: 400,
    startDate: "2026-02-01",
    endDate: "2026-02-28",
  });
  m2Row.vals[30] = varTag;
  m2Row.vals[35] = "Retainer";

  const projRow = makePopulatedJobRow(12, {
    client: "Acme Ltd",
    jobName: "Website Build",
    projectCode: "PRJ-200",
    revenue: 5000,
    directCosts: 300,
    startDate: "2026-01-01",
    endDate: "2026-03-31",
  });

  const baseValuesGrid = [
    headers,
    ...Array.from({ length: 8 }, () => new Array(108).fill("")),
    m1Row.vals,
    m2Row.vals,
    projRow.vals,
  ];
  const baseFormulasGrid = baseValuesGrid.map((r, r0) => {
    const copy = [...r];
    // Give Month 2 a live formula in Col AH (index 33) to assert formula preservation
    if (r0 === 10) copy[33] = "=400";
    return copy;
  });

  const { supabase, rawSheets } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          ...makeClientRowRecord({
            clientId,
            clientName,
            clientSheetId,
            masterSheetId,
            modes: {
              master_mode: "supabase",
              client_mode: "supabase",
              jobs_mode: "relational",
              jobs_read_mode: "relational",
              jobs_write_mode: "relational_direct",
              sheet_bridge_mode: "off",
            },
          }),
          metadata: {
            relational_jobs_state: {
              tabHeaders: { Confirmed: tabHeadersConfirmed },
            },
          },
        },
      ],
      tenant_key_info: [{ client_id: clientId, client_name: clientName, fy_start_date: "2026-01-01" }],
      pulse_jobs: [
        {
          id: m1JobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 10,
          sheet_child_row_count: 0,
          customer_name: "Yondr",
          job_name: "Editorial work - Jan 2026",
          project_code: "VR-100",
          job_type: "Retainer",
          uneven_split: varTag,
          status: "Confirmed",
          revenue: 4000,
          direct_costs: 500,
          vat_applicable: "Yes",
          start_date: "01-Jan-26",
          end_date: "31-Jan-26",
          raw_scalars: { "30": varTag, "32": 4000, "33": 500, "34": "Yes", "35": "Retainer", "37": "01-Jan-26", "38": "31-Jan-26" },
        },
        {
          id: m2JobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 11,
          sheet_child_row_count: 0,
          customer_name: "Yondr",
          job_name: "Editorial work - Feb 2026",
          project_code: "VR-100",
          job_type: "Retainer",
          uneven_split: varTag,
          status: "Confirmed",
          revenue: 4000,
          direct_costs: 400,
          vat_applicable: "Yes",
          start_date: "01-Feb-26",
          end_date: "28-Feb-26",
          raw_scalars: { "30": varTag, "32": 4000, "33": 400, "34": "Yes", "35": "Retainer", "37": "01-Feb-26", "38": "28-Feb-26" },
          custom_formulas: { "0:33": "=400" },
          field_formulas: { direct_costs: "=400" },
        },
        {
          id: projJobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 12,
          sheet_child_row_count: 0,
          customer_name: "Acme Ltd",
          job_name: "Website Build",
          project_code: "PRJ-200",
          job_type: "Project",
          status: "Confirmed",
          revenue: 5000,
          direct_costs: 300,
          vat_applicable: "Yes",
          start_date: "01-Jan-26",
          end_date: "31-Mar-26",
          raw_scalars: { "32": 5000, "33": 300, "34": "Yes", "35": "Project", "37": "01-Jan-26", "38": "31-Mar-26" },
        },
      ],
      pulse_job_expenses: [
        {
          id: expTranche1Id,
          client_id: clientId,
          job_id: m1JobId,
          row_offset: 0,
          slot_index: 0,
          description: "Designer Co",
          amount: 300,
          vat_applicable: "Yes",
          received_date: "10-Jan-26",
          days_to_pay: 30,
          status: "Part-paid (paid)",
          external_app_id: "BILL-PART-99",
          is_placeholder: false,
          raw_cells: ["Designer Co", 300, "Yes", "10-Jan-26", 30, "Part-paid (paid)", "BILL-PART-99"],
          cell_notes: { "0": "Check supplier credit" },
          field_notes: { description: "Check supplier credit" },
        },
        {
          id: expTranche2Id,
          client_id: clientId,
          job_id: m1JobId,
          row_offset: 0,
          slot_index: 1,
          description: "Designer Co",
          amount: 200,
          vat_applicable: "Yes",
          received_date: "10-Jan-26",
          days_to_pay: 30,
          status: "Part-paid (balance)",
          external_app_id: "BILL-PART-99",
          is_placeholder: false,
          raw_cells: ["Designer Co", 200, "Yes", "10-Jan-26", 30, "Part-paid (balance)", "BILL-PART-99"],
        },
        {
          id: manualExpId,
          client_id: clientId,
          job_id: m1JobId,
          row_offset: 0,
          slot_index: 2,
          description: "Stock photos",
          amount: 150,
          vat_applicable: "No",
          received_date: "15-Jan-26",
          days_to_pay: 30,
          status: "",
          external_app_id: "MANUAL-EXP-1001",
          is_placeholder: true,
          raw_cells: ["Stock photos", 150, "No", "15-Jan-26", 30, "", "MANUAL-EXP-1001"],
        },
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          row_count: baseValuesGrid.length,
          col_count: 108,
          base_values_grid: baseValuesGrid,
          formulas_blueprint: baseFormulasGrid,
          notes_meta: { "9:75": "Check supplier credit" },
          blueprint_format_version: 2,
          updated_at: "2026-01-15T00:00:00.000Z",
        },
      ],
    },
    sheetsBooks: {
      [clientSheetId]: {
        tabs: {
          Confirmed: { sheetId: 1, values: baseValuesGrid, formulas: baseFormulasGrid, rowCount: 30, colCount: 108 },
          KeyInfo: { sheetId: 2, values: [[""]], rowCount: 10, colCount: 10 },
        },
      },
      [masterSheetId]: {
        tabs: { KeyInfo: { sheetId: 3, values: [[""]], rowCount: 10, colCount: 10 } },
      },
    },
  });
  invalidateMasterEngineCache();

  // 1. Move synced 2-tranche expense from Variable Retainer Month 1 -> Month 2 (with formula in AH on M2)
  const moveM1ToM2 = await moveExpenseToJobDirect({
    clientSheetId,
    masterSheetId,
    clientName,
    tabName: "Confirmed",
    sourceRowNum: 10,
    sourceSlotNum: 1,
    sourceJobUuid: m1JobId,
    sourceExpenseUuid: expTranche1Id,
    sourceJobClient: "Yondr",
    sourceJobName: "Editorial work - Jan 2026",
    targetJobClient: "Yondr",
    targetJobName: "Editorial work - Feb 2026",
    targetJobUuid: m2JobId,
    targetRowNum: 11,
    targetSlotNum: 1,
    updateTargetBudget: true,
    newTargetBudget: 500,
    moveAllSiblingTranches: true,
    expense: {
      description: "Designer Co",
      amount: 300,
      vat: "Yes",
      date: "10-Jan-26",
      daysToPay: 30,
      status: "Part-paid (paid)",
      transactionId: "BILL-PART-99",
    },
  });
  assert.equal(moveM1ToM2.handled, true);
  assert.equal(moveM1ToM2.success, true);
  assert.equal(moveM1ToM2.movedTrancheCount, 2);
  assert.equal(moveM1ToM2.updatedTargetBudget, undefined, "Formula in AH on Month 2 must be preserved");

  const expsAfterM2Move = supabase.__getRows("pulse_job_expenses");
  const m1RealAfterMove = expsAfterM2Move.filter(
    (e) => e.job_id === m1JobId && String(e.external_app_id || "").trim() === "BILL-PART-99"
  );
  const m2RealAfterMove = expsAfterM2Move.filter(
    (e) => e.job_id === m2JobId && String(e.external_app_id || "").trim() === "BILL-PART-99"
  );
  assert.equal(m1RealAfterMove.length, 0, "Source variable retainer month cleared of both tranches");
  const m1ResidualWithNotesOrZero = expsAfterM2Move.filter(
    (e) => e.job_id === m1JobId && (Number(e.amount) === 0 || Object.keys(e.cell_notes || {}).length > 0)
  );
  assert.equal(m1ResidualWithNotesOrZero.length, 0, "Source month has zero ghost £0 or noted rows after move");
  assert.equal(m2RealAfterMove.length, 2, "Target variable retainer month received both tranches");
  const m2NotedTranche = m2RealAfterMove.find((e) => e.cell_notes?.["0"] === "Check supplier credit");
  assert.ok(m2NotedTranche, "Moved expense cell_notes transferred to Month 2");
  const m2JobAfterMove = supabase.__getRows("pulse_jobs").find((j) => j.id === m2JobId);
  assert.equal(m2JobAfterMove.field_formulas?.direct_costs, "=400", "Variable retainer AH formula preserved");

  // 2. Move manual placeholder expense from Month 1 -> Website Build Project (testing standard job move + budget update)
  const moveManualToProj = await moveExpenseToJobDirect({
    clientSheetId,
    masterSheetId,
    clientName,
    tabName: "Confirmed",
    sourceRowNum: 10,
    sourceSlotNum: 3,
    sourceJobUuid: m1JobId,
    sourceExpenseUuid: manualExpId,
    sourceJobClient: "Yondr",
    sourceJobName: "Editorial work - Jan 2026",
    targetJobClient: "Acme Ltd",
    targetJobName: "Website Build",
    targetJobUuid: projJobId,
    targetRowNum: 12,
    targetSlotNum: 1,
    updateTargetBudget: false,
    moveAllSiblingTranches: false,
    expense: {
      description: "Stock photos",
      amount: 150,
      vat: "No",
      date: "15-Jan-26",
      daysToPay: 30,
      status: "",
      transactionId: "MANUAL-EXP-1001",
    },
  });
  assert.equal(moveManualToProj.handled, true);
  assert.equal(moveManualToProj.movedTrancheCount, 1);
  const projExpsAfterManual = supabase.__getRows("pulse_job_expenses").filter(
    (e) => e.job_id === projJobId && String(e.external_app_id || "").trim() === "MANUAL-EXP-1001"
  );
  assert.equal(projExpsAfterManual.length, 1);

  // 3. Move synced 2-tranche expense from Variable Retainer Month 2 -> Website Build Project WITH updateTargetBudget: true
  const m2FirstTranche = m2RealAfterMove[0];
  const moveM2ToProj = await moveExpenseToJobDirect({
    clientSheetId,
    masterSheetId,
    clientName,
    tabName: "Confirmed",
    sourceRowNum: 11,
    sourceSlotNum: Number(m2FirstTranche.slot_index) + 1,
    sourceJobUuid: m2JobId,
    sourceExpenseUuid: m2FirstTranche.id,
    sourceJobClient: "Yondr",
    sourceJobName: "Editorial work - Feb 2026",
    targetJobClient: "Acme Ltd",
    targetJobName: "Website Build",
    targetJobUuid: projJobId,
    targetRowNum: 12,
    targetSlotNum: 2,
    updateTargetBudget: true,
    newTargetBudget: 500,
    moveAllSiblingTranches: true,
    expense: {
      description: "Designer Co",
      amount: 300,
      vat: "Yes",
      date: "10-Jan-26",
      daysToPay: 30,
      status: "Part-paid (paid)",
      transactionId: "BILL-PART-99",
    },
  });
  assert.equal(moveM2ToProj.handled, true);
  assert.equal(moveM2ToProj.movedTrancheCount, 2);
  assert.equal(moveM2ToProj.updatedTargetBudget, 500, "Standard project job direct costs budget updated to 500");

  const projJobAfterMove = supabase.__getRows("pulse_jobs").find((j) => j.id === projJobId);
  assert.equal(projJobAfterMove.direct_costs, 500);
  const projSyncedAfterMove = supabase.__getRows("pulse_job_expenses").filter(
    (e) => e.job_id === projJobId && String(e.external_app_id || "").trim() === "BILL-PART-99"
  );
  assert.equal(projSyncedAfterMove.length, 2, "Project job holds both moved tranches");

  // 4. Delete synced 2-tranche expense from Project job via updateExpenseSlotDirect with clearAllSiblingTranches: true
  const projFirstTranche = projSyncedAfterMove[0];
  const delRes = await updateExpenseSlotDirect({
    clientSheetId,
    masterSheetId,
    clientName,
    targetTab: "Confirmed",
    rowNum: 12,
    slotNum: Number(projFirstTranche.slot_index) + 1,
    jobUuid: projJobId,
    expenseUuid: projFirstTranche.id,
    expenseRef: "BILL-PART-99",
    clearAllSiblingTranches: true,
    deleteSlot: true,
    jobClient: "Acme Ltd",
    jobName: "Website Build",
  });
  assert.equal(delRes.handled, true);
  assert.equal(delRes.success, true);
  assert.equal(delRes.deleted, true);
  assert.equal(delRes.deletedSlotAppId, "BILL-PART-99");
  assert.equal(delRes.clearedTrancheCount, 2);

  const projSyncedAfterDel = supabase.__getRows("pulse_job_expenses").filter(
    (e) => e.job_id === projJobId && String(e.external_app_id || "").trim() === "BILL-PART-99"
  );
  assert.equal(projSyncedAfterDel.length, 0, "Both tranches deleted cleanly");

  // 5. Repeating delete with expenseRef returns alreadyDeleted: true
  const delRepeatRes = await updateExpenseSlotDirect({
    clientSheetId,
    masterSheetId,
    clientName,
    targetTab: "Confirmed",
    rowNum: 12,
    slotNum: 1,
    jobUuid: projJobId,
    expenseRef: "BILL-PART-99",
    clearAllSiblingTranches: true,
    deleteSlot: true,
    jobClient: "Acme Ltd",
    jobName: "Website Build",
  });
  assert.equal(delRepeatRes.handled, true);
  assert.equal(delRepeatRes.success, true);
  assert.equal(delRepeatRes.alreadyDeleted, true);
  assert.equal(rawSheets.__calls.length, 0, "Zero Google Sheets API calls for pure-relational move/delete");
});

test("handleMoveExpenseToJob legacy Sheets fallback moves expense from Variable Retainer Month 1 -> Month 2", async () => {
  const clientName = "VarRet Expense Legacy Test";
  const clientId = makeSyntheticUuid(8401);
  const clientSheetId = "sheet-varret-exp-legacy-c";
  const masterSheetId = "sheet-varret-exp-legacy-m";
  const varTag = "[VarRetainer] Advisory | baseRev:2000 | baseDc:400 | sendDay:28 | end:2026-06-30";

  const headers = makeConfirmedHeaders(108);
  const m1Row = makePopulatedJobRow(2, {
    client: "Beta Ltd",
    jobName: "Advisory - Jan 2026",
    projectCode: "ADV-01",
    revenue: 2000,
    directCosts: 400,
    startDate: "2026-01-01",
    endDate: "2026-01-31",
  });
  m1Row.vals[30] = varTag;
  m1Row.vals[35] = "Retainer";
  m1Row.vals[75] = "Freelancer A";
  m1Row.vals[76] = 250;
  m1Row.vals[77] = "Yes";
  m1Row.vals[78] = "12-Jan-26";
  m1Row.vals[79] = 30;
  m1Row.vals[80] = "Received";
  m1Row.vals[81] = "XERO-BILL-77";

  const m2Row = makePopulatedJobRow(3, {
    client: "Beta Ltd",
    jobName: "Advisory - Feb 2026",
    projectCode: "ADV-01",
    revenue: 2000,
    directCosts: 400,
    startDate: "2026-02-01",
    endDate: "2026-02-28",
  });
  m2Row.vals[30] = varTag;
  m2Row.vals[35] = "Retainer";

  const values = [headers, m1Row.vals, m2Row.vals];
  const formulas = values.map((r) => [...r]);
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
          modes: { client_mode: "sheet", master_mode: "sheet", jobs_mode: "grid", sheet_bridge_mode: "off" },
        }),
      ],
      tenant_key_info: [{ client_id: clientId, client_name: clientName, fy_start_date: "2026-01-01" }],
    },
    sheetsBooks: {
      [clientSheetId]: {
        tabs: {
          Confirmed: { sheetId: 1, values, formulas, rowCount: 20, colCount: 108 },
          KeyInfo: { sheetId: 2, values: masterKi, rowCount: 40, colCount: 30 },
        },
      },
      [masterSheetId]: {
        tabs: {
          KeyInfo: { sheetId: 3, values: masterKi, rowCount: 40, colCount: 30 },
        },
      },
    },
  });
  invalidateMasterEngineCache();

  const { req, res } = createMockReqRes({
    body: {
      clientSheetId,
      masterSheetId,
      clientName,
      tabName: "Confirmed",
      sourceRowNum: 2,
      sourceSlotNum: 1,
      sourceJobClient: "Beta Ltd",
      sourceJobName: "Advisory - Jan 2026",
      targetJobClient: "Beta Ltd",
      targetJobName: "Advisory - Feb 2026",
      targetRowNum: 3,
      targetSlotNum: 1,
      moveAllSiblingTranches: true,
      expense: {
        description: "Freelancer A",
        amount: 250,
        vat: "Yes",
        date: "12-Jan-26",
        daysToPay: 30,
        status: "Received",
        transactionId: "XERO-BILL-77",
      },
    },
  });

  await handleMoveExpenseToJob(req, res, rawSheets);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body?.success, true);
  assert.equal(res.body?.targetRowNum, 3);
  assert.equal(res.body?.targetSlotNum, 1);

  const sheetResp = await rawSheets.spreadsheets.values.get({
    spreadsheetId: clientSheetId,
    range: "Confirmed!BX2:CD3",
  });
  const rows = sheetResp.data?.values || [];
  // Row 2 (source) should no longer hold XERO-BILL-77
  assert.notEqual(String(rows[0]?.[6] || "").trim(), "XERO-BILL-77");
  // Row 3 (target) should now hold XERO-BILL-77 and amount 250
  assert.equal(String(rows[1]?.[0] || "").trim(), "Freelancer A");
  assert.equal(Number(rows[1]?.[1]), 250);
  assert.equal(String(rows[1]?.[6] || "").trim(), "XERO-BILL-77");
});
