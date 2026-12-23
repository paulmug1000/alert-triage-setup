import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import "./helpers/offline-harness.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const { computeFyCalendar, upsertTenantKeyInfo } = await import("../../services/tenantKeyInfoService.js");
const { loadPureRelationalInputs, runPureRelationalCalculation } = await import(
  "../../services/calcEngine/pureRelationalCalcEngine.js"
);
const {
  shiftSheetMonthlyFormulaForWindow,
  reprojectTenantBridgeInputsForCalendarChange,
  previewReanchorClientFinancialYear,
  executeReanchorClientFinancialYear,
} = await import("../../services/sheetBridge/sheetBridgeWindowService.js");
const { projectRelationalTabsForBridge } = await import("../../services/sheetBridge/sheetBridgeProjector.js");
const { parseCliArgs } = await import("../../scripts/roll-client-sheet-window.mjs");
const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");

test("Cat106.1: shiftSheetMonthlyFormulaForWindow supports ±12m and non-12m deltaMonths across 3-band, Cash, and Salaries", () => {
  // Cash +3 months: col 4 ('E') -> col 1 ('B'); col 2 ('C') -> out of window
  const cash3 = shiftSheetMonthlyFormulaForWindow("=E15+C15+100", "Cash", { deltaMonths: 3 });
  assert.equal(cash3.inWindow, false);
  assert.ok(cash3.shiftedFormula.startsWith("=B15+C15"));

  const cash3In = shiftSheetMonthlyFormulaForWindow("=E15+$F$4", "Cash", { deltaMonths: 3 });
  assert.equal(cash3In.inWindow, true);
  assert.equal(cash3In.shiftedFormula, "=B15+$C$4");

  // 3-band Outgoings +3 months: col 21 ('V', FY2 M0 = mIdx 12) -> mIdx 9 = col 15 ('P', jumping spacer/total cols 18..20)
  const out3 = shiftSheetMonthlyFormulaForWindow("=V126*1.1", "Outgoings", { deltaMonths: 3 });
  assert.equal(out3.inWindow, true);
  assert.equal(out3.shiftedFormula, "=P126*1.1");

  // Round-trip -3 months: col 15 ('P') -> col 21 ('V')
  const outBack = shiftSheetMonthlyFormulaForWindow(out3.shiftedFormula, "Outgoings", { deltaMonths: -3 });
  assert.equal(outBack.inWindow, true);
  assert.equal(outBack.shiftedFormula, "=V126*1.1");

  // 3-band FY Total column ref emits clear warning on non-12m shift
  const fyTotWarn = shiftSheetMonthlyFormulaForWindow("=T126*0.1", "Outgoings", { deltaMonths: 3 });
  assert.equal(fyTotWarn.inWindow, false);
  assert.ok(fyTotWarn.warnings.some((w) => w.includes("FY boundary")));

  // Salaries +3 months: M3 block col 11 + 3*7 = 32 ('AG', er_nic +2 = 34 'AI') -> M0 block col 11 ('L', er_nic +2 = 13 'N')
  const sal3 = shiftSheetMonthlyFormulaForWindow("=AG4+AI4", "Salaries", { deltaMonths: 3 });
  assert.equal(sal3.inWindow, true);
  assert.equal(sal3.shiftedFormula, "=L4+N4");

  // Cash Calcs!$<col>$<row> row-indexed monthly refs (+12m shifts $AB$16 -> $AB$4; $AB$5 -> out of window)
  const calcsIn = shiftSheetMonthlyFormulaForWindow("=-Calcs!$AB$16", "Cash", { deltaMonths: 12 });
  assert.equal(calcsIn.inWindow, true);
  assert.equal(calcsIn.shiftedFormula, "=-Calcs!$AB$4");

  const calcsOut = shiftSheetMonthlyFormulaForWindow("=-Calcs!$AB$5", "Cash", { deltaMonths: 12 });
  assert.equal(calcsOut.inWindow, false);
});

test("Cat106.2: Multi-step Bridge window rollover (+1y -> +2y -> -1y -> 0) preserves all notes, templates, Per-FY Budget & Salaries 7-subcols", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const cid = fixture.clientId;
  const cname = fixture.clientName;

  // Seed rich notes, arithmetic formulas, coordinate formulas, canonical templates & Per-FY Budget items
  fixture.tables.tenant_key_info[0].fy_start_date = "2025-04-01";
  fixture.tables.tenant_key_info[0].sheet_fy_start_date = "2025-04-01";
  fixture.tables.tenant_key_info[0].fy_count = 6;

  fixture.tables.pulse_employees = [
    {
      id: makeSyntheticUuid(910601),
      client_id: cid,
      client_name: cname,
      sort_order: 0,
      sheet_row_num: 4,
      employee_name: "Alice Smith",
      role_title: "Director",
      fte_salary: 60000,
      fte: 1,
      start_date: "2025-04-01",
      end_date: "",
      delivery_pct: 0.5,
      student_loan_plan: "",
      pension_pct: "3%",
      monthly_overrides: { "11": 5000, "95": 5200, "97": 610 },
      monthly_ym_overrides: { "2025-04:salary": 5000, "2026-04:salary": 5200, "2026-04:er_nic": 610 },
      monthly_forecasts: {},
      monthly_effective: {},
      raw_scalars: { 0: "Alice Smith", 1: "Director", 2: 60000, 3: 1, 4: "2025-04-01", 5: "", 6: 0.5, 8: "3%" },
      custom_formulas: { "95": "=CR4*1", "97": "=500+110" },
      cell_notes: { "0": "Emp scalar note", "11": "Leave Apr25 salary note", "95": "Apr26 salary note", "97": "Apr26 er_nic note" },
      field_formulas: {},
      field_notes: {},
    },
  ];

  const out111Cf = {};
  for (const c of [6, 7, 21, 36]) out111Cf[String(c)] = `=if($A$112=0,"",100)`;
  fixture.tables.pulse_outgoing_items = [
    {
      id: makeSyntheticUuid(910602),
      client_id: cid,
      client_name: cname,
      section: "making_up_cos",
      sort_order: 111,
      sheet_row_num: 111,
      name: "Making up CoS to 50%",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Next",
      delivery_pct: 1,
      is_system_row: true,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: {},
      custom_formulas: out111Cf,
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(910603),
      client_id: cid,
      client_name: cname,
      section: "expense",
      sort_order: 126,
      sheet_row_num: 126,
      name: "Cloud Hosting",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      is_system_row: false,
      monthly_amounts: { "6": 400, "21": 550 },
      monthly_ym_amounts: { "2025-04": 400, "2026-04": 550, "2028-04": 700 },
      fy_totals: {},
      raw_scalars: { 0: "Cloud Hosting", 1: "Yes", 2: "Curr", 3: "Curr", 4: 0 },
      custom_formulas: { "6": "=300+100", "21": "=W126*1.1" },
      cell_notes: { "0": "Outg scalar note", "6": "Apr25 out note", "21": "Apr26 out note" },
      field_formulas: {},
      field_notes: { "ym:2028-04": "Apr28 future out note" },
    },
  ];

  fixture.tables.pulse_contractor_entries = [
    {
      id: makeSyntheticUuid(910604),
      client_id: cid,
      client_name: cname,
      outgoing_item_id: null,
      sheet_row_num: 13,
      sheet_col_idx: 6,
      period_ym: "2025-04",
      fy_index: 0,
      month_index: 0,
      block_order: 0,
      entry_type: "app_bill",
      external_app_id: "APP-LEAVE-1",
      amount: 1000,
      raw_block: "Leave block\n{App ID: APP-LEAVE-1}\n{Amt: 1000}",
    },
    {
      id: makeSyntheticUuid(910605),
      client_id: cid,
      client_name: cname,
      outgoing_item_id: null,
      sheet_row_num: 13,
      sheet_col_idx: 21,
      period_ym: "2026-04",
      fy_index: 1,
      month_index: 0,
      block_order: 0,
      entry_type: "app_bill",
      external_app_id: "APP-STAY-1",
      amount: 2000,
      raw_block: "Stay block\n{App ID: APP-STAY-1}\n{Amt: 2000}",
    },
  ];

  // Per-FY Budget items across FY1 (2025-04), FY2 (2026-04), FY3 (2027-04), FY4 (2028-04) + Making up CoS (142)
  fixture.tables.pulse_budget_items = [
    {
      id: makeSyntheticUuid(910606),
      client_id: cid,
      client_name: cname,
      section: "making_up_cos",
      sort_order: 142,
      sheet_row_num: 142,
      fy_start_ym: null,
      name: "Making up CoS",
      equiv_salary: 0,
      start_date: "",
      end_date: "",
      delivery_pct: 1,
      making_up_cos_pct: 0.5,
      monthly_values: {},
      monthly_ym_values: {},
      fy_totals: {},
      raw_scalars: { 0: "Making up CoS", 1: 0.5, 4: 1 },
      custom_formulas: { "6": '=if(KeyInfo!$B$15="Income",0,0)', "21": '=if(KeyInfo!$B$15="Income",0,0)' },
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(910607),
      client_id: cid,
      client_name: cname,
      section: "expense",
      sort_order: 149,
      sheet_row_num: 149,
      fy_start_ym: "2025-04",
      name: "Software FY1",
      equiv_salary: 0,
      start_date: "",
      end_date: "",
      delivery_pct: 0,
      making_up_cos_pct: 0,
      monthly_values: { "6": 250 },
      monthly_ym_values: { "2025-04": 250 },
      fy_totals: {},
      raw_scalars: { 0: "Software FY1", 4: 0 },
      custom_formulas: {},
      cell_notes: { "0": "Bud FY1 name note", "6": "Bud Apr25 note" },
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(910608),
      client_id: cid,
      client_name: cname,
      section: "expense",
      sort_order: 149,
      sheet_row_num: 149,
      fy_start_ym: "2026-04",
      name: "Software FY2",
      equiv_salary: 0,
      start_date: "",
      end_date: "",
      delivery_pct: 0,
      making_up_cos_pct: 0,
      monthly_values: { "21": 350 },
      monthly_ym_values: { "2026-04": 350 },
      fy_totals: {},
      raw_scalars: { 0: "Software FY2", 4: 0 },
      custom_formulas: { "21": "=W149*2" },
      cell_notes: { "20": "Bud FY2 col U name note", "21": "Bud Apr26 note" },
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(910609),
      client_id: cid,
      client_name: cname,
      section: "expense",
      sort_order: 149,
      sheet_row_num: 149,
      fy_start_ym: "2028-04",
      name: "Software FY4",
      equiv_salary: 0,
      start_date: "",
      end_date: "",
      delivery_pct: 0,
      making_up_cos_pct: 0,
      monthly_values: {},
      monthly_ym_values: { "2028-04": 450 },
      fy_totals: {},
      raw_scalars: { 0: "Software FY4", 4: 0 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: { name: "Bud FY4 name note", "ym:2028-04": "Bud Apr28 note" },
    },
  ];

  fixture.tables.pulse_nb_to_find = [
    {
      id: makeSyntheticUuid(910610),
      client_id: cid,
      client_name: cname,
      use_targets: "Yes",
      use_budget_for_targets: "No",
      direct_costs_pct: 0.25,
      manual_revenue_targets: { "6": 10000, "21": 15000 },
      manual_direct_costs: {},
      total_income_targets: {},
      budget_targets: {},
      dc_calc_row: {},
      use_nb_flags: {},
      ym_manual_revenue_targets: { "2025-04": 10000, "2026-04": 15000 },
      ym_manual_direct_costs: {},
      ym_total_income_targets: {},
      ym_budget_targets: {},
      ym_use_nb_flags: {},
      raw_cells: { "2:6": 10000, "2:21": 15000, "8:0": "Yes" },
      custom_formulas: {
        "11:6": '=if($A12="Yes",Budget!G26,"")',
        "11:21": '=if($A12="Yes",Budget!V26,"")',
        "2:21": "=W3*1.05",
      },
      cell_notes: { "8:0": "NB setting note", "2:6": "NB Apr25 note", "2:21": "NB Apr26 note" },
      field_formulas: {},
      field_notes: {},
      salaries_rollups: {},
      outgoings_rollups: {},
      budget_rollups: { perFyListsEnabled: true },
      reconciled_rollups: {},
    },
  ];

  fixture.tables.pulse_cash_adjustments = [
    {
      id: makeSyntheticUuid(910611),
      client_id: cid,
      client_name: cname,
      sheet_row_num: 15,
      sheet_col_idx: 13,
      section_key: "primary",
      semantic_line_key: "Adjustments",
      period_ym: "2026-04",
      line_key: "Adjustments",
      numeric_value: 250,
      raw_value: 250,
      formula: "=O15+100",
      semantic_formula: "",
      cell_note: "Apr26 Cash adj note",
    },
    {
      id: makeSyntheticUuid(910612),
      client_id: cid,
      client_name: cname,
      sheet_row_num: 14,
      sheet_col_idx: 2,
      section_key: "primary",
      semantic_line_key: "CashTransfersOut",
      period_ym: "2025-05",
      line_key: "CashTransfersOut",
      numeric_value: -100,
      raw_value: -100,
      formula: "=-Calcs!$AB$3",
      semantic_formula: "",
      cell_note: "",
    },
    {
      id: makeSyntheticUuid(910613),
      client_id: cid,
      client_name: cname,
      sheet_row_num: 19,
      sheet_col_idx: 2,
      section_key: "primary",
      semantic_line_key: "CashTransfersIn",
      period_ym: "2025-05",
      line_key: "CashTransfersIn",
      numeric_value: 0,
      raw_value: 0,
      formula: '=if(KeyInfo!$B$10="Transfers",-Performance!G63,0)',
      semantic_formula: "",
      cell_note: "",
    },
    {
      id: makeSyntheticUuid(910614),
      client_id: cid,
      client_name: cname,
      sheet_row_num: 21,
      sheet_col_idx: 2,
      section_key: "primary",
      semantic_line_key: "VatOut",
      period_ym: "2025-05",
      line_key: "VatOut",
      numeric_value: 0,
      raw_value: 0,
      formula:
        '=if(KeyInfo!$B$10="Transfers",if(KeyInfo!$B$8="Accrual",-VAT!G$8,-VAT!G$22),if(KeyInfo!$B$8="Accrual",VAT!H$32,VAT!H$34))',
      semantic_formula: "",
      cell_note: "",
    },
  ];

  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  const ctx = { clientId: cid, clientName: cname };

  const cal0 = computeFyCalendar("2025-04-01", { fyCount: 3 });
  const cal1 = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const cal2 = computeFyCalendar("2027-04-01", { fyCount: 3 });

  // Roll +1y (2025-04 -> 2026-04)
  const reproj1 = await reprojectTenantBridgeInputsForCalendarChange({
    supabase: harness.supabase,
    ctx,
    oldBridgeCal: cal0,
    newBridgeCal: cal1,
    dy: 1,
  });
  await upsertTenantKeyInfo(
    ctx,
    {
      ...fixture.tables.tenant_key_info[0],
      sheet_fy_start_date: "2026-04-01",
      key_info_extra: {
        ...(fixture.tables.tenant_key_info[0].key_info_extra || {}),
        _cashFormulaOrigins: reproj1.cashFormulaOrigins,
      },
    },
    { supabase: harness.supabase }
  );

  const tabs1 = await projectRelationalTabsForBridge(
    ctx,
    ["Salaries", "Outgoings", "OutgNotes", "Budget", "NBtoFind", "Cash"],
    { includeNotes: true, valuesOnly: false, bypassCache: true }
  );

  // Salaries: Apr26 moves col 95 -> col 11 ('L'), col 97 -> col 13 ('N'), formula shifts CR4 -> L4
  assert.equal(tabs1.Salaries.values_grid[3][11], 5200);
  assert.equal(tabs1.Salaries.values_grid[3][13], 610);
  assert.equal(tabs1.Salaries.formulas_grid[3][11], "=L4*1");
  assert.equal(tabs1.Salaries.notes_grid["3:0"], "Emp scalar note");
  assert.equal(tabs1.Salaries.notes_grid["3:11"], "Apr26 salary note");
  assert.equal(tabs1.Salaries.notes_grid["3:13"], "Apr26 er_nic note");
  assert.equal(tabs1.Salaries.notes_grid["3:95"], undefined, "Vacated Salaries col 95 must have no ghost note");

  // Outgoings: Apr26 moves col 21 -> col 6; canonical Row 111 stays intact at col 6 and col 21
  assert.equal(tabs1.Outgoings.values_grid[125][6], 550);
  assert.equal(tabs1.Outgoings.formulas_grid[125][6], "=H126*1.1");
  assert.equal(tabs1.Outgoings.notes_grid["125:6"], "Apr26 out note");
  assert.equal(tabs1.Outgoings.notes_grid["125:21"], undefined, "Vacated Outgoings col 21 must have no ghost note");
  assert.equal(tabs1.Outgoings.formulas_grid[110][6], '=if($A$112=0,"",100)');
  assert.equal(tabs1.Outgoings.formulas_grid[110][21], '=if($A$112=0,"",100)');

  // OutgNotes: 2026-04 moves 21 -> 6, 2025-04 leaves sheet
  assert.ok(String(tabs1.OutgNotes.values_grid[12][6] || "").includes("APP-STAY-1"));
  assert.equal(tabs1.OutgNotes.values_grid[12][21] || "", "");

  // Budget Per-FY: 2026-04 moves from FY2 (col 20 / col 21) -> FY1 (col 0 / col 6); 2028-04 enters FY3 (col 35 / col 36)
  assert.equal(tabs1.Budget.values_grid[148][0], "Software FY2");
  assert.equal(tabs1.Budget.values_grid[148][6], 350);
  assert.equal(tabs1.Budget.formulas_grid[148][6], "=H149*2");
  assert.equal(tabs1.Budget.notes_grid["148:0"], "Bud FY2 col U name note");
  assert.equal(tabs1.Budget.notes_grid["148:6"], "Bud Apr26 note");
  assert.equal(tabs1.Budget.values_grid[148][35], "Software FY4");
  assert.equal(tabs1.Budget.values_grid[148][36], 450);
  assert.equal(tabs1.Budget.notes_grid["148:35"], "Bud FY4 name note");
  assert.equal(tabs1.Budget.notes_grid["148:36"], "Bud Apr28 note");
  assert.equal(tabs1.Budget.formulas_grid[141][6], '=if(KeyInfo!$B$15="Income",0,0)');

  // NBtoFind: Apr26 moves 21 -> 6; canonical Row 12 template stays intact
  assert.equal(tabs1.NBtoFind.values_grid[2][6], 15000);
  assert.equal(tabs1.NBtoFind.formulas_grid[2][6], "=H3*1.05");
  assert.equal(tabs1.NBtoFind.notes_grid["2:6"], "NB Apr26 note");
  assert.equal(tabs1.NBtoFind.notes_grid["8:0"], "NB setting note");
  assert.equal(tabs1.NBtoFind.formulas_grid[11][6], '=if($A12="Yes",Budget!G26,"")');
  assert.equal(tabs1.NBtoFind.formulas_grid[11][21], '=if($A12="Yes",Budget!V26,"")');

  // Cash: Apr26 moves col 13 ('N') -> col 1 ('B'), formula =O15+100 -> =C15+100
  assert.equal(tabs1.Cash.values_grid[14][1], 250);
  assert.equal(tabs1.Cash.formulas_grid[14][1], "=C15+100");
  assert.equal(tabs1.Cash.notes_grid["14:1"], "Apr26 Cash adj note");

  // Roll forward ANOTHER +1y (+2y total: 2026-04 -> 2027-04), where Apr26 items temporarily leave window!
  await reprojectTenantBridgeInputsForCalendarChange({
    supabase: harness.supabase,
    ctx,
    oldBridgeCal: cal1,
    newBridgeCal: cal2,
    dy: 1,
  });

  // Now roll BACK -1y twice (2027-04 -> 2026-04 -> 2025-04) and assert 100% restoration!
  await reprojectTenantBridgeInputsForCalendarChange({
    supabase: harness.supabase,
    ctx,
    oldBridgeCal: cal2,
    newBridgeCal: cal1,
    dy: -1,
  });
  const reprojBack = await reprojectTenantBridgeInputsForCalendarChange({
    supabase: harness.supabase,
    ctx,
    oldBridgeCal: cal1,
    newBridgeCal: cal0,
    dy: -1,
  });
  await upsertTenantKeyInfo(
    ctx,
    {
      ...fixture.tables.tenant_key_info[0],
      sheet_fy_start_date: "2025-04-01",
      key_info_extra: {
        ...(fixture.tables.tenant_key_info[0].key_info_extra || {}),
        _cashFormulaOrigins: reprojBack.cashFormulaOrigins,
      },
    },
    { supabase: harness.supabase }
  );

  const tabsBack = await projectRelationalTabsForBridge(
    ctx,
    ["Salaries", "Outgoings", "OutgNotes", "Budget", "NBtoFind", "Cash"],
    { includeNotes: true, valuesOnly: false, bypassCache: true }
  );

  // Every single Leaving, Staying, and Formula-Origin item is restored verbatim!
  assert.equal(tabsBack.Salaries.notes_grid["3:11"], "Leave Apr25 salary note");
  assert.equal(tabsBack.Salaries.notes_grid["3:95"], "Apr26 salary note");
  assert.equal(tabsBack.Salaries.notes_grid["3:97"], "Apr26 er_nic note");
  assert.equal(tabsBack.Salaries.formulas_grid[3][95], "=CR4*1");

  assert.equal(tabsBack.Outgoings.values_grid[125][6], 400);
  assert.equal(tabsBack.Outgoings.formulas_grid[125][6], "=300+100");
  assert.equal(tabsBack.Outgoings.notes_grid["125:6"], "Apr25 out note");
  assert.equal(tabsBack.Outgoings.values_grid[125][21], 550);
  assert.equal(tabsBack.Outgoings.formulas_grid[125][21], "=W126*1.1");
  assert.equal(tabsBack.Outgoings.notes_grid["125:21"], "Apr26 out note");

  assert.ok(String(tabsBack.OutgNotes.values_grid[12][6] || "").includes("APP-LEAVE-1"));
  assert.ok(String(tabsBack.OutgNotes.values_grid[12][21] || "").includes("APP-STAY-1"));

  assert.equal(tabsBack.Budget.notes_grid["148:6"], "Bud Apr25 note");
  assert.equal(tabsBack.Budget.notes_grid["148:20"], "Bud FY2 col U name note");
  assert.equal(tabsBack.Budget.notes_grid["148:21"], "Bud Apr26 note");
  assert.equal(tabsBack.Budget.formulas_grid[148][21], "=W149*2");

  assert.equal(tabsBack.NBtoFind.notes_grid["2:6"], "NB Apr25 note");
  assert.equal(tabsBack.NBtoFind.notes_grid["2:21"], "NB Apr26 note");
  assert.equal(tabsBack.NBtoFind.formulas_grid[2][21], "=W3*1.05");

  assert.equal(tabsBack.Cash.values_grid[14][13], 250);
  assert.equal(tabsBack.Cash.formulas_grid[14][13], "=O15+100");
  assert.equal(tabsBack.Cash.notes_grid["14:13"], "Apr26 Cash adj note");
  assert.equal(tabsBack.Cash.formulas_grid[13][2], "=-Calcs!$AB$3");
  assert.equal(
    tabsBack.Cash.formulas_grid[18][2],
    '=if(KeyInfo!$B$10="Transfers",-Performance!G63,0)',
  );
  assert.equal(
    tabsBack.Cash.formulas_grid[20][2],
    '=if(KeyInfo!$B$10="Transfers",if(KeyInfo!$B$8="Accrual",-VAT!G$8,-VAT!G$22),if(KeyInfo!$B$8="Accrual",VAT!H$32,VAT!H$34))',
  );
});

test("Cat106.3: Non-12-month Financial Year re-anchor (+3m and -3m rollback) preserves Performance Actuals, Per-FY Budget & Cash carryovers", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const cid = fixture.clientId;
  const cname = fixture.clientName;

  fixture.tables.tenant_key_info[0].fy_start_date = "2025-04-01";
  fixture.tables.tenant_key_info[0].sheet_fy_start_date = "2025-04-01";
  fixture.tables.tenant_key_info[0].fy_count = 6;
  fixture.tables.tenant_key_info[0].opening_cash_balance = 40000;
  fixture.tables.tenant_key_info[0].tax_payment_method = "Transfers";

  // Seed Performance R2 Actuals through 2025-09 + manual R8 revenue override in 2025-08
  fixture.tables.pulse_financial_statements = [
    {
      id: makeSyntheticUuid(910620),
      client_id: cid,
      client_name: cname,
      statement_type: "performance",
      row_index: 2,
      section: "header",
      line_label: "Forecast / Actual",
      fy1_months: ["Actual", "Actual", "Actual", "Actual", "Actual", "Actual", "Forecast", "Forecast", "Forecast", "Forecast", "Forecast", "Forecast"],
      fy2_months: new Array(12).fill("Forecast"),
      fy3_months: new Array(12).fill("Forecast"),
      fy_months_by_index: {
        0: ["Actual", "Actual", "Actual", "Actual", "Actual", "Actual", "Forecast", "Forecast", "Forecast", "Forecast", "Forecast", "Forecast"],
      },
      raw_row: [],
    },
    {
      id: makeSyntheticUuid(910621),
      client_id: cid,
      client_name: cname,
      statement_type: "performance",
      row_index: 8,
      section: "revenue",
      line_label: "Manual revenue",
      fy1_months: ["", "", "", "", 12345, "", "", "", "", "", "", ""],
      fy2_months: new Array(12).fill(""),
      fy3_months: new Array(12).fill(""),
      fy_months_by_index: { 0: ["", "", "", "", 12345, "", "", "", "", "", "", ""] },
      raw_row: [],
    },
  ];

  // Seed Per-FY Budget items across 2025-04 and 2026-04 so 2026-04..2026-06 crosses into FY1 (2025-07)
  fixture.tables.pulse_budget_items = [
    {
      id: makeSyntheticUuid(910622),
      client_id: cid,
      client_name: cname,
      section: "expense",
      sort_order: 149,
      sheet_row_num: 149,
      fy_start_ym: "2025-04",
      name: "Hosting",
      equiv_salary: 0,
      start_date: "",
      end_date: "",
      delivery_pct: 0,
      making_up_cos_pct: 0,
      monthly_values: { "9": 500 },
      monthly_ym_values: { "2025-07": 500 },
      fy_totals: {},
      raw_scalars: { 0: "Hosting", 4: 0 },
      custom_formulas: {},
      cell_notes: { "9": "Jul25 hosting note" },
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(910623),
      client_id: cid,
      client_name: cname,
      section: "expense",
      sort_order: 149,
      sheet_row_num: 149,
      fy_start_ym: "2026-04",
      name: "Hosting",
      equiv_salary: 0,
      start_date: "",
      end_date: "",
      delivery_pct: 0,
      making_up_cos_pct: 0,
      monthly_values: { "21": 650 },
      monthly_ym_values: { "2026-04": 650 },
      fy_totals: {},
      raw_scalars: { 0: "Hosting", 4: 0 },
      custom_formulas: {},
      cell_notes: { "21": "Apr26 hosting note" },
      field_formulas: {},
      field_notes: {},
    },
  ];

  // Seed human note on Cash 2025-07 (D4 -> becomes B4 after +3m shift)
  fixture.tables.pulse_cash_adjustments = [
    {
      id: makeSyntheticUuid(910624),
      client_id: cid,
      client_name: cname,
      sheet_row_num: 4,
      sheet_col_idx: 4,
      section_key: "primary",
      semantic_line_key: "Opening balance",
      period_ym: "2025-07",
      line_key: "Opening balance",
      numeric_value: 40000,
      raw_value: 40000,
      formula: "",
      semantic_formula: "",
      cell_note: "Human note on Jul25 opening",
    },
  ];

  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });

  // Dry-run preview (+3 months: 2025-04-01 -> 2025-07-01)
  const preview = await previewReanchorClientFinancialYear({
    clientName: cname,
    targetFyStartDate: "2025-07-01",
    supabase: harness.supabase,
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.canReanchor, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.deltaMonths, 3);
  assert.equal(preview.perFyBudgetMapping.length, 2);

  // Execute +3m re-anchor (no live client sheet in offline fixture, so sheetBridgeMode = 'off')
  await harness.supabase.from("clients").update({ metadata: { ...(fixture.tables.clients[0].metadata || {}), sheet_bridge_mode: "off" } }).eq("id", cid);
  const execFwd = await executeReanchorClientFinancialYear({
    clientName: cname,
    targetFyStartDate: "2025-07-01",
    dryRun: false,
    actorEmail: "admin@pulse.test",
  });
  assert.equal(execFwd.ok, true);
  assert.equal(execFwd.applied, true);
  assert.equal(execFwd.pulseFyStartDate, "2025-07-01");
  assert.equal(execFwd.sheetFyStartDate, "2025-07-01");

  // Check Per-FY Budget pooled Apr26 (2026-04) into the 2025-07 FY1 item
  const budAfter = harness.supabase.__getRows("pulse_budget_items").filter((b) => b.client_id === cid);
  const fy1Bud = budAfter.find((b) => b.fy_start_ym === "2025-07");
  assert.ok(fy1Bud, "FY1 budget item should re-tag to 2025-07");
  assert.equal(fy1Bud.monthly_ym_values["2025-07"], 500);
  assert.equal(fy1Bud.monthly_ym_values["2026-04"], 650, "2026-04 must move into 2025-07 FY1 list");
  assert.equal(fy1Bud.field_notes["ym:2026-04"], "Apr26 hosting note");

  // Check Performance R2 Actuals stayed pinned to 2025-07..2025-09 (months 0..2 of new FY1) & R8 stayed at 2025-08 (month 1)
  const inputsFwd = await loadPureRelationalInputs(harness.supabase, cid);
  const calcFwd = runPureRelationalCalculation(inputsFwd, { rollingHorizon: true });
  assert.equal(calcFwd.performanceResult.rows.R2[0], "Actual");
  assert.equal(calcFwd.performanceResult.rows.R2[2], "Actual");
  assert.equal(calcFwd.performanceResult.rows.R2[3], "Forecast");
  assert.equal(calcFwd.performanceResult.rows.R8[1], 12345);

  // Check human cell note on 2025-07 Cash!R4 was preserved during carry-forward
  const cashAdjsFwd = harness.supabase.__getRows("pulse_cash_adjustments").filter((a) => a.client_id === cid);
  const julR4 = cashAdjsFwd.find((a) => Number(a.sheet_row_num) === 4 && a.period_ym === "2025-07");
  assert.equal(julR4?.cell_note, "Human note on Jul25 opening");
  assert.equal(julR4?.sheet_col_idx, 1);

  // Re-anchor BACK -3 months (2025-07-01 -> 2025-04-01) and verify symmetry
  const execBack = await executeReanchorClientFinancialYear({
    clientName: cname,
    targetFyStartDate: "2025-04-01",
    dryRun: false,
    actorEmail: "admin@pulse.test",
  });
  assert.equal(execBack.ok, true);
  assert.equal(execBack.pulseFyStartDate, "2025-04-01");
  assert.equal(execBack.sheetFyStartDate, "2025-04-01");

  const tkiBack = harness.supabase.__getRows("tenant_key_info").find((r) => r.client_id === cid);
  assert.equal(tkiBack.opening_cash_balance, 40000);
  const budBack = harness.supabase.__getRows("pulse_budget_items").filter((b) => b.client_id === cid);
  assert.equal(budBack.find((b) => b.fy_start_ym === "2025-04")?.monthly_ym_values["2025-07"], 500);
  assert.equal(budBack.find((b) => b.fy_start_ym === "2026-04")?.monthly_ym_values["2026-04"], 650);
  assert.equal(budBack.find((b) => b.fy_start_ym === "2026-04")?.cell_notes["21"], "Apr26 hosting note");
});

test("Cat106.4: CLI --dry-run default, horizon API security gates, and AdminSheetWindowCard contracts", () => {
  const def = parseCliArgs(["--client", "Ayefour Design", "--apply", "--dry-run"]);
  assert.equal(def.dryRun, true);
  assert.equal(def.apply, false);

  const reanchorDef = parseCliArgs(["--client=Ayefour Design", "--reanchor-fy=2025-07-01"]);
  assert.equal(reanchorDef.dryRun, true);
  assert.equal(reanchorDef.reanchorFy, "2025-07-01");

  const applyMode = parseCliArgs(["--client", "Ayefour Design", "--reanchor-fy", "2025-07-01", "--apply", "--verify-parity"]);
  assert.equal(applyMode.dryRun, false);
  assert.equal(applyMode.apply, true);
  assert.equal(applyMode.verifyParity, true);

  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const apiSrc = fs.readFileSync(path.join(pkgRoot, "pages/api/pma/horizon.js"), "utf8");
  assert.match(apiSrc, /preview_reanchor_fy/);
  assert.match(apiSrc, /execute_reanchor_fy/);
  assert.doesNotMatch(apiSrc, /clientSheetBridgeService|sheetsClient/);

  const cardSrc = fs.readFileSync(path.join(pkgRoot, "components/AdminSheetWindowCard.jsx"), "utf8");
  assert.match(cardSrc, /openingCashCarry\?\.value/);
  assert.match(cardSrc, /formulaWarnings/);
  assert.match(cardSrc, /Preview Google Sheet bridge roll forward \(\+1yr\)/);
  assert.match(cardSrc, /Preview Google Sheet bridge roll back \(-1yr\)/);
  assert.match(cardSrc, /Change financial year/);
  assert.doesNotMatch(cardSrc, /Change financial year or start month/);
  assert.match(cardSrc, /toSheetDateFormat/);

  const settingsViewSrc = readModuleFamilySource(pkgRoot, "components/ClientSettingsView.jsx");
  assert.match(settingsViewSrc, /delete nextMain\.pulseStartDate/);
  assert.match(settingsViewSrc, /setting-main-pulseStartDate[\s\S]{0,600}readOnly[\s\S]{0,100}disabled/);
});
