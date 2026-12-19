import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { compileWeeklyCashflowModel } from "../../services/weeklyCashflowEngine.js";
import { buildWeeklyRunningBalanceRows } from "../../utils/cashflowHorizonAndBasisHelper.js";
import {
  extractSandboxCandidateInvoices,
  applyWhatIfSandboxToWeekly,
} from "../../utils/cashWhatIfSandboxHelper.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

test("Cat157.1: compileWeeklyCashflowModel attaches runningBalance and orders same-day inflows before outflows", () => {
  // Mirrors the screenshot week: 26-Dec-26 – 1-Jan-27 with opening £6,479 dipping to -£35 on 28-Dec
  const model = compileWeeklyCashflowModel({
    todayYmd: "2026-12-26",
    openingBalance: 6479,
    vatRate: 0,
    defaultDaysToPay: 0,
    paymentDayProfile: { netPayDay: 28, dividendsDay: 28, vatDdDay: 10, corpTaxDay: 1 },
    jobs: [
      { id: "j_luc", tab_type: "confirmed", customer_name: "Placefirst", job_name: "Listings", vat_applicable: "no" },
      { id: "j_jud", tab_type: "confirmed", customer_name: "Judilica UK Ltd", job_name: "Aug 26 - Jan 27", vat_applicable: "no" },
    ],
    invoices: [
      { id: "inv_jud", job_id: "j_jud", amount: 20826, invoice_ref: "9587", send_date: "2026-12-30", days_to_pay: 0, status: "Sent" },
    ],
    jobExpenses: [
      { id: "exp_luc", job_id: "j_luc", description: "Lucidity", amount: 368, received_date: "2026-12-27", days_to_pay: 0, vat_applicable: "no", status: "Approved" },
      { id: "exp_ton", job_id: "j_luc", description: "Bill 30 Dec", amount: 1040, received_date: "2026-12-30", days_to_pay: 0, vat_applicable: "no", status: "Approved" },
    ],
    outgoingItems: [
      { id: "c1", section: "contractor", name: "Georgina Walls", vat_applicable: "no" },
      { id: "c2", section: "contractor", name: "Time For Copywriters", vat_applicable: "no" },
    ],
    contractorEntries: [
      { id: "ce1", outgoing_item_id: "c1", amount: 1225, payment_date: "2026-12-28", status: "Approved" },
      { id: "ce2", outgoing_item_id: "c2", amount: 190, payment_date: "2026-12-28", status: "Approved" },
    ],
    monthlyCashflowSeries: [
      { period_ym: "2026-12", metric_key: "R8", numeric_value: -1231 },
      { period_ym: "2026-12", metric_key: "R10", numeric_value: -3500 },
    ],
    cashAdjustmentItems: [
      {
        id: "adj_same_day_in",
        period_ym: "2026-12",
        target_row_key: "cash_incoming_adjustment",
        pipeline_scope: "both",
        effect_mode: "delta",
        amount: 500,
        title: "Same-day refund",
        is_active: true,
        metadata: { expectedDateYmd: "2026-12-28" },
      },
    ],
  });

  const week0 = model.weeks[0];
  assert.equal(week0.openingBalance, 6479);

  // Verify running balance is strictly cumulative and matches closingBalance
  let expectedRunning = week0.openingBalance;
  for (const it of week0.items) {
    expectedRunning = Math.round((expectedRunning + it.amount) * 100) / 100;
    assert.equal(it.runningBalance, expectedRunning);
  }
  assert.equal(expectedRunning, week0.closingBalance);

  // Same-day inflow on 28-Dec must precede outflows so there is no phantom intra-day dip
  const dec28Items = week0.items.filter((it) => it.dateYmd === "2026-12-28");
  assert.ok(dec28Items[0].amount > 0, "same-day inflow must be ordered before outflows");
  assert.ok(dec28Items.slice(1).every((it) => it.amount < 0), "remaining same-day entries are outflows");

  const minItemBal = Math.min(week0.openingBalance, ...week0.items.map((it) => it.runningBalance));
  assert.equal(minItemBal, week0.lowestDailyBalance, "min running balance must equal lowestDailyBalance");
  assert.equal(week0.lowestDailyDate, "2026-12-28");
  assert.equal(week0.lowestDailyBalance, 465); // 6479 - 368 + 500 - 1225 - 190 - 1231 - 3500 = 465

  // Without the +500 adjustment on 28-Dec, Dividends pushes balance from +3465 to -35
  const dipModel = compileWeeklyCashflowModel({
    todayYmd: "2026-12-26",
    openingBalance: 6479,
    vatRate: 0,
    defaultDaysToPay: 0,
    paymentDayProfile: { netPayDay: 28, dividendsDay: 28, vatDdDay: 10, corpTaxDay: 1 },
    jobs: [{ id: "j_jud", tab_type: "confirmed", customer_name: "Judilica UK Ltd", job_name: "Retainer", vat_applicable: "no" }],
    invoices: [{ id: "inv_jud", job_id: "j_jud", amount: 20826, invoice_ref: "9587", send_date: "2026-12-30", days_to_pay: 0, status: "Sent" }],
    outgoingItems: [
      { id: "c1", section: "contractor", name: "Georgina Walls", vat_applicable: "no" },
      { id: "c2", section: "contractor", name: "Time For Copywriters", vat_applicable: "no" },
    ],
    contractorEntries: [
      { id: "ce1", outgoing_item_id: "c1", amount: 1225, payment_date: "2026-12-28", status: "Approved" },
      { id: "ce2", outgoing_item_id: "c2", amount: 190, payment_date: "2026-12-28", status: "Approved" },
    ],
    jobExpenses: [{ id: "exp_luc", job_id: "j_jud", description: "Lucidity", amount: 368, received_date: "2026-12-27", days_to_pay: 0, vat_applicable: "no", status: "Approved" }],
    monthlyCashflowSeries: [
      { period_ym: "2026-12", metric_key: "R8", numeric_value: -1231 },
      { period_ym: "2026-12", metric_key: "R10", numeric_value: -3500 },
    ],
  });
  const dipWeek = dipModel.weeks[0];
  assert.equal(dipWeek.lowestDailyBalance, -35);
  const divEvt = dipWeek.items.find((it) => it.category === "dividends");
  assert.equal(divEvt.runningBalance, -35);
});

test("Cat157.2: buildWeeklyRunningBalanceRows flags crossing, deeper week low, opening-negative, reserve dip, and healthy weeks accurately", () => {
  // 1) Single crossing that is also the week low
  const singleCross = buildWeeklyRunningBalanceRows({
    openingBalance: 6479,
    closingBalance: 16266,
    lowestDailyBalance: -35,
    lowestDailyDate: "2026-12-28",
    items: [
      { id: "1", dateYmd: "2026-12-27", label: "Lucidity", amount: -368 },
      { id: "2", dateYmd: "2026-12-28", label: "Salaries", amount: -2646 },
      { id: "3", dateYmd: "2026-12-28", label: "Dividends", amount: -3500 },
      { id: "4", dateYmd: "2026-12-30", label: "Judilica", amount: 20826 },
      { id: "5", dateYmd: "2027-01-01", label: "Overheads", amount: -4525 },
    ],
  });
  assert.equal(singleCross.openingIsBelowZero, false);
  assert.equal(singleCross.rows[2].runningBalance, -35);
  assert.equal(singleCross.rows[2].pushedBelowZero, true);
  assert.equal(singleCross.rows[2].isBelowZero, true);
  assert.equal(singleCross.rows[2].isWeekLow, true);
  assert.equal(singleCross.rows[2].isDayLast, true);
  assert.equal(singleCross.rows[3].isBelowZero, false);

  // 2) Multi-row sub-zero run: distinct pushedBelowZero vs deeper isWeekLow
  const multiRun = buildWeeklyRunningBalanceRows({
    openingBalance: 100,
    closingBalance: 500,
    lowestDailyBalance: -300,
    lowestDailyDate: "2026-12-29",
    items: [
      { id: "a", dateYmd: "2026-12-28", label: "Bill 1", amount: -200 },
      { id: "b", dateYmd: "2026-12-29", label: "Bill 2", amount: -200 },
      { id: "c", dateYmd: "2026-12-30", label: "Receipt", amount: 800 },
    ],
  });
  assert.equal(multiRun.rows[0].pushedBelowZero, true);
  assert.equal(multiRun.rows[0].isWeekLow, false);
  assert.equal(multiRun.rows[1].pushedBelowZero, false);
  assert.equal(multiRun.rows[1].isBelowZero, true);
  assert.equal(multiRun.rows[1].isWeekLow, true);
  assert.equal(multiRun.rows[2].isBelowZero, false);

  // 3) Opening already below zero
  const openNeg = buildWeeklyRunningBalanceRows({
    openingBalance: -500,
    closingBalance: -200,
    lowestDailyBalance: -800,
    lowestDailyDate: "2026-12-27",
    items: [
      { id: "x", dateYmd: "2026-12-27", label: "Bill", amount: -300 },
      { id: "y", dateYmd: "2026-12-28", label: "Inflow", amount: 600 },
    ],
  });
  assert.equal(openNeg.openingIsBelowZero, true);
  assert.equal(openNeg.rows[0].pushedBelowZero, false);
  assert.equal(openNeg.rows[0].isBelowZero, true);
  assert.equal(openNeg.rows[0].isWeekLow, true);
  assert.equal(openNeg.rows[1].isBelowZero, true);

  // 4) Below-reserve positive dip marks isBelowReserve + isWeekLow
  const reserveDip = buildWeeklyRunningBalanceRows(
    {
      openingBalance: 12000,
      closingBalance: 14000,
      lowestDailyBalance: 8000,
      lowestDailyDate: "2026-12-27",
      items: [
        { id: "r1", dateYmd: "2026-12-27", label: "Rent", amount: -4000 },
        { id: "r2", dateYmd: "2026-12-30", label: "Client", amount: 6000 },
      ],
    },
    { reserveThreshold: 10000 }
  );
  assert.equal(reserveDip.rows[0].isBelowZero, false);
  assert.equal(reserveDip.rows[0].isBelowReserve, true);
  assert.equal(reserveDip.rows[0].isWeekLow, true);

  // 5) Healthy monotonic increasing week emits no badges
  const healthy = buildWeeklyRunningBalanceRows(
    {
      openingBalance: 20000,
      closingBalance: 30000,
      lowestDailyBalance: 20000,
      lowestDailyDate: "2026-12-26",
      items: [
        { id: "h1", dateYmd: "2026-12-27", label: "Invoice 1", amount: 4000 },
        { id: "h2", dateYmd: "2026-12-29", label: "Invoice 2", amount: 6000 },
      ],
    },
    { reserveThreshold: 10000 }
  );
  assert.ok(healthy.rows.every((r) => !r.pushedBelowZero && !r.isWeekLow && !r.isBelowZero && !r.isBelowReserve));
});

test("Cat157.3: applyWhatIfSandboxToWeekly shifts items, inserts custom overlay, recomputes running balances, and keeps fallback without items", () => {
  const baseWeekly = compileWeeklyCashflowModel({
    todayYmd: "2026-05-01",
    openingBalance: 10000,
    vatRate: 0,
    defaultDaysToPay: 0,
    jobs: [{ id: "j1", tab_type: "confirmed", customer_name: "Beta Corp", job_name: "Build", vat_applicable: "no" }],
    invoices: [{ id: "inv1", job_id: "j1", amount: 15000, invoice_ref: "INV-200", send_date: "2026-05-04", days_to_pay: 0, status: "Sent" }],
    jobExpenses: [{ id: "exp1", job_id: "j1", description: "Supplier", amount: 12000, received_date: "2026-05-06", days_to_pay: 0, vat_applicable: "no", status: "Approved" }],
  });
  const candidates = extractSandboxCandidateInvoices({ weeklyData: baseWeekly });

  // Shift invoice +14 days from week 0 into week 2, plus custom provisional adjustment in week 1
  const sim = applyWhatIfSandboxToWeekly({
    weeklyData: baseWeekly,
    invoiceShiftsById: { [candidates[0].id]: 14 },
    customDeltaByWeekIdx: { "1": -500 },
    candidateInvoices: candidates,
  });

  assert.equal(sim.hasSandboxOverlay, true);
  assert.equal(sim.weeks[0].items.some((it) => it.id === candidates[0].id), false, "shifted invoice removed from original week");
  assert.equal(sim.weeks[0].lowestDailyBalance, -2000, "week 0 drops to -2000 once £15k inflow leaves");
  assert.equal(sim.weeks[0].items[0].runningBalance, -2000);
  assert.equal(sim.weeks[1].items.some((it) => it.id === "sandbox_custom_1" && it.amount === -500 && it.runningBalance === -2500), true);
  const movedInv = sim.weeks[2].items.find((it) => it.id === candidates[0].id);
  assert.ok(movedInv, "shifted invoice lands in target week");
  assert.equal(movedInv.dateYmd, "2026-05-18");
  assert.equal(movedInv.isSandboxShifted, true);
  assert.ok(movedInv.subLabel.includes("shifted +14d"));
  assert.equal(movedInv.runningBalance, 12500);
  assert.equal(sim.summary.lowestDailyBalance, -2500);

  // Intra-week shift updates dateYmd and suffix cleanly
  const intraSim = applyWhatIfSandboxToWeekly({
    weeklyData: baseWeekly,
    invoiceShiftsById: { [candidates[0].id]: 2 },
    candidateInvoices: candidates,
  });
  const intraInv = intraSim.weeks[0].items.find((it) => it.id === candidates[0].id);
  assert.equal(intraInv.dateYmd, "2026-05-06");
  assert.ok(intraInv.subLabel.includes("shifted +2d"));
  // On 6-May, +15k inflow orders before -12k outflow
  assert.equal(intraSim.weeks[0].items[0].id, candidates[0].id);
  assert.equal(intraSim.weeks[0].items[0].runningBalance, 25000);
  assert.equal(intraSim.weeks[0].items[1].runningBalance, 13000);

  // Backward compatibility: fixture without .items keeps fallback math intact
  const minimalWeekly = {
    openingBalance: 10000,
    weeks: [
      { weekIndex: 0, startYmd: "2026-05-01", endYmd: "2026-05-07", inflows: 15000, adjustmentsNet: 0, netMovement: 15000, closingBalance: 25000, lowestDailyBalance: 10000 },
      { weekIndex: 1, startYmd: "2026-05-08", endYmd: "2026-05-14", inflows: 0, adjustmentsNet: 0, netMovement: 0, closingBalance: 25000, lowestDailyBalance: 25000 },
    ],
  };
  const fallbackSim = applyWhatIfSandboxToWeekly({
    weeklyData: minimalWeekly,
    invoiceShiftsById: { inv1: 7 },
    candidateInvoices: [{ id: "inv1", expectedDateYmd: "2026-05-04", grossAmount: 15000 }],
  });
  assert.equal(fallbackSim.weeks[0].closingBalance, 10000);
  assert.equal(fallbackSim.weeks[1].closingBalance, 25000);
});

test("Cat157.4: WeeklyCashflowView renders running balance table with opening, closing, badges, zero emojis, and zero spreadsheet terms", () => {
  const src = fs.readFileSync(path.join(ROOT, "components/cash/WeeklyCashflowView.jsx"), "utf8");
  for (const snippet of [
    "buildWeeklyRunningBalanceRows",
    "Running balance",
    "Opening balance",
    "Closing balance",
    "Below zero",
    "Week low",
    "Below zero · week low",
  ]) {
    assert.ok(src.includes(snippet), `WeeklyCashflowView.jsx should include "${snippet}"`);
  }
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(src), "WeeklyCashflowView.jsx contains zero decorative emojis");
  assert.ok(!/google\s*sheets|importrange/i.test(src), "WeeklyCashflowView.jsx leaks zero spreadsheet terms");
});
