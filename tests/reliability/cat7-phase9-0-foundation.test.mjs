import test from "node:test";
import assert from "node:assert/strict";

const {
  computeFyCalendar,
  monthYmToCashColIdx,
  cashColIdxToYm,
  monthlyTabColIdxToYm,
  ymToMonthlyTabColIdx,
  extractPayrollTaxTablesFromKeyInfoGrid,
  extractTypedKeyInfoFromGrids,
} = await import("../../services/tenantKeyInfoService.js");

const {
  compileA1FormulaToSemantic,
  renderSemanticFormulaToA1,
  evaluateSemanticFormula,
  colLetterToIdx0,
  colIdx0ToLetter,
} = await import("../../services/semanticFormulaService.js");

function buildRealisticKeyInfoGrid() {
  const grid = Array.from({ length: 150 }, () => new Array(60).fill(""));
  grid[0][0] = "v9.0";
  grid[0][1] = "Test Agency";
  grid[1][1] = 45748; // 2025-04-01
  grid[1][4] = 4;
  grid[1][5] = 1;
  grid[2][8] = "No";

  // Secrets in R2:U3 and X35 — MUST NEVER BE EXTRACTED
  grid[1][17] = "SECRET_XERO_CLIENT_ID_99999999";
  grid[2][17] = "SECRET_XERO_CLIENT_SECRET_999999";
  grid[1][19] = "SECRET_QB_CLIENT_ID_99999999";
  grid[2][19] = "SECRET_QB_CLIENT_SECRET_999999";
  grid[34][23] = "SECRET_AZURE_CLIENT_SECRET_99999";

  // Non-secret scalars
  grid[3][3] = "£";
  grid[4][3] = ",";
  grid[5][1] = "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec";
  grid[6][1] = "Feb, May, Aug, Nov, Feb";
  grid[7][1] = "Accrual";
  grid[7][3] = "Contractors";
  grid[7][5] = "Whole";
  grid[8][1] = 0.2;
  grid[9][1] = "Transfers";
  grid[10][5] = 0.1;
  grid[11][1] = "Monthly";
  grid[14][1] = "Revenue";
  grid[16][1] = "GBP";
  grid[17][1] = "Yes";
  grid[18][1] = 10500;
  grid[19][1] = "Notes metadata";
  grid[20][1] = "Yes";
  grid[20][3] = 1;
  grid[21][1] = 7.5;
  grid[3][16] = "Xero";
  grid[7][16] = "HubSpot";
  grid[8][16] = "Pipeline";

  // Bank accounts H12:I14
  grid[11][7] = "Current account";
  grid[11][8] = "bank-uuid-1";
  grid[22][7] = "Directors Loan";
  grid[22][8] = "noncash-uuid-1";

  // Payroll tax table 26a/b/c & 27a/b/c (rows 77..102 => r0 = 76..101)
  grid[76][1] = "26a";
  grid[76][2] = "26b";
  grid[76][3] = "26c";
  grid[76][4] = "27a";
  grid[76][5] = "27b";
  grid[76][6] = "27c";

  // Offset 3 -> r0=78 (Primary threshold)
  grid[78][1] = 1048;
  grid[79][1] = 4189;
  grid[79][2] = 0.08;
  grid[79][3] = 251;
  grid[80][2] = 0.02;
  grid[82][1] = 417;
  grid[83][2] = 0.15;
  grid[86][1] = 2728;
  grid[86][2] = 0.09;
  grid[89][1] = 520;
  grid[90][1] = 4189;
  grid[91][2] = 0.05;
  grid[92][2] = 0.03;
  grid[95][1] = 1048;
  grid[96][1] = 4189;
  grid[96][2] = 0.2;
  grid[96][3] = 628;
  grid[97][1] = 10428;
  grid[97][2] = 0.4;
  grid[97][3] = 2496;
  grid[98][2] = 0.45;
  grid[99][1] = 8333;
  grid[100][1] = 10428;
  grid[100][3] = 1048;
  grid[101][1] = 0.5;

  // Duplicate into 27a/b/c
  for (let r0 = 78; r0 <= 101; r0++) {
    grid[r0][4] = grid[r0][1];
    grid[r0][5] = grid[r0][2];
    grid[r0][6] = grid[r0][3];
  }

  // Non-secret CRM config in X11..X41
  grid[10][23] = "https://docs.google.com/spreadsheets/d/crm123";
  grid[11][23] = "Deals";
  grid[13][23] = "2";
  grid[32][23] = "tenant-uuid";
  grid[33][23] = "client-uuid";

  // KPI rules + portal flags
  grid[122][1] = 0.495;
  grid[142][1] = "Yes";
  grid[143][1] = "Yes";

  return grid;
}

test("computeFyCalendar handles serials, ISO, display strings, leap years & UK tax years", () => {
  const fromSerial = computeFyCalendar(45748); // 2025-04-01
  assert.equal(fromSerial.fyStartYm, "2025-04");
  assert.equal(fromSerial.months.length, 36);
  assert.equal(fromSerial.months[0].ym, "2025-04");
  assert.equal(fromSerial.months[0].ukTaxYearCode, "26");
  assert.equal(fromSerial.months[11].ym, "2026-03");
  assert.equal(fromSerial.months[11].ukTaxYearCode, "26");
  assert.equal(fromSerial.months[12].ym, "2026-04");
  assert.equal(fromSerial.months[12].ukTaxYearCode, "27");
  assert.equal(fromSerial.months[35].ym, "2028-03");

  // Leap year Feb 2024
  const leap = computeFyCalendar("2024-01-01");
  assert.equal(leap.months[1].ym, "2024-02");
  assert.equal(leap.months[1].daysInMonth, 29);

  // Display month-year string
  const disp = computeFyCalendar("Jan 25");
  assert.equal(disp.fyStartYm, "2025-01");
  assert.equal(disp.months[0].ukTaxYearCode, "25");
  assert.equal(disp.months[3].ukTaxYearCode, "26");

  // Bidirectional Cash & Monthly col mapping
  assert.equal(monthYmToCashColIdx("2025-04", fromSerial), 1);
  assert.equal(monthYmToCashColIdx("2026-06", fromSerial), 15); // col P
  assert.equal(cashColIdxToYm(15, fromSerial), "2026-06");
  assert.equal(monthlyTabColIdxToYm(6, fromSerial), "2025-04");
  assert.equal(monthlyTabColIdxToYm(21, fromSerial), "2026-04");
  assert.equal(ymToMonthlyTabColIdx("2026-04", fromSerial), 21);
});

test("extractTypedKeyInfoFromGrids parses tax tables & guarantees zero secret leakage", () => {
  const grid = buildRealisticKeyInfoGrid();
  const tables = extractPayrollTaxTablesFromKeyInfoGrid(grid);
  assert.ok(tables["26"]);
  assert.ok(tables["27"]);
  assert.equal(tables["26"].eeNicPrimaryThreshold, 1048);
  assert.equal(tables["26"].eeNicRateMain, 0.08);
  assert.equal(tables["26"].erNicRateAboveSt, 0.15);
  assert.equal(tables["26"].payeAdditionalRate, 0.45);

  const extracted = extractTypedKeyInfoFromGrids({
    clientId: "11111111-1111-1111-1111-111111111111",
    clientName: "Test Agency",
    clientKeyInfoGrid: grid,
  });

  assert.equal(extracted.vat_rate, 0.2);
  assert.equal(extracted.tax_payment_method, "Transfers");
  assert.equal(extracted.employment_allowance_amount, 10500);
  assert.equal(extracted.profit_share_pct, 0.1);
  assert.equal(extracted.bank_account_details[0].name, "Current account");
  assert.equal(extracted.crm_connection_config.excel.hasAzureClientSecret, true);

  const serialized = JSON.stringify(extracted);
  assert.equal(serialized.includes("SECRET_XERO"), false);
  assert.equal(serialized.includes("SECRET_QB"), false);
  assert.equal(serialized.includes("SECRET_AZURE"), false);
});

test("semanticFormulaService compiles, round-trips and evaluates all live production patterns", () => {
  // Choose FY starting 2025-04 so col O=14(2026-05), P=15(2026-06), H=7(2025-10), M=12(2026-03), R=17(2026-08), Q=16(2026-07), K=10(2026-01), S=18(2026-09)
  const fyCal = computeFyCalendar("2025-04-01");

  const samples = [
    { a1: "=-O16-5028.11", expectedKind: "semantic_ref", colIdx: 14, rowIdx: 17 },
    { a1: "=-(2170+H19+H21)", expectedKind: "semantic_ref", colIdx: 7, rowIdx: 20 },
    { a1: "=59329.99-P6", expectedKind: "semantic_ref", colIdx: 15, rowIdx: 29 },
    { a1: "=-M19", expectedKind: "semantic_ref", colIdx: 12, rowIdx: 20 },
    { a1: "=P19", expectedKind: "semantic_ref", colIdx: 15, rowIdx: 20 },
    { a1: "=-4800-R19-R21", expectedKind: "semantic_ref", colIdx: 17, rowIdx: 22 },
    { a1: "=-(7715+K8)", expectedKind: "semantic_ref", colIdx: 10, rowIdx: 9 },
    { a1: "=-1104+1038", expectedKind: "pure_arithmetic", colIdx: 8, rowIdx: 20 },
    { a1: "=-Calcs!$AB$28", expectedKind: "standard_template", colIdx: 27, rowIdx: 14 },
    { a1: "=-Outgoings!G$250", expectedKind: "standard_template", colIdx: 1, rowIdx: 16 },
    { a1: '=IMPORTRANGE(KeyInfo!$G$1, "\'2610\'!X4")-K16', expectedKind: "semantic_ref", colIdx: 10, rowIdx: 17 },
    { a1: "=4862.5*2", expectedKind: "pure_arithmetic" },
    { a1: "=12000/1.2", expectedKind: "pure_arithmetic" },
    { a1: "=10387*3", expectedKind: "pure_arithmetic" },
  ];

  const metrics = {
    "cash.primary.other_expenses_outgoing:2026-05": -2000,
    "cash.primary.corporation_tax:2025-10": -1000,
    "cash.primary.vat:2025-10": -500,
    "cash.primary.confirmed_cash_incoming:2026-06": 40000,
    "cash.primary.corporation_tax:2026-03": -3000,
    "cash.primary.corporation_tax:2026-06": -3000,
    "cash.primary.corporation_tax:2026-08": -100,
    "cash.primary.vat:2026-08": -200,
    "cash.primary.salaries_outgoing:2026-01": -5000,
    "calcs.confirmed_direct_costs_out:2027-06": 1250,
    "outgoings.other_expenses_total:2025-04": 900,
    "recon.2610.cell:X4": -6100,
    "cash.primary.other_expenses_outgoing:2026-01": -4000,
  };

  for (const s of samples) {
    const compiled = compileA1FormulaToSemantic(s.a1, {
      contextTab: "Cash",
      fyCalendar: fyCal,
      rowIndex1: s.rowIdx || null,
      colIndex0: s.colIdx || null,
    });
    assert.equal(compiled.ok, true, `Failed compiling ${s.a1}`);
    assert.equal(compiled.kind, s.expectedKind, `Unexpected kind for ${s.a1}: ${compiled.kind}`);

    if (s.expectedKind === "semantic_ref" || s.expectedKind === "standard_template") {
      const rendered = renderSemanticFormulaToA1(compiled.semanticFormula, {
        contextTab: "Cash",
        fyCalendar: fyCal,
      });
      assert.equal(rendered.ok, true, `Failed rendering ${compiled.semanticFormula}`);
      assert.equal(
        rendered.a1Formula.replace(/\s+/g, "").toUpperCase(),
        s.a1.replace(/\s+/g, "").toUpperCase()
      );
    }

    const ev = evaluateSemanticFormula(compiled.semanticFormula, (k) => metrics[k] ?? 0);
    assert.equal(ev.ok, true, `Eval failed for ${compiled.semanticFormula}: ${ev.error}`);
  }

  // Exact £0.00 numeric verification
  const elevenExp = compileA1FormulaToSemantic("=-O16-5028.11", { contextTab: "Cash", fyCalendar: fyCal });
  assert.equal(
    elevenExp.semanticFormula,
    "=-@{cash.primary.other_expenses_outgoing:2026-05}-5028.11"
  );
  const elevenVal = evaluateSemanticFormula(elevenExp.semanticFormula, (k) => metrics[k]);
  assert.ok(Math.abs(elevenVal.value - -3028.11) < 1e-9); // -(-2000) - 5028.11

  const anrprExp = compileA1FormulaToSemantic('=IMPORTRANGE(KeyInfo!$G$1, "\'2610\'!X4")-K16', {
    contextTab: "Cash",
    fyCalendar: fyCal,
  });
  const anrprVal = evaluateSemanticFormula(anrprExp.semanticFormula, (k) => metrics[k]);
  assert.equal(anrprVal.value, -2100); // -6100 - (-4000)

  // Stage 9.0 closure patterns: Cash SUM(row19:row21), Salaries C5 self-ref, Budget cross-month ref, Outgoings/Budget/NBtoFind templates
  const cashSumExp = compileA1FormulaToSemantic("=-(5583.89+sum(L19:L21))", { contextTab: "Cash", fyCalendar: fyCal });
  assert.equal(cashSumExp.kind, "semantic_ref");
  assert.equal(cashSumExp.semanticFormula, "=-(5583.89+sum(@{cash.primary.corporation_tax..vat:2026-02}))");
  const cashSumBack = renderSemanticFormulaToA1(cashSumExp.semanticFormula, { contextTab: "Cash", fyCalendar: fyCal });
  assert.equal(cashSumBack.a1Formula.toUpperCase(), "=-(5583.89+SUM(L19:L21))");
  const cashSumVal = evaluateSemanticFormula(cashSumExp.semanticFormula, (k) => ({
    "cash.primary.corporation_tax:2026-02": -100,
    "cash.primary.corporation_tax_adjustment:2026-02": 20,
    "cash.primary.vat:2026-02": -50,
  }[k] ?? 0));
  assert.ok(Math.abs(cashSumVal.value - -(5583.89 - 130)) < 1e-9);

  const empExp = compileA1FormulaToSemantic("=(C5/52/5/8)*56", { contextTab: "Salaries", fyCalendar: fyCal, rowIndex1: 5 });
  assert.equal(empExp.kind, "semantic_ref");
  assert.equal(empExp.semanticFormula, "=(@{employee.fte_salary}/52/5/8)*56");
  assert.equal(
    renderSemanticFormulaToA1(empExp.semanticFormula, { contextTab: "Salaries", fyCalendar: fyCal, rowIndex1: 5 }).a1Formula,
    "=(C5/52/5/8)*56"
  );

  const budExp = compileA1FormulaToSemantic("=AK5*((W5/V5))", { contextTab: "Budget", fyCalendar: fyCal });
  assert.equal(budExp.kind, "semantic_ref");
  assert.equal(
    renderSemanticFormulaToA1(budExp.semanticFormula, { contextTab: "Budget", fyCalendar: fyCal }).a1Formula,
    "=AK5*((W5/V5))"
  );

  assert.equal(compileA1FormulaToSemantic("=G7-G15", { contextTab: "Budget" }).kind, "standard_template");
  assert.equal(
    compileA1FormulaToSemantic('=IF(AND(Performance!G$2="Forecast", G$300=""), -G226, 0)', { contextTab: "Outgoings" }).kind,
    "standard_template"
  );
  assert.equal(
    compileA1FormulaToSemantic('=If(A112=0,"", CONCATENATE("Making up CoS to ",A112*100,"%"))', { contextTab: "Outgoings" }).kind,
    "standard_template"
  );
  assert.equal(
    compileA1FormulaToSemantic("=if(AB11-Dashboard!AB4-Dashboard!AB5<0,0,AB11-Dashboard!AB4-Dashboard!AB5)", { contextTab: "NBtoFind" }).kind,
    "standard_template"
  );
});

test("semanticFormulaService enforces security limits, cycle detection & error handling", () => {
  // Cycle detection
  const cyclic = {
    a: "= @{b} + 10",
    b: "= @{a} + 20",
  };
  const cycRes = evaluateSemanticFormula("=@{a}", (k) => cyclic[k]);
  assert.equal(cycRes.ok, false);
  assert.equal(cycRes.error, "CYCLE_DETECTED");

  // Prototype pollution guard
  const protoRes = evaluateSemanticFormula("=@{cash.__proto__:2025-04}", () => 1);
  assert.equal(protoRes.ok, false);
  assert.equal(protoRes.error, "INVALID_REF");

  // Length guard
  const huge = "=" + "1+".repeat(3000) + "1";
  const lenRes = evaluateSemanticFormula(huge, () => 0);
  assert.equal(lenRes.ok, false);
  assert.equal(lenRes.error, "FORMULA_TOO_LONG");

  // Deep nesting guard
  const deep = "=" + "(".repeat(90) + "1" + ")".repeat(90);
  const depthRes = evaluateSemanticFormula(deep, () => 0);
  assert.equal(depthRes.ok, false);
  assert.equal(depthRes.error, "MAX_DEPTH_EXCEEDED");

  // Column helper round-trip
  assert.equal(colLetterToIdx0("AB"), 27);
  assert.equal(colIdx0ToLetter(27), "AB");
});
