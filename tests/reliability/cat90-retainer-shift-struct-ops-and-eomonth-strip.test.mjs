import test from "node:test";
import assert from "node:assert/strict";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

resetOfflineHarness();

const {
  rewriteSheetFormulaForRowAndSlotShift,
  repackClientBridgeLayoutMap,
} = await import("../../services/phase8BridgeLayoutService.js");
const {
  isOverridableInvoiceEomonthDateFormula_,
  isCellAllowedForOutboundBridgeWrite,
  computeThreeWayTabMerge,
} = await import("../../services/clientSheetBridgeService.js");
const { invalidateSheetContextCache, resolveSupabaseSheetContext } = await import("../../services/masterEngineCore.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineService.js");

test("Cat90.1: rewriteSheetFormulaForRowAndSlotShift shifts within-job previous-row EOMONTH formulas cleanly when block shifts", () => {
  // Moving job block [1624..1645] down by +1 row (row 1626 -> 1627):
  // both same-row (1626 -> 1627) and previous-row within-job (1625 -> 1626) must shift by +1.
  const shiftedPrev = rewriteSheetFormulaForRowAndSlotShift("=eomonth(AR1625,0)+12", {
    oldRow1: 1626,
    newRow1: 1627,
    oldBlockStartRow1: 1624,
    oldBlockEndRow1: 1645,
    blockRowDelta: 1,
  });
  assert.equal(shiftedPrev, "=eomonth(AR1626,0)+12");

  const shiftedSelf = rewriteSheetFormulaForRowAndSlotShift("=AG1626/2", {
    oldRow1: 1626,
    newRow1: 1627,
    oldBlockStartRow1: 1624,
    oldBlockEndRow1: 1645,
    blockRowDelta: 1,
  });
  assert.equal(shiftedSelf, "=AG1627/2");

  // Cross-tab refs, $-anchored rows, and outside-block row refs stay untouched.
  const crossAndAnchored = rewriteSheetFormulaForRowAndSlotShift("=eomonth(AR$1625,0)+KeyInfo!D1625+AR100", {
    oldRow1: 1626,
    newRow1: 1627,
    oldBlockStartRow1: 1624,
    oldBlockEndRow1: 1645,
    blockRowDelta: 1,
  });
  assert.equal(crossAndAnchored, "=eomonth(AR$1625,0)+KeyInfo!D1625+AR100");

  // Within-job slot compaction (block stayed in place, blockRowDelta: 0): only oldRow1 -> newRow1 shifts.
  const compactOnly = rewriteSheetFormulaForRowAndSlotShift("=eomonth(AR1625,0)+12", {
    oldRow1: 1627,
    newRow1: 1626,
    oldBlockStartRow1: 1624,
    oldBlockEndRow1: 1645,
    blockRowDelta: 0,
  });
  assert.equal(compactOnly, "=eomonth(AR1625,0)+12");
});

test("Cat90.2: repackClientBridgeLayoutMap uniformly shifts subsequent jobs, preserves blank spacers, and stages insertDimension ops", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ clientName: "Cat90 Bridge Tenant" });
  fixture.tables.clients[0].client_sheet_id = "1Cat90LiveGoogleSheetId000000000000000000";
  fixture.tables.clients[0].metadata = {
    ...(fixture.tables.clients[0].metadata || {}),
    sheet_bridge_mode: "live",
  };

  const retJobId = makeSyntheticUuid(9010);
  const jobAfter1Id = makeSyntheticUuid(9013);
  const jobAfter2Id = makeSyntheticUuid(9015);
  const seriesId = makeSyntheticUuid(9090);

  fixture.tables.pulse_retainer_series = [
    {
      id: seriesId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      series_type: "fixed",
      series_key: "fr::r10::ret::monthly",
      customer_name: "Retainer Client",
      series_name: "Monthly Retainer",
      vat_applicable: "Yes",
      base_revenue: 1000,
      base_direct_costs: 0,
      billing_interval_months: 1,
      invoice_send_day: 28,
      start_date: "1-Oct-26",
      end_date: "31-Dec-50",
      no_end_date: true,
      metadata: {},
    },
  ];

  fixture.tables.pulse_jobs = [
    {
      id: retJobId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      retainer_series_id: seriesId,
      sort_order: 1,
      sheet_row_num: 10,
      sheet_child_row_count: 4, // Expanded from pinned child_row_count=2 -> 4 (needs rows 10..14)
      customer_name: "Retainer Client",
      job_name: "Monthly Retainer",
      vat_applicable: "Yes",
      job_type: "Retainer",
      uneven_split: "Fixed schedule",
      revenue: 1000,
      direct_costs: 0,
      recharged_expenses: 0,
      start_date: "1-Oct-26",
      end_date: "31-Dec-50",
      no_end_date: true,
      likelihood_pct: 1,
      is_job_costing: false,
      raw_scalars: {},
      custom_formulas: {},
      field_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
      semantic_formulas: {},
    },
    {
      id: jobAfter1Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      sort_order: 2,
      sheet_row_num: 13,
      sheet_child_row_count: 0,
      customer_name: "Client After 1",
      job_name: "Project 1",
      vat_applicable: "Yes",
      job_type: "Project",
      revenue: 500,
      direct_costs: 0,
      recharged_expenses: 0,
      start_date: "1-Nov-26",
      end_date: "30-Nov-26",
      no_end_date: false,
      likelihood_pct: 1,
      is_job_costing: false,
      raw_scalars: {},
      custom_formulas: {},
      field_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
      semantic_formulas: {},
    },
    // Intentionally leave sheet_row_num 14 as a blank spacer row before row 15.
    {
      id: jobAfter2Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      sort_order: 3,
      sheet_row_num: 15,
      sheet_child_row_count: 0,
      customer_name: "Client After 2",
      job_name: "Project 2",
      vat_applicable: "Yes",
      job_type: "Project",
      revenue: 750,
      direct_costs: 0,
      recharged_expenses: 0,
      start_date: "1-Dec-26",
      end_date: "31-Dec-26",
      no_end_date: false,
      likelihood_pct: 1,
      is_job_costing: false,
      raw_scalars: {},
      custom_formulas: {},
      field_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
      semantic_formulas: {},
    },
  ];

  fixture.tables.pulse_retainer_periods = [0, 1, 2, 3].map((pIdx) => ({
    id: makeSyntheticUuid(9100 + pIdx),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    job_id: retJobId,
    retainer_series_id: seriesId,
    tab_type: "confirmed",
    period_index: pIdx,
    period_ym: `2026-${String(10 + pIdx).padStart(2, "0")}`,
    customer_name: "Retainer Client",
    job_name: "Monthly Retainer",
    vat_applicable: "Yes",
    revenue: 0,
    direct_costs: 0,
    metadata: { sourceRowOffset: pIdx + 1 },
  }));

  fixture.tables.pulse_job_invoices = [
    ...[0, 1, 2, 3].map((pIdx) => ({
      id: makeSyntheticUuid(9200 + pIdx),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: retJobId,
      retainer_period_id: fixture.tables.pulse_retainer_periods[pIdx].id,
      row_offset: pIdx + 1,
      slot_index: 0,
      slot_order: pIdx,
      amount: 1000,
      invoice_ref: "",
      send_date: `28-${["Oct", "Nov", "Dec", "Jan"][pIdx]}-${pIdx === 3 ? "27" : "26"}`,
      days_to_pay: 30,
      status: "Planned",
      of_which_recharged: 0,
      cost_month: "",
      is_placeholder: true,
      raw_cells: [1000, "", `28-${["Oct", "Nov", "Dec", "Jan"][pIdx]}-${pIdx === 3 ? "27" : "26"}`, 30, "Planned", 0, ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
      semantic_formulas: {},
    })),
    {
      id: makeSyntheticUuid(9213),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: jobAfter1Id,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 500,
      invoice_ref: "INV-13",
      send_date: "1-Nov-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      is_placeholder: false,
      raw_cells: [500, "INV-13", "1-Nov-26", 30, "Sent", 0, ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
      semantic_formulas: {},
    },
    {
      id: makeSyntheticUuid(9215),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: jobAfter2Id,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 750,
      invoice_ref: "INV-15",
      send_date: "1-Dec-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      is_placeholder: false,
      raw_cells: [750, "INV-15", "1-Dec-26", 30, "Sent", 0, ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
      semantic_formulas: {},
    },
  ];
  fixture.tables.pulse_job_expenses = [];
  fixture.tables.pulse_sheet_bridge_layout_map = [
    {
      id: makeSyntheticUuid(9310),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_name: "Confirmed",
      entity_type: "job",
      entity_id: retJobId,
      parent_entity_id: null,
      sheet_row_num: 10,
      child_row_count: 2,
      row_offset: 0,
      slot_index: null,
      sheet_cell_formulas: {},
      sheet_cell_notes: {},
      needs_repack: false,
      layout_metadata: {},
    },
    {
      id: makeSyntheticUuid(9313),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_name: "Confirmed",
      entity_type: "job",
      entity_id: jobAfter1Id,
      parent_entity_id: null,
      sheet_row_num: 13,
      child_row_count: 0,
      row_offset: 0,
      slot_index: null,
      sheet_cell_formulas: {},
      sheet_cell_notes: {},
      needs_repack: false,
      layout_metadata: {},
    },
    {
      id: makeSyntheticUuid(9315),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_name: "Confirmed",
      entity_type: "job",
      entity_id: jobAfter2Id,
      parent_entity_id: null,
      sheet_row_num: 15,
      child_row_count: 0,
      row_offset: 0,
      slot_index: null,
      sheet_cell_formulas: {},
      sheet_cell_notes: {},
      needs_repack: false,
      layout_metadata: {},
    },
  ];
  fixture.tables.pulse_sheet_bridge_baselines = [];

  const { supabase } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  invalidateSheetContextCache(fixture.clientName);
  invalidateMasterEngineCache(fixture.clientName, "client");

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const res = await repackClientBridgeLayoutMap(ctx, {
    tabNames: ["Confirmed"],
    recompute: false,
    autoRecordInsertOps: true,
  });
  assert.equal(res.success, true);

  const jobsAfter = supabase.__getRows("pulse_jobs");
  const jAfter1 = jobsAfter.find((j) => j.id === jobAfter1Id);
  const jAfter2 = jobsAfter.find((j) => j.id === jobAfter2Id);
  assert.equal(jAfter1.sheet_row_num, 15, "Row 13 job should shift uniformly by +2 to Row 15");
  assert.equal(jAfter2.sheet_row_num, 17, "Row 15 job should shift uniformly by +2 to Row 17 (preserving Row 16 blank spacer)");

  const baselines = supabase.__getRows("pulse_sheet_bridge_baselines");
  const pendingOps = baselines[0]?.tabs?.__pending_structural_ops || [];
  assert.ok(pendingOps.length >= 1, "Expected moveDimension structural op to be recorded in durable baseline");
  assert.equal(pendingOps.some((op) => op.tabName === "Confirmed" && op.req?.insertDimension), false, "Must never stage mid-sheet insertDimension on Confirmed");
  const moveOp = pendingOps.find((op) => op.tabName === "Confirmed" && op.req?.moveDimension);
  assert.ok(moveOp, "Expected Confirmed moveDimension op");
  assert.deepEqual(moveOp.req.moveDimension, {
    source: { sheetId: 1, dimension: "ROWS", startIndex: 4999, endIndex: 5001 },
    destinationIndex: 12,
  });
});

test("Cat90.3: Sheet Bridge allows replacing EOMONTH invoice send_date formulas with static dates and materializes new ones", () => {
  assert.equal(isOverridableInvoiceEomonthDateFormula_("Confirmed", 43, "=eomonth(AR1625,0)+12"), true);
  assert.equal(isOverridableInvoiceEomonthDateFormula_("Confirmed", 50, "=EOMONTH(AY1625, 0) + 1"), true);
  assert.equal(isOverridableInvoiceEomonthDateFormula_("Pipeline", 57, "=eomonth(BF12,0)+1"), true);
  assert.equal(isOverridableInvoiceEomonthDateFormula_("Confirmed", 41, "=eomonth(AR1625,0)+12"), false);
  assert.equal(isOverridableInvoiceEomonthDateFormula_("Confirmed", 43, "=$AG12/2"), false);
  assert.equal(isOverridableInvoiceEomonthDateFormula_("Outgoings", 43, "=eomonth(AR1625,0)+12"), false);

  assert.equal(
    isCellAllowedForOutboundBridgeWrite("Confirmed", 10, 43, "=eomonth(AR10,0)+12", "12-Dec-26", {}),
    true
  );
  assert.equal(
    isCellAllowedForOutboundBridgeWrite("Confirmed", 10, 41, "=$AG10/2", 500, {}),
    false
  );

  // Header row (58 cols wide) + sample data row (index 5 = row 6)
  const makeRow = () => Array(58).fill("");
  const header = makeRow();
  header[0] = "Client";
  header[1] = "Job";
  header[43] = "Send date";
  const r5 = makeRow();
  r5[0] = "Five Create LTD";
  r5[1] = "Metmo retainer/Ongoing";
  r5[43] = "12-Dec-26";

  // 1) Matching static date on Supabase vs EOMONTH formula in Sheet -> outbound overwrites formula, 0 protected, 0 inbound
  const base1 = [header, makeRow(), makeRow(), makeRow(), makeRow(), [...r5]];
  const sheetVal1 = [header, makeRow(), makeRow(), makeRow(), makeRow(), [...r5]];
  const sheetForm1 = [header, makeRow(), makeRow(), makeRow(), makeRow(), [...r5]];
  sheetForm1[5][43] = "=eomonth(AR5,0)+12";
  const supaVal1 = [header, makeRow(), makeRow(), makeRow(), makeRow(), [...r5]];
  const supaForm1 = [header, makeRow(), makeRow(), makeRow(), makeRow(), [...r5]];

  const mergeSameDate = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: base1,
    sheetValues: sheetVal1,
    sheetFormulas: sheetForm1,
    supaValues: supaVal1,
    supaFormulas: supaForm1,
    directRelationalProjection: true,
  });
  assert.equal(mergeSameDate.inboundCellChanges.length, 0);
  assert.equal(mergeSameDate.formulaCellsProtectedCount, 0);
  assert.equal(mergeSameDate.outboundCellChanges.length, 1);
  assert.deepEqual(
    { col0: mergeSameDate.outboundCellChanges[0].col0, to: mergeSameDate.outboundCellChanges[0].to, isFormula: mergeSameDate.outboundCellChanges[0].isFormula },
    { col0: 43, to: "12-Dec-26", isFormula: false }
  );

  // 2) Drifted EOMONTH formula in Sheet (evaluated "12-Nov-26") vs repaired Supabase date ("12-Jan-27") -> outbound wins
  const base2 = [header, makeRow(), makeRow(), makeRow(), makeRow(), [...r5]];
  base2[5][43] = "12-Nov-26";
  const sheetVal2 = [header, makeRow(), makeRow(), makeRow(), makeRow(), [...r5]];
  sheetVal2[5][43] = "12-Nov-26";
  const sheetForm2 = [header, makeRow(), makeRow(), makeRow(), makeRow(), [...r5]];
  sheetForm2[5][43] = "=eomonth(AR4,0)+12";
  const supaVal2 = [header, makeRow(), makeRow(), makeRow(), makeRow(), [...r5]];
  supaVal2[5][43] = "12-Jan-27";
  const supaForm2 = [header, makeRow(), makeRow(), makeRow(), makeRow(), [...r5]];
  supaForm2[5][43] = "12-Jan-27";

  const mergeDrifted = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: base2,
    sheetValues: sheetVal2,
    sheetFormulas: sheetForm2,
    supaValues: supaVal2,
    supaFormulas: supaForm2,
    directRelationalProjection: true,
  });
  assert.equal(mergeDrifted.inboundCellChanges.length, 0);
  assert.equal(mergeDrifted.formulaCellsProtectedCount, 0);
  assert.equal(mergeDrifted.outboundCellChanges.length, 1);
  assert.equal(mergeDrifted.outboundCellChanges[0].to, "12-Jan-27");
  assert.equal(mergeDrifted.outboundCellChanges[0].isFormula, false);

  // 3) Human enters a new EOMONTH formula into a blank Sheet cell -> inbound pulls evaluated date & never stores formula
  const base3 = [header, makeRow(), makeRow(), makeRow(), makeRow(), [...r5]];
  base3[5][43] = "";
  const sheetVal3 = [header, makeRow(), makeRow(), makeRow(), makeRow(), [...r5]];
  sheetVal3[5][43] = "1-Feb-27";
  const sheetForm3 = [header, makeRow(), makeRow(), makeRow(), makeRow(), [...r5]];
  sheetForm3[5][43] = "=eomonth(AR5,0)+1";
  const supaVal3 = [header, makeRow(), makeRow(), makeRow(), makeRow(), [...r5]];
  supaVal3[5][43] = "";
  const supaForm3 = [header, makeRow(), makeRow(), makeRow(), makeRow(), [...r5]];
  supaForm3[5][43] = "";

  const mergeNewHumanEom = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: base3,
    sheetValues: sheetVal3,
    sheetFormulas: sheetForm3,
    supaValues: supaVal3,
    supaFormulas: supaForm3,
    directRelationalProjection: true,
  });
  assert.equal(mergeNewHumanEom.inboundCellChanges.length, 1);
  assert.equal(mergeNewHumanEom.mergedFormulas[5][43], "1-Feb-27");
});
