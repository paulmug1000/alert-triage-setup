import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  makeSyntheticUuid,
  makeClientRowRecord,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { memoryCache } = await import("../../services/cacheService.js");
const { fetchExpensesData } = await import("../../services/expensesService.js");
const {
  buildPmaExpensesOutgoingsAdapter,
  buildExpenseCategoryDeepDiveData,
  buildDeepDiveData,
  DeepDiveEngine,
} = await import("../../services/deepDiveHelper.js");

function buildTestOutgoingsFixtures({ currency = "£", thousandsSep = "," } = {}) {
  const clientId = makeSyntheticUuid(6801);
  const clientName = "Breakdown Test Co";
  const clientSheetId = "sheet-exp-breakdown-client";
  const masterSheetId = "sheet-exp-breakdown-master";
  const reconSheetId = "sheet-exp-breakdown-recon";

  const monthNames = ["Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec", "Jan", "Feb", "Mar"];
  const headerRow = new Array(52).fill("");
  headerRow[0] = "Category";
  headerRow[1] = "VAT";
  headerRow[2] = "Inv";
  headerRow[3] = "Pay";
  headerRow[4] = "Del%";
  headerRow[19] = "FY26";
  headerRow[34] = "FY27";
  headerRow[49] = "FY28";

  const fyStarts = [6, 21, 36];
  const baseYears = [2025, 2026, 2027];
  for (let fy = 0; fy < 3; fy++) {
    for (let m = 0; m < 12; m++) {
      const calMonthIdx = (3 + m) % 12;
      const calYear = baseYears[fy] + (3 + m >= 12 ? 1 : 0);
      headerRow[fyStarts[fy] + m] = `${monthNames[m]} ${String(calYear).slice(-2)}`;
      void calMonthIdx;
    }
  }

  const fmtAmt = (n) => {
    const abs = Math.abs(Math.round(n));
    const s = String(abs).replace(/\B(?=(\d{3})+(?!\d))/g, thousandsSep);
    return n < 0 ? `-${currency}${s}` : `${currency}${s}`;
  };

  // Col G (idx 6) = Apr 25 (reconciled via is_complete: true)
  // Col H (idx 7) = May 25 (reconciled via raw_cr2: { value: true })
  // Col I (idx 8) = Jun 25 (unreconciled)
  const aprTxns = [
    { d: "05/04/2025", c: "Software", s: "Figma Inc", r: "INV-101", n: 450.25, v: 90.05, g: 540.3, p: "10/04/2025", u: false },
    { d: "18/04/2025", c: "Software", s: "Adobe", r: "INV-102", n: 150.2, v: 30.04, g: 180.24, p: "22/04/2025", u: false },
    { d: "12/04/2025", c: "600 - Office", s: "Staples", r: "PO-22", n: 120, v: 24, g: 144, p: "12/04/2025", u: false },
    { d: "15/04/2025", c: "Travel", s: "Trainline", r: "TR-1", n: 85, v: 0, g: 85, p: "15/04/2025", u: false },
    { d: "20/04/2025", c: "Travel", s: "Trainline Refund", r: "CN-1", n: -85, v: 0, g: -85, p: "20/04/2025", u: false },
    { d: "25/04/2025", c: "Marketing", s: "Meta Ads", r: "FB-9", n: 1250, v: 0, g: 1250, p: "26/04/2025", u: true },
  ];
  const mayTxns = [
    { d: "04/05/2025", c: "Software", s: "Slack", r: "SL-5", n: 300, v: 60, g: 360, p: "05/05/2025", u: false },
  ];

  // Build 306-row sheet grid
  const sheetValues = Array.from({ length: 306 }, () => []);
  sheetValues[0] = [...headerRow];

  const makeBlank52 = () => new Array(52).fill("");
  // Row 126 (idx 125): Delivery expense - Software
  const row126 = makeBlank52();
  row126[0] = "Software";
  row126[1] = "Yes";
  row126[4] = "100%";
  row126[6] = fmtAmt(600); // rounded from 600.45 -> tests exact-pence resolution
  row126[7] = fmtAmt(300);
  row126[8] = fmtAmt(400);
  row126[19] = fmtAmt(1300);
  sheetValues[125] = row126;

  // Row 127 (idx 126): Non-delivery - 600 - Office (has £130 vs £120 txn -> £10 rounding/journal diff)
  const row127 = makeBlank52();
  row127[0] = "600 - Office";
  row127[1] = "Yes";
  row127[4] = "0%";
  row127[6] = fmtAmt(130);
  row127[7] = fmtAmt(0);
  row127[8] = fmtAmt(50);
  row127[19] = fmtAmt(180);
  sheetValues[126] = row127;

  // Row 128 (idx 127): Non-delivery - Travel (net £0 but has offsetting +85 / -85 txns)
  const row128 = makeBlank52();
  row128[0] = "Travel";
  row128[1] = "No";
  row128[4] = "0%";
  row128[6] = fmtAmt(0);
  row128[19] = fmtAmt(0);
  sheetValues[127] = row128;

  // Row 129 (idx 128): Non-delivery - Marketing (thousands separator test: 1,250 or 1.250)
  const row129 = makeBlank52();
  row129[0] = "Marketing";
  row129[1] = "No";
  row129[4] = "0%";
  row129[6] = fmtAmt(1250);
  row129[19] = fmtAmt(1250);
  sheetValues[128] = row129;

  // Row 227 (idx 226): Total Delivery Expenses
  const row227 = makeBlank52();
  row227[0] = "Total other expenses - delivery";
  row227[6] = fmtAmt(600);
  row227[7] = fmtAmt(300);
  row227[8] = fmtAmt(400);
  row227[19] = fmtAmt(1300);
  sheetValues[226] = row227;

  // Row 228 (idx 227): Total Non-Delivery Expenses
  const row228 = makeBlank52();
  row228[0] = "Total other expenses - non-del";
  row228[6] = fmtAmt(1380);
  row228[7] = fmtAmt(0);
  row228[8] = fmtAmt(50);
  row228[19] = fmtAmt(1430);
  sheetValues[227] = row228;

  // Row 300 (idx 299): Transactions Breakdown (JSON)
  const row300 = makeBlank52();
  row300[0] = "Transactions Breakdown (JSON)";
  row300[6] = JSON.stringify(aprTxns);
  row300[7] = JSON.stringify(mayTxns);
  sheetValues[299] = row300;

  const toSparseRow = (arr) =>
    Object.fromEntries(
      arr.map((v, idx) => [String(idx), v]).filter(([, v]) => v !== "" && v !== undefined && v !== null)
    );

  const makeOutgoingItem = (id, rowNum, arr, isDel) => {
    const monthly_amounts = {};
    for (const c of [6, 7, 8]) {
      if (arr[c] !== "") monthly_amounts[String(c)] = arr[c];
    }
    return {
      id,
      client_id: clientId,
      client_name: clientName,
      section: "expense",
      sort_order: rowNum,
      sheet_row_num: rowNum,
      name: arr[0],
      vat_applicable: arr[1],
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: isDel ? 1 : 0,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts,
      monthly_ym_amounts: {},
      fy_totals: { "1": arr[19] || fmtAmt(0) },
      raw_scalars: { "0": arr[0], "1": arr[1], "4": arr[4] },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    };
  };

  const supabaseSeed = {
    clients: [
      {
        ...makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          reconSheetId,
          modes: {
            master_mode: "supabase",
            client_mode: "supabase",
            inputs_mode: "relational",
            inputs_read_mode: "relational",
            sheet_bridge_mode: "off",
          },
        }),
        recon_read_mode: "relational",
      },
    ],
    pulse_outgoing_items: [
      makeOutgoingItem(makeSyntheticUuid(6811), 126, row126, true),
      makeOutgoingItem(makeSyntheticUuid(6812), 127, row127, false),
      makeOutgoingItem(makeSyntheticUuid(6813), 128, row128, false),
      makeOutgoingItem(makeSyntheticUuid(6814), 129, row129, false),
    ],
    pulse_nb_to_find: [
      {
        id: makeSyntheticUuid(6820),
        client_id: clientId,
        client_name: clientName,
        use_targets: false,
        use_budget_for_targets: false,
        direct_costs_pct: 0,
        manual_revenue_targets: {},
        manual_direct_costs: {},
        total_income_targets: {},
        budget_targets: {},
        dc_calc_row: {},
        use_nb_flags: {},
        reconciled_rollups: { rowCount: 30, rows: { "0": { "0": "NB to find" } } },
        salaries_rollups: { rowCount: 368, rows: {} },
        outgoings_rollups: {
          rowCount: 306,
          rows: {
            "0": toSparseRow(headerRow),
            "226": toSparseRow(row227),
            "227": toSparseRow(row228),
            "299": toSparseRow(row300),
          },
        },
        budget_rollups: { rowCount: 260, rows: {} },
        raw_cells: {},
        custom_formulas: {},
        cell_notes: {},
        ym_manual_revenue_targets: {},
        ym_manual_direct_costs: {},
        ym_total_income_targets: {},
        ym_budget_targets: {},
        ym_use_nb_flags: {},
        field_formulas: {},
        field_notes: {},
      },
    ],
    bank_recon_periods: [
      {
        id: makeSyntheticUuid(6831),
        client_id: clientId,
        client_name: clientName,
        month_key: "2504",
        iso_month: "2025-04",
        accounting_platform: "Xero",
        is_complete: true,
        raw_cr2: { value: true },
        actuals_summary: {},
        comparisons_json: [],
        breakdowns_json: {},
        pl_adds_json: [],
        row_count: 10,
        col_count: 105,
        raw_da1: "Xero",
      },
      {
        id: makeSyntheticUuid(6832),
        client_id: clientId,
        client_name: clientName,
        month_key: "2505",
        iso_month: "2025-05",
        accounting_platform: "Xero",
        is_complete: false,
        raw_cr2: { value: true },
        actuals_summary: {},
        comparisons_json: [],
        breakdowns_json: {},
        pl_adds_json: [],
        row_count: 10,
        col_count: 105,
        raw_da1: "Xero",
      },
      {
        id: makeSyntheticUuid(6833),
        client_id: clientId,
        client_name: clientName,
        month_key: "2506",
        iso_month: "2025-06",
        accounting_platform: "Xero",
        is_complete: false,
        raw_cr2: { value: false },
        actuals_summary: {},
        comparisons_json: [],
        breakdowns_json: {},
        pl_adds_json: [],
        row_count: 10,
        col_count: 105,
        raw_da1: "Xero",
      },
    ],
  };

  const sheetsSeed = {
    [clientSheetId]: {
      tabs: {
        Outgoings: {
          rowCount: 306,
          colCount: 52,
          values: sheetValues,
        },
      },
    },
  };

  return { clientName, clientSheetId, aprTxns, mayTxns, supabaseSeed, sheetsSeed };
}

test("fetchExpensesData returns identical 12-slot transactionsByMonth across grid and relational modes and respects CR2 JSONB unwrapping", async () => {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  memoryCache.clear();

  const fx = buildTestOutgoingsFixtures();
  // Physical Sheet grid read requires legacy client_mode="sheet" (virtual-sheet transport for supabase mode retired in Stage 4D)
  const gridSupabaseSeed = structuredClone(fx.supabaseSeed);
  gridSupabaseSeed.clients[0].client_mode = "sheet";
  gridSupabaseSeed.clients[0].inputs_read_mode = "grid";
  resetOfflineHarness({
    supabaseSeed: gridSupabaseSeed,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: fx.sheetsSeed,
  });

  const gridData = await fetchExpensesData(fx.clientName, fx.clientSheetId, true, {
    _forceInputsReadMode: "grid",
  });

  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  memoryCache.clear();
  resetOfflineHarness({
    supabaseSeed: fx.supabaseSeed,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: fx.sheetsSeed,
  });

  const relData = await fetchExpensesData(fx.clientName, fx.clientSheetId, true, {
    _forceInputsReadMode: "relational",
  });

  // Verify fixed 12-element shape for all 3 FYs
  for (const data of [gridData, relData]) {
    assert.ok(data.transactionsByMonth, "transactionsByMonth must be present");
    assert.equal(data.transactionsByMonth[1].length, 12);
    assert.equal(data.transactionsByMonth[2].length, 12);
    assert.equal(data.transactionsByMonth[3].length, 12);
    assert.deepEqual(data.transactionsByMonth[1][0], fx.aprTxns);
    assert.deepEqual(data.transactionsByMonth[1][1], fx.mayTxns);
    assert.deepEqual(data.transactionsByMonth[1][2], []);
    assert.equal(data.fyConfigs[0].monthCols[0].isReconciled, true, "Apr 25 (is_complete=true) is reconciled");
    assert.equal(data.fyConfigs[0].monthCols[1].isReconciled, true, "May 25 (raw_cr2.value=true) is reconciled");
    assert.equal(data.fyConfigs[0].monthCols[2].isReconciled, false, "Jun 25 is not reconciled");
  }

  // Verify grid vs relational parity excluding timestamps/read-mode tags
  const stripMeta = (p) => ({ ...p, lastUpdated: undefined, inputsReadMode: undefined });
  assert.deepEqual(stripMeta(relData), stripMeta(gridData));
});

test("fetchExpensesData rejects stale cached payloads that lack transactionsByMonth", async () => {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  memoryCache.clear();

  const fx = buildTestOutgoingsFixtures();
  resetOfflineHarness({
    supabaseSeed: fx.supabaseSeed,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: fx.sheetsSeed,
  });

  const stalePayload = {
    success: true,
    clientName: fx.clientName,
    clientSheetId: fx.clientSheetId,
    fyConfigs: [],
    expenses: [],
    totals: {},
  };
  memoryCache.set(`pma_expenses_${fx.clientSheetId}`, stalePayload, 120);

  const fresh = await fetchExpensesData(fx.clientName, fx.clientSheetId, false);
  assert.ok(Array.isArray(fresh.transactionsByMonth?.[1]), "Stale cache without transactionsByMonth must be refreshed");
  assert.equal(fresh.transactionsByMonth[1][0].length, fx.aprTxns.length);
});

test("buildPmaExpensesOutgoingsAdapter feeds Pulse category and totals breakdown popovers accurately (including exact pence, rounding diff, £0 offsetting txns, and EUR formatting)", async () => {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  memoryCache.clear();

  const fx = buildTestOutgoingsFixtures();
  resetOfflineHarness({
    supabaseSeed: fx.supabaseSeed,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: fx.sheetsSeed,
  });

  const expData = await fetchExpensesData(fx.clientName, fx.clientSheetId, true);
  const adapter = buildPmaExpensesOutgoingsAdapter(expData, ",");
  assert.ok(adapter);
  assert.equal(adapter.expenses.length, 4);
  assert.equal(adapter.reconciledMonths[1][0], true);
  assert.equal(adapter.reconciledMonths[1][2], false);

  // 1. Category breakdown with exact-pence resolution (Software £600 -> £600.45 from txns)
  const softDd = buildExpenseCategoryDeepDiveData({
    categoryName: "Software",
    periodLabel: "Apr 25",
    monthIndex: 0,
    yearIndex: 1,
    cellValue: 600,
    outgoingsData: adapter,
  });
  assert.equal(softDd.title, "Software");
  assert.equal(softDd.total, 600.45);
  assert.equal(softDd.items.length, 2);
  assert.equal(softDd.items[0].isTransaction, true);
  assert.equal(softDd.items[0].supplier, "Figma Inc");

  // 2. Category breakdown with > £1 variance adds Rounding adjustment line
  const officeDd = buildExpenseCategoryDeepDiveData({
    categoryName: "600 - Office",
    periodLabel: "Apr 25",
    monthIndex: 0,
    yearIndex: 1,
    cellValue: 130,
    outgoingsData: adapter,
  });
  assert.equal(officeDd.total, 130);
  assert.equal(officeDd.items.length, 2);
  assert.equal(officeDd.items[1].name, "Rounding adjustment");
  assert.equal(officeDd.items[1].amount, 10);

  // 3. Net £0 category with offsetting invoice & credit note still surfaces both transactions
  const travelDd = buildExpenseCategoryDeepDiveData({
    categoryName: "Travel",
    periodLabel: "Apr 25",
    monthIndex: 0,
    yearIndex: 1,
    cellValue: 0,
    outgoingsData: adapter,
  });
  assert.equal(travelDd.total, 0);
  assert.equal(travelDd.items.length, 2);

  // 4. Totals rows via buildDeepDiveData (expDel and expNonDel)
  const delTotDd = buildDeepDiveData({
    ddType: "expDel",
    periodLabel: "Apr 25",
    monthIndex: 0,
    cellValue: 600,
    yearIndex: 1,
    targetDate: DeepDiveEngine.parseHeaderDate("Apr 25"),
    keyData: { outgoings: adapter },
  });
  assert.equal(delTotDd.title, "Delivery expenses");
  assert.equal(delTotDd.items.length, 1);
  assert.equal(delTotDd.items[0].name, "Software");
  assert.equal(delTotDd.items[0].transactions.length, 2);

  const nonDelTotDd = buildDeepDiveData({
    ddType: "expNonDel",
    periodLabel: "Apr 25",
    monthIndex: 0,
    cellValue: 1380,
    yearIndex: 1,
    targetDate: DeepDiveEngine.parseHeaderDate("Apr 25"),
    keyData: { outgoings: adapter },
  });
  assert.equal(nonDelTotDd.title, "Non-delivery expenses");
  const mktItem = nonDelTotDd.items.find((i) => i.name === "Marketing");
  assert.ok(mktItem);
  assert.equal(mktItem.transactions[0].isUnreconciled, true);

  // 5. EUR '.' thousands separator check (€1.250 must parse as 1250, not 1.25)
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  memoryCache.clear();
  const eurFx = buildTestOutgoingsFixtures({ currency: "€", thousandsSep: "." });
  resetOfflineHarness({
    supabaseSeed: eurFx.supabaseSeed,
    supabaseOptions: { strictSchema: true },
    sheetsSeed: eurFx.sheetsSeed,
  });
  const eurExpData = await fetchExpensesData(eurFx.clientName, eurFx.clientSheetId, true);
  const eurAdapter = buildPmaExpensesOutgoingsAdapter(eurExpData, ".");
  const eurMarketingRow = eurAdapter.expenses.find((e) => e.name === "Marketing");
  assert.equal(eurMarketingRow.rawAllocations[1][0], 1250);
  const eurNonDelTotDd = buildDeepDiveData({
    ddType: "expNonDel",
    periodLabel: "Apr 25",
    monthIndex: 0,
    cellValue: 1380,
    yearIndex: 1,
    targetDate: DeepDiveEngine.parseHeaderDate("Apr 25"),
    keyData: { outgoings: eurAdapter },
  });
  const eurMkt = eurNonDelTotDd.items.find((i) => i.name === "Marketing");
  assert.equal(eurMkt.amount, 1250);
});
