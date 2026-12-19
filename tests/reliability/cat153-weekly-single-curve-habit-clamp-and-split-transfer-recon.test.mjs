import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  extractSandboxCandidateInvoices,
  buildHabitShiftsMap,
  applyWhatIfSandboxToMonthly,
  applyWhatIfSandboxToWeekly,
} from "../../utils/cashWhatIfSandboxHelper.js";
import { computeSplitTaxTransferAllocation } from "../../utils/cashflowHorizonAndBasisHelper.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

test("Cat153.1: 13-week WeeklyCashflowView renders only one active scenario line", () => {
  const src = fs.readFileSync(path.join(ROOT, "components/cash/WeeklyCashflowView.jsx"), "utf8");
  assert.ok(!src.includes("hasComparisonCurves"), "multi-scenario overlay block removed from 13-week chart");
  assert.ok(src.includes("activeScenarioLabel"), "legend displays active selected scenario label");
  assert.ok(src.includes("toPath(closingVals)"), "plots single active closingVals line");
});

test("Cat153.2: early payment-habit shifts clamp to today/open month and conserve cash", () => {
  const rawWeeklyRoot = {
    todayYmd: "2026-12-19",
    upcomingUnpaidInvoices: [
      {
        id: "inv_late_dec",
        customerName: "Space Pets Ltd",
        sendDateYmd: "2026-11-26",
        expectedDateYmd: "2026-12-26",
        periodYm: "2026-12",
        assumedDaysToPay: 30,
        unweightedGrossAmount: 4928.58,
        weightedGrossAmount: 4928.58,
        highProbGrossAmount: 4928.58,
        confirmedGrossAmount: 4928.58,
        isPipeline: false,
        isHighProb: true,
      },
      {
        id: "inv_future_feb",
        customerName: "Divertimenti",
        sendDateYmd: "2027-02-01",
        expectedDateYmd: "2027-03-03",
        periodYm: "2027-03",
        assumedDaysToPay: 30,
        unweightedGrossAmount: 10000,
        weightedGrossAmount: 10000,
        highProbGrossAmount: 10000,
        confirmedGrossAmount: 10000,
        isPipeline: false,
        isHighProb: true,
      },
    ],
  };

  const candidates = extractSandboxCandidateInvoices({
    rawWeeklyRoot,
    basisKey: "weighted",
    statsByCustomer: {
      "space pets": { sampleCount: 5, medianDaysToPay: 0, p75DaysToPay: 5 },
      divertimenti: { sampleCount: 4, medianDaysToPay: 17, p75DaysToPay: 18 },
    },
    todayYmd: "2026-12-19",
    firstOpenMonthYm: "2026-12",
  });

  const habit = buildHabitShiftsMap(candidates);
  // Dec-26 cannot be shifted earlier than today (2026-12-19) -> max -7d (never -30d into closed Nov-26!)
  assert.equal(habit.shiftsById.inv_late_dec, -7);
  // Mar-03 shifted by -13d -> Feb-18 (valid, > send date Feb-01)
  assert.equal(habit.shiftsById.inv_future_feb, -13);

  // Even if a caller manually forces a -30d shift on Dec-26, conservation-of-cash clamps to Dec-26 -> Dec-26 (open month)
  const monthly = applyWhatIfSandboxToMonthly({
    baseOpeningNums: [94743, 107806, 146207, 153770],
    baseNetNums: [13063, 38401, 7563, -28330],
    baseClosingNums: [107806, 146207, 153770, 125440],
    windowMonthKeys: ["2026-11", "2026-12", "2027-01", "2027-02"],
    hasActualClosingForLatest: true,
    invoiceShiftsById: { inv_late_dec: -30, inv_future_feb: -13 },
    candidateInvoices: candidates,
    seriesMode: "weighted",
  });
  // Closed Nov-26 untouched; Dec-26 does NOT lose £4,928.58!
  assert.equal(monthly.monthlyDeltas[0], 0);
  assert.equal(monthly.monthlyDeltas[1], 0);
  assert.equal(monthly.monthlyDeltas[2], 0);
  assert.equal(monthly.monthlyDeltas[3], 10000); // Feb pulled forward from Mar

  // Weekly view clamps pre-Week-1 early shifts into Week 1 (idx 0)
  const weekly = applyWhatIfSandboxToWeekly({
    weeklyData: {
      openingBalance: 100000,
      weeks: [
        { weekIndex: 0, startYmd: "2026-12-19", endYmd: "2026-12-25", inflows: 0, adjustmentsNet: 0, netMovement: 0, closingBalance: 100000, lowestDailyBalance: 100000 },
        { weekIndex: 1, startYmd: "2026-12-26", endYmd: "2027-01-01", inflows: 4928.58, adjustmentsNet: 0, netMovement: 4928.58, closingBalance: 104928.58, lowestDailyBalance: 100000 },
      ],
    },
    invoiceShiftsById: { inv_late_dec: -30 },
    candidateInvoices: candidates,
  });
  assert.equal(weekly.weeks[0].closingBalance, 104928.58);
  assert.equal(weekly.weeks[1].closingBalance, 104928.58);
});

test("Cat153.3: computeSplitTaxTransferAllocation splits missed, corp_first, proportional, and custom modes", () => {
  const missed = computeSplitTaxTransferAllocation({
    transferActual: 0,
    corpCurrentTotal: -3000,
    vatCurrentTotal: -7000,
    mode: "missed",
  });
  assert.equal(missed.corpActual, 0);
  assert.equal(missed.vatActual, 0);
  assert.equal(missed.corpVarianceDelta, 3000);
  assert.equal(missed.vatVarianceDelta, 7000);
  assert.equal(missed.corpSuggestedCarryOver, -3000);
  assert.equal(missed.vatSuggestedCarryOver, -7000);

  const corpFirst = computeSplitTaxTransferAllocation({
    transferActual: -6000,
    corpCurrentTotal: -3000,
    vatCurrentTotal: -7000,
    mode: "corp_first",
  });
  assert.equal(corpFirst.corpActual, -3000);
  assert.equal(corpFirst.vatActual, -3000);
  assert.equal(corpFirst.corpVarianceDelta, 0);
  assert.equal(corpFirst.vatVarianceDelta, 4000);
  assert.equal(corpFirst.vatSuggestedCarryOver, -4000);

  const prop = computeSplitTaxTransferAllocation({
    transferActual: -5000,
    corpCurrentTotal: -3000,
    vatCurrentTotal: -7000,
    mode: "proportional",
  });
  assert.equal(prop.corpActual, -1500);
  assert.equal(prop.vatActual, -3500);
  assert.equal(prop.unallocatedDiff, 0);

  const custom = computeSplitTaxTransferAllocation({
    transferActual: -6000,
    corpCurrentTotal: -3000,
    vatCurrentTotal: -7000,
    mode: "custom",
    customCorpActual: -2000,
  });
  assert.equal(custom.corpActual, -2000);
  assert.equal(custom.vatActual, -4000);
  assert.equal(custom.unallocatedDiff, 0);
});

test("Cat153.4: CashWhatIfSandboxBar collapses upcoming invoices by default and reserves fixed status-row height", () => {
  const src = fs.readFileSync(path.join(ROOT, "components/cash/CashWhatIfSandboxBar.jsx"), "utf8");
  assert.ok(src.includes("useState(false)"), "invoicesExpanded starts collapsed by default");
  assert.ok(src.includes("aria-expanded={invoicesExpanded}"), "expansion toggle exposes aria-expanded");
  assert.ok(src.includes('minHeight: "30px"'), "planner header reserves height to prevent jump");
  assert.ok(src.includes('height: "18px"') && src.includes("\\u00A0"), "status row always reserves fixed height");
});
