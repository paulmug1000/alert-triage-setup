import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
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
  parseXeroBankSummaryReport,
  fetchXeroOrganisationLockDates,
  fetchXeroUnreconciledLedgerItems,
} = await import("../../services/xeroService.js");
const {
  parseQuickBooksTransactionListReconciliation,
  fetchQuickBooksPreferencesLockDate,
} = await import("../../services/quickbooksService.js");
const {
  classifyBankReconciliationStatus,
  fetchClientBankReconciliationStatus,
  invalidateBankReconStatusCache,
} = await import("../../services/bankReconciliationStatusService.js");
const { saveIntegrationTokens } = await import("../../services/vaultService.js");
const { handleEomGetBankReconStatus } = await import("../../services/eomTools.js");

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

function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

test("Cat60: parseXeroBankSummaryReport parses 5-column standard and 6-column FX Gain reports", () => {
  const report5 = {
    Reports: [{
      Rows: [
        {
          RowType: "Header",
          Cells: [
            { Value: "Bank Accounts" },
            { Value: "Opening Balance" },
            { Value: "Cash Received" },
            { Value: "Cash Spent" },
            { Value: "Closing Balance" },
          ],
        },
        {
          RowType: "Section",
          Rows: [
            {
              RowType: "Row",
              Cells: [
                { Value: "Starling Bank", Attributes: [{ Id: "account", Value: "acc-1" }] },
                { Value: "1000.00" },
                { Value: "2500.00" },
                { Value: "500.00" },
                { Value: "3000.00" },
              ],
            },
          ],
        },
      ],
    }],
  };

  const parsed5 = parseXeroBankSummaryReport(report5);
  assert.equal(parsed5.length, 1);
  assert.equal(parsed5[0].accountId, "acc-1");
  assert.equal(parsed5[0].closingXeroBalance, 3000);
  assert.equal(parsed5[0].hasStatementBalance, false);

  const report6 = {
    Reports: [{
      Rows: [
        {
          RowType: "Header",
          Cells: [
            { Value: "Bank Accounts" },
            { Value: "Opening Balance" },
            { Value: "Cash Received" },
            { Value: "Cash Spent" },
            { Value: "FX Gain" },
            { Value: "Closing Balance" },
          ],
        },
        {
          RowType: "Section",
          Rows: [
            {
              RowType: "Row",
              Cells: [
                { Value: "USD Account", Attributes: [{ Id: "acc-usd" }] },
                { Value: "100.00" },
                { Value: "50.00" },
                { Value: "20.00" },
                { Value: "5.50" },
                { Value: "135.50" },
              ],
            },
          ],
        },
      ],
    }],
  };

  const parsed6 = parseXeroBankSummaryReport(report6);
  assert.equal(parsed6.length, 1);
  assert.equal(parsed6[0].closingXeroBalance, 135.5);
});

test("Cat60: fetchXeroOrganisationLockDates and fetchXeroUnreconciledLedgerItems filter bank accounts, convert FX, and skip pot transfers", async () => {
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/Organisation")) {
        return makeJsonResponse(200, {
          Organisations: [{
            PeriodLockDate: "/Date(1795996800000+0000)/", // 2026-11-30
            EndOfYearLockDate: "/Date(1774915200000+0000)/", // 2026-03-31
            FinancialYearEndMonth: 3,
          }],
        });
      }
      if (u.includes("/BankTransactions")) {
        return makeJsonResponse(200, {
          BankTransactions: [
            {
              BankTransactionID: "bt-1",
              Status: "AUTHORISED",
              Type: "SPEND",
              DateString: "2026-11-10T00:00:00",
              Total: 250,
              CurrencyRate: 1.25,
              BankAccount: { AccountID: "bank-1", Name: "Current" },
              Contact: { Name: "Adobe" },
              LineItems: [{ Description: "Software" }],
              Reference: "SUB-1",
            },
            {
              BankTransactionID: "bt-del",
              Status: "DELETED",
              Type: "SPEND",
              DateString: "2026-11-11",
              Total: 99,
              BankAccount: { AccountID: "bank-1", Name: "Current" },
            },
            {
              BankTransactionID: "bt-void",
              Status: "VOIDED",
              Type: "RECEIVE",
              DateString: "2026-11-12",
              Total: 50,
              BankAccount: { AccountID: "bank-1", Name: "Current" },
            },
            {
              BankTransactionID: "bt-xfer",
              Status: "AUTHORISED",
              Type: "SPEND-TRANSFER",
              DateString: "2026-11-12",
              Total: 100,
              BankAccount: { AccountID: "bank-1", Name: "Current" },
            },
          ],
        });
      }
      if (u.includes("/Payments")) {
        return makeJsonResponse(200, {
          Payments: [
            {
              PaymentID: "pay-bank",
              Status: "AUTHORISED",
              PaymentType: "ACCRECPAYMENT",
              DateString: "2026-11-15",
              Amount: 600,
              BankAmount: 500,
              Account: { AccountID: "bank-1", Name: "Current" },
              Invoice: { InvoiceNumber: "INV-10", Contact: { Name: "Acme" } },
            },
            {
              PaymentID: "pay-dla",
              Status: "AUTHORISED",
              PaymentType: "ACCPAYPAYMENT",
              DateString: "2026-11-16",
              Amount: 999,
              Account: { AccountID: "dla-999", Name: "Directors Loan Account" },
              Invoice: { InvoiceNumber: "BILL-1", Contact: { Name: "Supplier" } },
            },
          ],
        });
      }
      if (u.includes("/BankTransfers")) {
        return makeJsonResponse(200, {
          BankTransfers: [
            {
              BankTransferID: "xf-ext",
              DateString: "2026-11-20",
              Amount: 150,
              FromBankAccount: { AccountID: "bank-1", Name: "Current" },
              ToBankAccount: { AccountID: "bank-2", Name: "Savings" },
              FromIsReconciled: false,
              ToIsReconciled: true,
              Reference: "Sweep",
            },
            {
              BankTransferID: "xf-pot",
              DateString: "2026-11-21",
              Amount: 300,
              FromBankAccount: { AccountID: "bank-1", Name: "Starling" },
              ToBankAccount: { AccountID: "pot-1", Name: "Starling: Tax" },
              FromIsReconciled: false,
              ToIsReconciled: false,
            },
          ],
        });
      }
      return makeJsonResponse(404, {});
    };

    const lock = await fetchXeroOrganisationLockDates("tok", "tenant-1");
    assert.equal(lock.periodLockDate, "2026-11-30");
    assert.equal(lock.endOfYearLockDate, "2026-03-31");
    assert.equal(lock.effectiveLockDate, "2026-11-30");
    assert.equal(lock.financialYearEndMonth, 3);

    const res = await fetchXeroUnreconciledLedgerItems({
      accessToken: "tok",
      tenantId: "tenant-1",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      accountsMeta: [
        { id: "bank-1", name: "Current", currency: "GBP", status: "ACTIVE" },
        { id: "bank-2", name: "Savings", currency: "GBP", status: "ACTIVE" },
      ],
    });

    assert.equal(res.warnings.length, 0);
    assert.equal(res.items.length, 3);
    assert.deepEqual(
      res.items.map((i) => ({ id: i.id, amt: i.amount, dir: i.direction })),
      [
        { id: "bt-1", amt: 200, dir: "out" }, // 250 / 1.25
        { id: "pay-bank", amt: 500, dir: "in" }, // BankAmount preferred over Amount, DLA skipped
        { id: "xf-ext:from", amt: 150, dir: "out" }, // Pot transfer skipped, ToIsReconciled=true skipped
      ]
    );
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("Cat60: parseQuickBooksTransactionListReconciliation and fetchQuickBooksPreferencesLockDate handle Cleared/Reconciled/Uncleared and skip £0 rows", async () => {
  const sampleReport = {
    Columns: {
      Column: [
        { ColTitle: "Date", MetaData: [{ Name: "ColKey", Value: "tx_date" }] },
        { ColTitle: "Transaction Type", MetaData: [{ Name: "ColKey", Value: "txn_type" }] },
        { ColTitle: "Num", MetaData: [{ Name: "ColKey", Value: "doc_num" }] },
        { ColTitle: "Name", MetaData: [{ Name: "ColKey", Value: "name" }] },
        { ColTitle: "Memo/Description", MetaData: [{ Name: "ColKey", Value: "memo" }] },
        { ColTitle: "Clr", MetaData: [{ Name: "ColKey", Value: "is_cleared" }] },
        { ColTitle: "Amount", MetaData: [{ Name: "ColKey", Value: "subt_nat_amount" }] },
      ],
    },
    Rows: {
      Row: [
        {
          type: "Section",
          Rows: {
            Row: [
              {
                type: "Data",
                ColData: [
                  { value: "2026-11-01" },
                  { value: "Payment" },
                  { value: "" },
                  { value: "Zero Client" },
                  { value: "Credit applied" },
                  { value: "Uncleared" },
                  { value: "0.00" },
                ],
              },
              {
                type: "Data",
                ColData: [
                  { value: "2026-11-05" },
                  { value: "Expense" },
                  { value: "E-12" },
                  { value: "Hosting Co" },
                  { value: "Server" },
                  { value: "Uncleared" },
                  { value: "-125.50" },
                ],
              },
              {
                type: "Data",
                ColData: [
                  { value: "2026-11-06" },
                  { value: "Deposit" },
                  { value: "" },
                  { value: "Client B" },
                  { value: "Invoice" },
                  { value: "Cleared" },
                  { value: "1,000.00" },
                ],
              },
              {
                type: "Data",
                ColData: [
                  { value: "2026-11-07" },
                  { value: "Expense" },
                  { value: "" },
                  { value: "Rent" },
                  { value: "Office" },
                  { value: "Reconciled" },
                  { value: "(500.00)" },
                ],
              },
            ],
          },
          Summary: { ColData: [{ value: "Total" }, {}, {}, {}, {}, {}, { value: "374.50" }] },
        },
      ],
    },
  };

  const parsed = parseQuickBooksTransactionListReconciliation(sampleReport, {
    accountId: "83",
    accountName: "Starling Bank",
  });

  assert.equal(parsed.totalTxnCount, 3);
  assert.equal(parsed.unclearedCount, 1);
  assert.equal(parsed.unclearedAbsTotal, 125.5);
  assert.equal(parsed.unclearedNetTotal, -125.5);
  assert.equal(parsed.clearedCount, 1);
  assert.equal(parsed.reconciledCount, 1);
  assert.equal(parsed.unclearedItems[0].reference, "E-12");
  assert.equal(parsed.unclearedItems[0].direction, "out");

  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => makeJsonResponse(200, {
      Preferences: { AccountingInfoPrefs: { BookCloseDate: "2026-11-30" } },
    });
    const pref = await fetchQuickBooksPreferencesLockDate("qb-tok", "123456789");
    assert.equal(pref.bookCloseDate, "2026-11-30");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("Cat60: classifyBankReconciliationStatus handles all 5 statuses and avoids cancelling opposite unreconciled amounts", () => {
  const active = [{ accountId: "1", accountName: "Bank", included: true }];

  // 1. Reconciled (0 items + Pulse closing matches ledger)
  const r1 = classifyBankReconciliationStatus({
    accountingTool: "Xero",
    activeAccounts: active,
    hasPulseClosingBalance: true,
    pulseClosingTotal: 5000,
    ledgerTotal: 5000,
    unreconciledItems: [],
    isLockedForMonth: true,
  });
  assert.equal(r1.reconStatus, "reconciled");
  assert.equal(r1.bankVsLedgerDiff, 0);

  // 2. Unreconciled via opposite-sign ledger items (+500 and -500 must NOT cancel to £0)
  const r2 = classifyBankReconciliationStatus({
    accountingTool: "Xero",
    activeAccounts: active,
    hasPulseClosingBalance: true,
    pulseClosingTotal: 5000,
    ledgerTotal: 5000,
    unreconciledItems: [
      { amount: 500, signedAmount: 500, direction: "in" },
      { amount: 500, signedAmount: -500, direction: "out" },
    ],
  });
  assert.equal(r2.reconStatus, "unreconciled");
  assert.equal(r2.unreconciledCount, 2);
  assert.equal(r2.unreconciledAbsTotal, 1000);
  assert.equal(r2.unreconciledNetTotal, 0);

  // 3. Unreconciled via bank vs ledger diff (0 ledger items, but bank balance differs)
  const r3 = classifyBankReconciliationStatus({
    accountingTool: "QuickBooks",
    activeAccounts: active,
    hasPulseClosingBalance: true,
    pulseClosingTotal: 5250,
    ledgerTotal: 5000,
    unreconciledItems: [],
  });
  assert.equal(r3.reconStatus, "unreconciled");
  assert.equal(r3.hasBankVsLedgerDiff, true);
  assert.equal(r3.bankVsLedgerDiff, 250);

  // 4. Ledger clean (0 items, no Pulse closing balance entered yet)
  const r4 = classifyBankReconciliationStatus({
    accountingTool: "Xero",
    activeAccounts: active,
    hasPulseClosingBalance: false,
    pulseClosingTotal: null,
    ledgerTotal: 5000,
    unreconciledItems: [],
    isLockedForMonth: false,
  });
  assert.equal(r4.reconStatus, "ledger_clean");

  // 5. No integration & Error
  const r5 = classifyBankReconciliationStatus({ accountingTool: "None" });
  assert.equal(r5.reconStatus, "no_integration");
  const r6 = classifyBankReconciliationStatus({ accountingTool: "Xero", activeAccounts: [], integrationNote: "Boom" });
  assert.equal(r6.reconStatus, "error");
});

test("Cat60: handleEomGetBankReconStatus enforces auth, read-only lock, tenant scoping, batch cap, and 0 Sheets calls", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({
    clientName: "AlphaCo",
    includeTabHeaders: false,
  });
  const betaId = makeSyntheticUuid(9801);
  fixture.tables.clients.push({
    id: betaId,
    client_name: "BetaCo",
    normalized_key: "betaco",
    status: "live",
    master_sheet_id: "master-beta",
    client_sheet_id: "client-beta",
    metadata: {},
  });
  fixture.tables.tenant_key_info.push({
    client_id: betaId,
    client_name: "BetaCo",
    tracked_bank_accounts: [],
    bank_account_details: [],
    currency_symbol: "£",
  });
  fixture.tables.system_config = [{ key: "control_plane_source", value: { mode: "supabase" } }];

  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateBankReconStatusCache("AlphaCo");
  invalidateBankReconStatusCache("BetaCo");

  const { rawSheets } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  await setControlPlaneSource("supabase");
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets must not be called by handleEomGetBankReconStatus"),
  });

  // 1. Blocks read-only session
  const roRes = makeMockRes();
  await handleEomGetBankReconStatus(
    {
      body: { monthKey: "2026-11", clients: [{ clientName: "AlphaCo" }] },
      _liveSessionUser: { email: "ro@example.com", role: "ClientManager", isReadOnly: true, assignedClients: ["AlphaCo"] },
    },
    roRes,
    rawSheets
  );
  assert.equal(roRes.statusCode, 403);

  // 2. Rejects > 60 clients
  const tooMany = Array.from({ length: 61 }, (_, i) => ({ clientName: `Client${i}` }));
  const capRes = makeMockRes();
  await handleEomGetBankReconStatus(
    {
      body: { monthKey: "2026-11", clients: tooMany },
      _liveSessionUser: { email: "admin@example.com", role: "Admin", isAdmin: true },
    },
    capRes,
    rawSheets
  );
  assert.equal(capRes.statusCode, 400);

  // 3. ClientManager authorized for AlphaCo, denied for BetaCo; 0 Sheets calls
  const cmRes = makeMockRes();
  await handleEomGetBankReconStatus(
    {
      body: {
        monthKey: "2026-11",
        clients: [{ clientName: "AlphaCo" }, { clientName: "BetaCo" }],
      },
      _liveSessionUser: {
        email: "cm@example.com",
        role: "ClientManager",
        isAdmin: false,
        assignedClients: ["AlphaCo"],
      },
    },
    cmRes,
    rawSheets
  );
  assert.equal(cmRes.statusCode, 200);
  assert.equal(cmRes.body?.success, true);
  assert.equal(cmRes.body?.results?.[0]?.clientName, "AlphaCo");
  assert.equal(cmRes.body?.results?.[0]?.reconStatus, "no_integration");
  assert.equal(cmRes.body?.results?.[1]?.clientName, "BetaCo");
  assert.equal(cmRes.body?.results?.[1]?.reconStatus, "error");
  assert.equal(cmRes.body?.results?.[1]?.note, "Not authorized for client.");

  // 4. Blocks UUID-only cross-tenant request and clientId/clientName mismatch
  const uuidRes = makeMockRes();
  await handleEomGetBankReconStatus(
    {
      body: {
        monthKey: "2026-11",
        clients: [
          { clientId: betaId },
          { clientId: betaId, clientName: "AlphaCo" },
        ],
      },
      _liveSessionUser: {
        email: "cm@example.com",
        role: "ClientManager",
        isAdmin: false,
        assignedClients: ["AlphaCo"],
      },
    },
    uuidRes,
    rawSheets
  );
  assert.equal(uuidRes.statusCode, 200);
  assert.equal(uuidRes.body?.results?.[0]?.reconStatus, "error");
  assert.equal(uuidRes.body?.results?.[0]?.note, "Forbidden workspace binding.");
  assert.equal(uuidRes.body?.results?.[1]?.reconStatus, "error");
  assert.equal(uuidRes.body?.results?.[1]?.note, "Forbidden workspace binding.");

  // 5. Cache isolation: mutating returned accounts/warnings/note must not pollute subsequent cached reads
  invalidateBankReconStatusCache("AlphaCo", "2026-11");
  const prevFetch = globalThis.fetch;
  const prevEncKey = process.env.INTEGRATION_ENCRYPTION_KEY;
  if (!process.env.INTEGRATION_ENCRYPTION_KEY) {
    process.env.INTEGRATION_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  }
  try {
    await saveIntegrationTokens({
      clientKey: "AlphaCo",
      clientName: "AlphaCo",
      masterSheetId: fixture.masterSheetId,
      tool: "xero",
      tokens: {
        accessToken: "tok-xero",
        refreshToken: "ref-xero",
        expiresIn: 3600,
      },
      metadata: {
        tenantId: "org-alpha",
        tenantName: "AlphaCo Ltd",
      },
    });
    invalidateBankReconStatusCache("AlphaCo", "2026-11");

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/Accounts")) {
        return makeJsonResponse(200, { Accounts: [{ AccountID: "acc-main-1", Name: "Main Bank", Status: "ACTIVE" }] });
      }
      if (u.includes("/Reports/BankSummary")) {
        return makeJsonResponse(200, {
          Reports: [{
            Rows: [
              { RowType: "Header", Cells: [{ Value: "Bank Accounts" }, { Value: "Opening Balance" }, { Value: "Cash Received" }, { Value: "Cash Spent" }, { Value: "Closing Balance" }] },
              { RowType: "Section", Rows: [{ RowType: "Row", Cells: [{ Value: "Main Bank", Attributes: [{ Id: "account", Value: "acc-main-1" }] }, { Value: "100.00" }, { Value: "50.00" }, { Value: "0.00" }, { Value: "150.00" }] }] },
            ],
          }],
        });
      }
      if (u.includes("/Organisation")) {
        return makeJsonResponse(200, { Organisations: [{ PeriodLockDate: "2026-11-30" }] });
      }
      if (u.includes("/BankTransactions")) return makeJsonResponse(200, { BankTransactions: [] });
      if (u.includes("/Payments")) return makeJsonResponse(200, { Payments: [] });
      if (u.includes("/BankTransfers")) return makeJsonResponse(200, { BankTransfers: [] });
      return makeJsonResponse(404, {});
    };

    const first = await fetchClientBankReconciliationStatus({ clientName: "AlphaCo", monthKey: "2026-11" });
    assert.equal(first.fromCache, false);
    assert.equal(first.reconStatus, "ledger_clean");
    assert.equal(first.accounts.length, 1);
    first.note = "MUTATED_NOTE";
    first.warnings.push("MUTATED_WARNING");
    first.accounts[0].accountName = "MUTATED_ACCOUNT";

    const second = await fetchClientBankReconciliationStatus({ clientName: "AlphaCo", monthKey: "2026-11" });
    assert.equal(second.fromCache, true);
    assert.notEqual(second.note, "MUTATED_NOTE");
    assert.deepEqual(second.warnings, []);
    assert.equal(second.accounts[0].accountName, "Main Bank");

    // 6. Sentence-case statusSummary when bank differs from ledger with 0 unreconciled ledger items
    const { getSupabaseAdmin } = await import("../../services/supabaseClient.js");
    await getSupabaseAdmin().from("pulse_cash_adjustments").insert({
      client_id: fixture.clientId,
      client_name: "AlphaCo",
      sheet_row_num: 36,
      sheet_col_idx: 2,
      period_ym: "2026-11",
      line_key: "closing_balance",
      numeric_value: 100,
      raw_value: "100",
      formula: "",
    });
    invalidateBankReconStatusCache("AlphaCo", "2026-11");
    const withDiff = await fetchClientBankReconciliationStatus({
      clientName: "AlphaCo",
      monthKey: "2026-11",
      forceRefresh: true,
    });
    assert.equal(withDiff.reconStatus, "unreconciled");
    assert.equal(withDiff.unreconciledCount, 0);
    assert.equal(withDiff.bankVsLedgerDiff, -50);
    assert.equal(withDiff.statusSummary, "Closing bank differs from Xero ledger by -£50.00 as of 30 Nov 2026.");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevEncKey === undefined) {
      delete process.env.INTEGRATION_ENCRYPTION_KEY;
    } else {
      process.env.INTEGRATION_ENCRYPTION_KEY = prevEncKey;
    }
  }

  assert.equal(rawSheets.__calls.length, 0);
});

test("Cat60: UI and API contracts enforce rate limit, sentence case, and zero spreadsheet jargon", () => {
  const triageSrc = fs.readFileSync(path.join(ROOT, "pages/api/triage.js"), "utf8");
  const toolsSrc = readModuleFamilySource(ROOT, "components/ToolsView.jsx");
  const reconTabSrc = readModuleFamilySource(ROOT, "components/CashflowReconTab.jsx");
  const modalSrc = fs.readFileSync(path.join(ROOT, "components/BankReconDetailModal.jsx"), "utf8");

  assert.match(triageSrc, /action === "eom_get_bank_recon_status"[\s\S]{0,400}checkRateLimit\("eom-bank-recon-status"/);
  assert.match(triageSrc, /action === "check_bank_reconciliation_status"[\s\S]{0,400}checkRateLimit\("bank-recon-status"/);

  assert.match(toolsSrc, /eom_get_bank_recon_status/);
  assert.match(toolsSrc, /Check bank recon \(/);
  assert.match(toolsSrc, /BankReconStatusBadge/);
  assert.match(toolsSrc, /BankReconDetailModal/);

  assert.match(reconTabSrc, /eom_get_bank_recon_status/);
  assert.match(reconTabSrc, /bank reconciliation/);
  assert.match(reconTabSrc, /BankReconDetailModal/);
  assert.match(reconTabSrc, /\$\{ledgerToolLabel\}/);
  assert.match(reconTabSrc, /if \(unreconLedgerCount > 0\)[\s\S]{0,260}!bankReconStatus\.hasPulseClosingBalance/);
  assert.equal(/bankReconStatus\.unreconciledCount \|\| 0\} unreconciled item/.test(reconTabSrc), false);

  assert.match(modalSrc, /unreconciled ledger \(/);
  assert.match(modalSrc, /Unreconciled ledger items/);

  // Zero spreadsheet terms in BankReconDetailModal
  assert.equal(/\b(spreadsheet|worksheet|tabName|KeyInfo|Row 36|IMPORTRANGE)\b/i.test(modalSrc), false);
});
