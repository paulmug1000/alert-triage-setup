import "./helpers/offline-harness.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const {
  computeFyCalendar,
  computeRollingHorizonFyCount,
  computeDualFyCalendars,
  projectTenantKeyInfoToClientKeyInfoGrid,
} = await import("../../services/tenantKeyInfoService.js");
const { runPureRelationalCalculation, loadPureRelationalInputs } = await import(
  "../../services/calcEngine/pureRelationalCalcEngine.js"
);
const {
  projectEmployeesToSalariesGrid,
  projectOutgoingItemsToGrid,
  projectContractorEntriesToOutgNotesGrid,
  projectNbToFindRecordToGrid,
  projectBudgetItemsToGrid,
  projectCashAdjustmentsToGrid,
} = await import("../../services/relationalInputsService.js");
const { shiftSheetMonthlyFormulaForWindow } = await import("../../services/sheetBridge/sheetBridgeWindowService.js");
const { parseCliArgs } = await import("../../scripts/remove-client-year0-tab.mjs");
const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");

test("Horizon Phase A (1): N-year calendar, rolling horizon fyCount & dual Sheet/Pulse dates", () => {
  for (const fyCount of [3, 6, 8]) {
    const cal = computeFyCalendar("2023-04-01", { fyCount });
    assert.equal(cal.fyCount, fyCount);
    assert.equal(cal.months.length, fyCount * 12);
    assert.equal(cal.months[0].ym, "2023-04");
    assert.equal(cal.months[cal.months.length - 1].ym, `${2023 + fyCount}-03`);
    assert.equal(cal.monthByYm.get("2026-03").index, 35);
    if (fyCount >= 4) {
      assert.equal(cal.monthByYm.get("2027-03").index, 47);
    }
  }

  // Starts 2023-04-01; as of 2026-06-15 current FY is FY4 (2026-04..2027-03 -> index 3); +4 future = 8 FYs
  const rollingFyCount = computeRollingHorizonFyCount("2023-04-01", {
    now: new Date("2026-06-15T12:00:00Z"),
    forwardYearsAfterCurrent: 4,
    minFyCount: 3,
    maxFyCount: 12,
  });
  assert.equal(rollingFyCount, 8);

  const tkiDual = {
    fy_start_date: "2023-04-01",
    sheet_fy_start_date: "2025-04-01",
  };
  const dual = computeDualFyCalendars(tkiDual, { now: new Date("2026-06-15T12:00:00Z") });
  assert.equal(dual.pulseFyCalendar.fyStartIso, "2023-04-01");
  assert.equal(dual.bridgeFyCalendar.fyStartIso, "2025-04-01");
  assert.equal(dual.bridgeFyCalendar.months.length, 36);
  assert.equal(dual.bridgeFyCalendar.months[0].ym, "2025-04");
  assert.equal(dual.bridgeOffsetYears, 2);

  // Client KeyInfo!B2 projects sheet_fy_start_date Excel serial while Pulse uses fy_start_date
  const kiGrid = projectTenantKeyInfoToClientKeyInfoGrid(tkiDual, []);
  assert.equal(kiGrid[1]?.[1], dual.bridgeFyCalendar.fyStartSerial, "KeyInfo!B2 should project sheet_fy_start_date serial (2025-04-01)");
});

test("Horizon Phase A (2): 3Y vs 6Y bit-for-bit FY1..FY3 parity, FY4+ run-rate carry & recurring Corp Tax/VAT lags", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  const baseInputs = await loadPureRelationalInputs(harness.supabase, fixture.clientId);

  // Configure realistic open-ended retainer, open-ended employee, and recurring outgoings active at end of FY3
  const pulseCal6 = computeFyCalendar(baseInputs.tenantKeyInfo.fy_start_date, { fyCount: 6 });
  const fy1StartIso = `${pulseCal6.months[0].ym}-01`;
  const fy3EndYm = pulseCal6.months[35].ym;

  const customInputs = {
    ...baseInputs,
    jobs: [
      ...(baseInputs.jobs || []),
      {
        id: makeSyntheticUuid("horizon-retainer-1"),
        client_id: fixture.clientId,
        tab_type: "confirmed",
        customer_name: "Evergreen Retainer Co",
        job_name: "Ongoing Strategy",
        job_type: "Retainer",
        revenue: 4000,
        direct_costs: 0,
        vat_applicable: "Yes",
        start_date: fy1StartIso,
        end_date: "2050-12-31",
        no_end_date: true,
        likelihood_pct: 1,
        days_to_pay: 30,
        sheet_row_num: 20,
      },
    ],
    employees: [
      {
        id: makeSyntheticUuid("horizon-emp-1"),
        client_id: fixture.clientId,
        sheet_row_num: 4,
        employee_name: "Permanent Dev",
        role_title: "Engineer",
        fte_salary: 60000,
        fte: 1,
        start_date: fy1StartIso,
        end_date: "",
        delivery_pct: 1,
        pension_pct: 0.03,
        raw_scalars: { 0: "Permanent Dev", 1: "Engineer", 2: 60000, 3: 1, 4: fy1StartIso, 5: "", 6: 1, 8: 0.03 },
      },
    ],
    outgoingItems: [
      ...(baseInputs.outgoingItems || []).filter((it) => Number(it.sheet_row_num) !== 126),
      {
        id: makeSyntheticUuid("horizon-out-126"),
        client_id: fixture.clientId,
        sheet_row_num: 126,
        section: "expense",
        name: "Core Hosting",
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_timing: "Curr",
        delivery_pct: 1,
        monthly_amounts: { 47: 1500 },
        monthly_ym_amounts: { [fy3EndYm]: 1500 },
      },
    ],
  };

  const res3 = runPureRelationalCalculation(customInputs, { fyCount: 3 });
  const res6 = runPureRelationalCalculation(customInputs, { fyCount: 6, allowRunRateContinuation: true });

  // Strict bit-for-bit invariance for m = 0..35 (FY1..FY3) across all calculated tabs
  for (let m = 0; m < 36; m++) {
    assert.equal(res6.performanceResult.rows.R26[m], res3.performanceResult.rows.R26[m], `Performance R26[${m}]`);
    assert.equal(res6.performanceResult.rows.R47[m], res3.performanceResult.rows.R47[m], `Performance R47[${m}]`);
    assert.equal(res6.outgoingsResult.R227[m], res3.outgoingsResult.R227[m], `Outgoings R227[${m}]`);
    assert.equal(res6.vatResult.rows.R35[m], res3.vatResult.rows.R35[m], `VAT R35[${m}]`);
    assert.equal(res6.cashResult.rows.R34[m], res3.cashResult.rows.R34[m], `Cash R34[${m}]`);
    assert.equal(res6.cashResult.rows.R76[m], res3.cashResult.rows.R76[m], `Cash R76[${m}]`);
  }

  // Open-ended retainer + salary + recurring outgoing run-rate continue into FY4..FY6 (m = 36..71)
  assert.equal(res6.fyCalendar.months.length, 72);
  assert.ok(res6.calcsRollups[40].confirmed_revenue >= 4000, "Open-ended retainer continues into FY4");
  assert.ok(res6.salariesResult.monthlyRollups[40].grossStaffCost > 0, "Open-ended employee continues into FY4");
  assert.ok(res6.outgoingsResult.R227[40] >= 1500, "Recurring outgoing run-rate carries into FY4+");

  // Recurring Month-9 Corp Tax lag fires in m = 20, 32, 44, 56 using prior FY R63 (m = 20 -> FY1, m = 44 -> FY3)
  for (const [mIdx, priorFyIdx] of [[20, 0], [32, 1], [44, 2], [56, 3]]) {
    const expected = -Number(res6.performanceResult.fyTotals[priorFyIdx]?.R63 || 0);
    assert.ok(Math.abs(Number(res6.cashResult.rows.R19[mIdx] || 0) - expected) < 1e-6, `Cash!R19[${mIdx}] vs -FY${priorFyIdx + 1}.R63`);
  }
});

test("Horizon Phase A (3): strictYmWindow prevents positional ghosting on rolled 3-FY Sheet grids", () => {
  const shiftedCal = computeFyCalendar("2025-04-01", { fyCount: 3 });
  const buildHeaderGrid = (isCash = false) => {
    const hdr = [isCash ? "Cashflow" : "Header"];
    if (isCash) {
      for (let i = 0; i < 36; i++) hdr[1 + i] = shiftedCal.months[i].label;
    } else {
      const cols = [
        6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
        21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
        36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
      ];
      for (let i = 0; i < 36; i++) hdr[cols[i]] = shiftedCal.months[i].label;
    }
    return [hdr];
  };

  // Cash adjustments: 2024-06 (out of 2025-04..2028-03 window) with legacy sheet_col_idx = 3 must NOT ghost onto 2025-06 (col 3)!
  const cashGrid = buildHeaderGrid(true);
  while (cashGrid.length < 76) cashGrid.push([]);
  const cashProj = projectCashAdjustmentsToGrid({
    adjustments: [
      { sheet_row_num: 12, sheet_col_idx: 3, period_ym: "2024-06", raw_value: 9999, cell_note: "Old Year Note" },
      { sheet_row_num: 12, sheet_col_idx: 1, period_ym: "2025-04", raw_value: 5555, cell_note: "Rolled Month 1" },
    ],
    baseValuesGrid: cashGrid,
    baseFormulasGrid: cashGrid,
    strictYmWindow: true,
  });
  assert.equal(cashProj.valuesGrid[11]?.[3] ?? "", "", "Out-of-window cash adjustment must not ghost onto col 3");
  assert.equal(cashProj.notesGrid["11:3"], undefined, "Out-of-window cash note must not ghost onto col 3");
  assert.equal(cashProj.valuesGrid[11]?.[1], 5555, "In-window 2025-04 adjustment lands on col 1");

  // OutgNotes: 2024-06 note with legacy sheet_col_idx = 8 must NOT ghost onto 2025-06 (col 8)!
  const outgHeader = buildHeaderGrid(false);
  const notesProj = projectContractorEntriesToOutgNotesGrid({
    entries: [
      { sheet_row_num: 13, sheet_col_idx: 8, period_ym: "2024-06", block_order: 0, raw_block: "Old Note", custom_formula: "" },
      { sheet_row_num: 13, sheet_col_idx: 6, period_ym: "2025-04", block_order: 0, raw_block: "New Note", custom_formula: "" },
    ],
    baseValuesGrid: outgHeader,
    baseFormulasGrid: outgHeader,
    strictYmWindow: true,
  });
  assert.equal(notesProj.valuesGrid[12]?.[8] ?? "", "", "Out-of-window OutgNotes must not ghost onto col 8");
  assert.equal(notesProj.valuesGrid[12]?.[6], "New Note", "In-window OutgNotes lands on col 6");

  // Outgoings & Budget positional monthly_amounts/monthly_values without matching YYYY-MM must NOT ghost when strictYmWindow = true
  const outGrid = buildHeaderGrid(false);
  while (outGrid.length < 226) outGrid.push([]);
  const outProj = projectOutgoingItemsToGrid({
    items: [
      {
        sheet_row_num: 126,
        name: "Software",
        monthly_amounts: { "6": 777 },
        monthly_ym_amounts: { "2024-04": 777, "2025-04": 888 },
        custom_formulas: { "6": "=700+77" },
        field_formulas: { "ym:2025-04": "=800+88" },
      },
    ],
    baseValuesGrid: outGrid,
    baseFormulasGrid: outGrid,
    strictYmWindow: true,
  });
  assert.equal(outProj.valuesGrid[125][6], 888);
  assert.equal(outProj.formulasGrid[125][6], "=800+88");

  const budGrid = buildHeaderGrid(false);
  while (budGrid.length < 260) budGrid.push([]);
  const budProj = projectBudgetItemsToGrid({
    items: [
      {
        sheet_row_num: 149,
        section: "expense",
        name: "Rent",
        monthly_values: { "6": 1234 },
        monthly_ym_values: { "2024-04": 1234, "2025-04": 2500 },
      },
    ],
    baseValuesGrid: budGrid,
    baseFormulasGrid: budGrid,
    strictYmWindow: true,
  });
  assert.equal(budProj.valuesGrid[148][6], 2500);

  // NBtoFind & Salaries strictYmWindow ignore positional monthly fallbacks
  const nbGrid = buildHeaderGrid(false);
  while (nbGrid.length < 26) nbGrid.push([]);
  const nbProj = projectNbToFindRecordToGrid({
    record: {
      raw_cells: { "8:0": "Yes", "2:6": 99999 },
      ym_manual_revenue_targets: { "2024-04": 99999, "2025-04": 12000 },
    },
    baseValuesGrid: nbGrid,
    baseFormulasGrid: nbGrid,
    strictYmWindow: true,
  });
  assert.equal(nbProj.valuesGrid[2][6], 12000);

  const salHdr = ["Name", "Role"];
  for (let i = 0; i < 36; i++) salHdr[11 + i * 7] = shiftedCal.months[i].label;
  const salGrid = [salHdr];
  while (salGrid.length < 55) salGrid.push([]);
  const salProj = projectEmployeesToSalariesGrid({
    employees: [
      {
        sheet_row_num: 4,
        employee_name: "Alice",
        monthly_overrides: { "11": 999 },
        monthly_ym_overrides: { "2024-04:salary": 999, "2025-04:salary": 4500 },
      },
    ],
    baseValuesGrid: salGrid,
    baseFormulasGrid: salGrid,
    strictYmWindow: true,
  });
  assert.equal(salProj.valuesGrid[3][11], 4500);
});

test("Horizon Phase A (4): shiftSheetMonthlyFormulaForWindow shifts monthly columns and warns out-of-window", () => {
  // Cash: N (col 13) rolled forward +1 year (-12 cols) -> B (col 1)
  const cashOk = shiftSheetMonthlyFormulaForWindow("=N4+500", "Cash", 1);
  assert.equal(cashOk.inWindow, true);
  assert.equal(cashOk.shiftedFormula, "=B4+500");

  // Cash: B (col 1) rolled forward +1 year falls out of window
  const cashOut = shiftSheetMonthlyFormulaForWindow("=B14+100", "Cash", 1);
  assert.equal(cashOut.inWindow, false);
  assert.ok(cashOut.warnings.length > 0);

  // 3-band Outgoings: col V (21 = FY2 M0) rolled forward +1 year -> G (6 = FY1 M0); FY2 total AI (34) -> T (19)
  const outOk = shiftSheetMonthlyFormulaForWindow("=V126+$AI$20", "Outgoings", 1);
  assert.equal(outOk.inWindow, true);
  assert.equal(outOk.shiftedFormula, "=G126+$T$20");

  // Salaries: M12 block col 11 + 12*7 = 95 ('CR') -> col 11 ('L')
  const salOk = shiftSheetMonthlyFormulaForWindow("=CR4*1.05", "Salaries", 1);
  assert.equal(salOk.inWindow, true);
  assert.equal(salOk.shiftedFormula, "=L4*1.05");
});

test("Horizon Phase A (5): Security gates in /api/pma/horizon.js & dry-run CLI default in remove-client-year0-tab.mjs", () => {
  const apiPath = path.join(process.cwd(), "pages", "api", "pma", "horizon.js");
  const apiSrc = fs.readFileSync(apiPath, "utf8");
  assert.match(apiSrc, /resolveLiveSessionUser/);
  assert.match(apiSrc, /assertTrustedOrigin/);
  assert.match(apiSrc, /checkRateLimit/);
  assert.match(apiSrc, /assertSetupClientSheetBinding/);
  assert.match(apiSrc, /isReadOnlySession/);
  assert.match(apiSrc, /installSheetIdBoundary/);
  assert.match(apiSrc, /sanitizeSpreadsheetTerms/);

  // Non-admins must never receive sheetFyStartDate or bridgeOffsetYears
  assert.ok(apiSrc.includes("if (!isSysAdmin)"), "GET handler must redact Bridge fields for non-admins");

  // CLI parser defaults strictly to dryRun = true unless explicit --apply
  const dryDefault = parseCliArgs(["--client", "APPTEST"]);
  assert.equal(dryDefault.dryRun, true);
  assert.equal(dryDefault.apply, false);
  assert.equal(dryDefault.clientName, "APPTEST");

  const applyParsed = parseCliArgs(["--client=APPTEST", "--apply"]);
  assert.equal(applyParsed.dryRun, false);
  assert.equal(applyParsed.apply, true);
});
