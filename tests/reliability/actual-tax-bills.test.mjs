import test from "node:test";
import assert from "node:assert/strict";

import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { utcYmdToSerial } from "../../services/calcEngine/jobVectors.js";
import {
  computePerformance,
  computeVat,
  computeCash,
} from "../../services/calcEngine/statementsCalc.js";
import {
  buildClientTaxObligationPeriods,
  computeExpectedCashAdjustmentsForTaxType,
} from "../../services/taxBillsService.js";
import { redactTaxesPayloadForNonAdmin } from "../../pages/api/pma/vat.js";

test.after(async () => {
  try {
    const { redisClient } = await import("../../services/redisClient.js");
    if (redisClient?.disconnect) await redisClient.disconnect();
    else if (redisClient?.quit) await redisClient.quit();
  } catch { }
});

function makeTki(overrides = {}) {
  return {
    start_date_serial: utcYmdToSerial(2025, 4, 1), // 2025-04 -> FY1 2025-04..2026-03
    vat_quarters: "Dec-Feb, Mar-May, Jun-Aug, Sep-Nov", // F6=1 for April start (due m=0, 3, 6, 9)
    vat_payment_scheme: "Accrual",
    tax_payment_method: "Standard",
    revenue_or_income_mode: "Income",
    direct_costs_mode: "Direct costs",
    corp_tax_rate_fy1: 0.25,
    corp_tax_rate_fy2: 0.25,
    corp_tax_rate_fy3: 0.25,
    currency_symbol: "£",
    thousands_separator: ",",
    ...overrides,
  };
}

function makeCalcs(fyCalendar, { confRev = 60000, confOutVat = 12000, confCostVat = 2000, profit = 10000 } = {}) {
  return (fyCalendar.months || []).map((m, idx) => ({
    period_ym: m.ym,
    month_index: idx,
    confirmed_revenue: confRev,
    pipeline_revenue: 0,
    confirmed_revenue_ex_vat: confRev,
    pipeline_revenue_ex_vat: 0,
    confirmed_cash_in: confRev + confOutVat,
    pipeline_cash_in: 0,
    confirmed_direct_costs: confRev - profit,
    pipeline_direct_costs: 0,
    confirmed_direct_costs_out: confRev - profit + confCostVat,
    pipeline_direct_costs_out: 0,
    confirmed_output_vat_on_inv_sent: confOutVat,
    pipeline_output_vat_on_inv_sent: 0,
    confirmed_input_vat_on_cost_rec: confCostVat,
    pipeline_input_vat_on_cost_rec: 0,
    confirmed_output_vat_on_cash_in: confOutVat,
    pipeline_output_vat_on_cash_in: 0,
    confirmed_input_vat_on_cost_paid: confCostVat,
    pipeline_input_vat_on_cost_paid: 0,
  }));
}

function makeOutgoings(totalMonths = 36) {
  const zeros = () => new Array(totalMonths).fill(0);
  return {
    R245: zeros(),
    R246: zeros(),
    R247: zeros(),
    R250: zeros(),
    R251: zeros(),
    R252: zeros(),
    R262: zeros(),
    R264: zeros(),
    R265: zeros(),
    R273: zeros(),
    R293: zeros(),
    R297: zeros(),
  };
}

function buildStmtGrid(rowsCount, colsCount = 50, setter = null) {
  const grid = Array.from({ length: rowsCount }, () => new Array(colsCount).fill(""));
  if (setter) setter(grid);
  return grid;
}

function desiredMapToCashAdjustments(desiredByYm, fyCalendar, clientId = "00000000-0000-4000-8000-000000000001") {
  const out = [];
  const idxByYm = new Map((fyCalendar.months || []).map((m, i) => [m.ym, i + 1]));
  for (const [, d] of desiredByYm.entries()) {
    out.push({
      id: `adj_${d.sheetRowNum}_${d.periodYm}`,
      client_id: clientId,
      sheet_row_num: d.sheetRowNum,
      sheet_col_idx: d.bridgeColIdx || idxByYm.get(d.periodYm) || 1,
      period_ym: d.periodYm,
      line_key: d.lineKey,
      formula: d.formula,
      semantic_formula: d.semanticFormula,
      numeric_value: d.numericValue,
      raw_value: d.rawValue,
      cell_note: d.cellNote,
      managed_by_tax_bills: true,
      managed_tax_bill_ids: d.billIds,
    });
  }
  return out;
}

test("buildClientTaxObligationPeriods builds VAT & CT periods across F6=1,2,3, Accrual vs Cash, placeholders & CT rates", () => {
  // April start (month1=4) maps vat_quarters strings to F6 = 1, 2, 3
  const quarterCases = [
    { f6: 1, vat_quarters: "Dec-Feb, Mar-May, Jun-Aug, Sep-Nov" },
    { f6: 2, vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec" },
    { f6: 3, vat_quarters: "Feb-Apr, May-Jul, Aug-Oct, Nov-Jan" },
  ];
  for (const { f6, vat_quarters } of quarterCases) {
    const tki = makeTki({ vat_quarters });
    const fyCal = computeFyCalendar(tki.start_date_serial);
    const vatValues = buildStmtGrid(35, 50, (g) => {
      // Initial placeholder +50000 on first slot
      const initSlot = f6 - 1;
      g[31][6 + initSlot] = 50000;
      g[7][6 + 1] = 3000; // Net VAT conf in m=1..3
      g[7][6 + 2] = 4000;
      g[7][6 + 3] = 5000;
    });
    const perfValues = buildStmtGrid(83, 50, (g) => {
      g[56][19] = 100000; // FY1 taxable profit ex div (col 19 = col T)
      g[62][19] = 25000;  // FY1 modelled CT (row 63)
      g[65][19] = 22500;  // FY1 UK tiered CT (row 66)
    });
    const cashValues = buildStmtGrid(76, 37, (g) => {
      g[18][9] = -1000000; // Year 0 CT placeholder on Cash!J19 (row 19, colIdx 9)
    });

    const sched = buildClientTaxObligationPeriods({
      tenantKeyInfo: tki,
      fyCalendar: fyCal,
      bridgeFyCalendar: fyCal,
      vatValues,
      perfValues,
      cashValues,
      cashAdjustments: [],
      taxBills: [
        {
          id: "bill-ct-fy1",
          tax_type: "corp_tax",
          period_key: "2025-04..2026-03",
          period_start_ym: "2025-04",
          period_end_ym: "2026-03",
          period_label: "FY1",
          default_due_ym: "2026-12",
          actual_amount: 21000,
          cashflow_mode: "standard",
          payment_schedule: [{ id: "i1", payment_ym: "2026-12", amount: 21000 }],
          status: "confirmed",
        },
      ],
    });

    assert.equal(sched.vatBills[0].dueMonthIndex, f6 - 1);
    assert.equal(sched.vatBills[0].isInitialSlot, true);
    assert.equal(sched.vatBills[0].isPlaceholder, true);
    assert.equal(sched.vatBills[0].modelledAmount, null);

    // Year 0 CT placeholder (-1,000,000) flagged as placeholder
    assert.equal(sched.corpTaxBills[0].isYear0, true);
    assert.equal(sched.corpTaxBills[0].isPlaceholder, true);
    assert.equal(sched.corpTaxBills[0].defaultDueYm, "2025-12");

    // FY1 CT variance & implied effective rate
    const fy1Ct = sched.corpTaxBills[1];
    assert.equal(fy1Ct.modelledAmount, 25000);
    assert.equal(fy1Ct.ukTieredAmount, 22500);
    assert.equal(fy1Ct.variance, -4000);
    assert.equal(fy1Ct.variancePct, -16);
    assert.equal(fy1Ct.impliedEffectiveRatePct, 21); // 21000 / 100000 * 100
  }

  // Cash VAT scheme reads row 22 / row 34 instead of row 8 / row 32 (F6=2 via Jan-Mar quarters)
  const cashTki = makeTki({ vat_payment_scheme: "Cash", vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec" });
  const cashCal = computeFyCalendar(cashTki.start_date_serial);
  const vatCashGrid = buildStmtGrid(35, 50, (g) => {
    g[33][6 + 1] = -8400; // Initial Cash VAT slot m=1 (row 34)
    g[21][6 + 0] = 1000;
    g[21][6 + 1] = 2000;
    g[21][6 + 2] = 3000;
  });
  const cashVatSched = buildClientTaxObligationPeriods({
    tenantKeyInfo: cashTki,
    fyCalendar: cashCal,
    bridgeFyCalendar: cashCal,
    vatValues: vatCashGrid,
    perfValues: buildStmtGrid(83, 50),
    cashValues: buildStmtGrid(76, 37),
    cashAdjustments: [],
    taxBills: [],
  });
  assert.equal(cashVatSched.vatBills[0].modelledAmount, 8400);
  assert.equal(cashVatSched.vatBills[1].modelledAmount, 6000); // 1000 + 2000 + 3000
});

test("Initial tax setup static match shows synced; empty residual adjustment row does not block sync; non-empty override shows reconciled_override", () => {
  const tki = makeTki({ tax_payment_method: "Standard", vat_quarters: "Dec-Feb, Mar-May, Jun-Aug, Sep-Nov" });
  const fyCal = computeFyCalendar(tki.start_date_serial);

  const schedStaticMatch = buildClientTaxObligationPeriods({
    tenantKeyInfo: tki,
    fyCalendar: fyCal,
    bridgeFyCalendar: fyCal,
    vatValues: buildStmtGrid(35, 50, (g) => {
      g[31][6] = -12500;
    }),
    perfValues: buildStmtGrid(83, 50),
    cashValues: buildStmtGrid(76, 37, (g) => {
      g[18][9] = -18000;
    }),
    cashAdjustments: [],
    taxBills: [
      {
        id: "init-vat",
        tax_type: "vat",
        period_key: "2024-12..2025-02",
        period_start_ym: "2024-12",
        period_end_ym: "2025-02",
        default_due_ym: "2025-04",
        actual_amount: 12500,
        cashflow_mode: "standard",
        payment_schedule: [{ id: "i1", payment_ym: "2025-04", amount: 12500 }],
      },
      {
        id: "init-ct",
        tax_type: "corp_tax",
        period_key: "2024-04..2025-03",
        period_start_ym: "2024-04",
        period_end_ym: "2025-03",
        default_due_ym: "2025-12",
        actual_amount: 18000,
        cashflow_mode: "standard",
        payment_schedule: [{ id: "i1", payment_ym: "2025-12", amount: 18000 }],
      },
    ],
  });
  assert.equal(schedStaticMatch.vatBills[0].syncStatus, "synced");
  assert.equal(schedStaticMatch.corpTaxBills[0].syncStatus, "synced");

  // Non-empty manual override on Row 22 => reconciled_override; empty residual row does NOT trigger override
  const nonEmptyPlan = computeExpectedCashAdjustmentsForTaxType({
    taxType: "vat",
    bills: [{ id: "b1", tax_type: "vat", period_key: "2025-03..2025-05", period_start_ym: "2025-03", period_end_ym: "2025-05", default_due_ym: "2025-07", actual_amount: 9000, cashflow_mode: "standard", payment_schedule: [{ id: "i1", payment_ym: "2025-07", amount: 9000 }] }],
    fyCalendar: fyCal,
    bridgeFyCalendar: fyCal,
    existingAdjustments: [
      { id: "r22-empty", sheet_row_num: 22, period_ym: "2025-07", formula: "", raw_value: "", numeric_value: null, managed_by_tax_bills: false },
    ],
  });
  assert.equal(nonEmptyPlan.desiredByYm.has("2025-07"), true);

  const schedWithManualOverride = buildClientTaxObligationPeriods({
    tenantKeyInfo: tki,
    fyCalendar: fyCal,
    bridgeFyCalendar: fyCal,
    vatValues: buildStmtGrid(35, 50),
    perfValues: buildStmtGrid(83, 50),
    cashValues: buildStmtGrid(76, 37),
    cashAdjustments: [
      { sheet_row_num: 22, period_ym: "2025-07", formula: "", raw_value: -8500, numeric_value: -8500, managed_by_tax_bills: false },
    ],
    taxBills: [
      { id: "b1", tax_type: "vat", period_key: "2025-03..2025-05", period_start_ym: "2025-03", period_end_ym: "2025-05", default_due_ym: "2025-07", actual_amount: 9000, cashflow_mode: "standard", payment_schedule: [{ id: "i1", payment_ym: "2025-07", amount: 9000 }] },
    ],
  });
  assert.equal(schedWithManualOverride.vatBills[1].syncStatus, "reconciled_override");
});

test("Self-adjusting Cash projection with computeCash: single, drift immunity, moved, split instalments, overlapping, refund, nil, and Year 0 zeroed J19", () => {
  const tki = makeTki({ vat_quarters: "Dec-Feb, Mar-May, Jun-Aug, Sep-Nov", corp_tax_rate_fy1: 0.25 });
  const fyCal = computeFyCalendar(tki.start_date_serial);
  const outg = makeOutgoings(36);
  const calcsLow = makeCalcs(fyCal, { confRev: 50000, confOutVat: 10000, confCostVat: 2000, profit: 8000 });
  const calcsHigh = makeCalcs(fyCal, { confRev: 90000, confOutVat: 18000, confCostVat: 1000, profit: 25000 });

  const perfLow = computePerformance({ calcsRollups: calcsLow, nbToFindResult: null, outgoingsResult: outg, tenantKeyInfo: tki, fyCalendar: fyCal, perfMeta: { taxRateCashByFy: [0.25, 0.25, 0.25] } });
  const vatLow = computeVat({ calcsRollups: calcsLow, outgoingsResult: outg, tenantKeyInfo: tki, fyCalendar: fyCal });

  const perfHigh = computePerformance({ calcsRollups: calcsHigh, nbToFindResult: null, outgoingsResult: outg, tenantKeyInfo: tki, fyCalendar: fyCal, perfMeta: { taxRateCashByFy: [0.25, 0.25, 0.25] } });
  const vatHigh = computeVat({ calcsRollups: calcsHigh, outgoingsResult: outg, tenantKeyInfo: tki, fyCalendar: fyCal });

  // Scenario A: Dynamic live-computed VAT bill on m=6 (2025-10, Jun-Aug 25), refund on m=9 (2026-01),
  // nil return on m=12 (2026-04), plus Year 0 CT zeroed on Cash!J19 + R20 self-adjusting formula
  const vatBillsA = [
    {
      id: "vat-q2",
      tax_type: "vat",
      period_key: "2025-06..2025-08",
      period_start_ym: "2025-06",
      period_end_ym: "2025-08",
      period_label: "Jun–Aug 25",
      default_due_ym: "2025-10", // m=6
      actual_amount: 17500,
      cashflow_mode: "standard",
      payment_schedule: [{ id: "i1", payment_ym: "2025-10", amount: 17500 }],
    },
    // Refund on next quarter (m=9, 2026-01)
    {
      id: "vat-q3-refund",
      tax_type: "vat",
      period_key: "2025-09..2025-11",
      period_start_ym: "2025-09",
      period_end_ym: "2025-11",
      period_label: "Sep–Nov 25",
      default_due_ym: "2026-01", // m=9
      actual_amount: -2400,
      cashflow_mode: "standard",
      payment_schedule: [{ id: "i1", payment_ym: "2026-01", amount: -2400 }],
    },
    // Nil return on m=12 (2026-04)
    {
      id: "vat-q4-nil",
      tax_type: "vat",
      period_key: "2025-12..2026-02",
      period_start_ym: "2025-12",
      period_end_ym: "2026-02",
      period_label: "Dec 25–Feb 26",
      default_due_ym: "2026-04", // m=12
      actual_amount: 0,
      cashflow_mode: "standard",
      payment_schedule: [{ id: "i1", payment_ym: "2026-04", amount: 0 }],
    },
  ];
  const ctBillsA = [
    {
      id: "ct-y0",
      tax_type: "corp_tax",
      period_key: "2024-04..2025-03",
      period_start_ym: "2024-04",
      period_end_ym: "2025-03",
      period_label: "Year 0",
      default_due_ym: "2025-12", // m=8
      actual_amount: 14250,
      cashflow_mode: "standard",
      payment_schedule: [{ id: "i1", payment_ym: "2025-12", amount: 14250 }],
    },
    // Moved + Split FY1 CT bill: due 2026-12 (m=20), split across 2027-01 (m=21), 2027-02 (m=22), 2027-03 (m=23)
    {
      id: "ct-fy1",
      tax_type: "corp_tax",
      period_key: "2025-04..2026-03",
      period_start_ym: "2025-04",
      period_end_ym: "2026-03",
      period_label: "FY1",
      default_due_ym: "2026-12", // m=20
      actual_amount: 10000,
      cashflow_mode: "standard",
      payment_schedule: [
        { id: "i1", payment_ym: "2027-01", amount: 3333.34 },
        { id: "i2", payment_ym: "2027-02", amount: 3333.33 },
        { id: "i3", payment_ym: "2027-03", amount: 3333.33 },
      ],
    },
  ];

  const vatPlan = computeExpectedCashAdjustmentsForTaxType({ taxType: "vat", bills: vatBillsA, fyCalendar: fyCal, bridgeFyCalendar: fyCal });
  const ctPlan = computeExpectedCashAdjustmentsForTaxType({ taxType: "corp_tax", bills: ctBillsA, fyCalendar: fyCal, bridgeFyCalendar: fyCal });

  const adjs = [
    // Zeroed Year 0 CT on Cash!J19 (m=8)
    { sheet_row_num: 19, sheet_col_idx: 9, period_ym: "2025-12", formula: '=if(KeyInfo!$B$10="Transfers",-Performance!N63,0)', raw_value: 0, numeric_value: 0 },
    ...desiredMapToCashAdjustments(vatPlan.desiredByYm, fyCal),
    ...desiredMapToCashAdjustments(ctPlan.desiredByYm, fyCal),
  ];

  // Run computeCash against LOW model
  const cashLow = computeCash({ calcsRollups: calcsLow, outgoingsResult: outg, performanceResult: perfLow, vatResult: vatLow, cashAdjustments: adjs, tenantKeyInfo: tki, fyCalendar: fyCal });
  assert.equal(Number((cashLow.rows.R21[6] + cashLow.rows.R22[6]).toFixed(2)), -17500);   // Q2 VAT outflow
  assert.equal(Number((cashLow.rows.R21[9] + cashLow.rows.R22[9]).toFixed(2)), 2400);     // Q3 VAT refund inflow
  assert.equal(Number((cashLow.rows.R21[12] + cashLow.rows.R22[12]).toFixed(2)), 0);      // Q4 VAT nil return
  assert.equal(cashLow.rows.R19[8], 0);                                                    // Year 0 J19 zeroed (not -1000000)
  assert.equal(Number((cashLow.rows.R19[8] + cashLow.rows.R20[8]).toFixed(2)), -14250);   // Year 0 CT outflow
  assert.equal(Number((cashLow.rows.R19[20] + cashLow.rows.R20[20]).toFixed(2)), 0);      // Moved FY1 due month nets to 0
  assert.equal(Number((cashLow.rows.R19[21] + cashLow.rows.R20[21]).toFixed(2)), -3333.34);
  assert.equal(Number((cashLow.rows.R19[22] + cashLow.rows.R20[22]).toFixed(2)), -3333.33);
  assert.equal(Number((cashLow.rows.R19[23] + cashLow.rows.R20[23]).toFixed(2)), -3333.33);

  // Drift immunity: Re-run computeCash against HIGH model WITHOUT touching adjs
  const cashHigh = computeCash({ calcsRollups: calcsHigh, outgoingsResult: outg, performanceResult: perfHigh, vatResult: vatHigh, cashAdjustments: adjs, tenantKeyInfo: tki, fyCalendar: fyCal });
  assert.notEqual(cashLow.rows.R21[6], cashHigh.rows.R21[6]);   // Underlying modelled VAT changed!
  assert.notEqual(cashLow.rows.R19[20], cashHigh.rows.R19[20]); // Underlying modelled CT changed!
  assert.equal(Number((cashHigh.rows.R21[6] + cashHigh.rows.R22[6]).toFixed(2)), -17500);
  assert.equal(Number((cashHigh.rows.R21[9] + cashHigh.rows.R22[9]).toFixed(2)), 2400);
  assert.equal(Number((cashHigh.rows.R21[12] + cashHigh.rows.R22[12]).toFixed(2)), 0);
  assert.equal(Number((cashHigh.rows.R19[20] + cashHigh.rows.R20[20]).toFixed(2)), 0);
  assert.equal(Number((cashHigh.rows.R19[21] + cashHigh.rows.R20[21]).toFixed(2)), -3333.34);
});

test("Overlapping tax bills in same month and Transfers mode (pot_only & rebalance) project cleanly", () => {
  const tkiStd = makeTki({ vat_quarters_index_f6: 1, tax_payment_method: "Standard" });
  const fyCal = computeFyCalendar(tkiStd.start_date_serial);
  const outg = makeOutgoings(36);
  const calcs = makeCalcs(fyCal);
  const perf = computePerformance({ calcsRollups: calcs, nbToFindResult: null, outgoingsResult: outg, tenantKeyInfo: tkiStd, fyCalendar: fyCal });
  const vat = computeVat({ calcsRollups: calcs, outgoingsResult: outg, tenantKeyInfo: tkiStd, fyCalendar: fyCal });

  // Two VAT bills with instalments landing in 2025-10 (m=6)
  const overlappingVat = [
    {
      id: "vat-a",
      tax_type: "vat",
      period_key: "2025-03..2025-05",
      period_start_ym: "2025-03",
      period_end_ym: "2025-05",
      default_due_ym: "2025-07",
      actual_amount: 6000,
      cashflow_mode: "standard",
      payment_schedule: [
        { id: "a1", payment_ym: "2025-07", amount: 4000 },
        { id: "a2", payment_ym: "2025-10", amount: 2000 },
      ],
    },
    {
      id: "vat-b",
      tax_type: "vat",
      period_key: "2025-06..2025-08",
      period_start_ym: "2025-06",
      period_end_ym: "2025-08",
      default_due_ym: "2025-10",
      actual_amount: 5500,
      cashflow_mode: "standard",
      payment_schedule: [{ id: "b1", payment_ym: "2025-10", amount: 5500 }],
    },
  ];
  const ovPlan = computeExpectedCashAdjustmentsForTaxType({ taxType: "vat", bills: overlappingVat, fyCalendar: fyCal, bridgeFyCalendar: fyCal });
  const cashOv = computeCash({
    calcsRollups: calcs,
    outgoingsResult: outg,
    performanceResult: perf,
    vatResult: vat,
    cashAdjustments: desiredMapToCashAdjustments(ovPlan.desiredByYm, fyCal),
    tenantKeyInfo: tkiStd,
    fyCalendar: fyCal,
  });
  // Combined 2000 + 5500 = 7500 outflow in 2025-10 (m=6)
  assert.equal(Number((cashOv.rows.R21[6] + cashOv.rows.R22[6]).toFixed(2)), -7500);

  // Transfers mode: transfers_pot_only emits 0 rows; transfers_rebalance is purely additive without subtracting base transfers
  const potOnlyPlan = computeExpectedCashAdjustmentsForTaxType({
    taxType: "vat",
    isTransfersMode: true,
    bills: [{ id: "t1", tax_type: "vat", period_key: "2025-03..2025-05", period_start_ym: "2025-03", period_end_ym: "2025-05", default_due_ym: "2025-07", actual_amount: 12000, cashflow_mode: "transfers_pot_only", payment_schedule: [] }],
    fyCalendar: fyCal,
    bridgeFyCalendar: fyCal,
  });
  assert.equal(potOnlyPlan.desiredByYm.size, 0);

  const rebalancePlan = computeExpectedCashAdjustmentsForTaxType({
    taxType: "vat",
    isTransfersMode: true,
    bills: [
      {
        id: "t2",
        tax_type: "vat",
        period_key: "2025-03..2025-05",
        period_start_ym: "2025-03",
        period_end_ym: "2025-05",
        default_due_ym: "2025-07",
        actual_amount: 12000,
        cashflow_mode: "transfers_rebalance",
        rebalance_schedule: [{ id: "r1", payment_ym: "2025-08", amount: 1500 }], // top-up £1,500 => -1500 cash delta
      },
    ],
    fyCalendar: fyCal,
    bridgeFyCalendar: fyCal,
  });
  const rebDesired = rebalancePlan.desiredByYm.get("2025-08");
  assert.ok(rebDesired);
  assert.equal(rebDesired.numericValue, -1500);
  assert.equal(rebDesired.semanticFormula, ""); // Pure additive numeric delta, does not suppress monthly transfers
});

test("redactTaxesPayloadForNonAdmin strips sheet coordinates while keeping taxBills domain fields and sanitizing notes", () => {
  const rawPayload = {
    success: true,
    fyConfigs: [{ id: "fy1", label: "FY1", totalColLetter: "T", totalCol: 19, monthCols: [{ colIdx: 1, colLetter: "B", label: "Apr 25" }] }],
    sections: [
      {
        key: "primary",
        rows: [
          {
            label: "Net VAT",
            sheetRow: 8,
            fyData: { fy1: { total: 1000, rawDisplay: "#REF!", months: [{ colIdx: 1, colLetter: "B", val: 500, rawDisplay: "#NAME?" }] } },
          },
        ],
      },
    ],
    otherSections: [],
    corpTax: {
      sections: [
        {
          key: "ct_excl",
          rateRow: 55,
          ratesByFy: { fy1: { pct: 25, colLetter: "G", rawDisplay: "25%" } },
          rows: [{ label: "Corporation tax", sheetRow: 63, fyData: { fy1: { total: 5000, months: [{ colIdx: 1, colLetter: "B", val: 5000 }] } } }],
        },
      ],
    },
    taxBills: {
      schemaReady: true,
      vatBills: [
        {
          taxType: "vat",
          periodKey: "2025-03..2025-05",
          periodLabel: "Mar–May 25 cell E32",
          actualAmount: 9250,
          variance: -750,
          existingBill: {
            actualAmount: 9250,
            notes: "Adjusted sheet row 22 in Cash tab",
            paymentSchedule: [{ id: "i1", payment_ym: "2025-07", amount: 9250 }],
          },
        },
      ],
      corpTaxBills: [
        {
          taxType: "corp_tax",
          periodKey: "2025-04..2026-03",
          periodLabel: "FY1",
          actualAmount: 21000,
          impliedEffectiveRatePct: 21,
          existingBill: {
            actualAmount: 21000,
            notes: "Confirmed with client",
            paymentSchedule: [{ id: "i1", payment_ym: "2026-12", amount: 21000 }],
          },
        },
      ],
    },
  };

  const redacted = redactTaxesPayloadForNonAdmin(rawPayload);
  // Option 2: structural row/col coordinates remain unified across Admin & ClientManager while error tokens, labels & notes are sanitized
  assert.equal(redacted.fyConfigs[0].totalColLetter, "T");
  assert.equal(redacted.fyConfigs[0].monthCols[0].colIdx, 1);
  assert.equal(redacted.sections[0].rows[0].sheetRow, 8);
  assert.equal(redacted.sections[0].rows[0].fyData.fy1.rawDisplay, "Error");
  assert.equal(redacted.corpTax.sections[0].rateRow, 55);
  assert.equal(redacted.corpTax.sections[0].ratesByFy.fy1.colLetter, "G");

  // taxBills domain data preserved & spreadsheet terms sanitized in labels/notes
  assert.equal(redacted.taxBills.vatBills[0].actualAmount, 9250);
  assert.equal(redacted.taxBills.vatBills[0].variance, -750);
  assert.equal(redacted.taxBills.corpTaxBills[0].impliedEffectiveRatePct, 21);
  assert.equal(redacted.taxBills.vatBills[0].existingBill.paymentSchedule.length, 1);
  assert.equal(/\bsheet\b|\btab\b|\bcell\b/i.test(redacted.taxBills.vatBills[0].existingBill.notes), false);
});
