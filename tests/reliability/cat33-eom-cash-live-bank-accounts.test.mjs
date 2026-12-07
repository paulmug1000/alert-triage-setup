import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const { setControlPlaneSource } = await import("../../services/supabaseClient.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const {
  handleEomGetBankAccounts,
  invalidateEomMemoryCache_,
  syncEomCachedBankAccountsForClient,
} = await import("../../services/eomTools.js");
const { parseQuickBooksBalanceSheetBankAccounts } = await import("../../services/cashOpeningService.js");

function makeMockRes() {
  const out = { statusCode: 200, body: null };
  out.status = (code) => {
    out.statusCode = code;
    return out;
  };
  out.json = (payload) => {
    out.body = payload;
    return out;
  };
  return out;
}

test("Cat33: handleEomGetBankAccounts returns live tenant_key_info for Supabase clients and ignores stale Main cache (0 Sheets calls)", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({
    clientName: "Incredibble",
    includeTabHeaders: false,
  });
  const secondClientId = makeSyntheticUuid(9701);
  const thirdClientId = makeSyntheticUuid(9702);

  fixture.tables.clients.push(
    {
      id: secondClientId,
      client_name: "Empty Supa Client",
      normalized_key: "empty_supa_client",
      status: "live",
      client_mode: "supabase",
      master_mode: "supabase",
      master_sheet_id: "master-empty-supa",
      client_sheet_id: "client-empty-supa",
      metadata: {},
    },
    {
      id: thirdClientId,
      client_name: "Legacy Sheet Client",
      normalized_key: "legacy_sheet_client",
      status: "live",
      client_mode: "sheet",
      master_mode: "sheet",
      master_sheet_id: "master-legacy-sheet",
      client_sheet_id: "client-legacy-sheet",
      metadata: {},
    }
  );

  fixture.tables.tenant_key_info[0].tracked_bank_accounts = [
    "Starling Bank",
    "VAT (4252)",
    "Tax (5344)",
  ];
  fixture.tables.tenant_key_info[0].bank_account_details = [
    { name: "Starling Bank", id: "83" },
    { name: "VAT (4252)", id: "1150040002" },
    { name: "Tax (5344)", id: "1150040001" },
  ];
  fixture.tables.tenant_key_info[0].currency_symbol = "£";
  fixture.tables.tenant_key_info[0].updated_at = "2026-12-07T11:48:03.962Z";

  fixture.tables.tenant_key_info.push({
    client_id: secondClientId,
    client_name: "Empty Supa Client",
    tracked_bank_accounts: [],
    bank_account_details: [],
    currency_symbol: "$",
    updated_at: "2026-12-07T11:00:00.000Z",
  });

  fixture.tables.system_config = [{ key: "control_plane_source", value: { mode: "supabase" } }];
  fixture.tables.eom_cycles_and_tasks = [
    {
      id: makeSyntheticUuid(9710),
      work_month_key: "__global__",
      client_name: "__system__",
      record_type: "template",
      tasks_payload: {
        schemaVersion: 2,
        seededAt: "2026-11-15T17:14:31.086Z",
        templates: [],
        excludedClients: [],
        defaultTasks: [],
        bankAccountsByClient: {
          Incredibble: ["Main"],
          "Empty Supa Client": ["Main"],
          "Legacy Sheet Client": ["Legacy HSBC"],
        },
        bankAccountsLoadedAt: "2026-08-19T08:00:05.144Z",
      },
      updated_at: "2026-11-15T17:14:31.086Z",
    },
  ];

  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateEomMemoryCache_();

  const { rawSheets } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  await setControlPlaneSource("supabase");
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets must not be called by handleEomGetBankAccounts in Supabase mode"),
  });

  // 1. Admin gets live Incredibble accounts (not stale ["Main"]), no stale fallback for Empty Supa Client, and fallback for Legacy Sheet Client
  const adminRes = makeMockRes();
  await handleEomGetBankAccounts(
    {
      body: { automationCommanderSheetId: "ac-sheet-id" },
      isSystemAuthorized: true,
    },
    adminRes,
    rawSheets
  );

  assert.equal(adminRes.statusCode, 200);
  assert.equal(adminRes.body?.success, true);
  assert.deepEqual(adminRes.body?.accountsByClient?.Incredibble, [
    "Starling Bank",
    "VAT (4252)",
    "Tax (5344)",
  ]);
  assert.deepEqual(adminRes.body?.accountDetailsByClient?.Incredibble, [
    { name: "Starling Bank", id: "83" },
    { name: "VAT (4252)", id: "1150040002" },
    { name: "Tax (5344)", id: "1150040001" },
  ]);
  assert.equal(adminRes.body?.currencySymbolByClient?.Incredibble, "£");
  assert.equal(
    "Empty Supa Client" in (adminRes.body?.accountsByClient || {}),
    false,
    "Supabase client with 0 configured accounts must not fall back to stale Main cache"
  );
  assert.deepEqual(adminRes.body?.accountsByClient?.["Legacy Sheet Client"], ["Legacy HSBC"]);
  assert.equal(rawSheets.__calls.length, 0, "Zero Google Sheets calls expected");

  // 2. Non-admin ClientManager only sees their assigned client
  const cmRes = makeMockRes();
  await handleEomGetBankAccounts(
    {
      body: { automationCommanderSheetId: "ac-sheet-id" },
      _liveSessionUser: {
        email: "cm@example.com",
        role: "ClientManager",
        isAdmin: false,
        assignedClients: ["Incredibble"],
      },
    },
    cmRes,
    rawSheets
  );
  assert.equal(cmRes.statusCode, 200);
  assert.deepEqual(Object.keys(cmRes.body?.accountsByClient || {}), ["Incredibble"]);
  assert.deepEqual(Object.keys(cmRes.body?.accountDetailsByClient || {}), ["Incredibble"]);
  assert.deepEqual(Object.keys(cmRes.body?.currencySymbolByClient || {}), ["Incredibble"]);

  // 3. syncEomCachedBankAccountsForClient updates the __global__ cache cleanly with 0 Sheets calls
  const synced = await syncEomCachedBankAccountsForClient(
    "Incredibble",
    ["Starling Bank", "VAT (4252)", "Tax (5344)"],
    "client_settings"
  );
  assert.equal(synced, true);
  assert.equal(rawSheets.__calls.length, 0);
});

test("Cat33: parseQuickBooksBalanceSheetBankAccounts handles flat accounts and parent/sub-account sections while excluding totals", () => {
  const sampleQbReport = {
    Rows: {
      Row: [
        {
          type: "Section",
          Header: { ColData: [{ value: "Bank Accounts" }, { value: "" }] },
          Rows: {
            Row: [
              {
                type: "Data",
                ColData: [
                  { id: "83", value: "Starling Bank" },
                  { value: "12450.50" },
                ],
              },
              {
                type: "Section",
                Header: {
                  ColData: [
                    { id: "1150040002", value: "VAT (4252)" },
                    { value: "4200.00" },
                  ],
                },
                Rows: {
                  Row: [
                    {
                      type: "Data",
                      ColData: [
                        { id: "1150040003", value: "VAT Sub-reserve" },
                        { value: "500.00" },
                      ],
                    },
                  ],
                },
                Summary: {
                  ColData: [{ value: "Total VAT (4252)" }, { value: "4700.00" }],
                },
              },
            ],
          },
          Summary: {
            ColData: [{ value: "Total Bank Accounts" }, { value: "17150.50" }],
          },
        },
        {
          type: "Section",
          Header: { ColData: [{ value: "Accounts Receivable" }, { value: "" }] },
          Rows: {
            Row: [
              {
                type: "Data",
                ColData: [{ id: "7", value: "Debtors" }, { value: "9000.00" }],
              },
            ],
          },
        },
      ],
    },
  };

  const parsed = parseQuickBooksBalanceSheetBankAccounts(sampleQbReport);
  assert.deepEqual(
    parsed.map((a) => ({ id: a.accountId, name: a.accountName, bal: a.closingXeroBalance })),
    [
      { id: "83", name: "Starling Bank", bal: 12450.5 },
      { id: "1150040002", name: "VAT (4252)", bal: 4200 },
      { id: "1150040003", name: "VAT Sub-reserve", bal: 500 },
    ]
  );
});

test("Cat33: ToolsView EoM cash wiring fetches live bank accounts, auto-fetches balances on entry, and distinguishes verified vs unverified accounting pills", () => {
  const toolsSrc = fs.readFileSync(path.join(ROOT, "components/ToolsView.jsx"), "utf8");
  assert.equal(
    toolsSrc.includes("if (eomBankAccountsByClient !== null) return;"),
    false,
    "Stale in-session bank account short-circuit must stay removed"
  );
  assert.match(toolsSrc, /fetchLiveBankAccounts/);
  assert.match(toolsSrc, /fetchSingleClientCashBalance/);
  assert.match(toolsSrc, /isVerifiedReconciled\s*=\s*Boolean\(match\.hasStatementBalance\s*&&\s*match\.isReconciled\)/);
  assert.match(toolsSrc, /from \$\{toolLabel\} \(reconciled\)/);
  assert.match(toolsSrc, /ledger \(check unreconciled items\)/);
  assert.match(toolsSrc, /verifiedMatchedCount >= 2[\s\S]*Use all reconciled from \{toolLabel\}/);
  assert.match(toolsSrc, /if \(info\.isVerifiedReconciled\)/);
  assert.match(toolsSrc, /Bank accounts are loaded automatically from Client settings\./);
  assert.equal(
    toolsSrc.includes("Load bank account information"),
    false,
    "Legacy manual cache-load prompt must stay replaced"
  );
});
