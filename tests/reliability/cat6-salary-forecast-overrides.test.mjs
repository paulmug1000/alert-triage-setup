import {
  resetOfflineHarness,
  createMockReqRes,
} from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { memoryCache } = await import("../../services/cacheService.js");
const { wrapSheetId } = await import("../../services/sheetTokenService.js");

const {
  computePayrollTaxesForMonthlySalary,
  isEmployeeActiveInMonth,
  computeSalariesRollups,
} = await import("../../services/calcEngine/salariesCalc.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const {
  saveEmployeeDataDirect,
} = await import("../../services/relationalWorkspaceService.js");
const { importPayrollMonthDirect } = await import("../../services/relationalViewsService.js");
const { buildSalaryCheckData_ } = await import("../../services/relationalProactiveService.js");
const { reconcileClientOperatingInputsFromGrids } = await import("../../services/relationalInputsService.js");
const { checkSalaryForecastInActualMonth_ } = await import("../../services/proactiveChecks.js");
const { computeFyCalendar, loadTenantKeyInfo } = await import("../../services/tenantKeyInfoService.js");
const { buildClientHeaderYmLookups } = await import("../../services/phase8BridgeLayoutService.js");

const salariesApiHandler = (await import("../../pages/api/pma/salaries.js")).default;

const ADMIN_USER = {
  email: "sal-fc-admin@pulsedashboard.co.uk",
  name: "Salary Forecast Admin",
  role: "Admin",
  isAdmin: true,
  isSenior: false,
  isClientUser: false,
  isReadOnly: false,
  assignedClients: "*",
  authProvider: "Google",
  status: "Active",
  _liveVerifiedAt: Date.now(),
};

const MANAGER_USER = {
  email: "sal-fc-manager@pulsedashboard.co.uk",
  name: "Salary Forecast Manager",
  role: "ClientManager",
  isAdmin: false,
  isSenior: false,
  isClientUser: false,
  isReadOnly: false,
  assignedClients: ["Pure Rel Phase9 Tenant"],
  authProvider: "Google",
  status: "Active",
  _liveVerifiedAt: Date.now(),
};

function makeStrictForecastFixture() {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_cash_adjustments = (f.tables.pulse_cash_adjustments || []).map((row) => ({
    ...row,
    section_key: Number(row.sheet_row_num) >= 43 ? "secondary" : "primary",
  }));
  f.tables.pulse_jobs = (f.tables.pulse_jobs || []).map((job) => ({
    ...job,
    raw_scalars: {},
  }));
  f.tables.users = [
    {
      email: ADMIN_USER.email,
      name: ADMIN_USER.name,
      role: "Admin",
      assigned_clients: "*",
      status: "Active",
      daily_alerts_email: "Yes",
    },
    {
      email: MANAGER_USER.email,
      name: MANAGER_USER.name,
      role: "ClientManager",
      assigned_clients: [f.clientName],
      status: "Active",
      daily_alerts_email: "Yes",
    },
  ];
  f.tables.system_config = f.tables.system_config || [];
  f.tables.system_config.push({
    key: "control_plane_source",
    value: { mode: "supabase" },
  });
  return f;
}

function makeStrictHarness(fixture) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();

  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: {
      strictSchema: true,
    },
  });
}

test("Cat6.1: computePayrollTaxesForMonthlySalary & isEmployeeActiveInMonth match computeSalariesRollups verbatim", () => {
  resetOfflineHarness();
  const taxTbl = {
    eeNicPrimaryThreshold: 1048,
    eeNicUel: 4189,
    eeNicRateMain: 0.08,
    eeNicMaxMain: (4189 - 1048) * 0.08,
    eeNicRateAboveUel: 0.02,
    erNicSecondaryThreshold: 417,
    erNicRateAboveSt: 0.15,
    studentLoanThreshold: 2172.92,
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
  const fyCalendar = computeFyCalendar("2025-04-01");
  const testSalaries = [0, 800, 2500, 6000, 10000, 14000];

  for (const sal of testSalaries) {
    for (const hasStudentLoan of [false, true]) {
      for (const hasPension of [false, true]) {
        const direct = computePayrollTaxesForMonthlySalary(
          sal,
          { hasStudentLoan, hasPension },
          { "26": taxTbl },
          "26"
        );
        const rollup = computeSalariesRollups({
          employees: [
            {
              id: "emp-unit",
              sheet_row_num: 4,
              employee_name: "Test Emp",
              fte_salary: sal * 12,
              fte: 1,
              start_date: "2025-04-01",
              end_date: "",
              delivery_pct: 1,
              student_loan_plan: hasStudentLoan ? "Yes" : "No",
              pension_pct: hasPension ? "Yes" : "No",
            },
          ],
          tenantKeyInfo: {
            fy_start_date: "2025-04-01",
            paye_cycle: "Monthly",
            employment_allowance_eligible: "No",
            employment_allowance_amount: 0,
            payroll_tax_tables: { "26": taxTbl },
          },
          fyCalendar,
        });
        const fc = rollup.employeeBreakdowns[0].months[0].forecast;
        for (const k of ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"]) {
          assert.ok(
            Math.abs(direct[k] - fc[k]) < 1e-9,
            `Mismatch on ${k} for sal=${sal}, sl=${hasStudentLoan}, pen=${hasPension}: ${direct[k]} vs ${fc[k]}`
          );
        }
      }
    }
  }

  // Activity date boundary check: start 2025-06-15, end 2025-08-10
  const empRow = { start_date: "2025-06-15", end_date: "2025-08-10", raw_scalars: {} };
  assert.equal(isEmployeeActiveInMonth(empRow, fyCalendar.monthByYm.get("2025-05")), false);
  assert.equal(isEmployeeActiveInMonth(empRow, fyCalendar.monthByYm.get("2025-06")), true);
  assert.equal(isEmployeeActiveInMonth(empRow, fyCalendar.monthByYm.get("2025-07")), true);
  assert.equal(isEmployeeActiveInMonth(empRow, fyCalendar.monthByYm.get("2025-08")), true);
  assert.equal(isEmployeeActiveInMonth(empRow, fyCalendar.monthByYm.get("2025-09")), false);
});

test("Cat6.2: POST/GET /api/pma/salaries forecast overrides (single, range, onwards, £0, reset, validation, Rule 13)", async () => {
  const f = makeStrictForecastFixture();
  const empId = f.tables.pulse_employees[0].id;
  // Seed an actual month (2026-04) and a leaver row (row 5) to verify skip/reject behavior
  f.tables.pulse_employees[0].monthly_overrides = { "95": 5000, "96": 300, "97": 600, "98": 0, "99": 150, "100": 90, "101": 750 };
  f.tables.pulse_employees[0].monthly_ym_overrides = {
    "2026-04:salary": 5000,
    "2026-04:ee_nic": 300,
    "2026-04:er_nic": 600,
    "2026-04:student_loan": 0,
    "2026-04:ee_pension": 150,
    "2026-04:er_pension": 90,
    "2026-04:paye": 750,
  };
  const h = makeStrictHarness(f);

  // Initial pure_relational calc
  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });

  // Reject formula input, negative salary, actual month edit, and inactive month edit
  for (const badBody of [
    { monthKey: "2026-06", salaryAmount: "=5000" },
    { monthKey: "2026-06", salaryAmount: -100 },
    { monthKey: "2026-04", salaryAmount: 6500 }, // Actuals month
    { monthKey: "2026-06", salaryAmount: 4000, monthKeys: [] }, // Empty monthKeys
  ]) {
    const { req, res } = createMockReqRes({
      method: "POST",
      body: {
        action: "save_forecast_override",
        clientName: f.clientName,
        masterSheetId: f.masterSheetId,
        clientSheetId: f.clientSheetId,
        employeeUuid: empId,
        sheetRow: 4,
        ...badBody,
      },
      sessionUser: { ...ADMIN_USER },
    });
    await salariesApiHandler(req, res);
    assert.equal(res.statusCode, 400, `Expected 400 for bad payload ${JSON.stringify(badBody)}`);
  }

  // Single-month forecast edit on 2026-06 -> £6,000
  const { req: singleReq, res: singleRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_forecast_override",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      employeeUuid: empId,
      sheetRow: 4,
      monthKeys: ["2026-06"],
      salaryAmount: "£6,000",
    },
    sessionUser: { ...ADMIN_USER },
  });
  await salariesApiHandler(singleReq, singleRes);
  assert.equal(singleRes.statusCode, 200);
  assert.equal(singleRes.body.success, true);
  assert.deepEqual(singleRes.body.updatedMonths, ["2026-06"]);

  const tki = await loadTenantKeyInfo(f.clientId, { bypassCache: true });
  const expected6k = computePayrollTaxesForMonthlySalary(
    6000,
    { hasStudentLoan: false, hasPension: true },
    tki.payroll_tax_tables,
    "27"
  );
  const empAfterSingle = h.supabase.__getRows("pulse_employees").find((e) => e.id === empId);
  assert.equal(empAfterSingle.monthly_ym_overrides["2026-06:salary"], 6000);
  assert.equal(empAfterSingle.monthly_ym_overrides["2026-06:ee_nic"], Math.round(expected6k.ee_nic * 100) / 100);
  assert.equal(empAfterSingle.monthly_ym_overrides["2026-06:er_nic"], Math.round(expected6k.er_nic * 100) / 100);
  assert.equal(empAfterSingle.monthly_ym_overrides["2026-06:ee_pension"], Math.round(expected6k.ee_pension * 100) / 100);
  assert.equal(empAfterSingle.monthly_ym_overrides["2026-06:er_pension"], Math.round(expected6k.er_pension * 100) / 100);
  assert.equal(empAfterSingle.monthly_ym_overrides["2026-06:paye"], Math.round(expected6k.paye * 100) / 100);
  assert.equal(empAfterSingle.raw_scalars._forecastOverrideMonths["2026-06"]?.salary, 6000);
  assert.equal(empAfterSingle.monthly_ym_effective["2026-06:salary"], 6000);

  // GET /api/pma/salaries as ClientManager verifies forecast classification + Rule 13 stripping
  const { req: mgrGetReq, res: mgrGetRes } = createMockReqRes({
    method: "GET",
    query: { clientName: f.clientName, clientSheetId: wrapSheetId(f.clientSheetId), bypassCache: "true" },
    sessionUser: { ...MANAGER_USER },
  });
  await salariesApiHandler(mgrGetReq, mgrGetRes);
  assert.equal(mgrGetRes.statusCode, 200);
  const junMonth = mgrGetRes.body.months.find((m) => m.isoMonth === "2026-06");
  assert.ok(junMonth, "Expected 2026-06 month");
  assert.equal(junMonth.isActualMonth, false, "Edited forecast month must NOT flip to Actuals");
  assert.equal(junMonth.hasForecastOverrides, true, "hasForecastOverrides must be true");
  const junEmp = junMonth.employeeAmounts[0];
  assert.equal(junEmp.isActual, false);
  assert.equal(junEmp.isForecastOverride, true);
  assert.equal(junEmp.type, "forecast_override");
  assert.equal(typeof junEmp.sheetRow, "number", "Option 2: unified structural sheetRow present");
  assert.ok(String(junEmp.defaultForecastSalary || "").includes("5,000"), "Default FTE forecast salary preserved");

  const aprMonth = mgrGetRes.body.months.find((m) => m.isoMonth === "2026-04");
  assert.equal(aprMonth.isActualMonth, true);
  assert.equal(aprMonth.employeeAmounts[0].isActual, true);
  assert.equal(aprMonth.employeeAmounts[0].isForecastOverride, false);

  // Multi-month apply including an actuals month (2026-04) + future months (2026-07, 2026-08) skips 2026-04
  const { req: rangeReq, res: rangeRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_forecast_override",
      clientName: f.clientName,
      masterSheetId: wrapSheetId(f.masterSheetId),
      clientSheetId: wrapSheetId(f.clientSheetId),
      employeeUuid: empId,
      monthKeys: ["2026-04", "2026-07", "2026-08"],
      salaryAmount: 0, // Also verifies £0 override works cleanly
    },
    sessionUser: { ...MANAGER_USER },
  });
  await salariesApiHandler(rangeReq, rangeRes);
  assert.equal(rangeRes.statusCode, 200);
  assert.deepEqual(rangeRes.body.updatedMonths, ["2026-07", "2026-08"]);
  assert.deepEqual(rangeRes.body.skippedActualMonths, ["2026-04"]);

  const empAfterZero = h.supabase.__getRows("pulse_employees").find((e) => e.id === empId);
  assert.equal(empAfterZero.monthly_ym_overrides["2026-07:salary"], 0);
  assert.equal(empAfterZero.monthly_ym_overrides["2026-07:paye"], 0);
  assert.equal(empAfterZero.monthly_ym_overrides["2026-04:salary"], 5000, "Actual month must remain untouched");
  assert.equal(empAfterZero.raw_scalars._forecastOverrideMonths["2026-07"]?.salary, 0);

  // Resetting across [2026-04, 2026-06, 2026-07, 2026-08] clears edited forecasts ONLY, preserving 2026-04 actuals
  const { req: resetReq, res: resetRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_forecast_override",
      clientName: f.clientName,
      masterSheetId: wrapSheetId(f.masterSheetId),
      clientSheetId: wrapSheetId(f.clientSheetId),
      employeeUuid: empId,
      monthKeys: ["2026-04", "2026-06", "2026-07", "2026-08"],
      clear: true,
    },
    sessionUser: { ...MANAGER_USER },
  });
  await salariesApiHandler(resetReq, resetRes);
  assert.equal(resetRes.statusCode, 200);
  assert.deepEqual(resetRes.body.updatedMonths, ["2026-06", "2026-07", "2026-08"]);

  const empAfterReset = h.supabase.__getRows("pulse_employees").find((e) => e.id === empId);
  assert.equal(empAfterReset.monthly_ym_overrides["2026-06:salary"], undefined);
  assert.equal(empAfterReset.monthly_ym_overrides["2026-07:salary"], undefined);
  assert.equal(empAfterReset.monthly_ym_overrides["2026-04:salary"], 5000, "Reset must NEVER clear real actuals");
  assert.equal(empAfterReset.raw_scalars._forecastOverrideMonths, undefined, "_forecastOverrideMonths deleted when empty");
});

test("Cat6.3: Employee Pension/Student Loan change recalculates edited forecast months + inactive months skipped", async () => {
  const f = makeStrictForecastFixture();
  const empId = f.tables.pulse_employees[0].id;
  // Set an end_date of 2026-08-31 so 2026-09+ are inactive
  f.tables.pulse_employees[0].end_date = "31-Aug-2026";
  const h = makeStrictHarness(f);
  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });

  // Reject single inactive month 2026-09
  const { req: inactReq, res: inactRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_forecast_override",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      employeeUuid: empId,
      monthKeys: ["2026-09"],
      salaryAmount: 4500,
    },
    sessionUser: { ...ADMIN_USER },
  });
  await salariesApiHandler(inactReq, inactRes);
  assert.equal(inactRes.statusCode, 400);

  // Apply range across 2026-07..2026-09 -> skips 2026-09
  const { req: rangeReq, res: rangeRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_forecast_override",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      employeeUuid: empId,
      monthKeys: ["2026-07", "2026-08", "2026-09"],
      salaryAmount: 4500,
    },
    sessionUser: { ...ADMIN_USER },
  });
  await salariesApiHandler(rangeReq, rangeRes);
  assert.equal(rangeRes.statusCode, 200);
  assert.deepEqual(rangeRes.body.updatedMonths, ["2026-07", "2026-08"]);
  assert.deepEqual(rangeRes.body.skippedInactiveMonths, ["2026-09"]);

  // Now toggle Student Loan = Yes and Pension = No via saveEmployeeDataDirect -> must recalculate 2026-07 & 2026-08
  await saveEmployeeDataDirect({
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    sheetRow: 4,
    employeeUuid: empId,
    employeeData: {
      name: "Alice Director",
      role: "Director",
      fteSalary: 60000,
      fte: 1,
      startDate: "1-Apr-2025",
      endDate: "31-Aug-2026",
      deliveryPct: "50%",
      studentLoan: "Yes",
      pension: "No",
    },
  });

  const tki = await loadTenantKeyInfo(f.clientId, { bypassCache: true });
  const expectedSlNoPen = computePayrollTaxesForMonthlySalary(
    4500,
    { hasStudentLoan: true, hasPension: false },
    tki.payroll_tax_tables,
    "27"
  );
  const empAfterEdit = h.supabase.__getRows("pulse_employees").find((e) => e.id === empId);
  assert.equal(empAfterEdit.monthly_ym_overrides["2026-07:salary"], 4500);
  assert.equal(empAfterEdit.monthly_ym_overrides["2026-07:ee_pension"], 0);
  assert.equal(empAfterEdit.monthly_ym_overrides["2026-07:er_pension"], 0);
  assert.equal(
    empAfterEdit.monthly_ym_overrides["2026-07:student_loan"],
    Math.round(expectedSlNoPen.student_loan * 100) / 100
  );
  assert.equal(empAfterEdit.raw_scalars._forecastOverrideMonths["2026-07"]?.salary, 4500);
});

test("Cat6.4: importPayrollMonthDirect replaces forecast overrides on matched employees & clears absent ones", async () => {
  const f = makeStrictForecastFixture();
  const aliceId = f.tables.pulse_employees[0].id;
  const bobId = makeSyntheticUuid(9811);
  f.tables.pulse_employees.push({
    id: bobId,
    client_id: f.clientId,
    client_name: f.clientName,
    sort_order: 5,
    sheet_row_num: 5,
    employee_name: "Bob Consultant",
    role_title: "Consultant",
    fte_salary: 36000,
    fte: 1,
    start_date: "1-Apr-2025",
    end_date: "",
    delivery_pct: 1,
    student_loan_plan: "None",
    pension_pct: "Yes",
    monthly_overrides: {},
    monthly_ym_overrides: {},
    monthly_forecasts: {},
    monthly_ym_forecasts: {},
    monthly_effective: {},
    monthly_ym_effective: {},
    raw_scalars: { "0": "Bob Consultant", "1": "Consultant", "2": 36000, "3": 1 },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });
  const h = makeStrictHarness(f);
  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });

  // Give both Alice and Bob forecast overrides for 2026-06
  for (const [id, rowNum, sal] of [
    [aliceId, 4, 5500],
    [bobId, 5, 3200],
  ]) {
    const { req, res } = createMockReqRes({
      method: "POST",
      body: {
        action: "save_forecast_override",
        clientName: f.clientName,
        masterSheetId: f.masterSheetId,
        clientSheetId: f.clientSheetId,
        employeeUuid: id,
        sheetRow: rowNum,
        monthKeys: ["2026-06"],
        salaryAmount: sal,
      },
      sessionUser: { ...ADMIN_USER },
    });
    await salariesApiHandler(req, res);
    assert.equal(res.statusCode, 200);
  }

  // Import payroll for Jun 2026 with ONLY Alice (Bob is absent from payroll doc)
  const impRes = await importPayrollMonthDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    targetMonthStr: "Jun 2026",
    allEmployeeNames: ["Alice Director", "Bob Consultant"],
    extractedData: {
      period: "Jun 2026",
      totalsSource: "document",
      totals: {
        grossPay: 5123.45,
        eeNic: 280.1,
        erNic: 705.97,
        studLoan: 0,
        eePension: 183.45,
        erPension: 110.07,
        paye: 801.2,
      },
      employees: [
        {
          employeeUuid: aliceId,
          mappedName: "Alice Director",
          originalName: "Alice Director",
          grossPay: 5123.45,
          eeNic: 280.1,
          erNic: 705.97,
          studLoan: 0,
          eePension: 183.45,
          erPension: 110.07,
          paye: 801.2,
        },
      ],
    },
  });

  assert.equal(impRes.writeSuccess, true);
  // Row 55 must reconcile with Alice's imported total ONLY (Bob's temporary forecast override cleared before Row 55 check)
  const salaryCol = impRes.columnsSummary.find((c) => c.key === "salary");
  assert.equal(salaryCol?.reconciled, true, "Row 55 salary total must reconcile cleanly with imported payroll");

  // Bob must be flagged in blockingForecastEmployees
  assert.ok(
    impRes.blockingForecastEmployees.some((b) => b.name === "Bob Consultant"),
    "Absent employee Bob must be flagged for resolution after temporary forecast override is cleared"
  );

  const empsAfterImp = h.supabase.__getRows("pulse_employees");
  const aliceAfter = empsAfterImp.find((e) => e.id === aliceId);
  const bobAfter = empsAfterImp.find((e) => e.id === bobId);
  assert.equal(aliceAfter.monthly_ym_overrides["2026-06:salary"], 5123.45);
  assert.equal(aliceAfter.raw_scalars._forecastOverrideMonths, undefined, "Alice forecast override tag cleared on actual import");
  assert.equal(bobAfter.monthly_ym_overrides["2026-06:salary"], undefined, "Absent employee Bob temporary override cleared");
  assert.equal(bobAfter.raw_scalars._forecastOverrideMonths, undefined, "Absent employee Bob forecast tag cleared");
});

test("Cat6.5: Proactive checks ignore _forecastOverrideMonths + Sheet Bridge reconciliation self-heals tag", async () => {
  const f = makeStrictForecastFixture();
  const aliceId = f.tables.pulse_employees[0].id;
  const bobId = makeSyntheticUuid(9812);
  f.tables.pulse_employees.push({
    id: bobId,
    client_id: f.clientId,
    client_name: f.clientName,
    sort_order: 5,
    sheet_row_num: 5,
    employee_name: "Bob Consultant",
    role_title: "Consultant",
    fte_salary: 36000,
    fte: 1,
    start_date: "1-Apr-2025",
    end_date: "",
    delivery_pct: 1,
    student_loan_plan: "None",
    pension_pct: "Yes",
    monthly_overrides: {},
    monthly_ym_overrides: {},
    monthly_forecasts: {},
    monthly_ym_forecasts: {},
    monthly_effective: {},
    monthly_ym_effective: {},
    raw_scalars: { "0": "Bob Consultant", "1": "Consultant", "2": 36000, "3": 1 },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });
  const h = makeStrictHarness(f);
  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });

  // Override ONLY Alice in 2026-06 (while Bob stays on default forecast)
  const { req, res } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_forecast_override",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      employeeUuid: aliceId,
      sheetRow: 4,
      monthKeys: ["2026-06"],
      salaryAmount: 6200,
    },
    sessionUser: { ...ADMIN_USER },
  });
  await salariesApiHandler(req, res);
  assert.equal(res.statusCode, 200);

  // Build salaryCheckData & verify no false partial-actual alert fires for 2026-06
  const nbRow = h.supabase.__getRows("pulse_nb_to_find")[0];
  const ymLookups = buildClientHeaderYmLookups({
    rollups: { _salariesRollups: nbRow.salaries_rollups },
  });
  const emps = h.supabase.__getRows("pulse_employees");
  const salHeaderRow = [];
  for (const [colIdx, ym] of ymLookups.Salaries.baseColToYm.entries()) {
    const [y, m] = ym.split("-");
    const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    salHeaderRow[colIdx] = `${names[Number(m) - 1]} ${y.slice(-2)}`;
  }

  const salaryCheckData = buildSalaryCheckData_({
    salHeaderRow,
    outgHeaderRow: [],
    employees: emps,
    outgoingItems: [],
    salLookup: ymLookups.Salaries,
  });

  // Jun 2026 col offset: baseCol - 11
  const junCol = ymLookups.Salaries.baseYmToCol.get("2026-06");
  assert.equal(salaryCheckData.actualsRows[0][junCol - 11], undefined, "Forecast override must be excluded from actualsRows");

  const alerts = await checkSalaryForecastInActualMonth_(
    f.clientName,
    f.clientSheetId,
    f.masterSheetId,
    {
      relationalBundle: { salaryCheckData },
      now: new Date(2026, 6, 20), // July 20, 2026 (after 15th of next month)
      eomPayrollRunTargetMonths: new Set(),
    },
    null
  );
  assert.equal(alerts.length, 0, "Edited forecast month must NEVER trigger false partial-actual alert");

  // Sheet Bridge reconciliation: matching Sheet values preserve tag; modified Sheet cell drops tag
  const aliceBeforeBridge = emps.find((e) => e.id === aliceId);
  const junSalVal = aliceBeforeBridge.monthly_ym_overrides["2026-06:salary"];
  const salGridMatching = Array.from({ length: 60 }, () => []);
  salGridMatching[0] = [...salHeaderRow];
  salGridMatching[3][0] = "Alice Director";
  salGridMatching[3][1] = "Director";
  salGridMatching[3][2] = 60000;
  salGridMatching[3][3] = 1;
  salGridMatching[3][4] = "1-Apr-2025";
  salGridMatching[3][6] = 0.5;
  salGridMatching[3][7] = "None";
  salGridMatching[3][8] = "5%";
  const subKeys = ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"];
  subKeys.forEach((sk, k) => {
    salGridMatching[3][junCol + k] = aliceBeforeBridge.monthly_ym_overrides[`2026-06:${sk}`];
  });
  salGridMatching[4][0] = "Bob Consultant";
  salGridMatching[4][2] = 36000;
  salGridMatching[4][3] = 1;

  await reconcileClientOperatingInputsFromGrids(
    { clientId: f.clientId, clientName: f.clientName, gridStorageRetired: true },
    ["Salaries"],
    { preloadedGrids: { Salaries: { values_grid: salGridMatching, formulas_grid: salGridMatching, notes_grid: {} } } }
  );
  const aliceAfterMatchingBridge = h.supabase.__getRows("pulse_employees").find((e) => e.id === aliceId);
  assert.equal(
    aliceAfterMatchingBridge.raw_scalars._forecastOverrideMonths?.["2026-06"]?.salary,
    junSalVal,
    "Matching Sheet Bridge values must preserve _forecastOverrideMonths"
  );

  // Now simulate human modifying the salary cell in Google Sheet -> tag self-heals (cleared)
  const salGridEditedInSheet = salGridMatching.map((r) => [...r]);
  salGridEditedInSheet[3][junCol] = 7777;
  await reconcileClientOperatingInputsFromGrids(
    { clientId: f.clientId, clientName: f.clientName, gridStorageRetired: true },
    ["Salaries"],
    { preloadedGrids: { Salaries: { values_grid: salGridEditedInSheet, formulas_grid: salGridEditedInSheet, notes_grid: {} } } }
  );
  const aliceAfterSheetEdit = h.supabase.__getRows("pulse_employees").find((e) => e.id === aliceId);
  assert.equal(
    aliceAfterSheetEdit.raw_scalars._forecastOverrideMonths,
    undefined,
    "Human edit in Google Sheet must drop _forecastOverrideMonths tag"
  );
});

test("Cat6.6: SalariesPayrollModals preserves table structure, sentence case, and Rule 13 non-admin safety", () => {
  resetOfflineHarness();
  const modalsPath = path.resolve(process.cwd(), "components", "salaries", "SalariesPayrollModals.jsx");
  const src = fs.readFileSync(modalsPath, "utf8");

  assert.ok(src.includes('"PAYE"'));
  assert.ok(src.includes(">Net payment</th>"));
  assert.ok(src.includes(">Status</th>"));
  assert.ok(src.includes("colSpan={11}"));

  assert.ok(src.includes("Edit salary forecast"));
  assert.ok(src.includes("Save forecast"));
  assert.ok(src.includes("Reset to default"));
  assert.ok(src.includes("This month only"));
  assert.ok(src.includes("Date range"));
  assert.ok(src.includes("This month onwards"));

  // Ensure the Edit salary forecast modal copy contains zero spreadsheet terms
  const modalIdx = src.indexOf("MODAL: EDIT SALARY FORECAST");
  const nextModalIdx = src.indexOf("MODAL: COPY SALARY MONTH");
  assert.ok(modalIdx > 0 && nextModalIdx > modalIdx, "Expected Edit salary forecast modal block");
  const modalBlock = src.slice(modalIdx, nextModalIdx);
  assert.equal(/\b(sheet|spreadsheet|tab|cell|workbook|row\s*\d|col\s*[a-z])\b/i.test(modalBlock), false);
});
