import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  normalizeLocalizedNumericString_,
  parseFormattedNumericInput,
  parseAccountingFloat,
  sanitizeFormulaInput,
  normalizeJobMoneyFieldsForSave,
} from "../../utils/helpers.js";
import { normalizeCellForStorage } from "../../services/utils/sheetValueUtils.js";
import {
  parseMoney,
  formatMoney,
  mutateFYDataForScenarios,
  buildDeepDiveData,
} from "../../services/deepDiveHelper.js";
import {
  compileScenarioEffectiveAdjsByYear,
  computeScenarioCashRunway,
} from "../../services/scenarioCashRunwayHelper.js";
import {
  createFigureSnapshot,
  analyzeFigureComparison,
  buildQuickComparePresets,
} from "../../services/figureComparisonHelper.js";

if (!global._redisClient) {
  global._redisClient = {
    isOpen: false,
    on: () => {},
    get: async () => null,
    set: async () => null,
    del: async () => 0,
    keys: async () => [],
    scanIterator: async function* () {},
    quit: async () => {},
    disconnect: async () => {},
  };
}
const { applyNormalizedCellWrite_, parseNumericOrDefault_ } = await import(
  "../../services/relationalWorkspaceCore.js"
);
const { sanitizeCashForUser } = await import("../../pages/api/portal/cash.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

test("Cat72 Wave1: EUR dot-thousands / comma-decimal parse and save normalization avoids 100x/1000x corruption", () => {
  // Exact reproduction of EUR round-trip corruption
  assert.equal(normalizeLocalizedNumericString_("€1.250,50", "."), "€1250.50");
  assert.equal(normalizeLocalizedNumericString_("€10.000", "."), "€10000");
  assert.equal(normalizeLocalizedNumericString_("0.125", "."), "0.125");
  assert.equal(normalizeLocalizedNumericString_("1000.125", "."), "1000.125");

  assert.equal(parseFormattedNumericInput("€1.250,50", { allowPlain: true, thousandsSeparator: "." }), 1250.5);
  assert.equal(parseFormattedNumericInput("€10.000", { allowPlain: true, thousandsSeparator: "." }), 10000);
  assert.equal(parseAccountingFloat("€1.250,50", { strict: true, thousandsSeparator: "." }), 1250.5);
  assert.equal(parseAccountingFloat("-€2.500,75", { strict: true, thousandsSeparator: "." }), -2500.75);
  assert.equal(sanitizeFormulaInput("-€2.500,75", "."), "-2500.75");

  assert.equal(
    normalizeCellForStorage("client", "Outgoings", 125, 6, "€1.250,50", "USER_ENTERED", null, null, false, "."),
    1250.5
  );
  assert.equal(parseNumericOrDefault_("€50.000", 0, "."), 50000);

  const valMap = {};
  const formMap = {};
  const wRes = applyNormalizedCellWrite_(valMap, formMap, "6", "Outgoings", 125, 6, "€1.250,50", {
    thousandsSeparator: ".",
  });
  assert.equal(wRes.value, 1250.5);
  assert.equal(valMap["6"], 1250.5);

  const normJob = normalizeJobMoneyFieldsForSave(
    {
      revenue: "€12.500,50",
      directCosts: "€3.250,25",
      contractorCosts: "=M2*KeyInfo!$D$13",
      invoices: [{ amount: "€12.500,50", ofWhichRechgd: "€250,50" }],
      directExpenses: [{ amount: "€3.250,25" }],
    },
    "."
  );
  assert.equal(normJob.revenue, 12500.5);
  assert.equal(normJob.directCosts, 3250.25);
  assert.equal(normJob.contractorCosts, "=M2*KeyInfo!$D$13");
  assert.equal(normJob.invoices[0].amount, 12500.5);
  assert.equal(normJob.invoices[0].ofWhichRechgd, 250.5);
  assert.equal(normJob.directExpenses[0].amount, 3250.25);
});

test("Cat72 Wave1: sanitizeCashForUser formats Senior Salaries outgoing with EUR thousandsSeparator", () => {
  const payload = {
    currencySymbol: "€",
    thousandsSeparator: ".",
    excludingPipeline: [
      {
        label: "Salaries outgoing",
        metricKey: "salaries_outgoing",
        sensitivity: "payroll_or_dividends",
        rollingValues: ["-€30.000"],
        rollingRawValues: [-30000],
        rollingNotes: ["confidential"],
        allValues: ["-€30.000"],
        allRawValues: [-30000],
        allNotes: ["confidential"],
      },
      {
        label: "Dividends as salary",
        metricKey: "dividends_outgoing",
        sensitivity: "payroll_or_dividends",
        rollingValues: ["-€15.000"],
        rollingRawValues: [-15000],
        rollingNotes: ["secret"],
        allValues: ["-€15.000"],
        allRawValues: [-15000],
        allNotes: ["secret"],
      },
    ],
    includingPipeline: [],
  };
  const redacted = sanitizeCashForUser(payload, true);
  assert.equal(redacted.excludingPipeline[0].rollingValues[0], "-€45.000");
  assert.equal(redacted.excludingPipeline[0].rollingRawValues[0], -45000);
  assert.equal(redacted.excludingPipeline[1].rollingValues[0], "—");
});

test("Cat72 Wave1: mutateFYDataForScenarios syncs monthlyMath/totalMath and propagates precompiled Senior staff deltas cleanly", () => {
  const rows = Array.from({ length: 35 }, () => ({
    label: "Hide",
    monthlyValues: new Array(12).fill(""),
    monthlyMath: new Array(12).fill(0),
    totalVal: "",
    totalMath: 0,
  }));
  const setRow = (idx, label, monthNum, isSeniorRedacted = false) => {
    rows[idx] = {
      label,
      monthlyValues: new Array(12).fill(isSeniorRedacted ? "—" : formatMoney(monthNum, 0, "£", ",")),
      monthlyMath: new Array(12).fill(isSeniorRedacted ? null : monthNum),
      totalVal: isSeniorRedacted ? "—" : formatMoney(monthNum * 12, 0, "£", ","),
      totalMath: isSeniorRedacted ? null : monthNum * 12,
    };
  };
  setRow(3, "Confirmed revenue", 20000);
  setRow(4, "Pipeline revenue", 0);
  setRow(5, "New business to find", 0);
  setRow(8, "Total revenue", 20000);
  setRow(11, "Staff costs - delivery", 0, true);
  setRow(12, "Pass-through costs", 2000);
  setRow(13, "Other expenses - delivery", 1000);
  setRow(15, "Total costs of sale", 7000);
  setRow(17, "Gross profit", 13000);
  setRow(19, "Gross profit margin %", 0.65);
  rows[19].monthlyValues = new Array(12).fill("65%");
  rows[19].totalVal = "65%";
  setRow(22, "Staff costs - non-delivery", 0, true);
  setRow(23, "Other expenses - non-delivery", 2000);
  setRow(25, "Total overheads", 5000);
  setRow(27, "Overheads as % of revenue", 0.25);
  rows[27].monthlyValues = new Array(12).fill("25%");
  rows[27].totalVal = "25%";
  setRow(29, "Operating profit", 8000);
  setRow(31, "Operating profit %", 0.4);
  rows[31].monthlyValues = new Array(12).fill("40%");
  rows[31].totalVal = "40%";
  setRow(33, "Staff costs to revenue %", 0, true);

  const baseYear = {
    id: "year1",
    fyLabel: "FY26",
    headerMonths: ["Apr 25", "May 25", "Jun 25", "Jul 25", "Aug 25", "Sep 25", "Oct 25", "Nov 25", "Dec 25", "Jan 26", "Feb 26", "Mar 26"],
    monthStatuses: new Array(12).fill("Forecast"),
    rows,
  };

  const effByYear = compileScenarioEffectiveAdjsByYear({
    years: [baseYear],
    baseAdjsByYear: { 0: { delStaff: new Array(12).fill(9999), nonDelStaff: new Array(12).fill(9999) } },
    recurringAdjustments: [{ category: "delStaff", monthlyAmount: 8888, enabled: true }],
    isSenior: true,
    precompiledStaffDeltaByYm: { "2025-04": { delStaff: 2000, nonDelStaff: 1000 } },
  });

  // Raw senior adjustments stripped; only precompiled staff delta survives
  assert.equal(effByYear[0].delStaff[0], 2000);
  assert.equal(effByYear[0].nonDelStaff[0], 1000);
  assert.equal(effByYear[0].delStaff[1], 0);

  const mut = mutateFYDataForScenarios(baseYear, {
    adjs: effByYear[0],
    yearIndex: 1,
    currencySymbol: "£",
    thousandsSeparator: ",",
    isSenior: true,
  });

  // Sensitive payroll rows remain redacted while CoS, GP, Overheads, and OP update monthlyMath + totalMath
  assert.equal(mut.rows[11].monthlyValues[0], "—");
  assert.equal(mut.rows[11].monthlyMath[0], null);
  assert.equal(mut.rows[22].monthlyValues[0], "—");
  assert.equal(mut.rows[22].monthlyMath[0], null);
  assert.equal(mut.rows[15].monthlyMath[0], 9000); // 7000 + 2000 delStaff
  assert.equal(mut.rows[17].monthlyMath[0], 11000); // 20000 - 9000
  assert.equal(mut.rows[25].monthlyMath[0], 6000); // 5000 + 1000 nonDelStaff
  assert.equal(mut.rows[29].monthlyMath[0], 5000); // 11000 - 6000
  assert.equal(mut.rows[29].totalMath, 8000 * 12 - 3000);

  // Cash runway with Senior redacted rows uses effectiveAdjsByYear at 0% VAT and clamps negative CT
  const runway = computeScenarioCashRunway({
    years: [baseYear],
    mutatedYearsByIdx: { 0: mut },
    effectiveAdjsByYear: effByYear,
    cashData: {
      allMonths: baseYear.headerMonths,
      excludingPipeline: [
        { label: "Opening bank balance", allRawValues: new Array(12).fill(50000) },
        { label: "Net cash movement", allRawValues: new Array(12).fill(0) },
        { label: "Closing bank balance", allRawValues: new Array(12).fill(50000) },
      ],
    },
    keyData: { taxMeta: { vatRate: 0.2, corpTaxRate: 0.25 } },
  });
  // Apr 25 has 2000 delStaff + 1000 nonDelStaff = 3000 at 0% VAT, and 0 expense VAT delta
  assert.equal(runway.months[0].staffCashOutDelta, 3000);
  assert.equal(runway.months[0].expCashOutDelta, 0);
  assert.equal(runway.months[0].vatCashDelta, 0);
});

test("Cat72 Wave1: computeScenarioCashRunway clamps CT refund and handles Non-GP mode", () => {
  const makeNonGpYr = (opPerMonth, staffPerMonth = 4000, expPerMonth = 1000) => {
    const rows = Array.from({ length: 35 }, () => ({
      label: "Hide",
      monthlyValues: new Array(12).fill(""),
      monthlyMath: new Array(12).fill(0),
    }));
    const revPerMonth = opPerMonth + staffPerMonth + expPerMonth;
    rows[8] = { label: "Total revenue", monthlyMath: new Array(12).fill(revPerMonth), monthlyValues: new Array(12).fill("") };
    rows[22] = { label: "Staff costs", monthlyMath: new Array(12).fill(staffPerMonth), monthlyValues: new Array(12).fill("") };
    rows[23] = { label: "Other expenses", monthlyMath: new Array(12).fill(expPerMonth), monthlyValues: new Array(12).fill("") };
    rows[25] = { label: "Total outgoings", monthlyMath: new Array(12).fill(staffPerMonth + expPerMonth), monthlyValues: new Array(12).fill("") };
    rows[29] = { label: "Operating profit", monthlyMath: new Array(12).fill(opPerMonth), monthlyValues: new Array(12).fill("") };
    return rows;
  };
  const baseY1 = {
    id: "year1",
    fyLabel: "FY26",
    headerMonths: ["Apr 25", "May 25", "Jun 25", "Jul 25", "Aug 25", "Sep 25", "Oct 25", "Nov 25", "Dec 25", "Jan 26", "Feb 26", "Mar 26"],
    monthStatuses: new Array(12).fill("Forecast"),
    rows: makeNonGpYr(1000, 4000, 1000), // base FY OP = 12,000 => base CT = 3,000
  };
  const mutY1 = {
    ...baseY1,
    rows: makeNonGpYr(-5000, 5000, 1000), // scen FY OP = -60,000 => scen CT clamped to 0 => max CT savings = 3,000 (not 18,000!)
  };
  const baseY2 = {
    id: "year2",
    fyLabel: "FY27",
    headerMonths: ["Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26", "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27"],
    monthStatuses: new Array(12).fill("Forecast"),
    rows: makeNonGpYr(1000, 4000, 1000),
  };
  const runway = computeScenarioCashRunway({
    years: [baseY1, baseY2],
    mutatedYearsByIdx: { 0: mutY1, 1: baseY2 },
    cashData: { allMonths: [...baseY1.headerMonths, ...baseY2.headerMonths], excludingPipeline: [] },
    keyData: { taxMeta: { vatRate: 0.2, corpTaxRate: 0.25, corpTaxPaymentMonthOffset: 9 } },
  });
  // Month idx 11 + 9 = 20 is FY26 CT payment month
  assert.equal(runway.months[20].corpTaxCashDelta, 3000);
  // Month 0 Non-GP staff delta is 1000 at 0% VAT
  assert.equal(runway.months[0].staffCashOutDelta, 1000);
  assert.equal(runway.months[0].expCashOutDelta, 0);
});

test("Cat72 Wave1: buildDeepDiveData dividends parses EUR totals[yearIndex] string safely", () => {
  const dd = buildDeepDiveData({
    ddType: "dividends",
    periodLabel: "FY26 total",
    monthIndex: -1,
    yearIndex: 4,
    cellValue: "€24.000",
    keyData: {
      thousandsSeparator: ".",
      outgoings: {
        dividends: [{ name: "Director dividend", totals: { 4: "€24.000" } }],
      },
    },
  });
  assert.equal(dd.items.length, 1);
  assert.equal(dd.items[0].amount, 24000);
});

test("Cat72 Wave1: figureComparison multi-month Performance & full-year Budget percent ratios use numerator/revenue", () => {
  const perfData = {
    years: [
      { id: "year0", fyLabel: "Year 0", headerMonths: [], monthStatuses: [], rows: [] },
      {
        id: "year1",
        fyLabel: "FY26",
        headerMonths: ["Apr 25", "May 25", "Jun 25", "Jul 25", "Aug 25", "Sep 25"],
        monthStatuses: ["Actual", "Actual", "Actual", "Forecast", "Forecast", "Forecast"],
        rows: [
          { label: "Total revenue", monthlyMath: [10000, 30000, 20000, 20000, 20000, 20000], monthlyValues: ["£10,000", "£30,000", "£20,000", "£20,000", "£20,000", "£20,000"], totalMath: 120000, totalVal: "£120,000" },
          { label: "Gross profit", monthlyMath: [2000, 18000, 10000, 10000, 10000, 10000], monthlyValues: ["£2,000", "£18,000", "£10,000", "£10,000", "£10,000", "£10,000"], totalMath: 60000, totalVal: "£60,000" },
          { label: "Gross profit margin %", monthlyMath: [20, 60, 50, 50, 50, 50], monthlyValues: ["20%", "60%", "50%", "50%", "50%", "50%"], totalMath: 50, totalVal: "50%" },
        ],
      },
    ],
  };
  const budData = {
    years: [
      {
        fyLabel: "FY26",
        headerMonths: ["Apr 25", "May 25", "Jun 25"],
        rows: [
          { label: "Total revenue", metricKey: "total_revenue", mathValues: [10000, 30000, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], values: [] },
          { label: "Gross profit", metricKey: "gross_profit", mathValues: [2000, 18000, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], values: [] },
          { label: "Gross profit margin %", metricKey: "gp_margin", mathValues: [20, 60, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], values: [] },
        ],
      },
    ],
  };

  // Q2 (Jul-Sep) -> Previous period Q1 (Apr-Jun) GP margin = (2000+18000+10000)/(10000+30000+20000)*100 = 50%
  const perfQ2 = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Gross profit margin %",
    fyLabel: "FY26",
    periodLabel: "Q2 (Jul 25 – Sep 25)",
    periodKey: "FY26::Q2",
    rawValue: 50,
    yearIdx: 1,
    monthIdx: 3,
    spanCount: 3,
  });
  const q2Presets = buildQuickComparePresets(perfQ2, { performanceData: perfData, budgetData: budData, hasBudget: true });
  const prevQ1Preset = q2Presets.find((p) => p.id === "prev_period");
  assert.ok(prevQ1Preset);
  assert.equal(prevQ1Preset.targetSnapshot.rawValue, 50);

  // Performance FY26 total -> vs Budget FY26 total GP margin = (2000 + 18000) / (10000 + 30000) * 100 = 50% (NOT 80%!)
  const perfFy = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Gross profit margin %",
    fyLabel: "FY26",
    periodLabel: "FY26 total",
    periodKey: "FY26::fy_total",
    rawValue: 50,
    yearIdx: 1,
    monthIdx: -1,
    spanCount: 1,
  });
  const fyPresets = buildQuickComparePresets(perfFy, { performanceData: perfData, budgetData: budData, hasBudget: true });
  const vsBudFy = fyPresets.find((p) => p.id === "vs_budget");
  assert.ok(vsBudFy);
  assert.equal(vsBudFy.targetSnapshot.rawValue, 50);
  const cmpBud = analyzeFigureComparison([perfFy, vsBudFy.targetSnapshot]);
  assert.equal(cmpBud.mode, "pair_same_metric");
  assert.equal(cmpBud.delta, 0);
});

test("Cat72 Wave1: static structural contracts (PerformanceYTDView margin/monthlyMath, Portal 409 retry, Breakdown filtering)", () => {
  const ytdSrc = fs.readFileSync(path.join(REPO_ROOT, "components/portal/PerformanceYTDView.jsx"), "utf8");
  assert.match(ytdSrc, /lowerLabel\.includes\("margin"\)/);
  assert.match(ytdSrc, /row\.monthlyMath\?\.\[mIdx\]/);

  const salSrc = fs.readFileSync(path.join(REPO_ROOT, "components/portal/PortalSalariesView.jsx"), "utf8");
  assert.match(salSrc, /<PortalErrorCard/);
  assert.match(salSrc, /requiresFormulaOverride/);

  const outSrc = fs.readFileSync(path.join(REPO_ROOT, "components/portal/PortalOutgoingsView.jsx"), "utf8");
  assert.match(outSrc, /requiresFormulaOverride/);
  assert.doesNotMatch(outSrc, /onClick=\{handleSaveData\}/);

  const bdSrc = fs.readFileSync(path.join(REPO_ROOT, "components/portal/PerformanceBreakdownView.jsx"), "utf8");
  assert.match(bdSrc, /if \(isYear0Row\) return;/);
  assert.match(bdSrc, /\{!isSenior && <option value="staffDel"/);
});
