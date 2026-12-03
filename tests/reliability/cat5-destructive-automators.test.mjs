import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  makeSyntheticUuid,
  makeClientRowRecord,
  makeConfirmedHeaders,
  makePopulatedJobRow,
  buildFormulaWipeZoneFixture,
} from "./fixtures/format-v2-snapshots.mjs";

const { NativeGridTab } = await import("../../services/nativeGridWorkspace.js");
const { invalidateMasterEngineCache, resolveSupabaseSheetContext, invalidateSheetContextCache } = await import(
  "../../services/masterEngineService.js"
);
const { invalidateClientNativeCalcCache } = await import("../../services/nativeClientCalcService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientRelationalReconCache } = await import("../../services/relationalReconService.js");
const {
  loadRelationalAutomatorWorkspace,
  commitRelationalAutomatorWorkspace,
} = await import("../../services/relationalAutomatorCore.js");
const {
  evaluateAuditAllOutgoingsGaps_,
  evaluatePushExpDetails_,
  evaluateUpdateOverdueExpensesInOutgoings_,
} = await import("../../services/nativeExpenseAutomatorService.js");
const {
  computeExpenseTransactionBreakdownEdits_,
  computePushOutgoingsGridEdits_,
  computePullOutgoingsNotesGrid_,
  computeQuarantineUnmappedPLCategories_,
  syncExpenseTransactionBreakdownDirect,
} = await import("../../services/nativeOutgoingsSyncService.js");
const {
  detectCollapsedConfirmedInvoiceFormulas_,
  detectCollapsedInvoiceInputs_,
  evaluateProcessRetainerAudit_,
  evaluateAuditInvoiceGaps_,
} = await import("../../services/nativeInvoiceAutomatorService.js");
const {
  updateNativeSingleMonthPL,
  pullNativeAccountingInvoices,
  pullNativeProfitAndLoss,
} = await import("../../services/nativeAccountingPullService.js");
const {
  guardNativeCrmRowCountSwing,
  reconcileSpreadsheetBridgeRows_,
  pullNativeCrmDeals,
} = await import("../../services/nativeCrmPullService.js");
const {
  evaluateUpdateCheckedRows_,
  evaluateProcessInstantConfirmedJobs_,
} = await import("../../services/nativeCrmAutomatorService.js");

function makeKeyInfoTab(clientName = "Client Cat5") {
  const vals = Array.from({ length: 40 }, () => new Array(30).fill(""));
  vals[16][1] = 45658; // B17 tracker start
  vals[17][5] = "Start date"; // F18 retainerDurMode
  vals[8][16] = "PipeAndConf"; // Q9 pipelineMode
  vals[27][23] = clientName; // X28
  return new NativeGridTab({ sheetRole: "client", name: "KeyInfo", valuesGrid: vals, formulasGrid: vals });
}

function makeAlertTab() {
  const vals = Array.from({ length: 90 }, () => new Array(15).fill(""));
  vals[49][1] = "50-50"; // B50
  vals[50][1] = 28; // B51
  vals[51][1] = 30; // B52
  vals[81][1] = "No"; // B82
  return new NativeGridTab({ sheetRole: "master", name: "Alert", valuesGrid: vals, formulasGrid: vals });
}

test("F5.1 (Guarded): evaluateAuditAllOutgoingsGaps_ and evaluateUpdateOverdueExpensesInOutgoings_ preserve Paid {App ID:...} notes on #REF! cells while cleaning 0-value placeholders", () => {
  const keyInfoTab = makeKeyInfoTab("Client Cat5 F51");
  const alertTab = makeAlertTab();

  // Outgoings tab with #REF! and 0 values holding critical {App ID:...} notes
  const outVals = Array.from({ length: 20 }, () => new Array(12).fill(""));
  outVals[0][0] = "Category";
  outVals[0][6] = new Date(2026, 1, 1);
  outVals[2][0] = "Contractors";
  outVals[3][0] = "Contractor A";
  outVals[3][6] = "#REF!"; // collapsed formula value!
  outVals[4][0] = "Contractor B";
  outVals[4][6] = 0;
  outVals[6][0] = "Total contractor cost";

  const paidNote = "User note {App ID: XERO-123, Amount: 500, Status: Paid}";
  const placeNote = "{App ID: PLACE-EXP-1, Amount: 300, Date: 2026-01-15}";
  const outNotes = {
    "3:6": paidNote,
    "4:6": placeNote,
  };

  const outgoingsTab = new NativeGridTab({
    sheetRole: "client",
    name: "Outgoings",
    valuesGrid: outVals,
    formulasGrid: outVals,
    notesGrid: outNotes,
  });

  const auditRes = evaluateAuditAllOutgoingsGaps_({
    keyInfoTab,
    alertTab,
    outgoingsTab,
    nowDate: new Date(2026, 2, 15),
  });
  assert.equal(auditRes.count, 1, "F5.1: Only 0-value placeholder note cleaned; #REF! Paid {App ID:...} note skipped safely");
  assert.equal(outgoingsTab.getNote(4, 7), paidNote, "F5.1: Paid App ID block preserved on #REF! cell");
  assert.equal(outgoingsTab.getNote(5, 7), "", "Placeholder App ID block still cleaned on valid 0 cell");

  // Mirror preserved notes into OutgNotes via computePullOutgoingsNotesGrid_
  const mirrored = computePullOutgoingsNotesGrid_({ outgoingsNotesGrid: outgoingsTab.notesGrid });
  assert.equal(mirrored.safeNotes[3][6], paidNote);
  assert.equal(mirrored.safeNotes[4][6], "");

  // evaluateUpdateOverdueExpensesInOutgoings_ preserves Paid on #REF! and cleans PLACE-EXP on 0
  const outTab2 = new NativeGridTab({
    sheetRole: "client",
    name: "Outgoings",
    valuesGrid: outVals,
    formulasGrid: outVals,
    notesGrid: { "3:6": paidNote, "4:6": placeNote },
  });
  const overdueRes = evaluateUpdateOverdueExpensesInOutgoings_({
    keyInfoTab,
    outgoingsTab: outTab2,
    nowDate: new Date(2026, 2, 15),
  });
  assert.ok(overdueRes.count >= 1);
  assert.equal(outTab2.getNote(4, 7), paidNote, "Paid note preserved on #REF! by overdue pass");
  assert.equal(outTab2.getNote(5, 7), "", "PLACE-EXP cleaned on 0 by overdue pass");
});

test("F5.2 (Guarded): computeExpenseTransactionBreakdownEdits_ & syncExpenseTransactionBreakdownDirect fail closed on empty reconTabsMap / Recon outage / collapsed PLComp", async () => {
  const wipeFixture = buildFormulaWipeZoneFixture();
  const outVals = wipeFixture.outgoings.values.map((r) => [...r]);
  const outForms = wipeFixture.outgoings.formulas.map((r) => [...r]);

  // Month headers as Date objects in cols 6..17 (trailing 13 months)
  for (let i = 0; i < 12; i++) {
    outVals[0][6 + i] = new Date(2025, 3 + i, 1); // Apr 2025..Mar 2026
  }
  outVals[125][0] = "Other expenses"; // row 126 -> dataStartRow = 128 (r0=127)
  outVals[126][0] = "";
  outVals[127][0] = "Software"; // row 128 (r0=127)
  outVals[127][6] = 240; // static actual
  outVals[128][0] = "Formula Rent"; // row 129 (r0=128)
  outVals[128][6] = 1000;
  outForms[128][6] = "=G129"; // formula must be preserved!
  outVals[130][0] = "Depreciation";
  outVals[299][6] = JSON.stringify([{ id: "exp-1", amount: 240 }]);
  outVals[303][6] = 48;
  outVals[304][6] = 48;

  // PLComp grid with #REF! in month F87..F90
  const plCompGrid = Array.from({ length: 120 }, () => new Array(25).fill(""));
  plCompGrid[0][5] = new Date(2025, 3, 1);
  plCompGrid[86][5] = true; // F87 reconciled checkbox
  plCompGrid[89][4] = "Software";
  plCompGrid[89][5] = "#REF!"; // collapsed PLComp cell!

  // 1. Empty reconTabsMap does NOT wipe existing Row 300 JSON & Row 304:305 VAT
  const res = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues: outVals,
    outgoingsFormulas: outForms,
    plCompGrid,
    reconTabsMap: {}, // simulated Recon load missing/empty!
    nowDate: new Date(2026, 2, 15),
  });
  assert.equal(res.success, true);
  assert.equal(res.clearedUnfinalizedCols.length, 0, "F5.2: Empty reconTabsMap preserved existing Row 300 JSON & VAT");
  assert.equal(res.nextOutgoingsValues[299][6], JSON.stringify([{ id: "exp-1", amount: 240 }]), "F5.2: Row 300 JSON preserved");
  assert.equal(res.nextOutgoingsValues[303][6], 48, "F5.2: Row 304 Cash VAT preserved");
  assert.equal(res.nextOutgoingsValues[304][6], 48, "F5.2: Row 305 Accrual VAT preserved");
  assert.equal(res.nextOutgoingsValues[128][6], 1000, "Unfinalized month leaves category row untouched");

  // 2. Finalized recon month ("2504" with CR2=true) + collapsed PLComp (#REF! at A1 or cell) protects Software=240
  const reconTabApr = Array.from({ length: 20 }, () => new Array(106).fill(""));
  reconTabApr[1][95] = true; // CR2 checkbox = reconciled/complete!
  const resCollapsedPl = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues: outVals,
    outgoingsFormulas: outForms,
    plCompGrid,
    reconTabsMap: { "2504": reconTabApr },
    nowDate: new Date(2026, 2, 15),
  });
  assert.equal(resCollapsedPl.success, true);
  assert.equal(resCollapsedPl.nextOutgoingsValues[127][6], 240, "F5.2: Static Software cell NOT zeroed on PLComp #REF! cell");
  assert.equal(
    resCollapsedPl.changedMonthColumns.every((m) => m.categoriesDirty === false),
    true,
    "Invariant: No category slice written when PLComp cell is #REF!"
  );

  // Collapsed PLComp!A1 = "#REF!" aborts breakdown entirely
  const collapsedPlTop = plCompGrid.map((r) => [...r]);
  collapsedPlTop[0][0] = "#REF!";
  const resAbortedPl = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues: outVals,
    outgoingsFormulas: outForms,
    plCompGrid: collapsedPlTop,
    reconTabsMap: { "2504": reconTabApr },
    nowDate: new Date(2026, 2, 15),
  });
  assert.equal(resAbortedPl.success, false, "F5.2: Collapsed PLComp!A1 aborted computeExpenseTransactionBreakdownEdits_");

  // 3. syncExpenseTransactionBreakdownDirect fails closed on preloadClientRelationalReconBundle error
  const clientName = "Client Cat5 F52";
  const clientId = makeSyntheticUuid(5102);
  const clientSheetId = "sheet-cat5-f52-client";
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          ...makeClientRowRecord({
            clientId,
            clientName,
            clientSheetId,
            masterSheetId: "sheet-cat5-f52-master",
            modes: { master_mode: "supabase", master_read_mode: "relational", recon_read_mode: "relational", sheet_bridge_mode: "off" },
          }),
          recon_sheet_id: "recon-mock-1",
        },
      ],
      pulse_client_tab_blueprints: [
        { client_id: clientId, client_name: clientName, tab_name: "Outgoings", row_count: outVals.length, col_count: 50, base_values_grid: outVals, formulas_blueprint: outForms, notes_meta: {} },
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "KeyInfo",
          row_count: 35,
          col_count: 30,
          base_values_grid: Array.from({ length: 35 }, (_, r) => {
            const row = new Array(30).fill("");
            if (r === 0) row[6] = "https://docs.google.com/spreadsheets/d/recon-mock-1";
            return row;
          }),
          formulas_blueprint: [],
          notes_meta: {},
        },
      ],
      pulse_master_sync_configs: [
        {
          client_id: clientId,
          master_key_info_grid: [["", "", "", "", "", "", "https://docs.google.com/spreadsheets/d/recon-mock-1"]],
        },
      ],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();
  invalidateClientRelationalMasterCache();
  invalidateClientRelationalReconCache();

  supabase.__failNext({ table: "bank_recon_periods", op: "select", error: "Transient Recon DB outage" });
  supabase.__failNext({ table: "bank_recon_periods", op: "select", error: "Transient Recon DB outage" });
  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });
  const syncRes = await syncExpenseTransactionBreakdownDirect(ctx, { dryRun: true, injectedExpenseRows: [] });
  assert.equal(syncRes.success, false, "F5.2: Recon DB failure failed closed instead of wiping Row 300/304/305");
  assert.match(String(syncRes.error || ""), /Recon bundle load failed/);

  // 4. computePushOutgoingsGridEdits_ skips months with PLComp #REF! tokens and aborts on collapsed PLComp!A1
  const pushRes = computePushOutgoingsGridEdits_({
    plCompGrid,
    outgoingsValues: outVals,
    outgoingsFormulas: outForms,
  });
  assert.equal(pushRes.success, true);
  assert.ok(pushRes.warnings.some((w) => w.includes("PLComp error tokens")), "F5.2: Push Outgoings skipped #REF! month safely");
  assert.equal(pushRes.nextFormulas[128][6], "=G129", "computePushOutgoingsGridEdits_ preserves = formulas");
  assert.equal(pushRes.nextValues[128][6], 1000, "computePushOutgoingsGridEdits_ preserves formula cell value");

  const pushCollapsed = computePushOutgoingsGridEdits_({
    plCompGrid: collapsedPlTop,
    outgoingsValues: outVals,
    outgoingsFormulas: outForms,
  });
  assert.equal(pushCollapsed.success, false);

  const qRes = computeQuarantineUnmappedPLCategories_({
    plFromAppGrid: [["Description"], ["Unmapped New Expense"]],
    plCompGrid: Array.from({ length: 230 }, () => new Array(25).fill("")),
    keyInfoGrid: Array.from({ length: 35 }, () => new Array(30).fill("")),
    outgoingsValues: outVals,
  });
  assert.equal(qRes.quarantined.length, 1);
  assert.equal(qRes.quarantined[0].cleanTitle, "Unmapped New Expense");
});

test("F5.3 (Guarded): detectCollapsedConfirmedInvoiceFormulas_ catches 1-row collapse; evaluateProcessRetainerAudit_ & evaluateAuditInvoiceGaps_ abort on collapsed inputs", () => {
  // 1. detectCollapsedConfirmedInvoiceFormulas_ now trips on 1 collapsed row
  const oneCollapsedVals = [makeConfirmedHeaders(60), new Array(60).fill("")];
  const oneCollapsedForms = [new Array(60).fill(""), new Array(60).fill("")];
  const p1 = makePopulatedJobRow(3, { client: "C1", jobName: "J1", revenue: 1000, colCount: 60 });
  p1.vals[41] = 0; // collapsed AP value!
  oneCollapsedVals.push(p1.vals);
  oneCollapsedForms.push(p1.forms); // formulas[41] = "=AG3"

  const tab1 = new NativeGridTab({
    sheetRole: "client",
    name: "Confirmed",
    valuesGrid: oneCollapsedVals,
    formulasGrid: oneCollapsedForms,
  });
  const det1 = detectCollapsedConfirmedInvoiceFormulas_(tab1);
  assert.equal(det1.count, 1);
  assert.equal(det1.collapsed, true, "F5.3: 1 collapsed Confirmed!AP row trips collapsed=true");

  // 1b. Job-costing AG formulas (=if(I{r}=0,"",I{r}) / =I{r}) evaluating to "" when I{r} is 0/blank are NOT collapsed
  const jcConfVals = [makeConfirmedHeaders(60), new Array(60).fill("")];
  const jcConfForms = [new Array(60).fill(""), new Array(60).fill("")];
  const jcZeroRowV = new Array(60).fill("");
  jcZeroRowV[0] = "Client JC";
  jcZeroRowV[1] = "Child £0 Row";
  jcZeroRowV[8] = 0; // I3 = 0
  jcZeroRowV[32] = ""; // AG3 = ""
  const jcZeroRowF = new Array(60).fill("");
  jcZeroRowF[32] = '=if(I3=0,"",I3)';
  const jcBlankPipeV = new Array(60).fill("");
  jcBlankPipeV[0] = "Client Pipe";
  jcBlankPipeV[1] = "Pipe Child";
  jcBlankPipeV[8] = ""; // I4 = ""
  jcBlankPipeV[32] = ""; // AG4 = ""
  const jcBlankPipeF = new Array(60).fill("");
  jcBlankPipeF[32] = "=I4";
  jcConfVals.push(jcZeroRowV, jcBlankPipeV);
  jcConfForms.push(jcZeroRowF, jcBlankPipeF);
  const detJcOk = detectCollapsedConfirmedInvoiceFormulas_(
    new NativeGridTab({ sheetRole: "client", name: "Confirmed", valuesGrid: jcConfVals, formulasGrid: jcConfForms })
  );
  assert.equal(detJcOk.collapsed, false, "F5.3: Job-costing =if(I=0,\"\",I) and =I rows with I=0/blank do NOT trip circuit breaker");
  assert.equal(detJcOk.count, 0);

  // Non-zero I{r} with blank AG3 OR external =Yondr!F184 with blank AG4 STILL trip collapsed=true
  const jcBrokenVals = [makeConfirmedHeaders(60), new Array(60).fill(""), [...jcZeroRowV], [...jcBlankPipeV]];
  const jcBrokenForms = [new Array(60).fill(""), new Array(60).fill(""), [...jcZeroRowF], [...jcBlankPipeF]];
  jcBrokenVals[2][8] = 2500; // I3=2500 while AG3=""
  jcBrokenForms[3][32] = "=Yondr!F184"; // external formula collapsed to ""
  const detJcBroken = detectCollapsedConfirmedInvoiceFormulas_(
    new NativeGridTab({ sheetRole: "client", name: "Confirmed", valuesGrid: jcBrokenVals, formulasGrid: jcBrokenForms })
  );
  assert.equal(detJcBroken.collapsed, true, "F5.3: Non-zero I or external AG formula collapsed to blank STILL trips circuit breaker");
  assert.equal(detJcBroken.count, 2);

  // 2. detectCollapsedInvoiceInputs_ blocks collapsed Confirmed!AP=0 before evaluateProcessRetainerAudit_ runs
  const keyInfoTab = makeKeyInfoTab("Client Cat5 F53");
  const alertTab = makeAlertTab();
  const retVals = [makeConfirmedHeaders(60), new Array(60).fill("")];
  const retForms = [new Array(60).fill(""), new Array(60).fill("")];
  const retParent = makePopulatedJobRow(3, { client: "Ret Client", jobName: "Ret Job", revenue: 1000, isRetainer: true, colCount: 60 });
  retParent.vals[36] = 46023; // 2026-01-01
  retParent.vals[37] = 46081; // 2026-02-28 (2 months)
  retParent.vals[41] = 0; // collapsed AP
  const retChild1 = new Array(60).fill("");
  retChild1[41] = 0;
  retChild1[43] = 46023;
  retChild1[45] = "PLACE-INV-1";
  const retChild2 = new Array(60).fill("");
  retChild2[41] = 0;
  retChild2[43] = 46054;
  retChild2[45] = "PLACE-INV-2";
  retVals.push(retParent.vals, retChild1, retChild2);
  retForms.push(retParent.forms, [...retChild1], [...retChild2]);

  const retTab = new NativeGridTab({ sheetRole: "client", name: "Confirmed", valuesGrid: retVals, formulasGrid: retForms });
  const preRetGuard = detectCollapsedInvoiceInputs_({ confirmedTab: retTab, clientName: "Client Cat5 F53" });
  assert.equal(preRetGuard.collapsed, true, "F5.3: detectCollapsedInvoiceInputs_ blocked collapsed Confirmed!AP=0 before retainer audit");
  assert.equal(retTab.dirty, false, "F5.3: retTab remains untouched when pre-audit guard aborts");

  // 3. evaluateAuditInvoiceGaps_ aborts cleanly when ConfCalcs is collapsed/empty while Confirmed jobs exist
  const gapVals = [makeConfirmedHeaders(60), new Array(60).fill("")];
  gapVals[0][45] = "Inv 1 no";
  gapVals[0][46] = "Inv 1 status";
  const gapJob = makePopulatedJobRow(3, { client: "Gap Client", jobName: "Gap Job", revenue: 1000, colCount: 60 });
  gapJob.vals[5] = "";
  gapJob.vals[6] = "";
  gapJob.vals[36] = "";
  gapJob.vals[37] = "";
  gapJob.vals[41] = 1000;
  gapJob.vals[43] = 46030;
  gapJob.vals[44] = 30;
  gapJob.vals[45] = "PLACE-INV";
  gapVals.push(gapJob.vals);

  const gapConfTab = new NativeGridTab({ sheetRole: "client", name: "Confirmed", valuesGrid: gapVals, formulasGrid: gapVals });
  const collapsedConfCalcs = new NativeGridTab({
    sheetRole: "client",
    name: "ConfCalcs",
    valuesGrid: [["#REF!"]],
    formulasGrid: [["#REF!"]],
  });
  const emptyPipeTab = new NativeGridTab({ sheetRole: "client", name: "Pipeline", valuesGrid: [makeConfirmedHeaders(60)], formulasGrid: [makeConfirmedHeaders(60)] });
  const emptyPipeCalcs = new NativeGridTab({ sheetRole: "client", name: "PipeCalcs", valuesGrid: [["Start month", "End month"]], formulasGrid: [["Start month", "End month"]] });

  const gapRes = evaluateAuditInvoiceGaps_({
    keyInfoTab,
    alertTab,
    confirmedTab: gapConfTab,
    pipelineTab: emptyPipeTab,
    confCalcsTab: collapsedConfCalcs,
    pipeCalcsTab: emptyPipeCalcs,
    nowDate: new Date(2026, 0, 10),
  });
  assert.equal(gapRes.hasError, true, "F5.3: evaluateAuditInvoiceGaps_ aborted on collapsed ConfCalcs");
  assert.equal(gapRes.count, 0, "F5.3: evaluateAuditInvoiceGaps_ made 0 destructive updates on collapsed ConfCalcs");
});

test("F5.4 (Guarded): updateNativeSingleMonthPL fails closed on load error; pullNativeAccountingInvoices blocks >=10->0 and <25% partial truncation", async () => {
  const clientName = "Client Cat5 F54";
  const clientId = makeSyntheticUuid(5104);
  const clientSheetId = "sheet-cat5-f54-client";
  const masterSheetId = "sheet-cat5-f54-master";

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { master_mode: "supabase", connector_pull_mode: "native", master_compute_mode: "native", sheet_bridge_mode: "off" },
        }),
      ],
      accounting_pl_lines: [
        {
          id: makeSyntheticUuid(5401),
          client_id: clientId,
          source_tab: "PLFromApp",
          sheet_row_num: 2,
          account_name: "Revenue",
          monthly_amounts: {
            "January 2026": 10000,
            "February 2026": 11000,
            "March 2026": 12000,
          },
        },
      ],
      pulse_master_sync_configs: [
        {
          client_id: clientId,
          pl_headers: ["Description", "January 2026", "February 2026", "March 2026"],
          master_key_info_grid: [],
        },
      ],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientRelationalMasterCache();

  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });
  ctx.connectorPullMode = "native";

  // Fail accounting_pl_lines load across both preloadClientRelationalMasterBundle & fallback getOrLoadVirtualTabGrid_
  supabase.__failNext({ table: "accounting_pl_lines", op: "select", remaining: 2, error: "Transient PL DB outage" });

  const freshPl = {
    categories: new Map([["revenue", { originalTitle: "Revenue", amount: 15000 }]]),
    depreciation: 0,
  };
  await assert.rejects(
    () => updateNativeSingleMonthPL(ctx, 2026, 3, freshPl, { persistToDb: true }),
    /Failed loading existing PLFromApp before single-month P&L update/
  );
  const plAfter = supabase.__getRows("accounting_pl_lines");
  assert.equal(plAfter[0].monthly_amounts["January 2026"], 10000, "F5.4: Existing P&L history preserved on load error");

  // pullNativeAccountingInvoices: >=10 existing rows -> 0 incoming AND >=20 -> <25% incoming throw guard errors!
  const invHeaders = ["Contact", "Inv No", "Date", "Due", "Total"];
  const tenExisting = [invHeaders, ...Array.from({ length: 10 }, (_, i) => [`C${i}`, `INV-${i}`, 46023, 46053, 100])];
  const twentyExisting = [invHeaders, ...Array.from({ length: 20 }, (_, i) => [`C${i}`, `INV-${i}`, 46023, 46053, 100])];
  const fourExisting = [invHeaders, ...Array.from({ length: 4 }, (_, i) => [`C${i}`, `INV-${i}`, 46023, 46053, 100])];

  const kiXero = Array.from({ length: 30 }, () => new Array(30).fill(""));
  kiXero[1][1] = 45658; // B2 start date
  kiXero[3][16] = "Xero"; // Q4
  kiXero[1][23] = "tenant-uuid-offline"; // X2
  kiXero[16][1] = 45658; // B17

  const mockEmptyXeroFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return { Invoices: [] };
    },
    async text() {
      return JSON.stringify({ Invoices: [] });
    },
  });

  await assert.rejects(
    () =>
      pullNativeAccountingInvoices(ctx, {
        tokenOverride: { accessToken: "tok", tenantId: "tenant-uuid-offline" },
        fetchImpl: mockEmptyXeroFetch,
        sleepImpl: async () => { },
        persistToDb: false,
        keyInfoOverride: kiXero,
        existingGridOverride: tenExisting,
        scriptPropsOverride: { INV_LAST_IMPORT_MODE: "Standard" },
      }),
    /aborting to prevent wiping accounting_invoices/
  );

  const partialXeroPayload = {
    Invoices: [
      {
        InvoiceID: "xid-only-1",
        Type: "ACCREC",
        Status: "AUTHORISED",
        InvoiceNumber: "INV-ONLY-1",
        Contact: { Name: "C0" },
        DateString: "2026-01-15T00:00:00",
        DueDateString: "2026-02-14T00:00:00",
        SubTotal: 100,
        TotalTax: 0,
        Total: 100,
        AmountDue: 100,
        AmountPaid: 0,
        LineItems: [{ Description: "Work", Quantity: 1, UnitAmount: 100, LineAmount: 100, AccountCode: "200" }],
      },
    ],
  };
  await assert.rejects(
    () =>
      pullNativeAccountingInvoices(ctx, {
        tokenOverride: { accessToken: "tok", tenantId: "tenant-uuid-offline" },
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return partialXeroPayload;
          },
          async text() {
            return JSON.stringify(partialXeroPayload);
          },
        }),
        sleepImpl: async () => { },
        persistToDb: false,
        keyInfoOverride: kiXero,
        existingGridOverride: twentyExisting,
        scriptPropsOverride: { INV_LAST_IMPORT_MODE: "Standard" },
      }),
    /aborting partial truncation/
  );

  // <10 existing rows -> 0 incoming passes
  const smallRes = await pullNativeAccountingInvoices(ctx, {
    tokenOverride: { accessToken: "tok", tenantId: "tenant-uuid-offline" },
    fetchImpl: mockEmptyXeroFetch,
    sleepImpl: async () => { },
    persistToDb: false,
    keyInfoOverride: kiXero,
    existingGridOverride: fourExisting,
    scriptPropsOverride: { INV_LAST_IMPORT_MODE: "Standard" },
  });
  assert.equal(smallRes.success, true);

  // pullNativeProfitAndLoss aborts cleanly on empty report rowOrder
  const emptyPlRes = await pullNativeProfitAndLoss(ctx, {
    tokenOverride: { accessToken: "tok", tenantId: "tenant-uuid-offline" },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { Reports: [{ Rows: [] }] };
      },
      async text() {
        return JSON.stringify({ Reports: [{ Rows: [] }] });
      },
    }),
    sleepImpl: async () => { },
    persistToDb: false,
    keyInfoOverride: kiXero,
  });
  assert.equal(emptyPlRes.success, false);
});

test("F5.5 (Guarded): guardNativeCrmRowCountSwing, reconcileSpreadsheetBridgeRows_ aborts missing headers, and evaluateUpdateCheckedRows_ trips mass-DELETE breaker", () => {
  // 1. guardNativeCrmRowCountSwing
  const bypass = guardNativeCrmRowCountSwing({ existingCount: 0, incomingCount: 0, crmTool: "HubSpot" });
  assert.equal(bypass.allowed, true);

  const wipeBlocked = guardNativeCrmRowCountSwing({ existingCount: 5, incomingCount: 0, crmTool: "HubSpot" });
  assert.equal(wipeBlocked.allowed, false, "Wipe from 5 -> 0 blocked");

  const swingBlocked = guardNativeCrmRowCountSwing({ existingCount: 20, incomingCount: 10, crmTool: "HubSpot" });
  assert.equal(swingBlocked.allowed, false, "50% drop > 25% threshold blocked");

  // 2. reconcileSpreadsheetBridgeRows_ missing "System ID (Do Not Edit)" on non-empty bridge aborts cleanly
  const bridgeRes = reconcileSpreadsheetBridgeRows_({
    incomingRows: [["Client A", "Deal A", 1000]],
    rawHeaders: ["Client", "Deal", "Value"],
    bridgeData: [["Client", "Deal", "Value"], ["Client A", "Deal A", 1000]], // missing System ID header!
    uuidColIdx: -1,
    inKeyIdx: { client: 0, job: 1, rev: 2, start: -1, end: -1, like: -1 },
    brKeyIdx: { client: 0, job: 1, rev: 2, start: -1, end: -1, like: -1 },
    generateUuid: () => makeSyntheticUuid(5501),
  });
  assert.equal(bridgeRes.aborted, true, "F5.5: Missing System ID header aborted UUID reset");
  assert.equal(bridgeRes.fullReset, false, "F5.5: fullReset blocked on non-empty bridge sheet missing headers");

  // 3. evaluateUpdateCheckedRows_ trips CRM mass-DELETE breaker (>=5 and >=50% of active Confirmed jobs)
  const keyInfoTab = makeKeyInfoTab("Client Cat5 F55");
  const alertTab = makeAlertTab();

  const crmVals = Array.from({ length: 12 }, () => new Array(15).fill(""));
  crmVals[1][1] = "Confirmed"; // B2
  crmVals[3][0] = "Dashboard compare";
  crmVals[3][1] = "Actions required";
  crmVals[4][0] = "Update?";
  crmVals[4][1] = "Client";
  crmVals[4][2] = "Job name";
  crmVals[4][3] = "Project code";
  crmVals[4][4] = "Copied to confirmed tab?";

  const confVals = [makeConfirmedHeaders(107), new Array(107).fill("")];
  for (let i = 0; i < 6; i++) {
    const pop = makePopulatedJobRow(3 + i, {
      client: `Del Client ${i}`,
      jobName: `Del Job ${i}`,
      projectCode: `DEL-00${i + 1}`,
      revenue: 5000,
      colCount: 107,
    });
    confVals.push(pop.vals);
    if (i < 5) {
      crmVals[5 + i][0] = true; // checked!
      crmVals[5 + i][1] = `Del Client ${i}`;
      crmVals[5 + i][2] = `Del Job ${i}`;
      crmVals[5 + i][3] = `DEL-00${i + 1}`;
      crmVals[5 + i][4] = "DELETE";
    }
  }
  const confirmedTab = new NativeGridTab({ sheetRole: "client", name: "Confirmed", valuesGrid: confVals, formulasGrid: confVals });
  const pipelineTab = new NativeGridTab({ sheetRole: "client", name: "Pipeline", valuesGrid: [makeConfirmedHeaders(108)], formulasGrid: [makeConfirmedHeaders(108)] });
  const crmCompTab = new NativeGridTab({ sheetRole: "master", name: "CRMComp", valuesGrid: crmVals, formulasGrid: crmVals });

  const crmRes = evaluateUpdateCheckedRows_({
    crmCompTab,
    alertTab,
    keyInfoTab,
    confirmedTab,
    pipelineTab,
  });
  assert.equal(crmRes.hasError, true, "F5.5: Mass-DELETE circuit breaker tripped");
  assert.match(String(crmRes.error || ""), /CRM mass-DELETE circuit breaker tripped/);
  assert.equal(confirmedTab.getValue(3, 1), "Del Client 0", "Confirmed job preserved when mass-DELETE breaker trips");

  // 4. evaluateProcessInstantConfirmedJobs_ safely exits on empty CRMComp
  const emptyCrmComp = new NativeGridTab({ sheetRole: "master", name: "CRMComp", valuesGrid: [["H"]], formulasGrid: [["H"]] });
  const crmListTab = new NativeGridTab({ sheetRole: "master", name: "CRMList", valuesGrid: [["H"]], formulasGrid: [["H"]] });
  const instantRes = evaluateProcessInstantConfirmedJobs_({
    crmCompTab: emptyCrmComp,
    crmListTab,
    keyInfoTab,
    alertTab,
    pipelineTab,
    confirmedTab,
  });
  assert.equal(instantRes.needsGapAudit, false);
});

test("F5.6 (Guarded): NativeGridTab.setNote / setNotes marks non-remote tabs dirty on note-only changes (evaluatePushExpDetails_)", () => {
  // 1. Direct NativeGridTab dirty-tracking invariants with isRemote: false
  const tab = new NativeGridTab({
    sheetRole: "client",
    name: "Outgoings",
    valuesGrid: [["Category"], ["Contractor A"]],
    formulasGrid: [["Category"], ["Contractor A"]],
    notesGrid: { "1:1": "Initial note" },
    isRemote: false,
  });
  assert.equal(tab.dirty, false, "Starts clean");

  // Writing identical note keeps dirty = false
  tab.setNote(2, 2, "Initial note");
  assert.equal(tab.dirty, false, "No-op setNote does not mark tab dirty");

  // Writing a changed note marks dirty = true even when isRemote === false
  tab.setNote(2, 2, "Updated note");
  assert.equal(tab.dirty, true, "Changed note marks non-remote tab dirty");

  // Clearing an existing note marks dirty = true
  tab.dirty = false;
  tab.setNote(2, 2, "");
  assert.equal(tab.dirty, true, "Clearing note marks non-remote tab dirty");
  assert.equal(tab.getNote(2, 2), "", "Note cleared");

  // 2. evaluatePushExpDetails_ pushing a note-only Status/Pay-date update (same numeric £1200) marks Outgoings dirty
  const keyInfoTab = makeKeyInfoTab("Client Cat5 F56");
  const alertVals = Array.from({ length: 120 }, () => new Array(60).fill(""));
  alertVals[110][1] = "Include";
  alertVals[110][7] = "Look for slot";
  alertVals[110][9] = 2;
  alertVals[116][1] = "Include";
  alertVals[117][1] = "Include";
  const alertTab = new NativeGridTab({ sheetRole: "master", name: "DataChgAlert", valuesGrid: alertVals, formulasGrid: alertVals, isRemote: false });

  const dirVals = Array.from({ length: 6 }, () => new Array(48).fill(""));
  dirVals[3][6] = "App";
  dirVals[3][40] = "Dashboard compare";
  dirVals[4][6] = "Transaction ID";
  dirVals[4][7] = "Date";
  dirVals[4][8] = "Description";
  dirVals[4][9] = "Amount";
  dirVals[4][12] = "Status";
  dirVals[4][13] = "Date Paid";
  dirVals[4][14] = "VAT";
  dirVals[4][40] = "Missing cost?";
  dirVals[4][41] = "Duplicate app ID?";
  dirVals[4][42] = "Descr. Mismatch?";
  dirVals[4][43] = "Amount mismatch?";
  dirVals[4][45] = "Rec date mismatch?";
  dirVals[4][46] = "Pay date mismatch?";
  dirVals[4][47] = "Status mismatch?";
  dirVals[4][48] = "Push?";

  dirVals[5][6] = "bill-note-only-1";
  dirVals[5][7] = new Date(2026, 10, 2);
  dirVals[5][8] = "Contractor One (Guidelines)";
  dirVals[5][9] = 1200;
  dirVals[5][12] = "Paid";
  dirVals[5][13] = new Date(2026, 11, 2);
  dirVals[5][14] = 240;
  dirVals[5][46] = 1; // Pay date mismatch
  dirVals[5][47] = 1; // Status mismatch
  dirVals[5][48] = true; // Push?
  const dirCompTab = new NativeGridTab({ sheetRole: "master", name: "DirComp", valuesGrid: dirVals, formulasGrid: dirVals, isRemote: false });

  const outVals = Array.from({ length: 20 }, () => new Array(36).fill(""));
  outVals[0][0] = "Category";
  outVals[0][27] = new Date(2026, 9, 1); // Oct-26
  outVals[2][0] = "Contractors";
  outVals[12][0] = "Contractor One";
  outVals[12][2] = "Next";
  outVals[12][3] = "Next";
  outVals[12][27] = 1200; // numeric amount already 1200!
  outVals[15][0] = "Total contractor cost";
  const oldNote = "{App ID: bill-note-only-1}{Amt: 1200}{Status: Received}{Rec date: 2-Nov-26}{Pay date: 28-Dec-26}{Description: Contractor One (Guidelines)}";
  const outgoingsTab = new NativeGridTab({
    sheetRole: "client",
    name: "Outgoings",
    valuesGrid: outVals,
    formulasGrid: outVals,
    notesGrid: { "12:27": oldNote },
    isRemote: false,
  });
  const confirmedTab = new NativeGridTab({
    sheetRole: "client",
    name: "Confirmed",
    valuesGrid: [makeConfirmedHeaders(107)],
    formulasGrid: [makeConfirmedHeaders(107)],
    isRemote: false,
  });

  const pushRes = evaluatePushExpDetails_({
    dirCompTab,
    alertTab,
    keyInfoTab,
    confirmedTab,
    outgoingsTab,
    nowDate: new Date(2026, 11, 2, 17, 0, 0),
  });

  assert.equal(pushRes.count, 1, "Note-only push updated 1 expense");
  assert.equal(outgoingsTab.dirty, true, "Outgoings tab marked dirty even though £1200 cell value did not change");
  assert.match(outgoingsTab.getNote(13, 28), /\{Status:\s*Paid\}/, "Note updated to Paid");
  assert.match(outgoingsTab.getNote(13, 28), /\{Pay date:\s*2-Dec-26\}/, "Note updated to 2-Dec-26");
});

test("F5.7 (Guarded): loadRelationalAutomatorWorkspace + commitRelationalAutomatorWorkspace persists note-only Outgoings updates without churning or duplicating pulse_contractor_entries", async () => {
  const clientName = "Client Cat5 F57";
  const clientId = makeSyntheticUuid(5701);
  const clientSheetId = "sheet-cat5-f57-client";
  const masterSheetId = "sheet-cat5-f57-master";
  const item1Id = makeSyntheticUuid(5711);
  const item2Id = makeSyntheticUuid(5712);
  const entry1Id = makeSyntheticUuid(5721);
  const entry2Id = makeSyntheticUuid(5722);
  const nbId = makeSyntheticUuid(5731);

  const outgHeader0 = [];
  outgHeader0[0] = "Category";
  outgHeader0[1] = "VAT?";
  outgHeader0[2] = "Rec";
  outgHeader0[3] = "Pay";
  outgHeader0[4] = "Delivery %";
  for (let i = 0; i < 12; i++) outgHeader0[6 + i] = new Date(Date.UTC(2025, 3 + i, 1)).toISOString().slice(0, 10);
  for (let i = 0; i < 12; i++) outgHeader0[21 + i] = new Date(Date.UTC(2026, 3 + i, 1)).toISOString().slice(0, 10);
  for (let i = 0; i < 12; i++) outgHeader0[36 + i] = new Date(Date.UTC(2027, 3 + i, 1)).toISOString().slice(0, 10);

  const note1Before = "{App ID: xero-bill-5701}{Amt: 1200}{Status: Received}{Rec date: 2-Nov-26}{Pay date: 28-Dec-26}{Description: Contractor Alpha (Work)}";
  const note2Before = "{App ID: xero-bill-5702}{Amt: 440}{Status: Paid}{Rec date: 10-Oct-26}{Pay date: 15-Nov-26}{Description: Contractor Beta (Work)}";

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          ...makeClientRowRecord({
            clientId,
            clientName,
            clientSheetId,
            masterSheetId,
            modes: {
              client_mode: "supabase",
              master_mode: "supabase",
              inputs_mode: "relational",
              inputs_read_mode: "relational",
              client_compute_mode: "native",
              master_compute_mode: "native",
              comparison_exec_mode: "relational",
              phase8_mode: "pure_relational",
              sheet_bridge_mode: "off",
            },
          }),
          phase9_calc_mode: "pure_relational",
        },
      ],
      tenant_key_info: [
        {
          client_id: clientId,
          client_name: clientName,
          normalized_key: "client_cat5_f57",
          fy_start_date: 45748, // 2025-04-01
          revenue_or_income_mode: "Revenue",
          direct_costs_mode: "Contractors",
          accounting_tool: "Xero",
          currency_symbol: "£",
          thousands_separator: ",",
          vat_rate: 0.2,
          vat_payment_scheme: "Accrual",
          cashflow_contractors_method: "Notes metadata",
        },
      ],
      pulse_nb_to_find: [
        {
          id: nbId,
          client_id: clientId,
          client_name: clientName,
          reconciled_rollups: {},
          outgoings_rollups: {
            rowCount: 120,
            rows: {
              "0": Object.fromEntries(outgHeader0.map((v, idx) => [String(idx), v]).filter(([, v]) => v)),
            },
          },
        },
      ],
      pulse_outgoing_items: [
        {
          id: item1Id,
          client_id: clientId,
          client_name: clientName,
          section: "contractor",
          sort_order: 0,
          sheet_row_num: 20,
          name: "Contractor Alpha",
          vat_applicable: "Yes",
          invoice_timing: "Next",
          payment_timing: "Next",
          delivery_pct: 1,
          is_hidden: false,
          is_system_row: false,
          monthly_amounts: { "27": 1200 },
          monthly_ym_amounts: { "2026-10": 1200 },
          fy_totals: {},
          raw_scalars: { "0": "Contractor Alpha", "1": "Yes", "2": "Next", "3": "Next", "4": 1 },
          custom_formulas: {},
          cell_notes: { "27": note1Before },
          field_formulas: {},
          field_notes: { "ym:2026-10": note1Before },
        },
        {
          id: item2Id,
          client_id: clientId,
          client_name: clientName,
          section: "contractor",
          sort_order: 1,
          sheet_row_num: 21,
          name: "Contractor Beta",
          vat_applicable: "No",
          invoice_timing: "Curr",
          payment_timing: "Curr",
          delivery_pct: 1,
          is_hidden: false,
          is_system_row: false,
          monthly_amounts: { "27": 440 },
          monthly_ym_amounts: { "2026-10": 440 },
          fy_totals: {},
          raw_scalars: { "0": "Contractor Beta", "1": "No", "2": "Curr", "3": "Curr", "4": 1 },
          custom_formulas: {},
          cell_notes: { "27": note2Before },
          field_formulas: {},
          field_notes: { "ym:2026-10": note2Before },
        },
      ],
      pulse_contractor_entries: [
        {
          id: entry1Id,
          client_id: clientId,
          client_name: clientName,
          outgoing_item_id: item1Id,
          accounting_direct_cost_id: null,
          entry_type: "bill",
          sheet_row_num: 20,
          sheet_col_idx: 27,
          fy_index: 2,
          month_index: 6,
          period_ym: "2026-10",
          block_order: 0,
          external_app_id: "xero-bill-5701",
          amount: 1200,
          status: "Received",
          received_date: "2-Nov-26",
          payment_date: "28-Dec-26",
          description: "Contractor Alpha (Work)",
          is_placeholder: false,
          raw_block: note1Before,
          custom_formula: "",
        },
        {
          id: entry2Id,
          client_id: clientId,
          client_name: clientName,
          outgoing_item_id: item2Id,
          accounting_direct_cost_id: null,
          entry_type: "bill",
          sheet_row_num: 21,
          sheet_col_idx: 27,
          fy_index: 2,
          month_index: 6,
          period_ym: "2026-10",
          block_order: 0,
          external_app_id: "xero-bill-5702",
          amount: 440,
          status: "Paid",
          received_date: "10-Oct-26",
          payment_date: "15-Nov-26",
          description: "Contractor Beta (Work)",
          is_placeholder: false,
          raw_block: note2Before,
          custom_formula: "",
        },
      ],
    },
  });

  invalidateMasterEngineCache();
  invalidateSheetContextCache();
  invalidateClientNativeCalcCache();
  invalidateClientRelationalMasterCache();
  invalidateClientRelationalReconCache();

  const ctx = await resolveSupabaseSheetContext({ clientName });
  // Intentionally omit "OutgNotes" just like runNativeExpenseSequenceDirect does
  const ws = await loadRelationalAutomatorWorkspace(ctx, ["Confirmed", "Outgoings"]);

  assert.equal(
    ws._relationalTracking.outgoings.originalEntries.length,
    2,
    "loadRelationalAutomatorWorkspace must preload contractorEntries even when OutgNotes is omitted"
  );

  const note1After = "{App ID: xero-bill-5701}{Amt: 1200}{Status: Paid}{Rec date: 2-Nov-26}{Pay date: 2-Dec-26}{Description: Contractor Alpha (Work)}";
  ws.Outgoings.setNote(20, 28, note1After);
  assert.equal(ws.Outgoings.dirty, true, "Note-only update sets Outgoings.dirty = true");

  const commitRes = await commitRelationalAutomatorWorkspace(ctx, ws, [ws.Outgoings], {
    dryRun: false,
    skipRecompute: true,
    skipPostCommitReload: true,
  });

  assert.equal(commitRes.directSql, true);
  assert.equal(commitRes.outDelta.itemUpdates.length, 1, "Exactly 1 outgoing item updated");
  assert.equal(commitRes.outDelta.contractorDelta.updates.length, 1, "Exactly 1 contractor entry updated");
  assert.equal(commitRes.outDelta.contractorDelta.inserts.length, 0, "Zero duplicate contractor entry inserts");
  assert.equal(commitRes.outDelta.contractorDelta.deleteIds.length, 0, "Zero contractor entry deletes");

  const { data: finalEntries } = await supabase
    .from("pulse_contractor_entries")
    .select("*")
    .eq("client_id", clientId)
    .order("sheet_row_num", { ascending: true });
  assert.equal(finalEntries.length, 2, "Total pulse_contractor_entries row count unchanged");
  const updatedEntry = finalEntries.find((e) => e.id === entry1Id);
  assert.ok(updatedEntry, "Original contractor entry UUID preserved");
  assert.equal(updatedEntry.status, "Paid");
  assert.equal(updatedEntry.payment_date, "2-Dec-26");
  const untouchedEntry = finalEntries.find((e) => e.id === entry2Id);
  assert.ok(untouchedEntry, "Untouched contractor entry UUID preserved");
  assert.equal(untouchedEntry.status, "Paid");
  assert.equal(untouchedEntry.payment_date, "15-Nov-26");
});

test("F5.8 (Guarded): buildCanonicalJobTabHeaderRow emits exact non-shifted 107/108-col canonical headers (standard & JobCosting) and synthesizeJobCalcsGrid aligns PipeCalcs/ConfCalcs", async () => {
  const { buildCanonicalJobTabHeaderRow } = await import("../../services/relationalJobsService.js");
  const { synthesizeJobCalcsGrid } = await import("../../services/calcEngine/jobCalcsGridSynthesizer.js");

  const stdConf = buildCanonicalJobTabHeaderRow("Confirmed");
  assert.equal(stdConf.length, 107);
  assert.equal(stdConf[3], "Date conf");
  assert.equal(stdConf[17], "Recharged expenses (excl VAT)");
  assert.equal(stdConf[30], "RevUnevenSplit");
  assert.equal(stdConf[32], "Revenue (Proj total / Ongoing pm) - excl VAT");
  assert.equal(stdConf[33], "Direct costs (Proj total / Ongoing pm) - excl VAT");
  assert.equal(stdConf[34], "VAT?");
  assert.equal(stdConf[35], "Project / retainer");
  assert.equal(stdConf[36], "Prod. line");
  assert.equal(stdConf[37], "Start date");
  assert.equal(stdConf[38], "End date");
  assert.equal(stdConf[39], "");
  assert.equal(stdConf[42], "Inv 1 ref");
  assert.equal(stdConf[46], "Inv 1 of which rechgd");
  assert.equal(stdConf[47], "Inv 1 cost month");
  assert.equal(stdConf[74], "Amount left to invoice");
  assert.equal(stdConf[75], "Direct inv 1 descr.");
  assert.equal(stdConf[95], "Dir inv 3 app ID");
  assert.equal(stdConf[106], "Dir costs o/s");

  const stdPipe = buildCanonicalJobTabHeaderRow("Pipeline");
  assert.equal(stdPipe.length, 108);
  assert.equal(stdPipe[3], "Date originally added to pipeline");
  assert.equal(stdPipe[17], "");
  assert.equal(stdPipe[36], "Prod. line");
  assert.equal(stdPipe[37], "Start date");
  assert.equal(stdPipe[38], "End date");
  assert.equal(stdPipe[39], "% likel.");
  assert.equal(stdPipe[42], "Inv 1 ref");
  assert.equal(stdPipe[46], "");
  assert.equal(stdPipe[47], "");
  assert.equal(stdPipe[75], "Direct inv 1 descr.");
  assert.equal(stdPipe[106], "Dir costs o/s");
  assert.equal(stdPipe[107], "Copied to confirmed tab?");

  const jcConf = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: true });
  assert.equal(jcConf[5], "Date job will start");
  assert.equal(jcConf[6], "Date job will end");
  assert.equal(jcConf[7], "Fixed / variable");
  assert.equal(jcConf[8], "Job revenue");
  assert.equal(jcConf[10], "Contractor costs");
  assert.equal(jcConf[14], "Cont. costs check");
  assert.equal(jcConf[20], "£ prop succ fee");
  assert.equal(jcConf[27], "Inv no");

  const jcPipe = buildCanonicalJobTabHeaderRow("Pipeline", { isJobCosting: true });
  assert.equal(jcPipe[5], "Date job will start");
  assert.equal(jcPipe[6], "Date job will end");
  assert.equal(jcPipe[8], "Job revenue");
  assert.equal(jcPipe[7], "");
  assert.equal(jcPipe[10], "");

  const calcsGrid = synthesizeJobCalcsGrid({
    tabName: "PipeCalcs",
    sourceValuesGrid: [stdPipe],
    tenantKeyInfo: { fy_start_date: "2026-04-01", revenue_spread_method: "EvenByMonth" },
  });
  assert.equal(calcsGrid[0][3], "Date originally added to pipeline");
  assert.equal(calcsGrid[0][36], "Prod. line");
  assert.equal(calcsGrid[0][37], "Start date");
  assert.equal(calcsGrid[0][38], "End date");
  assert.equal(calcsGrid[0][39], "% likel.");
  assert.equal(calcsGrid[0][107], "Copied to confirmed tab?");
});

test("F5.9 (Guarded): pure_relational JobCosting formula restoration & in-memory evaluation recomputes AG/AH/AL/AM/AO without overwriting custom formulas", async () => {
  const {
    refreshClientCalcTabsInMemory,
  } = await import("../../services/nativeGridWorkspace.js");
  const { restoreJobCostingDerivedFormulasForEditedCol_ } = await import("../../services/nativeCrmAutomatorService.js");
  const { buildCanonicalJobTabHeaderRow } = await import("../../services/relationalJobsService.js");

  const pipeHdr = buildCanonicalJobTabHeaderRow("Pipeline", { isJobCosting: true });
  const confHdr = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: true });

  const pipeVals = [pipeHdr, new Array(108).fill(""), new Array(108).fill("")];
  const pipeForms = [pipeHdr.slice(), new Array(108).fill(""), new Array(108).fill("")];

  // Row 2: historical drifted static values with missing formulas
  pipeVals[1][0] = "Client JC";
  pipeVals[1][1] = "Job A";
  pipeVals[1][2] = "JC-001";
  pipeVals[1][5] = 46327; // 2026-11-01
  pipeVals[1][6] = 46356; // 2026-11-30
  pipeVals[1][8] = 8000;
  pipeVals[1][32] = 5000; // stale pre-fix AG
  pipeVals[1][33] = 3000; // stale pre-fix AH
  pipeVals[1][35] = "Project";
  pipeVals[1][37] = 46296; // stale AL (2026-10-01)
  pipeVals[1][38] = 46326; // stale AM (2026-10-31)
  pipeVals[1][39] = 0.75;

  // Row 3: custom formula AG3 (=I3+R3) that must never be clobbered
  pipeVals[2][0] = "Client JC";
  pipeVals[2][1] = "Job Custom";
  pipeVals[2][2] = "JC-002";
  pipeVals[2][8] = 10000;
  pipeVals[2][17] = 1500;
  pipeForms[2][32] = "=I3+R3";
  pipeVals[2][32] = 11500;

  const pipeTab = new NativeGridTab({
    sheetRole: "client",
    name: "Pipeline",
    valuesGrid: pipeVals,
    formulasGrid: pipeForms,
  });
  const confTab = new NativeGridTab({
    sheetRole: "client",
    name: "Confirmed",
    valuesGrid: [confHdr, new Array(107).fill("")],
    formulasGrid: [confHdr.slice(), new Array(107).fill("")],
  });
  const pipeCalcsTab = new NativeGridTab({
    sheetRole: "client",
    name: "PipeCalcs",
    valuesGrid: [pipeHdr.slice()],
    formulasGrid: [pipeHdr.slice()],
  });
  const confCalcsTab = new NativeGridTab({
    sheetRole: "client",
    name: "ConfCalcs",
    valuesGrid: [confHdr.slice()],
    formulasGrid: [confHdr.slice()],
  });

  // Restore missing derived formulas after edits to F (6), G (7), I (9)
  restoreJobCostingDerivedFormulasForEditedCol_(pipeTab, 2, 6, false);
  restoreJobCostingDerivedFormulasForEditedCol_(pipeTab, 2, 7, false);
  restoreJobCostingDerivedFormulasForEditedCol_(pipeTab, 2, 9, false);
  restoreJobCostingDerivedFormulasForEditedCol_(pipeTab, 3, 9, false);

  assert.equal(pipeTab.getFormula(2, 33), "=I2");
  assert.equal(pipeTab.getFormula(2, 38), "=F2");
  assert.equal(pipeTab.getFormula(2, 39), "=G2");
  assert.equal(pipeTab.getFormula(3, 33), "=I3+R3", "Custom AG formula preserved untouched");

  const clientTabs = {
    Confirmed: confTab,
    ConfCalcs: confCalcsTab,
    Pipeline: pipeTab,
    PipeCalcs: pipeCalcsTab,
    _tenantKeyInfo: {
      fy_start_date: "2026-04-01",
      revenue_spread_method: "EvenByMonth",
      job_costing_style: "JobCosting",
      standard_charge_out_rate: 800,
      contractor_day_rate: 400,
    },
  };

  await refreshClientCalcTabsInMemory(
    { clientId: "test-jc-f59", phase9CalcMode: "pure_relational" },
    clientTabs,
    { includeConf: true, includePipe: true }
  );

  assert.equal(pipeTab.valuesGrid[1][32], 8000, "AG2 recalculated from I2");
  assert.equal(pipeTab.valuesGrid[1][33], 4800, "AH2 recalculated using KeyInfo!$D$12/$D$13");
  assert.equal(pipeTab.valuesGrid[1][37], 46327, "AL2 recalculated from F2");
  assert.equal(pipeTab.valuesGrid[1][38], 46356, "AM2 recalculated from G2");
  assert.equal(pipeTab.valuesGrid[1][40], "", "AO2 error check cleared");
  assert.equal(pipeTab.valuesGrid[2][32], 11500, "Custom AG3 formula evaluated properly");
  assert.equal(pipeCalcsTab.valuesGrid[1][32], 8000, "PipeCalcs picked up refreshed AG2 revenue");
});

test("F5.10 (Guarded): Outgoings Row 112 ZERO marker skipped, already-copied Pipeline job does not re-trigger Copy, and CRMComp pulse_snapshot separates projOrRet & copiedToConfirmed", async () => {
  const { evaluateRelationalCrmDomain } = await import("../../services/relationalComparisonEngine.js");
  const { buildCanonicalJobTabHeaderRow } = await import("../../services/relationalJobsService.js");

  // 1. Outgoings Row 112 (ZERO? -->) inside contractor bounds emits zero skipped/error gap logs
  const keyInfoTab = makeKeyInfoTab("Client Cat5 F510");
  const alertTab = makeAlertTab();
  alertTab.setCell(82, 2, "Yes"); // B82 = copyToConfFlag ("Yes")
  const outVals = Array.from({ length: 114 }, () => new Array(10).fill(""));
  outVals[0][0] = "Category";
  outVals[0][6] = new Date(2026, 4, 1);
  outVals[2][0] = "Contractors";
  outVals[3][0] = "Contractor One";
  outVals[111][0] = "";
  outVals[111][3] = "ZERO? -->";
  outVals[111][6] = "ZERO";
  outVals[112][0] = "Total contractor cost";
  const outTab = new NativeGridTab({ sheetRole: "client", name: "Outgoings", valuesGrid: outVals, formulasGrid: outVals });
  const gapRes = evaluateAuditAllOutgoingsGaps_({
    keyInfoTab,
    alertTab,
    outgoingsTab: outTab,
    nowDate: new Date(2026, 4, 15),
  });
  assert.equal(
    gapRes.logs.some((l) => /row 112/i.test(l)),
    false,
    "Row 112 ZERO? --> config row skipped cleanly"
  );

  // 2. evaluateUpdateCheckedRows_ skips Copy to Confirmed when Pipeline already marked Yes AND job exists in Confirmed
  const confHdr = buildCanonicalJobTabHeaderRow("Confirmed");
  const pipeHdr = buildCanonicalJobTabHeaderRow("Pipeline");
  const confRow = new Array(107).fill("");
  confRow[0] = "Alpha";
  confRow[1] = "Existing Deal";
  confRow[2] = "DEAL-900";
  const pipeRow = new Array(108).fill("");
  pipeRow[0] = "Alpha";
  pipeRow[1] = "Existing Deal";
  pipeRow[2] = "DEAL-900";
  pipeRow[107] = "Yes";

  const crmVals = Array.from({ length: 10 }, () => new Array(46).fill(""));
  crmVals[1][1] = "Pipeline";
  crmVals[3][0] = "Dashboard compare";
  crmVals[4][0] = "Update?";
  crmVals[3][1] = "Actions required";
  crmVals[4][1] = "Client";
  crmVals[4][2] = "Job name";
  crmVals[4][3] = "Project code";
  crmVals[4][40] = "Copied to confirmed tab?";
  crmVals[4][41] = "Ready to copy?";
  crmVals[5][0] = true;
  crmVals[5][1] = "Alpha";
  crmVals[5][2] = "Existing Deal";
  crmVals[5][3] = "DEAL-900";
  crmVals[5][40] = "Yes";
  crmVals[5][41] = "Yes";

  const confTab2 = new NativeGridTab({ sheetRole: "client", name: "Confirmed", valuesGrid: [confHdr, confRow], formulasGrid: [confHdr, confRow] });
  const pipeTab2 = new NativeGridTab({ sheetRole: "client", name: "Pipeline", valuesGrid: [pipeHdr, pipeRow], formulasGrid: [pipeHdr, pipeRow] });
  const crmCompTab = new NativeGridTab({ sheetRole: "master", name: "CRMComp", valuesGrid: crmVals, formulasGrid: crmVals });
  const crmCopyRes = evaluateUpdateCheckedRows_({
    crmCompTab,
    alertTab,
    keyInfoTab,
    confirmedTab: confTab2,
    pipelineTab: pipeTab2,
    expectedStageName: "Pipeline",
  });
  assert.equal(
    crmCopyRes.logs.some((l) => /Copied Pipeline|Skipped Copy/i.test(l)),
    false,
    "Already-copied Pipeline job existing in Confirmed must not re-run Copy to Confirmed"
  );
  assert.equal(confTab2.getLastRow(), 2, "Confirmed row count unchanged");

  // 3. evaluateRelationalCrmDomain separates pulse_snapshot.projOrRet (AW) and copiedToConfirmed (DU)
  const crmCompSeed = Array.from({ length: 6 }, () => new Array(215).fill(""));
  crmCompSeed[1][0] = 60;
  crmCompSeed[1][1] = "Pipeline";
  crmCompSeed[1][2] = 44000;
  crmCompSeed[1][4] = true;
  crmCompSeed[4][23] = "Client";
  crmCompSeed[4][24] = "Job name";
  crmCompSeed[4][25] = "Project code";
  crmCompSeed[4][26] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  crmCompSeed[4][27] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
  crmCompSeed[4][28] = "Start date";
  crmCompSeed[4][29] = "End date";
  crmCompSeed[4][30] = "% likel.";
  crmCompSeed[4][31] = "Status";
  crmCompSeed[4][32] = "Project / retainer";
  crmCompSeed[4][40] = "Project code";
  crmCompSeed[4][41] = "Client";
  crmCompSeed[4][42] = "Job name";
  crmCompSeed[4][43] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  crmCompSeed[4][44] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
  crmCompSeed[4][45] = "Start date";
  crmCompSeed[4][46] = "End date";
  crmCompSeed[4][47] = "% likel.";
  crmCompSeed[4][48] = "Project / retainer";
  crmCompSeed[4][49] = "VAT?";
  crmCompSeed[4][116] = "Client";
  crmCompSeed[4][117] = "Job name";
  crmCompSeed[4][118] = "Project code";
  crmCompSeed[4][119] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  crmCompSeed[4][120] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
  crmCompSeed[4][121] = "Start date";
  crmCompSeed[4][122] = "End date";
  crmCompSeed[4][123] = "% likel.";
  crmCompSeed[4][124] = "Copied to confirmed tab?";
  crmCompSeed[4][127] = "Project / retainer";
  crmCompSeed[4][128] = "VAT?";

  const crmListSeed = Array.from({ length: 4 }, () => new Array(145).fill(""));
  crmListSeed[1][0] = "Other";
  crmListSeed[1][27] = "Client";
  crmListSeed[1][28] = "Job name";
  crmListSeed[1][29] = "Project code";
  crmListSeed[1][30] = "Revenue";
  crmListSeed[1][31] = "Direct costs";
  crmListSeed[1][32] = "Start date";
  crmListSeed[1][33] = "End date";
  crmListSeed[1][34] = "Likelihood";
  crmListSeed[1][35] = "Status";
  crmListSeed[1][36] = "Project / retainer";
  crmListSeed[1][107] = "Likelihood 100%";
  const pipeListHdrs = [
    "Client",
    "Job name",
    "Project code",
    "Revenue (Proj total / Ongoing pm) - excl VAT",
    "Direct costs (Proj total / Ongoing pm) - excl VAT",
    "Start date",
    "End date",
    "% likel.",
    "Status",
    "Project / retainer",
  ];
  for (let hi = 0; hi < pipeListHdrs.length; hi++) {
    crmListSeed[2][124 + hi] = pipeListHdrs[hi];
  }

  const pipeCalcsGrid = [pipeHdr, new Array(108).fill("")];
  pipeCalcsGrid[1][0] = "Alpha";
  pipeCalcsGrid[1][1] = "Copied Deal";
  pipeCalcsGrid[1][2] = "DEAL-900";
  pipeCalcsGrid[1][32] = 9999; // triggers mismatch vs CRM 5000
  pipeCalcsGrid[1][35] = "Project";
  pipeCalcsGrid[1][37] = 46296;
  pipeCalcsGrid[1][38] = 46326;
  pipeCalcsGrid[1][39] = 0.8;
  pipeCalcsGrid[1][107] = "Yes";

  const crmEval = evaluateRelationalCrmDomain({
    clientId: "cid-f510",
    clientName: "Test F510",
    crmMode: "Pipeline",
    crmListSeed,
    crmCompSeed,
    pipeCalcsGrid,
    masterBundle: {
      config: {
        crm_raw_headers: ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "Likelihood", "Status", "Project / retainer"],
      },
      crmDeals: [
        {
          id: "deal-900",
          sort_order: 1,
          raw_row: ["Alpha", "Copied Deal", "DEAL-900", 5000, 0, 46296, 46326, 0.8, "Open", "Project"],
        },
      ],
    },
  });

  const dashFlagged = crmEval.flaggedRows.find((r) => r.side === "app_vs_pulse");
  assert.ok(dashFlagged, "CRM comparison emitted flagged app_vs_pulse row");
  assert.equal(dashFlagged.pulse_snapshot.projOrRet, "Project", "AW mapped to pulse_snapshot.projOrRet");
  assert.equal(dashFlagged.pulse_snapshot.copiedToConfirmed, "Yes", "DU mapped to pulse_snapshot.copiedToConfirmed");
});

test("F5.11 (Guarded): NativeGridTab.setBackground/unhideRow set dirty under isRemote:false & commitRelationalAutomatorWorkspace flushes standalone structuralRequests", async () => {
  // 1. Unit checks for NativeGridTab under isRemote: false
  const localTab = new NativeGridTab({
    sheetRole: "client",
    name: "Outgoings",
    valuesGrid: Array.from({ length: 25 }, () => new Array(15).fill("")),
    formulasGrid: Array.from({ length: 25 }, () => new Array(15).fill("")),
    notesGrid: {},
    isRemote: false,
  });
  assert.equal(localTab.dirty, false);
  localTab.setBackground(12, 7, 1, 1, "#ff0000");
  assert.equal(localTab.dirty, true, "setBackground must mark non-remote tab dirty");
  assert.equal(localTab.notesGrid.__bg_colors?.["11:6"], "#ff0000", "setBackground writes __bg_colors under isRemote:false");

  localTab.dirty = false;
  localTab.setBackground(12, 7, 1, 1, null);
  assert.equal(localTab.dirty, true, "clearing background must mark non-remote tab dirty");
  assert.equal(localTab.notesGrid.__bg_colors?.["11:6"], undefined, "clearing background removes __bg_colors key");

  localTab.dirty = false;
  localTab.unhideRow(20, 2);
  assert.equal(localTab.dirty, true, "unhideRow must mark non-remote tab dirty");

  // 2. Integration check: pure unhideRow (0 cell/note deltas -> dedupTabs.length === 0) flushes structuralRequests to bridge baseline
  const clientName = "Client Cat5 F511";
  const clientId = makeSyntheticUuid(5111);
  const clientSheetId = "sheet-cat5-f511-client";
  const masterSheetId = "sheet-cat5-f511-master";
  const clientRecord = makeClientRowRecord({
    clientId,
    clientName,
    clientSheetId,
    masterSheetId,
    modes: {
      client_mode: "supabase",
      master_mode: "supabase",
      inputs_mode: "relational",
      inputs_read_mode: "relational",
      client_compute_mode: "native",
      master_compute_mode: "native",
      comparison_exec_mode: "relational",
      phase8_mode: "pure_relational",
      sheet_bridge_mode: "active",
    },
  });
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          ...clientRecord,
          metadata: {
            ...(clientRecord.metadata || {}),
            sheet_bridge_tab_gids: { Confirmed: 101, Outgoings: 102 },
          },
          phase9_calc_mode: "pure_relational",
        },
      ],
      tenant_key_info: [
        {
          client_id: clientId,
          client_name: clientName,
          normalized_key: "client_cat5_f511",
          fy_start_date: 45748,
          revenue_or_income_mode: "Revenue",
          direct_costs_mode: "Contractors",
          accounting_tool: "Xero",
        },
      ],
      pulse_nb_to_find: [
        {
          id: makeSyntheticUuid(5112),
          client_id: clientId,
          client_name: clientName,
          reconciled_rollups: {},
          outgoings_rollups: { rowCount: 120, rows: {} },
        },
      ],
      pulse_sheet_bridge_baselines: [
        {
          client_id: clientId,
          client_name: clientName,
          drive_version: "100",
          note_bounds_version: 2,
          tabs: {},
          updated_at: "2026-12-01T00:00:00.000Z",
        },
      ],
    },
  });

  invalidateMasterEngineCache();
  invalidateSheetContextCache();
  invalidateClientNativeCalcCache();
  invalidateClientRelationalMasterCache();
  invalidateClientRelationalReconCache();

  const ctx = await resolveSupabaseSheetContext({ clientName });
  const ws = await loadRelationalAutomatorWorkspace(ctx, ["Confirmed", "Outgoings"]);
  ws.Confirmed.unhideRow(5, 1);

  const commitRes = await commitRelationalAutomatorWorkspace(ctx, ws, [ws.Confirmed], {
    dryRun: false,
    skipRecompute: true,
    skipPostCommitReload: true,
  });

  assert.equal(commitRes.committedTabs.length, 0, "Zero value/note deltas -> dedupTabs.length === 0");
  const { data: baseline } = await supabase
    .from("pulse_sheet_bridge_baselines")
    .select("tabs")
    .eq("client_id", clientId)
    .single();
  const ops = baseline?.tabs?.__pending_structural_ops || [];
  assert.ok(ops.length > 0, "Standalone structuralRequests flushed to tabs.__pending_structural_ops");
  assert.ok(
    ops.some((op) => op?.req?.updateDimensionProperties?.properties?.hiddenByUser === false),
    "Queued unhideRow updateDimensionProperties request persisted"
  );
});

test("F5.12 (Guarded): evaluateAuditAllOutgoingsGaps_ skips blank Row 111 when A112===0 but catches #REF! & A112===1 collapsed formulas", () => {
  const keyInfoTab = makeKeyInfoTab("Client Cat5 F512");
  const alertTab = makeAlertTab();
  const makeOutGrid = (a112Val, r111Val, r111Formula) => {
    const v = Array.from({ length: 114 }, () => new Array(10).fill(""));
    const f = Array.from({ length: 114 }, () => new Array(10).fill(""));
    v[0][0] = "Category";
    v[0][6] = new Date(2026, 4, 1);
    v[2][0] = "Contractors";
    v[110][0] = "Making up CoS";
    v[110][6] = r111Val;
    f[110][6] = r111Formula;
    v[111][0] = a112Val;
    v[112][0] = "Total contractor cost";
    return new NativeGridTab({ sheetRole: "client", name: "Outgoings", valuesGrid: v, formulasGrid: f });
  };

  // A: $A$112 === 0 and Row 111 blank with formula -> 0 skipped warnings
  const resDisabled = evaluateAuditAllOutgoingsGaps_({
    keyInfoTab,
    alertTab,
    outgoingsTab: makeOutGrid(0, "", '=IF($A$112=0,"",G10)'),
    nowDate: new Date(2026, 4, 15),
  });
  assert.equal(
    resDisabled.logs.some((l) => /row 111/i.test(l)),
    false,
    "Row 111 blank formula skipped cleanly when $A$112 === 0"
  );

  // B: $A$112 === 0 and Row 111 has real #REF! -> still flagged
  const resRefErr = evaluateAuditAllOutgoingsGaps_({
    keyInfoTab,
    alertTab,
    outgoingsTab: makeOutGrid(0, "#REF!", "=G10"),
    nowDate: new Date(2026, 4, 15),
  });
  assert.equal(
    resRefErr.logs.some((l) => /row 111/i.test(l)),
    true,
    "Row 111 #REF! error must still be logged even when $A$112 === 0"
  );

  // C: $A$112 === 1 and Row 111 blank with formula -> still flagged as collapsed formula
  const resEnabled = evaluateAuditAllOutgoingsGaps_({
    keyInfoTab,
    alertTab,
    outgoingsTab: makeOutGrid(1, "", "=G10"),
    nowDate: new Date(2026, 4, 15),
  });
  assert.equal(
    resEnabled.logs.some((l) => /row 111/i.test(l)),
    true,
    "Row 111 blank formula must still be logged when $A$112 === 1"
  );
});

test("F5.13 (Guarded): loadRelationalAutomatorWorkspace makes zero pulse_client_tab_blueprints queries on pure_relational", async () => {
  const clientName = "Client Cat5 F513";
  const clientId = makeSyntheticUuid(5131);
  const clientSheetId = "sheet-cat5-f513-client";
  const masterSheetId = "sheet-cat5-f513-master";
  const item1Id = makeSyntheticUuid(5132);
  const noteText = "{App ID: xero-bill-513}{Amt: 500}{Status: Paid}{Rec date: 1-Oct-26}{Pay date: 15-Oct-26}{Description: Test}";

  const outgHeader0 = [];
  outgHeader0[0] = "Category";
  outgHeader0[6] = "2025-04-01";
  outgHeader0[27] = "2026-10-01";

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          ...makeClientRowRecord({
            clientId,
            clientName,
            clientSheetId,
            masterSheetId,
            modes: {
              client_mode: "supabase",
              master_mode: "supabase",
              inputs_mode: "relational",
              inputs_read_mode: "relational",
              client_compute_mode: "native",
              master_compute_mode: "native",
              comparison_exec_mode: "relational",
              phase8_mode: "pure_relational",
              sheet_bridge_mode: "off",
            },
          }),
          phase9_calc_mode: "pure_relational",
        },
      ],
      tenant_key_info: [
        {
          client_id: clientId,
          client_name: clientName,
          normalized_key: "client_cat5_f513",
          fy_start_date: 45748,
          revenue_or_income_mode: "Revenue",
          direct_costs_mode: "Contractors",
          accounting_tool: "Xero",
        },
      ],
      pulse_jobs: [
        {
          id: makeSyntheticUuid(5133),
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          sort_order: 0,
          sheet_row_num: 2,
          customer_name: "Acme",
          job_name: "Build",
          project_code: "AC-1",
          revenue: 5000,
          direct_costs: 0,
          vat_applicable: "Yes",
          job_type: "Project",
          start_date: "1-May-26",
          end_date: "31-May-26",
          likelihood_pct: 1,
          raw_scalars: { "0": "Acme", "1": "Build", "2": "AC-1", "32": 5000, "34": "Yes", "35": "Project", "37": "1-May-26", "38": "31-May-26", "39": 1 },
        },
      ],
      pulse_nb_to_find: [
        {
          id: makeSyntheticUuid(5134),
          client_id: clientId,
          client_name: clientName,
          reconciled_rollups: {},
          outgoings_rollups: {
            rowCount: 120,
            rows: { "0": Object.fromEntries(outgHeader0.map((v, idx) => [String(idx), v]).filter(([, v]) => v)) },
          },
        },
      ],
      pulse_outgoing_items: [
        {
          id: item1Id,
          client_id: clientId,
          client_name: clientName,
          section: "contractor",
          sort_order: 0,
          sheet_row_num: 20,
          name: "Contractor Z",
          vat_applicable: "Yes",
          delivery_pct: 1,
          is_hidden: false,
          is_system_row: false,
          monthly_amounts: { "27": 500 },
          monthly_ym_amounts: { "2026-10": 500 },
          raw_scalars: { "0": "Contractor Z", "1": "Yes", "4": 1 },
          cell_notes: { "27": noteText },
          field_notes: { "ym:2026-10": noteText },
        },
      ],
    },
  });

  invalidateMasterEngineCache();
  invalidateSheetContextCache();
  invalidateClientNativeCalcCache();
  invalidateClientRelationalMasterCache();
  invalidateClientRelationalReconCache();

  let blueprintQueries = 0;
  const origFrom = supabase.from.bind(supabase);
  supabase.from = (tableName) => {
    if (tableName === "pulse_client_tab_blueprints") {
      blueprintQueries++;
      throw new Error("FORBIDDEN: pulse_client_tab_blueprints queried during loadRelationalAutomatorWorkspace on pure_relational");
    }
    return origFrom(tableName);
  };

  const ctx = await resolveSupabaseSheetContext({ clientName });
  const ws = await loadRelationalAutomatorWorkspace(ctx, ["Confirmed", "Pipeline", "Outgoings", "ConfCalcs", "PipeCalcs"]);

  assert.equal(blueprintQueries, 0, "Zero blueprint queries executed during automator workspace load");
  assert.ok(ws.Confirmed && ws.Pipeline && ws.Outgoings && ws.ConfCalcs && ws.PipeCalcs, "All requested automator tabs loaded");
  assert.equal(ws.Outgoings.getNote(20, 28), noteText, "Outgoings contractor note preserved without blueprint load");
});

test("F5.14: computeExpenseTransactionBreakdownEdits_ clears stale forecast formulas on finalized P&L expense cells while protecting rows 225-226 and untouched formulas", async () => {
  const outVals = Array.from({ length: 310 }, () => new Array(50).fill(""));
  const outForms = Array.from({ length: 310 }, () => new Array(50).fill(""));

  // Populate FY2 headers (cols 21..32 = Apr 2026..Mar 2027); Oct 2026 = col 27, Nov 2026 = col 28
  for (let i = 0; i < 12; i++) {
    outVals[0][21 + i] = new Date(2026, 3 + i, 1);
  }

  outVals[123][0] = "Other expenses"; // row 124 -> dataStartRow = 126 (r0 = 125)
  outVals[125][0] = "Advertising & Marketing"; // row 126 (r0 = 125)
  outVals[125][28] = 500;

  // 1. Forecast formula overwritten by P&L actual (Consulting: 1120 / "=1120" -> 1030)
  outVals[133][0] = "Consulting"; // row 134 (r0 = 133)
  outVals[133][28] = 1120;
  outForms[133][28] = "=1120";
  // Prior finalized month outside P&L window (Oct 2026 = col 27) must remain untouched
  outVals[133][27] = 999;
  outForms[133][27] = "=999";

  // 2. Self-healing split-brain cell (Sundry expenses: value already matches P&L 284.96, stale formula "=500+800")
  outVals[134][0] = "Sundry expenses"; // row 135 (r0 = 134)
  outVals[134][28] = 284.96;
  outForms[134][28] = "=500+800";

  // 3. Untouched non-category formula inside the slice (blank Col A row 136 with manual formula)
  outVals[135][0] = ""; // row 136 (r0 = 135)
  outVals[135][28] = 275;
  outForms[135][28] = "=3300/12";

  // 4. Protected system rows 225-226 inside the slice (depreciationTargetRow at 227 -> slice covers 126..226)
  outVals[224][0] = "Recharged expenses (forecast)"; // row 225 (r0 = 224)
  outVals[224][28] = 0;
  outForms[224][28] = "=IF(1=1,0,0)";
  outVals[225][0] = "Recharged expenses recovery"; // row 226 (r0 = 225)
  outVals[225][28] = -100;
  outForms[225][28] = "=-100";

  outVals[226][0] = "Depreciation Expense"; // row 227 (r0 = 226)
  outVals[227][0] = "Total other expenses"; // row 228 (r0 = 227)

  // PLComp grid covering only Nov 2026 (col 5 = Nov 2026)
  const plCompGrid = Array.from({ length: 120 }, () => new Array(15).fill(""));
  plCompGrid[0][5] = new Date(2026, 10, 1); // Nov 2026
  plCompGrid[86][5] = true;
  plCompGrid[89][4] = "Advertising & Marketing";
  plCompGrid[89][5] = 500;
  plCompGrid[90][4] = "Consulting";
  plCompGrid[90][5] = 1030;
  plCompGrid[91][4] = "Sundry expenses";
  plCompGrid[91][5] = 284.96;

  // Finalized recon tabs for Oct 2026 (2610) & Nov 2026 (2611)
  const makeReconDone = () => {
    const t = Array.from({ length: 20 }, () => new Array(106).fill(""));
    t[1][95] = true; // CR2 = true
    return t;
  };

  const res = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues: outVals,
    outgoingsFormulas: outForms,
    plCompGrid,
    reconTabsMap: { "2610": makeReconDone(), "2611": makeReconDone() },
    nowDate: new Date(2026, 11, 3),
    allowQuarantine: false,
  });

  assert.equal(res.success, true);
  assert.equal(res.nextOutgoingsValues[133][28], 1030, "Consulting value updated to P&L actual 1030");
  assert.equal(res.nextOutgoingsValues[134][28], 284.96, "Sundry expenses value remains 284.96");
  assert.equal(res.nextOutgoingsValues[133][27], 999, "Oct 2026 outside P&L window untouched");

  const novColChange = res.changedMonthColumns.find((m) => m.monthKey === "2026-11");
  assert.ok(novColChange, "Nov 2026 month change emitted");
  assert.equal(novColChange.categoriesDirty, true, "categoriesDirty is true");
  assert.equal(novColChange.categoryRangeStartRow, 126);
  assert.equal(novColChange.categoryRangeEndRow, 226);

  const sliceAtRow = (row1) => novColChange.categorySlice[row1 - novColChange.categoryRangeStartRow][0];
  assert.equal(sliceAtRow(134), 1030, "Stale forecast formula =1120 cleared in categorySlice when overwritten by P&L actual");
  assert.equal(sliceAtRow(135), 284.96, "Split-brain stale formula =500+800 self-healed in categorySlice even when value already matched");
  assert.equal(sliceAtRow(136), "=3300/12", "Non-category formula inside slice preserved");
  assert.equal(sliceAtRow(225), "=IF(1=1,0,0)", "System row 225 formula protected");
  assert.equal(sliceAtRow(226), "=-100", "System row 226 formula protected");
  assert.equal(outForms[133][27], "=999", "Outgoings formula outside P&L window untouched");
});
