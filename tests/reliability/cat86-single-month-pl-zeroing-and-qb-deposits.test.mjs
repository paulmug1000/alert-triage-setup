import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const {
  fetchNativeAllCostTransactions,
  fetchNativeSingleMonthPLReport,
  pullNativeAccountingDirectCosts,
  updateNativeSingleMonthPL,
} = await import("../../services/nativeAccountingPullService.js");
const { computeExpenseTransactionBreakdownEdits_ } = await import("../../services/nativeOutgoingsSyncService.js");
const { mergePlUpdatesIntoPlFromAppGrid } = await import("../../services/plQuarantineService.js");
const { probeExternalAccountingFingerprint } = await import("../../services/accountingPreflightService.js");
const { saveIntegrationTokens } = await import("../../services/vaultService.js");

const fakeSleep = async () => {};

function makeCostKeyInfo(tool, targetCodes = []) {
  const ki = Array.from({ length: 45 }, () => new Array(52).fill(""));
  ki[1][1] = new Date("2026-07-01T00:00:00Z"); // B2
  ki[3][16] = tool; // Q4
  ki[1][23] = "xero-tenant-1"; // X2
  ki[2][23] = "9130347317260566"; // X3
  targetCodes.forEach((val, idx) => {
    ki[3 + idx][45] = val; // AT4+
  });
  return ki;
}

function makeMockFetch(routes) {
  return async (url) => {
    const sUrl = String(url || "");
    for (const r of routes) {
      const hit = typeof r.match === "function" ? r.match(sUrl) : sUrl.includes(r.match);
      if (hit) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(r.body),
          json: async () => r.body,
        };
      }
    }
    return {
      ok: true,
      status: 200,
      text: async () => "{}",
      json: async () => ({}),
    };
  };
}

test("Cat86.1: updateNativeSingleMonthPL zeroes omitted account rows while preserving section headers and prior months", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  const plHeaders = ["Description", "October 2026", "November 2026"];
  const plRows = [
    {
      id: makeSyntheticUuid(86001),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 2,
      row_kind: "section",
      section: "Income",
      account_name: "Income",
      monthly_amounts: [],
      raw_row: ["Income"],
    },
    {
      id: makeSyntheticUuid(86002),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 3,
      row_kind: "account",
      section: "Income",
      account_name: "Retainer Work",
      monthly_amounts: [74405.87, 71625.14],
      raw_row: ["Retainer Work", 74405.87, 71625.14],
    },
    {
      id: makeSyntheticUuid(86003),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 4,
      row_kind: "section",
      section: "Less Operating Expenses",
      account_name: "Less Operating Expenses",
      monthly_amounts: [],
      raw_row: ["Less Operating Expenses"],
    },
    {
      id: makeSyntheticUuid(86004),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 5,
      row_kind: "account",
      section: "Less Operating Expenses",
      account_name: "General Expenses",
      monthly_amounts: [0, 29.85],
      raw_row: ["General Expenses", 0, 29.85],
    },
    {
      id: makeSyntheticUuid(86005),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 6,
      row_kind: "account",
      section: "Less Operating Expenses",
      account_name: "Repairs & Maintenance",
      monthly_amounts: [24.94, 70.78],
      raw_row: ["Repairs & Maintenance", 24.94, 70.78],
    },
    {
      id: makeSyntheticUuid(86006),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 7,
      row_kind: "account",
      section: "Less Operating Expenses",
      account_name: "Travel - International",
      monthly_amounts: [32.15, 68.87],
      raw_row: ["Travel - International", 32.15, 68.87],
    },
    {
      id: makeSyntheticUuid(86007),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 8,
      row_kind: "account",
      section: "Less Operating Expenses",
      account_name: "Travel - National",
      monthly_amounts: [1050.27, 925.48],
      raw_row: ["Travel - National", 1050.27, 925.48],
    },
    {
      id: makeSyntheticUuid(86008),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 9,
      row_kind: "total",
      section: "Less Operating Expenses",
      account_name: "Total Operating Expenses",
      monthly_amounts: [1107.36, 1094.98],
      raw_row: ["Total Operating Expenses", 1107.36, 1094.98],
    },
    {
      id: makeSyntheticUuid(86009),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 10,
      row_kind: "total",
      section: "Less Operating Expenses",
      account_name: "Total Cost of Sales",
      monthly_amounts: [500, 300],
      raw_row: ["Total Cost of Sales", 500, 300],
    },
  ];

  f.tables.pulse_master_sync_configs = [{ client_id: f.clientId, client_name: f.clientName, pl_headers: plHeaders, year0_pl_headers: [] }];
  f.tables.tenant_connector_configs = [{ client_id: f.clientId, client_name: f.clientName, pl_headers: plHeaders, year0_pl_headers: [] }];
  f.tables.tenant_key_info[0].connector_state = { pl_headers: plHeaders };
  f.tables.accounting_pl_lines = structuredClone(plRows);
  invalidateClientRelationalMasterCache(f.clientName);
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });

  const ctx = { clientId: f.clientId, clientName: f.clientName, connectorPullMode: "native", masterComputeMode: "relational" };

  // Reclassification moved Repairs & Maintenance (70.78) -> General Expenses and Travel - International (68.87) -> Travel - National;
  // Xero omits Repairs & Maintenance and Travel - International from Nov 2026 report because both dropped to £0.00.
  const freshNov = {
    categories: new Map([
      ["retainer work", { originalTitle: "Retainer Work", amount: 71625.14 }],
      ["general expenses", { originalTitle: "General Expenses", amount: 100.63 }],
      ["travel - national", { originalTitle: "Travel - National", amount: 994.35 }],
    ]),
    summaryTotals: new Map([
      ["total operating expenses", { originalTitle: "Total Operating Expenses", amount: 1094.98 }],
    ]),
    depreciation: 0,
  };

  const updRes = await updateNativeSingleMonthPL(ctx, 2026, 10, freshNov, { persistToDb: false });
  assert.equal(updRes.success, true);

  const rowByName = new Map(updRes.nextGrid.slice(1).map((r) => [r[0], r]));
  // Section headers stay empty (not zeroed)
  assert.equal(rowByName.get("Income")[2] ?? "", "");
  assert.equal(rowByName.get("Less Operating Expenses")[2] ?? "", "");
  // Updated accounts reflect new totals
  assert.equal(rowByName.get("General Expenses")[2], 100.63);
  assert.equal(rowByName.get("Travel - National")[2], 994.35);
  // Omitted £0 accounts are explicitly zeroed for Nov 2026 while Oct 2026 remains untouched
  assert.equal(rowByName.get("Repairs & Maintenance")[1], 24.94);
  assert.equal(rowByName.get("Repairs & Maintenance")[2], 0);
  assert.equal(rowByName.get("Travel - International")[1], 32.15);
  assert.equal(rowByName.get("Travel - International")[2], 0);
  // Omitted summary row zeroed when summaryTotals is non-empty
  assert.equal(rowByName.get("Total Cost of Sales")[1], 500);
  assert.equal(rowByName.get("Total Cost of Sales")[2], 0);

  // Guard: when freshPl.categories is empty, existing rows must NOT be wiped
  const emptyRes = await updateNativeSingleMonthPL(ctx, 2026, 10, { categories: new Map(), depreciation: 0 }, { persistToDb: false });
  assert.equal(emptyRes.success, true);
  const emptyRowByName = new Map(emptyRes.nextGrid.slice(1).map((r) => [r[0], r]));
  assert.equal(emptyRowByName.get("Repairs & Maintenance")[2], 70.78);

  // Guard: when summaryTotals is omitted/empty, summary rows are untouched
  const noSummaryRes = await updateNativeSingleMonthPL(
    ctx,
    2026,
    10,
    {
      categories: new Map([["general expenses", { originalTitle: "General Expenses", amount: 50 }]]),
      depreciation: 0,
    },
    { persistToDb: false }
  );
  const noSummaryRowByName = new Map(noSummaryRes.nextGrid.slice(1).map((r) => [r[0], r]));
  assert.equal(noSummaryRowByName.get("Total Operating Expenses")[2], 1094.98);
});

test("Cat86.2: fetchNativeSingleMonthPLReport QuickBooks branch populates summaryTotals for omitted summary zeroing", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.tenant_key_info[0].accounting_tool = "QuickBooks";
  f.tables.tenant_key_info[0].key_info_extra = { qbRealmId: "9130347317260566" };
  resetOfflineHarness({ supabaseSeed: f.tables });
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();

  const ctx = { clientId: f.clientId, clientName: f.clientName, masterSheetId: f.masterSheetId };
  const mockFetch = makeMockFetch([
    {
      match: "/reports/ProfitAndLoss",
      body: {
        Rows: {
          Row: [
            {
              type: "Section",
              Header: { ColData: [{ value: "Expenses" }, { value: "" }] },
              Rows: {
                Row: [
                  { ColData: [{ value: "Bank charges" }, { value: "66.76" }] },
                ],
              },
              Summary: { ColData: [{ value: "Total Expenses" }, { value: "66.76" }] },
            },
          ],
        },
      },
    },
  ]);

  const rep = await fetchNativeSingleMonthPLReport(ctx, "2026-08-01", "2026-08-31", {
    tokenOverride: { accessToken: "qb-tok", realmId: "9130347317260566" },
    fetchImpl: mockFetch,
    sleepImpl: fakeSleep,
  });

  assert.equal(rep.categories.get("bank charges")?.amount, 66.76);
  assert.equal(rep.categories.get("total expenses")?.amount, 66.76);
  assert.equal(rep.summaryTotals.get("total expenses")?.amount, 66.76);
});

test("Cat86.3: computeExpenseTransactionBreakdownEdits_ zeroes omitted categories on single-month refresh without double-counting", async () => {
  const outgoingsValues = Array.from({ length: 310 }, () => Array(50).fill(""));
  outgoingsValues[0][6] = "Nov 26";
  outgoingsValues[123][0] = "Other expenses";
  outgoingsValues[125][0] = "General Expenses";
  outgoingsValues[125][6] = 29.85;
  outgoingsValues[126][0] = "Repairs & Maintenance";
  outgoingsValues[126][6] = 70.78;
  outgoingsValues[127][0] = "Travel - International";
  outgoingsValues[127][6] = 68.87;
  outgoingsValues[128][0] = "Travel - National";
  outgoingsValues[128][6] = 925.48;
  outgoingsValues[223][0] = "Depreciation Expense";
  outgoingsValues[223][6] = 1856.51;
  outgoingsValues[226][0] = "Total other expenses";

  const plCompGrid = Array.from({ length: 240 }, () => Array(20).fill(""));
  plCompGrid[19][5] = "Overhead";
  plCompGrid[88][4] = "General Expenses";
  plCompGrid[89][4] = "Repairs & Maintenance";
  plCompGrid[90][4] = "Travel - International";
  plCompGrid[91][4] = "Travel - National";

  // Stale PLFromApp still has Repairs & Maintenance = 70.78 and Travel - International = 68.87
  const plFromAppGrid = [
    ["Description", "November 2026"],
    ["General Expenses", 29.85],
    ["Repairs & Maintenance", 70.78],
    ["Travel - International", 68.87],
    ["Travel - National", 925.48],
    ["Depreciation Expense", 1856.51],
  ];
  const keyInfoGrid = Array.from({ length: 60 }, () => Array(55).fill(""));

  const reconGrid = Array.from({ length: 5 }, () => Array(100).fill(""));
  reconGrid[1][95] = true; // CR2 finalized

  const res = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues,
    plCompGrid,
    plFromAppGrid,
    keyInfoGrid,
    reconTabsMap: { "2611": reconGrid },
    // Fingerprint mismatch forces single-month P&L refresh
    expenseRows: [
      ["2026-11-11", "East End Prints Trade", 70.78, 0, 70.78, "13796822", "429 - General Expenses", "PAID", "e1", "2026-11-11"],
      ["2026-11-11", "Misc", 29.85, 0, 29.85, "R0", "429 - General Expenses", "PAID", "e2", "2026-11-11"],
      ["2026-11-10", "Uber - London", 33.93, 0, 33.93, "RB1", "493 - Travel - National", "PAID", "e3", "2026-11-10"],
      ["2026-11-06", "Uber - Belfast", 34.94, 0, 34.94, "RB2", "493 - Travel - National", "PAID", "e4", "2026-11-06"],
      ["2026-11-05", "Train", 925.48, 0, 925.48, "T1", "493 - Travel - National", "PAID", "e5", "2026-11-05"],
    ],
    storedFingerprints: {
      "2026-11": { count: 1, netSum: 999, catSig: "stale", depChecked: true, lastCheckedAt: Date.now() },
    },
    nowDate: new Date("2026-12-08T12:20:00Z"),
    allowQuarantine: false,
    fetchSingleMonthPlFn: async () => ({
      // Xero omits Repairs & Maintenance and Travel - International because both are now £0.00
      categories: new Map([
        ["general expenses", { originalTitle: "General Expenses", amount: 100.63 }],
        ["travel - national", { originalTitle: "Travel - National", amount: 994.35 }],
      ]),
      depreciation: 0, // safeguard: existing 1856.51 must remain preserved when depreciation is 0
    }),
  });

  assert.equal(res.success, true);
  assert.equal(res.nextOutgoingsValues[125][6], 100.63);
  assert.equal(res.nextOutgoingsValues[126][6], 0, "Omitted Repairs & Maintenance must immediately reset to 0");
  assert.equal(res.nextOutgoingsValues[127][6], 0, "Omitted Travel - International must immediately reset to 0");
  assert.equal(res.nextOutgoingsValues[128][6], 994.35);
  assert.equal(res.nextOutgoingsValues[223][6], 1856.51, "Depreciation safeguard preserves curCatVal when freshPl.depreciation == 0");
});

test("Cat86.4: mergePlUpdatesIntoPlFromAppGrid zeroes omitted non-section account rows for the updated month only", () => {
  const original = [
    ["Description", "October 2026", "November 2026"],
    ["Operating Expenses", "", ""],
    ["General Expenses", 10, 29.85],
    ["Repairs & Maintenance", 24.94, 70.78],
    ["Total Operating Expenses", 34.94, 100.63],
  ];
  const merged = mergePlUpdatesIntoPlFromAppGrid(original, [
    {
      monthKey: "2026-11",
      targetYear: 2026,
      targetMonth: 10,
      freshPl: {
        categories: new Map([
          ["general expenses", { originalTitle: "General Expenses", amount: 100.63 }],
        ]),
      },
    },
  ]);

  assert.equal(merged[1][2], "", "Section header must stay blank");
  assert.equal(merged[2][2], 100.63);
  assert.equal(merged[3][1], 24.94, "Prior month must remain untouched");
  assert.equal(merged[3][2], 0, "Omitted account must be zeroed in target month");
});

test("Cat86.5: QuickBooks Deposit expense lines are ingested for breakdown/fingerprinting, excluded from JnlsFromApp, and eliminate P&L journal residuals", async () => {
  const ki = makeCostKeyInfo("QuickBooks", ["Freelancer"]);
  const mockFetch = makeMockFetch([
    {
      match: "FROM%20Account",
      body: {
        QueryResponse: {
          Account: [
            { Id: "27", Name: "Bank charges" },
            { Id: "40", Name: "Freelancer", AcctNum: "400" },
          ],
        },
      },
    },
    { match: "FROM%20Item", body: { QueryResponse: { Item: [] } } },
    { match: "FROM%20TaxCode", body: { QueryResponse: { TaxCode: [] } } },
    { match: "FROM%20Bill%20", body: { QueryResponse: { Bill: [] } } },
    {
      match: "FROM%20Purchase",
      body: {
        QueryResponse: {
          Purchase: [
            {
              Id: "9510",
              TxnDate: "2026-07-01",
              EntityRef: { name: "HSBC" },
              CurrencyRef: { value: "GBP" },
              TotalAmt: 34.31,
              Line: [
                {
                  Id: "1",
                  DetailType: "AccountBasedExpenseLineDetail",
                  Amount: 34.31,
                  Description: "Non-Sterling Transaction Fee",
                  AccountBasedExpenseLineDetail: { AccountRef: { value: "27", name: "Bank charges" } },
                },
              ],
            },
          ],
        },
      },
    },
    { match: "FROM%20JournalEntry", body: { QueryResponse: { JournalEntry: [] } } },
    {
      match: "FROM%20Deposit",
      body: {
        QueryResponse: {
          Deposit: [
            {
              // Customer payment write-off Deposit (net £0): +65.74 Undeposited Funds (ignored) + -65.74 Bank charges (expense +65.74)
              Id: "10020",
              TxnDate: "2026-07-23",
              TotalAmt: 0,
              CurrencyRef: { value: "GBP" },
              Line: [
                {
                  Id: "1",
                  DetailType: "DepositLineDetail",
                  Amount: 65.74,
                  DepositLineDetail: {},
                },
                {
                  Id: "2",
                  DetailType: "DepositLineDetail",
                  Amount: -65.74,
                  Description: "Short-paid fee write-off",
                  DepositLineDetail: {
                    AccountRef: { value: "27", name: "Bank charges" },
                    Entity: { name: "BW&P Ltd" },
                  },
                },
              ],
            },
            {
              // Harvey Nash write-off Deposit: -12.00 Bank charges -> expense +12.00
              Id: "10021",
              TxnDate: "2026-07-23",
              TotalAmt: 0,
              CurrencyRef: { value: "GBP" },
              Line: [
                {
                  Id: "1",
                  DetailType: "DepositLineDetail",
                  Amount: 12.0,
                  DepositLineDetail: { AccountRef: { value: "4", name: "Undeposited Funds" } },
                },
                {
                  Id: "2",
                  DetailType: "DepositLineDetail",
                  Amount: -12.0,
                  DepositLineDetail: { AccountRef: { value: "27", name: "Bank charges" } },
                },
              ],
            },
            {
              // Refund Deposit: +102.00 Bank charges -> expense -102.00
              Id: "9500",
              TxnDate: "2026-07-09",
              TotalAmt: 102.0,
              CurrencyRef: { value: "GBP" },
              Line: [
                {
                  Id: "1",
                  DetailType: "DepositLineDetail",
                  Amount: 102.0,
                  Description: "REDRESS PAYMENT HSBC refund",
                  DepositLineDetail: {
                    AccountRef: { value: "27", name: "Bank charges" },
                    Entity: { name: "HSBC" },
                  },
                },
              ],
            },
            {
              // Non-expense Deposit line (e.g. Sales revenue) MUST be strictly excluded
              Id: "9999",
              TxnDate: "2026-07-15",
              TotalAmt: 500.0,
              CurrencyRef: { value: "GBP" },
              Line: [
                {
                  Id: "1",
                  DetailType: "DepositLineDetail",
                  Amount: 500.0,
                  Description: "Direct Sales Receipt",
                  DepositLineDetail: { AccountRef: { value: "1", name: "Sales" } },
                },
              ],
            },
            {
              // Deposit hitting a CoS contractor code: included in allExpenseData, excluded from JnlsFromApp nextGrid
              Id: "10099",
              TxnDate: "2026-07-28",
              TotalAmt: 0,
              CurrencyRef: { value: "GBP" },
              Line: [
                {
                  Id: "1",
                  DetailType: "DepositLineDetail",
                  Amount: -50.0,
                  Description: "Contractor fee offset",
                  DepositLineDetail: { AccountRef: { value: "40", name: "Freelancer" } },
                },
              ],
            },
          ],
        },
      },
    },
  ]);

  const ctx = { clientId: makeSyntheticUuid(86099), clientName: "Thrive Test" };
  const allCostRes = await fetchNativeAllCostTransactions(ctx, {
    tokenOverride: { accessToken: "qb-tok", realmId: "9130347317260566" },
    fetchImpl: mockFetch,
    sleepImpl: fakeSleep,
    keyInfoOverride: ki,
    nowDate: new Date("2026-08-01T12:00:00Z"),
  });

  assert.equal(allCostRes.success, true);
  assert.ok(!allCostRes.rows.some((r) => String(r[6]).includes("Sales")), "Non-expense Sales Deposit line must be excluded");
  assert.ok(!allCostRes.rows.some((r) => String(r[6]).includes("Undeposited")), "Non-expense Undeposited Funds line must be excluded");

  const bankRows = allCostRes.rows.filter((r) => r[6] === "Bank charges");
  assert.equal(bankRows.length, 4);
  const dep10020 = bankRows.find((r) => String(r[8]).startsWith("10020"));
  const dep10021 = bankRows.find((r) => String(r[8]).startsWith("10021"));
  const dep9500 = bankRows.find((r) => String(r[8]).startsWith("9500"));
  assert.equal(dep10020[2], 65.74);
  assert.equal(dep10020[1], "BW&P Ltd (Short-paid fee write-off)");
  assert.equal(dep10020[5], "Deposit");
  assert.equal(dep10021[2], 12);
  assert.equal(dep9500[2], -102);
  assert.equal(dep9500[1], "HSBC (REDRESS PAYMENT HSBC refund)");

  // pullNativeAccountingDirectCosts must keep Deposit in allExpenseData but exclude it from JnlsFromApp nextGrid
  const dirRes = await pullNativeAccountingDirectCosts(ctx, {
    tokenOverride: { accessToken: "qb-tok", realmId: "9130347317260566" },
    fetchImpl: mockFetch,
    sleepImpl: fakeSleep,
    persistToDb: false,
    keyInfoOverride: ki,
    existingGridOverride: [],
    nowDate: new Date("2026-08-01T12:00:00Z"),
  });
  assert.equal(dirRes.success, true);
  assert.ok(dirRes.allExpenseData.some((r) => String(r[8]).startsWith("10099")), "Deposit on CoS account must be in allExpenseData");
  assert.ok(!dirRes.nextGrid.slice(1).some((r) => String(r[8]).startsWith("10099")), "Deposit must NOT enter JnlsFromApp direct-cost grid");

  // Feed Bank charges rows (Purchase + Deposits) into computeExpenseTransactionBreakdownEdits_
  const outgoingsValues = Array.from({ length: 310 }, () => Array(50).fill(""));
  outgoingsValues[0][6] = "Jul 26";
  outgoingsValues[123][0] = "Other expenses";
  outgoingsValues[125][0] = "Bank charges";
  outgoingsValues[125][6] = -67.69;
  outgoingsValues[226][0] = "Total other expenses";

  const plCompGrid = Array.from({ length: 240 }, () => Array(20).fill(""));
  plCompGrid[19][5] = "Overhead";
  plCompGrid[88][4] = "Bank charges";

  const plFromAppGrid = [
    ["Description", "July 2026"],
    ["Bank charges", 10.05],
  ];
  const reconGrid = Array.from({ length: 5 }, () => Array(100).fill(""));
  reconGrid[1][95] = true;

  const bdRes = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues,
    plCompGrid,
    plFromAppGrid,
    keyInfoGrid: Array.from({ length: 60 }, () => Array(55).fill("")),
    reconTabsMap: { "2607": reconGrid },
    expenseRows: bankRows,
    storedFingerprints: {},
    nowDate: new Date("2026-08-05T12:00:00Z"),
    allowQuarantine: false,
  });

  assert.equal(bdRes.success, true);
  assert.equal(bdRes.nextOutgoingsValues[125][6], 10.05);
  const txns = JSON.parse(bdRes.nextOutgoingsValues[299][6]);
  assert.ok(
    !txns.some((t) => t.r === "P&L"),
    "With Deposit rows included, Bank charges billsSum equals £10.05 so no synthetic 'Journal / adjustment (from P&L)' row is needed"
  );
  assert.equal(bdRes.nextFingerprints["2026-07"].count, 4);
  assert.equal(bdRes.nextFingerprints["2026-07"].netSum, 10.05);
});

test("Cat86.6: probeExternalAccountingFingerprint includes Deposit in QuickBooks expense CDC probe", async () => {
  const prevEncKey = process.env.INTEGRATION_ENCRYPTION_KEY;
  process.env.INTEGRATION_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const f = buildPureRelationalPhase9TenantFixture();
  resetOfflineHarness({ supabaseSeed: f.tables });
  invalidateSheetContextCache();

  const ki = makeCostKeyInfo("QuickBooks", []);
  const seenUrls = [];
  const origFetch = globalThis.fetch;
  let depositModifiedTs = "2026-11-12T08:03:12Z";

  globalThis.fetch = async (url) => {
    const u = String(url);
    seenUrls.push(u);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        CDCResponse: [
          {
            QueryResponse: [
              {
                Deposit: [
                  {
                    Id: "10018",
                    status: "Active",
                    MetaData: { LastUpdatedTime: depositModifiedTs },
                  },
                ],
              },
            ],
          },
        ],
      }),
    };
  };

  try {
    await saveIntegrationTokens({
      clientKey: f.clientName,
      masterSheetId: f.masterSheetId,
      tool: "quickbooks",
      tokens: {
        accessToken: "qb-live-tok",
        refreshToken: "qb-ref-tok",
        realmId: "9130347317260566",
      },
      expiresIn: 3600,
      metadata: { realmId: "9130347317260566" },
    });

    const ctx = { clientId: f.clientId, clientName: f.clientName, masterSheetId: f.masterSheetId };
    const recentSinceIso = new Date(Date.now() - 3600 * 1000).toISOString();
    const probe1 = await probeExternalAccountingFingerprint({
      ctx,
      keyInfoGrid: ki,
      sequence: "expense",
      sinceIso: recentSinceIso,
    });
    assert.equal(probe1.ok, true, `Expected probe1.ok=true, got reason=${probe1.reason}`);
    assert.equal(seenUrls.length, 1);
    const decodedUrl = decodeURIComponent(seenUrls[0]);
    assert.ok(decodedUrl.includes("entities=Bill,Purchase,VendorCredit,BillPayment,JournalEntry,Deposit"), `Unexpected CDC URL: ${decodedUrl}`);

    depositModifiedTs = "2026-12-11T20:50:00Z";
    const probe2 = await probeExternalAccountingFingerprint({
      ctx,
      keyInfoGrid: ki,
      sequence: "expense",
      sinceIso: recentSinceIso,
    });
    assert.equal(probe2.ok, true, `Expected probe2.ok=true, got reason=${probe2.reason}`);
    assert.notEqual(probe1.fingerprint, probe2.fingerprint, "Deposit edit must change QuickBooks expense preflight fingerprint");
  } finally {
    globalThis.fetch = origFetch;
    if (prevEncKey === undefined) delete process.env.INTEGRATION_ENCRYPTION_KEY;
    else process.env.INTEGRATION_ENCRYPTION_KEY = prevEncKey;
  }
});
