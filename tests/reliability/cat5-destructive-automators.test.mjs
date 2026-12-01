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
const { invalidateMasterEngineCache, resolveSupabaseSheetContext } = await import(
  "../../services/masterEngineService.js"
);
const { invalidateClientNativeCalcCache } = await import("../../services/nativeClientCalcService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientRelationalReconCache } = await import("../../services/relationalReconService.js");
const {
  evaluateAuditAllOutgoingsGaps_,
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
        sleepImpl: async () => {},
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
        sleepImpl: async () => {},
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
    sleepImpl: async () => {},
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
    sleepImpl: async () => {},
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
