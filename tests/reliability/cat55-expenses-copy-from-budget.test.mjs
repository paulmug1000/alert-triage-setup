import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function loadExpensesViewHelpers() {
  const src = readRel("components/ExpensesView.jsx");
  const startIdx = src.indexOf("const parseNum =");
  const endIdx = src.indexOf("export default function ExpensesView");
  assert.ok(startIdx > 0 && endIdx > startIdx, "Expected ExpensesView helper block");
  const helperCode =
    src.slice(startIdx, endIdx).replace(/export\s+/g, "") +
    "\nreturn { computeBulkCopyPlan, formatCurrency, formatMoneyRounded, parseNum, detectCurrencySymbol, normalizeExpenseCategoryName };";
  return new Function(helperCode)();
}

const { invalidateMasterEngineCache, invalidateSheetContextCache } = await import(
  "../../services/masterEngineService.js"
);
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache: invalidateMasterCoreCache } = await import("../../services/masterEngineCore.js");
const { memoryCache } = await import("../../services/cacheService.js");
const { createSessionForVerifiedEmail } = await import("../../services/authService.js");
const { saveBudgetBatch } = await import("../../services/budgetPmaService.js");
const { default: expensesHandler } = await import("../../pages/api/pma/expenses.js");

test("Cat55-1: computeBulkCopyPlan compares numeric values rather than formatted decimal suffixes", () => {
  const { computeBulkCopyPlan } = loadExpensesViewHelpers();

  const expensesData = {
    fyConfigs: [
      { id: "fy1", label: "FY26 total", monthCols: [{ colLetter: "G", label: "Feb 25", isoMonth: "2025-02", isReconciled: true }] },
      {
        id: "fy2",
        label: "FY27 total",
        monthCols: [{ colLetter: "AG", label: "Jan 27", isoMonth: "2027-01", isReconciled: false }],
      },
      {
        id: "fy3",
        label: "FY28 total",
        monthCols: [{ colLetter: "AK", label: "Feb 27", isoMonth: "2027-02", isReconciled: false }],
      },
    ],
    expenses: [
      {
        sheetRow: 126,
        category: "Accountancy",
        isDelivery: false,
        isPopulated: true,
        isSystemRow: false,
        fyData: {
          fy2: { months: [{ colLetter: "AG", isoMonth: "2027-01", value: "£1,500" }] },
          fy3: { months: [{ colLetter: "AK", isoMonth: "2027-02", value: "£1,500.00" }] },
        },
      },
      {
        sheetRow: 127,
        category: "Consultancy",
        isDelivery: false,
        isPopulated: true,
        isSystemRow: false,
        fyData: {
          fy2: { months: [{ colLetter: "AG", isoMonth: "2027-01", value: "£1,050" }] },
          fy3: { months: [{ colLetter: "AK", isoMonth: "2027-02", value: "£1,050.00" }] },
        },
      },
      {
        sheetRow: 131,
        category: "Rent",
        isDelivery: false,
        isPopulated: true,
        isSystemRow: false,
        fyData: {
          fy2: { months: [{ colLetter: "AG", isoMonth: "2027-01", value: "£400" }] },
          fy3: { months: [{ colLetter: "AK", isoMonth: "2027-02", value: "£400.00" }] },
        },
      },
    ],
  };

  // Copying Jan 27 (£1,500) -> Feb 27 (£1,500.00) must detect 0 numeric changes
  const monthNoopPlan = computeBulkCopyPlan({
    expensesData,
    sourceMode: "month",
    sourceFyIdx: 1,
    sourceMonthIdx: 0,
    targetFyIdx: 2,
    targetMonthIndices: [0],
    categoryScope: "all",
    overwriteMode: "overwrite",
    currencySymbol: "£",
  });
  assert.equal(monthNoopPlan.changedCount, 0);
  assert.equal(monthNoopPlan.overwrittenNonZeroCount, 0);
  assert.equal(monthNoopPlan.selectedCurrentTotal, 2950);
  assert.equal(monthNoopPlan.selectedSourceTotal, 2950);

  // Copying Budget -> Feb 27 updates only the 2 rows whose numeric amount actually changed
  const budgetExpensesData = {
    hasBudget: true,
    fyConfigs: [{ id: "fy3", label: "FY28 total", monthCols: [{ isoMonth: "2027-02", label: "Feb 27" }] }],
    expenses: [
      {
        category: "Accountancy",
        isDelivery: false,
        fyData: { fy3: { months: [{ isoMonth: "2027-02", amount: 2030, value: "2030" }] } },
      },
      {
        category: "Consultancy",
        isDelivery: false,
        fyData: { fy3: { months: [{ isoMonth: "2027-02", amount: 2150, value: "2150" }] } },
      },
      {
        category: "Rent",
        isDelivery: false,
        fyData: { fy3: { months: [{ isoMonth: "2027-02", amount: 400, value: "400" }] } },
      },
    ],
  };

  const budgetPlan = computeBulkCopyPlan({
    expensesData,
    budgetExpensesData,
    sourceMode: "budget",
    targetFyIdx: 2,
    targetMonthIndices: [0],
    categoryScope: "all",
    overwriteMode: "overwrite",
    currencySymbol: "£",
  });
  assert.equal(budgetPlan.matchedCategoryCount, 3);
  assert.equal(budgetPlan.changedCount, 2, "Unchanged Rent (£400.00 vs 400) must not be marked changed");
  assert.equal(budgetPlan.selectedCurrentTotal, 2950);
  assert.equal(budgetPlan.selectedSourceTotal, 4580);
  assert.deepEqual(
    budgetPlan.changes.map((c) => ({ row: c.sheetRow, col: c.colLetter, val: c.value })),
    [
      { row: 126, col: "AK", val: "£2,030" },
      { row: 127, col: "AK", val: "£2,150" },
    ]
  );
});

test("Cat55-2: Source guards enforce fresh Budget loading, serialized saves, and Budget cache invalidation", () => {
  const expensesViewSrc = readRel("components/ExpensesView.jsx");
  assert.ok(expensesViewSrc.includes("inFlightSavesRef"), "ExpensesView must track in-flight batch saves");
  assert.ok(expensesViewSrc.includes("mutationSeqRef"), "ExpensesView must track local mutation sequence");
  assert.ok(expensesViewSrc.includes("budgetReqSeqRef"), "ExpensesView must sequence budget fetches");
  assert.ok(expensesViewSrc.includes("invalidateCachedClientData"), "ExpensesView must invalidate app client cache on mutation");
  assert.ok(!expensesViewSrc.includes("loadBudgetExpenses();"), "Every automatic Copy-from-budget trigger must pass forceRefresh=true");
  assert.ok(expensesViewSrc.includes("selectedSourceTotal"), "Copy modal must surface budget vs current total");

  const expensesSvcSrc = readRel("services/expensesService.js");
  assert.ok(expensesSvcSrc.includes("ensureRedisConnected"), "expensesService must ensure Redis is connected before cache invalidation");
  assert.ok(expensesSvcSrc.includes("pma_expenses_budget_"), "invalidateExpensesCaches must clear budget expenses cache");

  const budgetSvcSrc = readRel("services/budgetPmaService.js");
  assert.ok(budgetSvcSrc.includes("pma_expenses_budget_"), "Budget mutations must clear pma_expenses_budget_ cache");
});

test("Cat55-3: Full offline /api/pma/expenses Copy-from-budget roundtrip persists and reflects new Budget edits immediately", async () => {
  const { computeBulkCopyPlan, formatCurrency, detectCurrencySymbol } = loadExpensesViewHelpers();

  const clientId = makeSyntheticUuid(55001);
  const f = buildPureRelationalPhase9TenantFixture({
    clientId,
    clientName: "Copy From Budget Tenant",
    clientSheetId: "sb-client-cat55-1",
    masterSheetId: "sb-master-cat55-1",
    reconSheetId: "sb-recon-cat55-1",
  });

  // Build exact 3-FY headers matching Feb 25..Jan 28 at cols 6..17, 21..32, 36..47
  const MONTHS = [];
  const SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  for (let i = 0; i < 36; i++) {
    const dt = new Date(Date.UTC(2025, 1 + i, 1));
    MONTHS.push(`${SHORT[dt.getUTCMonth()]} ${String(dt.getUTCFullYear()).slice(-2)}`);
  }
  const colPositions = [
    ...Array.from({ length: 12 }, (_, i) => 6 + i),
    ...Array.from({ length: 12 }, (_, i) => 21 + i),
    ...Array.from({ length: 12 }, (_, i) => 36 + i),
  ];
  const headerRow = { "0": "Category", "1": "VAT?", "4": "Del", "19": "FY26 total", "34": "FY27 total", "49": "FY28 total" };
  colPositions.forEach((c, idx) => {
    headerRow[String(c)] = MONTHS[idx];
  });

  f.tables.tenant_key_info[0].fy_start_date = "2025-02-01";
  f.tables.pulse_nb_to_find[0].outgoings_rollups = { rowCount: 305, rows: { "0": { ...headerRow } } };
  f.tables.pulse_nb_to_find[0].budget_rollups = { rowCount: 260, rows: { "0": { ...headerRow } } };

  const outBase = f.tables.pulse_outgoing_items[0];
  f.tables.pulse_outgoing_items = [
    {
      ...outBase,
      id: makeSyntheticUuid(55101),
      sheet_row_num: 126,
      sort_order: 126,
      name: "Accountancy",
      monthly_amounts: { "32": 1500, "36": 1500 },
      monthly_ym_amounts: { "2027-01": 1500, "2027-02": 1500 },
      raw_scalars: { "0": "Accountancy", "1": "Yes", "4": 0 },
    },
    {
      ...outBase,
      id: makeSyntheticUuid(55102),
      sheet_row_num: 127,
      sort_order: 127,
      name: "Consultancy",
      monthly_amounts: { "32": 1050, "36": 1050 },
      monthly_ym_amounts: { "2027-01": 1050, "2027-02": 1050 },
      raw_scalars: { "0": "Consultancy", "1": "Yes", "4": 0 },
    },
    {
      ...outBase,
      id: makeSyntheticUuid(55103),
      sheet_row_num: 131,
      sort_order: 131,
      name: "Rent",
      monthly_amounts: { "32": 400, "36": 400 },
      monthly_ym_amounts: { "2027-01": 400, "2027-02": 400 },
      raw_scalars: { "0": "Rent", "1": "No", "4": 0 },
    },
  ];

  const budBase = f.tables.pulse_budget_items[0];
  f.tables.pulse_budget_items = [
    {
      ...budBase,
      id: makeSyntheticUuid(55201),
      section: "expense",
      sheet_row_num: 154,
      sort_order: 154,
      name: "Accountancy",
      monthly_values: { "36": 2030 },
      monthly_ym_values: { "2027-02": 2030 },
      raw_scalars: { "0": "Accountancy", "4": 0 },
    },
    {
      ...budBase,
      id: makeSyntheticUuid(55202),
      section: "expense",
      sheet_row_num: 155,
      sort_order: 155,
      name: "Consultancy",
      monthly_values: { "36": 2150 },
      monthly_ym_values: { "2027-02": 2150 },
      raw_scalars: { "0": "Consultancy", "4": 0 },
    },
    {
      ...budBase,
      id: makeSyntheticUuid(55203),
      section: "expense",
      sheet_row_num: 159,
      sort_order: 159,
      name: "Rent",
      monthly_values: { "36": 400 },
      monthly_ym_values: { "2027-02": 400 },
      raw_scalars: { "0": "Rent", "4": 0 },
    },
  ];

  f.tables.users = [{ email: "admin@cat55.test", role: "Admin", is_active: true }];

  resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });
  memoryCache.clear();
  invalidateMasterEngineCache();
  invalidateMasterCoreCache();
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();

  try {
    const loginRes = createMockReqRes({ method: "GET" }).res;
    await createSessionForVerifiedEmail("admin@cat55.test", loginRes, "Google");
    const setCookie = loginRes.getHeader("Set-Cookie");
    const cookieStr = (Array.isArray(setCookie) ? setCookie[0] : setCookie || "").split(";")[0];
    const headers = {
      cookie: cookieStr,
      origin: "https://app.pulsedashboard.co.uk",
      host: "app.pulsedashboard.co.uk",
    };

    const gExp = createMockReqRes({ method: "GET", query: { clientName: f.clientName, clientId }, headers });
    await expensesHandler(gExp.req, gExp.res);
    assert.equal(gExp.res.statusCode, 200);
    const expensesData = gExp.res.body;

    const gBud = createMockReqRes({
      method: "GET",
      query: { clientName: f.clientName, clientId, mode: "budget", bypassCache: "true" },
      headers,
    });
    await expensesHandler(gBud.req, gBud.res);
    assert.equal(gBud.res.statusCode, 200);
    const budgetExpensesData = gBud.res.body;

    const curSym = detectCurrencySymbol(expensesData);
    const plan = computeBulkCopyPlan({
      expensesData,
      budgetExpensesData,
      sourceMode: "budget",
      targetFyIdx: 2,
      targetMonthIndices: [0],
      categoryScope: "all",
      overwriteMode: "overwrite",
      currencySymbol: curSym,
    });
    assert.equal(plan.changedCount, 2);

    const updates = plan.changes.map((ch) => {
      const exp = expensesData.expenses.find((e) => e.sheetRow === ch.sheetRow);
      const m = exp.fyData[ch.fyId].months.find((x) => x.colLetter === ch.colLetter);
      return {
        sheetRow: ch.sheetRow,
        outgoingItemUuid: exp.outgoingItemUuid,
        colLetter: ch.colLetter,
        monthKey: m.isoMonth,
        value: formatCurrency(ch.value, curSym),
      };
    });

    const pSave = createMockReqRes({
      method: "POST",
      headers,
      body: { action: "save_batch", clientName: f.clientName, clientId, updates, cellNotes: [] },
    });
    await expensesHandler(pSave.req, pSave.res);
    assert.equal(pSave.res.statusCode, 200);
    assert.deepEqual(pSave.res.body, { success: true, savedValuesCount: 2, savedNotesCount: 0 });

    const gAfter = createMockReqRes({
      method: "GET",
      query: { clientName: f.clientName, clientId, bypassCache: "true" },
      headers,
    });
    await expensesHandler(gAfter.req, gAfter.res);
    assert.equal(gAfter.res.statusCode, 200);
    const afterExp = gAfter.res.body.expenses;
    assert.equal(afterExp.find((e) => e.sheetRow === 126)?.fyData?.fy3?.months?.[0]?.value, "£2,030.00");
    assert.equal(afterExp.find((e) => e.sheetRow === 127)?.fyData?.fy3?.months?.[0]?.value, "£2,150.00");
    assert.equal(afterExp.find((e) => e.sheetRow === 131)?.fyData?.fy3?.months?.[0]?.value, "£400.00");

    // Mutate Budget via saveBudgetBatch and verify pma_expenses_budget_ is invalidated even without bypassCache=true
    const budSaveRes = await saveBudgetBatch({
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      updates: [{ sheetRow: 154, colIdx: 36, value: 2500 }],
    });
    assert.equal(budSaveRes.success, true);

    const gBudCachedAfterSave = createMockReqRes({
      method: "GET",
      query: { clientName: f.clientName, clientId, mode: "budget" },
      headers,
    });
    await expensesHandler(gBudCachedAfterSave.req, gBudCachedAfterSave.res);
    assert.equal(gBudCachedAfterSave.res.statusCode, 200);
    const accBud = gBudCachedAfterSave.res.body.expenses.find((e) => e.category === "Accountancy");
    assert.equal(accBud?.fyData?.fy3?.months?.[0]?.amount, 2500);
  } finally {
    memoryCache.clear();
    invalidateMasterEngineCache();
    invalidateMasterCoreCache();
    invalidateSheetContextCache();
    invalidateTenantKeyInfoCache();
    resetOfflineHarness();
  }
});
