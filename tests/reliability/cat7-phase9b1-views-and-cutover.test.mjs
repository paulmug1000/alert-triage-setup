import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { utcYmdToSerial } from "../../services/calcEngine/jobVectors.js";
import {
  isCanonicalCashBlueprintFormula,
  computeCash,
} from "../../services/calcEngine/statementsCalc.js";
import { VALID_PHASE9_CALC_MODES } from "../../services/calcEngine/pureRelationalCalcEngine.js";
import {
  canUseRelationalFinancialViewReads,
  sliceFinancialTabValues,
  buildFinancialSheetRowData,
} from "../../services/relationalFinancialViewHelper.js";
import { projectRelationalModelToTabGrid } from "../../services/relationalJobsService.js";
import { sanitizeCashForUser } from "../../pages/api/portal/cash.js";
import {
  WHITE_RGB,
  YELLOW_RGB,
  CREAM_ORANGE_RGB,
  ACTUAL_OPENING_PINK_RGB,
  getCashEffectiveFormat,
  cashRgbToCss,
} from "../../utils/cashEffectiveFormat.js";

test.after(async () => {
  try {
    const { redisClient } = await import("../../services/redisClient.js");
    if (redisClient?.destroy) redisClient.destroy();
    else if (redisClient?.disconnect) await redisClient.disconnect();
  } catch { }
});

function makeBaseTki() {
  return {
    fy_start_date: utcYmdToSerial(2025, 4, 1),
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    use_gross_profit_method: "Yes",
    vat_payment_scheme: "Accrual",
    vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    vat_rate: 0.2,
    tax_payment_method: "Standard",
    cashflow_contractors_method: "Notes metadata",
    currency_symbol: "£",
    thousands_separator: ",",
  };
}

test("statementsCalc: canonical blueprint formulas take precedence over stale semantic_formula (ANRPR R12 @ M0)", () => {
  assert.equal(
    isCanonicalCashBlueprintFormula('=if(KeyInfo!$B$20="Notes metadata",-Outgoings!G$247,-Outgoings!G$246)', 12),
    true
  );
  assert.equal(isCanonicalCashBlueprintFormula("=100+200", 7), false);

  const tki = makeBaseTki();
  const fyCalendar = computeFyCalendar(tki.fy_start_date);
  const res = computeCash({
    calcsRollups: Array.from({ length: 36 }, (_, m) => ({ ym: fyCalendar.months[m].ym })),
    outgoingsResult: {
      R8: new Array(36).fill(0),
      R118: new Array(36).fill(0),
      R247: [60, ...new Array(35).fill(0)],
      R246: [0, ...new Array(35).fill(0)],
      R250: new Array(36).fill(0),
      R273: new Array(36).fill(0),
      R293: new Array(36).fill(0),
    },
    performanceResult: { rows: { R63: new Array(36).fill(0), R58: new Array(36).fill(0) }, fyTotals: [{}, {}, {}] },
    vatResult: { vatQuarterIndex: 1, rows: { R8: new Array(36).fill(0), R15: new Array(36).fill(0), R22: new Array(36).fill(0), R29: new Array(36).fill(0), R32: new Array(36).fill(0), R33: new Array(36).fill(0), R34: new Array(36).fill(0), R35: new Array(36).fill(0) } },
    cashAdjustments: [
      {
        sheet_row_num: 12,
        sheet_col_idx: 1,
        period_ym: fyCalendar.months[0].ym,
        formula: '=if(KeyInfo!$B$20="Notes metadata",-Outgoings!G$247,-Outgoings!G$246)',
        semantic_formula: '=if(@{keyinfo.cashflow_contractors_method}="Notes metadata",-99999,-99999)',
        raw_value: "-60",
        numeric_value: -60,
      },
    ],
    tenantKeyInfo: tki,
    fyCalendar,
  });

  // Canonical blueprint formula wins (`-R247[0] = -60`), ignoring corrupt semantic literal `-99999`
  assert.equal(res.rows.R12[0], -60);
});

test("statementsCalc: computeCash evaluates core rows before same-month adjustments (Eleven R20 -> R19+R21)", () => {
  const tki = makeBaseTki();
  const fyCalendar = computeFyCalendar(tki.fy_start_date);
  const vatR32 = new Array(36).fill(0);
  vatR32[6] = 1054.318; // M6 VAT receipt/refund positive +1054.318

  const res = computeCash({
    calcsRollups: Array.from({ length: 36 }, (_, m) => ({ ym: fyCalendar.months[m].ym })),
    outgoingsResult: {
      R8: new Array(36).fill(0),
      R118: new Array(36).fill(0),
      R247: new Array(36).fill(0),
      R246: new Array(36).fill(0),
      R250: new Array(36).fill(0),
      R273: new Array(36).fill(0),
      R293: new Array(36).fill(0),
    },
    performanceResult: { rows: { R63: new Array(36).fill(0), R58: new Array(36).fill(0) }, fyTotals: [{}, {}, {}] },
    vatResult: { vatQuarterIndex: 1, rows: { R32: vatR32, R33: new Array(36).fill(0), R34: vatR32, R35: new Array(36).fill(0) } },
    cashAdjustments: [
      {
        sheet_row_num: 20,
        sheet_col_idx: 7,
        period_ym: fyCalendar.months[6].ym,
        formula: `=-(2170+H19+H21)`,
        semantic_formula: `=-(2170+@{cash.primary.corporation_tax:${fyCalendar.months[6].ym}}+@{cash.primary.vat:${fyCalendar.months[6].ym}})`,
        raw_value: "-3224.318",
        numeric_value: -3224.32,
      },
    ],
    tenantKeyInfo: tki,
    fyCalendar,
  });

  // R21 (VAT) must be computed BEFORE R20 evaluates `-(2170 + 0 + 1054.318)`
  assert.ok(Math.abs(res.rows.R21[6] - 1054.318) < 1e-6);
  assert.ok(Math.abs(res.rows.R20[6] - (-3224.318)) < 1e-6);
});

test("projectRelationalModelToTabGrid coerces numeric string raw_scalars on monetary columns & retainers never store String(rev)", () => {
  const { valuesGrid } = projectRelationalModelToTabGrid({
    tabName: "Confirmed",
    baseValuesGrid: [Array.from({ length: 110 }, (_, i) => `Col${i}`)],
    jobs: [
      {
        id: "job-1",
        sheet_row_num: 17,
        sheet_child_row_count: 0,
        customer_name: "Access Fibre Ltd",
        job_name: "Retainer work - Jan 2027",
        revenue: 5000,
        direct_costs: 0,
        vat_applicable: "No",
        job_type: "Retainer",
        start_date: "1-Jan-2027",
        end_date: "31-Jan-2027",
        raw_scalars: {
          "0": "Access Fibre Ltd",
          "1": "Retainer work - Jan 2027",
          "32": "5000",
          "33": "0",
          "34": "No",
          "35": "Retainer",
          "37": "1-Jan-2027",
          "38": "31-Jan-2027",
        },
        custom_formulas: {},
        extra_fields: {},
        cell_notes: {},
      },
    ],
    invoicesByJobId: new Map(),
    expensesByJobId: new Map(),
  });

  // Col 32 (`AG`) & Col 33 (`AH`) must be rehydrated as numbers, never strings
  assert.equal(typeof valuesGrid[16][32], "number");
  assert.equal(valuesGrid[16][32], 5000);
  assert.equal(typeof valuesGrid[16][33], "number");
  assert.equal(valuesGrid[16][33], 0);

  const retainersSrc = fs.readFileSync(
    path.join(process.cwd(), "services", "relationalRetainersService.js"),
    "utf8"
  );
  assert.equal(/rawScalars\["(8|10|32|33)"\]\s*=\s*String\(|jobUpdates\.raw_scalars\[[a-zA-Z]+\]\s*=\s*String\(/.test(retainersSrc), false);
});

test("relationalFinancialViewHelper builds formatting/notes/shading & enforces gating", () => {
  assert.equal(canUseRelationalFinancialViewReads({ clientId: "c1", clientMode: "supabase", financialsMode: "relational", financialsReadMode: "relational" }), true);
  assert.equal(canUseRelationalFinancialViewReads({ clientId: "c1", clientMode: "supabase", financialsMode: "relational", financialsReadMode: "relational" }, "grid"), false);
  assert.equal(canUseRelationalFinancialViewReads({ clientId: "c1", clientMode: "sheet", financialsMode: "grid", financialsReadMode: "grid" }, "relational"), true);
  assert.equal(canUseRelationalFinancialViewReads(null, "relational"), false);

  const cashRec = {
    values_grid: [
      ["", "Apr 25", "May 25"],
      ["", "", ""],
      ["", "", ""],
      ["Opening bank", 1000, 1500],
    ],
    formulas_grid: [
      ["", "Apr 25", "May 25"],
      ["", "", ""],
      ["", "", ""],
      ["Opening bank", "=1000", "=B35"],
    ],
    notes_grid: {
      "3:1": "Verified opening",
      __bg_colors: { "3:2": { red: 0.85, green: 0.92, blue: 0.83 } },
    },
  };

  const sliced = sliceFinancialTabValues(cashRec, "Cash", { startRow0: 3, endRow0: 3, startCol0: 0, endCol0: 2, formatted: false });
  assert.deepEqual(sliced, [["Opening bank", 1000, 1500]]);

  const rowData = buildFinancialSheetRowData(cashRec, "Cash", { startRow0: 0, endRow0: 3, startCol0: 0, endCol0: 2, includeFormulas: true });
  assert.equal(rowData[3].values[1].note, "Verified opening");
  assert.equal(rowData[3].values[1].userEnteredValue.formulaValue, "=1000");
  assert.deepEqual(rowData[3].values[2].effectiveFormat.backgroundColor, { red: 0.85, green: 0.92, blue: 0.83 });
});

test("sanitizeCashForUser immutably redacts Senior salaries & dividends while merging onto Salaries outgoing", () => {
  const samplePayload = {
    excludingPipeline: [
      { rowIndex: 8, label: "Salaries outgoing", rollingValues: ["-£1,000"], rollingRawValues: [-1000], rollingNotes: ["note-sal"], allValues: ["-£1,000"], allRawValues: [-1000], allNotes: ["note-sal"] },
      { rowIndex: 10, label: "Dividends", rollingValues: ["-£500"], rollingRawValues: [-500], rollingNotes: ["note-div"], allValues: ["-£500"], allRawValues: [-500], allNotes: ["note-div"] },
      { rowIndex: 34, label: "Closing bank", rollingValues: ["£5,000"], rollingRawValues: [5000], rollingNotes: [""], allValues: ["£5,000"], allRawValues: [5000], allNotes: [""] },
    ],
    includingPipeline: [
      { rowIndex: 50, label: "Salaries outgoing", rollingValues: ["-£1,000"], rollingRawValues: [-1000], rollingNotes: [""], allValues: ["-£1,000"], allRawValues: [-1000], allNotes: [""] },
      { rowIndex: 52, label: "Dividends", rollingValues: ["-£500"], rollingRawValues: [-500], rollingNotes: [""], allValues: ["-£500"], allRawValues: [-500], allNotes: [""] },
    ],
  };

  const snapBefore = JSON.stringify(samplePayload);
  const redacted = sanitizeCashForUser(samplePayload, true);
  assert.equal(JSON.stringify(samplePayload), snapBefore);
  assert.equal(redacted.excludingPipeline[0].rollingRawValues[0], -1500);
  assert.equal(redacted.excludingPipeline[0].rollingNotes[0], "");
  assert.equal(redacted.excludingPipeline[1].rollingValues[0], "—");
  assert.equal(redacted.excludingPipeline[1].rollingRawValues[0], 0);
  assert.equal(redacted.includingPipeline[0].rollingRawValues[0], -1500);
  assert.equal(redacted.includingPipeline[1].rollingValues[0], "—");
});

test("Phase 9 calc modes and pure_relational dispatch wiring invariants hold", () => {
  assert.deepEqual([...VALID_PHASE9_CALC_MODES].sort(), ["blueprint_ast", "pure_relational", "shadow"]);
  const coreSrc = fs.readFileSync(path.join(process.cwd(), "services", "masterEngineCore.js"), "utf8");
  assert.ok(!coreSrc.includes("phase9_calc_mode"), "Phase 11 retires clients.phase9_calc_mode column");
  assert.ok(coreSrc.includes('phase9CalcMode: "pure_relational"'));
  const recomputeSrc = fs.readFileSync(path.join(process.cwd(), "services", "masterEngineRecomputeService.js"), "utf8");
  assert.ok(recomputeSrc.includes("recalculateClientPureRelational"));
  assert.ok(!recomputeSrc.includes("clientFormulaEngine"));
});

test("getCashEffectiveFormat & buildFinancialSheetRowData evaluate Cash CF shading dynamically", () => {
  // 1. Positive values (> 0) on Corp Tax (r0=18,60) & VAT (r0=20,62) receive #FFF2CC regardless of column;
  //    negative or 0 values stay white (including previously hardcoded cols 2, 9, 10, 19, 20, 23, 25, 31..36).
  for (const r0 of [18, 20, 60, 62]) {
    for (const c0 of [2, 5, 9, 10, 19, 20, 23, 25, 31, 36]) {
      assert.deepEqual(
        getCashEffectiveFormat(r0, c0, { cellValue: 250 }).backgroundColor,
        { ...CREAM_ORANGE_RGB },
        `Expected #FFF2CC for positive r0=${r0}, c0=${c0}`
      );
      assert.deepEqual(
        getCashEffectiveFormat(r0, c0, { cellValue: -250 }).backgroundColor,
        { ...WHITE_RGB },
        `Expected white for negative r0=${r0}, c0=${c0}`
      );
      assert.deepEqual(
        getCashEffectiveFormat(r0, c0, { cellValue: 0 }).backgroundColor,
        { ...WHITE_RGB },
        `Expected white for zero r0=${r0}, c0=${c0}`
      );
    }
  }

  // 2. Legacy sentinel numbers (-1,000,000 / 50,000) no longer trigger yellow placeholder fill
  assert.deepEqual(getCashEffectiveFormat(18, 9, { cellValue: -1000000 }).backgroundColor, { ...WHITE_RGB });
  assert.deepEqual(getCashEffectiveFormat(60, 9, { cellValue: -1000000 }).backgroundColor, { ...WHITE_RGB });
  assert.deepEqual(getCashEffectiveFormat(20, 4, { cellValue: -1000000 }).backgroundColor, { ...WHITE_RGB });
  assert.deepEqual(getCashEffectiveFormat(20, 4, { cellValue: 50000 }).backgroundColor, { ...CREAM_ORANGE_RGB });
  assert.deepEqual(getCashEffectiveFormat(66, 4, { cellValue: 50000 }).backgroundColor, { ...CREAM_ORANGE_RGB });

  // 3. Static yellow Col B cells stay yellow when <= 0, and B19/B21/B61/B63 turn #FFF2CC when > 0
  for (const r0 of [3, 7, 11, 15]) {
    assert.deepEqual(getCashEffectiveFormat(r0, 1, { cellValue: 0 }).backgroundColor, { ...YELLOW_RGB });
    assert.deepEqual(getCashEffectiveFormat(r0, 1, { cellValue: 100 }).backgroundColor, { ...YELLOW_RGB });
  }
  for (const r0 of [18, 20, 60, 62]) {
    assert.deepEqual(getCashEffectiveFormat(r0, 1, { cellValue: 0 }).backgroundColor, { ...YELLOW_RGB });
    assert.deepEqual(getCashEffectiveFormat(r0, 1, { cellValue: -500 }).backgroundColor, { ...YELLOW_RGB });
    assert.deepEqual(getCashEffectiveFormat(r0, 1, { cellValue: 500 }).backgroundColor, { ...CREAM_ORANGE_RGB });
  }

  // 4. Float dust (1e-12) and text ("VAT" on r0=64) must NOT trigger #FFF2CC
  assert.deepEqual(getCashEffectiveFormat(18, 5, { cellValue: 1e-12 }).backgroundColor, { ...WHITE_RGB });
  assert.deepEqual(getCashEffectiveFormat(64, 3, { cellValue: "VAT" }).backgroundColor, { ...WHITE_RGB });

  // 5. Table 2 range B61:AK68 (r0=60..67) follows > 0 -> #FFF2CC (e.g. r0=61, 63, 65)
  for (const r0 of [61, 63, 65]) {
    assert.deepEqual(getCashEffectiveFormat(r0, 4, { cellValue: 120 }).backgroundColor, { ...CREAM_ORANGE_RGB });
    assert.deepEqual(getCashEffectiveFormat(r0, 4, { cellValue: -120 }).backgroundColor, { ...WHITE_RGB });
  }

  // 6. Opening balance rows 4 & 45 (r0=3, 44, c0>=2) turn pink iff valuesGrid[35][c0-1] is non-blank (incl 0)
  const valuesGrid = Array.from({ length: 76 }, () => new Array(37).fill(""));
  valuesGrid[0][1] = "Apr 25";
  valuesGrid[0][2] = "May 25";
  valuesGrid[0][3] = "Jun 25";
  valuesGrid[18][2] = 450; // Table 1 Corp Tax May 25 -> #FFF2CC
  valuesGrid[18][9] = -1000000; // Legacy sentinel no longer triggers #FFFF00
  valuesGrid[20][3] = -300; // Table 1 VAT Jun 25 -> white
  valuesGrid[62][2] = 100; // Table 2 VAT May 25 -> #FFF2CC
  valuesGrid[35][1] = 0; // Actual closing balance Col B = 0 (non-blank) -> Col C (c0=2) opening pink
  valuesGrid[35][2] = ""; // Actual closing balance Col C blank -> Col D (c0=3) opening white

  const rowData = buildFinancialSheetRowData(
    {
      values_grid: valuesGrid,
      formulas_grid: valuesGrid,
      notes_grid: {
        __bg_colors: {
          "18:2": { red: 0.8509804, green: 0.91764706, blue: 0.827451 },
        },
      },
    },
    "Cash",
    { startRow0: 0, endRow0: 75, startCol0: 0, endCol0: 36, includeFormulas: true }
  );

  assert.deepEqual(rowData[3].values[2].effectiveFormat.backgroundColor, { ...ACTUAL_OPENING_PINK_RGB });
  assert.deepEqual(rowData[44].values[2].effectiveFormat.backgroundColor, { ...ACTUAL_OPENING_PINK_RGB });
  assert.deepEqual(rowData[3].values[3].effectiveFormat.backgroundColor, { ...WHITE_RGB });
  assert.deepEqual(rowData[44].values[3].effectiveFormat.backgroundColor, { ...WHITE_RGB });
  assert.deepEqual(rowData[18].values[9].effectiveFormat.backgroundColor, { ...WHITE_RGB });
  assert.deepEqual(rowData[20].values[3].effectiveFormat.backgroundColor, { ...WHITE_RGB });
  assert.deepEqual(rowData[62].values[2].effectiveFormat.backgroundColor, { ...CREAM_ORANGE_RGB });
  assert.equal(cashRgbToCss(rowData[62].values[2].effectiveFormat.backgroundColor), "rgb(255,242,204)");

  // 7. notes_grid.__bg_colors (Cashflow Recon resolved green) overrides getCashEffectiveFormat
  assert.deepEqual(rowData[18].values[2].effectiveFormat.backgroundColor, {
    red: 0.8509804,
    green: 0.91764706,
    blue: 0.827451,
  });
});
