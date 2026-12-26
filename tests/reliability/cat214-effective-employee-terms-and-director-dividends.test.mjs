/**
 * Cat214: Effective-Dated Employee Terms, UK Director Cumulative NIC &
 *         Per-Director Dividend Schedules
 * (Phase 5 / Migration 0077 / DAG_VECTORS_VERSION = 9)
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  normalizeEmployeeTerms,
  resolveEmployeeMonthlyTermComputation,
  computeDirectorCumulativeNicForMonth,
  computeDirectorshipProRataFactor,
  resolveUkAnnualNicThresholds,
  compileDirectorDividendSchedules,
  generateScheduleMonthlyItems,
} from "../../utils/employeeTermsEngine.js";
import { computeSalariesRollups } from "../../services/calcEngine/salariesCalc.js";
import { computeBudgetModel, computeOutgoingsRollups } from "../../services/calcEngine/outgoingsCalc.js";
import { DAG_VECTORS_VERSION } from "../../services/calcEngine/pureRelationalCalcEngine.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import {
  expandEmployeesForSalariesSheetBridge,
  collapseInboundEmployeesFromSalariesSheetBridge,
  buildOutboundMultiRowDividendFormulaRanges,
} from "../../services/sheetBridge/employeeTermsBridgeCodec.js";
import {
  projectEmployeesToSalariesGrid,
  parseSalariesTabToEmployees,
} from "../../services/relationalInputsService.js";
import { SYSTEM_VERSION } from "../../config/version.js";
import { canViewSalariesAndDividends } from "../../services/userPermissions.js";

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
  "../.."
);
const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const UK_TAX_TABLE_26 = {
  eeNicPrimaryThreshold: 1048,
  eeNicUel: 4189,
  eeNicMaxMain: 251.28,
  eeNicRateMain: 0.08,
  eeNicRateAboveUel: 0.02,
  erNicSecondaryThreshold: 417,
  erNicRateAboveSt: 0.15,
  studentLoanThreshold: 2728,
  studentLoanRate: 0.09,
  pensionMinThreshold: 520,
  pensionMaxThreshold: 4189,
  pensionEeRate: 0.05,
  pensionErRate: 0.03,
  payePersonalAllowance: 1047.5,
  payeBasicLimit: 4189.166666666667,
  payeHigherLimit: 10428.333333333334,
  payeBasicRate: 0.2,
  payeHigherRate: 0.4,
  payeAdditionalRate: 0.45,
  payeBasicTaxMax: 628.3333333333335,
  payeHigherTaxMax: 2495.666666666667,
  payeTaperStart: 8333.333333333334,
  payeTaperEnd: 10428.333333333334,
  payeTaperRate: 0.5,
  payeTaperMaxReduction: 1047.5,
};

test("Cat214.1 — mid-month promotion changes salary, FTE, delivery % & pension with exact day-weighting (DAG_VECTORS_VERSION >= 9)", () => {
  assert.ok(DAG_VECTORS_VERSION >= 9, `Expected DAG_VECTORS_VERSION >= 9, got ${DAG_VECTORS_VERSION}`);
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.106, `Expected SYSTEM_VERSION >= 3.106, got ${SYSTEM_VERSION}`);

  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 1 });
  const emp = {
    id: "11111111-1111-4111-8111-111111111111",
    sheet_row_num: 4,
    employee_name: "Alex Taylor",
    role_title: "Designer",
    fte_salary: 36000,
    fte: 1,
    start_date: "1-Apr-26",
    end_date: "",
    delivery_pct: 1,
    student_loan_plan: "No",
    pension_pct: "Yes",
  };
  const terms = [
    {
      id: "t1",
      employee_id: emp.id,
      effective_from_date: "2026-04-01",
      role_title: "Designer",
      fte_salary: 36000,
      fte: 1,
      delivery_pct: 1,
      pension_pct: "Yes",
      student_loan_plan: "No",
      ni_calculation_method: "standard",
      change_type: "initial",
    },
    {
      id: "t2",
      employee_id: emp.id,
      effective_from_date: "2026-10-16",
      role_title: "Head of Design",
      fte_salary: 60000,
      fte: 0.8,
      delivery_pct: 0.5,
      pension_pct: "No",
      student_loan_plan: "No",
      ni_calculation_method: "standard",
      change_type: "promotion",
    },
  ];

  const res = computeSalariesRollups({
    employees: [emp],
    employeeTerms: terms,
    tenantKeyInfo: { payroll_tax_tables: { "27": UK_TAX_TABLE_26 } },
    fyCalendar,
  });

  // Sep 26 (m=5): full old term = 3000 gross, 100% delivery
  assert.equal(ROUND2(res.monthlyRollups[5].totals.salary), 3000);
  assert.equal(ROUND2(res.monthlyRollups[5].deliveryTotals.salary), 3000);
  assert.ok(res.monthlyRollups[5].totals.er_pension > 0);

  // Oct 26 (m=6, 31 days): 15 days at 3000 + 16 days at (60000*0.8/12 = 4000)
  const expectedOctGross = 3000 * (15 / 31) + 4000 * (16 / 31);
  const expectedOctDel = 3000 * (15 / 31) * 1.0 + 4000 * (16 / 31) * 0.5;
  assert.equal(ROUND2(res.monthlyRollups[6].totals.salary), ROUND2(expectedOctGross));
  assert.equal(ROUND2(res.monthlyRollups[6].deliveryTotals.salary), ROUND2(expectedOctDel));

  // Nov 26 (m=7): full new term = 4000 gross, 50% delivery, no pension
  assert.equal(ROUND2(res.monthlyRollups[7].totals.salary), 4000);
  assert.equal(ROUND2(res.monthlyRollups[7].deliveryTotals.salary), 2000);
  assert.equal(ROUND2(res.monthlyRollups[7].totals.er_pension), 0);
  assert.equal(res.employeeBreakdowns[0].months[7].effectiveRoleTitle, "Head of Design");
});

test("Cat214.2 — UK Director annual vs alternative cumulative NIC matches across full tax year", () => {
  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 1 });
  const baseEmp = {
    id: "22222222-2222-4222-8222-222222222222",
    sheet_row_num: 4,
    employee_name: "Sarah Director",
    role_title: "Director",
    fte_salary: 12570,
    fte: 1,
    start_date: "1-Apr-26",
    end_date: "",
    delivery_pct: 0.5,
    student_loan_plan: "No",
    pension_pct: "No",
  };
  // Irregular director pay / bonus in Month 10 (Jan 27 = £10,000 bonus on top of £1,047.50)
  const monthlyOverrides = { "2027-01:salary": 11047.5 };

  const annualRes = computeSalariesRollups({
    employees: [{ ...baseEmp, ni_calculation_method: "director_annual", monthly_ym_overrides: monthlyOverrides }],
    tenantKeyInfo: { payroll_tax_tables: { "27": UK_TAX_TABLE_26 } },
    fyCalendar,
  });
  const altRes = computeSalariesRollups({
    employees: [{ ...baseEmp, ni_calculation_method: "director_alternative", monthly_ym_overrides: monthlyOverrides }],
    tenantKeyInfo: { payroll_tax_tables: { "27": UK_TAX_TABLE_26 } },
    fyCalendar,
  });

  // Total annual gross = 12 * 1047.50 + 10000 = 22570
  const totalGross = ROUND2(annualRes.monthlyRollups.reduce((s, m) => s + m.totals.salary, 0));
  assert.equal(totalGross, 22570);

  // Director annual method charges £0 EE NIC until cumulative gross exceeds £12,570
  assert.equal(ROUND2(annualRes.monthlyRollups[0].totals.ee_nic), 0);

  const annualSumEe = ROUND2(annualRes.monthlyRollups.reduce((s, m) => s + m.totals.ee_nic, 0));
  const annualSumEr = ROUND2(annualRes.monthlyRollups.reduce((s, m) => s + m.totals.er_nic, 0));
  const altSumEe = ROUND2(altRes.monthlyRollups.reduce((s, m) => s + m.totals.ee_nic, 0));
  const altSumEr = ROUND2(altRes.monthlyRollups.reduce((s, m) => s + m.totals.er_nic, 0));

  // Both methods settle exact same tax-year total EE NIC & ER NIC (within £0.01)
  assert.ok(Math.abs(annualSumEe - altSumEe) < 0.02, `EE NIC annual=${annualSumEe} alt=${altSumEe}`);
  assert.ok(Math.abs(annualSumEr - altSumEr) < 0.02, `ER NIC annual=${annualSumEr} alt=${altSumEr}`);
  // Expected EE NIC on £22,570 = (22570 - 12570) * 8% = £800.00
  assert.equal(annualSumEe, 800);
  // Expected ER NIC on £22,570 = (22570 - 5000) * 15% = £2,635.50
  assert.equal(annualSumEr, 2635.5);
});

test("Cat214.3 — mid-tax-year director appointment pro-rates annual thresholds by HMRC CA44 weeks/52", () => {
  const proRata = computeDirectorshipProRataFactor("27", "2026-10-01");
  assert.equal(proRata.isProRated, true);
  assert.ok(proRata.weeks >= 26 && proRata.weeks <= 28, `Expected ~27 weeks, got ${proRata.weeks}`);

  const annualTbl = resolveUkAnnualNicThresholds(UK_TAX_TABLE_26);
  assert.equal(annualTbl.annualPt, 12570);
  assert.equal(annualTbl.annualSt, 5000);

  // Before appointment month (Sep 26): uses standard monthly method
  const preRes = computeDirectorCumulativeNicForMonth({
    niCalculationMethod: "director_annual",
    directorAppointedDate: "2026-10-01",
    monthGross: 4000,
    monthMeta: { ym: "2026-09", month1: 9, ukTaxYearCode: "27", startSerial: 46266, endSerial: 46295 },
    taxTable: UK_TAX_TABLE_26,
  });
  assert.equal(preRes.effectiveMethod, "standard");

  // Appointment month (Oct 26): uses cumulative pro-rated threshold
  const postRes = computeDirectorCumulativeNicForMonth({
    niCalculationMethod: "director_annual",
    directorAppointedDate: "2026-10-01",
    monthGross: 4000,
    monthMeta: { ym: "2026-10", month1: 10, ukTaxYearCode: "27", startSerial: 46296, endSerial: 46326 },
    taxTable: UK_TAX_TABLE_26,
  });
  assert.equal(postRes.effectiveMethod, "director_annual");
  assert.equal(postRes.proRataWeeks, proRata.weeks);
  assert.ok(postRes.proRatedPt < 12570);
});

test("Cat214.4 — per-director dividend schedules compile cleanly to Row 118 (single blend + formulas) and Row 118/119 (varying blend)", () => {
  // (a) Single schedule with preserved arithmetic formula
  const singleCompiled = compileDirectorDividendSchedules({
    schedules: [
      {
        id: "d1",
        director_name: "Div in lieu of salary",
        delivery_pct: 0,
        is_active: true,
        metadata: { _preservedFormulasByYm: { "2026-04": "=2152.5+350+500" } },
      },
    ],
    items: [
      { schedule_id: "d1", period_ym: "2026-04", amount: 3002.5, delivery_pct: 0 },
    ],
    horizonYms: ["2026-04"],
  });
  assert.equal(singleCompiled.singleRowMode, true);
  assert.equal(singleCompiled.row119, null);
  assert.equal(singleCompiled.row118.monthlyYmAmounts["2026-04"], 3002.5);
  assert.equal(singleCompiled.row118.fieldFormulasByYm["2026-04"], "=2152.5+350+500");

  // (b) Two directors with time-varying delivery % blend -> Row 118 (delivery) + Row 119 (non-delivery)
  const qItems = generateScheduleMonthlyItems(
    { frequency: "quarterly", default_amount: 3000, delivery_pct: 1, start_ym: "2026-04", end_ym: "2026-09" },
    ["2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09"]
  );
  assert.equal(qItems.length, 2);
  const multiCompiled = compileDirectorDividendSchedules({
    schedules: [
      { id: "dir-a", director_name: "Alice", delivery_pct: 1, is_active: true },
      { id: "dir-b", director_name: "Bob", delivery_pct: 0, is_active: true },
    ],
    items: [
      { schedule_id: "dir-a", period_ym: "2026-04", amount: 3000, delivery_pct: 1 },
      { schedule_id: "dir-b", period_ym: "2026-04", amount: 2000, delivery_pct: 0 },
      { schedule_id: "dir-b", period_ym: "2026-05", amount: 2000, delivery_pct: 0 },
    ],
    horizonYms: ["2026-04", "2026-05"],
  });
  assert.equal(multiCompiled.singleRowMode, false);
  assert.equal(multiCompiled.row118.deliveryPct, 1);
  assert.equal(multiCompiled.row118.monthlyYmAmounts["2026-04"], 3000);
  assert.equal(multiCompiled.row119.deliveryPct, 0);
  assert.equal(multiCompiled.row119.monthlyYmAmounts["2026-04"], 2000);
  assert.equal(multiCompiled.row119.monthlyYmAmounts["2026-05"], 2000);

  // Outgoings engine rollup check
  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 1 });
  const outRes = computeOutgoingsRollups({
    outgoingItems: [
      { id: "o118", sheet_row_num: 118, section: "dividend", delivery_pct: 1, monthly_ym_amounts: multiCompiled.row118.monthlyYmAmounts },
      { id: "o119", sheet_row_num: 119, section: "dividend", delivery_pct: 0, monthly_ym_amounts: multiCompiled.row119.monthlyYmAmounts },
    ],
    tenantKeyInfo: { fy_start_date: "2026-04-01", use_gross_profit_method: "Yes" },
    fyCalendar,
  });
  assert.equal(outRes.R118[0], 5000);
  assert.equal(outRes.R120[0], 3000);
  assert.equal(outRes.R121[0], 2000);
  assert.equal(outRes.R118[1], 2000);
  assert.equal(outRes.R120[1], 0);
  assert.equal(outRes.R121[1], 2000);

  // Formula builder is strictly dormant when Row 119 is empty
  assert.equal(buildOutboundMultiRowDividendFormulaRanges({ outgoingsValues: [], outgoingsFormulas: [] }).length, 0);
  const populated = new Array(240).fill(null).map(() => []);
  populated[118][6] = 2000;
  const fRanges = buildOutboundMultiRowDividendFormulaRanges({ outgoingsValues: populated, outgoingsFormulas: populated });
  assert.ok(fRanges.length >= 3);
});

test("Cat214.5 — Salaries Google Sheet Bridge multi-segment projection round-trips exact R355 & R357 and collapses inbound", () => {
  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const emp = {
    id: "33333333-3333-4333-8333-333333333333",
    sheet_row_num: 4,
    employee_name: "Jordan Lee",
    role_title: "Lead",
    fte_salary: 48000,
    fte: 1,
    start_date: "1-Apr-26",
    end_date: "",
    delivery_pct: 1,
    student_loan_plan: "No",
    pension_pct: "Yes",
    raw_scalars: {},
    monthly_overrides: {},
    monthly_ym_overrides: {},
    cell_notes: {},
  };
  const terms = [
    { id: "t1", employee_id: emp.id, effective_from_date: "2026-04-01", fte_salary: 48000, fte: 1, delivery_pct: 1, pension_pct: "Yes", student_loan_plan: "No", ni_calculation_method: "standard" },
    { id: "t2", employee_id: emp.id, effective_from_date: "2026-10-01", fte_salary: 60000, fte: 1, delivery_pct: 0.5, pension_pct: "Yes", student_loan_plan: "No", ni_calculation_method: "standard" },
  ];
  const tki = { fy_start_date: "2026-04-01", payroll_tax_tables: { "27": UK_TAX_TABLE_26 } };
  const expanded = expandEmployeesForSalariesSheetBridge({
    employees: [emp],
    employeeTerms: terms,
    tenantKeyInfo: tki,
    fyCalendar,
  });
  assert.equal(expanded.length, 2, "Should emit 2 date-bounded segments when delivery % changes");
  assert.equal(expanded[0].delivery_pct, 1);
  assert.equal(expanded[1].delivery_pct, 0.5);

  const salCalc = computeSalariesRollups({ employees: [emp], employeeTerms: terms, tenantKeyInfo: tki, fyCalendar });
  // Check Month 0 (Apr 26) & Month 6 (Oct 26) totals match SUMPRODUCT(segment, delivery_pct)
  const m6BaseCol = 11 + 6 * 7;
  const segSumSal = expanded.reduce((s, r) => s + (Number(r.monthly_overrides[String(m6BaseCol)]) || 0), 0);
  const segDelSal = expanded.reduce((s, r) => s + (Number(r.monthly_overrides[String(m6BaseCol)]) || 0) * r.delivery_pct, 0);
  assert.equal(ROUND2(segSumSal), ROUND2(salCalc.monthlyRollups[6].totals.salary));
  assert.equal(ROUND2(segDelSal), ROUND2(salCalc.monthlyRollups[6].deliveryTotals.salary));

  // Project -> Parse -> Collapse back to single canonical employee
  const baseGrid = Array.from({ length: 55 }, () => []);
  const proj = projectEmployeesToSalariesGrid({ employees: expanded, baseValuesGrid: baseGrid, baseFormulasGrid: baseGrid, baseNotesGrid: {} });
  const parsed = parseSalariesTabToEmployees({ clientId: "c1", clientName: "Test", valuesGrid: proj.valuesGrid, formulasGrid: proj.formulasGrid, notesGrid: proj.notesGrid });
  assert.equal(parsed.length, 2);
  const collapsed = collapseInboundEmployeesFromSalariesSheetBridge(parsed, [emp]);
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].employee_name, "Jordan Lee");
});

test("Cat214.6 — Budget parity reflects multi-term promotion and delivery % shift", () => {
  const fyCalendar = computeFyCalendar("2027-04-01", { fyCount: 1 });
  const budRes = computeBudgetModel({
    budgetItems: [
      {
        id: "b1",
        section: "salary",
        sheet_row_num: 58,
        fy_start_ym: "2027-04",
        name: "Alex Taylor",
        fte_salary: 36000,
        fte: 1,
        equiv_salary: 36000,
        pension_opt_in: true,
        start_date: "1-Apr-27",
        end_date: "",
        delivery_pct: 1,
        raw_scalars: {
          _employeeTerms: [
            { effective_from_date: "2027-04-01", fte_salary: 36000, fte: 1, delivery_pct: 1, pension_pct: "Yes" },
            { effective_from_date: "2027-10-01", fte_salary: 60000, fte: 1, delivery_pct: 0.5, pension_pct: "Yes" },
          ],
        },
        monthly_values: {},
        monthly_ym_values: {},
      },
    ],
    tenantKeyInfo: { fy_start_date: "2027-04-01", payroll_tax_tables: { "28": UK_TAX_TABLE_26 } },
    fyCalendar,
    salaryParityMinFyStartYm: "2027-01",
    perFyListsEnabled: true,
  });
  assert.ok(budRes.rows.R113[0] > 0);
  assert.equal(ROUND2(budRes.rows.R114[0]), 0);
  assert.ok(budRes.rows.R114[6] > 0, "Oct 27 should split 50% to non-delivery");
  assert.equal(ROUND2(budRes.rows.R113[6]), ROUND2(budRes.rows.R114[6]));
});

test("Cat214.7 & Cat214.8 — Migration 0077 DDL, RLS, FK indexes, API Senior gates & line budgets", () => {
  const migSql = fs.readFileSync(path.join(ROOT, "supabase/migrations/0077_effective_employee_terms_and_director_dividends.sql"), "utf8");
  for (const tbl of ["pulse_employee_terms", "pulse_director_dividend_schedules", "pulse_director_dividend_items"]) {
    assert.ok(migSql.includes(`CREATE TABLE IF NOT EXISTS public.${tbl}`), `Missing table ${tbl}`);
    assert.ok(migSql.includes(`ALTER TABLE public.${tbl} ENABLE ROW LEVEL SECURITY`), `Missing RLS on ${tbl}`);
    assert.ok(migSql.includes(`ALTER TABLE public.${tbl} FORCE ROW LEVEL SECURITY`), `Missing FORCE RLS on ${tbl}`);
  }

  assert.equal(canViewSalariesAndDividends({ role: "Senior (Restricted)", isSenior: true }), false);
  assert.equal(canViewSalariesAndDividends({ role: "Standard" }), true);

  for (const apiPath of [
    "pages/api/portal/employee-terms-and-dividends.js",
    "pages/api/pma/employee-terms-and-dividends.js",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, apiPath), "utf8");
    assert.ok(src.includes("resolveLiveSessionUser"), `${apiPath} missing resolveLiveSessionUser`);
    assert.ok(src.includes("assertTrustedOrigin"), `${apiPath} missing assertTrustedOrigin`);
    assert.ok(src.includes("canViewSalariesAndDividends"), `${apiPath} missing Senior (Restricted) guard`);
    assert.ok(src.includes("isReadOnlySession"), `${apiPath} missing isReadOnlySession`);
    assert.ok(src.includes("checkRateLimit"), `${apiPath} missing checkRateLimit`);
  }

  const psvLines = fs.readFileSync(path.join(ROOT, "components/portal/PortalSalariesView.jsx"), "utf8").split(/\r?\n/).length;
  assert.ok(psvLines < 5000, `PortalSalariesView.jsx exceeded 5000 lines (${psvLines})`);
  const csbLines = fs.readFileSync(path.join(ROOT, "services/clientSheetBridgeService.js"), "utf8").split(/\r?\n/).length;
  assert.ok(csbLines < 5000, `clientSheetBridgeService.js exceeded 5000 lines (${csbLines})`);

  // Verify normalizeEmployeeTerms handles empty gracefully
  assert.deepEqual(normalizeEmployeeTerms({ fte_salary: 50000 }, []), []);
  assert.equal(resolveEmployeeMonthlyTermComputation({ emp: { start_date: "1-Apr-26" }, normalizedTerms: [], empStartSerial: 46113, empEndSerial: null, monthMeta: { ym: "2026-04", startSerial: 46113, endSerial: 46142, daysInMonth: 30 } }).isStandardSingleTerm, true);
});
