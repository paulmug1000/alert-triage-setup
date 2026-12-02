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
  assert.ok(coreSrc.includes("phase9_calc_mode"));
  assert.ok(coreSrc.includes("phase9CalcMode"));
  const recomputeSrc = fs.readFileSync(path.join(process.cwd(), "services", "masterEngineRecomputeService.js"), "utf8");
  assert.ok(recomputeSrc.includes('ctx.phase9CalcMode === "pure_relational"'));
  assert.ok(recomputeSrc.includes('ctx.phase9CalcMode === "shadow"'));
});
