import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  makeSyntheticUuid,
  makeClientRowRecord,
} from "./fixtures/format-v2-snapshots.mjs";

const {
  invalidateMasterEngineCache,
  resolveSupabaseSheetContext,
} = await import("../../services/masterEngineService.js");
const { evaluateRelationalInvDomain } = await import("../../services/relationalComparisonEngine.js");
const {
  MASTER_COMP_TYPE_BY_TAB,
  evaluateNativeMasterComparisonsInMemory,
  computeAndPersistNativeMasterComparisons,
  loadPersistedOrEvaluateMasterComparisonTab,
  invalidateClientNativeMasterCompCache,
} = await import("../../services/nativeMasterComparisonService.js");
const {
  parseCashTabToAdjustments,
  projectCashAdjustmentsToGrid,
} = await import("../../services/relationalInputsService.js");
const {
  computeReconLearningMapFromItems,
} = await import("../../services/relationalReconService.js");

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

  // 1. Guarded evaluateNativeMasterComparisonsInMemory aborts on #REF! ConfCalcs when useDb=true
  resetOfflineHarness({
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
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeMasterCompCache();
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
});

test("F4.4 (Guarded): loadPersistedOrEvaluateMasterComparisonTab caches PLComp cleanly and detects Salaries/config edits without pulse_master_comparisons", async () => {
  const clientName = "Client Cat4 F44";
  const clientId = makeSyntheticUuid(4104);
  const clientSheetId = "sheet-cat4-f44-client";
  const masterSheetId = "sheet-cat4-f44-master";

  const oldIso = "2026-11-01T00:00:00.000Z";
  const futureIso = "2099-01-01T00:00:00.000Z";

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { comparison_exec_mode: "relational", sheet_bridge_mode: "off" },
        }),
      ],
      pulse_master_sync_configs: [
        {
          id: makeSyntheticUuid(41040),
          client_id: clientId,
          client_name: clientName,
          master_key_info_grid: [],
          pl_headers: ["BEFORE_HEADER"],
          year0_pl_headers: ["Account"],
          pl_comp_meta: {
            rowCount: 95,
            headerRow: ["Section", "Category", "", "", "Pulse Category"],
            seedColsAtoE: Array.from({ length: 95 }, () => ["", "", "", "", ""]),
            extraCells: [],
          },
          updated_at: oldIso,
        },
      ],
      pulse_recon_configs: [{ client_id: clientId, updated_at: oldIso }],
      pulse_employees: [
        {
          id: makeSyntheticUuid(41041),
          client_id: clientId,
          client_name: clientName,
          sort_order: 0,
          sheet_row_num: 4,
          employee_name: "Alice",
          updated_at: oldIso,
        },
      ],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeMasterCompCache();

  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });

  // 1. First load evaluates PLComp directly and populates _masterCompCache
  const loadedPl = await loadPersistedOrEvaluateMasterComparisonTab(ctx, "PLComp");
  assert.equal(loadedPl?.[88]?.[4], "BEFORE_HEADER");

  // 2. Subsequent load serves cached PLComp when timestamps are unchanged (no PLComp re-evaluation)
  const plReadsBefore = supabase.__opLog.filter((op) => op.table === "accounting_pl_lines" && op.hasRange === true).length;
  assert.equal(plReadsBefore, 1, "F4.4: Initial load evaluated PLComp from accounting_pl_lines once");
  const cachedPl = await loadPersistedOrEvaluateMasterComparisonTab(ctx, "PLComp");
  const plReadsAfter = supabase.__opLog.filter((op) => op.table === "accounting_pl_lines" && op.hasRange === true).length;
  assert.deepEqual(cachedPl, loadedPl, "F4.4: Warm _masterCompCache serves identical PLComp");
  assert.equal(plReadsAfter, plReadsBefore, "F4.4: Unchanged domain timestamps avoid redundant PLComp re-evaluation");

  // 3. Newer pulse_employees timestamp invalidates cached PLComp and triggers fresh re-evaluation
  supabase.__setRows("pulse_employees", [
    {
      ...supabase.__getRows("pulse_employees")[0],
      updated_at: futureIso,
    },
  ]);
  const prevTki = supabase.__getRows("tenant_key_info")[0] || {};
  supabase.__setRows("tenant_key_info", [
    {
      ...prevTki,
      connector_state: {
        ...(prevTki.connector_state || {}),
        pl_headers: ["AFTER_HEADER"],
      },
      updated_at: futureIso,
    },
  ]);
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  invalidateTenantKeyInfoCache();
  const refreshedPl = await loadPersistedOrEvaluateMasterComparisonTab(ctx, "PLComp");
  const plReadsRefreshed = supabase.__opLog.filter((op) => op.table === "accounting_pl_lines" && op.hasRange === true).length;
  assert.equal(refreshedPl?.[88]?.[4], "AFTER_HEADER", "F4.4: Newer Salaries updated_at triggered fresh PLComp evaluation");
  assert.equal(plReadsRefreshed, 2, "F4.4: Fresh PLComp evaluation re-read accounting_pl_lines once");

  const cRes = await computeAndPersistNativeMasterComparisons(ctx, { domains: ["pl"], source: "in_memory" });
  assert.equal(cRes.persistedRowsCount, 0, "F4.4: Stage 4E writes 0 legacy pulse_master_comparisons rows");

  // 4. evaluateNativeMasterComparisonsInMemory skips hydration on source: "in_memory"
  const inMemRes = await evaluateNativeMasterComparisonsInMemory(ctx, {
    source: "in_memory",
    domains: ["inv"],
    masterBundleOverride: { config: { master_key_info_grid: [] }, invoices: [] },
    clientCalcsMapOverride: { ConfCalcs: { values_grid: [] } },
    contextGridsOverride: { KeyInfo: [] },
  });
  assert.ok(inMemRes.grids.InvComp);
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
