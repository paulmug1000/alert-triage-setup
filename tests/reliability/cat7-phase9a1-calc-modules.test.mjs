/**
 * Phase 9A-1 Unit Tests — Pure Relational Calc Modules (`jobVectors.js` & `salariesCalc.js`)
 * Covers Excel date math, Project/Retainer date rules + `moveCrmDatesIfPast`,
 * `[Split]` uneven splits, child fixed-retainer synthesis + VAT fallback, unlimited 1:N slots,
 * full-precision float retention, Recharged Expenses Recovery (`Row 226`),
 * Contractor Cash Schedule (`Row 243`), Salaries proration, UK PAYE w/ PA taper,
 * EA reset & carry-forward, M0 vs M1+ net pay, Monthly vs Quarterly HMRC cash, and overrides.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import {
  parseDateToExcelSerial,
  eomonthSerial,
  edateSerial,
  datedifMonthsAndDays,
  utcYmdToSerial,
  computeJobVectors,
  computeCalcsRollups,
  computeRechargedExpensesByMonth,
  computeContractorCashScheduleFromEntries,
} from "../../services/calcEngine/jobVectors.js";
import { computeSalariesRollups } from "../../services/calcEngine/salariesCalc.js";

test("Excel date math helpers handle leap years, month-end clamping, and DATEDIF m/md", () => {
  // Leap year Feb 2024
  assert.equal(eomonthSerial(utcYmdToSerial(2024, 2, 10), 0), utcYmdToSerial(2024, 2, 29));
  // Non-leap Feb 2025
  assert.equal(eomonthSerial(utcYmdToSerial(2025, 2, 10), 0), utcYmdToSerial(2025, 2, 28));
  // EDATE clamps 31st Jan -> 28th Feb
  assert.equal(edateSerial(utcYmdToSerial(2025, 1, 31), 1), utcYmdToSerial(2025, 2, 28));
  // Negative offset across year boundary
  assert.equal(eomonthSerial(utcYmdToSerial(2025, 1, 15), -1), utcYmdToSerial(2024, 12, 31));

  // DATEDIF m / md across unequal month lengths
  assert.deepEqual(
    datedifMonthsAndDays(utcYmdToSerial(2025, 1, 15), utcYmdToSerial(2025, 4, 20)),
    { m: 3, md: 5 }
  );
  assert.deepEqual(
    datedifMonthsAndDays(utcYmdToSerial(2025, 4, 25), utcYmdToSerial(2025, 6, 10)),
    { m: 1, md: 16 }
  );

  // String parsing formats: ISO, UK DD/MM/YYYY, D-MMM-YY, numeric serial
  assert.equal(parseDateToExcelSerial("2025-04-01"), utcYmdToSerial(2025, 4, 1));
  assert.equal(parseDateToExcelSerial("15/05/2025"), utcYmdToSerial(2025, 5, 15));
  assert.equal(parseDateToExcelSerial("1-Dec-26"), utcYmdToSerial(2026, 12, 1));
  assert.equal(parseDateToExcelSerial(45748), 45748);
});

test("Job vectors handle F15..F18 rules, F19 moveCrmDatesIfPast, [Split] uneven tags, unlimited >3 slots & child retainer masking", () => {
  const fyCalendar = computeFyCalendar("2025-04-01");
  const tenantKeyInfo = {
    fy_start_date: "2025-04-01",
    vat_rate: 0.2,
    uneven_split: "Yes",
    no_end_date_retainer_months: 18,
    lead_sources: ["Inbound"],
    date_adjustment_rules: {
      projectStartDate: "5-day adjust",
      projectEndDate: "5-day adjust",
      retainerDates: "10-day min",
      retainerDur: "Raw date rounding",
      moveCrmDatesIfPast: "Yes - to next month",
    },
  };

  const jobs = [
    // Job 1: Confirmed Project with [Split] uneven tags and 4 invoices (>3 slots!) & float precision
    {
      id: "job-split-4inv",
      tab_type: "confirmed",
      sheet_row_num: 2,
      customer_name: "Acme Ltd",
      job_name: "Website Build",
      job_type: "Project",
      product_line: "PL2 - Digital",
      lead_source: "Inbound",
      date_confirmed: "2025-04-02",
      start_date: "2025-04-28", // 5-day adjust (> 30 - 5) -> May 2025
      end_date: "2025-08-03", // 5-day adjust (<= 5) -> Jul 2025
      revenue: 10000,
      direct_costs: 2000,
      vat_applicable: "Yes",
      uneven_split: "[Split] May-25: 3000, Jun-25: 5000, Jul-25: 2000",
      raw_scalars: [],
    },
    // Job 2: Confirmed Fixed Retainer parent + 2 child periods (only Apr covered by child periodRec="" vs May absent)
    {
      id: "job-ret-parent",
      tab_type: "confirmed",
      sheet_row_num: 3,
      customer_name: "Beta Co",
      job_name: "Monthly Retainer",
      job_type: "Retainer",
      product_line: "PL1",
      date_confirmed: "2025-04-01",
      start_date: "2025-04-01",
      end_date: "2025-06-30", // 3 months
      revenue: 3000,
      direct_costs: 300,
      vat_applicable: "Yes",
    },
    // Job 3: Pipeline Project starting in past -> F19 shifts from 2025-05 (3 months) to 2025-08 (+3 months via asOf=2025-07-10)
    {
      id: "job-pipe-past",
      tab_type: "pipeline",
      sheet_row_num: 2,
      customer_name: "Gamma",
      job_name: "Strategy",
      job_type: "Project",
      product_line: "PL1",
      start_date: "2025-05-01",
      end_date: "2025-07-31", // 3 months -> shifted by 3 months to Aug..Oct 2025 when asOf=2025-07-10 & F19="Yes - to next month"
      revenue: 9000,
      direct_costs: 0,
      vat_applicable: "Yes",
      likelihood_pct: 0.5,
      copied_to_confirmed: "No",
    },
    // Job 4: Full-precision float expense via raw_cells vs rounded SQL scalar
    {
      id: "job-float",
      tab_type: "confirmed",
      sheet_row_num: 4,
      customer_name: "Delta",
      job_name: "Thirds",
      job_type: "Project",
      start_date: "2025-09-01",
      end_date: "2025-09-30",
      revenue: 1000,
      direct_costs: 333.33,
      vat_applicable: "No",
      raw_scalars: Object.assign([], { 33: 1000 / 3 }),
    },
  ];

  const invoices = [
    // 4 invoices on job-split-4inv (testing >3 unlimited slots)
    { job_id: "job-split-4inv", row_offset: 0, slot_index: 0, amount: 2500, send_date: "2025-05-01", days_to_pay: 0, of_which_recharged: 100 },
    { job_id: "job-split-4inv", row_offset: 0, slot_index: 1, amount: 2500, send_date: "2025-06-01", days_to_pay: 0, of_which_recharged: 0 },
    { job_id: "job-split-4inv", row_offset: 0, slot_index: 2, amount: 2500, send_date: "2025-07-01", days_to_pay: 0, of_which_recharged: 0 },
    { job_id: "job-split-4inv", row_offset: 0, slot_index: 3, amount: 2500, send_date: "2025-07-15", days_to_pay: 0, of_which_recharged: 50 },
    // Fixed retainer child 1 (has periodRec with vat_applicable="", overrides parent Apr rev with 4000, zero VAT)
    { job_id: "job-ret-parent", row_offset: 1, slot_index: 0, amount: 4000, send_date: "2025-04-15", days_to_pay: 0, of_which_recharged: 0 },
    // Fixed retainer child 2 (NO periodRec -> inherits parent vat_applicable="Yes", covers May)
    { job_id: "job-ret-parent", row_offset: 2, slot_index: 0, amount: 3000, send_date: "2025-05-15", days_to_pay: 0, of_which_recharged: 0 },
  ];

  const expenses = [
    { job_id: "job-ret-parent", row_offset: 1, slot_index: 0, amount: 500, received_date: "2025-04-10", days_to_pay: 0, vat_applicable: "No" },
    { job_id: "job-float", row_offset: 0, slot_index: 0, amount: 333.33, received_date: "2025-09-01", days_to_pay: 0, vat_applicable: "No", raw_cells: ["", 1000 / 3] },
  ];

  const retainerPeriods = [
    { id: "rp-1", job_id: "job-ret-parent", period_index: 0, vat_applicable: "", metadata: { sourceRowOffset: 1 } },
  ];

  const confirmedVectors = computeJobVectors({ jobs, invoices, expenses, retainerPeriods, tenantKeyInfo, tabType: "confirmed" });
  const pipelineVectors = computeJobVectors({
    jobs,
    invoices,
    expenses,
    retainerPeriods,
    tenantKeyInfo,
    tabType: "pipeline",
    asOfDate: "2025-07-10",
  });
  const rollups = computeCalcsRollups({ confirmedVectors, pipelineVectors, tenantKeyInfo, fyCalendar });

  // Apr 2025 (m=0): Job 1 starts May (due to F15 5-day adjust on Apr 28); Job 2 uses child 1 (4000 rev, 500 dir cost, VAT="")
  assert.equal(rollups[0].confirmed_revenue, 4000);
  assert.equal(rollups[0].confirmed_direct_costs, 500);
  assert.equal(rollups[0].confirmed_net_income, 3500);
  assert.equal(rollups[0].confirmed_cash_in, 4000); // child 1 has periodRec.vat="" -> no VAT!

  // May 2025 (m=1): Job 1 split=3000 (dir cost = 2000 * 3000/10000 = 600); Job 2 child 2 (no periodRec -> inherits parent VAT=Yes)
  assert.equal(rollups[1].confirmed_revenue, 6000);
  assert.equal(rollups[1].confirmed_direct_costs, 600);
  assert.equal(rollups[1].confirmed_cash_in, 2500 * 1.2 + 3000 * 1.2);

  // Jun 2025 (m=2): Job 1 split=5000 (dir cost=1000) + Job 2 falls back to parent retainer (3000 rev, 300 dc) because no child covers Jun!
  assert.equal(rollups[2].confirmed_revenue, 8000);
  assert.equal(rollups[2].confirmed_direct_costs, 1300);

  // Jul 2025 (m=3): Job 1 split=2000 + slot 3 & slot 4 invoices (2500 + 2500 incl VAT = 6000 cash in)
  assert.equal(rollups[3].confirmed_revenue, 2000);
  assert.equal(rollups[3].confirmed_cash_in, 6000);

  // Pipeline Gamma shifted from May..Jul -> Aug..Oct (m=4,5,6) via F19="Yes - to next month" relative to 2025-07-10
  assert.equal(rollups[1].pipeline_revenue, 0);
  assert.equal(rollups[4].pipeline_revenue, 1500); // (9000 / 3) * 0.5
  assert.equal(rollups[6].pipeline_revenue, 1500);

  // Full float precision retained (`1000/3` instead of `333.33`) in Sep 2025 (m=5)
  assert.ok(Math.abs(rollups[5].confirmed_direct_costs - 1000 / 3) < 1e-9);
});

test("Recharged expenses recovery & contractor cash schedule replicate R226 and R243", () => {
  const fyCalendar = computeFyCalendar("2025-04-01");
  const tenantKeyInfo = { vat_rate: 0.2 };
  const confirmedJobs = [{ id: "j1", tab_type: "confirmed" }];
  const confirmedInvoices = [
    { job_id: "j1", of_which_recharged: 250, cost_month: "", send_date: "2025-04-15" }, // falls back to send_date (Apr)
    { job_id: "j1", of_which_recharged: 100, cost_month: "[Split] may-25: 40, jun-25: 60", send_date: "2025-04-15" },
  ];
  const { recoveryRow226ByMonth } = computeRechargedExpensesByMonth({ confirmedJobs, confirmedInvoices, fyCalendar });
  assert.equal(recoveryRow226ByMonth[0], -250);
  assert.equal(recoveryRow226ByMonth[1], -40);
  assert.equal(recoveryRow226ByMonth[2], -60);

  const outgoingItems = [
    {
      id: "og-15",
      sheet_row_num: 15,
      name: "Contractor A",
      vat_applicable: "Yes",
      monthly_ym_amounts: { "2025-04": 500, "2025-05": 300, "2025-06": "" },
    },
  ];
  const contractorEntries = [
    // Multi-block in Apr 2025 -> split across May & Jun pay dates w/ 20% VAT & 2dp rounding
    { outgoing_item_id: "og-15", sheet_row_num: 15, period_ym: "2025-04", block_order: 0, external_app_id: "inv-1", amount: 200.004, payment_date: "2025-05-10" },
    { outgoing_item_id: "og-15", sheet_row_num: 15, period_ym: "2025-04", block_order: 1, external_app_id: "inv-2", amount: 300, payment_date: "2025-06-10" },
    // Single-block in May 2025 w/ blank payment_date -> skipped (R3 C123 returns "")
    { outgoing_item_id: "og-15", sheet_row_num: 15, period_ym: "2025-05", block_order: 0, external_app_id: "inv-3", amount: 300, payment_date: "" },
    // Blank cell in Outgoings Jun 2025 -> excluded by ISBLANK gate
    { outgoing_item_id: "og-15", sheet_row_num: 15, period_ym: "2025-06", block_order: 0, external_app_id: "inv-4", amount: 999, payment_date: "2025-06-15" },
  ];

  const { contractorCashByMonth } = computeContractorCashScheduleFromEntries({
    contractorEntries,
    outgoingItems,
    tenantKeyInfo,
    fyCalendar,
  });
  assert.equal(contractorCashByMonth[0], 0);
  assert.equal(contractorCashByMonth[1], 240); // round2(200.004 * 1.2)
  assert.equal(contractorCashByMonth[2], 360); // 300 * 1.2; inv-4 ignored because Outgoings!Jun-25 is blank
});

test("Salaries engine replicates proration, PA taper, EA carry-forward, M0 vs M1+ net pay, and Quarterly HMRC timing", () => {
  const fyCalendar = computeFyCalendar("2025-01-01"); // Non-April FY start (F2=1 -> Quarterly PAYE pays in Jan/Apr/Jul/Oct)
  const taxTbl = {
    eeNicPrimaryThreshold: 1048,
    eeNicUel: 4189,
    eeNicRateMain: 0.08,
    eeNicMaxMain: (4189 - 1048) * 0.08,
    eeNicRateAboveUel: 0.02,
    erNicSecondaryThreshold: 417,
    erNicRateAboveSt: 0.15,
    studentLoanThreshold: 2172,
    studentLoanRate: 0.09,
    pensionMinThreshold: 520,
    pensionMaxThreshold: 4189,
    pensionEeRate: 0.05,
    pensionErRate: 0.03,
    payePersonalAllowance: 1047.5,
    payeBasicLimit: 4189,
    payeBasicRate: 0.2,
    payeBasicTaxMax: (4189 - 1047.5) * 0.2,
    payeHigherLimit: 10428.33,
    payeHigherRate: 0.4,
    payeHigherTaxMax: (10428.33 - 4189) * 0.4,
    payeAdditionalRate: 0.45,
    payeTaperStart: 8333.33,
    payeTaperEnd: 10428.33,
    payeTaperMaxReduction: 1047.5,
    payeTaperRate: 0.5,
  };
  const tenantKeyInfo = {
    fy_start_date: "2025-01-01",
    paye_cycle: "Quarterly",
    employment_allowance_eligible: "Yes",
    employment_allowance_amount: 10500,
    payroll_tax_tables: { "25a": taxTbl, "26a": taxTbl },
  };
  const employees = [
    {
      id: "e1",
      sheet_row_num: 4,
      employee_name: "Alice Director",
      fte_salary: 120000, // Triggers >100k PA taper (10,000/mo)
      fte: 1,
      start_date: "2025-01-01",
      end_date: "",
      delivery_pct: 0.6,
      student_loan_plan: "Yes",
      pension_pct: "Yes",
      monthly_ym_overrides: {
        "2025-02:salary": "=(C4/12)", // Self-row formula eval in M1
      },
      field_formulas: { fte_salary: "=60000*2" },
    },
    {
      id: "e2",
      sheet_row_num: 5,
      employee_name: "Bob Joiner",
      fte_salary: 36000, // 3000/mo -> Apr start on 16th => 15/30 days = 1500
      fte: 1,
      start_date: "2025-04-16",
      end_date: "",
      delivery_pct: 1,
      student_loan_plan: "No",
      pension_pct: "No",
    },
  ];

  const { monthlyRollups } = computeSalariesRollups({
    employees,
    tenantKeyInfo,
    fyCalendar,
    summaryOverrides: { "0:hmrcCash": 500 },
  });

  // M0 (Jan 2025): month1=1 != 4 -> EA available = 0; R74 override = 500; v9.1 M0 R73 deducts student_loan & ee_pension (matches M1+)
  assert.equal(monthlyRollups[0].eaAvailable, 0);
  assert.equal(monthlyRollups[0].eaClaimed, 0);
  assert.equal(monthlyRollups[0].hmrcCash, 500);
  const m0 = monthlyRollups[0];
  assert.ok(Math.abs(m0.netPayCash - (m0.totals.salary - m0.totals.ee_nic - m0.totals.student_loan - m0.totals.ee_pension - m0.totals.paye)) < 1e-9);

  // Verify PA taper activated cleanly on Alice (10,000/mo > 8333.33)
  const expectedTaperTax = (10000 - taxTbl.payeTaperStart) * taxTbl.payeTaperRate * taxTbl.payeHigherRate;
  assert.ok(m0.totals.paye > taxTbl.payeBasicTaxMax + (10000 - taxTbl.payeBasicLimit) * taxTbl.payeHigherRate);
  assert.ok(Math.abs(m0.totals.paye - (taxTbl.payeBasicTaxMax + (10000 - taxTbl.payeBasicLimit) * taxTbl.payeHigherRate + expectedTaperTax)) < 1e-6);

  // M1 (Feb 2025): M1+ R73 subtracts ee_pension & student_loan (not er_pension), quarterly HMRC = 0
  assert.equal(monthlyRollups[1].hmrcCash, 0);
  const m1 = monthlyRollups[1];
  assert.ok(Math.abs(m1.netPayCash - (m1.totals.salary - m1.totals.ee_nic - m1.totals.student_loan - m1.totals.ee_pension - m1.totals.paye)) < 1e-9);

  // M3 (Apr 2025): Bob prorated 15/30 * 3000 = 1500 -> total salary = 11500; EA resets to 10500; Quarterly PAYE pays sum(M0..M2)
  assert.equal(monthlyRollups[3].totals.salary, 11500);
  assert.equal(monthlyRollups[3].eaAnnualReset, 10500);
  assert.equal(monthlyRollups[3].eaAvailable, 10500);
  assert.equal(monthlyRollups[3].erNicPayable, 0); // EA covers 100% of ER NIC
  assert.ok(
    Math.abs(
      monthlyRollups[3].hmrcCash -
      (monthlyRollups[0].hmrcPayable + monthlyRollups[1].hmrcPayable + monthlyRollups[2].hmrcPayable)
    ) < 1e-9
  );
  // EA carries forward into May 2025 (M4)
  assert.ok(Math.abs(monthlyRollups[4].eaAvailable - monthlyRollups[3].eaRemaining) < 1e-9);
});

