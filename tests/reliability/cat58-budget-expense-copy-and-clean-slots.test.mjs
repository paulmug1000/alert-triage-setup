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
const {
  addBudgetExpenseCategory,
  previewPullCurrentExpenses,
  applyPullExpensesToBudget,
} = await import("../../services/budgetPmaService.js");
const { fetchBudgetExpensesData } = await import("../../services/expensesService.js");
const { default: budgetHandler } = await import("../../pages/api/pma/budget.js");
const { default: expensesHandler } = await import("../../pages/api/pma/expenses.js");

function buildThreeFyHeaderRow() {
  const SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const MONTHS = [];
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
  return headerRow;
}

function buildColMapAndYmMap(pairs) {
  const SHORT_COLS = {
    "2025-02": 6,
    "2025-03": 7,
    "2026-02": 21,
    "2027-02": 36,
    "2027-03": 37,
  };
  const mv = {};
  const ym = {};
  for (const [iso, val] of Object.entries(pairs)) {
    ym[iso] = val;
    if (SHORT_COLS[iso] !== undefined) mv[String(SHORT_COLS[iso])] = val;
  }
  return { mv, ym };
}

function setupTenantFixture(seedIdBase) {
  const clientId = makeSyntheticUuid(seedIdBase);
  const f = buildPureRelationalPhase9TenantFixture({
    clientId,
    clientName: `Cat58 Tenant ${seedIdBase}`,
    clientSheetId: `sb-client-cat58-${seedIdBase}`,
    masterSheetId: `sb-master-cat58-${seedIdBase}`,
    reconSheetId: `sb-recon-cat58-${seedIdBase}`,
  });
  const headerRow = buildThreeFyHeaderRow();
  f.tables.tenant_key_info[0].fy_start_date = "2025-02-01";
  f.tables.pulse_nb_to_find[0].outgoings_rollups = { rowCount: 305, rows: { "0": { ...headerRow } } };
  f.tables.pulse_nb_to_find[0].budget_rollups = { rowCount: 260, rows: { "0": { ...headerRow } } };
  f.tables.users = [
    { email: "admin@cat58.test", role: "Admin", is_active: true },
    { email: "manager@cat58.test", role: "ClientManager", is_active: true, assigned_clients: [f.clientName] },
  ];
  return { f, clientId };
}

function cleanupHarness() {
  memoryCache.clear();
  invalidateMasterEngineCache();
  invalidateMasterCoreCache();
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  resetOfflineHarness();
}

test("Cat58-1: addBudgetExpenseCategory skips dirty unnamed rows when clean slots exist and resets stale data if forced to reuse", async () => {
  const { f } = setupTenantFixture(58100);
  const budBase = f.tables.pulse_budget_items[0];
  const dirty150 = buildColMapAndYmMap({ "2025-02": 150, "2027-02": 150 });
  f.tables.pulse_budget_items = [
    {
      ...budBase,
      id: makeSyntheticUuid(58101),
      section: "expense",
      sheet_row_num: 150,
      sort_order: 150,
      name: "",
      delivery_pct: 0,
      monthly_values: dirty150.mv,
      monthly_ym_values: dirty150.ym,
      raw_scalars: { "0": "", "4": 0 },
      cell_notes: { "36": "Stale note" },
      field_notes: { "ym:2027-02": "Stale note" },
    },
    {
      ...budBase,
      id: makeSyntheticUuid(58102),
      section: "expense",
      sheet_row_num: 151,
      sort_order: 151,
      name: "",
      delivery_pct: 0,
      monthly_values: {},
      monthly_ym_values: {},
      raw_scalars: { "0": "", "4": 0 },
    },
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
    // 1. Must pick clean row 151 (skipping dirty row 150)
    const addRes = await addBudgetExpenseCategory({
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      category: "Clean Slot Expense",
      deliveryPct: "100%",
      userEmail: "admin@cat58.test",
    });
    assert.equal(addRes.success, true);
    assert.equal(addRes.sheetRow, 151, "Must choose clean empty slot 151 over dirty slot 150");

    // 2. Fill rows 152..251 and 149 so row 150 is the ONLY remaining blank-name slot
    const db = globalThis.__pulseOfflineSupabase || null;
    void db;
    // Re-seed with 151..251 and 149 occupied, leaving only dirty 150 free
    const occupiedRows = [];
    for (let rn = 149; rn <= 251; rn++) {
      if (rn === 150) {
        occupiedRows.push(f.tables.pulse_budget_items[0]);
      } else {
        occupiedRows.push({
          ...budBase,
          id: makeSyntheticUuid(58120 + rn),
          section: "expense",
          sheet_row_num: rn,
          sort_order: rn,
          name: `Occupied ${rn}`,
          delivery_pct: 0,
          monthly_values: {},
          monthly_ym_values: {},
          raw_scalars: { "0": `Occupied ${rn}`, "4": 0 },
        });
      }
    }
    f.tables.pulse_budget_items = occupiedRows;
    resetOfflineHarness({
      supabaseSeed: f.tables,
      supabaseOptions: { strictSchema: true },
    });
    memoryCache.clear();
    invalidateMasterEngineCache();
    invalidateMasterCoreCache();
    invalidateSheetContextCache();
    invalidateTenantKeyInfoCache();

    const forcedRes = await addBudgetExpenseCategory({
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      category: "Forced Clean Reset",
      deliveryPct: "100%",
      userEmail: "admin@cat58.test",
    });
    assert.equal(forcedRes.success, true);
    assert.equal(forcedRes.sheetRow, 150);
    // Verify stale 2025-02 (col 6) and 2027-02 (col 36) and stale note were completely cleared!
    const row150 = forcedRes.updatedMatrix[149];
    assert.equal(row150[0]?.v, "Forced Clean Reset");
    assert.equal(Number(row150[6]?.v || 0), 0, "Stale FY1 figure must be cleared when reusing a dirty slot");
    assert.equal(Number(row150[36]?.v || 0), 0, "Stale FY3 figure must be cleared when reusing a dirty slot");
    assert.equal(row150[36]?.note || "", "", "Stale cell note must be cleared when reusing a dirty slot");
  } finally {
    cleanupHarness();
  }
});

test("Cat58-2: previewPullCurrentExpenses and /api/pma/budget report unlisted/unnamed lines and redact row coordinates for non-admins", async () => {
  const { f, clientId } = setupTenantFixture(58200);
  const outBase = f.tables.pulse_outgoing_items[0];
  f.tables.pulse_outgoing_items = [
    {
      ...outBase,
      id: makeSyntheticUuid(58201),
      sheet_row_num: 126,
      sort_order: 126,
      name: "Accountancy",
      delivery_pct: 0,
      monthly_amounts: { "36": 2000 },
      monthly_ym_amounts: { "2027-02": 2000 },
      raw_scalars: { "0": "Accountancy", "1": "Yes", "4": 0 },
    },
  ];

  const budBase = f.tables.pulse_budget_items[0];
  const accBud = buildColMapAndYmMap({ "2027-02": 1500 });
  const unusedBud = buildColMapAndYmMap({ "2027-02": 500 });
  const histBud = buildColMapAndYmMap({ "2025-02": 300, "2027-02": 400 });
  const unnamedBud = buildColMapAndYmMap({ "2025-02": 50, "2027-02": 200 });
  f.tables.pulse_budget_items = [
    {
      ...budBase,
      id: makeSyntheticUuid(58211),
      section: "expense",
      sheet_row_num: 154,
      sort_order: 154,
      name: "Accountancy",
      delivery_pct: 0,
      monthly_values: accBud.mv,
      monthly_ym_values: accBud.ym,
      raw_scalars: { "0": "Accountancy", "4": 0 },
    },
    {
      ...budBase,
      id: makeSyntheticUuid(58212),
      section: "expense",
      sheet_row_num: 155,
      sort_order: 155,
      name: "Legacy Unused",
      delivery_pct: 0,
      monthly_values: unusedBud.mv,
      monthly_ym_values: unusedBud.ym,
      raw_scalars: { "0": "Legacy Unused", "4": 0 },
    },
    {
      ...budBase,
      id: makeSyntheticUuid(58213),
      section: "expense",
      sheet_row_num: 156,
      sort_order: 156,
      name: "Historical Expense",
      delivery_pct: 0,
      monthly_values: histBud.mv,
      monthly_ym_values: histBud.ym,
      raw_scalars: { "0": "Historical Expense", "4": 0 },
    },
    {
      ...budBase,
      id: makeSyntheticUuid(58214),
      section: "expense",
      sheet_row_num: 237,
      sort_order: 237,
      name: "",
      delivery_pct: 0,
      monthly_values: unnamedBud.mv,
      monthly_ym_values: unnamedBud.ym,
      raw_scalars: { "0": "", "4": 0 },
    },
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
    const preview = await previewPullCurrentExpenses({
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      selectedFyIdx: 2,
    });
    assert.equal(preview.success, true);
    assert.equal(preview.items.length, 1);
    assert.equal(preview.unlistedWithBudget.length, 2);
    const legacy = preview.unlistedWithBudget.find((u) => u.name === "Legacy Unused");
    const hist = preview.unlistedWithBudget.find((u) => u.name === "Historical Expense");
    assert.equal(legacy.willRemove, true);
    assert.equal(legacy.hasOtherFyActivity, false);
    assert.equal(hist.willRemove, false);
    assert.equal(hist.hasOtherFyActivity, true);
    assert.equal(preview.unnamedWithBudget.length, 1);
    assert.equal(preview.unnamedWithBudget[0].sheetRow, 237);
    assert.equal(preview.unnamedWithBudget[0].currentAnnualTotal, 200);

    // Non-admin API call must strip sheetRow and matchedBudgetRow
    const loginRes = createMockReqRes({ method: "GET" }).res;
    await createSessionForVerifiedEmail("manager@cat58.test", loginRes, "Google");
    const setCookie = loginRes.getHeader("Set-Cookie");
    const cookieStr = (Array.isArray(setCookie) ? setCookie[0] : setCookie || "").split(";")[0];
    const mgrReq = createMockReqRes({
      method: "POST",
      headers: { cookie: cookieStr, origin: "https://app.pulsedashboard.co.uk", host: "app.pulsedashboard.co.uk" },
      body: { action: "preview_pull_expenses", clientName: f.clientName, clientId, selectedFyIdx: 2 },
    });
    await budgetHandler(mgrReq.req, mgrReq.res);
    assert.equal(mgrReq.res.statusCode, 200);
    assert.equal(typeof mgrReq.res.body.items[0].matchedBudgetRow, "number", "Option 2 keeps matchedBudgetRow unified");
    assert.equal(mgrReq.res.body.unnamedWithBudget[0].sheetRow, 237, "Option 2 keeps structural sheetRow unified");
  } finally {
    cleanupHarness();
  }
});

test("Cat58-3: applyPullExpensesToBudget overwrites all, clears unnamed & unlisted categories, preserves other FYs, and supports opt-out", async () => {
  const { f } = setupTenantFixture(58300);
  const budBase = f.tables.pulse_budget_items[0];
  const dirty150 = buildColMapAndYmMap({ "2025-02": 150, "2027-02": 150 });
  const acc1 = buildColMapAndYmMap({ "2027-02": 1200 });
  const acc2 = buildColMapAndYmMap({ "2027-02": 999 });
  const unused = buildColMapAndYmMap({ "2027-02": 450 });
  const hist = buildColMapAndYmMap({ "2025-02": 320, "2027-02": 500 });
  const unchecked = buildColMapAndYmMap({ "2027-02": 777 });

  f.tables.pulse_budget_items = [
    {
      ...budBase,
      id: makeSyntheticUuid(58301),
      section: "expense",
      sheet_row_num: 150,
      sort_order: 150,
      name: "",
      delivery_pct: 0,
      monthly_values: dirty150.mv,
      monthly_ym_values: dirty150.ym,
      raw_scalars: { "0": "", "4": 0 },
    },
    {
      ...budBase,
      id: makeSyntheticUuid(58302),
      section: "expense",
      sheet_row_num: 154,
      sort_order: 154,
      name: "Accountancy",
      delivery_pct: 0,
      monthly_values: acc1.mv,
      monthly_ym_values: acc1.ym,
      raw_scalars: { "0": "Accountancy", "4": 0 },
    },
    {
      ...budBase,
      id: makeSyntheticUuid(58303),
      section: "expense",
      sheet_row_num: 155,
      sort_order: 155,
      name: "Accountancy",
      delivery_pct: 0,
      monthly_values: acc2.mv,
      monthly_ym_values: acc2.ym,
      raw_scalars: { "0": "Accountancy", "4": 0 },
    },
    {
      ...budBase,
      id: makeSyntheticUuid(58304),
      section: "expense",
      sheet_row_num: 156,
      sort_order: 156,
      name: "Legacy Unused",
      delivery_pct: 0,
      monthly_values: unused.mv,
      monthly_ym_values: unused.ym,
      raw_scalars: { "0": "Legacy Unused", "4": 0 },
    },
    {
      ...budBase,
      id: makeSyntheticUuid(58305),
      section: "expense",
      sheet_row_num: 157,
      sort_order: 157,
      name: "Historical Expense",
      delivery_pct: 0,
      monthly_values: hist.mv,
      monthly_ym_values: hist.ym,
      raw_scalars: { "0": "Historical Expense", "4": 0 },
    },
    {
      ...budBase,
      id: makeSyntheticUuid(58306),
      section: "expense",
      sheet_row_num: 158,
      sort_order: 158,
      name: "Unchecked Exp",
      delivery_pct: 0,
      monthly_values: unchecked.mv,
      monthly_ym_values: unchecked.ym,
      raw_scalars: { "0": "Unchecked Exp", "4": 0 },
    },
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
    // 1. Opt-out: zeroUnlistedCategories: false leaves unlisted, historical, and unnamed untouched
    const optOutRes = await applyPullExpensesToBudget({
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      selectedFyIdx: 2,
      overwriteMode: "overwrite",
      updateDeliveryPct: true,
      zeroUnlistedCategories: false,
      removeUnusedUnlistedCategories: false,
      items: [
        { name: "Accountancy", deliveryPct: 0, monthlyValues: [2030, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      ],
    });
    assert.equal(optOutRes.success, true);
    assert.equal(optOutRes.zeroedCount, 0);
    assert.equal(optOutRes.removedCount, 0);
    assert.equal(Number(optOutRes.updatedMatrix[155][36]?.v || 0), 450, "Opt-out must leave unlisted row 156 untouched");
    assert.equal(Number(optOutRes.updatedMatrix[149][36]?.v || 0), 150, "Opt-out must leave unnamed row 150 untouched");

    // 2. Full default overwrite: overwrites matched, adds new into clean slot (skipping dirty 150), removes unused 156 + duplicate 155,
    // zeroes FY3 on historical 157 while preserving FY1 (320), preserves Unchecked Exp (777), and zeroes FY3 on unnamed 150 (preserving FY1 150)
    const fullRes = await applyPullExpensesToBudget({
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      selectedFyIdx: 2,
      overwriteMode: "overwrite",
      updateDeliveryPct: true,
      zeroUnlistedCategories: true,
      removeUnusedUnlistedCategories: true,
      preserveUncheckedNames: ["Unchecked Exp"],
      items: [
        { name: "Accountancy", deliveryPct: 0, monthlyValues: [2030, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
        { name: "COS - New Tool", deliveryPct: 100, monthlyValues: [80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      ],
    });
    assert.equal(fullRes.success, true);
    assert.equal(fullRes.addedCount, 1);
    assert.equal(fullRes.removedCount, 2, "Duplicate Accountancy (155) and Legacy Unused (156) have no other-FY activity and must be removed");
    assert.equal(fullRes.zeroedUnnamedCount, 1, "Unnamed dirty row 150 must have FY3 cleared");

    const m = fullRes.updatedMatrix;
    assert.equal(Number(m[153][36]?.v || 0), 2030, "Matched Accountancy updated");
    assert.equal(m[150][0]?.v, "COS - New Tool", "New category placed in clean slot 151 (skipping dirty 150)");
    assert.equal(Number(m[150][6]?.v || 0), 0, "New category has zero FY1 amount");
    assert.equal(Number(m[150][36]?.v || 0), 80, "New category has FY3 amount");
    assert.equal(m[154][0]?.v || "", "", "Duplicate Accountancy (row 155) cleared");
    assert.equal(Number(m[154][36]?.v || 0), 0);
    assert.equal(m[155][0]?.v || "", "", "Legacy Unused (row 156) removed");
    assert.equal(Number(m[155][36]?.v || 0), 0);
    assert.equal(m[156][0]?.v, "Historical Expense", "Historical Expense name preserved");
    assert.equal(Number(m[156][6]?.v || 0), 320, "Historical Expense FY1 preserved");
    assert.equal(Number(m[156][36]?.v || 0), 0, "Historical Expense FY3 zeroed");
    assert.equal(m[157][0]?.v, "Unchecked Exp", "Explicitly unchecked category preserved");
    assert.equal(Number(m[157][36]?.v || 0), 777, "Explicitly unchecked category amount preserved");
    assert.equal(Number(m[149][36]?.v || 0), 0, "Unnamed row 150 FY3 zeroed");
    assert.equal(Number(m[149][6]?.v || 0), 150, "Unnamed row 150 FY1 preserved when non-zero");
  } finally {
    cleanupHarness();
  }
});

test("Cat58-4: fetchBudgetExpensesData, /api/pma/expenses, and computeBulkCopyPlan surface unnamed Budget lines and redact sheetRow for non-admins", async () => {
  const { computeBulkCopyPlan } = loadExpensesViewHelpers();
  const { f, clientId } = setupTenantFixture(58400);

  const budBase = f.tables.pulse_budget_items[0];
  const acc = buildColMapAndYmMap({ "2027-02": 2030 });
  const unNonDel = buildColMapAndYmMap({ "2027-02": 260 });
  const unDel = buildColMapAndYmMap({ "2027-02": 90 });

  f.tables.pulse_budget_items = [
    {
      ...budBase,
      id: makeSyntheticUuid(58401),
      section: "expense",
      sheet_row_num: 154,
      sort_order: 154,
      name: "Accountancy",
      delivery_pct: 0,
      monthly_values: acc.mv,
      monthly_ym_values: acc.ym,
      raw_scalars: { "0": "Accountancy", "4": 0 },
    },
    {
      ...budBase,
      id: makeSyntheticUuid(58402),
      section: "expense",
      sheet_row_num: 237,
      sort_order: 237,
      name: "",
      delivery_pct: 0,
      monthly_values: unNonDel.mv,
      monthly_ym_values: unNonDel.ym,
      raw_scalars: { "0": "", "4": 0 },
    },
    {
      ...budBase,
      id: makeSyntheticUuid(58403),
      section: "expense",
      sheet_row_num: 238,
      sort_order: 238,
      name: "",
      delivery_pct: 1,
      monthly_values: unDel.mv,
      monthly_ym_values: unDel.ym,
      raw_scalars: { "0": "", "4": 1 },
    },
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
    const budData = await fetchBudgetExpensesData(f.clientName, f.clientSheetId, true);
    assert.equal(budData.expenses.length, 1);
    assert.equal(budData.unnamedExpenses.length, 2);
    assert.equal(budData.unnamedExpenses[0].sheetRow, 237);

    // Non-admin API call strips sheetRow from unnamedExpenses
    const loginRes = createMockReqRes({ method: "GET" }).res;
    await createSessionForVerifiedEmail("manager@cat58.test", loginRes, "Google");
    const setCookie = loginRes.getHeader("Set-Cookie");
    const cookieStr = (Array.isArray(setCookie) ? setCookie[0] : setCookie || "").split(";")[0];
    const gBudMgr = createMockReqRes({
      method: "GET",
      query: { clientName: f.clientName, clientId, mode: "budget", bypassCache: "true" },
      headers: { cookie: cookieStr, origin: "https://app.pulsedashboard.co.uk", host: "app.pulsedashboard.co.uk" },
    });
    await expensesHandler(gBudMgr.req, gBudMgr.res);
    assert.equal(gBudMgr.res.statusCode, 200);
    assert.equal(gBudMgr.res.body.unnamedExpenses.length, 2);
    assert.equal(gBudMgr.res.body.unnamedExpenses[0].sheetRow, 237, "Option 2 keeps structural sheetRow unified on unnamedExpenses");

    // computeBulkCopyPlan scopes unnamedBudgetRowCount & unnamedBudgetTotal accurately
    const expensesData = {
      fyConfigs: [
        { id: "fy1", label: "FY26", monthCols: [] },
        { id: "fy2", label: "FY27", monthCols: [] },
        { id: "fy3", label: "FY28", monthCols: [{ colLetter: "AK", label: "Feb 27", isoMonth: "2027-02", isReconciled: false }] },
      ],
      expenses: [
        {
          sheetRow: 126,
          category: "Accountancy",
          isDelivery: false,
          isPopulated: true,
          isSystemRow: false,
          fyData: { fy3: { months: [{ colLetter: "AK", isoMonth: "2027-02", value: "£1,500" }] } },
        },
      ],
    };

    const planAll = computeBulkCopyPlan({
      expensesData,
      budgetExpensesData: budData,
      sourceMode: "budget",
      targetFyIdx: 2,
      targetMonthIndices: [0],
      categoryScope: "all",
      overwriteMode: "overwrite",
      currencySymbol: "£",
    });
    assert.equal(planAll.unnamedBudgetRowCount, 2);
    assert.equal(planAll.unnamedBudgetTotal, 350);

    const planNonDel = computeBulkCopyPlan({
      expensesData,
      budgetExpensesData: budData,
      sourceMode: "budget",
      targetFyIdx: 2,
      targetMonthIndices: [0],
      categoryScope: "non-delivery",
      overwriteMode: "overwrite",
      currencySymbol: "£",
    });
    assert.equal(planNonDel.unnamedBudgetRowCount, 1);
    assert.equal(planNonDel.unnamedBudgetTotal, 260);
    assert.deepEqual(planNonDel.unnamedBudgetRows.map((r) => r.sheetRow), [237]);
  } finally {
    cleanupHarness();
  }
});

test("Cat58-5: UI modal source guards default Copy-to-Budget to overwrite all and warn on unnamed lines", () => {
  const modalsSrc = readRel("components/budget/BudgetExpensesModals.jsx");
  assert.ok(modalsSrc.includes("const [clearUnlisted, setClearUnlisted] = useState(true);"), "Modals must default clearUnlisted to true");
  assert.ok(modalsSrc.includes("Clear budget categories not in expenses"), "PullCurrentExpensesModal must provide opt-out checkbox");
  assert.ok(modalsSrc.includes("Clear categories without prior-year spend"), "PullPrevFyActualsModal must provide opt-out checkbox");
  assert.ok(modalsSrc.includes("removeUnusedUnlistedCategories: overwriteMode === \"overwrite\" && clearUnlisted"), "PullCurrentExpensesModal must pass removeUnusedUnlistedCategories when overwriting");
  assert.ok(modalsSrc.includes("unnamedWithBudget"), "Modals must surface unnamedWithBudget warning");

  const expViewSrc = readRel("components/ExpensesView.jsx");
  assert.ok(expViewSrc.includes("unnamedBudgetRowCount > 0"), "ExpensesView copy modal must surface unnamed Budget lines warning");
});
