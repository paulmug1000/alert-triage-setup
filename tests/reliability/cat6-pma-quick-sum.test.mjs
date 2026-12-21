import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();

const {
  parseQuickSumCellText,
  extractCleanCellText,
  parseQuickSumElement,
  isCompatibleSumEntry,
  computeTableCellGrid,
  getCellsInTableRect,
  summarizeQuickSumEntries,
} = await import("../../utils/pmaQuickSum.js");

test("parseQuickSumCellText parses currencies, zeros, negatives, and percents while rejecting bare numbers", () => {
  // GBP / USD / EUR formats
  assert.deepEqual(parseQuickSumCellText("£1,234"), {
    value: 1234,
    unit: "currency",
    currencySymbol: "£",
    thousandsSeparator: ",",
    decimals: 0,
    explicitDecimals: 0,
  });
  assert.deepEqual(parseQuickSumCellText("£1,234.56"), {
    value: 1234.56,
    unit: "currency",
    currencySymbol: "£",
    thousandsSeparator: ",",
    decimals: 2,
    explicitDecimals: 2,
  });
  assert.equal(parseQuickSumCellText("-£1,234.56")?.value, -1234.56);
  assert.equal(parseQuickSumCellText("£-1,234.56")?.value, -1234.56);
  assert.equal(parseQuickSumCellText("(£1,234.56)")?.value, -1234.56);
  assert.equal(parseQuickSumCellText("£(1,234.56)")?.value, -1234.56);

  assert.deepEqual(parseQuickSumCellText("$500.00"), {
    value: 500,
    unit: "currency",
    currencySymbol: "$",
    thousandsSeparator: ",",
    decimals: 2,
    explicitDecimals: 2,
  });

  // European EUR formats
  assert.deepEqual(parseQuickSumCellText("€1.234,50"), {
    value: 1234.5,
    unit: "currency",
    currencySymbol: "€",
    thousandsSeparator: ".",
    decimals: 2,
    explicitDecimals: 2,
  });
  assert.equal(parseQuickSumCellText("-€1.234")?.value, -1234);
  assert.equal(parseQuickSumCellText("(€1.234,50)")?.value, -1234.5);
  assert.equal(parseQuickSumCellText("1.234,50 €")?.value, 1234.5);

  // Zero variants
  assert.equal(parseQuickSumCellText("£0")?.value, 0);
  assert.equal(parseQuickSumCellText("£0.00")?.value, 0);
  assert.equal(parseQuickSumCellText("£0.00")?.decimals, 2);
  assert.equal(parseQuickSumCellText("£-")?.value, 0);
  assert.equal(parseQuickSumCellText("$-")?.value, 0);
  assert.equal(parseQuickSumCellText("€-")?.value, 0);

  // Percentage formats
  assert.deepEqual(parseQuickSumCellText("25%"), {
    value: 25,
    unit: "percent",
    currencySymbol: "",
    thousandsSeparator: ",",
    decimals: 0,
    explicitDecimals: 0,
  });
  assert.deepEqual(parseQuickSumCellText("25.4%"), {
    value: 25.4,
    unit: "percent",
    currencySymbol: "",
    thousandsSeparator: ",",
    decimals: 1,
    explicitDecimals: 1,
  });
  assert.equal(parseQuickSumCellText("-12.5%")?.value, -12.5);
  assert.equal(parseQuickSumCellText("(5.0%)")?.value, -5);

  // Strict rejections (bare numbers, dates, IDs, dashes, mixed text)
  assert.equal(parseQuickSumCellText(""), null);
  assert.equal(parseQuickSumCellText("-"), null);
  assert.equal(parseQuickSumCellText("—"), null);
  assert.equal(parseQuickSumCellText("–"), null);
  assert.equal(parseQuickSumCellText("2026"), null);
  assert.equal(parseQuickSumCellText("1,234.56"), null);
  assert.equal(parseQuickSumCellText("12/05/2026"), null);
  assert.equal(parseQuickSumCellText("#1042"), null);
  assert.equal(parseQuickSumCellText("£500 (2 invoices)"), null);
  assert.equal(parseQuickSumCellText("50% off"), null);
  assert.equal(parseQuickSumCellText("£10\n£20"), null);
});

test("summarizeQuickSumEntries computes exact sums, averages, decimals, and clean copyValue", () => {
  const intSummary = summarizeQuickSumEntries([
    parseQuickSumCellText("£10"),
    parseQuickSumCellText("£11"),
  ]);
  assert.equal(intSummary.count, 2);
  assert.equal(intSummary.sum, 21);
  assert.equal(intSummary.average, 10.5);
  assert.equal(intSummary.formattedSum, "£21");
  assert.equal(intSummary.formattedAverage, "£10.50");
  assert.equal(intSummary.copyValue, "21");

  const fpSummary = summarizeQuickSumEntries([
    { value: 0.1, unit: "currency", currencySymbol: "£", thousandsSeparator: ",", decimals: 2, explicitDecimals: 2 },
    { value: 0.2, unit: "currency", currencySymbol: "£", thousandsSeparator: ",", decimals: 2, explicitDecimals: 2 },
  ]);
  assert.equal(fpSummary.formattedSum, "£0.30");
  assert.equal(fpSummary.formattedAverage, "£0.15");
  assert.equal(fpSummary.copyValue, "0.30");

  const zeroNet = summarizeQuickSumEntries([
    parseQuickSumCellText("-£10"),
    parseQuickSumCellText("£10"),
  ]);
  assert.equal(zeroNet.formattedSum, "£0");
  assert.equal(zeroNet.formattedAverage, "£0");
  assert.equal(zeroNet.copyValue, "0");

  const eurSummary = summarizeQuickSumEntries([
    parseQuickSumCellText("€1.234,50"),
    parseQuickSumCellText("€2.000,00"),
  ]);
  assert.equal(eurSummary.formattedSum, "€3.234,50");
  assert.equal(eurSummary.formattedAverage, "€1.617,25");
  assert.equal(eurSummary.copyValue, "3234.50");

  const pctSummary = summarizeQuickSumEntries([
    parseQuickSumCellText("10.0%"),
    parseQuickSumCellText("20.5%"),
  ]);
  assert.equal(pctSummary.formattedSum, "30.5%");
  assert.equal(pctSummary.formattedAverage, "15.3%");
  assert.equal(pctSummary.copyValue, "30.5%");
});

test("isCompatibleSumEntry permits matching units/currencies and rejects mismatches", () => {
  const gbp1 = parseQuickSumCellText("£100");
  const gbp2 = parseQuickSumCellText("£250.50");
  const eur = parseQuickSumCellText("€100");
  const usd = parseQuickSumCellText("$100");
  const pct = parseQuickSumCellText("20%");

  assert.equal(isCompatibleSumEntry(gbp1, gbp2), true);
  assert.equal(isCompatibleSumEntry(pct, parseQuickSumCellText("35.5%")), true);
  assert.equal(isCompatibleSumEntry(gbp1, eur), false);
  assert.equal(isCompatibleSumEntry(gbp1, usd), false);
  assert.equal(isCompatibleSumEntry(gbp1, pct), false);
});

test("getCellsInTableRect handles forward drag, reverse drag, colSpan, and rowSpan", () => {
  const c00 = { id: "0,0" };
  const c01 = { id: "0,1" };
  const c02 = { id: "0,2" };
  const c10 = { id: "1,0", rowSpan: 2 };
  const c11 = { id: "1,1", colSpan: 2 };
  const c21 = { id: "2,1" };
  const c22 = { id: "2,2" };

  const rows = [
    { cells: [c00, c01, c02] },
    { cells: [c10, c11] },
    { cells: [c21, c22] },
  ];

  const grid = computeTableCellGrid(rows);

  // Forward drag c01 -> c22 covers cols 1..2 across rows 0..2
  assert.deepEqual(
    getCellsInTableRect(grid, c01, c22).map((c) => c.id),
    ["0,1", "0,2", "1,1", "2,1", "2,2"]
  );

  // Reverse drag c22 -> c01 produces identical visual order
  assert.deepEqual(
    getCellsInTableRect(grid, c22, c01).map((c) => c.id),
    ["0,1", "0,2", "1,1", "2,1", "2,2"]
  );

  // Dragging across rowSpan c10 -> c21 includes spanned c10, c11 (colSpan 2), and c21
  assert.deepEqual(
    getCellsInTableRect(grid, c10, c21).map((c) => c.id),
    ["1,0", "1,1", "2,1"]
  );
});

test("parseQuickSumElement respects exact data-sum-value and skips ignored nodes", () => {
  const mockTable = {
    tagName: "TABLE",
    getAttribute: (name) => (name === "data-sum-currency" ? "£" : name === "data-sum-thousands" ? "," : null),
  };

  const ignoredSpan = {
    nodeType: 1,
    tagName: "DIV",
    hasAttribute: (name) => name === "data-pma-sum-ignore",
    childNodes: [{ nodeType: 3, nodeValue: "Note tooltip £999" }],
  };

  const exactTd = {
    tagName: "TD",
    hasAttribute: () => false,
    closest: (sel) => (sel === "table" ? mockTable : null),
    getAttribute: (name) => {
      if (name === "data-sum-value") return "100.45";
      if (name === "data-sum-key") return "cash:t1_opening_balance:1";
      return null;
    },
  };

  const parsedExact = parseQuickSumElement(exactTd);
  assert.equal(parsedExact?.value, 100.45);
  assert.equal(parsedExact?.isExact, true);
  assert.equal(parsedExact?.key, "cash:t1_opening_balance:1");
  assert.equal(parsedExact?.currencySymbol, "£");

  const fallbackTd = {
    tagName: "TD",
    nodeType: 1,
    hasAttribute: () => false,
    closest: (sel) => (sel === "table" ? mockTable : null),
    getAttribute: () => null,
    querySelector: () => null,
    childNodes: [ignoredSpan, { nodeType: 3, nodeValue: "£250" }],
  };

  assert.equal(extractCleanCellText(fallbackTd), "£250");
  const parsedFallback = parseQuickSumElement(fallbackTd);
  assert.equal(parsedFallback?.value, 250);
  assert.equal(parsedFallback?.isExact, false);

  const ignoredTd = {
    tagName: "TD",
    hasAttribute: (name) => name === "data-pma-sum-ignore",
    closest: () => null,
  };
  assert.equal(parseQuickSumElement(ignoredTd), null);
});

test("Quick-Sum is mounted strictly in PMA (not Pulse Portal) and core grids + ignore guards are wired", () => {
  const triageSrc = fs.readFileSync(path.join(ROOT, "pages/triage.jsx"), "utf8");
  assert.match(triageSrc, /import PmaQuickSumBar from "\.\.\/components\/PmaQuickSumBar"/);
  assert.match(triageSrc, /<PmaQuickSumBar\b/);

  for (const portalRel of [
    "pages/pulse/index.jsx",
    "pages/portal/index.jsx",
    "components/portal/PortalShell.jsx",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, portalRel), "utf8");
    assert.equal(src.includes("PmaQuickSumBar"), false, `${portalRel} must not mount PmaQuickSumBar`);
  }

  for (const coreGridRel of [
    "components/CashEditView.jsx",
    "components/VATView.jsx",
    "components/portal/PortalOutgoingsView.jsx",
    "components/salaries/SalariesMonthlyMatrix.jsx",
    "components/BudgetView.jsx",
    "components/portal/PortalNBToFindView.jsx",
    "components/Year0EditView.jsx",
    "components/CashflowReconTab.jsx",
  ]) {
    const src =
      coreGridRel === "components/BudgetView.jsx"
        ? ["components/BudgetView.jsx", "components/budget/BudgetLowerSectionsAndModals.jsx", "components/budget/BudgetEditableCells.jsx"]
            .map((r) => fs.readFileSync(path.join(ROOT, r), "utf8"))
            .join("\n")
        : fs.readFileSync(path.join(ROOT, coreGridRel), "utf8");
    assert.equal(src.includes("data-sum-value"), true, `${coreGridRel} must expose data-sum-value`);
  }

  for (const ignoreRel of [
    "components/CellNoteIndicator.jsx",
    "components/FormattedVirtualSheetModal.jsx",
    "components/EditableSheetEditor.jsx",
    "components/ReportStyleEditorModal.jsx",
    "components/MasterComparisonSheetModal.jsx",
    "components/CashEditView.jsx",
    "components/portal/PortalOutgoingsView.jsx",
    "components/salaries/SalariesMonthlyMatrix.jsx",
    "components/BudgetView.jsx",
    "components/portal/PortalNBToFindView.jsx",
  ]) {
    const src =
      ignoreRel === "components/BudgetView.jsx"
        ? ["components/BudgetView.jsx", "components/budget/BudgetLowerSectionsAndModals.jsx", "components/budget/BudgetEditableCells.jsx"]
            .map((r) => fs.readFileSync(path.join(ROOT, r), "utf8"))
            .join("\n")
        : fs.readFileSync(path.join(ROOT, ignoreRel), "utf8");
    assert.equal(src.includes("data-pma-sum-ignore"), true, `${ignoreRel} must expose data-pma-sum-ignore`);
  }
});
