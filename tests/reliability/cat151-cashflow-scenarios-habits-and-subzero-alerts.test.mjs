/**
 * Cat 151: Cashflow Scenarios (All 75%+ + NB), 13-Week Multi-Scenario Engine,
 * What-If Timing Planner Customer Payment Habits, Composable Expanded
 * Adjustment Rows & Popovers, and Sub-Zero Proactive Cash Dip Alerts (`v2.936`).
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveEffectiveBasisKey,
  parseBasisKeyToScenarioState,
  computeCashBasisSeries,
  formatCashAdjustmentDisplayMeta,
} from "../../utils/cashflowHorizonAndBasisHelper.js";
import { compileWeeklyCashflowModel } from "../../services/weeklyCashflowEngine.js";
import {
  extractSandboxCandidateInvoices,
  buildHabitShiftsMap,
  applyWhatIfSandboxToMonthly,
} from "../../utils/cashWhatIfSandboxHelper.js";
import {
  buildCashflowExpansionNodes,
  hasNodeCellPopoverBreakdown,
  buildNodeCellPopoverData,
} from "../../services/performanceExpansionHelper.js";
import {
  PROACTIVE_TYPE_LABELS,
  KNOWN_PROACTIVE_ALERT_TYPES,
  getAlertPriorityTier,
  getProactiveCardTitle,
  sanitizeSpreadsheetTerms,
} from "../../utils/helpers.js";
import { evaluateSubZeroCashDipFromModels } from "../../services/proactiveChecks.js";

test("Cat151.1: full_plan_high_prob rebases Including new business onto All 75%+ (Eleven monotonicity fix)", () => {
  assert.equal(resolveEffectiveBasisKey("incl_new_business", "weighted"), "full_plan");
  assert.equal(resolveEffectiveBasisKey("incl_new_business", "high_prob"), "full_plan_high_prob");
  assert.deepEqual(parseBasisKeyToScenarioState("full_plan_high_prob"), {
    scenarioKey: "incl_new_business",
    pipelineSubKey: "high_prob",
  });

  // Scenario mirroring Eleven: All 75%+ exceeds Weighted pipeline in Feb-27 and Apr-27
  const slicedData = {
    rollingMonthKeys: ["2027-01", "2027-02", "2027-03"],
    treasuryMeta: {
      highConfidencePipelineByYm: {
        "2027-01": { cashIn: 50000, directCostsOut: 0, netDelta: 50000 },
        "2027-02": { cashIn: 20000, directCostsOut: -2000, netDelta: 18000 },
        "2027-03": { cashIn: 0, directCostsOut: 0, netDelta: 0 },
      },
    },
    nbCashSeries: {
      months: ["2027-01", "2027-02", "2027-03"],
      series: {
        nb_cash_in: [0, 5000, 10000],
        nb_direct_costs_out: [0, -1000, -2000],
        nb_vat_delta: [0, 0, -500],
        nb_net_cash_delta: [0, 4000, 7500],
      },
    },
  };

  const hp = computeCashBasisSeries({
    slicedData,
    basisKey: "high_prob",
    exclOpeningNums: [100000, 110000, 120000],
    exclNetNums: [10000, 10000, 5000],
    exclClosingNums: [110000, 120000, 125000],
    inclOpeningNums: [100000, 140000, 155000],
    inclNetNums: [40000, 15000, 5000],
    inclClosingNums: [140000, 155000, 160000],
    hasActualClosingForLatest: false,
  });

  const nbHp = computeCashBasisSeries({
    slicedData,
    basisKey: "full_plan_high_prob",
    pipelineBasisKey: "high_prob",
    exclOpeningNums: [100000, 110000, 120000],
    exclNetNums: [10000, 10000, 5000],
    exclClosingNums: [110000, 120000, 125000],
    inclOpeningNums: [100000, 140000, 155000],
    inclNetNums: [40000, 15000, 5000],
    inclClosingNums: [140000, 155000, 160000],
    hasActualClosingForLatest: false,
  });

  assert.equal(nbHp.showExcl, true);
  assert.equal(nbHp.showIncl, false);
  // Every month on All 75%+ + NB must be >= All 75%+
  for (let i = 0; i < 3; i++) {
    assert.ok(
      nbHp.closingNums[i] >= hp.closingNums[i],
      `Expected full_plan_high_prob[${i}] (${nbHp.closingNums[i]}) >= high_prob[${i}] (${hp.closingNums[i]})`
    );
  }
  assert.equal(nbHp.closingNums[0], 160000); // 100k + 10k + 50k + 0
  assert.equal(nbHp.closingNums[1], 192000); // 160k + 10k + 18k + 4k
  assert.equal(nbHp.closingNums[2], 204500); // 192k + 5k + 0 + 7.5k
  assert.ok(nbHp.extraRows.some((r) => r.label.includes("all 75%+")));
  assert.ok(nbHp.extraRows.some((r) => r.label.includes("New business")));
});

test("Cat151.2: 13-week engine filters/weights pipeline invoices & expenses and layers NB cash series", () => {
  const baseArgs = {
    todayYmd: "2026-12-01",
    openingBalance: 10000,
    vatRate: 0.2,
    defaultDaysToPay: 0,
    jobs: [
      { id: "j_conf", tab_type: "confirmed", customer_name: "Conf Co", job_name: "Retainer", vat_applicable: "no" },
      { id: "j_pipe_hi", tab_type: "pipeline", customer_name: "Likely Co", job_name: "Pitch A", likelihood_pct: 80, vat_applicable: "no" },
      { id: "j_pipe_lo", tab_type: "pipeline", customer_name: "Longshot Co", job_name: "Pitch B", likelihood_pct: 40, vat_applicable: "no" },
    ],
    invoices: [
      { id: "i1", job_id: "j_conf", amount: 5000, send_date: "2026-12-05", days_to_pay: 0, status: "Sent" },
      { id: "i2", job_id: "j_pipe_hi", amount: 10000, send_date: "2026-12-10", days_to_pay: 0, status: "Planned" },
      { id: "i3", job_id: "j_pipe_lo", amount: 10000, send_date: "2026-12-12", days_to_pay: 0, status: "Planned" },
    ],
    jobExpenses: [
      { id: "e1", job_id: "j_pipe_hi", description: "Subcontractor A", amount: 2000, received_date: "2026-12-11", days_to_pay: 0, vat_applicable: "no", status: "Planned" },
      { id: "e2", job_id: "j_pipe_lo", description: "Subcontractor B", amount: 2000, received_date: "2026-12-13", days_to_pay: 0, vat_applicable: "no", status: "Planned" },
    ],
    nbCashSeries: {
      months: ["2026-12"],
      series: {
        nb_cash_in: [4000],
        nb_direct_costs_out: [-800],
        nb_vat_delta: [-200],
        nb_net_cash_delta: [3000],
      },
    },
  };

  const mConf = compileWeeklyCashflowModel({ ...baseArgs, basisKey: "confirmed" });
  const mWeight = compileWeeklyCashflowModel({ ...baseArgs, basisKey: "weighted" });
  const mHigh = compileWeeklyCashflowModel({ ...baseArgs, basisKey: "high_prob" });
  const mNbHigh = compileWeeklyCashflowModel({ ...baseArgs, basisKey: "full_plan_high_prob" });

  // Confirmed: 10k + 5k = 15k (zero pipeline invoices or pipeline expenses)
  assert.equal(mConf.summary.endOf13WeekBalance, 15000);
  // Weighted: 10k + 5k + 8k - 1.6k + 4k - 0.8k = 24.6k
  assert.equal(mWeight.summary.endOf13WeekBalance, 24600);
  // High prob (all 75%+): 10k + 5k + 10k - 2k = 23k (Longshot 40% excluded)
  assert.equal(mHigh.summary.endOf13WeekBalance, 23000);
  // High prob + NB: 23k + 4k - 0.8k - 0.2k = 26k
  assert.equal(mNbHigh.summary.endOf13WeekBalance, 26000);
});

test("Cat151.3: What-if timing planner simulates customer payment habits and isolates seriesMode", () => {
  const rawWeeklyRoot = {
    upcomingUnpaidInvoices: [
      {
        id: "inv_1",
        customerName: "Acme Ltd",
        sendDateYmd: "2026-12-01",
        expectedDateYmd: "2026-12-20",
        periodYm: "2026-12",
        assumedDaysToPay: 20,
        unweightedGrossAmount: 10000,
        weightedGrossAmount: 10000,
        highProbGrossAmount: 10000,
        confirmedGrossAmount: 10000,
        isPipeline: false,
        isHighProb: true,
      },
      {
        id: "inv_2",
        customerName: "Late Pipeline Co",
        sendDateYmd: "2026-12-01",
        expectedDateYmd: "2026-12-25",
        periodYm: "2026-12",
        assumedDaysToPay: 25,
        unweightedGrossAmount: 20000,
        weightedGrossAmount: 16000,
        highProbGrossAmount: 20000,
        confirmedGrossAmount: 0,
        isPipeline: true,
        isHighProb: true,
      },
    ],
  };

  const candidates = extractSandboxCandidateInvoices({
    rawWeeklyRoot,
    basisKey: "weighted",
    statsByCustomer: {
      "acme ltd": { sampleCount: 6, medianDaysToPay: 45, p75DaysToPay: 55 },
      "late pipeline co": { sampleCount: 3, medianDaysToPay: 40, p75DaysToPay: 45 },
    },
  });

  const habitMap = buildHabitShiftsMap(candidates);
  assert.equal(habitMap.matchedCount, 2);
  assert.equal(habitMap.shiftsById.inv_1, 25); // 45 - 20
  assert.equal(habitMap.shiftsById.inv_2, 15); // 40 - 25

  const exclRes = applyWhatIfSandboxToMonthly({
    baseOpeningNums: [50000, 60000],
    baseNetNums: [10000, 5000],
    baseClosingNums: [60000, 65000],
    windowMonthKeys: ["2026-12", "2027-01"],
    invoiceShiftsById: habitMap.shiftsById,
    candidateInvoices: candidates,
    seriesMode: "confirmed",
  });
  // Only confirmed inv_1 (10k) shifts from Dec-26 to Jan-27 on confirmed series
  assert.equal(exclRes.monthlyDeltas[0], -10000);
  assert.equal(exclRes.monthlyDeltas[1], 10000);

  const highRes = applyWhatIfSandboxToMonthly({
    baseOpeningNums: [50000, 80000],
    baseNetNums: [30000, 5000],
    baseClosingNums: [80000, 85000],
    windowMonthKeys: ["2026-12", "2027-01"],
    invoiceShiftsById: habitMap.shiftsById,
    candidateInvoices: candidates,
    seriesMode: "high_prob",
  });
  // Both inv_1 (10k) and unweighted high-prob inv_2 (20k) shift from Dec-26 to Jan-27
  assert.equal(highRes.monthlyDeltas[0], -30000);
  assert.equal(highRes.monthlyDeltas[1], 30000);
});

test("Cat151.4: Expanded Cashflow Tax rows emit individual composable adjustment nodes with popovers", () => {
  const displayMeta = formatCashAdjustmentDisplayMeta({
    effectMode: "pin_total",
    sourceKind: "legacy_backfill",
    targetRowKey: "vat_adjustment",
    title: "Reconciled vat to Nov 26 bank actuals (-£7,844.58 vs forecast). £7,84...",
    clientNote: "Reconciled VAT to Nov 26 bank actuals (-£7,844.58 vs forecast).",
  });
  assert.equal(displayMeta.displayTitle, "Month-end bank recon: VAT");
  assert.equal(displayMeta.sourceBadge, "Month-end bank reconciliation");

  const itemsByMonth = [
    [
      {
        id: "a1",
        targetRowKey: "corporation_tax_adjustment",
        effectMode: "pin_total",
        sourceKind: "legacy_backfill",
        resolvedDelta: 9247,
        title: "Reconciled corporation tax to Nov 26 bank transactions (£9,166.00 adj...",
        clientNote: "Reconciled corporation tax to Nov 26 bank transactions (£9,166.00 deferred to Dec).",
      },
      {
        id: "a2",
        targetRowKey: "vat_adjustment",
        effectMode: "pin_total",
        sourceKind: "legacy_backfill",
        resolvedDelta: -7844.58,
        title: "Reconciled vat to Nov 26 bank actuals (-£7,844.58 vs forecast). £7,84...",
        clientNote: "Reconciled VAT to Nov 26 bank actuals (-£7,844.58 vs forecast).",
      },
    ],
    [
      {
        id: "b1",
        targetRowKey: "corporation_tax_adjustment",
        effectMode: "delta",
        sourceKind: "legacy_backfill",
        resolvedDelta: -9166,
        title: "Carry-over corporation tax outflow (-£9,166.00) deferred from Nov 26.",
        clientNote: "",
      },
    ],
  ];

  const nodes = buildCashflowExpansionNodes({
    ddType: "cashTaxes",
    rollingMonths: ["Nov-26", "Dec-26"],
    parentValues: [-16259, -18128],
    parentCategoryLabel: "Tax transfers",
    getBreakdown: (m) =>
      m === 0
        ? {
            baseItems: [
              { title: "Corporation tax", amount: -9247 },
              { title: "VAT", amount: -8414 },
            ],
            adjTotal: 1402.42,
          }
        : {
            baseItems: [
              { title: "Corporation tax", amount: -8497 },
              { title: "VAT", amount: -8309 },
            ],
            adjTotal: -9166,
          },
    getAdjustmentItems: (m) => itemsByMonth[m],
  });

  // Must NOT collapse into generic "Manual adjustment"
  assert.equal(
    nodes.some((n) => n.label === "Manual adjustment"),
    false
  );
  const vatReconNode = nodes.find((n) => n.label === "Month-end bank recon: VAT");
  assert.ok(vatReconNode, "Expected named VAT recon node");
  assert.equal(hasNodeCellPopoverBreakdown(vatReconNode, 0), true);
  assert.equal(hasNodeCellPopoverBreakdown(vatReconNode, 1), false);

  const pop = buildNodeCellPopoverData({
    node: vatReconNode,
    mIdx: 0,
    periodLabel: "Nov-26",
    cellVal: -7844.58,
  });
  assert.equal(pop.title, "Tax transfers — adjustment");
  assert.equal(pop.sections.length, 1);
  assert.equal(pop.sections[0].sourceBadge, "Month-end bank reconciliation");
  assert.ok(pop.sections[0].subtitle.includes("VAT"));
});

test("Cat151.5: sub_zero_cash_dip fires strictly below £0 (never reserve breaches) and uses /pma links", () => {
  assert.equal(PROACTIVE_TYPE_LABELS.sub_zero_cash_dip, "Projected sub-zero cash balance");
  assert.equal(KNOWN_PROACTIVE_ALERT_TYPES.has("sub_zero_cash_dip"), true);
  assert.equal(getAlertPriorityTier("sub_zero_cash_dip"), "action_required");

  // Positive balance well below any reserve target must NEVER fire
  const okAlerts = evaluateSubZeroCashDipFromModels({
    clientId: "c1",
    clientName: "Eleven",
    nowYm: "2026-12",
    confirmedWeekly: {
      weeks: [{ lowestDailyBalance: 5000, lowestDailyDate: "2026-12-28" }],
      summary: { lowestDailyBalance: 5000, lowestDailyDate: "2026-12-28" },
    },
    weightedWeekly: {
      weeks: [{ lowestDailyBalance: 12000, lowestDailyDate: "2026-12-28" }],
      summary: { lowestDailyBalance: 12000, lowestDailyDate: "2026-12-28" },
    },
    monthlySeriesRows: [
      { metric_key: "R36", period_ym: "2026-11", numeric_value: 20000 },
      { metric_key: "R34", period_ym: "2027-01", numeric_value: 25000 },
      { metric_key: "R76", period_ym: "2027-01", numeric_value: 45000 },
    ],
  });
  assert.equal(okAlerts.length, 0);

  // Option 3: Stale (>3 months old) or missing R36 suppresses alerts cleanly
  const staleR36Alerts = evaluateSubZeroCashDipFromModels({
    clientId: "c-btb",
    clientName: "Beyond the Blueprint",
    nowYm: "2026-12",
    confirmedWeekly: {
      weeks: [{ lowestDailyBalance: -1257784, lowestDailyDate: "2026-12-22" }],
      summary: { lowestDailyBalance: -1257784, lowestDailyDate: "2026-12-22" },
    },
    monthlySeriesRows: [
      { metric_key: "R36", period_ym: "2025-01", numeric_value: 30214 },
      { metric_key: "R34", period_ym: "2027-01", numeric_value: -50000 },
    ],
  });
  assert.equal(staleR36Alerts.length, 0, "Stale R36 (23 months old) must suppress sub-zero alert");

  const missingR36Alerts = evaluateSubZeroCashDipFromModels({
    clientId: "c-none",
    clientName: "NoActualCo",
    nowYm: "2026-12",
    confirmedWeekly: {
      weeks: [{ lowestDailyBalance: -5000, lowestDailyDate: "2026-12-22" }],
      summary: { lowestDailyBalance: -5000, lowestDailyDate: "2026-12-22" },
    },
    monthlySeriesRows: [
      { metric_key: "R34", period_ym: "2027-01", numeric_value: -5000 },
    ],
  });
  assert.equal(missingR36Alerts.length, 0, "Missing R36 must suppress sub-zero alert");

  // Sub-zero intra-week dip triggers urgent alert with canonical /pma link and zero spreadsheet terms
  const dipAlerts = evaluateSubZeroCashDipFromModels({
    clientId: "c2",
    clientName: "ANRPR",
    nowYm: "2026-12",
    confirmedWeekly: {
      weeks: [{ lowestDailyBalance: -3450, lowestDailyDate: "2027-01-28" }],
      summary: { lowestDailyBalance: -3450, lowestDailyDate: "2027-01-28" },
    },
    weightedWeekly: {
      weeks: [{ lowestDailyBalance: 1500, lowestDailyDate: "2027-01-28" }],
      summary: { lowestDailyBalance: 1500, lowestDailyDate: "2027-01-28" },
    },
    monthlySeriesRows: [
      { metric_key: "R36", period_ym: "2026-11", numeric_value: 5793.73 },
    ],
  });
  assert.equal(dipAlerts.length, 1);
  assert.equal(dipAlerts[0].alertType, "sub_zero_cash_dip");
  assert.ok(dipAlerts[0].cashUrl.startsWith("/pma?nav=cash"));
  assert.equal(dipAlerts[0].dipsEvenWithPipeline, false);
  const summary = getProactiveCardTitle(dipAlerts[0]);
  assert.ok(summary.includes("excluding pipeline"));
  assert.equal(summary, sanitizeSpreadsheetTerms(summary));

  // Monthly R34 / R76 sub-zero closing balance triggers cleanly (even when weekly stays positive)
  const monthlyDipAlerts = evaluateSubZeroCashDipFromModels({
    clientId: "c3",
    clientName: "Orinoco Communications",
    nowYm: "2026-12",
    confirmedWeekly: {
      weeks: [{ lowestDailyBalance: 2000, lowestDailyDate: "2027-01-15" }],
      summary: { lowestDailyBalance: 2000, lowestDailyDate: "2027-01-15" },
    },
    weightedWeekly: {
      weeks: [{ lowestDailyBalance: 5000, lowestDailyDate: "2027-01-15" }],
      summary: { lowestDailyBalance: 5000, lowestDailyDate: "2027-01-15" },
    },
    monthlySeriesRows: [
      { metric_key: "R36", period_ym: "2026-11", numeric_value: 3010.14 },
      { metric_key: "R34", period_ym: "2027-04", numeric_value: -15568.96 },
      { metric_key: "R76", period_ym: "2027-04", numeric_value: -12490.13 },
    ],
  });
  assert.equal(monthlyDipAlerts.length, 1);
  assert.equal(monthlyDipAlerts[0].sourceKind, "monthly");
  assert.equal(monthlyDipAlerts[0].dipsEvenWithPipeline, true);
  assert.equal(monthlyDipAlerts[0].worstBalance, -15568.96);

  // Active cashflow client with recent negative R36 (e.g. Advance Online) still fires
  const overdraftClientAlerts = evaluateSubZeroCashDipFromModels({
    clientId: "c4",
    clientName: "Advance Online",
    nowYm: "2026-12",
    confirmedWeekly: {
      weeks: [{ lowestDailyBalance: -136991.32, lowestDailyDate: "2026-12-28" }],
      summary: { lowestDailyBalance: -136991.32, lowestDailyDate: "2026-12-28" },
    },
    weightedWeekly: {
      weeks: [{ lowestDailyBalance: -136991.32, lowestDailyDate: "2026-12-28" }],
      summary: { lowestDailyBalance: -136991.32, lowestDailyDate: "2026-12-28" },
    },
    monthlySeriesRows: [
      { metric_key: "R36", period_ym: "2026-11", numeric_value: -32114.11 },
    ],
  });
  assert.equal(overdraftClientAlerts.length, 1);
  assert.equal(overdraftClientAlerts[0].dipsEvenWithPipeline, true);
});

test("Cat151.6: sub_zero_cash_dip uses stable client alertKey and true firstSubZeroDate across rolling week shifts", () => {
  // Stable client-scoped alertKey regardless of firstDipYm or pipeline coverage, while preserving legacyAlertKey
  const a1 = evaluateSubZeroCashDipFromModels({
    clientId: "c-inc",
    clientName: "Incredibble",
    nowYm: "2026-12",
    confirmedWeekly: {
      weeks: [
        {
          lowestDailyBalance: -5173.65,
          lowestDailyDate: "2027-01-01",
          firstSubZeroDate: "2026-12-30",
        },
      ],
      summary: {
        lowestDailyBalance: -5173.65,
        lowestDailyDate: "2027-01-01",
        firstSubZeroDate: "2026-12-30",
      },
    },
    weightedWeekly: {
      weeks: [{ lowestDailyBalance: -5173.65, lowestDailyDate: "2027-01-01" }],
      summary: { lowestDailyBalance: -5173.65, lowestDailyDate: "2027-01-01" },
    },
    monthlySeriesRows: [
      { metric_key: "R36", period_ym: "2026-11", numeric_value: 10000 },
    ],
  });
  assert.equal(a1.length, 1);
  assert.equal(a1[0].alertKey, "sub_zero_cash_dip|Incredibble");
  assert.equal(a1[0].legacyAlertKey, "sub_zero_cash_dip|Incredibble|2026-12|incl_pipe");
  assert.equal(a1[0].metadata.legacyAlertKey, "sub_zero_cash_dip|Incredibble|2026-12|incl_pipe");
  assert.equal(a1[0].firstDipYm, "2026-12");
  assert.equal(a1[0].metadata.weeklyDip.firstDipDate, "2026-12-30");

  // Same client shifting to monthly-only & excl_pipe keeps the exact same alertKey
  const a2 = evaluateSubZeroCashDipFromModels({
    clientId: "c-inc",
    clientName: "Incredibble",
    nowYm: "2026-12",
    confirmedWeekly: {
      weeks: [{ lowestDailyBalance: 500, lowestDailyDate: "2027-01-02" }],
      summary: { lowestDailyBalance: 500, lowestDailyDate: "2027-01-02" },
    },
    weightedWeekly: {
      weeks: [{ lowestDailyBalance: 500, lowestDailyDate: "2027-01-02" }],
      summary: { lowestDailyBalance: 500, lowestDailyDate: "2027-01-02" },
    },
    monthlySeriesRows: [
      { metric_key: "R36", period_ym: "2026-11", numeric_value: 10000 },
      { metric_key: "R34", period_ym: "2027-05", numeric_value: -1533.17 },
      { metric_key: "R76", period_ym: "2027-05", numeric_value: 44195.13 },
    ],
  });
  assert.equal(a2.length, 1);
  assert.equal(a2[0].alertKey, "sub_zero_cash_dip|Incredibble");
  assert.equal(a2[0].legacyAlertKey, "sub_zero_cash_dip|Incredibble|2027-05|excl_pipe");
  assert.equal(a2[0].metadata.legacyAlertKey, "sub_zero_cash_dip|Incredibble|2027-05|excl_pipe");

  // compileWeeklyCashflowModel tracks actual firstSubZeroDate (2026-12-30), not deeper lowestDailyDate (2027-01-01)
  const model = compileWeeklyCashflowModel({
    todayYmd: "2026-12-26",
    basisKey: "confirmed",
    openingBalance: 1000,
    jobs: [],
    invoices: [],
    jobExpenses: [],
    contractorEntries: [],
    outgoingItems: [],
    outgoingPeriodTransactions: [],
    cashAdjustmentItems: [
      {
        id: "adj-dec30",
        label: "Dec outflow",
        amount: -1500,
        period_ym: "2026-12",
        adjustment_date: "2026-12-30",
        scope: "both",
        metadata: { dayOfMonth: 30 },
      },
      {
        id: "adj-jan01",
        label: "Jan outflow",
        amount: -3000,
        period_ym: "2027-01",
        adjustment_date: "2027-01-01",
        scope: "both",
        metadata: { dayOfMonth: 1 },
      },
    ],
    monthlyCashflowSeries: [],
  });
  assert.equal(model.weeks[0].startYmd, "2026-12-26");
  assert.equal(model.weeks[0].endYmd, "2027-01-01");
  assert.equal(model.weeks[0].lowestDailyDate, "2027-01-01");
  assert.equal(model.weeks[0].firstSubZeroDate, "2026-12-30");
  assert.equal(model.summary.lowestDailyDate, "2027-01-01");
  assert.equal(model.summary.firstSubZeroDate, "2026-12-30");
});
