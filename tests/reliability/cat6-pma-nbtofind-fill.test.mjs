import test from "node:test";
import assert from "node:assert/strict";

const {
  getNbMonthKey,
  parseNbAmount,
  formatNbCurrency,
  buildSetForYearPlan,
  buildDragFillPlan,
  applyOptimisticNbRowUpdate,
} = await import("../../utils/nbToFindFillHelpers.js");

function makeMonths({ count = 12, omitColLetter = false, values = [] } = {}) {
  const names = ["Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec", "Jan", "Feb", "Mar"];
  const letters = ["G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R"];
  const list = [];
  for (let i = 0; i < count; i += 1) {
    const year = i < 9 ? 2026 : 2027;
    const monthNum = i < 9 ? i + 4 : i - 8;
    const isoMonth = `${year}-${String(monthNum).padStart(2, "0")}`;
    const item = {
      monthLabel: `${names[i]} ${String(year).slice(-2)}`,
      isoMonth,
      value: values[i] ?? "",
      note: "",
    };
    if (!omitColLetter) {
      item.colLetter = letters[i];
    }
    list.push(item);
  }
  return list;
}

function makeFlags(inactiveIndices = []) {
  const inactiveSet = new Set(inactiveIndices);
  const months = makeMonths();
  return months.map((m, idx) => ({
    ...m,
    value: inactiveSet.has(idx) ? "No" : "Yes",
  }));
}

test("parseNbAmount & formatNbCurrency handle UK/US, European dot-thousands, zero, and invalid inputs", () => {
  assert.equal(parseNbAmount("£10,000"), 10000);
  assert.equal(parseNbAmount("12500.5"), 12500.5);
  assert.equal(parseNbAmount("-£1,200"), -1200);
  assert.equal(parseNbAmount("(£1,200)"), -1200);
  assert.equal(parseNbAmount("0"), 0);

  // European dot-thousands & comma-decimal
  assert.equal(parseNbAmount("€10.000", "."), 10000);
  assert.equal(parseNbAmount("1.250.000", "."), 1250000);
  assert.equal(parseNbAmount("10.000,50", "."), 10000.5);
  assert.equal(parseNbAmount("1250,50", "."), 1250.5);

  // Blank / dash / invalid
  assert.equal(Number.isNaN(parseNbAmount("")), true);
  assert.equal(Number.isNaN(parseNbAmount("-")), true);
  assert.equal(Number.isNaN(parseNbAmount("—")), true);
  assert.equal(Number.isNaN(parseNbAmount("abc")), true);
  assert.equal(Number.isNaN(parseNbAmount("10,000abc")), true);

  assert.equal(formatNbCurrency(10000, "£", ","), "£10,000");
  assert.equal(formatNbCurrency(10000, "€", "."), "€10.000");
  assert.equal(formatNbCurrency(-1200, "£", ","), "-£1,200");
  assert.equal(formatNbCurrency(NaN, "£", ","), "");
});

test("buildSetForYearPlan computes monthly mode across all 12 months", () => {
  const months = makeMonths();
  const flags = makeFlags();

  const plan = buildSetForYearPlan({
    months,
    activeFlags: flags,
    mode: "monthly",
    amountRaw: "10,000",
    scope: "all",
    currencySymbol: "£",
    thousandsSeparator: ",",
  });

  assert.equal(plan.valid, true);
  assert.equal(plan.perMonthNum, 10000);
  assert.equal(plan.appliedTotal, 120000);
  assert.equal(plan.isRoundedDiff, false);
  assert.equal(plan.targetCount, 12);
  assert.equal(plan.displayValue, "£10,000");
  assert.equal(plan.appliedTotalFormatted, "£120,000");
  assert.equal(plan.updates.length, 12);
  assert.equal(plan.updates[0].sendValue, "10000");
  assert.equal(plan.updates[0].displayValue, "£10,000");
  assert.equal(plan.updates[0].isoMonth, "2026-04");
  assert.equal(plan.updates[11].isoMonth, "2027-03");
});

test("buildSetForYearPlan computes annual evenly split mode and detects rounding", () => {
  const months = makeMonths();
  const flags = makeFlags();

  const evenPlan = buildSetForYearPlan({
    months,
    activeFlags: flags,
    mode: "annual",
    amountRaw: "120000",
    scope: "all",
  });
  assert.equal(evenPlan.valid, true);
  assert.equal(evenPlan.perMonthNum, 10000);
  assert.equal(evenPlan.appliedTotal, 120000);
  assert.equal(evenPlan.isRoundedDiff, false);

  const roundedPlan = buildSetForYearPlan({
    months,
    activeFlags: flags,
    mode: "annual",
    amountRaw: "100000",
    scope: "all",
  });
  assert.equal(roundedPlan.valid, true);
  assert.equal(roundedPlan.perMonthNum, 8333);
  assert.equal(roundedPlan.appliedTotal, 99996);
  assert.equal(roundedPlan.isRoundedDiff, true);
  assert.equal(roundedPlan.appliedTotalFormatted, "£99,996");
});

test("buildSetForYearPlan respects active_only scope and handles 0 active months", () => {
  const months = makeMonths();
  const flagsWithFourInactive = makeFlags([0, 1, 2, 3]);

  const monthlyActive = buildSetForYearPlan({
    months,
    activeFlags: flagsWithFourInactive,
    mode: "monthly",
    amountRaw: "5000",
    scope: "active_only",
  });
  assert.equal(monthlyActive.valid, true);
  assert.equal(monthlyActive.activeCount, 8);
  assert.equal(monthlyActive.targetCount, 8);
  assert.equal(monthlyActive.appliedTotal, 40000);
  assert.deepEqual(
    monthlyActive.updates.map((u) => u.idx),
    [4, 5, 6, 7, 8, 9, 10, 11]
  );

  const annualActive = buildSetForYearPlan({
    months,
    activeFlags: flagsWithFourInactive,
    mode: "annual",
    amountRaw: "80000",
    scope: "active_only",
  });
  assert.equal(annualActive.valid, true);
  assert.equal(annualActive.perMonthNum, 10000);
  assert.equal(annualActive.appliedTotal, 80000);

  const allInactiveFlags = makeFlags([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  const noneActive = buildSetForYearPlan({
    months,
    activeFlags: allInactiveFlags,
    mode: "monthly",
    amountRaw: "5000",
    scope: "active_only",
  });
  assert.equal(noneActive.valid, false);
  assert.equal(noneActive.reason, "no_active_months");
});

test("buildSetForYearPlan allows 0, rejects negative/invalid, and works without colLetter (ClientManager)", () => {
  const redactedMonths = makeMonths({ omitColLetter: true });
  const flags = makeFlags();

  const zeroPlan = buildSetForYearPlan({
    months: redactedMonths,
    activeFlags: flags,
    mode: "monthly",
    amountRaw: "0",
    scope: "all",
  });
  assert.equal(zeroPlan.valid, true);
  assert.equal(zeroPlan.updates[0].sendValue, "0");
  assert.equal(zeroPlan.updates[0].colLetter, null);
  assert.equal(zeroPlan.updates[0].isoMonth, "2026-04");
  assert.equal(getNbMonthKey(redactedMonths[0], 0), "2026-04");

  const emptyPlan = buildSetForYearPlan({ months: redactedMonths, activeFlags: flags, amountRaw: "" });
  assert.equal(emptyPlan.valid, false);
  assert.equal(emptyPlan.reason, "empty");

  const negPlan = buildSetForYearPlan({ months: redactedMonths, activeFlags: flags, amountRaw: "-500" });
  assert.equal(negPlan.valid, false);
  assert.equal(negPlan.reason, "negative");

  const badPlan = buildSetForYearPlan({ months: redactedMonths, activeFlags: flags, amountRaw: "abc" });
  assert.equal(badPlan.valid, false);
  assert.equal(badPlan.reason, "invalid_number");
});

test("buildDragFillPlan handles left-to-right, right-to-left, European currency, clearing, and same-cell", () => {
  const months = makeMonths();

  const lr = buildDragFillPlan({
    months,
    startIdx: 2,
    endIdx: 5,
    sourceValue: "€10.000",
    currencySymbol: "€",
    thousandsSeparator: ".",
  });
  assert.equal(lr.spanCount, 4);
  assert.equal(lr.sendValue, "10000");
  assert.equal(lr.displayValue, "€10.000");
  assert.deepEqual(
    lr.updates.map((u) => u.idx),
    [3, 4, 5]
  );

  const rl = buildDragFillPlan({
    months,
    startIdx: 4,
    endIdx: 1,
    sourceValue: "£7,500",
    currencySymbol: "£",
    thousandsSeparator: ",",
  });
  assert.equal(rl.spanCount, 4);
  assert.deepEqual(
    rl.updates.map((u) => u.idx),
    [1, 2, 3]
  );
  assert.equal(rl.updates[0].sendValue, "7500");

  const clearDrag = buildDragFillPlan({
    months,
    startIdx: 0,
    endIdx: 2,
    sourceValue: "-",
  });
  assert.equal(clearDrag.sendValue, "");
  assert.equal(clearDrag.displayValue, "");
  assert.equal(clearDrag.updates.length, 2);

  const sameCell = buildDragFillPlan({
    months,
    startIdx: 3,
    endIdx: 3,
    sourceValue: "£5,000",
  });
  assert.equal(sameCell.updates.length, 0);
  assert.equal(sameCell.spanCount, 0);
});

test("applyOptimisticNbRowUpdate updates only targeted FY & months and recalculates total (Admin + ClientManager)", () => {
  const fy1Months = makeMonths({ omitColLetter: true, values: ["£1,000", "£2,000", ...Array(10).fill("")] });
  const fy2Months = makeMonths({ omitColLetter: true, values: Array(12).fill("£500") });

  const prevNbData = {
    sections: {
      row3: {
        label: "New business to find revenue",
        fyData: {
          fy1: { label: "New business to find revenue", months: fy1Months, total: "£3,000" },
          fy2: { label: "New business to find revenue", months: fy2Months, total: "£6,000" },
        },
      },
    },
  };

  const plan = buildSetForYearPlan({
    months: fy1Months,
    activeFlags: makeFlags([0, 1]),
    mode: "monthly",
    amountRaw: "10000",
    scope: "active_only",
  });

  const next = applyOptimisticNbRowUpdate(prevNbData, {
    rowNum: 3,
    fyId: "fy1",
    updates: plan.updates,
    currencySymbol: "£",
    thousandsSeparator: ",",
  });

  // First two months preserved, remaining 10 updated to £10,000 -> total £103,000
  assert.equal(next.sections.row3.fyData.fy1.months[0].value, "£1,000");
  assert.equal(next.sections.row3.fyData.fy1.months[1].value, "£2,000");
  assert.equal(next.sections.row3.fyData.fy1.months[2].value, "£10,000");
  assert.equal(next.sections.row3.fyData.fy1.months[11].value, "£10,000");
  assert.equal(next.sections.row3.fyData.fy1.total, "£103,000");

  // Other FY untouched
  assert.equal(next.sections.row3.fyData.fy2.total, "£6,000");
  assert.equal(next.sections.row3.fyData.fy2.months[0].value, "£500");
});
