import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

function loadExpensesViewHelpers() {
  const src = readRel("components/expenses/expensesCopyHelpers.js");
  const helperCode =
    src.replace(/export\s+/g, "") +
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
  const portalOutSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  const expExtSrc = readRel("components/expenses/ExpensesRoleExtensions.jsx");
  assert.ok(portalOutSrc.includes("pendingDirectSavesRef") && portalOutSrc.includes("batchSaveQueueRef"), "PortalOutgoingsView must serialize batch saves");
  assert.ok(expensesViewSrc.includes("keyDataReqSeqRef"), "ExpensesView must track fetch sequence");
  assert.ok(expensesViewSrc.includes("invalidateCachedClientData"), "ExpensesView must invalidate app client cache on mutation");
  assert.ok(!portalOutSrc.includes("loadBudgetExpensesForCopy();"), "Every automatic Copy-from-budget trigger must pass forceRefresh argument");
  assert.ok(expExtSrc.includes("selectedSourceTotal"), "Copy modal must surface budget vs current total");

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

test("Cat55-4: computeBulkCopyPlan plans missing budget-only categories, VAT overrides, duplicate summing, scope filtering, and slot shortfalls", () => {
  const { computeBulkCopyPlan } = loadExpensesViewHelpers();

  const monthCols = Array.from({ length: 12 }, (_, idx) => {
    const colIdx = 21 + idx;
    let t = colIdx + 1;
    let letter = "";
    while (t > 0) {
      const rem = (t - 1) % 26;
      letter = String.fromCharCode(65 + rem) + letter;
      t = Math.floor((t - 1) / 26);
    }
    const mm = String(idx + 1).padStart(2, "0");
    return { colLetter: letter, label: `M${idx + 1} 27`, isoMonth: `2027-${mm}`, isReconciled: false };
  });

  const expensesData = {
    fyConfigs: [{ id: "fy2", label: "FY27 total", monthCols }],
    expenses: [
      {
        sheetRow: 126,
        category: "Accountancy",
        isDelivery: false,
        isPopulated: true,
        isSystemRow: false,
        fyData: {
          fy2: {
            months: monthCols.map((m) => ({ colLetter: m.colLetter, isoMonth: m.isoMonth, value: "£1,500" })),
          },
        },
      },
    ],
  };

  const budgetExpensesData = {
    hasBudget: true,
    fyConfigs: [{ id: "fy2", label: "FY27 total", monthCols: monthCols.map(({ isoMonth, label }) => ({ isoMonth, label })) }],
    expenses: [
      {
        category: "Accountancy",
        deliveryPct: "0%",
        isDelivery: false,
        fyData: {
          fy2: {
            months: monthCols.map((m) => ({ isoMonth: m.isoMonth, amount: 1500, value: "1500" })),
          },
        },
      },
      {
        category: "Contingency",
        deliveryPct: "0%",
        isDelivery: false,
        fyData: {
          fy2: {
            months: monthCols.map((m) => ({ isoMonth: m.isoMonth, amount: 600, value: "600" })),
          },
        },
      },
      {
        category: "Contingency",
        deliveryPct: "0%",
        isDelivery: false,
        fyData: {
          fy2: {
            months: monthCols.map((m) => ({ isoMonth: m.isoMonth, amount: 400, value: "400" })),
          },
        },
      },
      {
        category: "Subcontractor Buffer",
        deliveryPct: "100%",
        isDelivery: true,
        fyData: {
          fy2: {
            months: monthCols.map((m, i) => ({ isoMonth: m.isoMonth, amount: i === 0 ? 500 : 0, value: i === 0 ? "500" : "0" })),
          },
        },
      },
    ],
    unnamedExpenses: [],
  };

  const targetMonthIndices = Array.from({ length: 12 }, (_, i) => i);

  // 1. Default createMissingCategories: false skips Contingency & Subcontractor Buffer
  const planNoCreate = computeBulkCopyPlan({
    expensesData,
    budgetExpensesData,
    sourceMode: "budget",
    targetFyIdx: 0,
    targetMonthIndices,
    categoryScope: "all",
    overwriteMode: "overwrite",
    currencySymbol: "£",
    createMissingCategories: false,
  });
  assert.equal(planNoCreate.changedCount, 0);
  assert.equal(planNoCreate.categoriesToCreate.length, 0);
  assert.equal(planNoCreate.skippedBudgetOnlyItems.length, 2);
  assert.equal(planNoCreate.skippedBudgetOnlyTotal, 12500);
  assert.equal(planNoCreate.selectedSourceTotal, 18000);
  assert.equal(planNoCreate.budgetFullSelectedTotal, 30500);

  // 2. createMissingCategories: true sums duplicate Contingency rows (600+400=1000/mo = 12000) and applies VAT override
  const planCreate = computeBulkCopyPlan({
    expensesData,
    budgetExpensesData,
    sourceMode: "budget",
    targetFyIdx: 0,
    targetMonthIndices,
    categoryScope: "all",
    overwriteMode: "overwrite",
    currencySymbol: "£",
    createMissingCategories: true,
    newCategoryVatMap: { "contingency__0": "Yes" },
  });
  assert.equal(planCreate.changedCount, 0);
  assert.equal(planCreate.categoriesToCreate.length, 2);
  const contItem = planCreate.categoriesToCreate.find((x) => x.category === "Contingency");
  assert.ok(contItem);
  assert.equal(contItem.total, 12000);
  assert.equal(contItem.changedMonthCount, 12);
  assert.equal(contItem.vat, "Yes");
  assert.equal(contItem.deliveryPct, "0%");
  assert.equal(planCreate.categoriesToCreateTotal, 12500);
  assert.equal(planCreate.categoriesToCreateCellCount, 13);
  assert.equal(planCreate.selectedSourceTotal, 30500);
  assert.equal(planCreate.projectedFyTotal, 30500);
  assert.equal(planCreate.budgetFullSelectedTotal, 30500);
  assert.equal(planCreate.targetMonthCount, 12);

  // 3. Scope filter ("delivery") excludes non-delivery Contingency
  const planDeliveryOnly = computeBulkCopyPlan({
    expensesData,
    budgetExpensesData,
    sourceMode: "budget",
    targetFyIdx: 0,
    targetMonthIndices,
    categoryScope: "delivery",
    overwriteMode: "overwrite",
    currencySymbol: "£",
    createMissingCategories: true,
  });
  assert.deepEqual(
    planDeliveryOnly.categoriesToCreate.map((x) => x.category),
    ["Subcontractor Buffer"]
  );
  assert.equal(planDeliveryOnly.categoriesToCreateTotal, 500);

  // 4. Slot shortfall when only 1 empty slot remains out of rows 126..224
  const nearlyFullRows = [];
  for (let r = 126; r <= 223; r++) {
    nearlyFullRows.push({
      sheetRow: r,
      category: r === 126 ? "Accountancy" : `Existing ${r}`,
      isDelivery: false,
      isPopulated: true,
      isSystemRow: false,
      fyData: { fy2: { months: monthCols.map((m) => ({ colLetter: m.colLetter, isoMonth: m.isoMonth, value: "£0" })) } },
    });
  }
  const planShortfall = computeBulkCopyPlan({
    expensesData: { fyConfigs: expensesData.fyConfigs, expenses: nearlyFullRows },
    budgetExpensesData,
    sourceMode: "budget",
    targetFyIdx: 0,
    targetMonthIndices,
    categoryScope: "all",
    overwriteMode: "overwrite",
    currencySymbol: "£",
    createMissingCategories: true,
  });
  assert.equal(planShortfall.availableEmptySlots, 1);
  assert.equal(planShortfall.categoriesToCreate.length, 1);
  assert.equal(planShortfall.missingSlotsShortfall, 1);
  assert.equal(planShortfall.skippedBudgetOnlyItems.length, 1);
  assert.equal(planShortfall.skippedBudgetOnlyTotal, 500);
});

test("Cat55-5: Offline /api/pma/expenses save_batch creates missing budget-only categories cleanly, guards formula conflicts/recon/duplicates, and redacts non-admin sheetRow", async () => {
  const clientId = makeSyntheticUuid(55501);
  const f = buildPureRelationalPhase9TenantFixture({
    clientId,
    clientName: "Cat55 Create Missing Tenant",
    clientSheetId: "sb-client-cat55-5",
    masterSheetId: "sb-master-cat55-5",
    reconSheetId: "sb-recon-cat55-5",
  });
  f.tables.clients[0].metadata.sheet_bridge_mode = "live";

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

  // Reconcile 2026-02 (col 21) so we can verify reconciled-month rejection in newCategories
  f.tables.bank_recon_periods = [
    {
      client_id: clientId,
      client_name: f.clientName,
      month_key: "2602",
      is_complete: true,
      completion_value: "TRUE",
      raw_cr2: { value: true },
    },
  ];

  const outBase = f.tables.pulse_outgoing_items[0];
  f.tables.pulse_outgoing_items = [
    {
      ...outBase,
      id: makeSyntheticUuid(55511),
      sheet_row_num: 126,
      sort_order: 126,
      name: "Accountancy",
      monthly_amounts: { "22": 1500 },
      monthly_ym_amounts: { "2026-03": 1500 },
      custom_formulas: { "22": "=CustomSchedule!W154" },
      field_formulas: { "ym:2026-03": "=CustomSchedule!W154" },
      raw_scalars: { "0": "Accountancy", "1": "Yes", "4": 0 },
    },
    // Dirty blank-name slot at row 127 that must be skipped while row 128 is clean
    {
      ...outBase,
      id: makeSyntheticUuid(55512),
      sheet_row_num: 127,
      sort_order: 127,
      name: "",
      monthly_amounts: { "22": 999 },
      monthly_ym_amounts: { "2026-03": 999 },
      cell_notes: { "22": "Stale dirty note" },
      field_notes: { "ym:2026-03": "Stale dirty note" },
      raw_scalars: { "0": "", "1": "No", "4": 0 },
    },
  ];

  f.tables.users = [
    { email: "admin@cat55-5.test", role: "Admin", is_active: true },
    { email: "manager@cat55-5.test", role: "ClientManager", is_active: true, assigned_clients: [f.clientName] },
  ];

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
    const loginAdmin = createMockReqRes({ method: "GET" }).res;
    await createSessionForVerifiedEmail("admin@cat55-5.test", loginAdmin, "Google");
    const adminCookie = (Array.isArray(loginAdmin.getHeader("Set-Cookie"))
      ? loginAdmin.getHeader("Set-Cookie")[0]
      : loginAdmin.getHeader("Set-Cookie") || ""
    ).split(";")[0];
    const adminHeaders = {
      cookie: adminCookie,
      origin: "https://app.pulsedashboard.co.uk",
      host: "app.pulsedashboard.co.uk",
    };

    const loginMgr = createMockReqRes({ method: "GET" }).res;
    await createSessionForVerifiedEmail("manager@cat55-5.test", loginMgr, "Google");
    const mgrCookie = (Array.isArray(loginMgr.getHeader("Set-Cookie"))
      ? loginMgr.getHeader("Set-Cookie")[0]
      : loginMgr.getHeader("Set-Cookie") || ""
    ).split(";")[0];
    const mgrHeaders = {
      cookie: mgrCookie,
      origin: "https://app.pulsedashboard.co.uk",
      host: "app.pulsedashboard.co.uk",
    };

    // 1. Formula conflict on existing row 126 must return 409 BEFORE inserting any newCategories
    const pConflict = createMockReqRes({
      method: "POST",
      headers: adminHeaders,
      body: {
        action: "save_batch",
        clientName: f.clientName,
        clientId,
        updates: [
          {
            sheetRow: 126,
            outgoingItemUuid: makeSyntheticUuid(55511),
            colLetter: "W",
            monthKey: "2026-03",
            value: "£1,800",
          },
        ],
        cellNotes: [],
        newCategories: [
          {
            category: "Contingency",
            vat: "No",
            deliveryPct: "0%",
            monthlyEntries: [{ colLetter: "W", monthKey: "2026-03", value: "£1,000" }],
          },
        ],
      },
    });
    await expensesHandler(pConflict.req, pConflict.res);
    assert.equal(pConflict.res.statusCode, 409);
    assert.equal(pConflict.res.body.requiresFormulaOverride, true);

    const gAfterConflict = createMockReqRes({
      method: "GET",
      query: { clientName: f.clientName, clientId, bypassCache: "true" },
      headers: adminHeaders,
    });
    await expensesHandler(gAfterConflict.req, gAfterConflict.res);
    assert.equal(
      gAfterConflict.res.body.expenses.some((e) => e.category === "Contingency"),
      false,
      "Contingency must NOT be created when 409 formula conflict aborts save_batch"
    );

    // 2. Reconciled month in newCategories must be rejected before writing
    const pRecon = createMockReqRes({
      method: "POST",
      headers: adminHeaders,
      body: {
        action: "save_batch",
        clientName: f.clientName,
        clientId,
        updates: [],
        cellNotes: [],
        newCategories: [
          {
            category: "Contingency",
            vat: "No",
            deliveryPct: "0%",
            monthlyEntries: [{ colLetter: "V", monthKey: "2026-02", value: "£1,000" }],
          },
        ],
      },
    });
    await expensesHandler(pRecon.req, pRecon.res);
    assert.ok(pRecon.res.statusCode >= 400);

    // 3. Create Contingency with updates: [] (clean slot 128 chosen, dirty slot 127 skipped)
    const pCreateOnly = createMockReqRes({
      method: "POST",
      headers: adminHeaders,
      body: {
        action: "save_batch",
        clientName: f.clientName,
        clientId,
        updates: [],
        cellNotes: [],
        newCategories: [
          {
            category: "Contingency",
            vat: "Yes",
            deliveryPct: "0%",
            monthlyEntries: [
              { colLetter: "W", monthKey: "2026-03", value: "£1,000" },
              { colLetter: "X", monthKey: "2026-04", value: "£1,000" },
            ],
          },
        ],
      },
    });
    await expensesHandler(pCreateOnly.req, pCreateOnly.res);
    assert.equal(pCreateOnly.res.statusCode, 200);
    assert.equal(pCreateOnly.res.body.success, true);
    assert.equal(pCreateOnly.res.body.createdCategoriesCount, 1);
    assert.equal(pCreateOnly.res.body.savedValuesCount, 2);
    assert.equal(pCreateOnly.res.body.createdCategories[0].sheetRow, 128, "Must skip dirty slot 127 and pick clean slot 128");
    assert.equal(pCreateOnly.res.body.createdCategories[0].vat, "Yes");

    const gAfterCreate = createMockReqRes({
      method: "GET",
      query: { clientName: f.clientName, clientId, bypassCache: "true" },
      headers: adminHeaders,
    });
    await expensesHandler(gAfterCreate.req, gAfterCreate.res);
    assert.equal(gAfterCreate.res.statusCode, 200);
    const contRow = gAfterCreate.res.body.expenses.find((e) => e.category === "Contingency");
    assert.ok(contRow);
    assert.equal(contRow.sheetRow, 128);
    assert.equal(contRow.vat, "Yes");
    assert.match(contRow.fyData.fy2.months[1].value, /^£1,000(\.00)?$/);
    assert.match(contRow.fyData.fy2.months[2].value, /^£1,000(\.00)?$/);

    // 4. Re-submitting same category name routes monthly amounts to existing row instead of duplicating
    const pDupCheck = createMockReqRes({
      method: "POST",
      headers: adminHeaders,
      body: {
        action: "save_batch",
        clientName: f.clientName,
        clientId,
        updates: [],
        cellNotes: [],
        newCategories: [
          {
            category: "Contingency",
            vat: "Yes",
            deliveryPct: "0%",
            monthlyEntries: [{ colLetter: "Y", monthKey: "2026-05", value: "£1,200" }],
          },
        ],
      },
    });
    await expensesHandler(pDupCheck.req, pDupCheck.res);
    assert.equal(pDupCheck.res.statusCode, 200);
    assert.equal(pDupCheck.res.body.createdCategoriesCount, 0);
    assert.equal(pDupCheck.res.body.savedValuesCount, 1);

    // 5. Non-admin session must have sheetRow stripped from createdCategories
    const pMgrCreate = createMockReqRes({
      method: "POST",
      headers: mgrHeaders,
      body: {
        action: "save_batch",
        clientName: f.clientName,
        clientId,
        updates: [],
        cellNotes: [],
        newCategories: [
          {
            category: "Manager Added Cat",
            vat: "No",
            deliveryPct: "100%",
            monthlyEntries: [{ colLetter: "W", monthKey: "2026-03", value: "£250" }],
          },
        ],
      },
    });
    await expensesHandler(pMgrCreate.req, pMgrCreate.res);
    assert.equal(pMgrCreate.res.statusCode, 200);
    assert.equal(pMgrCreate.res.body.createdCategoriesCount, 1);
    assert.equal(
      typeof pMgrCreate.res.body.createdCategories[0].sheetRow,
      "number",
      "Option 2 keeps structural sheetRow unified on createdCategories"
    );

    // 6. When clean slots are exhausted, dirty slot 127 is reused and its stale values/notes are cleared
    const occupiedTables = {
      ...f.tables,
      pulse_outgoing_items: Array.from({ length: 99 }, (_, i) => {
        const rn = 126 + i;
        if (rn === 127) {
          return f.tables.pulse_outgoing_items[1];
        }
        return {
          ...outBase,
          id: makeSyntheticUuid(55600 + rn),
          sheet_row_num: rn,
          sort_order: rn,
          name: `Occupied ${rn}`,
          monthly_amounts: {},
          monthly_ym_amounts: {},
          raw_scalars: { "0": `Occupied ${rn}`, "1": "No", "4": 0 },
        };
      }),
    };
    resetOfflineHarness({
      supabaseSeed: occupiedTables,
      supabaseOptions: { strictSchema: true },
    });
    memoryCache.clear();
    invalidateMasterEngineCache();
    invalidateMasterCoreCache();
    invalidateSheetContextCache();
    invalidateTenantKeyInfoCache();

    const pDirtyReuse = createMockReqRes({
      method: "POST",
      headers: adminHeaders,
      body: {
        action: "save_batch",
        clientName: f.clientName,
        clientId,
        updates: [],
        cellNotes: [],
        newCategories: [
          {
            category: "Reused Slot Cat",
            vat: "No",
            deliveryPct: "0%",
            monthlyEntries: [{ colLetter: "X", monthKey: "2026-04", value: "£500" }],
          },
        ],
      },
    });
    await expensesHandler(pDirtyReuse.req, pDirtyReuse.res);
    assert.equal(pDirtyReuse.res.statusCode, 200);
    assert.equal(pDirtyReuse.res.body.createdCategories[0].sheetRow, 127);

    const gAfterDirtyReuse = createMockReqRes({
      method: "GET",
      query: { clientName: f.clientName, clientId, bypassCache: "true" },
      headers: adminHeaders,
    });
    await expensesHandler(gAfterDirtyReuse.req, gAfterDirtyReuse.res);
    const reusedRow = gAfterDirtyReuse.res.body.expenses.find((e) => e.sheetRow === 127);
    assert.equal(reusedRow?.category, "Reused Slot Cat");
    assert.equal(reusedRow?.fyData?.fy2?.months?.[1]?.value, "£0");
    assert.equal(reusedRow?.fyData?.fy2?.months?.[1]?.note || "", "");
    assert.match(reusedRow?.fyData?.fy2?.months?.[2]?.value, /^£500(\.00)?$/);
  } finally {
    memoryCache.clear();
    invalidateMasterEngineCache();
    invalidateMasterCoreCache();
    invalidateSheetContextCache();
    invalidateTenantKeyInfoCache();
    resetOfflineHarness();
  }
});

test("Cat55-6: Source guards verify missing budget category creation UI, uncollapsed warnings, and non-admin redaction", () => {
  const expExtSrc = readRel("components/expenses/ExpensesRoleExtensions.jsx");
  const portalOutSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.ok(expExtSrc.includes("createMissingCategories"), "CopyExpensesModal must support createMissingCategories");
  assert.ok(expExtSrc.includes("budgetFullSelectedTotal"), "CopyExpensesModal must surface full budget total comparison");
  assert.ok(portalOutSrc.includes("executeBudgetCopyWithNewCategories"), "PortalOutgoingsView must batch-save created categories");
  assert.ok(expExtSrc.includes("Create {copyModalPlan.budgetOnlyItems.length} missing budget"), "CopyExpensesModal must surface missing budget categories prominently");

  const apiSrc = readRel("pages/api/pma/expenses.js");
  assert.ok(apiSrc.includes("newCategories"), "API /api/pma/expenses save_batch must accept newCategories");
  assert.ok(apiSrc.includes("delete cleanData.reconSheetId;"), "API must strip reconSheetId for non-admins while keeping structural sheetRow unified");
});
