import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

const {
  computeBudgetDefaultFyIndex,
  computePortalBudgetDefaultFyIndex,
  computeSteppedMonthlySpread,
  buildRevenueSpreadSuggestions,
  formatBudgetDateDMmmYy,
  formatBudgetMonthLabel,
} = await import("../../utils/budgetCalcHelper.js");

const { getMarginThresholdStyle } = await import("../../utils/marginThresholds.js");
const { computeSalariesRollups } = await import("../../services/calcEngine/salariesCalc.js");
const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const {
  planBudgetSalaryRowReorder_,
  previewPullLatestEmployees,
  applyPullLatestEmployees,
} = await import("../../services/budgetPmaService.js");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid, makeClientRowRecord } = await import(
  "./fixtures/format-v2-snapshots.mjs"
);
const { VIEW_ALLOWED_PARAM_KEYS } = await import("../../utils/portalUrlState.js");

// ─────────────────────────────────────────────────────────────────────────────
// 1. PORTAL BUDGET DEFAULT FY INDEX (NEXT FY FROM MONTH 7 ONWARDS)
// ─────────────────────────────────────────────────────────────────────────────
test("Cat113-1: computePortalBudgetDefaultFyIndex switches to next FY from month 7 onwards", () => {
  const mkMonths = (startYr, startMo0) =>
    Array.from({ length: 12 }, (_, i) => {
      const dt = new Date(Date.UTC(startYr, startMo0 + i, 1));
      const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
      return {
        label: `${dt.getUTCFullYear()}-${mm}`,
        isoMonth: `${dt.getUTCFullYear()}-${mm}`,
      };
    });

  const years = [
    { label: "FY26", months: mkMonths(2025, 3) }, // Apr 2025 .. Mar 2026
    { label: "FY27", months: mkMonths(2026, 3) }, // Apr 2026 .. Mar 2027
    { label: "FY28", months: mkMonths(2027, 3) }, // Apr 2027 .. Mar 2028
  ];

  // Months 1..6 (Apr..Sep 2025 -> mIdx 0..5) remain on FY26 (idx 0)
  assert.equal(computePortalBudgetDefaultFyIndex(years, new Date(2025, 3, 15)), 0);
  assert.equal(computePortalBudgetDefaultFyIndex(years, new Date(2025, 8, 15)), 0); // Sep = Month 6 (mIdx 5)

  // Month 7 onwards (Oct 2025..Mar 2026 -> mIdx 6..11) switch to FY27 (idx 1)
  assert.equal(computePortalBudgetDefaultFyIndex(years, new Date(2025, 9, 15)), 1); // Oct = Month 7 (mIdx 6)
  assert.equal(computePortalBudgetDefaultFyIndex(years, new Date(2026, 2, 15)), 1); // Mar = Month 12 (mIdx 11)

  // Final FY clamps cleanly when in month 7+ of last FY
  assert.equal(computePortalBudgetDefaultFyIndex(years, new Date(2027, 10, 1)), 2);

  // Empty/non-matching returns null
  assert.equal(computePortalBudgetDefaultFyIndex([], new Date(2025, 9, 15)), null);
  assert.equal(computePortalBudgetDefaultFyIndex(years, new Date(2030, 0, 1)), null);

  // PMA Budget helper remains untouched (switches from Month 6 / mIdx 5)
  const pmaFyConfigs = years.map((y) => ({
    label: y.label,
    months: y.months.map((m) => {
      const [yy, mm] = m.isoMonth.split("-").map(Number);
      return { label: m.label, parsed: { year: yy, month: mm - 1 } };
    }),
  }));
  assert.equal(computeBudgetDefaultFyIndex(pmaFyConfigs, new Date(2025, 8, 15)), 1);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. REVENUE STEPPED SPREAD & PREVIOUS-FY SUGGESTIONS
// ─────────────────────────────────────────────────────────────────────────────
test("Cat113-2: computeSteppedMonthlySpread sums exactly to annual target and validates bounds", () => {
  const res = computeSteppedMonthlySpread(240000, 14500);
  assert.equal(res.valid, true);
  assert.equal(res.values.length, 12);
  assert.equal(res.firstMonth, 14500);
  assert.equal(
    res.values.reduce((s, v) => s + v, 0),
    240000
  );
  assert.equal(res.isIncreasing, true);
  for (let i = 1; i < 12; i++) {
    assert.ok(res.values[i] >= res.values[i - 1], `Month ${i + 1} should not decrease`);
  }

  // Exact even case
  const even = computeSteppedMonthlySpread(120000, 10000);
  assert.equal(even.valid, true);
  assert.deepEqual(even.values, Array(12).fill(10000));
  assert.equal(even.isIncreasing, false);

  // Odd remainder rounding test still hits exact annual target
  const odd = computeSteppedMonthlySpread(100001, 5123);
  assert.equal(odd.valid, true);
  assert.equal(odd.firstMonth, 5123);
  assert.equal(
    odd.values.reduce((s, v) => s + v, 0),
    100001
  );

  // Out-of-bounds validation
  assert.equal(computeSteppedMonthlySpread(0, 1000).valid, false);
  assert.equal(computeSteppedMonthlySpread(120000, -1).valid, false);
  assert.equal(computeSteppedMonthlySpread(120000, 25000).valid, false); // > 120000 / 6 (20000)
});

test("Cat113-3: buildRevenueSpreadSuggestions extracts distinct FY insights", () => {
  const suggestions = buildRevenueSpreadSuggestions(
    {
      fyLabel: "FY26",
      months: [
        { label: "Apr 25", value: 10000, isActual: true },
        { label: "May 25", value: 11000, isActual: true },
        { label: "Jun 25", value: 12000, isActual: true },
        { label: "Jul 25", value: 13000, isActual: true },
        { label: "Aug 25", value: 14000, isActual: true },
        { label: "Sep 25", value: 15000, isActual: true }, // latest actual = 15000, recent 3 avg = 14000
        { label: "Oct 25", value: 16000, isActual: false },
        { label: "Nov 25", value: 17000, isActual: false },
        { label: "Dec 25", value: 18000, isActual: false },
        { label: "Jan 26", value: 19000, isActual: false },
        { label: "Feb 26", value: 20000, isActual: false },
        { label: "Mar 26", value: 21000, isActual: false }, // final = 21000, Q4 avg = 20000, full yr avg = 15500
      ],
    },
    { isIncomeMode: false }
  );

  const byId = new Map(suggestions.map((s) => [s.id, s]));
  assert.equal(byId.get("final_month")?.amount, 21000);
  assert.equal(byId.get("final_quarter_avg")?.amount, 20000);
  assert.equal(byId.get("recent_3_actuals_avg")?.amount, 14000);
  assert.equal(byId.get("latest_actual_month")?.amount, 15000);
  assert.equal(byId.get("full_year_avg")?.amount, 15500);

  // Excel serial / ISO month labels format cleanly as Mmm-YY (never leaking raw 5-digit serials)
  assert.equal(formatBudgetMonthLabel(46447), "Mar-27");
  assert.equal(formatBudgetMonthLabel("46388"), "Jan-27");
  assert.equal(formatBudgetMonthLabel("2026-10"), "Oct-26");
  assert.equal(formatBudgetMonthLabel("M1"), "M1");

  const serialSuggestions = buildRevenueSpreadSuggestions(
    {
      fyLabel: "FY27",
      months: [
        { label: "46113", value: 10000, isActual: true },
        { label: "46143", value: 11000, isActual: true },
        { label: "46174", value: 12000, isActual: true },
        { label: "46204", value: 13000, isActual: true },
        { label: "46235", value: 14000, isActual: true },
        { label: "46266", value: 15000, isActual: true },
        { label: 46296, value: 16000, isActual: true },
        { label: "46327", value: 17000, isActual: false },
        { label: "46357", value: 18000, isActual: false },
        { label: "46388", value: 19000, isActual: false },
        { label: "46419", value: 20000, isActual: false },
        { label: "46447", value: 21000, isActual: false },
      ],
    },
    { isIncomeMode: false }
  );
  const bySerialId = new Map(serialSuggestions.map((s) => [s.id, s]));
  assert.equal(bySerialId.get("final_month")?.detail, "Mar-27 · forecast");
  assert.equal(bySerialId.get("final_quarter_avg")?.detail, "Jan-27–Mar-27 (3 mo)");
  assert.equal(bySerialId.get("recent_3_actuals_avg")?.detail, "Aug-26–Oct-26 (recent 3 actuals)");
  assert.equal(bySerialId.get("latest_actual_month")?.label, "Latest actual (Oct-26)");

  assert.deepEqual(buildRevenueSpreadSuggestions(null), []);
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. MARGIN THRESHOLD STYLE ("Outgoings as %" Support)
// ─────────────────────────────────────────────────────────────────────────────
test("Cat113-4: getMarginThresholdStyle supports Outgoings as % / Outgoings %", () => {
  const red = getMarginThresholdStyle("Outgoings as %", 0.38, []);
  const green = getMarginThresholdStyle("Outgoings % of income", 0.25, []);
  assert.equal(red?.bg, "#f4cccc");
  assert.equal(green?.bg, "#d9ead3");
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. LIVE SALARY INCREASE RULES IN COMPUTESALARIESROLLUPS
// ─────────────────────────────────────────────────────────────────────────────
test("Cat113-5: computeSalariesRollups applies stacked live salaryIncreaseRules, exclusions, FTE, and skips commission rows", () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const tki = fixture.tables.tenant_key_info[0];
  const fyCalendar = computeFyCalendar(tki.fy_start_date);

  const emp1Id = makeSyntheticUuid(901);
  const emp2Id = makeSyntheticUuid(902);
  const commId = makeSyntheticUuid(903);

  const m0Label = formatBudgetDateDMmmYy(fyCalendar.months[0].startSerial);
  const m2Label = formatBudgetDateDMmmYy(fyCalendar.months[2].startSerial);
  const m4Label = formatBudgetDateDMmmYy(fyCalendar.months[4].startSerial);

  const employees = [
    {
      id: emp1Id,
      sheet_row_num: 10,
      employee_name: "Alice PartTime",
      role_title: "Designer",
      fte_salary: 60000,
      fte: 0.5, // Base = 30,000/yr = 2,500/mth
      start_date: m0Label,
      end_date: "",
      delivery_pct: 1,
      student_loan_plan: "No",
      pension_pct: "Yes",
      raw_scalars: {},
    },
    {
      id: emp2Id,
      sheet_row_num: 11,
      employee_name: "Bob FullTime",
      role_title: "Developer",
      fte_salary: 48000,
      fte: 1, // Base = 48,000/yr = 4,000/mth
      start_date: m0Label,
      end_date: "",
      delivery_pct: 1,
      student_loan_plan: "No",
      pension_pct: "Yes",
      raw_scalars: {},
    },
    {
      id: commId,
      sheet_row_num: 12,
      employee_name: "Sales Commission Auto",
      role_title: "Commission",
      fte_salary: 12000,
      fte: 1,
      start_date: m0Label,
      end_date: "",
      delivery_pct: 1,
      student_loan_plan: "No",
      pension_pct: "No",
      raw_scalars: { _isSystemCommissionRow: true },
    },
  ];

  const salaryIncreaseRules = [
    // +10% to all employees EXCEPT Bob from Month 2
    {
      id: "rule_all_10pct",
      scope: "all",
      excludedEmployeeIds: [emp2Id],
      adjustmentType: "pct",
      value: 10,
      effectiveDate: m2Label,
      enabled: true,
    },
    // Fixed +6,000 FTE salary to Alice from Month 4 (stacks on 66,000 -> 72,000 FTE * 0.5 FTE = 36,000/yr = 3,000/mth)
    {
      id: "rule_alice_fixed",
      scope: "employee",
      employeeId: emp1Id,
      adjustmentType: "fixed",
      value: 6000,
      effectiveDate: m4Label,
      enabled: true,
    },
    // Target FTE salary 60,000 for Bob from Month 4 -> 5,000/mth
    {
      id: "rule_bob_target",
      scope: "employee",
      employeeId: emp2Id,
      adjustmentType: "target_salary",
      value: 60000,
      effectiveDate: m4Label,
      enabled: true,
    },
  ];

  const { employeeBreakdowns } = computeSalariesRollups({
    employees,
    tenantKeyInfo: tki,
    fyCalendar,
    salaryIncreaseRules,
  });

  const alice = employeeBreakdowns.find((b) => b.id === emp1Id);
  const bob = employeeBreakdowns.find((b) => b.id === emp2Id);
  const comm = employeeBreakdowns.find((b) => b.id === commId);

  // Alice base: 60000 * 0.5 / 12 = 2500
  assert.equal(Math.round(alice.months[1].effective.salary * 100) / 100, 2500);
  // Month 2 (after 10% on FTE 60000 -> 66000 * 0.5 / 12 = 2750)
  assert.equal(Math.round(alice.months[2].effective.salary * 100) / 100, 2750);
  assert.equal(alice.months[2].forecast.hasSalaryIncrease, true);
  // Month 4 (stacked +6000 FTE -> 72000 * 0.5 / 12 = 3000)
  assert.equal(Math.round(alice.months[4].effective.salary * 100) / 100, 3000);
  assert.equal(alice.months[4].forecast.effectiveFteSalary, 72000);

  // Bob was excluded from Month 2 10% rule, gets target 60000 in Month 4 -> 5000
  assert.equal(Math.round(bob.months[2].effective.salary * 100) / 100, 4000);
  assert.equal(bob.months[2].forecast.hasSalaryIncrease, false);
  assert.equal(Math.round(bob.months[4].effective.salary * 100) / 100, 5000);
  assert.equal(bob.months[4].forecast.hasSalaryIncrease, true);

  // System commission row must remain immune to global salary increase rules
  assert.ok(m0Label);
  assert.equal(Math.round(comm.months[2].effective.salary * 100) / 100, 1000);
  assert.equal(comm.months[2].forecast.hasSalaryIncrease, false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. BUDGET SALARY ROW REORDER PLANNER
// ─────────────────────────────────────────────────────────────────────────────
test("Cat113-6: planBudgetSalaryRowReorder_ maps rows cleanly by UUID and row numbers", () => {
  const idA = makeSyntheticUuid(701);
  const idB = makeSyntheticUuid(702);
  const idC = makeSyntheticUuid(703);
  const existingRows = [
    { id: idA, section: "salary", sheet_row_num: 58, sort_order: 58, name: "Alice" },
    { id: idB, section: "salary", sheet_row_num: 59, sort_order: 59, name: "Bob" },
    { id: idC, section: "salary", sheet_row_num: 60, sort_order: 60, name: "Charlie" },
  ];

  // Reorder C, A, B -> C moves 60->58, A moves 58->59, B moves 59->60
  const byUuid = planBudgetSalaryRowReorder_({
    existingRows,
    orderedBudgetItemUuids: [idC, idA, idB],
  });
  assert.equal(byUuid.updates.length, 3);
  assert.equal(byUuid.updates.find((u) => u.id === idC)?.toRow, 58);
  assert.equal(byUuid.updates.find((u) => u.id === idA)?.toRow, 59);
  assert.equal(byUuid.updates.find((u) => u.id === idB)?.toRow, 60);

  // Fallback by sheet row numbers
  const byRows = planBudgetSalaryRowReorder_({
    existingRows,
    orderedSheetRows: [60, 58, 59],
  });
  assert.equal(byRows.updates.length, 3);

  // Duplicate check rejects invalid payloads
  assert.throws(
    () => planBudgetSalaryRowReorder_({ existingRows, orderedSheetRows: [58, 58] }),
    /Duplicate/
  );
  assert.throws(
    () => planBudgetSalaryRowReorder_({ existingRows, orderedSheetRows: [150, 58] }),
    /between 58 and 112/
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. UI, RULE 11, RULE 13 & SECURITY CONTRACT SOURCE CHECKS
// ─────────────────────────────────────────────────────────────────────────────
test("Cat113-7: UI surfaces & Portal API implement required controls without Rule 13 leaks", () => {
  const pmaSalSrc = readRel("components/SalariesView.jsx");
  const salMatrixSrc = readRel("components/salaries/SalariesMonthlyMatrix.jsx");
  const portalSalSrc = readRel("components/portal/PortalSalariesView.jsx");
  const portalBudSrc = readRel("components/portal/BudgetView.jsx") + "\n" + readRel("components/BudgetView.jsx");
  const pmaBudSrc = (readModuleFamilySource(process.cwd(), "components/BudgetView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetLowerSectionsAndModals.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetEditableCells.jsx"), "utf8"));
  const modalsSrc = readRel("components/budget/BudgetSalaryModals.jsx");
  const portalSalApiSrc = readRel("pages/api/portal/salaries.js");

  // PMA Salaries delegates to PortalSalariesView without '#' row number column
  assert.equal(pmaSalSrc.includes(">#{<") || pmaSalSrc.includes(">#<"), false);
  assert.equal(salMatrixSrc.includes(">#{<") || salMatrixSrc.includes(">#<"), false);
  assert.ok(pmaSalSrc.includes("<PortalSalariesView"));
  assert.ok(pmaSalSrc.includes("showKpis={false}"));
  assert.ok(portalSalSrc.includes("sortConfig"));
  assert.ok(portalSalSrc.includes("<SalaryIncreasesModal"));
  assert.ok(portalSalSrc.includes("Salary increases"));

  // Portal Salaries: Add employee, delete employee, sortable columns, Salary increases modal, no duplicate edit date span
  assert.ok(portalSalSrc.includes("handleAddEmployeeSubmit"));
  assert.ok(portalSalSrc.includes("handleConfirmDeleteEmployee"));
  assert.ok(portalSalSrc.includes("sortConfig"));
  assert.ok(portalSalSrc.includes("<SalaryIncreasesModal"));
  assert.equal(portalSalSrc.includes('marginTop: "2px"'), false);

  // Portal Salaries: search/filter bar + Add employee & Salary increases relocated above employee table
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.salaries.includes("showFormer"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.salaries.includes("q"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.salaries.includes("filter"));
  assert.ok(portalSalSrc.includes("import DeferredSearchInput from \"../DeferredSearchInput\""));
  const titleRowIdx = portalSalSrc.indexOf("portal-title-row");
  const subbarIdx = portalSalSrc.indexOf("portal-subbar-row");
  const toolbarIdx = portalSalSrc.indexOf("portal-salaries-toolbar");
  const tableIdx = portalSalSrc.indexOf("<table");
  assert.ok(titleRowIdx !== -1 && subbarIdx > titleRowIdx && toolbarIdx >= subbarIdx && tableIdx > toolbarIdx);
  const titleRowSection = portalSalSrc.slice(titleRowIdx, subbarIdx);
  const tableToolbarSection = portalSalSrc.slice(subbarIdx, tableIdx);
  assert.equal(titleRowSection.includes("+ Add employee"), false);
  assert.equal(titleRowSection.includes("Salary increases"), false);
  assert.ok(tableToolbarSection.includes("<DeferredSearchInput"));
  assert.ok(tableToolbarSection.includes("portal-salaries-actions"));
  assert.ok(tableToolbarSection.includes("+ Add employee"));
  assert.ok(tableToolbarSection.includes("Salary increases"));

  // Portal Budget: uses computePortalBudgetDefaultFyIndex
  assert.ok(portalBudSrc.includes("computePortalBudgetDefaultFyIndex"));

  // PMA Budget: shaded Total KPI pill, Stepped increase, Drag handle grip & sorting, Pull from live salaries
  assert.ok(pmaBudSrc.includes("Stepped increase"));
  assert.ok(pmaBudSrc.includes("budget-sal-grip-"));
  assert.ok(pmaBudSrc.includes("reorder_salary_rows"));
  assert.ok(modalsSrc.includes("Pull from budget"));
  assert.ok(modalsSrc.includes("Pull from live salaries"));

  // Hardened /api/portal/salaries controls
  for (const symbol of [
    "resolveLiveSessionUser",
    "assertTrustedOrigin",
    "isReadOnlySession",
    "checkRateLimit",
    "resolveAuthorizedApiTenant",
    "assertClientPortalLive",
    "sanitizeSpreadsheetTerms",
  ]) {
    assert.ok(portalSalApiSrc.includes(symbol), `/api/portal/salaries missing security control ${symbol}`);
  }

  // Overwrite all with actuals in PullEmployeesModal
  assert.ok(modalsSrc.includes("Overwrite all with actuals"));
  assert.ok(modalsSrc.includes("overwriteAll: true"));
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. OVERWRITE ALL WITH ACTUALS IN BUDGET PULL EMPLOYEES
// ─────────────────────────────────────────────────────────────────────────────
test("Cat113-8: applyPullLatestEmployees overwriteAll replaces all salary rows cleanly while preserving Dividends/Expenses and remapping rules", async () => {
  const clientId = makeSyntheticUuid(11301);
  const clientName = "Budget Overwrite Tenant";
  const oldAliceUuid = makeSyntheticUuid(11302);
  const plannedHireUuid = makeSyntheticUuid(11303);
  const divUuid = makeSyntheticUuid(11304);
  const expUuid = makeSyntheticUuid(11305);

  const { supabase } = resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId: "sb-client-11301",
          masterSheetId: "sb-master-11301",
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      client_setup_state: [{ client_name: clientName, setup_status: "completed" }],
      tenant_key_info: [
        {
          client_id: clientId,
          fy_start_date: 45748,
          currency_symbol: "£",
          vat_rate: 0.2,
          direct_costs_mode: "Contractors",
          revenue_or_income_mode: "Revenue",
          employers_ni_pct: 0.138,
          pension_pct: 0.03,
        },
      ],
      pulse_employees: [
        {
          id: makeSyntheticUuid(11310),
          client_id: clientId,
          sheet_row_num: 4,
          employee_name: "Charlie Live",
          fte_salary: 60000,
          fte: 0.5,
          start_date: "1-Apr-25",
          end_date: "",
          delivery_pct: 1,
          raw_scalars: {},
        },
        {
          id: makeSyntheticUuid(11311),
          client_id: clientId,
          sheet_row_num: 5,
          employee_name: "Alice Existing",
          fte_salary: 55000,
          fte: 1,
          start_date: "1-Apr-25",
          end_date: "",
          delivery_pct: 0.5,
          raw_scalars: {},
        },
        {
          id: makeSyntheticUuid(11312),
          client_id: clientId,
          sheet_row_num: 6,
          employee_name: "Commission Auto Row",
          fte_salary: 12000,
          fte: 1,
          start_date: "1-Apr-25",
          end_date: "",
          delivery_pct: 1,
          raw_scalars: { _isSystemCommissionRow: true },
        },
      ],
      pulse_budget_items: [
        {
          id: oldAliceUuid,
          client_id: clientId,
          client_name: clientName,
          section: "salary",
          sort_order: 58,
          sheet_row_num: 58,
          name: "Alice Existing",
          equiv_salary: 50000,
          start_date: "1-Apr-25",
          end_date: "",
          delivery_pct: 0.5,
        },
        {
          id: plannedHireUuid,
          client_id: clientId,
          client_name: clientName,
          section: "salary",
          sort_order: 59,
          sheet_row_num: 59,
          name: "Planned Hire TBC",
          equiv_salary: 40000,
          start_date: "1-Jul-25",
          end_date: "",
          delivery_pct: 1,
        },
        {
          id: divUuid,
          client_id: clientId,
          client_name: clientName,
          section: "dividend",
          sort_order: 119,
          sheet_row_num: 119,
          name: "Div in lieu of salary",
        },
        {
          id: expUuid,
          client_id: clientId,
          client_name: clientName,
          section: "expense",
          sort_order: 150,
          sheet_row_num: 150,
          name: "Software",
        },
      ],
      pulse_nb_to_find: [
        {
          id: makeSyntheticUuid(11306),
          client_id: clientId,
          client_name: clientName,
          budget_rollups: {
            salaryIncreaseRules: [
              {
                id: "rule_alice",
                scope: "employee",
                employeeId: oldAliceUuid,
                sheetRow: 58,
                employeeName: "Alice Existing",
                adjustmentType: "pct",
                value: 5,
                effectiveDate: "1-Oct-25",
                enabled: true,
              },
              {
                id: "rule_orphan",
                scope: "employee",
                employeeId: plannedHireUuid,
                sheetRow: 59,
                employeeName: "Planned Hire TBC",
                adjustmentType: "pct",
                value: 10,
                effectiveDate: "1-Oct-25",
                enabled: true,
              },
              {
                id: "rule_all",
                scope: "all",
                excludedEmployeeIds: [oldAliceUuid, plannedHireUuid],
                excludedSheetRows: [58, 59],
                excludedEmployeeNames: ["Alice Existing", "Planned Hire TBC"],
                adjustmentType: "pct",
                value: 3,
                effectiveDate: "1-Jan-26",
                enabled: true,
              },
            ],
          },
        },
      ],
      pulse_outgoing_items: [],
      pulse_financial_statements: [],
      pulse_cashflow_lines: [],
      pulse_vat_schedules: [],
      pulse_year0_lines: [],
    },
  });

  // 1. Preview returns sorted non-commission actualEmployees & budget count
  const prev = await previewPullLatestEmployees({
    clientName,
    clientSheetId: "sb-client-11301",
    masterSheetId: "sb-master-11301",
    selectedFyIdx: 0,
  });
  assert.equal(prev.currentBudgetEmployeeCount, 2);
  assert.deepEqual(
    prev.actualEmployees.map((e) => e.name),
    ["Alice Existing", "Charlie Live"]
  );

  // 2. Reject > 55 additions BEFORE deleting any existing rows
  const tooMany = Array.from({ length: 56 }, (_, i) => ({
    name: `Person ${i}`,
    equivSalary: 30000,
    startDate: "1-Apr-25",
    endDate: "",
    deliveryPct: 0,
  }));
  await assert.rejects(
    () =>
      applyPullLatestEmployees({
        clientName,
        clientSheetId: "sb-client-11301",
        masterSheetId: "sb-master-11301",
        overwriteAll: true,
        additions: tooMany,
      }),
    /up to 55 employee entries/
  );
  assert.equal(
    supabase.__getRows("pulse_budget_items").some((r) => r.id === oldAliceUuid),
    true,
    "Existing rows must not be deleted when >55 cap validation fails"
  );

  // 3. Apply overwriteAll with the actual list
  const res = await applyPullLatestEmployees({
    clientName,
    clientSheetId: "sb-client-11301",
    masterSheetId: "sb-master-11301",
    overwriteAll: true,
    additions: prev.actualEmployees.map((e) => ({
      name: e.name,
      equivSalary: e.equivSalary,
      startDate: e.startDate,
      endDate: e.endDate,
      deliveryPct: e.deliveryPct,
    })),
    userEmail: "admin@gothrive.uk",
  });
  assert.equal(res.success, true);
  assert.equal(res.overwriteAll, true);
  assert.equal(res.removedCount, 2);
  assert.equal(res.addedCount, 2);

  const itemsAfter = supabase.__getRows("pulse_budget_items");
  const salaryAfter = itemsAfter
    .filter((r) => r.section === "salary")
    .sort((a, b) => a.sheet_row_num - b.sheet_row_num);
  assert.equal(salaryAfter.length, 2);
  assert.equal(salaryAfter[0].name, "Alice Existing");
  assert.equal(salaryAfter[0].sheet_row_num, 58);
  assert.equal(salaryAfter[0].equiv_salary, 55000);
  assert.equal(salaryAfter[1].name, "Charlie Live");
  assert.equal(salaryAfter[1].sheet_row_num, 59);
  assert.equal(salaryAfter[1].equiv_salary, 30000);

  // Dividends & Expenses preserved
  assert.equal(itemsAfter.some((r) => r.id === divUuid), true);
  assert.equal(itemsAfter.some((r) => r.id === expUuid), true);

  // Rules remapped to fresh UUID/row for Alice, orphan dropped, exclusions pruned
  const nbAfter = supabase.__getRows("pulse_nb_to_find")[0];
  const rulesAfter = nbAfter.budget_rollups.salaryIncreaseRules;
  assert.equal(rulesAfter.length, 2);
  assert.equal(rulesAfter[0].id, "rule_alice");
  assert.equal(rulesAfter[0].employeeId, salaryAfter[0].id);
  assert.equal(rulesAfter[0].sheetRow, 58);
  assert.deepEqual(rulesAfter[1].excludedEmployeeIds, [salaryAfter[0].id]);
  assert.deepEqual(rulesAfter[1].excludedSheetRows, [58]);
});
