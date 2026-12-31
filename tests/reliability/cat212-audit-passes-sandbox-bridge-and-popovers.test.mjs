import test from "node:test";
import assert from "node:assert/strict";

import {
  WEEKLY_CASHFLOW_SCHEMA_V,
  extractUpcomingUnpaidInvoices,
  compileWeeklyCashflowModel,
} from "../../services/weeklyCashflowEngine.js";
import {
  applyWhatIfSandboxToMonthly,
  applyWhatIfSandboxToWeekly,
} from "../../utils/cashWhatIfSandboxHelper.js";
import { compileCategoryMonthProjection } from "../../services/cashAdjustmentsCompiler.js";
import { projectCashAdjustmentsToGrid, projectContractorEntriesToOutgNotesGrid } from "../../services/relationalInputsService.js";
import { captureClientCashflowSnapshot } from "../../services/cashflowSnapshotsService.js";
import { verifyClientMetricSeriesVsBridgeTablesParity } from "../../services/cashflowInvariantsService.js";
import { projectPhase8ModelToTabGrid } from "../../services/relationalJobsService.js";
import {
  hasCustomOutgoingCashScheduleOrVat,
  hasCustomOutgoingMonthlyCashOrVat,
  resolveOutgoingMonthlyCashAndVatVectors,
} from "../../utils/outgoingsCashScheduleHelpers.js";
import { PulseMath, CashDeepDiveEngine } from "../../services/deepDiveHelper.js";
import { runPureRelationalCalculation } from "../../services/calcEngine/pureRelationalCalcEngine.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function buildMinimalCalcInputs() {
  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const tenantKeyInfo = {
    fy_start_date: "2026-04-01",
    fy_count: 3,
    vat_rate: 0.2,
    default_days_to_pay: 30,
    vat_payment_scheme: "Accrual",
    tax_payment_method: "Standard",
    cashflow_contractors_method: "Notes metadata",
    no_end_date_retainer_months: 18,
    currency_symbol: "£",
    thousands_separator: ",",
    key_info_extra: {
      paymentDayProfile: {
        netPayDay: 28,
        payeNicDay: 22,
        pensionDay: 22,
        vatDdDay: 10,
        corpTaxDay: 1,
        dividendsDay: 28,
      },
    },
  };
  const jobs = [
    {
      id: "j_snap_1",
      tab_type: "confirmed",
      job_type: "Project",
      customer_name: "Acme Ltd",
      job_name: "Core delivery",
      revenue: 20000,
      direct_costs: 0,
      vat_applicable: "Yes",
      start_date: "2026-12-01",
      end_date: "2027-01-31",
      likelihood_pct: 1,
      copied_to_confirmed: "No",
    },
  ];
  const invoices = [
    {
      id: "inv_snap_1",
      job_id: "j_snap_1",
      invoice_ref: "INV-201",
      amount: 10000,
      send_date: "2026-11-20",
      days_to_pay: 30,
      status: "Sent",
      slot_index: 0,
    },
  ];
  const cashAdjustments = [
    {
      section_key: "primary",
      sheet_row_num: 4,
      sheet_col_idx: 1,
      period_ym: "2026-04",
      line_key: "Opening balance",
      semantic_line_key: "Opening balance",
      numeric_value: 25000,
      raw_value: 25000,
    },
  ];
  return {
    fyCalendar,
    tenantKeyInfo,
    jobs,
    invoices,
    expenses: [],
    retainerPeriods: [],
    paymentTranches: [],
    employees: [],
    outgoingItems: [],
    contractorEntries: [],
    budgetItems: [],
    nbRecord: null,
    cashAdjustments,
    taxBills: [],
    perfRollups: {},
    dashRollups: {},
    gpRollups: {},
    vatRollups: {},
    cashRollups: {},
    existingCashRows: [],
  };
}

// ---------------------------------------------------------------------------
// Pass 1: What-if Cashflow Sandbox baseline dates & 13-week event-ID alignment
// ---------------------------------------------------------------------------

test("Cat212.1: What-if Sandbox uses canonical baselineMonthlyYm under cross-month customer habit slippage and skips closed months", () => {
  assert.equal(WEEKLY_CASHFLOW_SCHEMA_V, 5);

  const jobs = [
    {
      id: "j_habit",
      tab_type: "confirmed",
      job_type: "Project",
      customer_name: "Slow Payer Ltd",
      job_name: "Quarterly build",
      revenue: 10000,
      direct_costs: 0,
      vat_applicable: "Yes",
      start_date: "2026-11-01",
      end_date: "2027-02-28",
      likelihood_pct: 1,
    },
    {
      id: "j_closed",
      tab_type: "confirmed",
      job_type: "Project",
      customer_name: "Early Client",
      job_name: "Prior month work",
      revenue: 5000,
      direct_costs: 0,
      vat_applicable: "No",
      start_date: "2026-10-01",
      end_date: "2026-11-30",
      likelihood_pct: 1,
    },
  ];
  const invoices = [
    {
      id: "inv_habit",
      job_id: "j_habit",
      invoice_ref: "INV-H1",
      amount: 10000,
      send_date: "2026-11-25", // +30d canonical = 2026-12-25 (2026-12); +45d habit = 2027-01-09 (2027-01)
      days_to_pay: 30,
      status: "Sent",
      slot_index: 0,
    },
    {
      id: "inv_closed",
      job_id: "j_closed",
      invoice_ref: "INV-C1",
      amount: 5000,
      send_date: "2026-10-20", // +30d = 2026-11-19 (closed month)
      days_to_pay: 30,
      status: "Sent",
      slot_index: 0,
    },
  ];
  const customerPaymentStats = {
    statsByCustomer: {
      "slow payer": { avgDaysToPay: 45, sampleCount: 6, confidence: "high", p75DaysToPay: 50 },
    },
    globalAvgDaysToPay: 30,
  };

  const candidates = extractUpcomingUnpaidInvoices({
    todayYmd: "2026-12-01",
    horizonDays: 180,
    vatRate: 0.2,
    defaultDaysToPay: 30,
    expectedPaymentDateMode: "predicted",
    customerPaymentStats,
    jobs,
    invoices,
    useCanonicalBaselineDates: true,
  });

  const slowInv = candidates.find((c) => c.id === "inv_inv_habit");
  assert.ok(slowInv, "Expected inv_inv_habit candidate");
  assert.equal(slowInv.baselineMonthlyYm, "2026-12", "Canonical monthly baseline must stay on send_date + days_to_pay month");
  assert.equal(slowInv.baselineWeeklyDateYmd, "2026-12-25");

  const monthlyRes = applyWhatIfSandboxToMonthly({
    baseOpeningNums: [10000, 10000, 22000],
    baseNetNums: [0, 12000, 0],
    baseClosingNums: [10000, 22000, 22000],
    windowMonthKeys: ["2026-11", "2026-12", "2027-01"],
    hasActualClosingForLatest: true,
    invoiceShiftsById: {
      inv_inv_habit: 15, // pushes 2026-12-25 -> 2027-01-09
      inv_inv_closed: 40, // must be skipped because baselineMonthlyYm < firstOpenYm (2026-12)
    },
    candidateInvoices: [
      { ...slowInv, grossAmount: 12000, weightedGrossAmount: 12000 },
      {
        id: "inv_inv_closed",
        baselineMonthlyYm: "2026-11",
        baselineWeeklyDateYmd: "2026-11-19",
        expectedDateYmd: "2026-11-19",
        periodYm: "2026-11",
        grossAmount: 5000,
        weightedGrossAmount: 5000,
      },
    ],
    seriesMode: "weighted",
  });

  assert.equal(monthlyRes.hasActiveMutations, true);
  assert.deepEqual(monthlyRes.monthlyDeltas, [0, -12000, 12000]);
  assert.deepEqual(monthlyRes.sandboxClosingNums, [10000, 10000, 22000]);
});

test("Cat212.2: Single-slot recurring Confirmed retainer expands with matching IDs across extractUpcomingUnpaidInvoices and compileWeeklyCashflowModel", () => {
  const inputs = buildMinimalCalcInputs();
  inputs.jobs = [
    {
      id: "j_ret_1",
      tab_type: "confirmed",
      job_type: "Retainer",
      customer_name: "Steady Retainer Co",
      job_name: "Monthly support",
      revenue: 2000,
      direct_costs: 0,
      vat_applicable: "Yes",
      start_date: "2026-12-01",
      end_date: "2027-05-31",
      no_end_date: false,
      likelihood_pct: 1,
    },
  ];
  inputs.invoices = [
    {
      id: "inv_ret_0",
      job_id: "j_ret_1",
      invoice_ref: "RET-001",
      amount: 2000,
      send_date: "2026-12-01",
      days_to_pay: 10,
      status: "Sent",
      slot_index: 0,
    },
  ];

  const calcResult = runPureRelationalCalculation(inputs);
  const candidates = extractUpcomingUnpaidInvoices({
    todayYmd: "2026-12-01",
    horizonDays: 180,
    vatRate: 0.2,
    defaultDaysToPay: 30,
    jobs: inputs.jobs,
    invoices: inputs.invoices,
    useCanonicalBaselineDates: true,
    retainerPeriods: [],
    noEndDateRetainerMonths: 18,
  });

  const retCandidates = candidates.filter((c) => c.id.startsWith("inv_inv_ret_0_m"));
  assert.ok(retCandidates.length >= 3, `Expected expanded recurring Confirmed retainer candidates, got ${retCandidates.length}`);

  const calMonths = inputs.fyCalendar.months;
  const rows = calcResult.cashResult.rows || {};
  const monthlyCashflowSeries = [];
  for (let r = 4; r <= 76; r++) {
    const mk = `R${r}`;
    const arr = rows[mk] || [];
    for (let m = 0; m < calMonths.length; m++) {
      const v = arr[m];
      if (v === "" || v === null || v === undefined) continue;
      const num = Number(v);
      if (!Number.isFinite(num)) continue;
      monthlyCashflowSeries.push({
        metric_key: mk,
        row_index: r,
        period_ym: calMonths[m].ym,
        numeric_value: num,
      });
    }
  }

  const weekly = compileWeeklyCashflowModel({
    todayYmd: "2026-12-01",
    fyCalendar: inputs.fyCalendar,
    tenantKeyInfo: inputs.tenantKeyInfo,
    vatRate: 0.2,
    defaultDaysToPay: 30,
    jobs: inputs.jobs,
    invoices: inputs.invoices,
    jobExpenses: [],
    retainerPeriods: [],
    outgoingItems: [],
    contractorEntries: [],
    paymentTranches: [],
    monthlyCashflowSeries,
    nbCashSeries: calcResult.nbCashResult,
    asOfDate: "2026-12-01",
  });

  const wItems = weekly.weeks.flatMap((w) => (Array.isArray(w.items) ? w.items : []));
  assert.ok(wItems.some((it) => it.id === "inv_inv_ret_0"), "Expected m0 retainer ID inv_inv_ret_0 in weekly model");
  assert.ok(wItems.some((it) => it.id === "inv_inv_ret_0_m1"), "Expected m1 retainer ID inv_inv_ret_0_m1 in weekly model");
  assert.ok(wItems.some((it) => it.id === "inv_inv_ret_0_m2"), "Expected m2 retainer ID inv_inv_ret_0_m2 in weekly model");

  const firstRet = retCandidates.find((c) => c.id === "inv_inv_ret_0_m1");
  assert.ok(firstRet, "Expected inv_inv_ret_0_m1 candidate");

  const origWeekIdx = weekly.weeks.findIndex((w) => (w.items || []).some((it) => it.id === firstRet.id));
  assert.ok(origWeekIdx >= 0 && origWeekIdx < 11, "Need room to shift retainer forward inside 13-week window");

  const shiftedWeekly = applyWhatIfSandboxToWeekly({
    weeklyData: weekly,
    invoiceShiftsById: { [firstRet.id]: 14 },
    candidateInvoices: [firstRet],
  });

  const newWeekIdx = shiftedWeekly.weeks.findIndex((w) => (w.items || []).some((it) => it.id === firstRet.id));
  assert.ok(newWeekIdx > origWeekIdx, `Expected shifted retainer to move from week ${origWeekIdx} to a later week, got ${newWeekIdx}`);
  const movedItem = shiftedWeekly.weeks[newWeekIdx].items.find((it) => it.id === firstRet.id);
  assert.equal(movedItem.isSandboxShifted, true);
});

// ---------------------------------------------------------------------------
// Pass 1: Cash adjustments excl_only isolation, Table 2 mirror restoration, & snapshot extraction
// ---------------------------------------------------------------------------

test("Cat212.3: compileCategoryMonthProjection emits explicit zero secondary override for excl_only items", () => {
  const res = compileCategoryMonthProjection({
    targetRowKey: "other_expenses_adjustment",
    periodYm: "2026-12",
    activeItems: [
      {
        id: "adj_excl_1",
        target_row_key: "other_expenses_adjustment",
        period_ym: "2026-12",
        amount: -1500,
        label: "Excl-only expense",
        pipeline_scope: "excl_only",
        is_active: true,
      },
    ],
    bridgeColIdx: 9,
    pulseColIdx: 9,
  });

  assert.ok(res.primary, "Expected primary projection for excl_only item");
  assert.equal(res.primary.numeric_value, -1500);
  assert.ok(res.secondary, "Expected explicit zero secondary projection so Table 2 does not mirror Table 1");
  assert.equal(res.secondary.section_key, "secondary");
  assert.equal(res.secondary.numeric_value, 0);
  assert.equal(res.secondary.raw_value, 0);
  assert.equal(res.secondary.formula, "");
});

test("Cat212.4: projectCashAdjustmentsToGrid restores Table 2 mirror formulas while keeping explicit zero secondary overrides", () => {
  const baseValues = Array.from({ length: 76 }, () => Array(37).fill(""));
  const baseFormulas = Array.from({ length: 76 }, () => Array(37).fill(""));
  baseValues[0][1] = "2026-04-01";
  baseValues[6][1] = 1234.56; // R7 Col B (primary)
  baseValues[15][1] = -500; // R16 Col B (primary)
  baseValues[48][1] = 9999; // stale R49 Col B (should be restored to =B7)

  const projected = projectCashAdjustmentsToGrid({
    adjustments: [
      {
        section_key: "primary",
        sheet_row_num: 7, // R7 Col B (primary)
        sheet_col_idx: 1,
        period_ym: "2026-04",
        numeric_value: 1234.56,
        raw_value: 1234.56,
      },
      {
        section_key: "secondary",
        sheet_row_num: 59, // R59 mirrors R17 (other_expenses_adjustment), explicitly zeroed by excl_only
        sheet_col_idx: 1,
        period_ym: "2026-04",
        numeric_value: 0,
        raw_value: 0,
        formula: "",
      },
    ],
    baseValuesGrid: baseValues,
    baseFormulasGrid: baseFormulas,
    baseNotesGrid: {},
    preferComputedFormulaValues: true,
    strictYmWindow: false,
  });

  assert.equal(projected.formulasGrid[48][1], "=B7");
  assert.equal(projected.valuesGrid[48][1], 1234.56);
  // Explicit secondary adjustment at R59 (index 58) must NOT be clobbered by =B17
  assert.equal(projected.valuesGrid[58][1], 0);
  assert.notEqual(projected.formulasGrid[58]?.[1], "=B17");
  assert.equal(projected.notesGrid?.__cashStaticOverrideCells?.["58:1"], true);
});

test("Cat212.5: captureClientCashflowSnapshot reads calcResult.cashResult.rows with non-zero balances", async () => {
  const inputs = buildMinimalCalcInputs();
  const calcResult = runPureRelationalCalculation(inputs);
  let capturedPayload = null;

  const mockSupabase = {
    from(table) {
      if (table === "pulse_cashflow_snapshots") {
        return {
          select() {
            return {
              limit() {
                return Promise.resolve({ data: [], error: null });
              },
              eq() {
                return this;
              },
              maybeSingle() {
                return Promise.resolve({ data: null, error: null });
              },
            };
          },
          upsert(payload) {
            capturedPayload = payload;
            return {
              select() {
                return {
                  single() {
                    return Promise.resolve({ data: payload, error: null });
                  },
                };
              },
            };
          },
        };
      }
      return {
        select() {
          return { limit: () => Promise.resolve({ data: [], error: null }) };
        },
      };
    },
  };

  const res = await captureClientCashflowSnapshot({
    supabase: mockSupabase,
    clientId: "00000000-0000-4000-8000-000000000001",
    clientName: "Snapshot Test Co",
    periodYm: "2026-12",
    snapshotKind: "month_start",
    overwrite: true,
    inputs,
    calcResult,
  });

  assert.equal(res.ok, true);
  assert.equal(res.skipped, false);
  assert.ok(capturedPayload, "Expected upsert payload");
  assert.equal(capturedPayload.opening_balance_excl, 25000);
  assert.equal(capturedPayload.net_movement_excl, round2(Number(calcResult.cashResult.rows.R32[8]) || 0));
  assert.equal(capturedPayload.closing_balance_excl, round2(Number(calcResult.cashResult.rows.R34[8]) || 0));
  assert.notEqual(capturedPayload.closing_balance_excl, 0);
});

// ---------------------------------------------------------------------------
// Pass 2: Full-row 3-FY Bridge SQL vs pulse_metric_series parity (L12)
// ---------------------------------------------------------------------------

test("Cat212.6: verifyClientMetricSeriesVsBridgeTablesParity passes on exact match and catches synthetic drift", () => {
  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const yms = fyCalendar.months.slice(0, 36).map((m) => m.ym);
  const ones = (v) => Array(12).fill(v);

  const statementsRows = [
    { statement_type: "performance", row_index: 5, fy1_months: ones(100), fy2_months: ones(200), fy3_months: ones(300) },
    { statement_type: "dashboard", row_index: 4, fy1_months: ones(100), fy2_months: ones(200), fy3_months: ones(300) },
    // Retired gp_by_pl rows left in DB pre-purge must be ignored cleanly
    { statement_type: "gp_by_pl", row_index: 117, fy1_months: ones(50), fy2_months: ones(60), fy3_months: ones(70) },
  ];
  const vatScheduleRows = [
    { row_index: 4, fy1_months: ones(20), fy2_months: ones(40), fy3_months: ones(60) },
  ];
  const cashflowLineRows = [
    { row_index: 34, monthly_values: Array(36).fill(15000) },
  ];

  const metricSeriesRows = [];
  const pushRow = (scope, rowIdx, vals) => {
    for (let i = 0; i < 36; i++) {
      metricSeriesRows.push({
        scenario_id: "base",
        statement_scope: scope,
        row_index: rowIdx,
        period_ym: yms[i],
        numeric_value: vals[i],
      });
    }
  };
  pushRow("performance", 5, [...ones(100), ...ones(200), ...ones(300)]);
  pushRow("dashboard", 4, [...ones(100), ...ones(200), ...ones(300)]);
  pushRow("vat", 4, [...ones(20), ...ones(40), ...ones(60)]);
  pushRow("cashflow", 34, Array(36).fill(15000));

  const clean = verifyClientMetricSeriesVsBridgeTablesParity({
    clientName: "Parity Co",
    bridgeFyCalendar: fyCalendar,
    statementsRows,
    vatScheduleRows,
    cashflowLineRows,
    metricSeriesRows,
  });
  assert.equal(clean.ok, true);
  assert.equal(clean.diffCount, 0);
  assert.equal(clean.checkedCells, 36 * 4);

  // Inject drift of 12.50 into dashboard!R4 month 15
  const driftedSeries = metricSeriesRows.map((r) =>
    r.statement_scope === "dashboard" && r.row_index === 4 && r.period_ym === yms[14]
      ? { ...r, numeric_value: r.numeric_value + 12.5 }
      : r
  );
  const drifted = verifyClientMetricSeriesVsBridgeTablesParity({
    clientName: "Parity Co",
    bridgeFyCalendar: fyCalendar,
    statementsRows,
    vatScheduleRows,
    cashflowLineRows,
    metricSeriesRows: driftedSeries,
  });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.diffCount, 1);
  assert.equal(drifted.maxDiff, 12.5);
  assert.ok(drifted.violations[0].includes("dashboard!R4"));
});

// ---------------------------------------------------------------------------
// Pass 3: Payment tranches, Outgoings schedule guard, & Deep-dive popovers
// ---------------------------------------------------------------------------

test("Cat212.7: projectPhase8ModelToTabGrid clears cost_month on tranche 2+ and does not expand recurring Retainer slot 0", () => {
  const projJob = {
    id: "j_tr_proj",
    tab_type: "confirmed",
    job_type: "Project",
    customer_name: "Tranche Client",
    job_name: "Phased build",
    revenue: 10000,
    direct_costs: 2000,
    vat_applicable: "Yes",
    start_date: "2026-12-01",
    end_date: "2027-01-31",
    row_index: 2,
    raw_cells: ["Tranche Client", "Phased build", "Project", "Yes", 10000, 2000],
  };
  const retJob = {
    id: "j_tr_ret",
    tab_type: "confirmed",
    job_type: "Retainer",
    customer_name: "Retainer Client",
    job_name: "Monthly fee",
    revenue: 3000,
    direct_costs: 0,
    vat_applicable: "Yes",
    start_date: "2026-12-01",
    end_date: "2027-11-30",
    row_index: 4,
    raw_cells: ["Retainer Client", "Monthly fee", "Retainer", "Yes", 3000, 0],
  };

  const invoicesByJobId = new Map([
    [
      "j_tr_proj",
      [
        {
          id: "inv_p1",
          job_id: "j_tr_proj",
          invoice_ref: "INV-P1",
          amount: 10000,
          send_date: "2026-12-01",
          days_to_pay: 30,
          status: "Part-paid (received)",
          cost_month: "2026-12",
          slot_index: 0,
          row_offset: 0,
        },
      ],
    ],
    [
      "j_tr_ret",
      [
        {
          id: "inv_r1",
          job_id: "j_tr_ret",
          invoice_ref: "RET-1",
          amount: 3000,
          send_date: "2026-12-01",
          days_to_pay: 30,
          status: "Part-paid (received)",
          cost_month: "2026-12",
          slot_index: 0,
          row_offset: 0,
        },
      ],
    ],
  ]);

  const paymentTranches = [
    { domain: "ar_invoice", job_invoice_id: "inv_p1", tranche_index: 0, amount_net: 4000, expected_or_paid_date: "2026-12-10", status: "Paid" },
    { domain: "ar_invoice", job_invoice_id: "inv_p1", tranche_index: 1, amount_net: 6000, expected_or_paid_date: "2027-01-10", status: "Unpaid" },
    { domain: "ar_invoice", job_invoice_id: "inv_r1", tranche_index: 0, amount_net: 1500, expected_or_paid_date: "2026-12-10", status: "Paid" },
    { domain: "ar_invoice", job_invoice_id: "inv_r1", tranche_index: 1, amount_net: 1500, expected_or_paid_date: "2026-12-20", status: "Unpaid" },
  ];

  const projected = projectPhase8ModelToTabGrid({
    tabName: "Confirmed",
    jobs: [projJob, retJob],
    invoicesByJobId,
    expensesByJobId: new Map(),
    retainerPeriodsByJobId: new Map(),
    expandPaymentTranchesForBridge: true,
    paymentTranches,
  });

  const projRow = projected.valuesGrid.find(
    (row) => Array.isArray(row) && row.some((c) => String(c || "").includes("Tranche Client"))
  );
  assert.ok(projRow, "Expected Tranche Client row in projected Confirmed grid");
  const invP1CellCount = projRow.filter((c) => String(c || "").includes("INV-P1")).length;
  assert.equal(invP1CellCount, 2, "Project invoice with 2 tranches must expand into 2 invoice slot cells on the job row");
  assert.ok(projRow.some((c) => Number(c) === 4000), "Expected £4,000 tranche 1 amount on job row");
  assert.ok(projRow.some((c) => Number(c) === 6000), "Expected £6,000 tranche 2 amount on job row");
  const costMonthHits = projRow.filter((c) => String(c || "").trim() === "2026-12").length;
  assert.equal(costMonthHits, 1, "cost_month must only appear on tranche 1 (cleared on tranche 2+) to avoid doubled JobCosting direct cost");

  const retRow = projected.valuesGrid.find(
    (row) => Array.isArray(row) && row.some((c) => String(c || "").includes("Retainer Client"))
  );
  assert.ok(retRow, "Expected Retainer Client row in projected Confirmed grid");
  const ret1CellCount = retRow.filter((c) => String(c || "").includes("RET-1")).length;
  assert.equal(ret1CellCount, 1, "Single-slot recurring Retainer slot 0 must NOT expand into fake child retainer slots");
});

test("Cat212.8: hasCustomOutgoingMonthlyCashOrVat excludes paymentDayOfMonth-only overrides", () => {
  const dayOnly = {
    cash_schedule_mode: "follow_pnl",
    cash_schedule_config: { paymentDayOfMonth: 15 },
    effective_vat_rate: null,
  };
  assert.equal(hasCustomOutgoingCashScheduleOrVat(dayOnly), true);
  assert.equal(hasCustomOutgoingMonthlyCashOrVat(dayOnly), false);

  const quarterly = {
    cash_schedule_mode: "quarterly",
    cash_schedule_config: { timing: "advance", paymentMonths1: [1, 4, 7, 10] },
    effective_vat_rate: null,
  };
  assert.equal(hasCustomOutgoingMonthlyCashOrVat(quarterly), true);

  const effVat = {
    cash_schedule_mode: "follow_pnl",
    cash_schedule_config: {},
    effective_vat_rate: 0.05,
  };
  assert.equal(hasCustomOutgoingMonthlyCashOrVat(effVat), true);
});

test("Cat212.9: PulseMath.calcMonthly and CashDeepDiveEngine support directCostSplitMap, fxMult, paymentTranches, recurring retainers, and custom outgoing schedules", () => {
  // PulseMath.calcMonthly: closed-pin schedule outside start/end + directCostSplitMap + fxMult
  const monthlyRev = PulseMath.calcMonthly(
    {
      type: "confirmed",
      projectRetainer: "Project",
      startDate: "2026-04-01",
      endDate: "2026-05-31",
      totalAmount: 10000,
      totalDC: 4000,
      splitStr: "dec-26: 1000",
      hasClosedPinSchedule: true,
      fxMult: 0.8,
      directCostSplitMap: { "dec-26": 300 },
    },
    new Date(2026, 11, 15),
    "revenue"
  );
  const monthlyDc = PulseMath.calcMonthly(
    {
      type: "confirmed",
      projectRetainer: "Project",
      startDate: "2026-04-01",
      endDate: "2026-05-31",
      totalAmount: 10000,
      totalDC: 4000,
      splitStr: "dec-26: 1000",
      hasClosedPinSchedule: true,
      fxMult: 0.8,
      directCostSplitMap: { "dec-26": 300 },
    },
    new Date(2026, 11, 15),
    "directCosts"
  );
  assert.equal(round2(monthlyRev), 800);
  assert.equal(round2(monthlyDc), 240);

  // CashDeepDiveEngine.getJobCash: expands paymentTranches & anchors recurring retainer on inv1SendDate
  const jobs = [
    {
      client: "Tranche Buyer",
      jobName: "Milestone project",
      type: "confirmed",
      projectRetainer: "Project",
      vatSetting: "No",
      invoices: [
        {
          id: "inv_dd_1",
          ref: "INV-DD-1",
          amount: 10000,
          sendDate: "2026-11-10",
          daysToPay: 30,
          status: "Part-paid",
          paymentTranches: [
            { tranche_index: 0, amount_net: 4000, expected_or_paid_date: "2026-12-05", status: "Paid" },
            { tranche_index: 1, amount_net: 6000, expected_or_paid_date: "2027-01-12", status: "Unpaid" },
          ],
        },
      ],
    },
    {
      client: "Anchor Retainer",
      jobName: "Monthly service",
      type: "confirmed",
      projectRetainer: "Retainer",
      vatSetting: "No",
      totalAmount: 2000,
      revenue: 2000,
      startDate: "2026-11-01",
      endDate: "2027-06-30",
      inv1SendDate: "2026-11-28",
      inv1Days: 10, // due 2026-12-08, next month 2027-01-07
      invoices: [{ id: "inv_ret_dd", ref: "RET-DD", amount: 2000, sendDate: "2026-11-28", daysToPay: 10, status: "Sent" }],
    },
  ];

  const decHits = CashDeepDiveEngine.getJobCash(jobs, new Date(2026, 11, 1), "invCash_excl", 0.2, false);
  const janHits = CashDeepDiveEngine.getJobCash(jobs, new Date(2027, 0, 1), "invCash_excl", 0.2, false);
  assert.ok(decHits.some((h) => Math.abs(Math.abs(h.amount) - 4000) < 0.01), "Expected £4,000 tranche 1 in Dec 2026");
  assert.ok(janHits.some((h) => Math.abs(Math.abs(h.amount) - 6000) < 0.01), "Expected £6,000 tranche 2 in Jan 2027");
  assert.ok(janHits.some((h) => h.client === "Anchor Retainer" && Math.abs(Math.abs(h.amount) - 2000) < 0.01), "Expected recurring retainer anchored via inv1SendDate in Jan 2027");

  // CashDeepDiveEngine.getOutgoingsCash: custom cash schedule + skips Making up CoS
  const headers = {
    1: Array.from({ length: 12 }, (_, m) => {
      const y = 2026 + Math.floor((3 + m) / 12);
      const mo = ((3 + m) % 12) + 1;
      const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][mo - 1];
      return `${mon}-${String(y).slice(-2)}`;
    }),
  };
  const customItem = {
    name: "Annual Insurance",
    vat: "Yes",
    invoiceTiming: "Curr",
    paymentTiming: "Curr",
    cashScheduleMode: "annual",
    cashScheduleConfig: { paymentMonth1: 12, invoiceUpfront: true },
    effectiveVatRate: 0,
    allocations: { 1: Array(12).fill(100) },
  };
  const fyMonths = headers[1].map((_, m) => {
    const y = 2026 + Math.floor((3 + m) / 12);
    const mo = ((3 + m) % 12) + 1;
    return { ym: `${y}-${String(mo).padStart(2, "0")}`, month1: mo };
  });
  const expectedVec = resolveOutgoingMonthlyCashAndVatVectors({
    vals: Array(12).fill(100),
    totalMonths: 12,
    fyMonths,
    payTiming: "Curr",
    invTiming: "Curr",
    vatYes: true,
    tenantVatRate: 0.2,
    schedule: {
      cashScheduleMode: "annual",
      cashScheduleConfig: { paymentMonth1: 12, invoiceUpfront: true },
      effectiveVatRate: 0,
    },
  });
  const decIdx = 8; // Apr=0 .. Dec=8
  assert.equal(expectedVec.grossCashOut[decIdx], 1200);

  const keyData = {
    outgoingsMeta: { contractorSource: "Outgoings" },
    outgoings: {
      headers,
      expenses: [
        customItem,
        {
          rowNumber: 226,
          name: "Making up CoS",
          vat: "No",
          invoiceTiming: "Curr",
          paymentTiming: "Curr",
          allocations: { 1: Array(12).fill(500) },
        },
      ],
    },
  };
  const decOut = CashDeepDiveEngine.getOutgoingsCash(new Date(2026, 11, 1), "othCash_excl", keyData, 0.2);
  const insHit = decOut.find((h) => h.name === "Annual Insurance");
  assert.ok(insHit, "Expected Annual Insurance cash hit in Dec 2026");
  assert.equal(round2(Math.abs(insHit.grossAmount || insHit.amount)), 1200);
  assert.equal(decOut.some((h) => /making up cos/i.test(String(h.name || ""))), false, "Making up CoS must be excluded from othCash popover");
});

test("Cat212.10: OutgNotes formats ISO tranche dates as D-MMM-YY and L12 ignores R1/dashboard>54 while catching real drift", () => {
  const outgProj = projectContractorEntriesToOutgNotesGrid({
    entries: [
      {
        id: "ce-date-test",
        outgoing_item_id: "oi-18",
        period_ym: "2026-07",
        sheet_row_num: 18,
        sheet_col_idx: 24,
        block_order: 0,
        external_app_id: "bill-uk-date",
        received_date: "2026-07-31",
        description: "FH1 test",
        raw_block: "{App ID: bill-uk-date}{Amt: 6737.50}{Status: Part-paid}{Rec date: 31-Jul-26}{Pay date: 4-Dec-26}{Description: FH1 test}",
      },
    ],
    outgoingItems: [{ id: "oi-18", sheet_row_num: 18, section: "contractor" }],
    paymentTranches: [
      { id: "t0", domain: "ap_contractor_entry", contractor_entry_id: "ce-date-test", tranche_index: 0, amount_net: 4112.5, expected_or_paid_date: "2026-08-24", status: "paid" },
      { id: "t1", domain: "ap_contractor_entry", contractor_entry_id: "ce-date-test", tranche_index: 1, amount_net: 2625, expected_or_paid_date: "2026-12-04", status: "scheduled" },
    ],
    baseValuesGrid: [],
    ymLookups: { Outgoings: { ymToCol: new Map([["2026-07", 24]]) } },
  });
  const noteStr = String(outgProj.valuesGrid?.[17]?.[24] || "");
  assert.ok(noteStr.includes("{Pay date: 4-Dec-26}"), `Expected unambiguous D-MMM-YY date, got: ${noteStr}`);
  assert.equal(noteStr.includes("04/12/2026"), false, "Must not emit ambiguous DD/MM/YYYY format");

  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const yms = fyCalendar.months.slice(0, 36).map((m) => m.ym);
  const ones = (v) => Array(12).fill(v);
  const cleanCheck = verifyClientMetricSeriesVsBridgeTablesParity({
    clientName: "Header Test Co",
    bridgeFyCalendar: fyCalendar,
    statementsRows: [
      { statement_type: "performance", row_index: 1, fy1_months: ones(46113), fy2_months: ones(46478), fy3_months: ones(46844) },
      { statement_type: "dashboard", row_index: 87, fy1_months: ones(46113), fy2_months: ones(46478), fy3_months: ones(46844) },
      { statement_type: "dashboard", row_index: 4, fy1_months: ones(100), fy2_months: ones(100), fy3_months: ones(100) },
    ],
    vatScheduleRows: [
      { row_index: 1, fy1_months: ones(46113), fy2_months: ones(46478), fy3_months: ones(46844) },
    ],
    cashflowLineRows: [],
    metricSeriesRows: yms.map((ym) => ({
      scenario_id: "base",
      statement_scope: "dashboard",
      row_index: 4,
      period_ym: ym,
      numeric_value: 100,
    })),
  });
  assert.equal(cleanCheck.ok, true);
  assert.equal(cleanCheck.checkedCells, 36);

  const realDriftCheck = verifyClientMetricSeriesVsBridgeTablesParity({
    clientName: "Header Test Co",
    bridgeFyCalendar: fyCalendar,
    statementsRows: [
      { statement_type: "dashboard", row_index: 4, fy1_months: ones(100), fy2_months: ones(100), fy3_months: ones(100) },
    ],
    vatScheduleRows: [],
    cashflowLineRows: [],
    metricSeriesRows: yms.map((ym, i) => ({
      scenario_id: "base",
      statement_scope: "dashboard",
      row_index: 4,
      period_ym: ym,
      numeric_value: i === 5 ? 125 : 100,
    })),
  });
  assert.equal(realDriftCheck.ok, false);
  assert.equal(realDriftCheck.diffCount, 1);
  assert.equal(realDriftCheck.maxDiff, 25);
});
