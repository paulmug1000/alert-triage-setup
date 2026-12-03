import test from "node:test";
import assert from "node:assert/strict";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { makeSyntheticUuid, makeClientRowRecord } from "./fixtures/format-v2-snapshots.mjs";

const {
  parsePayrollNumber,
  parseOptionalPayrollNumber,
  normalizePayrollEmployee,
  extractJsonObjectFromModelText,
  computePreviousYearMonthKey,
  evaluatePayrollPreWriteChecks,
  buildPayrollValidationReport,
} = await import("../../services/payrollImportValidation.js");

const { importPayrollMonthDirect } = await import("../../services/relationalViewsService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineService.js");
const { invalidateClientNativeCalcCache } = await import("../../services/nativeClientCalcService.js");

function buildElevenLikeFailingExtraction() {
  return {
    period: "Nov 2026",
    detectedColumns: [
      "Name", "Surname", "Gross Pay", "Taxable gross", "Tax", "NIC-able gross",
      "Employee NICs", "Student + Postgrad Loan deduction", "Take-home pay",
      "Employer NICs", "Employer pension", "Cost to employer", "Total Statutory Pay",
      "Total Attachment Order deductions", "Employee pension", "Employee AVCs",
      "Employer AVCs", "After-tax + after-NIC deductions", "Non-taxable + non-NIC-able additions",
    ],
    totalsSource: "document",
    totals: {
      grossPay: 16880.83,
      eeNic: 873.99,
      erNic: 2281.93,
      studLoan: 154.0,
      eePension: 0,
      erPension: 274.54,
      paye: 2571.54,
      takeHomePay: 12915.24,
      afterTaxDeductions: 366.06,
      nonTaxableAdditions: 0,
    },
    employees: [
      {
        originalName: "Ben Burgess",
        mappedName: "Ben Burgess",
        grossPay: 1047.5,
        eeNic: 0,
        erNic: 157.13,
        studLoan: 0,
        eePension: 0,
        erPension: 0,
        paye: 0,
        takeHomePay: 1047.5,
        afterTaxDeductions: 0,
        nonTaxableAdditions: 0,
      },
      {
        originalName: "Rebecca Jones",
        mappedName: "Rebecca Jones",
        grossPay: 4166.67,
        eeNic: 249.49,
        erNic: 562.45,
        studLoan: 154.0,
        eePension: 0,
        erPension: 0,
        paye: 623.6,
        takeHomePay: 3139.58,
        afterTaxDeductions: 0,
        nonTaxableAdditions: 0,
      },
      {
        originalName: "Jonathan MacKinnon",
        mappedName: "Jonathan MacKinnon",
        grossPay: 4833.33,
        eeNic: 264.17,
        erNic: 662.45,
        studLoan: 0,
        eePension: 0,
        erPension: 110.07,
        paye: 886.87,
        takeHomePay: 3535.53,
        afterTaxDeductions: 146.76,
        nonTaxableAdditions: 0,
      },
      {
        originalName: "Jacob Redman",
        mappedName: "Jake Redman",
        grossPay: 2333.33,
        eeNic: 102.83,
        erNic: 287.45,
        studLoan: 0,
        eePension: 0,
        erPension: 54.4,
        paye: 291.8,
        takeHomePay: 1866.16,
        afterTaxDeductions: 72.54,
        nonTaxableAdditions: 0,
      },
      {
        originalName: "Stephen Salt",
        mappedName: "Stephan Salt",
        grossPay: 4500.0,
        eeNic: 257.5,
        erNic: 612.45,
        studLoan: 0,
        eePension: 0,
        erPension: 110.07,
        paye: 769.27,
        takeHomePay: 3326.47,
        afterTaxDeductions: 146.76,
        nonTaxableAdditions: 0,
      },
    ],
  };
}

function buildElevenCorrectedExtraction() {
  const base = buildElevenLikeFailingExtraction();
  return {
    ...base,
    totals: { ...base.totals, eePension: 366.06 },
    employees: base.employees.map((e) => {
      if (e.mappedName === "Jonathan MacKinnon") return { ...e, eePension: 146.76 };
      if (e.mappedName === "Jake Redman") return { ...e, eePension: 72.54 };
      if (e.mappedName === "Stephan Salt") return { ...e, eePension: 146.76 };
      return e;
    }),
  };
}

test("cat6-payroll-import-validation: extractJsonObjectFromModelText handles bare, fenced with prose braces, and malformed outputs", () => {
  resetOfflineHarness();

  const bare = '{"period":"Nov 2026","employees":[]}';
  assert.deepEqual(extractJsonObjectFromModelText(bare), { period: "Nov 2026", employees: [] });

  const withProseBracesAndFence = [
    "Self-check: { gross: 4833.33 } vs takeHomePay { 3535.53 }",
    "```json",
    '{"period": "Nov 2026", "totalsSource": "document", "employees": [{"mappedName": "Stephan Salt", "eePension": 146.76}]}',
    "```",
  ].join("\n");
  const parsedFence = extractJsonObjectFromModelText(withProseBracesAndFence);
  assert.equal(parsedFence.period, "Nov 2026");
  assert.equal(parsedFence.employees[0].eePension, 146.76);

  // Unfenced prose with leading stray braces should still recover via backward brace matching
  const unfencedWithStrayBrace =
    'Note: column {Cost to employer} skipped.\n{"period": "Nov 2026", "employees": []}';
  assert.deepEqual(extractJsonObjectFromModelText(unfencedWithStrayBrace), { period: "Nov 2026", employees: [] });

  assert.throws(() => extractJsonObjectFromModelText("No JSON here at all"), /malformed JSON/i);
  assert.throws(() => extractJsonObjectFromModelText(""), /malformed JSON/i);
});

test("cat6-payroll-import-validation: normalizePayrollEmployee preserves null vs 0 optional fields and Class 1 + 1A erNic", () => {
  resetOfflineHarness();

  assert.equal(parsePayrollNumber("£1,234.56"), 1234.56);
  assert.equal(parseOptionalPayrollNumber(undefined), null);
  assert.equal(parseOptionalPayrollNumber(null), null);
  assert.equal(parseOptionalPayrollNumber("null"), null);
  assert.equal(parseOptionalPayrollNumber("£0.00"), 0);

  const omitted = normalizePayrollEmployee({
    grossPay: "£2,000.00",
    erNicClass1: "120.50",
    erNicClass1a: "15.25",
    ee_pension: "0",
    paye: "150",
  });
  assert.equal(omitted.grossPay, 2000);
  assert.equal(omitted.erNic, 135.75);
  assert.equal(omitted.eePension, 0);
  assert.equal(omitted.paye, 150);
  assert.equal(omitted.takeHomePay, null);
  assert.equal(omitted.afterTaxDeductions, null);
  assert.equal(omitted.nonTaxableAdditions, null);

  const withAliases = normalizePayrollEmployee({
    salary: 3000,
    net_pay: "£0.00",
    after_tax_deductions: "£72.54",
    non_taxable_additions: "£50.00",
  });
  assert.equal(withAliases.takeHomePay, 0);
  assert.equal(withAliases.afterTaxDeductions, 72.54);
  assert.equal(withAliases.nonTaxableAdditions, 50);

  assert.equal(computePreviousYearMonthKey("2026-11"), "2026-10");
  assert.equal(computePreviousYearMonthKey("2026-01"), "2025-12");
  assert.equal(computePreviousYearMonthKey("bad"), null);
});

test("cat6-payroll-import-validation: evaluatePayrollPreWriteChecks catches Eleven missing eePension even when afterTaxDeductions is present", () => {
  resetOfflineHarness();

  const badCheck = evaluatePayrollPreWriteChecks(buildElevenLikeFailingExtraction());
  assert.equal(badCheck.blockingCount, 3);
  assert.equal(badCheck.issues.filter((i) => i.code === "net_pay_mismatch").length, 3);
  assert.ok(badCheck.summaryLines.some((s) => s.includes("Jonathan MacKinnon") && s.includes("diff +146.76")));
  assert.ok(badCheck.summaryLines.some((s) => s.includes("Jake Redman") && s.includes("diff +72.54")));
  assert.ok(badCheck.summaryLines.some((s) => s.includes("Stephan Salt") && s.includes("diff +146.76")));

  const goodCheck = evaluatePayrollPreWriteChecks(buildElevenCorrectedExtraction());
  assert.equal(goodCheck.blockingCount, 0);
  assert.equal(goodCheck.issues.length, 0);

  const mismatchedTot = buildElevenCorrectedExtraction();
  mismatchedTot.totals.eePension = 999.99;
  const totCheck = evaluatePayrollPreWriteChecks(mismatchedTot);
  assert.ok(totCheck.blockingCount >= 1);
  assert.ok(totCheck.issues.some((i) => i.code === "document_totals_mismatch" && i.category === "eePension"));
});

test("cat6-payroll-import-validation: buildPayrollValidationReport flags blocking vs advisory cases and contains zero spreadsheet terms", () => {
  resetOfflineHarness();

  const failingData = buildElevenLikeFailingExtraction();
  const importedFromFailing = failingData.employees.map((e, i) => ({
    employeeUuid: makeSyntheticUuid(200 + i),
    name: e.mappedName,
    salary: e.grossPay,
    eeNic: e.eeNic,
    erNic: e.erNic,
    studLoan: e.studLoan,
    erPension: e.erPension,
    eePension: e.eePension,
    paye: e.paye,
    takeHomePay: e.takeHomePay,
    afterTaxDeductions: e.afterTaxDeductions,
    nonTaxableAdditions: e.nonTaxableAdditions,
    status: "matched",
    written: true,
  }));

  const columnsSummary = [
    { key: "salary", label: "Salary", importedTotal: 16880.83, sheetTotal: 16880.83, diff: 0, reconciled: true },
    { key: "eeNic", label: "Ee NICs", importedTotal: 873.99, sheetTotal: 873.99, diff: 0, reconciled: true },
    { key: "erNic", label: "Er NICs", importedTotal: 2281.93, sheetTotal: 2281.93, diff: 0, reconciled: true },
    { key: "studLoan", label: "Student Loan", importedTotal: 154, sheetTotal: 154, diff: 0, reconciled: true },
    { key: "erPension", label: "Er Pension", importedTotal: 274.54, sheetTotal: 274.54, diff: 0, reconciled: true },
    { key: "eePension", label: "Ee Pension", importedTotal: 0, sheetTotal: 0, diff: 0, reconciled: true },
    { key: "paye", label: "PAYE", importedTotal: 2571.54, sheetTotal: 2571.54, diff: 0, reconciled: true },
  ];
  const totalsCheck = [
    { category: "grossPay", documentTotal: 16880.83, writtenTotal: 16880.83, diff: 0, reconciled: true },
    { category: "eeNic", documentTotal: 873.99, writtenTotal: 873.99, diff: 0, reconciled: true },
    { category: "erNic", documentTotal: 2281.93, writtenTotal: 2281.93, diff: 0, reconciled: true },
    { category: "studLoan", documentTotal: 154, writtenTotal: 154, diff: 0, reconciled: true },
    { category: "eePension", documentTotal: 366.06, writtenTotal: 0, diff: 366.06, reconciled: false },
    { category: "erPension", documentTotal: 274.54, writtenTotal: 274.54, diff: 0, reconciled: true },
    { category: "paye", documentTotal: 2571.54, writtenTotal: 2571.54, diff: 0, reconciled: true },
  ];

  const priorMap = new Map([
    ["jonathan mackinnon", { grossPay: 4833.33, eePension: 146.76, erPension: 110.07 }],
    ["stephan salt", { grossPay: 4500, eePension: 146.76, erPension: 110.07 }],
  ]);

  const report = buildPayrollValidationReport({
    extractedData: failingData,
    importedEmployees: importedFromFailing,
    columnsSummary,
    totalsCheck,
    totalsSource: "document",
    priorMonthByEmployee: priorMap,
    imageMeta: { type: "image", width: 1024, height: 330 },
    isAdmin: false,
  });

  assert.equal(report.hasBlockingValidationWarnings, true);
  assert.equal(report.allMatch, false);
  assert.equal(report.validationWarnings.filter((w) => w.code === "net_pay_mismatch").length, 3);
  assert.equal(report.validationWarnings.filter((w) => w.code === "pension_continuity_drop").length, 2);
  assert.equal(report.validationWarnings.filter((w) => w.code === "document_totals_mismatch").length, 1);
  assert.ok(report.validationWarnings.some((w) => w.code === "wide_image_upload_tip" && w.severity === "advisory"));

  // Ensure document totals were mapped to the right columnsSummary entries (Er vs Ee Pension order!)
  const eeCol = report.columnsSummary.find((c) => c.key === "eePension");
  const erCol = report.columnsSummary.find((c) => c.key === "erPension");
  assert.equal(eeCol.documentTotal, 366.06);
  assert.equal(eeCol.documentDiff, -366.06);
  assert.equal(eeCol.documentReconciled, false);
  assert.equal(erCol.documentTotal, 274.54);
  assert.equal(erCol.documentReconciled, true);

  // Rule 13: Zero spreadsheet terms in emitted warning strings
  for (const w of report.validationWarnings) {
    assert.ok(!/\b(sheet|spreadsheet|row\s*55|tab|cell)\b/i.test(w.message), `Leaked spreadsheet term in warning: ${w.message}`);
  }

  // Steady-state salary-sacrifice employee (erPension > 0, eePension === 0, prevEePension === 0, takeHomePay matches) -> advisory ONLY
  const salSacReport = buildPayrollValidationReport({
    extractedData: {
      period: "Nov 2026",
      detectedColumns: ["Name", "Gross", "Tax", "Ee NIC", "Take-home", "Er NIC", "Er Pension", "Ee Pension"],
      totalsSource: "document",
      totals: { grossPay: 2000, eeNic: 100, erNic: 150, studLoan: 0, eePension: 0, erPension: 43.36, paye: 200, takeHomePay: 1700 },
      employees: [
        { originalName: "Jennie Wright", mappedName: "Jennie Wright", grossPay: 2000, eeNic: 100, erNic: 150, studLoan: 0, eePension: 0, erPension: 43.36, paye: 200, takeHomePay: 1700 },
      ],
    },
    importedEmployees: [
      { employeeUuid: "j-1", name: "Jennie Wright", salary: 2000, eeNic: 100, erNic: 150, studLoan: 0, eePension: 0, erPension: 43.36, paye: 200, takeHomePay: 1700, status: "matched", written: true },
    ],
    columnsSummary: [
      { key: "salary", label: "Salary", importedTotal: 2000, sheetTotal: 2000, diff: 0, reconciled: true },
      { key: "eeNic", label: "Ee NICs", importedTotal: 100, sheetTotal: 100, diff: 0, reconciled: true },
      { key: "erNic", label: "Er NICs", importedTotal: 150, sheetTotal: 150, diff: 0, reconciled: true },
      { key: "studLoan", label: "Student Loan", importedTotal: 0, sheetTotal: 0, diff: 0, reconciled: true },
      { key: "erPension", label: "Er Pension", importedTotal: 43.36, sheetTotal: 43.36, diff: 0, reconciled: true },
      { key: "eePension", label: "Ee Pension", importedTotal: 0, sheetTotal: 0, diff: 0, reconciled: true },
      { key: "paye", label: "PAYE", importedTotal: 200, sheetTotal: 200, diff: 0, reconciled: true },
    ],
    totalsCheck: [
      { category: "grossPay", documentTotal: 2000, writtenTotal: 2000, diff: 0, reconciled: true },
      { category: "eeNic", documentTotal: 100, writtenTotal: 100, diff: 0, reconciled: true },
      { category: "erNic", documentTotal: 150, writtenTotal: 150, diff: 0, reconciled: true },
      { category: "studLoan", documentTotal: 0, writtenTotal: 0, diff: 0, reconciled: true },
      { category: "eePension", documentTotal: 0, writtenTotal: 0, diff: 0, reconciled: true },
      { category: "erPension", documentTotal: 43.36, writtenTotal: 43.36, diff: 0, reconciled: true },
      { category: "paye", documentTotal: 200, writtenTotal: 200, diff: 0, reconciled: true },
    ],
    totalsSource: "document",
    priorMonthByEmployee: new Map([["jennie wright", { grossPay: 2000, eePension: 0, erPension: 43.36 }]]),
    imageMeta: { type: "text" },
    isAdmin: false,
  });

  assert.equal(salSacReport.hasBlockingValidationWarnings, false);
  assert.equal(salSacReport.allMatch, true);
  assert.equal(salSacReport.advisoryValidationCount, 1);
  assert.equal(salSacReport.validationWarnings[0].code, "er_without_ee_pension");
  assert.ok(!salSacReport.validationWarnings.some((w) => w.code === "wide_image_upload_tip"));

  // Non-taxable additions explain the gap cleanly -> advisory only
  const additionsReport = buildPayrollValidationReport({
    extractedData: {
      period: "Nov 2026",
      totalsSource: "calculated",
      employees: [
        { originalName: "Alex", mappedName: "Alex", grossPay: 2000, eeNic: 100, erNic: 150, studLoan: 0, eePension: 80, erPension: 60, paye: 200, takeHomePay: 1670, nonTaxableAdditions: 50 },
      ],
    },
    importedEmployees: [
      { name: "Alex", salary: 2000, eeNic: 100, erNic: 150, studLoan: 0, eePension: 80, erPension: 60, paye: 200, takeHomePay: 1670, nonTaxableAdditions: 50, status: "matched", written: true },
    ],
    columnsSummary: [],
    totalsCheck: [],
    totalsSource: "calculated",
    isAdmin: true,
  });
  assert.equal(additionsReport.hasBlockingValidationWarnings, false);
  assert.equal(additionsReport.validationWarnings[0].code, "non_taxable_additions_present");
});

test("cat6-payroll-import-validation: importPayrollMonthDirect flags prior-month pension continuity drop in relational mode", async () => {
  const clientName = "Client Cat6 Payroll Continuity";
  const clientId = makeSyntheticUuid(2200);
  const clientSheetId = "sheet-cat6-payroll-client";
  const masterSheetId = "sheet-cat6-payroll-master";
  const colCount = 30;
  const rowCount = 362;
  const vals = Array.from({ length: rowCount }, () => new Array(colCount).fill(""));
  const forms = Array.from({ length: rowCount }, () => new Array(colCount).fill(""));

  const colLet = (c) => (c < 26 ? String.fromCharCode(65 + c) : `A${String.fromCharCode(65 + c - 26)}`);
  vals[0][11] = "Oct 26";
  vals[0][18] = "Nov 26";
  vals[152][12] = 46296; // 2026-10-01
  vals[152][13] = 46326; // 2026-10-31
  vals[152][19] = 46327; // 2026-11-01
  vals[152][20] = 46356; // 2026-11-30

  for (let c = 11; c <= 24; c++) {
    const L = colLet(c);
    forms[54][c] = `=SUM(${L}4:${L}53)`;
    forms[354][c] = `=SUM(${L}304:${L}353)`;
  }

  for (const sc of [0, 2, 3, 4, 6, 7, 8]) {
    const L = colLet(sc);
    forms[153][sc] = `=${L}4`;
    forms[303][sc] = `=${L}4`;
  }
  for (const [baseC, endHdrC] of [[11, 13], [18, 20]]) {
    const salL = colLet(baseC);
    const endHdrL = colLet(endHdrC);
    forms[153][baseC + 0] = `=IF(OR($E154="",$E154>${endHdrL}$153),"",$C154/12)`;
    forms[153][baseC + 1] = `=IF(${salL}154="","",0)`;
    forms[153][baseC + 2] = `=IF(${salL}154="","",0)`;
    forms[153][baseC + 3] = `=IF(${salL}154="","",0)`;
    forms[153][baseC + 4] = `=IF(${salL}154="","",IF($I154="Yes",146.76,0))`;
    forms[153][baseC + 5] = `=IF(${salL}154="","",IF($I154="Yes",110.07,0))`;
    forms[153][baseC + 6] = `=IF(${salL}154="","",769.27)`;
    for (let k = 0; k < 7; k++) {
      const L = colLet(baseC + k);
      forms[303][baseC + k] = `=IF(${L}4="",${L}154,${L}4)`;
    }
  }

  const empId = makeSyntheticUuid(2201);
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: {
            client_compute_mode: "native",
            calc_exec_mode: "relational",
            inputs_mode: "relational",
            inputs_read_mode: "relational",
            jobs_write_mode: "relational_direct",
            sheet_bridge_mode: "off",
          },
        }),
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "KeyInfo",
          row_count: 10,
          col_count: 10,
          base_values_grid: Array.from({ length: 10 }, () => new Array(10).fill("")),
          formulas_blueprint: Array.from({ length: 10 }, () => new Array(10).fill("")),
          notes_meta: {},
          blueprint_format_version: 2,
          updated_at: "2026-12-01T00:00:00.000Z",
        },
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Salaries",
          row_count: rowCount,
          col_count: colCount,
          base_values_grid: vals,
          formulas_blueprint: forms,
          notes_meta: {},
          blueprint_format_version: 2,
          updated_at: "2026-12-01T00:00:00.000Z",
        },
      ],
      pulse_employees: [
        {
          id: empId,
          client_id: clientId,
          client_name: clientName,
          sort_order: 0,
          sheet_row_num: 4,
          employee_name: "Stephan Salt",
          role_title: "Director",
          fte_salary: 54000,
          fte: 1,
          start_date: "01/04/2025",
          end_date: "",
          delivery_pct: 1,
          student_loan_plan: "No",
          pension_pct: "Yes",
          raw_scalars: { 0: "Stephan Salt", 2: 54000, 3: 1, 4: 45748, 6: 1, 7: "No", 8: "Yes" },
          monthly_overrides: { 11: 4500, 12: 257.5, 13: 612.45, 14: 0, 15: 146.76, 16: 110.07, 17: 769.27 },
          monthly_forecasts: {},
          monthly_effective: { 0: "Stephan Salt", 2: 54000, 3: 1, 4: 45748, 6: 1, 7: "No", 8: "Yes" },
          monthly_ym_overrides: {
            "2026-10:salary": 4500,
            "2026-10:ee_nic": 257.5,
            "2026-10:er_nic": 612.45,
            "2026-10:student_loan": 0,
            "2026-10:ee_pension": 146.76,
            "2026-10:er_pension": 110.07,
            "2026-10:paye": 769.27,
          },
          monthly_ym_forecasts: {},
          monthly_ym_effective: {},
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        },
      ],
      pulse_nb_to_find: [
        {
          id: makeSyntheticUuid(2299),
          client_id: clientId,
          client_name: clientName,
          reconciled_rollups: {
            tabHeaders: { Salaries: vals[0].map((v) => String(v ?? "")) },
            _salariesRollups: {
              rowCount,
              rows: { 0: { 11: "Oct 26", 18: "Nov 26" }, 152: { 12: 46296, 13: 46326, 19: 46327, 20: 46356 }, 354: {} },
            },
          },
          salaries_rollups: {
            rowCount,
            rows: { 0: { 11: "Oct 26", 18: "Nov 26" }, 152: { 12: 46296, 13: 46326, 19: 46327, 20: 46356 }, 354: {} },
          },
          outgoings_rollups: {},
          budget_rollups: {},
        },
      ],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  // Bad Nov 26 import: eePension missing (0) while Oct 26 had 146.76 and Nov 26 erPension is 110.07
  const badRes = await importPayrollMonthDirect({
    clientSheetId,
    clientName,
    targetMonthStr: "Nov 26",
    allEmployeeNames: ["Stephan Salt"],
    imageMeta: { type: "image", width: 1024, height: 330 },
    extractedData: {
      period: "Nov 2026",
      totalsSource: "document",
      totals: {
        grossPay: 4500,
        eeNic: 257.5,
        erNic: 612.45,
        studLoan: 0,
        eePension: 146.76,
        erPension: 110.07,
        paye: 769.27,
        takeHomePay: 3326.47,
      },
      employees: [
        {
          originalName: "Stephen Salt",
          mappedName: "Stephan Salt",
          grossPay: 4500,
          eeNic: 257.5,
          erNic: 612.45,
          studLoan: 0,
          eePension: 0,
          erPension: 110.07,
          paye: 769.27,
          takeHomePay: 3326.47,
        },
      ],
    },
  });

  assert.equal(badRes.handled, true);
  assert.equal(badRes.writeSuccess, true);
  assert.equal(badRes.hasBlockingValidationWarnings, true);
  assert.equal(badRes.allMatch, false);
  assert.ok(badRes.validationWarnings.some((w) => w.code === "pension_continuity_drop"));
  assert.ok(badRes.validationWarnings.some((w) => w.code === "net_pay_mismatch"));
  assert.ok(badRes.validationWarnings.some((w) => w.code === "document_totals_mismatch"));

  // Corrected Nov 26 import passes cleanly with 0 blocking warnings
  const goodRes = await importPayrollMonthDirect({
    clientSheetId,
    clientName,
    targetMonthStr: "Nov 26",
    allEmployeeNames: ["Stephan Salt"],
    extractedData: {
      period: "Nov 2026",
      totalsSource: "document",
      totals: {
        grossPay: 4500,
        eeNic: 257.5,
        erNic: 612.45,
        studLoan: 0,
        eePension: 146.76,
        erPension: 110.07,
        paye: 769.27,
        takeHomePay: 3326.47,
      },
      employees: [
        {
          originalName: "Stephen Salt",
          mappedName: "Stephan Salt",
          grossPay: 4500,
          eeNic: 257.5,
          erNic: 612.45,
          studLoan: 0,
          eePension: 146.76,
          erPension: 110.07,
          paye: 769.27,
          takeHomePay: 3326.47,
        },
      ],
    },
  });

  assert.equal(goodRes.hasBlockingValidationWarnings, false);
  assert.equal(goodRes.allMatch, true);
  assert.equal(goodRes.validationWarnings.length, 0);
});
