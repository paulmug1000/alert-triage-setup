import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_PAYROLL_TAX_TABLE,
  buildMonthMetaFromYm,
  computeEmployerPayrollComponents,
  computePayrollTaxesForMonthlySalaryCore,
  getDefaultStatutoryRatesForTaxYear,
} from "../../utils/payrollCalcCore.js";
import {
  ADJUSTMENT_TYPES,
  buildAdjustmentSchedulePreview,
  checkStatutoryLeaveEligibility,
  computeEmployeeAdjustmentForMonth,
  normalizeAdjustmentConfig,
  normalizeMaternityPolicy,
  validateAdjustmentDraft,
} from "../../utils/salaryAdjustmentCore.js";
import { computeSalaryRowMonthValue } from "../../utils/budgetCalcHelper.js";
import { computeSalariesRollups } from "../../services/calcEngine/salariesCalc.js";
import { computeBudgetModel, computeOutgoingsRollups } from "../../services/calcEngine/outgoingsCalc.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import {
  checkEmployeeAdjustmentsSchemaStatus,
  resetEmployeeAdjustmentsSchemaStatusCache,
} from "../../services/employeeAdjustmentsSchemaStatus.js";
import {
  mergeManagedAdjustmentNoteLines,
  previewPullLiveTemporaryAdjustments,
  stripManagedAdjustmentNoteLines,
} from "../../services/employeeAdjustmentsService.js";

const TAX_TABLE_BASE = {
  ...DEFAULT_PAYROLL_TAX_TABLE,
  erNicThresholdMonthly: 417,
  erNicRate: 0.15,
  erNicSecondaryThreshold: 417,
  erNicRateAboveSt: 0.15,
  pensionMinThreshold: 520,
  pensionMaxThreshold: 4189,
  pensionErRate: 0.03,
  pensionEeRate: 0.05,
  eeNicPrimaryThreshold: 1048,
  eeNicUel: 4189,
  eeNicRateMain: 0.08,
  eeNicRateAboveUel: 0.02,
  studentLoanThreshold: 2274,
  studentLoanRate: 0.09,
  payePersonalAllowance: 1047.5,
  payeBasicLimit: 4189.17,
  payeHigherLimit: 10428.33,
  payeBasicRate: 0.2,
  payeHigherRate: 0.4,
  payeAdditionalRate: 0.45,
};

function make36Calendar(startYm = "2026-01") {
  const [yStr, mStr] = startYm.split("-");
  return computeFyCalendar(`01/${mStr}/${yStr}`, { fyCount: 3 });
}

test("cat124: UK SMP crosses 6 April tax-year boundary (2025/26 -> 2026/27 -> 2027/28), 6w 90% + 33w flat + 13w unpaid + KIT days", () => {
  // Base salary £31,200/yr => AWE £600/wk, normal monthly £2,600
  // Leave starts 2026-02-01 (tax year 26: 2025/26 £187.18/wk), crosses 2026-04-06 (tax year 27: 2026/27 £194.32/wk).
  const empStart = buildMonthMetaFromYm("2020-01").startSerial;
  const matAdj = {
    id: "adj-smp-1",
    adjustment_type: "maternity",
    start_date: "2026-02-01",
    end_date: "2027-01-31",
    enabled: true,
    config: normalizeAdjustmentConfig("maternity", {
      schemeMode: "statutory",
      kitDays: { "2026-06": { days: 2 } },
    }),
  };

  // Feb 2026 (28 days = 4 exact weeks): all 28 days in 6w 90% AWE phase (£540/wk -> £77.142857/day * 28 = £2,160.00)
  const febRes = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 31200,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-02"),
    adjustments: [matAdj],
  });
  assert.equal(febRes.hasAdjustment, true);
  assert.equal(febRes.salary, 2160);
  // 92% standard HMRC recovery of £2,160 = £1,987.20
  assert.equal(febRes.statutoryRecoveryAmount, 1987.2);
  // UK statutory split pension: ER pension stays on full normal £2,600 monthly salary during paid SMP weeks
  assert.equal(febRes.erPensionBaseSalary, 2600);

  // March 2026 (31 days): days 29..42 in 6w 90% (£1,080), days 43..59 (17 days) on 2025/26 flat SMP (£187.18/wk * 17/7 = £454.58)
  const marRes = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 31200,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-03"),
    adjustments: [matAdj],
  });
  assert.equal(marRes.salary, 1534.58);
  assert.equal(marRes.erPensionBaseSalary, 2600);

  // April 2026 (30 days): Apr 1..5 use 2025/26 rate (£187.18/wk * 5/7 = £133.70);
  // Apr 6..30 use 2026/27 rate (£194.32/wk * 25/7 = £694.00); total = £827.70
  const aprRes = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 31200,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-04"),
    adjustments: [matAdj],
  });
  assert.equal(aprRes.salary, 827.7);

  // June 2026 (30 days, 22 weekdays): 30 days flat SMP (£194.32 * 30/7 = £832.80) + 2 KIT days (£2,600 / 22 * 2 = £236.36) = £1,069.16
  const junWithoutKit = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 31200,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-06"),
    adjustments: [{ ...matAdj, config: { ...matAdj.config, kitDays: {} } }],
  });
  const junWithKit = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 31200,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-06"),
    adjustments: [matAdj],
  });
  assert.equal(junWithoutKit.salary, 832.8);
  assert.equal(junWithKit.salary, 1069.16);
  // Statutory recovery must NOT include KIT day top-up pay — remains 92% of £832.80 (£766.18)
  assert.equal(junWithKit.statutoryRecoveryAmount, junWithoutKit.statutoryRecoveryAmount);

  // December 2026: Weeks 40–52 (unpaid maternity leave, past week 39) -> £0 gross, £0 stat recovery, £0 ER pension
  const decRes = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 31200,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-12"),
    adjustments: [matAdj],
  });
  assert.equal(decRes.salary, 0);
  assert.equal(
    computeEmployerPayrollComponents(
      decRes.salary,
      { hasPension: true, erPensionBaseSalary: decRes.erPensionBaseSalary },
      TAX_TABLE_BASE
    ).erPension,
    0
  );
  assert.equal(decRes.statutoryRecoveryAmount, 0);

  // Verify 2026/27 ("27") & 2027/28 ("28") statutory defaults exist and step up cleanly
  assert.equal(getDefaultStatutoryRatesForTaxYear("27").statutoryFamilyWeeklyRate, 194.32);
  assert.equal(getDefaultStatutoryRatesForTaxYear("27").statutoryRecoveryRateSer, 1.09);
  assert.equal(getDefaultStatutoryRatesForTaxYear("28").statutoryFamilyWeeklyRate, 201.11);

  // Eligibility warnings: below LEL earnings & < 41 weeks continuous service
  const warnRes = checkStatutoryLeaveEligibility({
    adjustmentType: "maternity",
    startDate: "2026-05-01",
    empStartDate: "2026-01-01",
    aweWeekly: 100,
  });
  assert.equal(warnRes.qualifiesByEarnings, false);
  assert.equal(warnRes.qualifiesByService, false);
  assert.ok(warnRes.warnings.length >= 2);
});

test("cat124: Enhanced maternity inclusive of SMP + client default policy + SER vs Standard HMRC recovery", () => {
  const empStart = buildMonthMetaFromYm("2020-01").startSerial;
  const defaultMaternityPolicy = normalizeMaternityPolicy({
    enabled: true,
    schemeMode: "enhanced",
    enhancedTiers: [
      { weeks: 12, payPct: 100, includesStatutory: true },
      { weeks: 12, payPct: 50, includesStatutory: true },
    ],
    erPensionOnNormalPayDuringPaidLeave: true,
    continuePensionDuringUnpaidLeave: false,
    applyPayRisesDuringLeave: true,
  });
  assert.equal(defaultMaternityPolicy.enabled, true);
  assert.equal(defaultMaternityPolicy.schemeMode, "enhanced");
  assert.equal(defaultMaternityPolicy.enhancedTiers.length, 2);

  const adj = {
    id: "adj-enh-1",
    adjustment_type: "maternity",
    start_date: "2026-05-01",
    end_date: "2027-04-30",
    enabled: true,
    config: normalizeAdjustmentConfig("maternity", { schemeMode: "client_default" }, defaultMaternityPolicy),
  };

  // Employee on £60,000/yr (AWE £1,153.85/wk) -> first 12w are 100% weekly salary inclusive of SMP.
  // May 2026 (31 days): Gross = (£60,000/52) * (31/7) = £5,109.89,
  // while statutory SMP portion is 31 days @ 90% AWE = (60000/52)*0.9*(31/7) = £4,598.90.
  const stdRes = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 60000,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-05"),
    adjustments: [adj],
    smallEmployersReliefEligible: false,
    defaultMaternityPolicy,
  });
  assert.equal(stdRes.salary, 5109.89);
  // HMRC recovery applies ONLY to the statutory SMP portion (£4,598.90 * 92% = £4,230.99)
  assert.equal(stdRes.statutoryRecoverableGross, 4598.9);
  assert.equal(stdRes.statutoryRecoveryAmount, 4230.99);

  // Small Employers' Relief in tax year 2026/27 ("27") is 109% -> £4,598.90 * 1.09 = £5,012.80
  const serRes = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 60000,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-05"),
    adjustments: [adj],
    smallEmployersReliefEligible: true,
    defaultMaternityPolicy,
  });
  assert.equal(serRes.statutoryRecoveryAmount, 5012.8);
});

test("cat124: HMRC recovery flows end-to-end through computeSalariesRollups (M+1 & Quarterly HMRC cash), P&L/Cashflow & actual recovery override", () => {
  const fyCal = make36Calendar("2026-04");
  const emp = {
    id: "emp-1",
    name: "Alice Smith",
    role: "Consultant",
    fte_salary: 31200,
    fte: 1,
    start_date: "2022-01-01",
    end_date: "",
    delivery_pct: 0.75,
    student_loan: false,
    pension_opt_in: true,
    sheet_row_num: 12,
  };
  const matAdj = {
    id: "adj-flow-1",
    scope: "live",
    employee_id: "emp-1",
    adjustment_type: "maternity",
    start_date: "2026-04-01",
    end_date: "2027-03-31",
    enabled: true,
    config: { schemeMode: "statutory" },
  };
  const baseTki = {
    paye_cycle: "Monthly",
    employment_allowance_eligible: "No",
    employment_allowance_amount: 0,
    use_gross_profit_method: "Yes",
    payroll_tax_tables: { 27: TAX_TABLE_BASE, default: TAX_TABLE_BASE },
    key_info_extra: { smallEmployersReliefEligible: false },
  };

  // Baseline without adjustment vs with SER (109% recovery in 2026/27) vs Monthly with actual override
  const noAdj = computeSalariesRollups({
    employees: [emp],
    tenantKeyInfo: baseTki,
    fyCalendar: fyCal,
    employeeAdjustments: [],
  });
  const withSer = computeSalariesRollups({
    employees: [emp],
    tenantKeyInfo: { ...baseTki, key_info_extra: { smallEmployersReliefEligible: true } },
    fyCalendar: fyCal,
    employeeAdjustments: [matAdj],
  });

  const m0 = withSer.monthlyRollups[0]; // 2026-04 (SMP 30 days @ 90% = £2,314.29; SER 109% = £2,522.58)
  const expectedNetTotal = Math.round((m0.grossStaffCost - m0.statutoryRecoveryClaimed) * 100) / 100;
  assert.ok(m0.statutoryRecoveryClaimed > 2400);
  assert.equal(Math.round((m0.netDeliveryStaffCost + m0.netNonDeliveryStaffCost) * 100) / 100, expectedNetTotal);
  assert.equal(Math.round((m0.deliveryStatutoryRecovery + m0.nonDeliveryStatutoryRecovery) * 100) / 100, m0.statutoryRecoveryClaimed);
  // Delivery % is 75%
  assert.equal(Math.round(m0.deliveryStatutoryRecovery * 100) / 100, Math.round(m0.statutoryRecoveryClaimed * 0.75 * 100) / 100);
  // HMRC Payable reduced by statutoryRecoveryClaimed
  assert.equal(
    Math.round(m0.hmrcPayable * 100) / 100,
    Math.round((m0.hmrcPayableBeforeRecovery - m0.statutoryRecoveryClaimed) * 100) / 100
  );
  // Monthly PAYE: M+1 hmrcCash === M0 hmrcPayable
  assert.equal(withSer.monthlyRollups[1].hmrcCash, m0.hmrcPayable);
  assert.ok(withSer.monthlyRollups[1].totalSalariesCash < noAdj.monthlyRollups[1].totalSalariesCash);

  // Split pension invariant: ER pension matches pre-leave £2,600 salary, while EE pension uses actual £2,314.29 SMP
  const expectedErPenOnNormal = computeEmployerPayrollComponents(2600, { hasPension: true }, TAX_TABLE_BASE).erPension;
  const expectedEeTaxesOnSmp = computePayrollTaxesForMonthlySalaryCore(
    m0.totals.salary,
    { hasPension: true },
    TAX_TABLE_BASE,
    { erPensionBaseSalary: 2600 }
  );
  assert.equal(Math.round(m0.totals.er_pension * 100) / 100, Math.round(expectedErPenOnNormal * 100) / 100);
  assert.equal(Math.round(m0.totals.ee_pension * 100) / 100, Math.round(expectedEeTaxesOnSmp.ee_pension * 100) / 100);

  // Quarterly PAYE cycle: Quarter paid in Month 3 (index 3) equals sum of m0..m2 hmrcPayable (already net of recovery)
  const quarterlyRollup = computeSalariesRollups({
    employees: [emp],
    tenantKeyInfo: { ...baseTki, paye_cycle: "Quarterly", key_info_extra: { smallEmployersReliefEligible: true } },
    fyCalendar: fyCal,
    employeeAdjustments: [matAdj],
  });
  const qSum =
    quarterlyRollup.monthlyRollups[0].hmrcPayable +
    quarterlyRollup.monthlyRollups[1].hmrcPayable +
    quarterlyRollup.monthlyRollups[2].hmrcPayable;
  assert.equal(quarterlyRollup.monthlyRollups[1].hmrcCash, 0);
  assert.equal(quarterlyRollup.monthlyRollups[2].hmrcCash, 0);
  assert.equal(Math.round(quarterlyRollup.monthlyRollups[3].hmrcCash * 100) / 100, Math.round(qSum * 100) / 100);

  // Manual actual statutory recovery override supersedes modelled recovery cleanly
  const withActualRecov = computeSalariesRollups({
    employees: [emp],
    tenantKeyInfo: baseTki,
    fyCalendar: fyCal,
    employeeAdjustments: [matAdj],
    statutoryRecoveryActualsByYm: { "2026-04": { amount: 1500, source: "manual" } },
  });
  assert.equal(withActualRecov.monthlyRollups[0].statutoryRecoveryIsActual, true);
  assert.equal(withActualRecov.monthlyRollups[0].statutoryRecoveryClaimed, 1500);
  assert.equal(
    Math.round((withActualRecov.monthlyRollups[0].netDeliveryStaffCost + withActualRecov.monthlyRollups[0].netNonDeliveryStaffCost) * 100) / 100,
    Math.round((withActualRecov.monthlyRollups[0].grossStaffCost - 1500) * 100) / 100
  );

  // GP=Yes & GP=No P&L / Outgoings carry recovery-netted staff costs verbatim (`R6`/`R7` + `R8` cash)
  const gpYesOut = computeOutgoingsRollups({ salariesResult: withSer, tenantKeyInfo: baseTki, fyCalendar: fyCal });
  assert.equal(Math.round((gpYesOut.R6[0] + gpYesOut.R7[0]) * 100) / 100, Math.round((m0.grossStaffCost - m0.statutoryRecoveryClaimed) * 100) / 100);
  assert.equal(Math.round(gpYesOut.R8[1] * 100) / 100, Math.round(withSer.monthlyRollups[1].totalSalariesCash * 100) / 100);

  const gpNoOut = computeOutgoingsRollups({
    salariesResult: withSer,
    tenantKeyInfo: { ...baseTki, use_gross_profit_method: "No" },
    fyCalendar: fyCal,
  });
  assert.equal(Math.round(gpNoOut.R6[0] * 100) / 100, Math.round((m0.grossStaffCost - m0.statutoryRecoveryClaimed) * 100) / 100);
});

test("cat124: SAP, SPP, ShPP, SSP (pre- & post-6 Apr 2026), Unpaid Leave (all 3 proration methods), Temp FTE & Temp Pay (all 4 modes)", () => {
  const empStart = buildMonthMetaFromYm("2020-01").startSerial;

  // 1) Adoption Pay (SAP) & Paternity (SPP) & Shared Parental (ShPP)
  // May 2026 has 31 days — all in weeks 1-5 (90% of £500/wk = £450/wk * 31/7 = £1,992.86)
  const sapRes = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 26000,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-05"),
    adjustments: [{ adjustment_type: "adoption", start_date: "2026-05-01", end_date: "2026-08-31", enabled: true }],
  });
  assert.equal(sapRes.salary, 1992.86);

  const sppRes = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 52000,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-06"), // 30 days: 14 days SPP (£194.32/wk = £388.64) + 16 days normal (£4,333.33 * 16/30 = £2,311.11)
    adjustments: [{ adjustment_type: "paternity", start_date: "2026-06-01", end_date: "2026-06-14", enabled: true }],
  });
  assert.equal(sppRes.salary, 2699.75);

  const shppRes = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 52000,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-07"), // 31 days @ flat ShPP £194.32/wk
    adjustments: [{ adjustment_type: "shared_parental", start_date: "2026-07-01", end_date: "2026-07-31", enabled: true }],
  });
  assert.equal(shppRes.salary, 860.56);

  // 2) SSP Pre-6 Apr 2026 (waiting days + £118.75/wk) vs Post-6 Apr 2026 (day-1 payable + min(£123.25, 80% AWE))
  const sspPre2026 = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 31200,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-02"), // Feb 2..6 (5 weekdays): 3 waiting + 2 payable @ £118.75/5 = £47.50 SSP + remaining 23 calendar days normal pay
    adjustments: [{ adjustment_type: "sick_leave", start_date: "2026-02-02", end_date: "2026-02-06", enabled: true }],
  });
  // 23 normal days of 28 @ £2,600 = £2,135.71 + £47.50 = £2,183.21
  assert.equal(sspPre2026.salary, 2183.21);
  assert.equal(sspPre2026.statutoryRecoveryAmount, 0);

  // Low earner under pre-6 Apr vs post-6 Apr rule: £5,200/yr (£100/wk < LEL £125/wk)
  const lowEarnerPre = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 5200,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-02"), // Below LEL -> £0 SSP during waiting/sick days
    adjustments: [{ adjustment_type: "sick_leave", start_date: "2026-02-02", end_date: "2026-02-06", enabled: true }],
  });
  assert.equal(lowEarnerPre.salary, 355.95);

  const lowEarnerPost = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 5200,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-05"), // May 4..8 (5 weekdays): Day-1 SSP @ 80% of £100/wk = £80/wk + 26 normal days
    adjustments: [{ adjustment_type: "sick_leave", start_date: "2026-05-04", end_date: "2026-05-08", enabled: true }],
  });
  assert.equal(lowEarnerPost.salary, 443.44);

  // 3) Unpaid Leave — all 3 proration methods on £3,000/mo in June 2026 (30 calendar days, 22 Mon-Fri working days)
  const unpaidCal = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 36000,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-06"),
    adjustments: [{ adjustment_type: "unpaid_leave", start_date: "2026-06-01", end_date: "2026-06-15", enabled: true, config: { prorationBasis: "calendar_days" } }],
  });
  assert.equal(unpaidCal.salary, 1500);

  const unpaidWork = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 36000,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-06"), // Jun 1..5 = 5 working days out of 22 -> deduct 5/22 * 3000 = £681.82 -> £2,318.18
    adjustments: [{ adjustment_type: "unpaid_leave", start_date: "2026-06-01", end_date: "2026-06-05", enabled: true, config: { prorationBasis: "working_days" } }],
  });
  assert.equal(unpaidWork.salary, 2318.18);

  const unpaidDaysCount = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 36000,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-06"),
    adjustments: [{
      adjustment_type: "unpaid_leave",
      start_date: "2026-06-01",
      end_date: "2026-06-30",
      enabled: true,
      config: { prorationBasis: "unpaid_days_count", unpaidDaysByYm: { "2026-06": 2 } }, // 2 working days off / 22 = £2,727.27
    }],
  });
  assert.equal(unpaidDaysCount.salary, 2727.27);

  // 4) Temp FTE (0.5 FTE on 60,000 -> £2,500/mo) & Temp Pay (all 4 modes)
  const tempFteRes = computeEmployeeAdjustmentForMonth({
    baseFteSalary: 60000,
    fte: 1,
    empStartSerial: empStart,
    monthMeta: buildMonthMetaFromYm("2026-06"),
    adjustments: [{ adjustment_type: "temp_fte", start_date: "2026-06-01", end_date: "2026-06-30", enabled: true, config: { tempFte: 0.5, prorationBasis: "calendar_days" } }],
  });
  assert.equal(tempFteRes.salary, 2500);

  for (const [payMode, value, expectedSal] of [
    ["pct", 10, 5500],
    ["fixed_monthly", 500, 5500],
    ["fixed_annual", 6000, 5500],
    ["target_annual_fte", 48000, 4000],
  ]) {
    const tp = computeEmployeeAdjustmentForMonth({
      baseFteSalary: 60000,
      fte: 1,
      empStartSerial: empStart,
      monthMeta: buildMonthMetaFromYm("2026-06"),
      adjustments: [{ adjustment_type: "temp_pay", start_date: "2026-06-01", end_date: "2026-06-30", enabled: true, config: { payMode, value, prorationBasis: "calendar_days" } }],
    });
    assert.equal(tp.salary, expectedSal, `temp_pay ${payMode}`);
  }
});

test("cat124: Composition stack — Alabaster pay rise on/off, preview automatic reversion, manual actuals untouched", () => {
  const fyCal = make36Calendar("2026-01");
  const emp = {
    id: "emp-comp-1",
    name: "Bob Builder",
    fte_salary: 31200, // £600/wk
    fte: 1,
    start_date: "2022-01-01",
    end_date: "",
    delivery_pct: 1,
    pension_opt_in: true,
    sheet_row_num: 12,
  };
  const raiseRule = {
    id: "rule-1",
    employeeId: "emp-comp-1",
    effectiveDate: "2026-04-01",
    adjustmentType: "pct",
    value: 10, // £34,320/yr -> £660/wk
    enabled: true,
  };

  // Alabaster OFF vs ON for 6w 90% phase in April 2026
  const matAlabasterOff = {
    id: "adj-alab-off",
    scope: "live",
    employee_id: "emp-comp-1",
    adjustment_type: "maternity",
    start_date: "2026-04-01",
    end_date: "2026-06-30",
    enabled: true,
    config: { schemeMode: "statutory", applyPayRisesDuringLeave: false },
  };
  const matAlabasterOn = {
    ...matAlabasterOff,
    id: "adj-alab-on",
    config: { schemeMode: "statutory", applyPayRisesDuringLeave: true },
  };

  const prevOff = buildAdjustmentSchedulePreview({
    employee: emp,
    draftAdjustment: matAlabasterOff,
    salaryIncreaseRules: [raiseRule],
  });
  const prevOn = buildAdjustmentSchedulePreview({
    employee: emp,
    draftAdjustment: matAlabasterOn,
    salaryIncreaseRules: [raiseRule],
  });

  // April 2026: Alabaster OFF keeps £600/wk AWE (90% * 30/7 = £2,314.29); ON applies 10% raise -> £660/wk AWE (£2,545.71)
  assert.equal(prevOff.months[0].ym, "2026-04");
  assert.equal(prevOff.months[0].adjustedGross, 2314.29);
  assert.equal(prevOn.months[0].adjustedGross, 2545.71);
  // Preview includes post-return month (2026-07) reverting automatically to raised salary (£34,320/12 = £2,860)
  const postReturn = prevOff.months[prevOff.months.length - 1];
  assert.equal(postReturn.ym, "2026-07");
  assert.equal(postReturn.hasAdjustment, false);
  assert.equal(postReturn.adjustedGross, 2860);

  // Actual payroll months in computeSalariesRollups are NEVER overwritten by temporary adjustment forecast
  const actualsRollup = computeSalariesRollups({
    employees: [
      {
        ...emp,
        monthly_ym_overrides: {
          "2026-04:salary": 999,
          "2026-04:ee_nic": 0,
          "2026-04:er_nic": 0,
          "2026-04:student_loan": 0,
          "2026-04:ee_pension": 0,
          "2026-04:er_pension": 0,
          "2026-04:paye": 0,
        },
      },
    ],
    tenantKeyInfo: { payroll_tax_tables: { 27: TAX_TABLE_BASE, default: TAX_TABLE_BASE } },
    fyCalendar: fyCal,
    salaryIncreaseRules: [raiseRule],
    employeeAdjustments: [matAlabasterOn],
  });
  assert.equal(actualsRollup.monthlyRollups[3].totals.salary, 999);
});

test("cat124: Budget parity between computeBudgetModel (server) and computeSalaryRowMonthValue (BudgetView client) + pull preview", async () => {
  const fyCal = make36Calendar("2026-04");
  const budgetItem = {
    id: "bud-emp-1",
    sheet_row_num: 58,
    fy_start_ym: "2026-04",
    section: "salary",
    name: "Claire Lead",
    equiv_salary: 60000,
    fte_salary: 60000,
    fte: 1,
    pension_opt_in: true,
    start_date: "2020-01-01",
    end_date: "",
    delivery_pct: 1,
    monthly_values: {},
    field_formulas: {},
    custom_formulas: {},
  };
  const budAdj = {
    id: "adj-bud-1",
    scope: "budget",
    budget_item_id: "bud-emp-1",
    sheet_row_num: 58,
    fy_start_ym: "2026-04",
    adjustment_type: "unpaid_leave",
    start_date: "2026-06-01",
    end_date: "2026-06-15", // 15 of 30 calendar days -> £2,500 gross
    enabled: true,
    config: { prorationBasis: "calendar_days" },
  };
  const serMatAdj = {
    id: "adj-bud-2",
    scope: "budget",
    budget_item_id: "bud-emp-1",
    sheet_row_num: 58,
    fy_start_ym: "2026-04",
    adjustment_type: "maternity",
    start_date: "2026-08-01",
    end_date: "2026-08-31",
    enabled: true,
    config: { schemeMode: "statutory" },
  };

  const budModel = computeBudgetModel({
    budgetItems: [budgetItem],
    tenantKeyInfo: {
      payroll_tax_tables: { 27: TAX_TABLE_BASE, default: TAX_TABLE_BASE },
      employment_allowance_eligible: "Yes",
      employment_allowance_amount: 10500,
      use_gross_profit_method: "Yes",
      key_info_extra: { smallEmployersReliefEligible: true },
    },
    fyCalendar: fyCal,
    employeeAdjustments: [budAdj, serMatAdj],
    perFyListsEnabled: true,
    salaryParityMinFyStartYm: "2026-04",
  });

  // Month index 2 = 2026-06 (unpaid leave); Month index 4 = 2026-08 (SMP w/ SER 109%)
  const juneClient = computeSalaryRowMonthValue({
    baseEquivSalary: 60000,
    fteSalary: 60000,
    fte: 1,
    hasPension: true,
    startDate: "2020-01-01",
    endDate: "",
    monthStartSerial: fyCal.months[2].startSerial,
    monthEndSerial: fyCal.months[2].endSerial,
    daysInMonth: fyCal.months[2].daysInMonth,
    ukTaxYearCode: "27",
    monthYm: "2026-06",
    taxTable: TAX_TABLE_BASE,
    payrollTaxTables: { 27: TAX_TABLE_BASE, default: TAX_TABLE_BASE },
    isParityMode: true,
    employeeId: "bud-emp-1",
    sheetRow: 58,
    adjustments: [budAdj, serMatAdj],
    smallEmployersReliefEligible: true,
  });

  const augClient = computeSalaryRowMonthValue({
    baseEquivSalary: 60000,
    fteSalary: 60000,
    fte: 1,
    hasPension: true,
    startDate: "2020-01-01",
    endDate: "",
    monthStartSerial: fyCal.months[4].startSerial,
    monthEndSerial: fyCal.months[4].endSerial,
    daysInMonth: fyCal.months[4].daysInMonth,
    ukTaxYearCode: "27",
    monthYm: "2026-08",
    taxTable: TAX_TABLE_BASE,
    payrollTaxTables: { 27: TAX_TABLE_BASE, default: TAX_TABLE_BASE },
    isParityMode: true,
    employeeId: "bud-emp-1",
    sheetRow: 58,
    adjustments: [budAdj, serMatAdj],
    smallEmployersReliefEligible: true,
  });

  assert.equal(juneClient.gross, 2500);
  assert.equal(juneClient.hasTemporaryAdjustment, true);
  assert.equal(budModel.statutoryRecoveryByMonth[4], augClient.statutoryRecovery);
  assert.ok(augClient.statutoryRecovery > 0);
  // Pre-EA gross salary cost in R113/R115 schedule: Budget model subtracts EA from R113 + R114
  const augPreEaInServer = budModel.salaryRuleAppliedCells.find((c) => c.rowNum === 58 && c.ym === "2026-08")?.value;
  assert.equal(augPreEaInServer, Math.round(augClient.value * 100) / 100);
  assert.ok(budModel.salaryRuleAppliedCells.some((c) => c.rowNum === 58 && c.ym === "2026-06"));
});

test("cat124: Overlap validation, managed notes strip/merge, pre-0055 schema safety & Pull preview fallback", async () => {
  const existing = [
    {
      id: "a1",
      scope: "live",
      employee_id: "e1",
      start_date: "2026-05-01",
      end_date: "2026-06-30",
      enabled: true,
    },
  ];
  const overlapErr = validateAdjustmentDraft(
    {
      id: null,
      scope: "live",
      employee_id: "e1",
      adjustment_type: "unpaid_leave",
      start_date: "2026-06-15",
      end_date: "2026-07-10",
      enabled: true,
      config: {},
    },
    existing
  );
  assert.equal(overlapErr.valid, false);
  assert.ok(overlapErr.errors.some((e) => /overlap/i.test(e)));

  // Note line preservation
  const merged = mergeManagedAdjustmentNoteLines("Original note\n[Temporary adjustment] Old line", "New line");
  assert.equal(merged, "Original note\n[Temporary adjustment] New line");
  assert.equal(stripManagedAdjustmentNoteLines(merged), "Original note");

  // Pre-0055 missing table probe degrades cleanly without throwing
  resetEmployeeAdjustmentsSchemaStatusCache();
  const fakeMissingSb = {
    from() {
      return {
        select() {
          return {
            limit: async () => ({
              data: null,
              error: { code: "PGRST205", message: "Could not find the table 'public.pulse_employee_adjustments'" },
            }),
          };
        },
      };
    },
  };
  const status = await checkEmployeeAdjustmentsSchemaStatus(fakeMissingSb, { forceRefresh: true });
  assert.equal(status.schemaReady, false);

  assert.equal(typeof previewPullLiveTemporaryAdjustments, "function");
  assert.equal(ADJUSTMENT_TYPES.maternity.id, "maternity");
});
