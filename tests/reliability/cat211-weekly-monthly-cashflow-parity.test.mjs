import test from "node:test";
import assert from "node:assert/strict";

import {
  WEEKLY_CASHFLOW_SCHEMA_V,
  compileWeeklyCashflowModel,
  computeHighConfidencePipelineByYm,
} from "../../services/weeklyCashflowEngine.js";
import { verifyWeeklyMonthlyCashflowParity } from "../../services/cashflowInvariantsService.js";
import { runPureRelationalCalculation } from "../../services/calcEngine/pureRelationalCalcEngine.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { buildWeeklySummaryCellPopover } from "../../utils/weeklyCashflowPopoverHelper.js";

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function buildRealisticParityFixture({ contractorsMethod = "Notes metadata" } = {}) {
  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const tenantKeyInfo = {
    fy_start_date: "2026-04-01",
    fy_count: 3,
    vat_rate: 0.2,
    default_days_to_pay: 30,
    vat_payment_scheme: "Accrual",
    tax_payment_method: "Standard",
    cashflow_contractors_method: contractorsMethod,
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
      id: "j_conf_1",
      tab_type: "confirmed",
      job_type: "Project",
      customer_name: "Acme Ltd",
      job_name: "Platform build",
      revenue: 50000,
      direct_costs: 8000,
      vat_applicable: "Yes",
      start_date: "2026-11-01",
      end_date: "2027-03-31",
      likelihood_pct: 1,
      copied_to_confirmed: "No",
    },
    {
      id: "j_pipe_80",
      tab_type: "pipeline",
      job_type: "Project",
      customer_name: "Northwind",
      job_name: "Expansion",
      revenue: 30000,
      direct_costs: 4000,
      vat_applicable: "Yes",
      start_date: "2026-12-01",
      end_date: "2027-03-31",
      likelihood_pct: 0.8,
      copied_to_confirmed: "No",
    },
    {
      id: "j_pipe_50",
      tab_type: "pipeline",
      job_type: "Project",
      customer_name: "Contoso",
      job_name: "Discovery",
      revenue: 12000,
      direct_costs: 0,
      vat_applicable: "Yes",
      start_date: "2027-01-01",
      end_date: "2027-02-28",
      likelihood_pct: 0.5,
      copied_to_confirmed: "No",
    },
    {
      id: "j_pipe_ret",
      tab_type: "pipeline",
      job_type: "Retainer",
      customer_name: "Beacon",
      job_name: "Advisory retainer",
      revenue: 5000,
      direct_costs: 0,
      vat_applicable: "Yes",
      start_date: "2026-12-01",
      end_date: "2027-06-30",
      no_end_date: false,
      likelihood_pct: 0.8,
      copied_to_confirmed: "No",
    },
  ];

  const invoices = [
    // Dec Paid invoice (settled pre-today)
    {
      id: "inv_dec_paid",
      job_id: "j_conf_1",
      invoice_ref: "INV-101",
      amount: 10000,
      send_date: "2026-11-05",
      days_to_pay: 30,
      status: "Paid",
      slot_index: 0,
    },
    // Dec Part-paid (received) invoice (settled pre-today)
    {
      id: "inv_dec_part",
      job_id: "j_conf_1",
      invoice_ref: "INV-102",
      amount: 5000,
      send_date: "2026-11-12",
      days_to_pay: 30,
      status: "Part-paid (received)",
      slot_index: 1,
    },
    // Dec unpaid past-due invoice (must clamp inside Dec, NOT drop!)
    {
      id: "inv_dec_unpaid_past",
      job_id: "j_conf_1",
      invoice_ref: "INV-103",
      amount: 7000,
      send_date: "2026-11-18",
      days_to_pay: 30,
      status: "Sent",
      slot_index: 2,
    },
    // Dec upcoming invoice (29 Dec)
    {
      id: "inv_dec_upcoming",
      job_id: "j_conf_1",
      invoice_ref: "INV-104",
      amount: 8000,
      send_date: "2026-11-29",
      days_to_pay: 30,
      status: "Sent",
      slot_index: 3,
    },
    // Jan multi-tranche invoice
    {
      id: "inv_jan_tranche",
      job_id: "j_conf_1",
      invoice_ref: "INV-105",
      amount: 20000,
      send_date: "2026-12-10",
      days_to_pay: 30,
      status: "Draft",
      slot_index: 4,
    },
    // High-prob (80%) pipeline invoice in Jan + Feb
    {
      id: "inv_hp_jan",
      job_id: "j_pipe_80",
      invoice_ref: "PIPE-80-1",
      amount: 15000,
      send_date: "2026-12-15",
      days_to_pay: 30,
      status: "Draft",
      slot_index: 0,
    },
    {
      id: "inv_hp_feb",
      job_id: "j_pipe_80",
      invoice_ref: "PIPE-80-2",
      amount: 15000,
      send_date: "2027-01-20",
      days_to_pay: 30,
      status: "Draft",
      slot_index: 1,
    },
    // 50% pipeline invoice in Jan (excluded from high_prob, weighted at 50% in weighted)
    {
      id: "inv_50_jan",
      job_id: "j_pipe_50",
      invoice_ref: "PIPE-50-1",
      amount: 12000,
      send_date: "2026-12-20",
      days_to_pay: 30,
      status: "Draft",
      slot_index: 0,
    },
    // Recurring 80% pipeline retainer (monthly)
    {
      id: "inv_ret_0",
      job_id: "j_pipe_ret",
      invoice_ref: "RET-0",
      amount: 5000,
      send_date: "2026-12-05",
      days_to_pay: 15,
      status: "Draft",
      row_offset: 0,
      slot_index: 0,
    },
  ];

  const paymentTranches = [
    {
      id: "tr_1",
      domain: "ar_invoice",
      job_invoice_id: "inv_jan_tranche",
      tranche_index: 0,
      tranche_kind: "deposit",
      amount_net: 8000,
      amount_vat: 1600,
      expected_payment_date: "2027-01-10",
      status: "unpaid",
    },
    {
      id: "tr_2",
      domain: "ar_invoice",
      job_invoice_id: "inv_jan_tranche",
      tranche_index: 1,
      tranche_kind: "scheduled_balance",
      amount_net: 12000,
      amount_vat: 2400,
      expected_payment_date: "2027-02-10",
      status: "unpaid",
    },
  ];

  const expenses = [
    {
      id: "exp_conf_1",
      job_id: "j_conf_1",
      description: "Cloud hosting pass-through",
      amount: 4000,
      vat_applicable: "Yes",
      received_date: "2026-12-05",
      days_to_pay: 30,
      status: "Received",
      slot_index: 0,
    },
    {
      id: "exp_hp_1",
      job_id: "j_pipe_80",
      description: "Specialist subcontractor",
      amount: 4000,
      vat_applicable: "Yes",
      received_date: "2027-01-05",
      days_to_pay: 30,
      status: "Received",
      slot_index: 0,
    },
  ];

  const outgoingItems = [
    {
      id: "out_con_1",
      sheet_row_num: 13,
      section: "contractor",
      name: "Alex Contractor",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      is_hidden: false,
      monthly_ym_amounts: {
        "2026-12": 2000,
        "2027-01": 2500,
        "2027-02": 2500,
        "2027-03": 2500,
      },
    },
    {
      id: "out_ovh_1",
      sheet_row_num: 130,
      section: "expense",
      name: "Software subscriptions",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      is_hidden: false,
      monthly_ym_amounts: {
        "2026-12": 1800,
        "2027-01": 1800,
        "2027-02": 1800,
        "2027-03": 1800,
      },
    },
    {
      id: "out_nonop_inc",
      sheet_row_num: 270,
      section: "non_op_income",
      name: "Bank interest",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      is_hidden: false,
      monthly_ym_amounts: {
        "2026-12": 500,
        "2027-01": 600,
        "2027-02": 600,
      },
    },
    {
      id: "out_nonop_exp",
      sheet_row_num: 280,
      section: "non_op_expense",
      name: "Loan repayment",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      is_hidden: false,
      monthly_ym_amounts: {
        "2026-12": 1200,
        "2027-01": 1200,
        "2027-02": 1200,
      },
    },
  ];

  const contractorEntries = [
    {
      id: "ce_dec_1",
      outgoing_item_id: "out_con_1",
      sheet_row_num: 13,
      period_ym: "2026-12",
      amount: 1500,
      status: "Received",
      received_date: "2026-12-02",
      payment_date: "2026-12-20",
      description: "Dec sprint work",
    },
    {
      id: "ce_jan_1",
      outgoing_item_id: "out_con_1",
      sheet_row_num: 13,
      period_ym: "2027-01",
      amount: 2200,
      status: "Received",
      received_date: "2027-01-04",
      payment_date: "2027-01-22",
      description: "Jan sprint work",
    },
  ];

  const outgoingPeriodTransactions = [
    {
      id: "opt_1",
      period_ym: "2026-11",
      txn_date: "2026-11-12",
      paid_date: "2026-11-12",
      category: "Software subscriptions",
      supplier_desc: "SaaS Vendor",
      net_amount: 1500,
      gross_amount: 1800,
    },
  ];

  // Include R36 actual closing on 2026-11, salaries/dividends, commission_auto on R17,
  // scoped excl_only/incl_only/nb_only adjustments, and pin_total override on R30.
  const cashAdjustments = [
    { sheet_row_num: 36, period_ym: "2026-11", numeric_value: 45000 },
    // Force salaries & dividends so Senior redaction is exercised
    { sheet_row_num: 8, period_ym: "2026-12", numeric_value: -12000 },
    { sheet_row_num: 50, period_ym: "2026-12", numeric_value: -12000 },
    { sheet_row_num: 10, period_ym: "2026-12", numeric_value: -4000 },
    { sheet_row_num: 52, period_ym: "2026-12", numeric_value: -4000 },
    { sheet_row_num: 8, period_ym: "2027-01", numeric_value: -12000 },
    { sheet_row_num: 50, period_ym: "2027-01", numeric_value: -12000 },
    { sheet_row_num: 10, period_ym: "2027-01", numeric_value: -4000 },
    { sheet_row_num: 52, period_ym: "2027-01", numeric_value: -4000 },
    { sheet_row_num: 8, period_ym: "2027-02", numeric_value: -12000 },
    { sheet_row_num: 50, period_ym: "2027-02", numeric_value: -12000 },
    // Commission payout on R17 / R59
    { sheet_row_num: 17, period_ym: "2027-01", numeric_value: -950 },
    { sheet_row_num: 59, period_ym: "2027-01", numeric_value: -950 },
    // Scoped adjustments on R29 / R71 (excl_only -500, incl_only +1200)
    { sheet_row_num: 29, period_ym: "2027-01", numeric_value: -500 },
    { sheet_row_num: 71, period_ym: "2027-01", numeric_value: 1200 },
    // Pinned total on R30 / R72
    { sheet_row_num: 30, period_ym: "2027-02", numeric_value: -3000 },
    { sheet_row_num: 72, period_ym: "2027-02", numeric_value: -3000 },
    // Different Secondary VAT & Corp Tax (pipeline-inclusive R61-R64 vs R19-R22)
    { sheet_row_num: 21, period_ym: "2027-02", numeric_value: -5000 },
    { sheet_row_num: 63, period_ym: "2027-02", numeric_value: -8200 },
    { sheet_row_num: 19, period_ym: "2027-02", numeric_value: -2000 },
    { sheet_row_num: 61, period_ym: "2027-02", numeric_value: -3100 },
  ];

  const cashAdjustmentItems = [
    {
      id: "adj_comm_r17",
      period_ym: "2027-01",
      target_row_key: "other_expenses_adjustment",
      pipeline_scope: "both",
      effect_mode: "delta",
      source_kind: "commission_auto",
      created_by: "commission_auto",
      amount: -950,
      title: "Commission payout",
      is_active: true,
      metadata: { expectedDateYmd: "2027-01-18" },
    },
    {
      id: "adj_excl_only",
      period_ym: "2027-01",
      target_row_key: "other_cash_movements",
      pipeline_scope: "excl_only",
      effect_mode: "delta",
      source_kind: "manual",
      amount: -500,
      title: "Confirmed buffer reserve",
      is_active: true,
      metadata: { expectedDateYmd: "2027-01-12" },
    },
    {
      id: "adj_incl_only",
      period_ym: "2027-01",
      target_row_key: "other_cash_movements",
      pipeline_scope: "incl_only",
      effect_mode: "delta",
      source_kind: "manual",
      amount: 1200,
      title: "Pipeline deposit credit",
      is_active: true,
      metadata: { expectedDateYmd: "2027-01-19" },
    },
    {
      id: "adj_nb_only",
      period_ym: "2027-02",
      target_row_key: "other_cash_movements",
      pipeline_scope: "nb_only",
      effect_mode: "delta",
      source_kind: "manual",
      amount: 2500,
      title: "New business launch grant",
      is_active: true,
      metadata: { expectedDateYmd: "2027-02-14" },
    },
    {
      id: "adj_pin_r30",
      period_ym: "2027-02",
      target_row_key: "other_adjustments",
      pipeline_scope: "both",
      effect_mode: "pin_total",
      source_kind: "manual",
      amount: -3000,
      title: "Equipment lease settlement",
      is_active: true,
      metadata: { expectedDateYmd: "2027-02-20" },
    },
  ];

  const inputs = {
    clientId: "test-client-211",
    clientName: "Parity Test Co",
    tenantKeyInfo,
    jobs,
    invoices,
    expenses,
    retainerPeriods: [],
    retainerSeries: [],
    employees: [],
    employeeAdjustments: [],
    outgoingItems,
    contractorEntries,
    budgetItems: [],
    nbToFindRow: null,
    cashAdjustments,
    existingRollups: [],
    existingStatements: [],
    existingVatRows: [],
    existingCashRows: [],
    existingYear0Rows: [],
    vatPeriodActuals: [],
    outgoingPeriodTransactions,
    paymentTranches,
  };

  const calcResult = runPureRelationalCalculation(inputs, {
    useStoredRollupDate: true,
    fyCount: 3,
  });

  // Inject synthetic NBtoFind cash overlay series for full_plan_* scenario checks
  const nbMonths = fyCalendar.months.map((m) => m.ym);
  const nbCashIn = new Array(nbMonths.length).fill(0);
  const nbDcOut = new Array(nbMonths.length).fill(0);
  const nbVat = new Array(nbMonths.length).fill(0);
  const nbNet = new Array(nbMonths.length).fill(0);
  const janIdx = nbMonths.indexOf("2027-01");
  const febIdx = nbMonths.indexOf("2027-02");
  if (janIdx >= 0) {
    nbCashIn[janIdx] = 9000;
    nbDcOut[janIdx] = -1500;
    nbVat[janIdx] = -600;
    nbNet[janIdx] = 6900;
  }
  if (febIdx >= 0) {
    nbCashIn[febIdx] = 6000;
    nbDcOut[febIdx] = -1000;
    nbVat[febIdx] = -400;
    nbNet[febIdx] = 4600;
  }
  calcResult.nbCashResult = {
    hasAnyNb: true,
    months: nbMonths,
    series: {
      nb_cash_in: nbCashIn,
      nb_direct_costs_out: nbDcOut,
      nb_vat_delta: nbVat,
      nb_net_cash_delta: nbNet,
    },
  };

  return { inputs, calcResult, cashAdjustmentItems, fyCalendar };
}

test("Cat211.1: Weekly schema version is bumped to 4", () => {
  assert.equal(WEEKLY_CASHFLOW_SCHEMA_V, 4);
});

test("Cat211.2: Mid-month (2026-12-26) & 1st-of-month (2027-01-01) reach exact month-end parity across all 5 scenarios + Admin === Senior", () => {
  for (const contractorsMethod of ["Notes metadata", "Forecast"]) {
    const fx = buildRealisticParityFixture({ contractorsMethod });
    for (const todayYmd of ["2026-12-26", "2027-01-01"]) {
      const res = verifyWeeklyMonthlyCashflowParity({
        clientName: `ParityTest(${contractorsMethod},${todayYmd})`,
        inputs: fx.inputs,
        calcResult: fx.calcResult,
        cashAdjustmentItems: fx.cashAdjustmentItems,
        todayYmd,
        tolerance: 0.01,
      });
      assert.equal(
        res.ok,
        true,
        `Expected zero parity drift for ${contractorsMethod} @${todayYmd}, got: ${res.violations.join("; ")}`
      );
      assert.equal(res.checkedScenarios, 5);
      assert.ok(res.checkedMonthEnds >= 2, `Expected >=2 month-ends in window for ${todayYmd}`);
    }
  }
});

test("Cat211.3: Mid-month settled invoices fold into preTodaySummary, commission_auto on R17 stays visible, Senior redacts labels", () => {
  const fx = buildRealisticParityFixture();
  const calMonths = fx.fyCalendar.months;
  const rows = fx.calcResult.cashResult.rows;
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

  const hpByYm = computeHighConfidencePipelineByYm({
    jobs: fx.inputs.jobs,
    invoices: fx.inputs.invoices,
    jobExpenses: fx.inputs.expenses,
    paymentTranches: fx.inputs.paymentTranches,
    tenantKeyInfo: fx.inputs.tenantKeyInfo,
    vatRate: 0.2,
    fyCalendar: fx.fyCalendar,
    asOfDate: "2026-12-26",
  });
  assert.ok(hpByYm["2027-01"] && hpByYm["2027-01"].cashIn > 0, "HP pipeline includes 80% job + retainer in 2027-01");

  const common = {
    todayYmd: "2026-12-26",
    basisKey: "weighted",
    openingBalance: 45000,
    bankPotSummary: {
      latestPeriodYm: "2026-11",
      includedAccounts: [{ name: "Main current account", amount: 44000, accountRole: "operating" }],
    },
    vatRate: 0.2,
    defaultDaysToPay: 30,
    paymentDayProfile: fx.inputs.tenantKeyInfo.key_info_extra.paymentDayProfile,
    jobs: fx.inputs.jobs,
    invoices: fx.inputs.invoices,
    jobExpenses: fx.inputs.expenses,
    contractorEntries: fx.inputs.contractorEntries,
    paymentTranches: fx.inputs.paymentTranches,
    outgoingItems: fx.inputs.outgoingItems,
    outgoingPeriodTransactions: fx.inputs.outgoingPeriodTransactions,
    fyCalendar: fx.fyCalendar,
    cashAdjustmentItems: fx.cashAdjustmentItems,
    monthlyCashflowSeries,
    nbCashSeries: fx.calcResult.nbCashResult,
    tenantKeyInfo: fx.inputs.tenantKeyInfo,
    highConfidencePipelineByYm: hpByYm,
    asOfDate: "2026-12-26",
  };

  const admin = compileWeeklyCashflowModel({ ...common, isSeniorUser: false });
  const senior = compileWeeklyCashflowModel({ ...common, isSeniorUser: true });

  // Settled Dec invoices (10k + 5k net * 1.2 = 18k gross) must be inside preTodaySummary
  assert.ok(admin.preTodaySummary, "preTodaySummary must be attached");
  assert.equal(admin.preTodaySummary.monthYm, "2026-12");
  assert.equal(admin.preTodaySummary.throughYmd, "2026-12-25");
  assert.ok(Math.abs(admin.preTodaySummary.netMovement) > 1000, "preTodaySummary captures month-to-date cash movements");

  // Unpaid past-due Dec invoice (INV-103) must appear inside the window, not dropped
  const allAdminItems = admin.weeks.flatMap((w) => w.items);
  assert.ok(allAdminItems.some((it) => it.invoiceRef === "INV-103"), "Unpaid past-due Dec invoice clamped inside Dec");
  assert.ok(!allAdminItems.some((it) => it.invoiceRef === "INV-101"), "Paid Dec invoice folded into preTodaySummary, not duplicated in future weeks");
  assert.ok(allAdminItems.some((it) => it.id === "adj_adj_comm_r17" && Math.abs(it.amount + 950) < 0.01), "commission_auto on R17 stays visible as dated event");

  // Admin === Senior totals
  assert.equal(round2(admin.openingBalance), round2(senior.openingBalance));
  assert.equal(round2(admin.summary.endOf13WeekBalance), round2(senior.summary.endOf13WeekBalance));

  // Senior must never see director dividend labels
  const allSeniorItems = senior.weeks.flatMap((w) => w.items);
  assert.ok(
    !allSeniorItems.some((it) => /dividend|director/i.test(String(it.label || "")) || /dividend|director/i.test(String(it.subLabel || ""))),
    "Senior view must redact dividend/director labels"
  );

  // Opening balance popover exposes both roll-forward and MTD movements in sentence case without spreadsheet terms
  const pop = buildWeeklySummaryCellPopover({
    columnKey: "opening",
    week: admin.weeks[0],
    weeks: admin.weeks,
    weeklyData: admin,
    currencySymbol: "£",
    thousandsSeparator: ",",
  });
  assert.ok(pop && Array.isArray(pop.items));
  assert.ok(pop.items.some((it) => it.name === "Prior open forecast roll-forward"), "Shows prior open forecast roll-forward line");
  assert.ok(pop.items.some((it) => it.name === "Month-to-date cash movements"), "Shows Month-to-date cash movements line");
  const joined = JSON.stringify(pop);
  assert.ok(!/spreadsheet|google sheet|worksheet|tab\b|cell\b/i.test(joined), "No spreadsheet terms in popover");
});

test("Cat211.4: verifyWeeklyMonthlyCashflowParity detects synthetic month-end drift", () => {
  const fx = buildRealisticParityFixture();
  const fakeDrifted = compileWeeklyCashflowModel({
    todayYmd: "2026-12-26",
    basisKey: "confirmed",
    openingBalance: 1000,
    vatRate: 0.2,
    jobs: [],
    invoices: [],
    monthlyCashflowSeries: [],
  });
  // Perturb summary openingBalance by £25 so month-end balance drifts from monthly engine
  fakeDrifted.summary.openingBalance = (fakeDrifted.summary.openingBalance || 0) + 25;
  const res = verifyWeeklyMonthlyCashflowParity({
    clientName: "DriftDetectorTest",
    inputs: fx.inputs,
    calcResult: fx.calcResult,
    cashAdjustmentItems: fx.cashAdjustmentItems,
    todayYmd: "2026-12-26",
    tolerance: 0.01,
    _weeklyModelsOverride: { confirmed: fakeDrifted },
  });
  assert.equal(res.ok, false, "Drift detector must fail on synthetic mismatch");
  assert.ok(res.violations.some((v) => v.includes("weekly/monthly month-end drift [confirmed]")));
});
