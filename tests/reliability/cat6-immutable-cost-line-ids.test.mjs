import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const {
  NATIVE_COST_CONFIG,
  pullNativeAccountingDirectCosts,
  extractLegacyParentId_,
  formatQBStableLineId_,
  resolveCostLineId_,
  buildLegacyParentIdSet_,
} = await import("../../services/nativeAccountingPullService.js");

const fakeSleep = async () => {};

function makeCostKeyInfo(tool, targetCodes = ["325 - Sub-contractors", "403 - Win fees"]) {
  const ki = Array.from({ length: 45 }, () => new Array(52).fill(""));
  ki[1][1] = new Date("2026-11-01T00:00:00Z"); // B2
  ki[3][16] = tool; // Q4
  ki[1][23] = "xero-tenant-1"; // X2
  ki[2][23] = "1234567890"; // X3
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

function gridRowByDesc(grid, substr) {
  return (grid || []).slice(1).find((r) => String(r[1] || "").includes(substr));
}

test("Cat6 ID helpers: extractLegacyParentId_, formatQBStableLineId_, resolveCostLineId_, buildLegacyParentIdSet_", () => {
  const uuid1 = "ab5c1b23-e37e-43ca-9b25-4299cbb66db1";
  const lineUuid = "d58e8e0d-370d-4e60-afdd-6c5ae143f631";

  // Legacy Xero UUID (base, -2..-5, -P1, -bal)
  assert.equal(extractLegacyParentId_(uuid1), uuid1);
  assert.equal(extractLegacyParentId_(`${uuid1}-2`), uuid1);
  assert.equal(extractLegacyParentId_(`${uuid1}-5`), uuid1);
  assert.equal(extractLegacyParentId_(`${uuid1}-bal`), uuid1);
  assert.equal(extractLegacyParentId_(`${uuid1}-2-P1`), uuid1);

  // Placeholders ignored
  assert.equal(extractLegacyParentId_("PLACE-EXP-Apr-26-TVar-1234"), "");
  assert.equal(extractLegacyParentId_("MANUAL-EXP-Oct-26-Test-999"), "");
  assert.equal(extractLegacyParentId_("UNRECON-GAP-Oct-26-Foo-1"), "");
  assert.equal(extractLegacyParentId_(""), "");

  // QuickBooks stable ID formatting & non-substring padding
  assert.equal(formatQBStableLineId_("9383", "1"), "9383-L0001");
  assert.equal(formatQBStableLineId_("9383", "10"), "9383-L0010");
  assert.equal("9383-L0010".includes("9383-L0001"), false);
  assert.equal(formatQBStableLineId_("9383", "abc-1"), "9383-Labc1");
  assert.equal(formatQBStableLineId_("9383", ""), "");
  assert.equal(formatQBStableLineId_("", "1"), "");

  // New QB stable IDs are not treated as legacy parents
  assert.equal(extractLegacyParentId_("9383-L0001"), "");
  assert.equal(extractLegacyParentId_("9383-L0001-P1"), "");
  assert.equal(extractLegacyParentId_("9383-L0001-bal"), "");

  // Legacy QB IDs ARE extracted cleanly
  assert.equal(extractLegacyParentId_("9383"), "9383");
  assert.equal(extractLegacyParentId_("9383-2"), "9383");
  assert.equal(extractLegacyParentId_("9383-bal"), "9383");

  // New Xero LineItemID resolves to LineItemID; legacy parent resolves to parentId
  const legacySet = buildLegacyParentIdSet_({
    existingGrid: [
      NATIVE_COST_CONFIG.HEADERS,
      ["2026-07-01", "Legacy Row", 100, 20, 120, "REF", "325", "PAID", `${uuid1}-5`],
      ["2026-08-01", "Already Stable Xero", 100, 20, 120, "REF2", "325", "PAID", lineUuid],
      ["2026-09-01", "Already Stable QB", 100, 20, 120, "REF3", "325", "PAID", "7777-L0001"],
    ],
    extraAppIds: ["1111-2-P1", "PLACE-EXP-1"],
  });

  assert.equal(legacySet.has(uuid1), true);
  assert.equal(legacySet.has("1111"), true);
  assert.equal(legacySet.has("7777"), false);
  assert.equal(legacySet.has("new-xero-inv-id"), false);

  assert.equal(resolveCostLineId_({ parentId: uuid1, stableLineId: lineUuid, legacyParentIds: legacySet }), uuid1);
  assert.equal(resolveCostLineId_({ parentId: "new-xero-inv-id", stableLineId: lineUuid, legacyParentIds: legacySet }), lineUuid);
  assert.equal(resolveCostLineId_({ parentId: "new-xero-inv-id", stableLineId: "", legacyParentIds: legacySet }), "new-xero-inv-id");
  assert.equal(resolveCostLineId_({ parentId: "1111", stableLineId: "1111-L0002", legacyParentIds: legacySet }), "1111");
  assert.equal(resolveCostLineId_({ parentId: "7777", stableLineId: "7777-L0001", legacyParentIds: legacySet }), "7777-L0001");
});

test("Cat6 Xero ACCPAY multi-line bill uses LineItemID for new bills and stays immune to line additions, deletions, and reordering", async () => {
  const ctx = { clientId: "mock-1", clientName: "XERO_IMMUTABLE_TEST", connectorPullMode: "native" };
  const ki = makeCostKeyInfo("Xero", ["325 - Sub-contractors", "403 - Win fees"]);
  const xeroAccounts = {
    Accounts: [
      { Code: "325", Name: "Sub-contractors - partners" },
      { Code: "315", Name: "Travel" },
      { Code: "403", Name: "Successful proposal development fees" },
    ],
  };

  const billBase = {
    InvoiceID: "11111111-aaaa-bbbb-cccc-000000000001",
    DateString: "2026-10-15",
    DueDateString: "2026-11-15",
    Contact: { Name: "Rascal Ventures" },
    Reference: "RV-NEW",
    Status: "PAID",
    Total: 14744.4,
    AmountDue: 0,
    AmountPaid: 14744.4,
    AmountCredited: 0,
    CurrencyCode: "GBP",
    CurrencyRate: 1,
    Payments: [{ Status: "AUTHORISED", Date: "2026-10-20" }],
  };

  // Pull 1: Single line on LineItemID-B
  const pull1Lines = [
    { LineItemID: "aaaa0000-0000-0000-0000-000000000002", Description: "Win fee: Client A", LineAmount: 2166, TaxAmount: 433.2, AccountCode: "403" },
  ];
  const res1 = await pullNativeAccountingDirectCosts(ctx, {
    tokenOverride: { accessToken: "tok", tenantId: "xero-tenant-1" },
    fetchImpl: makeMockFetch([
      { match: "/2.0/Accounts", body: xeroAccounts },
      { match: (u) => u.includes("ACCPAY") && u.includes("page=1"), body: { Invoices: [{ ...billBase, LineItems: pull1Lines }] } },
      { match: "ACCPAY", body: { Invoices: [] } },
      { match: "SPEND", body: { BankTransactions: [] } },
      { match: "ManualJournals", body: { ManualJournals: [] } },
    ]),
    sleepImpl: fakeSleep,
    persistToDb: false,
    keyInfoOverride: ki,
    existingGridOverride: [],
    nowDate: new Date("2026-11-15T12:00:00Z"),
  });

  assert.equal(res1.nextGrid.length, 2);
  assert.equal(res1.nextGrid[1][8], "aaaa0000-0000-0000-0000-000000000002");

  // Pull 2: Insert another target line + 3 intervening overhead (315) lines BEFORE LineItemID-B
  const pull2Lines = [
    { LineItemID: "aaaa0000-0000-0000-0000-000000000001", Description: "Work on Client A", LineAmount: 9478, TaxAmount: 1895.6, AccountCode: "325" },
    { LineItemID: "aaaa0000-0000-0000-0000-000000000091", Description: "Hotel", LineAmount: 292, TaxAmount: 0, AccountCode: "315" },
    { LineItemID: "aaaa0000-0000-0000-0000-000000000092", Description: "Mileage", LineAmount: 93.5, TaxAmount: 0, AccountCode: "315" },
    { LineItemID: "aaaa0000-0000-0000-0000-000000000093", Description: "Train", LineAmount: 216.1, TaxAmount: 0, AccountCode: "315" },
    { LineItemID: "aaaa0000-0000-0000-0000-000000000002", Description: "Win fee: Client A", LineAmount: 2166, TaxAmount: 433.2, AccountCode: "403" },
  ];
  const res2 = await pullNativeAccountingDirectCosts(ctx, {
    tokenOverride: { accessToken: "tok", tenantId: "xero-tenant-1" },
    fetchImpl: makeMockFetch([
      { match: "/2.0/Accounts", body: xeroAccounts },
      { match: (u) => u.includes("ACCPAY") && u.includes("page=1"), body: { Invoices: [{ ...billBase, LineItems: pull2Lines }] } },
      { match: "ACCPAY", body: { Invoices: [] } },
      { match: "SPEND", body: { BankTransactions: [] } },
      { match: "ManualJournals", body: { ManualJournals: [] } },
    ]),
    sleepImpl: fakeSleep,
    persistToDb: false,
    keyInfoOverride: ki,
    existingGridOverride: res1.nextGrid,
    nowDate: new Date("2026-11-15T12:00:00Z"),
  });

  assert.equal(res2.nextGrid.length, 3);
  assert.equal(gridRowByDesc(res2.nextGrid, "Win fee: Client A")[8], "aaaa0000-0000-0000-0000-000000000002");
  assert.equal(gridRowByDesc(res2.nextGrid, "Work on Client A")[8], "aaaa0000-0000-0000-0000-000000000001");
  assert.equal(res2.newExpenses.length, 1);
  assert.match(res2.newExpenses[0], /aaaa0000-0000-0000-0000-000000000001/);

  // Pull 3: Recode Line 1 to Travel (315) & reverse remaining order; Win fee still keeps same LineItemID with 0 changes
  const pull3Lines = [
    { LineItemID: "aaaa0000-0000-0000-0000-000000000002", Description: "Win fee: Client A", LineAmount: 2166, TaxAmount: 433.2, AccountCode: "403" },
    { LineItemID: "aaaa0000-0000-0000-0000-000000000001", Description: "Work on Client A", LineAmount: 9478, TaxAmount: 1895.6, AccountCode: "315" },
  ];
  const res3 = await pullNativeAccountingDirectCosts(ctx, {
    tokenOverride: { accessToken: "tok", tenantId: "xero-tenant-1" },
    fetchImpl: makeMockFetch([
      { match: "/2.0/Accounts", body: xeroAccounts },
      { match: (u) => u.includes("ACCPAY") && u.includes("page=1"), body: { Invoices: [{ ...billBase, LineItems: pull3Lines }] } },
      { match: "ACCPAY", body: { Invoices: [] } },
      { match: "SPEND", body: { BankTransactions: [] } },
      { match: "ManualJournals", body: { ManualJournals: [] } },
    ]),
    sleepImpl: fakeSleep,
    persistToDb: false,
    keyInfoOverride: ki,
    existingGridOverride: res2.nextGrid,
    nowDate: new Date("2026-11-15T12:00:00Z"),
  });

  assert.equal(res3.nextGrid.length, 2);
  assert.equal(res3.nextGrid[1][8], "aaaa0000-0000-0000-0000-000000000002");
  assert.equal(res3.newExpenses.length, 0);
  assert.equal(res3.updatedExpenses.length, 0);
});

test("Cat6 Xero SPEND BankTransaction uses LineItemID for new spends", async () => {
  const ctx = { clientId: "mock-2", clientName: "XERO_SPEND_TEST", connectorPullMode: "native" };
  const ki = makeCostKeyInfo("Xero", ["325 - Sub-contractors"]);
  const fetchImpl = makeMockFetch([
    { match: "/2.0/Accounts", body: { Accounts: [{ Code: "325", Name: "Sub-contractors" }] } },
    { match: "ACCPAY", body: { Invoices: [] } },
    {
      match: (u) => u.includes("SPEND") && u.includes("page=1"),
      body: {
        BankTransactions: [{
          BankTransactionID: "bt-parent-uuid-0001",
          DateString: "2026-10-18",
          Contact: { Name: "Freelancer Co" },
          Reference: "SP-1",
          LineItems: [
            { LineItemID: "bt-line-uuid-1001", Description: "October sprint", LineAmount: 500, TaxAmount: 0, AccountCode: "325" },
            { LineItemID: "bt-line-uuid-1002", Description: "November sprint", LineAmount: 600, TaxAmount: 0, AccountCode: "325" },
          ],
        }],
      },
    },
    { match: "SPEND", body: { BankTransactions: [] } },
    { match: "ManualJournals", body: { ManualJournals: [] } },
  ]);

  const res = await pullNativeAccountingDirectCosts(ctx, {
    tokenOverride: { accessToken: "tok", tenantId: "xero-tenant-1" },
    fetchImpl,
    sleepImpl: fakeSleep,
    persistToDb: false,
    keyInfoOverride: ki,
    existingGridOverride: [],
    nowDate: new Date("2026-11-15T12:00:00Z"),
  });

  assert.equal(res.nextGrid.length, 3);
  assert.equal(gridRowByDesc(res.nextGrid, "October sprint")[8], "bt-line-uuid-1001");
  assert.equal(gridRowByDesc(res.nextGrid, "November sprint")[8], "bt-line-uuid-1002");
});

test("Cat6 Legacy Xero bills in existingGrid or legacyParentIdsOverride stay strictly on legacy parentId / parentId-N suffixes", async () => {
  const ctx = { clientId: "mock-3", clientName: "LEGACY_XERO_TEST", connectorPullMode: "native" };
  const ki = makeCostKeyInfo("Xero", ["312 - Contractors", "325 - Sub-contractors", "403 - Win fees"]);
  const xeroAccounts = {
    Accounts: [
      { Code: "312", Name: "Contractor costs" },
      { Code: "325", Name: "Sub-contractors" },
      { Code: "315", Name: "Travel" },
      { Code: "403", Name: "Win fees" },
    ],
  };

  // Mirror Beyond the Blueprint (ab5c1b23) & Rascal Ventures (d0f8b57e) plus a brand-new bill in the same pull
  const btbBillId = "ab5c1b23-e37e-43ca-9b25-4299cbb66db1";
  const rvBillId = "d0f8b57e-d7a2-44ee-96cf-1f3a16c0ba26";
  const newBillId = "99999999-aaaa-bbbb-cccc-000000000099";

  const fetchImpl = makeMockFetch([
    { match: "/2.0/Accounts", body: xeroAccounts },
    {
      match: (u) => u.includes("ACCPAY") && u.includes("page=1"),
      body: {
        Invoices: [
          {
            InvoiceID: btbBillId,
            DateString: "2026-07-01",
            Contact: { Name: "Rascal Ventures" },
            Reference: "RV-1180",
            Status: "PAID",
            Total: 12000, AmountDue: 0, AmountPaid: 12000,
            LineItems: [
              { LineItemID: "37596406-f323-4523-9338-19739084942d", Description: "BTB Line 1", LineAmount: 9478, TaxAmount: 0, AccountCode: "325" },
              { LineItemID: "8db0351a-9913-48b7-953e-ebd9475837e2", Description: "Hotel", LineAmount: 292, TaxAmount: 0, AccountCode: "315" },
              { LineItemID: "28f52f68-976b-44de-8ba2-891d0884d5f1", Description: "Mileage", LineAmount: 93.5, TaxAmount: 0, AccountCode: "315" },
              { LineItemID: "2e22cbbe-4332-4b97-ba51-7377414507f4", Description: "Train", LineAmount: 216.1, TaxAmount: 0, AccountCode: "315" },
              { LineItemID: "d58e8e0d-370d-4e60-afdd-6c5ae143f631", Description: "BTB Win fee", LineAmount: 2166, TaxAmount: 0, AccountCode: "403" },
            ],
          },
          {
            InvoiceID: rvBillId,
            DateString: "2026-06-30",
            Contact: { Name: "Interact Consultants" },
            Reference: "IC-1",
            Status: "PAID",
            Total: 5587.5, AmountDue: 0, AmountPaid: 5587.5,
            LineItems: [
              { LineItemID: "rv-line-1", Description: "RV Gong-cha", LineAmount: 5187.5, TaxAmount: 0, AccountCode: "312" },
              { LineItemID: "rv-line-2", Description: "RV Internal (recoded)", LineAmount: 312.5, TaxAmount: 0, AccountCode: "315" },
              { LineItemID: "rv-line-3", Description: "RV Partner tool", LineAmount: 87.5, TaxAmount: 0, AccountCode: "312" },
            ],
          },
          {
            InvoiceID: newBillId,
            DateString: "2026-10-20",
            Contact: { Name: "Brand New Contractor" },
            Reference: "NEW-1",
            Status: "PAID",
            Total: 500, AmountDue: 0, AmountPaid: 500,
            LineItems: [
              { LineItemID: "new-line-overhead", Description: "Travel", LineAmount: 100, TaxAmount: 0, AccountCode: "315" },
              { LineItemID: "new-line-uuid-0002", Description: "New Contractor Work", LineAmount: 400, TaxAmount: 0, AccountCode: "325" },
            ],
          },
        ],
      },
    },
    { match: "ACCPAY", body: { Invoices: [] } },
    { match: "SPEND", body: { BankTransactions: [] } },
    { match: "ManualJournals", body: { ManualJournals: [] } },
  ]);

  // Case A: Existing grid has BTB as -5 and RV in legacyParentIdsOverride via -2 (Outgoings) / -3 (Confirmed)
  const existingGrid = [
    NATIVE_COST_CONFIG.HEADERS,
    ["2026-07-01", "Rascal Ventures (BTB Line 1)", 9478, 0, 9478, "RV-1180", "325 - Sub-contractors", "PAID", btbBillId, "2026-07-10", "GBP", 1, 0, 9478, "2026-07-10"],
    ["2026-07-01", "Rascal Ventures (BTB Win fee)", 2166, 0, 2166, "RV-1180", "403 - Win fees", "PAID", `${btbBillId}-5`, "2026-07-10", "GBP", 1, 0, 2166, "2026-07-10"],
  ];

  const res = await pullNativeAccountingDirectCosts(ctx, {
    tokenOverride: { accessToken: "tok", tenantId: "xero-tenant-1" },
    fetchImpl,
    sleepImpl: fakeSleep,
    persistToDb: false,
    keyInfoOverride: ki,
    existingGridOverride: existingGrid,
    legacyParentIdsOverride: [`${rvBillId}-3`],
    nowDate: new Date("2026-11-15T12:00:00Z"),
  });

  // Legacy bills preserved verbatim; new bill received LineItemID
  assert.equal(gridRowByDesc(res.nextGrid, "BTB Line 1")[8], btbBillId);
  assert.equal(gridRowByDesc(res.nextGrid, "BTB Win fee")[8], `${btbBillId}-5`);
  assert.equal(gridRowByDesc(res.nextGrid, "RV Gong-cha")[8], rvBillId);
  assert.equal(gridRowByDesc(res.nextGrid, "RV Partner tool")[8], `${rvBillId}-3`);
  assert.equal(gridRowByDesc(res.nextGrid, "New Contractor Work")[8], "new-line-uuid-0002");

  // Re-pulling is 100% idempotent
  const res2 = await pullNativeAccountingDirectCosts(ctx, {
    tokenOverride: { accessToken: "tok", tenantId: "xero-tenant-1" },
    fetchImpl,
    sleepImpl: fakeSleep,
    persistToDb: false,
    keyInfoOverride: ki,
    existingGridOverride: res.nextGrid,
    legacyParentIdsOverride: [`${rvBillId}-3`],
    nowDate: new Date("2026-11-15T12:00:00Z"),
  });
  assert.equal(res2.newExpenses.length, 0);
  assert.equal(res2.updatedExpenses.length, 0);
  assert.deepEqual(res2.nextGrid, res.nextGrid);
});

test("Cat6 QuickBooks multi-line Bills & Purchases use <txnId>-L<paddedLineId> for new txns, preserve legacy IDs, and fallback cleanly when line.Id is missing", async () => {
  const ctx = { clientId: "mock-4", clientName: "QB_IMMUTABLE_TEST", connectorPullMode: "native" };
  const ki = makeCostKeyInfo("QuickBooks", ["Freelancer"]);

  const fetchImpl = makeMockFetch([
    { match: "FROM%20Account", body: { QueryResponse: { Account: [{ Id: "a400", Name: "Freelancer", AcctNum: "400" }, { Id: "a500", Name: "Software", AcctNum: "500" }] } } },
    { match: "FROM%20Item", body: { QueryResponse: { Item: [] } } },
    { match: "FROM%20TaxCode", body: { QueryResponse: { TaxCode: [] } } },
    {
      match: "FROM%20Bill%20",
      body: {
        QueryResponse: {
          Bill: [
            {
              Id: "9383",
              TxnDate: "2026-10-10",
              DueDate: "2026-11-10",
              DocNumber: "OLD-1",
              VendorRef: { name: "Legacy Contractor" },
              Balance: 0,
              TotalAmt: 300,
              CurrencyRef: { value: "GBP" },
              LinkedTxn: [],
              Line: [
                { Id: "1", DetailType: "AccountBasedExpenseLineDetail", Amount: 200, Description: "Legacy Line 1", AccountBasedExpenseLineDetail: { AccountRef: { value: "a400", name: "Freelancer" } } },
                { Id: "2", DetailType: "AccountBasedExpenseLineDetail", Amount: 100, Description: "Legacy Line 2", AccountBasedExpenseLineDetail: { AccountRef: { value: "a400", name: "Freelancer" } } },
              ],
            },
            {
              Id: "9400",
              TxnDate: "2026-10-15",
              DueDate: "2026-11-15",
              DocNumber: "NEW-1",
              VendorRef: { name: "New Contractor" },
              Balance: 0,
              TotalAmt: 550,
              CurrencyRef: { value: "GBP" },
              LinkedTxn: [],
              Line: [
                { Id: "1", DetailType: "AccountBasedExpenseLineDetail", Amount: 50, Description: "Overhead line", AccountBasedExpenseLineDetail: { AccountRef: { value: "a500", name: "Software" } } },
                { Id: "2", DetailType: "AccountBasedExpenseLineDetail", Amount: 500, Description: "New Line 2 Target", AccountBasedExpenseLineDetail: { AccountRef: { value: "a400", name: "Freelancer" } } },
              ],
            },
            {
              Id: "9401",
              TxnDate: "2026-10-16",
              DueDate: "2026-11-16",
              DocNumber: "NOLINE-1",
              VendorRef: { name: "Fallback Contractor" },
              Balance: 0,
              TotalAmt: 150,
              CurrencyRef: { value: "GBP" },
              LinkedTxn: [],
              Line: [
                { DetailType: "AccountBasedExpenseLineDetail", Amount: 150, Description: "Fallback Without LineId", AccountBasedExpenseLineDetail: { AccountRef: { value: "a400", name: "Freelancer" } } },
              ],
            },
          ],
        },
      },
    },
    {
      match: "FROM%20Purchase",
      body: {
        QueryResponse: {
          Purchase: [
            {
              Id: "10087",
              TxnDate: "2026-10-20",
              DocNumber: "P-1",
              EntityRef: { name: "Card Spend" },
              CurrencyRef: { value: "GBP" },
              Line: [
                { Id: "3", DetailType: "AccountBasedExpenseLineDetail", Amount: 75, Description: "Purchase Target Line 3", AccountBasedExpenseLineDetail: { AccountRef: { value: "a400", name: "Freelancer" } } },
              ],
            },
          ],
        },
      },
    },
    { match: "FROM%20JournalEntry", body: { QueryResponse: { JournalEntry: [] } } },
  ]);

  const existingGrid = [
    NATIVE_COST_CONFIG.HEADERS,
    ["2026-10-10", "Legacy Contractor (Legacy Line 1)", 200, 0, 200, "OLD-1", "Freelancer", "PAID", "9383", "", "GBP", 1, 0, 200, "2026-11-10"],
    ["2026-10-10", "Legacy Contractor (Legacy Line 2)", 100, 0, 100, "OLD-1", "Freelancer", "PAID", "9383-2", "", "GBP", 1, 0, 100, "2026-11-10"],
  ];

  const res1 = await pullNativeAccountingDirectCosts(ctx, {
    tokenOverride: { accessToken: "tok", realmId: "1234567890" },
    fetchImpl,
    sleepImpl: fakeSleep,
    persistToDb: false,
    keyInfoOverride: ki,
    existingGridOverride: existingGrid,
    nowDate: new Date("2026-11-15T12:00:00Z"),
  });

  assert.equal(gridRowByDesc(res1.nextGrid, "Legacy Line 1")[8], "9383");
  assert.equal(gridRowByDesc(res1.nextGrid, "Legacy Line 2")[8], "9383-2");
  assert.equal(gridRowByDesc(res1.nextGrid, "New Line 2 Target")[8], "9400-L0002");
  assert.equal(gridRowByDesc(res1.nextGrid, "Fallback Without LineId")[8], "9401");
  assert.equal(gridRowByDesc(res1.nextGrid, "Purchase Target Line 3")[8], "10087-L0003");

  // Re-pull after deleting Line 1 on bill 9400 (and adding a 9400 Line 10): 9400-L0002 remains unchanged
  const fetchImpl2 = makeMockFetch([
    { match: "FROM%20Account", body: { QueryResponse: { Account: [{ Id: "a400", Name: "Freelancer", AcctNum: "400" }, { Id: "a500", Name: "Software", AcctNum: "500" }] } } },
    { match: "FROM%20Item", body: { QueryResponse: { Item: [] } } },
    { match: "FROM%20TaxCode", body: { QueryResponse: { TaxCode: [] } } },
    {
      match: "FROM%20Bill%20",
      body: {
        QueryResponse: {
          Bill: [
            {
              Id: "9400",
              TxnDate: "2026-10-15",
              DueDate: "2026-11-15",
              DocNumber: "NEW-1",
              VendorRef: { name: "New Contractor" },
              Balance: 0,
              TotalAmt: 800,
              CurrencyRef: { value: "GBP" },
              LinkedTxn: [],
              Line: [
                { Id: "10", DetailType: "AccountBasedExpenseLineDetail", Amount: 300, Description: "New Line 10 Target", AccountBasedExpenseLineDetail: { AccountRef: { value: "a400", name: "Freelancer" } } },
                { Id: "2", DetailType: "AccountBasedExpenseLineDetail", Amount: 500, Description: "New Line 2 Target", AccountBasedExpenseLineDetail: { AccountRef: { value: "a400", name: "Freelancer" } } },
              ],
            },
          ],
        },
      },
    },
    { match: "FROM%20Purchase", body: { QueryResponse: { Purchase: [] } } },
    { match: "FROM%20JournalEntry", body: { QueryResponse: { JournalEntry: [] } } },
  ]);

  const res2 = await pullNativeAccountingDirectCosts(ctx, {
    tokenOverride: { accessToken: "tok", realmId: "1234567890" },
    fetchImpl: fetchImpl2,
    sleepImpl: fakeSleep,
    persistToDb: false,
    keyInfoOverride: ki,
    existingGridOverride: res1.nextGrid,
    nowDate: new Date("2026-11-15T12:00:00Z"),
  });

  assert.equal(gridRowByDesc(res2.nextGrid, "New Line 2 Target")[8], "9400-L0002");
  assert.equal(gridRowByDesc(res2.nextGrid, "New Line 10 Target")[8], "9400-L0010");
  assert.equal(res2.newExpenses.length, 1);
  assert.match(res2.newExpenses[0], /9400-L0010/);
});

test("Cat6 DB-backed pull loads placed legacy IDs from pulse_job_expenses and pulse_contractor_entries", async () => {
  const clientId = "00000000-0000-0000-0000-00000000aa01";
  const clientName = "DB_LEGACY_LOAD_TEST";
  const masterSheetId = "mock-master-legacy-db";
  const clientSheetId = "mock-client-legacy-db";
  const legacyBillId = "c2320677-e3f6-411b-b926-058a914a8d81";
  const newBillId = "e2320677-e3f6-411b-b926-058a914a8d99";

  const ki = makeCostKeyInfo("Xero", ["312 - Contractors"]);
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: clientId,
          client_name: clientName,
          client_sheet_id: clientSheetId,
          master_sheet_id: masterSheetId,
          metadata: {
            connector_pull_mode: "native",
            master_read_mode: "relational",
            master_ingestion_mode: "relational",
          },
        },
      ],
      tenant_key_info: [
        {
          client_id: clientId,
          client_name: clientName,
          normalized_key: "db_legacy_load_test",
          raw_key_info: ki,
          fy_start_date: "2026-01-01",
          contractor_categories: ["312 - Contractors"],
          passthrough_categories: [],
        },
      ],
      accounting_direct_costs: [],
      pulse_job_expenses: [
        {
          id: "00000000-0000-0000-0000-00000000e001",
          client_id: clientId,
          client_name: clientName,
          external_app_id: `${legacyBillId}-3`,
          amount: 100,
          is_placeholder: false,
        },
      ],
      pulse_contractor_entries: [
        {
          id: "00000000-0000-0000-0000-00000000c001",
          client_id: clientId,
          client_name: clientName,
          external_app_id: `${legacyBillId}-2`,
          amount: 200,
          is_placeholder: false,
        },
      ],
    },
  });

  const ctx = {
    clientId,
    clientName,
    masterSheetId,
    clientSheetId,
    connectorPullMode: "native",
    masterReadMode: "relational",
    masterIngestionMode: "relational",
  };
  const fetchImpl = makeMockFetch([
    { match: "/2.0/Accounts", body: { Accounts: [{ Code: "312", Name: "Contractors" }] } },
    {
      match: (u) => u.includes("ACCPAY") && u.includes("page=1"),
      body: {
        Invoices: [
          {
            InvoiceID: legacyBillId,
            DateString: "2026-10-01",
            Contact: { Name: "Legacy Placed Vendor" },
            Reference: "LP-1",
            Status: "PAID",
            Total: 300, AmountDue: 0, AmountPaid: 300,
            LineItems: [
              { LineItemID: "legacy-line-uuid-1", Description: "Placed Line 1", LineAmount: 100, TaxAmount: 0, AccountCode: "312" },
              { LineItemID: "legacy-line-uuid-2", Description: "Placed Line 2", LineAmount: 200, TaxAmount: 0, AccountCode: "312" },
            ],
          },
          {
            InvoiceID: newBillId,
            DateString: "2026-10-02",
            Contact: { Name: "Fresh Vendor" },
            Reference: "FV-1",
            Status: "PAID",
            Total: 400, AmountDue: 0, AmountPaid: 400,
            LineItems: [
              { LineItemID: "fresh-line-uuid-1", Description: "Fresh Line 1", LineAmount: 400, TaxAmount: 0, AccountCode: "312" },
            ],
          },
        ],
      },
    },
    { match: "ACCPAY", body: { Invoices: [] } },
    { match: "SPEND", body: { BankTransactions: [] } },
    { match: "ManualJournals", body: { ManualJournals: [] } },
  ]);

  const res = await pullNativeAccountingDirectCosts(ctx, {
    tokenOverride: { accessToken: "tok", tenantId: "xero-tenant-1" },
    fetchImpl,
    sleepImpl: fakeSleep,
    persistToDb: false,
    includeDbLegacyIds: true,
    keyInfoOverride: ki,
    nowDate: new Date("2026-11-15T12:00:00Z"),
  });

  assert.equal(gridRowByDesc(res.nextGrid, "Placed Line 1")[8], legacyBillId);
  assert.equal(gridRowByDesc(res.nextGrid, "Placed Line 2")[8], `${legacyBillId}-2`);
  assert.equal(gridRowByDesc(res.nextGrid, "Fresh Line 1")[8], "fresh-line-uuid-1");
});
