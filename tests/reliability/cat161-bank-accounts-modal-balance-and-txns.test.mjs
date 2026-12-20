import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  computeBankEnrichmentDateWindows,
  enrichAccountingBankAccounts,
} from "../../services/bankAccountsEnrichmentService.js";
import { fetchQuickBooksBankAccounts } from "../../services/quickbooksService.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function makeJsonRes(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

test("Cat161.1: computeBankEnrichmentDateWindows computes current and previous calendar month bounds", () => {
  const win = computeBankEnrichmentDateWindows(new Date(2026, 0, 15)); // 15 Jan 2026
  assert.equal(win.currMonthStartIso, "2026-01-01");
  assert.equal(win.todayIso, "2026-01-15");
  assert.equal(win.lastMonth.fromDate, "2025-12-01");
  assert.equal(win.lastMonth.toDate, "2025-12-31");
  assert.equal(win.lastMonth.label, "Dec 25");
});

test("Cat161.2: enrichAccountingBankAccounts enriches Xero balances (statement > ledger), counts txns excluding DELETED, counts both sides of transfers, and sorts active first", async () => {
  const accounts = [
    { id: "acc-arch", name: "Old Closed Account", status: "ARCHIVED", currency: "GBP" },
    { id: "acc-tax", name: "Tax Reserve Pot", status: "ACTIVE", currency: "GBP" },
    { id: "acc-op", name: "Operating Main", status: "ACTIVE", currency: "GBP" },
  ];

  const seenOpts = [];
  const fetchImpl = async (url, opts) => {
    seenOpts.push(opts);
    if (url.includes("/Reports/BankSummary")) {
      return makeJsonRes({
        Reports: [
          {
            Rows: [
              {
                RowType: "Header",
                Cells: [
                  { Value: "Bank Account" },
                  { Value: "Opening Balance" },
                  { Value: "Cash Received" },
                  { Value: "Cash Spent" },
                  { Value: "Closing Balance" },
                  { Value: "Statement Balance" },
                  { Value: "Difference" },
                ],
              },
              {
                RowType: "Section",
                Rows: [
                  {
                    RowType: "Row",
                    Cells: [
                      { Value: "Operating Main", Attributes: [{ Id: "account", Value: "acc-op" }] },
                      { Value: "1000.00" },
                      { Value: "500.00" },
                      { Value: "200.00" },
                      { Value: "1300.00" },
                      { Value: "1450.25" }, // statement preferred over ledger 1300.00
                      { Value: "150.25" },
                    ],
                  },
                  {
                    RowType: "Row",
                    Cells: [
                      { Value: "Tax Reserve Pot", Attributes: [{ Id: "account", Value: "acc-tax" }] },
                      { Value: "5000.00" },
                      { Value: "1000.00" },
                      { Value: "0.00" },
                      { Value: "6000.00" },
                      { Value: "—" }, // fallback to closing ledger balance
                      { Value: "0.00" },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      });
    }
    if (url.includes("/BankTransactions?")) {
      return makeJsonRes({
        BankTransactions: [
          { BankAccount: { AccountID: "acc-op", Name: "Operating Main" }, Status: "AUTHORISED" },
          { BankAccount: { AccountID: "acc-op", Name: "Operating Main" }, Status: "DELETED" }, // skipped
        ],
      });
    }
    if (url.includes("/Payments?")) {
      return makeJsonRes({
        Payments: [
          { Account: { AccountID: "acc-op", Name: "Operating Main" }, Status: "AUTHORISED" },
          { Account: { AccountID: "acc-op", Name: "Operating Main" }, Status: "DELETED" }, // skipped
        ],
      });
    }
    if (url.includes("/BankTransfers?")) {
      return makeJsonRes({
        BankTransfers: [
          {
            FromBankAccount: { AccountID: "acc-op", Name: "Operating Main" },
            ToBankAccount: { AccountID: "acc-tax", Name: "Tax Reserve Pot" },
          },
        ],
      });
    }
    return makeJsonRes({}, 404);
  };

  const res = await enrichAccountingBankAccounts({
    tool: "Xero",
    accessToken: "tok",
    tenantId: "ten-1",
    accounts,
    now: new Date(2026, 11, 20),
    fetchImpl,
    sleepImpl: async () => {},
  });

  assert.equal(seenOpts.every((o) => o?.redirect === "manual"), true, "All Xero calls must use redirect: manual");
  assert.equal(res.lastMonthLabel, "Nov 26");
  assert.equal(res.balanceAvailable, true);
  assert.equal(res.txnCountAvailable, true);

  // Sorted: Operating Main (3 txns) -> Tax Reserve Pot (1 txn) -> Old Closed Account (ARCHIVED)
  assert.deepEqual(
    res.accounts.map((a) => a.id),
    ["acc-op", "acc-tax", "acc-arch"]
  );
  assert.equal(res.accounts[0].currentBalance, 1450.25);
  assert.equal(res.accounts[0].balanceSource, "statement");
  assert.equal(res.accounts[0].lastMonthTxnCount, 3);

  assert.equal(res.accounts[1].currentBalance, 6000);
  assert.equal(res.accounts[1].balanceSource, "ledger");
  assert.equal(res.accounts[1].lastMonthTxnCount, 1);

  assert.equal(res.accounts[2].currentBalance, null);
  assert.equal(res.accounts[2].lastMonthTxnCount, 0);
});

test("Cat161.3: enrichAccountingBankAccounts degrades gracefully to null on Xero HTTP 500", async () => {
  const res = await enrichAccountingBankAccounts({
    tool: "Xero",
    accessToken: "tok",
    tenantId: "ten-1",
    accounts: [{ id: "acc-op", name: "Operating Main", status: "ACTIVE" }],
    now: new Date(2026, 11, 20),
    fetchImpl: async () => makeJsonRes({ error: "Server error" }, 500),
    sleepImpl: async () => {},
  });
  assert.equal(res.balanceAvailable, false);
  assert.equal(res.txnCountAvailable, false);
  assert.equal(res.accounts[0].currentBalance, null);
  assert.equal(res.accounts[0].lastMonthTxnCount, null);
});

test("Cat161.4: fetchQuickBooksBankAccounts extracts CurrentBalance and enrichAccountingBankAccounts counts all 6 QB txn types + BS fallback", async () => {
  const qbAccounts = await fetchQuickBooksBankAccounts("tok", "193514629168024", {
    sleepImpl: async () => {},
    fetchImpl: async () =>
      makeJsonRes({
        QueryResponse: {
          Account: [
            { Id: "10", Name: "Current Bank", AccountType: "Bank", Active: true, CurrentBalance: 12345.678 },
            { Id: "20", Name: "Tax Reserve Bank", AccountType: "Bank", Active: true },
          ],
        },
      }),
  });
  assert.equal(qbAccounts[0].currentBalance, 12345.68);
  assert.equal(qbAccounts[0].balanceSource, "ledger");
  assert.equal(qbAccounts[1].currentBalance, null);

  let hitBsFallback = false;
  const enriched = await enrichAccountingBankAccounts({
    tool: "QuickBooks",
    accessToken: "tok",
    realmId: "193514629168024",
    accounts: qbAccounts,
    now: new Date(2026, 11, 20),
    sleepImpl: async () => {},
    fetchImpl: async (url) => {
      if (url.includes("/reports/BalanceSheet")) {
        hitBsFallback = true;
        return makeJsonRes({
          Columns: { Column: [{ ColTitle: "" }, { ColTitle: "Total" }] },
          Rows: {
            Row: [
              {
                type: "Section",
                group: "BankAccounts",
                Header: { ColData: [{ value: "Cash at bank and in hand" }] },
                Rows: {
                  Row: [
                    {
                      type: "Data",
                      ColData: [
                        { value: "Tax Reserve Bank", id: "20" },
                        { value: "4200.50" },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        });
      }
      const decoded = decodeURIComponent(url);
      if (decoded.includes("FROM Purchase")) {
        return makeJsonRes({ QueryResponse: { Purchase: [{ AccountRef: { value: "10", name: "Current Bank" } }] } });
      }
      if (decoded.includes("FROM Deposit")) {
        return makeJsonRes({ QueryResponse: { Deposit: [{ DepositToAccountRef: { value: "10", name: "Current Bank" } }] } });
      }
      if (decoded.includes("FROM Transfer")) {
        return makeJsonRes({
          QueryResponse: {
            Transfer: [
              {
                FromAccountRef: { value: "10", name: "Current Bank" },
                ToAccountRef: { value: "20", name: "Tax Reserve Bank" },
              },
            ],
          },
        });
      }
      if (decoded.includes("FROM Payment")) {
        return makeJsonRes({ QueryResponse: { Payment: [{ DepositToAccountRef: { value: "10", name: "Current Bank" } }] } });
      }
      if (decoded.includes("FROM SalesReceipt")) {
        return makeJsonRes({ QueryResponse: { SalesReceipt: [{ DepositToAccountRef: { value: "10", name: "Current Bank" } }] } });
      }
      if (decoded.includes("FROM BillPayment")) {
        return makeJsonRes({ QueryResponse: { BillPayment: [{ CheckPayment: { BankAccountRef: { value: "10", name: "Current Bank" } } }] } });
      }
      return makeJsonRes({ QueryResponse: {} });
    },
  });

  assert.equal(hitBsFallback, true, "BalanceSheet fallback must run when any QB account lacks CurrentBalance");
  const curr = enriched.accounts.find((a) => a.id === "10");
  const tax = enriched.accounts.find((a) => a.id === "20");
  assert.equal(curr.currentBalance, 12345.68);
  assert.equal(curr.lastMonthTxnCount, 6);
  assert.equal(tax.currentBalance, 4200.5);
  assert.equal(tax.lastMonthTxnCount, 1);
});

test("Cat161.5: ClientSettingsView and SelectBankAccountsModal display current balance and last-month transaction label cleanly", () => {
  const clientView = fs.readFileSync(path.join(ROOT, "components/ClientSettingsView.jsx"), "utf8");
  assert.ok(clientView.includes("Current balance"), "ClientSettingsView must show Current balance label");
  assert.ok(clientView.includes("transaction last month"), "ClientSettingsView must handle singular transaction label");
  assert.ok(clientView.includes("transactions last month"), "ClientSettingsView must handle plural transactions label");
  assert.ok(clientView.includes("formatBankAccountBalance("), "ClientSettingsView must format current balance");
  assert.ok(
    clientView.includes("Already selected ({alreadySelectedAccounts.length})"),
    "ClientSettingsView must group already-selected accounts in a dedicated bottom section"
  );
  assert.ok(
    clientView.includes("Available accounts ({unassignedAccounts.length})"),
    "ClientSettingsView must label available accounts when already-selected section is present"
  );
  for (const label of ["Move from cash", "Move from tax reserve", "Move from non-cash"]) {
    assert.ok(clientView.includes(label), `ClientSettingsView must include "${label}" badge`);
  }
  const pillIdx = clientView.indexOf("{isChecked && otherInfo ? (");
  const balIdx = clientView.indexOf('width: "118px", flexShrink: 0, textAlign: "right"');
  assert.ok(pillIdx > 0 && balIdx > pillIdx, "Status pill must appear before fixed-width rightmost Current balance column");
  assert.equal(
    clientView.includes("return match || existingMatch || { name, id: \"\" };"),
    false,
    "Non-cash selection must not persist volatile currentBalance/lastMonthTxnCount fields"
  );

  const setupModal = fs.readFileSync(path.join(ROOT, "components/setup/SelectBankAccountsModal.jsx"), "utf8");
  assert.ok(setupModal.includes("Current balance:"), "SelectBankAccountsModal must show Current balance");
  assert.ok(setupModal.includes("last month"), "SelectBankAccountsModal must show last-month transaction tooltip");
});
