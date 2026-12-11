import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const { computeOutgoingsRollups } = await import("../../services/calcEngine/outgoingsCalc.js");
const { parseOutgoingsTabToItems, projectOutgoingItemsToGrid } = await import("../../services/relationalInputsService.js");
const {
  buildSalariesElementBreakdown,
  matchStaffPayrollToBankTxns,
  buildSalariesVarianceNote,
} = await import("../../utils/salariesReconHelpers.js");
const { buildDeepDiveData, CashDeepDiveEngine } = await import("../../services/deepDiveHelper.js");
const {
  buildPerformanceExpansionNodes,
  buildCashflowExpansionNodes,
} = await import("../../services/performanceExpansionHelper.js");

function buildMonthList36(startYear = 2025, startMonth1 = 11) {
  const months = [];
  for (let i = 0; i < 36; i++) {
    const dt = new Date(Date.UTC(startYear, startMonth1 - 1 + i, 1));
    const ym = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    months.push({ ym, fyIndex: Math.floor(i / 12) + 1 });
  }
  return months;
}

function buildBaselineCalcInputs({ releaseYmMap = null, useGpMethod = "Yes", psPayment = "YearlyM13" } = {}) {
  const months = buildMonthList36(2025, 11);
  const fyCalendar = { months, fyCount: 3, fyStartIso: "2025-11-01" };

  // Build 36 months of uniform salaries & revenues so FY1 profit share accrual is deterministic
  const salariesResult = {
    monthlyRollups: months.map((_, m) => ({
      grossStaffCost: 22000,
      netDeliveryStaffCost: 15000,
      netNonDeliveryStaffCost: 7000,
      totalSalariesCash: m === 12 ? 33731.94 : 21500,
    })),
  };

  const calcsRollups = months.map(() => ({
    confirmed_revenue: 50000,
    confirmed_direct_costs: 0,
    pipeline_revenue: 0,
    pipeline_direct_costs: 0,
  }));

  const nbToFindResult = {
    R18: new Array(36).fill(0),
    R23: new Array(36).fill(0),
  };

  const tenantKeyInfo = {
    mode: "Revenue",
    direct_costs_mode: "Contractors",
    use_gross_profit_method: useGpMethod,
    profit_share_pct: 0.1,
    profit_share_accrual: "Monthly",
    profit_share_payment: psPayment,
    vat_rate: 0.2,
    recharged_expenses_delivery_pct: 1,
  };

  const outgoingItems = [];
  if (releaseYmMap) {
    outgoingItems.push({
      id: "rel-row-238",
      section: "system",
      sheet_row_num: 238,
      is_system_row: true,
      name: "Profit share accrual release",
      monthly_ym_amounts: releaseYmMap,
      monthly_amounts: {},
    });
  }

  return {
    outgoingItems,
    contractorEntries: [],
    salariesResult,
    calcsRollups,
    nbToFindResult,
    rechargedByMonth: new Array(36).fill(0),
    actualMonthFlags: new Array(36).fill("Forecast"),
    tenantKeyInfo,
    fyCalendar,
  };
}

test("Cat65.1: outgoingsCalc preserves 100% verbatim figures when Row 238 release is absent or zero", () => {
  const noItem = computeOutgoingsRollups(buildBaselineCalcInputs({ releaseYmMap: null }));
  const zeroItem = computeOutgoingsRollups(buildBaselineCalcInputs({ releaseYmMap: { "2026-11": 0 } }));

  assert.deepEqual(zeroItem.R6, noItem.R6);
  assert.deepEqual(zeroItem.R7, noItem.R7);
  assert.deepEqual(zeroItem.R8, noItem.R8);
  assert.deepEqual(zeroItem.R234, noItem.R234);
  assert.ok(zeroItem.R238.every((v) => v === ""));

  // Under YearlyM13, month m=12 (Nov 2026) adds FY1 R234 total onto baseSalCash (33731.94)
  const fy1PsTotal = noItem.R234.slice(0, 12).reduce((a, b) => a + b, 0);
  // Each month profit = 50000 - 15000 - 7000 = 28000; 10% = 2800 -> FY1 = 33600
  assert.ok(Math.abs(fy1PsTotal - 33600) < 1e-6);
  assert.ok(Math.abs(noItem.R8[12] - (33731.94 + 33600)) < 1e-6);
  assert.ok(Math.abs(noItem.profitShareCashByMonth[12] - 33600) < 1e-6);
});

test("Cat65.2: outgoingsCalc full FY profit share accrual release offsets R6/R7 by prior FY ratio and suppresses R8 addition without distorting FY2 accrual", () => {
  const base = computeOutgoingsRollups(buildBaselineCalcInputs({ releaseYmMap: null }));
  const fy1Accrued = base.fyPsTotals[0]; // 33600
  // Simulate actual bonus of 33600 in Nov 2026 salaries (increases raw R6+R7 by 33600) and release 33600
  const inputsWithBonus = buildBaselineCalcInputs({ releaseYmMap: { "2026-11": fy1Accrued } });
  // Bonus split e.g. +20000 delivery, +13600 non-delivery in m=12
  inputsWithBonus.salariesResult.monthlyRollups[12].netDeliveryStaffCost += 20000;
  inputsWithBonus.salariesResult.monthlyRollups[12].netNonDeliveryStaffCost += 13600;
  inputsWithBonus.salariesResult.monthlyRollups[12].totalSalariesCash = 67331.94;

  const released = computeOutgoingsRollups(inputsWithBonus);

  // Prior FY delivery ratio is 15000 / 22000 (since each FY1 month has identical R6=15000, R7=7000)
  const expectedDelRatio = 15000 / 22000;
  const expectedRelDel = fy1Accrued * expectedDelRatio;
  const expectedRelNonDel = fy1Accrued - expectedRelDel;

  assert.ok(Math.abs(released.profitShareReleaseDel[12] - expectedRelDel) < 1e-6);
  assert.ok(Math.abs(released.profitShareReleaseNonDel[12] - expectedRelNonDel) < 1e-6);

  // Combined P&L staff costs (R6 + R7) equal baseline pre-bonus level (22000) -> FY2 R233 & R234 match baseline!
  assert.ok(Math.abs((released.R6[12] + released.R7[12]) - 22000) < 1e-6);
  assert.ok(Math.abs(released.R233[12] - base.R233[12]) < 1e-6);
  assert.ok(Math.abs(released.R234[12] - base.R234[12]) < 1e-6);

  // Cashflow R8[12] must NOT double-count fy1Accrued on top of actual 67331.94 payroll
  assert.ok(Math.abs(released.profitShareCashByMonth[12] - 0) < 1e-6);
  assert.ok(Math.abs(released.R8[12] - 67331.94) < 1e-6);
});

test("Cat65.3: outgoingsCalc handles split-month release, use_gross_profit_method='No', and negative prior FY R234", () => {
  // Split payout: £20,000 in M13 (m=12) + £13,600 in M14 (m=13) = £33,600 total
  const splitRes = computeOutgoingsRollups(
    buildBaselineCalcInputs({ releaseYmMap: { "2026-11": 20000, "2026-12": 13600 } })
  );
  assert.ok(Math.abs(splitRes.releasedBySourceFy[0] - 33600) < 1e-6);
  assert.equal(splitRes.profitShareCashByMonth[12], 0);

  // Partial release only (£10,000 released vs £33,600 accrued): residual £23,600 remains in R8[12]
  const partialRes = computeOutgoingsRollups(
    buildBaselineCalcInputs({ releaseYmMap: { "2026-11": 10000 } })
  );
  assert.ok(Math.abs(partialRes.profitShareCashByMonth[12] - 23600) < 1e-6);

  // use_gross_profit_method = "No": 100% of release goes to R6 and R7 stays ""
  const noGpRes = computeOutgoingsRollups(
    buildBaselineCalcInputs({ releaseYmMap: { "2026-11": 5000 }, useGpMethod: "No" })
  );
  assert.equal(noGpRes.R6[12], 17000);
  assert.equal(noGpRes.R7[12], "");
  assert.equal(noGpRes.profitShareReleaseDel[12], 5000);
  assert.equal(noGpRes.profitShareReleaseNonDel[12], 0);

  // Negative prior FY R234 with positive release clamps profitShareCashByMonth[12] to 0
  const negInputs = buildBaselineCalcInputs({ releaseYmMap: { "2026-11": 1000 } });
  for (let m = 0; m < 12; m++) negInputs.calcsRollups[m].confirmed_revenue = 10000; // loss in FY1
  const negRes = computeOutgoingsRollups(negInputs);
  assert.ok(negRes.fyPsTotals[0] < 0);
  assert.equal(negRes.profitShareCashByMonth[12], 0);
});

test("Cat65.4: buildSalariesElementBreakdown renders Profit share payment, Total salaries, Salaries adjustment, and Pulse total tie-out", () => {
  const comps = [
    { label: "Salaries", cashflow: "£22,455.04", bankRecon: "-£26,722.97" },
    { label: "PAYE", cashflow: "£9,653.70", bankRecon: "-£8,594.65" },
    { label: "Pension", cashflow: "£1,623.20", bankRecon: "-£1,623.20" },
  ];

  // Thrive Nov 2026 scenario: Base R8 = -43445.35, Adj R9 = +6504.53, Total = -36940.82
  const res = buildSalariesElementBreakdown({
    cashflowComparisons: comps,
    salariesProfitShare: {
      forecastAmount: 9713.41,
      sourceFyLabel: "FY26",
      profitSharePct: 0.1,
    },
    salariesBaseVal: -43445.35,
    salariesAdjVal: 6504.53,
    salariesPulseTotalVal: -36940.82,
  });

  assert.equal(res.hasProfitShare, true);
  assert.equal(res.hasAdjustment, true);
  assert.equal(res.rows.length, 4);
  const psRow = res.rows.find((r) => r.key === "profit_share");
  assert.ok(psRow);
  assert.equal(psRow.label, "Profit share payment");
  assert.equal(psRow.pulse, 9713.41);
  assert.equal(psRow.tx, null);
  assert.equal(psRow.diff, null);
  assert.equal(psRow.badgeText, "Included in payroll");

  // Total salaries ties 100% to Cash!R8 magnitude (43445.35)
  assert.equal(res.totalRow.pulse, 43445.35);
  assert.equal(res.totalRow.tx, 36940.82);
  assert.equal(res.totalRow.diff, -6504.53);

  // Tie-out adjustment row brings Total salaries to Pulse total (36940.82) matching Bank total
  assert.equal(res.adjustmentRow.label, "Salaries adjustment");
  assert.equal(res.adjustmentRow.pulse, -6504.53);
  assert.equal(res.pulseTotalRow.label, "Pulse total");
  assert.equal(res.pulseTotalRow.pulse, 36940.82);
  assert.equal(res.pulseTotalRow.diff, 0);

  // When no profit share and zero adjustment: 3 rows + no tie-out rows
  const plain = buildSalariesElementBreakdown({
    cashflowComparisons: comps,
    salariesProfitShare: { forecastAmount: 0 },
    salariesAdjVal: 0,
  });
  assert.equal(plain.hasProfitShare, false);
  assert.equal(plain.hasAdjustment, false);
  assert.equal(plain.rows.length, 3);
  assert.equal(plain.adjustmentRow, null);
  assert.equal(plain.pulseTotalRow, null);
});

test("Cat65.5: matchStaffPayrollToBankTxns and buildSalariesVarianceNote update live and reference profit share", () => {
  const baseStaff = [
    { name: "Oakley, Sam", gross: 3000, paye: 400, eeNics: 150, erNics: 200, studLoan: 0, eePension: 100, erPension: 75, expectedNet: 2350 },
    { name: "Cross, Jennifer", gross: 2500, paye: 300, eeNics: 120, erNics: 180, studLoan: 0, eePension: 80, erPension: 60, expectedNet: 2000 },
  ];
  const txns = [
    { rowNum: 5, date: "2026-11-25", payee: "Sam Oakley", particulars: "Nov bonus & pay", outAmount: 5350, category: "Salaries" },
    { rowNum: 6, date: "2026-11-25", payee: "J. Cross", particulars: "Payroll", outAmount: 2000, category: "Salaries" },
  ];

  const matched = matchStaffPayrollToBankTxns(baseStaff, txns);
  assert.equal(matched.staff[0].bankPaid, 5350);
  assert.equal(matched.staff[0].diff, 3000);
  assert.equal(matched.staff[0].status, "variance");
  assert.equal(matched.staff[1].bankPaid, 2000);
  assert.equal(matched.staff[1].status, "matched");

  const note = buildSalariesVarianceNote({
    staff: matched.staff,
    unmatchedBank: matched.unmatchedBank,
    cashflowComparisons: [{ label: "Salaries", diff: "+£3,000.00" }],
    salariesProfitShare: { forecastAmount: 9713.41, sourceFyLabel: "FY26" },
  });
  assert.match(note, /FY26 profit share payment/i);
  assert.match(note, /9,713\.41/);
});

test("Cat65.6: Portal Cashflow & Performance breakdown helpers show Profit share payment and Profit share accrual release", () => {
  const headersY1 = ["Nov 25", "Dec 25", "Jan 26", "Feb 26", "Mar 26", "Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26", "Oct 26"];
  const headersY2 = ["Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27", "Apr 27", "May 27", "Jun 27", "Jul 27", "Aug 27", "Sep 27", "Oct 27"];
  const monthHeaders = [];
  for (let i = 0; i < 11; i++) monthHeaders.push("");
  for (const lbl of [...headersY1, ...headersY2]) {
    monthHeaders.push(lbl, "", "", "", "", "", "");
  }

  // Row 57 (idx 56): Net payroll, Row 58 (idx 57): HMRC, Row 59 (idx 58): Pension
  const deepDive = Array.from({ length: 60 }, () => []);
  const nov26ColIdx = 11 + 12 * 7; // M13 = Nov 26
  deepDive[0] = ["Oakley, Sam", "Consultant"];
  deepDive[56][nov26ColIdx] = -22455.04;
  deepDive[57][nov26ColIdx] = -9653.70;
  deepDive[58][nov26ColIdx] = -1623.20;

  const mkZerosFy = () => Array(12).fill(0);
  const keyData = {
    currencySymbol: "£",
    thousandsSeparator: ",",
    salaries: {
      staff: [{ rowNumber: 4, name: "Oakley, Sam", role: "Consultant", amount: 5000, isDelivery: true, deliveryPct: 1 }],
      deepDive,
      monthHeaders,
      headers: [],
    },
    outgoings: {
      headers: { 1: headersY1, 2: headersY2, 3: headersY2 },
      contractors: [],
      dividends: [],
      expenses: [],
    },
    outgoingsMeta: {
      salariesDel: [mkZerosFy(), [15000, ...Array(11).fill(0)]],
      salariesNonDel: [mkZerosFy(), [7000, ...Array(11).fill(0)]],
      profitShareBaseDel: [mkZerosFy(), mkZerosFy()],
      profitShareBaseNonDel: [mkZerosFy(), mkZerosFy()],
      makingUpCosBase: [mkZerosFy(), mkZerosFy()],
      profitShareCash: [mkZerosFy(), [9713.41, ...Array(11).fill(0)]],
      profitShareReleaseDel: [mkZerosFy(), [6000, ...Array(11).fill(0)]],
      profitShareReleaseNonDel: [mkZerosFy(), [3713.41, ...Array(11).fill(0)]],
    },
  };

  // 1. Portal Cashflow popover: includes Profit share payment (-9713.41) and does NOT fall into Manual adjustment
  const cfItems = CashDeepDiveEngine.getSalariesCash(new Date(2026, 10, 1), keyData.salaries, keyData);
  const psCashItem = cfItems.find((i) => i.name === "Profit share payment");
  assert.ok(psCashItem);
  assert.equal(psCashItem.amount, -9713.41);

  const cfPopover = buildDeepDiveData({
    ddType: "cashSalaries",
    periodLabel: "Nov 26",
    monthIndex: 0,
    yearIndex: 2,
    targetDate: new Date(2026, 10, 1),
    cellValue: "-43445.35",
    keyData,
  });
  assert.ok(cfPopover.items.some((i) => i.name === "Profit share payment" && i.amount === -9713.41));
  assert.ok(!cfPopover.items.some((i) => i.name.includes("Manual adjustment")));

  // 2. Portal Cashflow expansion: includes Profit share payment row
  const cfNodes = buildCashflowExpansionNodes({
    ddType: "cashSalaries",
    rollingMonths: ["Nov 26"],
    parentValues: [-43445.35],
    keyData,
  });
  assert.ok(cfNodes.some((n) => n.label === "Profit share payment" && n.totalValue === -9713.41));

  // 3. Portal Performance Delivery Staff Costs popover: shows -6000 Profit share accrual release and zero drift
  const perfPopover = buildDeepDiveData({
    ddType: "staffDel",
    periodLabel: "Nov 26",
    monthIndex: 0,
    yearIndex: 2,
    targetDate: new Date(2026, 10, 1),
    cellValue: "15000", // rawR6 (21000) - relDel (6000) = 15000
    keyData,
  });
  const relSec = perfPopover.sections.find((s) => s.key === "profitShareRelease");
  assert.ok(relSec);
  assert.equal(relSec.title, "Profit share accrual release");
  assert.equal(relSec.amount, -6000);
  assert.ok(!perfPopover.sections.some((s) => s.key === "roundingAdj"));

  // 4. Portal Performance expansion: includes -6000 Profit share accrual release node and zero drift
  const perfNodes = buildPerformanceExpansionNodes({
    expType: "staffDel",
    headerMonths: ["Nov 26"],
    parentMonthlyValues: [15000],
    parentTotalValue: 15000,
    yearIdx: 2,
    keyData,
  });
  const relNode = perfNodes.find((n) => n.label === "Profit share accrual release");
  assert.ok(relNode);
  assert.equal(relNode.totalValue, -6000);
  assert.ok(!perfNodes.some((n) => n.isAdjustment));
});

test("Cat65.7: Outgoings Row 238 round-trips cleanly through parseOutgoingsTabToItems and projectOutgoingItemsToGrid", () => {
  const valuesGrid = Array.from({ length: 245 }, () => []);
  valuesGrid[0] = ["Category"];
  valuesGrid[0][21] = "Nov 26";
  valuesGrid[237] = ["Profit share accrual release", "No", "Curr", "Curr", ""];
  valuesGrid[237][21] = 9713.41;

  const parsed = parseOutgoingsTabToItems({
    clientId: "client-1",
    clientName: "Thrive Recruitment Marketing",
    valuesGrid,
    formulasGrid: [],
    notesGrid: {},
  });
  const r238 = parsed.find((it) => it.sheet_row_num === 238);
  assert.ok(r238);
  assert.equal(r238.section, "system");
  assert.equal(r238.is_system_row, true);
  assert.equal(r238.monthly_amounts["21"], 9713.41);

  const projected = projectOutgoingItemsToGrid({
    items: parsed,
    baseValuesGrid: [valuesGrid[0]],
    baseFormulasGrid: [valuesGrid[0]],
  });
  assert.equal(projected.valuesGrid[237][0], "Profit share accrual release");
  assert.equal(projected.valuesGrid[237][21], 9713.41);
});

test("Cat65.8: getCashflowReconData bounds adjustment-row scan to Table 1 (differenceRowIndex) and excludes adjustments from isDividends", () => {
  const srcPath = path.resolve(process.cwd(), "services/cashflowReconService.js");
  const src = fs.readFileSync(srcPath, "utf8");
  assert.match(src, /for\s*\(\s*let\s+r\s*=\s*0\s*;\s*r\s*<=\s*differenceRowIndex\s*;\s*r\+\+\s*\)/);
  assert.doesNotMatch(
    src,
    /Pre-scan row labels[\s\S]{0,600}for\s*\(\s*let\s+r\s*=\s*0\s*;\s*r\s*<\s*rowData\.length\s*;\s*r\+\+\s*\)/
  );
  assert.match(src, /const\s+isDividends\s*=\s*lowerLabel\.includes\(["']dividends as salary["']\)\s*&&\s*!lowerLabel\.includes\(["']adjustment["']\)/);
});

