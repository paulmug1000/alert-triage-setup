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
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");

const salariesApiHandler = (await import("../../pages/api/pma/salaries.js")).default;

const ADMIN_USER = {
  email: "sal-act-admin@pulsedashboard.co.uk",
  name: "Salary Actuals Admin",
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
  email: "sal-act-manager@pulsedashboard.co.uk",
  name: "Salary Actuals Manager",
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

const READONLY_USER = {
  ...ADMIN_USER,
  email: "sal-act-readonly@pulsedashboard.co.uk",
  isReadOnly: true,
};

function makeTwoEmployeeFixture() {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_cash_adjustments = (f.tables.pulse_cash_adjustments || []).map((row) => ({
    ...row,
    section_key: Number(row.sheet_row_num) >= 43 ? "secondary" : "primary",
  }));
  f.tables.pulse_jobs = (f.tables.pulse_jobs || []).map((job) => ({
    ...job,
    raw_scalars: {},
  }));

  const aliceId = f.tables.pulse_employees[0].id;
  const bobId = makeSyntheticUuid(7702);
  f.tables.pulse_employees.push({
    id: bobId,
    client_id: f.clientId,
    client_name: f.clientName,
    sort_order: 1,
    sheet_row_num: 5,
    employee_name: "Bob Consultant",
    role_title: "Consultant",
    fte_salary: 36000,
    fte: 1,
    start_date: "1-Apr-2025",
    end_date: "",
    delivery_pct: 1,
    student_loan_plan: "No",
    pension_pct: "Yes",
    monthly_overrides: {},
    monthly_ym_overrides: {},
    monthly_forecasts: {},
    monthly_ym_forecasts: {},
    monthly_effective: {},
    monthly_ym_effective: {},
    raw_scalars: {},
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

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
    {
      email: READONLY_USER.email,
      name: READONLY_USER.name,
      role: "Admin",
      assigned_clients: "*",
      status: "Active",
      daily_alerts_email: "Yes",
    },
  ];
  f.tables.system_config = f.tables.system_config || [];
  f.tables.system_config.push({
    key: "control_plane_source",
    value: { mode: "supabase" },
  });
  return { f, aliceId, bobId };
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

test("Cat6.7: Batch edit actuals for a previous month updates DB, recalculates totals/summary, and preserves Rule 13", async () => {
  const { f, aliceId, bobId } = makeTwoEmployeeFixture();
  // Seed April 2025 (first month of FY starting Apr 2025 -> col 11..17) actuals for Alice & Bob
  f.tables.pulse_employees[0].monthly_overrides = {
    "11": 5000,
    "12": 250,
    "13": 550,
    "14": 0,
    "15": 150,
    "16": 90,
    "17": 800,
  };
  f.tables.pulse_employees[0].monthly_ym_overrides = {
    "2025-04:salary": 5000,
    "2025-04:ee_nic": 250,
    "2025-04:er_nic": 550,
    "2025-04:student_loan": 0,
    "2025-04:ee_pension": 150,
    "2025-04:er_pension": 90,
    "2025-04:paye": 800,
  };
  f.tables.pulse_employees[1].monthly_overrides = {
    "11": 3000,
    "12": 150,
    "13": 350,
    "14": 50,
    "15": 100,
    "16": 60,
    "17": 400,
  };
  f.tables.pulse_employees[1].monthly_ym_overrides = {
    "2025-04:salary": 3000,
    "2025-04:ee_nic": 150,
    "2025-04:er_nic": 350,
    "2025-04:student_loan": 50,
    "2025-04:ee_pension": 100,
    "2025-04:er_pension": 60,
    "2025-04:paye": 400,
  };

  const h = makeStrictHarness(f);
  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });

  // ClientManager edits 2025-04 actuals with wrapped sheet IDs and NO sheetRow / colLetterStart:
  // - Alice: 2-decimal amounts + negative PAYE tax rebate (-120.50)
  // - Bob: zeroed out [0, 0, 0, 0, 0, 0, 0]
  const { req: postReq, res: postRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_actuals_batch",
      clientName: f.clientName,
      masterSheetId: wrapSheetId(f.masterSheetId),
      clientSheetId: wrapSheetId(f.clientSheetId),
      monthKey: "2025-04",
      monthLabel: "Apr 25",
      entries: [
        {
          employeeUuid: aliceId,
          employeeName: "Alice Director",
          amounts: [5250.75, 260.25, 580.1, 0, 160.5, 96.3, -120.5],
        },
        {
          employeeUuid: bobId,
          employeeName: "Bob Consultant",
          amounts: [0, 0, 0, 0, 0, 0, 0],
        },
      ],
    },
    sessionUser: { ...MANAGER_USER },
  });
  await salariesApiHandler(postReq, postRes);
  assert.equal(postRes.statusCode, 200);
  assert.equal(postRes.body.success, true);
  assert.equal(postRes.body.updatedCount, 2);
  assert.equal(postRes.body.clearedCount, 0);

  const alice = h.supabase.__getRows("pulse_employees").find((e) => e.id === aliceId);
  const bob = h.supabase.__getRows("pulse_employees").find((e) => e.id === bobId);
  assert.equal(alice.monthly_ym_overrides["2025-04:salary"], 5250.75);
  assert.equal(alice.monthly_ym_overrides["2025-04:paye"], -120.5);
  assert.equal(alice.monthly_overrides["11"], 5250.75);
  assert.equal(alice.monthly_overrides["17"], -120.5);
  assert.equal(alice.monthly_ym_effective["2025-04:salary"], 5250.75);
  assert.equal(bob.monthly_ym_overrides["2025-04:salary"], 0);
  assert.equal(bob.monthly_ym_overrides["2025-04:paye"], 0);
  assert.equal(bob.monthly_ym_effective["2025-04:salary"], 0);

  // Verify GET /api/pma/salaries returns recalculated figures & strips coords for ClientManager
  const { req: getReq, res: getRes } = createMockReqRes({
    method: "GET",
    query: { clientName: f.clientName, clientSheetId: wrapSheetId(f.clientSheetId), bypassCache: "true" },
    sessionUser: { ...MANAGER_USER },
  });
  await salariesApiHandler(getReq, getRes);
  assert.equal(getRes.statusCode, 200);

  const apr = getRes.body.months.find((m) => m.isoMonth === "2025-04");
  assert.ok(apr, "Expected Apr 25 month");
  assert.equal(getRes.body.masterSheetId, undefined, "Rule 13: masterSheetId stripped for non-admin");
  assert.equal(apr.isActualMonth, true);

  const aprAlice = apr.employeeAmounts.find((e) => e.employeeUuid === aliceId);
  const aprBob = apr.employeeAmounts.find((e) => e.employeeUuid === bobId);
  assert.equal(aprAlice.isActual, true);
  assert.equal(typeof aprAlice.sheetRow, "number", "Option 2: unified structural sheetRow present");
  assert.equal(aprAlice.salary, "£5,250.75");
  assert.equal(aprAlice.paye, "-£120.50");
  // Net = 5250.75 - 260.25 - 0 - 160.50 - (-120.50) = 4950.50
  assert.equal(aprAlice.netPayment, "£4,950.50");
  assert.equal(aprBob.isActual, true);
  assert.equal(aprBob.netPayment, "£0.00");
  assert.equal(apr.netPaymentTotals.all, "£4,950.50");
  // M0 bank payroll outflow (R73) uses salary - ee_nic - er_pension - paye = 5250.75 - 260.25 - 96.30 - (-120.50) = 5014.70
  assert.equal(apr.summary.totalLeavingBankPayroll, "£5,014.70");
});

test("Cat6.8: Converting edited forecast to actual leaves untouched forecast employees intact, and clear reverts to forecast", async () => {
  const { f, aliceId, bobId } = makeTwoEmployeeFixture();
  // Seed Alice in 2026-06 as an edited forecast (raw_scalars._forecastOverrideMonths)
  f.tables.pulse_employees[0].monthly_overrides = {
    "109": 6100,
    "110": 310,
    "111": 700,
    "112": 0,
    "113": 180,
    "114": 108,
    "115": 1100,
  };
  f.tables.pulse_employees[0].monthly_ym_overrides = {
    "2026-06:salary": 6100,
    "2026-06:ee_nic": 310,
    "2026-06:er_nic": 700,
    "2026-06:student_loan": 0,
    "2026-06:ee_pension": 180,
    "2026-06:er_pension": 108,
    "2026-06:paye": 1100,
  };
  f.tables.pulse_employees[0].raw_scalars = {
    _forecastOverrideMonths: { "2026-06": { salary: 6100 } },
  };

  const h = makeStrictHarness(f);
  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });

  // Save ONLY Alice as actual in 2026-06 (Bob untouched -> remains Forecast)
  const { req: convertReq, res: convertRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_actuals_batch",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      monthKey: "2026-06",
      entries: [
        {
          employeeUuid: aliceId,
          employeeName: "Alice Director",
          amounts: [6400, 320, 740, 0, 190, 114, 1200],
        },
      ],
    },
    sessionUser: { ...ADMIN_USER },
  });
  await salariesApiHandler(convertReq, convertRes);
  assert.equal(convertRes.statusCode, 200);

  const aliceConverted = h.supabase.__getRows("pulse_employees").find((e) => e.id === aliceId);
  const bobUntouched = h.supabase.__getRows("pulse_employees").find((e) => e.id === bobId);
  assert.equal(aliceConverted.raw_scalars._forecastOverrideMonths, undefined, "Converted actual must clear _forecastOverrideMonths");
  assert.equal(aliceConverted.monthly_ym_overrides["2026-06:salary"], 6400);
  assert.equal(Object.keys(bobUntouched.monthly_ym_overrides || {}).length, 0, "Untouched employee must stay on forecast");

  const { req: getAfterConvertReq, res: getAfterConvertRes } = createMockReqRes({
    method: "GET",
    query: { clientName: f.clientName, clientSheetId: f.clientSheetId, bypassCache: "true" },
    sessionUser: { ...ADMIN_USER },
  });
  await salariesApiHandler(getAfterConvertReq, getAfterConvertRes);
  const junAfterConvert = getAfterConvertRes.body.months.find((m) => m.isoMonth === "2026-06");
  assert.equal(junAfterConvert.isActualMonth, true);
  assert.equal(junAfterConvert.employeeAmounts.find((e) => e.employeeUuid === aliceId).isActual, true);
  assert.equal(junAfterConvert.employeeAmounts.find((e) => e.employeeUuid === bobId).isActual, false);

  // Now clear Alice's 2026-06 actuals -> all 7 keys removed, reverts to FTE forecast (£5,000/mo)
  const { req: clearReq, res: clearRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_actuals_batch",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      monthKey: "2026-06",
      entries: [{ employeeUuid: aliceId, clear: true }],
    },
    sessionUser: { ...ADMIN_USER },
  });
  await salariesApiHandler(clearReq, clearRes);
  assert.equal(clearRes.statusCode, 200);
  assert.equal(clearRes.body.clearedCount, 1);

  const aliceCleared = h.supabase.__getRows("pulse_employees").find((e) => e.id === aliceId);
  for (const sub of ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"]) {
    assert.equal(aliceCleared.monthly_ym_overrides?.[`2026-06:${sub}`], undefined, `Cleared ${sub} must be removed`);
  }
  assert.equal(aliceCleared.monthly_ym_effective["2026-06:salary"], 5000, "Cleared month must revert to FTE forecast");

  const { req: getAfterClearReq, res: getAfterClearRes } = createMockReqRes({
    method: "GET",
    query: { clientName: f.clientName, clientSheetId: f.clientSheetId, bypassCache: "true" },
    sessionUser: { ...ADMIN_USER },
  });
  await salariesApiHandler(getAfterClearReq, getAfterClearRes);
  const junAfterClear = getAfterClearRes.body.months.find((m) => m.isoMonth === "2026-06");
  assert.equal(junAfterClear.isActualMonth, false);
  assert.equal(junAfterClear.employeeAmounts.find((e) => e.employeeUuid === aliceId).isActual, false);
});

test("Cat6.9: Validation, read-only guard, and formula conflict confirmation for save_actuals_batch", async () => {
  const { f, aliceId, bobId } = makeTwoEmployeeFixture();
  // Put an existing external-tab custom formula in Alice's Apr 25 Salary cell (col 11)
  f.tables.pulse_employees[0].custom_formulas = { "11": "=PayrollImport!C4" };
  f.tables.pulse_employees[0].field_formulas = { "ym:2025-04:salary": "=PayrollImport!C4" };

  const h = makeStrictHarness(f);
  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });

  // Read-only session rejected with 403
  const { req: roReq, res: roRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_actuals_batch",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      monthKey: "2025-04",
      entries: [{ employeeUuid: bobId, amounts: [3000, 0, 0, 0, 0, 0, 0] }],
    },
    sessionUser: { ...READONLY_USER },
  });
  await salariesApiHandler(roReq, roRes);
  assert.equal(roRes.statusCode, 403);

  // Bad payloads rejected with 400 (formula injection, non-numeric, wrong length, empty, >50, duplicate)
  const tooMany = Array.from({ length: 51 }, () => ({ employeeUuid: bobId, amounts: [0, 0, 0, 0, 0, 0, 0] }));
  const badPayloads = [
    { monthKey: "2025-04", entries: [] },
    { monthKey: "2025-04", entries: tooMany },
    { monthKey: "2025-04", entries: [{ employeeUuid: bobId, amounts: ["=SUM(A1)", 0, 0, 0, 0, 0, 0] }] },
    { monthKey: "2025-04", entries: [{ employeeUuid: bobId, amounts: ["abc", 0, 0, 0, 0, 0, 0] }] },
    { monthKey: "2025-04", entries: [{ employeeUuid: bobId, amounts: [100, 200] }] },
    {
      monthKey: "2025-04",
      entries: [
        { employeeUuid: bobId, amounts: [100, 0, 0, 0, 0, 0, 0] },
        { employeeUuid: bobId, amounts: [200, 0, 0, 0, 0, 0, 0] },
      ],
    },
  ];
  for (const bad of badPayloads) {
    const { req, res } = createMockReqRes({
      method: "POST",
      body: {
        action: "save_actuals_batch",
        clientName: f.clientName,
        masterSheetId: f.masterSheetId,
        clientSheetId: f.clientSheetId,
        ...bad,
      },
      sessionUser: { ...ADMIN_USER },
    });
    await salariesApiHandler(req, res);
    assert.equal(res.statusCode, 400, `Expected 400 for ${JSON.stringify(bad).slice(0, 120)}`);
  }

  // Unknown UUID returns 404
  const { req: missingReq, res: missingRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_actuals_batch",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      monthKey: "2025-04",
      entries: [{ employeeUuid: makeSyntheticUuid(9999), amounts: [0, 0, 0, 0, 0, 0, 0] }],
    },
    sessionUser: { ...ADMIN_USER },
  });
  await salariesApiHandler(missingReq, missingRes);
  assert.equal(missingRes.statusCode, 404);

  // Batch touching Bob + Alice (who has a formula in 2025-04) returns 409 without partial write to Bob
  const { req: conflictReq, res: conflictRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_actuals_batch",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      monthKey: "2025-04",
      entries: [
        { employeeUuid: bobId, amounts: [3100, 100, 200, 0, 90, 54, 410] },
        { employeeUuid: aliceId, amounts: [5300, 250, 550, 0, 150, 90, 820] },
      ],
    },
    sessionUser: { ...ADMIN_USER },
  });
  await salariesApiHandler(conflictReq, conflictRes);
  assert.equal(conflictRes.statusCode, 409);
  assert.equal(conflictRes.body.requiresFormulaOverride, true);

  const bobAfterConflict = h.supabase.__getRows("pulse_employees").find((e) => e.id === bobId);
  assert.equal(
    bobAfterConflict.monthly_ym_overrides?.["2025-04:salary"],
    undefined,
    "409 conflict must abort atomically without partial writes to other rows"
  );

  // Retrying with confirmFormulaOverride: true succeeds and updates both
  const { req: confirmReq, res: confirmRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_actuals_batch",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      monthKey: "2025-04",
      confirmFormulaOverride: true,
      entries: [
        { employeeUuid: bobId, amounts: [3100, 100, 200, 0, 90, 54, 410] },
        { employeeUuid: aliceId, amounts: [5300, 250, 550, 0, 150, 90, 820] },
      ],
    },
    sessionUser: { ...ADMIN_USER },
  });
  await salariesApiHandler(confirmReq, confirmRes);
  assert.equal(confirmRes.statusCode, 200);
  assert.equal(confirmRes.body.updatedCount, 2);

  const aliceConfirmed = h.supabase.__getRows("pulse_employees").find((e) => e.id === aliceId);
  assert.equal(aliceConfirmed.monthly_ym_overrides["2025-04:salary"], 5300);
  assert.equal(aliceConfirmed.custom_formulas?.["11"], undefined, "Confirmed override should clear replaced formula");
});

test("Cat6.10: Salaries Edit actuals UI uses sentence case and zero spreadsheet terms", () => {
  resetOfflineHarness();
  const matrixPath = path.resolve(process.cwd(), "components", "salaries", "SalariesMonthlyMatrix.jsx");
  const modalsPath = path.resolve(process.cwd(), "components", "salaries", "SalariesPayrollModals.jsx");
  const matrixSrc = fs.readFileSync(matrixPath, "utf8");
  const src = fs.readFileSync(modalsPath, "utf8");

  assert.ok(matrixSrc.includes("Edit actuals"));
  assert.ok(src.includes("Edit actuals"));
  assert.ok(src.includes("Save actuals"));
  assert.ok(src.includes("Use forecast"));
  assert.ok(src.includes("Clear all"));
  assert.ok(src.includes("Undo clear all"));
  assert.ok(src.includes("Employer cost:"));
  assert.ok(src.includes("Due to HMRC:"));
  assert.ok(src.includes("Total pension:"));
  assert.ok(src.includes("Net payroll:"));

  const modalStart = src.indexOf("MODAL: EDIT MONTHLY ACTUALS");
  const modalEnd = src.indexOf("MODAL: EDIT SALARY FORECAST");
  assert.ok(modalStart > 0 && modalEnd > modalStart, "Expected Edit monthly actuals modal block");
  const modalBlock = src.slice(modalStart, modalEnd);
  assert.equal(/\b(sheet|spreadsheet|tab|cell|workbook|row\s*\d|col\s*[a-z])\b/i.test(modalBlock), false);
});

test("Cat6.11: Batch clearing all employee actuals reverts month to forecast and SalariesView uses full-width desktop split with wrapped bonus pills", async () => {
  const { f, aliceId, bobId } = makeTwoEmployeeFixture();
  f.tables.pulse_employees[0].monthly_overrides = {
    "11": 5000, "12": 250, "13": 550, "14": 0, "15": 150, "16": 90, "17": 800,
  };
  f.tables.pulse_employees[0].monthly_ym_overrides = {
    "2025-04:salary": 5000, "2025-04:ee_nic": 250, "2025-04:er_nic": 550,
    "2025-04:student_loan": 0, "2025-04:ee_pension": 150, "2025-04:er_pension": 90, "2025-04:paye": 800,
  };
  f.tables.pulse_employees[1].monthly_overrides = {
    "11": 3000, "12": 150, "13": 350, "14": 50, "15": 100, "16": 60, "17": 400,
  };
  f.tables.pulse_employees[1].monthly_ym_overrides = {
    "2025-04:salary": 3000, "2025-04:ee_nic": 150, "2025-04:er_nic": 350,
    "2025-04:student_loan": 50, "2025-04:ee_pension": 100, "2025-04:er_pension": 60, "2025-04:paye": 400,
  };

  const h = makeStrictHarness(f);
  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });

  const { req: clearAllReq, res: clearAllRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_actuals_batch",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      monthKey: "2025-04",
      entries: [
        { employeeUuid: aliceId, clear: true },
        { employeeUuid: bobId, clear: true },
      ],
    },
    sessionUser: { ...ADMIN_USER },
  });
  await salariesApiHandler(clearAllReq, clearAllRes);
  assert.equal(clearAllRes.statusCode, 200);
  assert.equal(clearAllRes.body.clearedCount, 2);

  for (const empId of [aliceId, bobId]) {
    const emp = h.supabase.__getRows("pulse_employees").find((e) => e.id === empId);
    for (const sub of ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"]) {
      assert.equal(emp.monthly_ym_overrides?.[`2025-04:${sub}`], undefined);
    }
  }

  const { req: getReq, res: getRes } = createMockReqRes({
    method: "GET",
    query: { clientName: f.clientName, clientSheetId: f.clientSheetId, bypassCache: "true" },
    sessionUser: { ...ADMIN_USER },
  });
  await salariesApiHandler(getReq, getRes);
  assert.equal(getRes.statusCode, 200);
  const apr = getRes.body.months.find((m) => m.isoMonth === "2025-04");
  assert.equal(apr.isActualMonth, false);

  const viewPath = path.resolve(process.cwd(), "components", "SalariesView.jsx");
  const matrixPath = path.resolve(process.cwd(), "components", "salaries", "SalariesMonthlyMatrix.jsx");
  const viewSrc = fs.readFileSync(viewPath, "utf8");
  const matrixSrc = fs.readFileSync(matrixPath, "utf8");
  assert.ok(viewSrc.includes("pma-salaries-page-container"));
  assert.ok(viewSrc.includes("<PortalSalariesView"));
  assert.ok(viewSrc.includes("showKpis={false}"));
  assert.ok(viewSrc.includes('surface="pma"'));
  assert.ok(matrixSrc.includes("Total cost"));
  assert.ok(matrixSrc.includes("Gross pay"));
  assert.ok(matrixSrc.includes("hasOneOffBonus"));
  assert.ok(matrixSrc.includes("isForecastOverride"));
});
