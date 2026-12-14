import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const {
  fetchQuickBooksAccountTransactions,
  fetchQuickBooksBankAccounts,
  getQBCompanyInfo,
} = await import("../../services/quickbooksService.js");
const { connectorFetch } = await import("../../services/nativeConnectorUtils.js");
const { autoCategorizeTransaction } = await import("../../services/bankTransactionsService.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

test.after(async () => {
  try {
    const { redisClient } = await import("../../services/redisClient.js");
    if (redisClient?.quit) await redisClient.quit();
    else if (redisClient?.destroy) redisClient.destroy();
  } catch { }
});

function createMockFetch(routes) {
  return async (url) => {
    const decoded = decodeURIComponent(String(url));
    for (const [needle, handler] of routes) {
      if (decoded.includes(needle)) {
        const res = typeof handler === "function" ? await handler(decoded) : handler;
        const status = res.status ?? 200;
        return {
          ok: status >= 200 && status < 300,
          status,
          async json() {
            return res.body;
          },
          async text() {
            return JSON.stringify(res.body);
          },
        };
      }
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return { QueryResponse: {} };
      },
      async text() {
        return JSON.stringify({ QueryResponse: {} });
      },
    };
  };
}

test("fetchQuickBooksAccountTransactions imports TaxPayment (payment and refund) and maps both to VAT", async () => {
  const originalFetch = global.fetch;
  global.fetch = createMockFetch([
    [
      "from TaxPayment",
      {
        body: {
          QueryResponse: {
            TaxPayment: [
              {
                Id: "7510",
                PaymentDate: "2026-11-11",
                PaymentAccountRef: { value: "83", name: "Starling Bank" },
                PaymentAmount: 11231.33,
                Description: "Created using automatic matching",
                Refund: false,
              },
              {
                Id: "7599",
                PaymentDate: "2026-11-20",
                PaymentAccountRef: { value: "83", name: "Starling Bank" },
                PaymentAmount: 450.25,
                Description: "VAT repayment",
                Refund: true,
              },
              {
                Id: "7600",
                PaymentDate: "2026-11-22",
                PaymentAccountRef: { value: "99", name: "Other Bank" },
                PaymentAmount: 999.0,
                Refund: false,
              },
            ],
          },
        },
      },
    ],
  ]);

  try {
    const txns = await fetchQuickBooksAccountTransactions({
      accessToken: "tok",
      realmId: "193514629168024",
      accountId: "83",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
    });

    assert.equal(txns.length, 2);

    const payment = txns.find(t => t.sourceId === "7510");
    assert.ok(payment);
    assert.equal(payment.sourceType, "qb_tax_payment");
    assert.equal(payment.date, "2026-11-11");
    assert.equal(payment.payee, "HMRC VAT");
    assert.equal(payment.outAmount, 11231.33);
    assert.equal(payment.inAmount, 0);
    assert.equal(payment.rawType, "VAT Payment");
    assert.equal(payment.suggestedCategory, "VAT");

    const refund = txns.find(t => t.sourceId === "7599");
    assert.ok(refund);
    assert.equal(refund.sourceType, "qb_tax_refund");
    assert.equal(refund.outAmount, 0);
    assert.equal(refund.inAmount, 450.25);
    assert.equal(refund.rawType, "VAT Refund");
    assert.equal(refund.suggestedCategory, "VAT");

    // Learning map with "hmrc" -> "PAYE" must NOT override qb_tax_payment or qb_tax_refund
    const learningMap = new Map([
      ["hmrc", { category: "PAYE", probability: 0.95 }],
    ]);
    const payCat = autoCategorizeTransaction(payment, learningMap);
    assert.equal(payCat.category, "VAT");
    assert.equal(payCat.reason, "GL Mapped");

    const refCat = autoCategorizeTransaction(refund, learningMap);
    assert.equal(refCat.category, "VAT");
    assert.equal(refCat.reason, "GL Mapped");
  } finally {
    global.fetch = originalFetch;
  }
});

test("fetchQuickBooksAccountTransactions imports RefundReceipt as outflow with home currency resolution", async () => {
  const originalFetch = global.fetch;
  global.fetch = createMockFetch([
    [
      "from RefundReceipt",
      {
        body: {
          QueryResponse: {
            RefundReceipt: [
              {
                Id: "8101",
                TxnDate: "2026-11-14",
                DocNumber: "RR-101",
                DepositToAccountRef: { value: "83", name: "Starling Bank" },
                CustomerRef: { value: "12", name: "Acme Client" },
                TotalAmt: 100.0,
                HomeTotalAmt: 80.5,
                PrivateNote: "Overpayment refund",
              },
              {
                Id: "8102",
                TxnDate: "2026-11-15",
                DepositToAccountRef: { value: "83", name: "Starling Bank" },
                CustomerRef: { value: "13", name: "Euro Client" },
                TotalAmt: 100.0,
                ExchangeRate: 0.85,
                Line: [{ Description: "Credit refund" }],
              },
              {
                Id: "8103",
                TxnDate: "2026-11-16",
                DepositToAccountRef: { value: "99", name: "Other Bank" },
                TotalAmt: 50.0,
              },
            ],
          },
        },
      },
    ],
  ]);

  try {
    const txns = await fetchQuickBooksAccountTransactions({
      accessToken: "tok",
      realmId: "193514629168024",
      accountId: "83",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
    });

    assert.equal(txns.length, 2);

    const rr1 = txns.find(t => t.sourceId === "8101");
    assert.ok(rr1);
    assert.equal(rr1.sourceType, "qb_refund_receipt");
    assert.equal(rr1.payee, "Acme Client");
    assert.equal(rr1.particulars, "Overpayment refund");
    assert.equal(rr1.reference, "RR-101");
    assert.equal(rr1.outAmount, 80.5);
    assert.equal(rr1.inAmount, 0);
    assert.equal(rr1.suggestedCategory, null);

    const rr2 = txns.find(t => t.sourceId === "8102");
    assert.ok(rr2);
    assert.equal(rr2.outAmount, 85);
    assert.equal(rr2.inAmount, 0);
    assert.equal(rr2.particulars, "Credit refund");

    const cat = autoCategorizeTransaction(rr1, new Map());
    assert.notEqual(cat.category, "Revenue");
    assert.equal(cat.category, "Outgoings");
  } finally {
    global.fetch = originalFetch;
  }
});

test("fetchQuickBooksAccountTransactions imports bank-posted JournalEntry lines and excludes non-bank and pot JEs", async () => {
  const originalFetch = global.fetch;
  global.fetch = createMockFetch([
    [
      "from JournalEntry",
      {
        body: {
          QueryResponse: {
            JournalEntry: [
              // 1. Payroll JE not touching bank 83 -> ignored
              {
                Id: "7551",
                TxnDate: "2026-11-30",
                DocNumber: "Payroll",
                Line: [
                  {
                    Id: "0",
                    Amount: 1000,
                    DetailType: "JournalEntryLineDetail",
                    JournalEntryLineDetail: { PostingType: "Debit", AccountRef: { value: "86", name: "Director's Salary" } },
                  },
                  {
                    Id: "1",
                    Amount: 1000,
                    DetailType: "JournalEntryLineDetail",
                    JournalEntryLineDetail: { PostingType: "Credit", AccountRef: { value: "46", name: "Director's current account" } },
                  },
                ],
              },
              // 2. Internal pot JE between Starling Bank and Starling Bank:VAT 1 -> ignored
              {
                Id: "7552",
                TxnDate: "2026-11-12",
                Line: [
                  {
                    Id: "0",
                    Amount: 500,
                    DetailType: "JournalEntryLineDetail",
                    JournalEntryLineDetail: { PostingType: "Credit", AccountRef: { value: "83", name: "Starling Bank" } },
                  },
                  {
                    Id: "1",
                    Amount: 500,
                    DetailType: "JournalEntryLineDetail",
                    JournalEntryLineDetail: { PostingType: "Debit", AccountRef: { value: "92", name: "Starling Bank:VAT 1" } },
                  },
                ],
              },
              // 3. Single bank credit line (outflow) + negative credit flip (inflow) on separate lines -> 2 rows with distinct sourceIds
              {
                Id: "7553",
                TxnDate: "2026-11-18",
                DocNumber: "JE-53",
                PrivateNote: "Bank fee adjustment",
                Line: [
                  {
                    Id: "0",
                    Amount: 25.5,
                    Description: "Bank charge",
                    DetailType: "JournalEntryLineDetail",
                    JournalEntryLineDetail: {
                      PostingType: "Credit",
                      AccountRef: { value: "83", name: "Starling Bank" },
                      Entity: { EntityRef: { name: "Starling Fees" } },
                    },
                  },
                  {
                    Id: "1",
                    Amount: -10.25,
                    Description: "Fee rebate",
                    DetailType: "JournalEntryLineDetail",
                    JournalEntryLineDetail: {
                      PostingType: "Credit",
                      AccountRef: { value: "83", name: "Starling Bank" },
                    },
                  },
                  {
                    Id: "2",
                    Amount: 15.25,
                    DetailType: "JournalEntryLineDetail",
                    JournalEntryLineDetail: { PostingType: "Debit", AccountRef: { value: "70", name: "Bank Charges" } },
                  },
                ],
              },
              // 4. Multi-currency Debit line (inflow) with ExchangeRate applied
              {
                Id: "7554",
                TxnDate: "2026-11-19",
                ExchangeRate: 0.8,
                HomeCurrencyAdjustment: false,
                Line: [
                  {
                    Id: "0",
                    Amount: 100,
                    DetailType: "JournalEntryLineDetail",
                    JournalEntryLineDetail: { PostingType: "Debit", AccountRef: { value: "83", name: "Starling Bank" } },
                  },
                  {
                    Id: "1",
                    Amount: 100,
                    DetailType: "JournalEntryLineDetail",
                    JournalEntryLineDetail: { PostingType: "Credit", AccountRef: { value: "1150040002", name: "VAT (4252)" } },
                  },
                ],
              },
              // 5. HomeCurrencyAdjustment: true must NOT multiply by ExchangeRate
              {
                Id: "7555",
                TxnDate: "2026-11-25",
                ExchangeRate: 1.5,
                HomeCurrencyAdjustment: true,
                Line: [
                  {
                    Id: "0",
                    Amount: 42.1,
                    DetailType: "JournalEntryLineDetail",
                    JournalEntryLineDetail: { PostingType: "Debit", AccountRef: { value: "83", name: "Starling Bank" } },
                  },
                  {
                    Id: "1",
                    Amount: 42.1,
                    DetailType: "JournalEntryLineDetail",
                    JournalEntryLineDetail: { PostingType: "Credit", AccountRef: { value: "90", name: "FX Gains" } },
                  },
                ],
              },
            ],
          },
        },
      },
    ],
  ]);

  try {
    const txns = await fetchQuickBooksAccountTransactions({
      accessToken: "tok",
      realmId: "193514629168024",
      accountId: "83",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
    });

    assert.equal(txns.length, 4);

    const je53a = txns.find(t => t.sourceId === "7553_0");
    assert.ok(je53a);
    assert.equal(je53a.sourceType, "qb_journal_entry");
    assert.equal(je53a.payee, "Starling Fees");
    assert.equal(je53a.particulars, "Bank charge");
    assert.equal(je53a.reference, "JE-53");
    assert.equal(je53a.outAmount, 25.5);
    assert.equal(je53a.inAmount, 0);

    const je53b = txns.find(t => t.sourceId === "7553_1");
    assert.ok(je53b);
    assert.equal(je53b.payee, "Bank Charges");
    assert.equal(je53b.particulars, "Fee rebate");
    assert.equal(je53b.outAmount, 0);
    assert.equal(je53b.inAmount, 10.25);

    const je54 = txns.find(t => t.sourceId === "7554");
    assert.ok(je54);
    assert.equal(je54.payee, "VAT (4252)");
    assert.equal(je54.particulars, "Journal entry (VAT (4252))");
    assert.equal(je54.inAmount, 80);
    assert.equal(je54.outAmount, 0);

    const je55 = txns.find(t => t.sourceId === "7555");
    assert.ok(je55);
    assert.equal(je55.inAmount, 42.1);
    assert.equal(je55.outAmount, 0);
  } finally {
    global.fetch = originalFetch;
  }
});

test("fetchQuickBooksAccountTransactions gracefully handles HTTP 400 on TaxPayment", async () => {
  const originalFetch = global.fetch;
  global.fetch = createMockFetch([
    [
      "from TaxPayment",
      {
        status: 400,
        body: { Fault: { Error: [{ Message: "Invalid query entity TaxPayment" }] } },
      },
    ],
    [
      "from Purchase",
      {
        body: {
          QueryResponse: {
            Purchase: [
              {
                Id: "9001",
                TxnDate: "2026-11-05",
                AccountRef: { value: "83", name: "Starling Bank" },
                EntityRef: { name: "Spotify" },
                TotalAmt: 17.99,
                PrivateNote: "Monthly sub",
              },
            ],
          },
        },
      },
    ],
  ]);

  try {
    const txns = await fetchQuickBooksAccountTransactions({
      accessToken: "tok",
      realmId: "193514629168024",
      accountId: "83",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
    });

    assert.equal(txns.length, 1);
    assert.equal(txns[0].sourceId, "9001");
    assert.equal(txns[0].outAmount, 17.99);
  } finally {
    global.fetch = originalFetch;
  }
});

test("fetchQuickBooksAccountTransactions imports CreditCardPayment for bank outflow and CC inflow", async () => {
  const originalFetch = global.fetch;
  global.fetch = createMockFetch([
    [
      "from CreditCardPayment",
      {
        body: {
          QueryResponse: {
            CreditCardPaymentTxn: [
              {
                Id: "4086",
                TxnDate: "2026-11-21",
                BankAccountRef: { value: "1150040005", name: "HSBC Small Business Current Account" },
                CreditCardAccountRef: { value: "73", name: "Business credit card" },
                Amount: 1024.29,
                Memo: "AMERICAN EXP 3773",
                PrivateNote: "AMERICAN EXP 3773",
              },
              {
                Id: "4087",
                TxnDate: "2026-11-22",
                BankAccountRef: { value: "1150040005", name: "HSBC Small Business Current Account" },
                CreditCardAccountRef: { value: "73", name: "Business credit card" },
                Amount: 100.0,
                ExchangeRate: 0.8,
                Memo: "USD card settlement",
              },
              {
                Id: "4088",
                TxnDate: "2026-11-23",
                BankAccountRef: { value: "99", name: "Other Bank" },
                CreditCardAccountRef: { value: "88", name: "Other Card" },
                Amount: 500.0,
                Memo: "Unrelated card payment",
              },
            ],
          },
        },
      },
    ],
  ]);

  try {
    const bankTxns = await fetchQuickBooksAccountTransactions({
      accessToken: "tok",
      realmId: "193514629168024",
      accountId: "1150040005",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
    });

    assert.equal(bankTxns.length, 2);

    const gbpCcp = bankTxns.find(t => t.sourceId === "4086");
    assert.ok(gbpCcp);
    assert.equal(gbpCcp.sourceType, "qb_credit_card_payment");
    assert.equal(gbpCcp.date, "2026-11-21");
    assert.equal(gbpCcp.payee, "Business credit card");
    assert.equal(gbpCcp.particulars, "AMERICAN EXP 3773");
    assert.equal(gbpCcp.outAmount, 1024.29);
    assert.equal(gbpCcp.inAmount, 0);
    assert.equal(gbpCcp.rawType, "CreditCardPayment");
    assert.equal(gbpCcp.suggestedCategory, "Outgoings");

    const fxCcp = bankTxns.find(t => t.sourceId === "4087");
    assert.ok(fxCcp);
    assert.equal(fxCcp.outAmount, 80);
    assert.equal(fxCcp.inAmount, 0);

    // Conflicting learned token must NOT override qb_credit_card_payment GL mapping
    const conflictingLearningMap = new Map([
      ["business", { category: "Salaries", probability: 0.95 }],
    ]);
    const catBank = autoCategorizeTransaction(gbpCcp, conflictingLearningMap);
    assert.equal(catBank.category, "Outgoings");
    assert.equal(catBank.reason, "GL Mapped");

    // Non-cash credit card account sees incoming Transfer
    const ccTxns = await fetchQuickBooksAccountTransactions({
      accessToken: "tok",
      realmId: "193514629168024",
      accountId: "73",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
    });

    assert.equal(ccTxns.length, 2);
    const ccIn = ccTxns.find(t => t.sourceId === "4086");
    assert.ok(ccIn);
    assert.equal(ccIn.sourceType, "qb_credit_card_payment_in");
    assert.equal(ccIn.payee, "HSBC Small Business Current Account");
    assert.equal(ccIn.inAmount, 1024.29);
    assert.equal(ccIn.outAmount, 0);
    assert.equal(ccIn.suggestedCategory, "Transfer");

    const catCc = autoCategorizeTransaction(ccIn, new Map());
    assert.equal(catCc.category, "Transfer");
    assert.equal(catCc.reason, "GL Mapped");
  } finally {
    global.fetch = originalFetch;
  }
});

test("fetchQuickBooksAccountTransactions gracefully handles HTTP 400 on CreditCardPayment", async () => {
  const originalFetch = global.fetch;
  global.fetch = createMockFetch([
    [
      "from CreditCardPayment",
      {
        status: 400,
        body: { Fault: { Error: [{ Message: "Invalid query entity CreditCardPayment" }] } },
      },
    ],
    [
      "from Purchase",
      {
        body: {
          QueryResponse: {
            Purchase: [
              {
                Id: "9002",
                TxnDate: "2026-11-06",
                AccountRef: { value: "1150040005", name: "HSBC Small Business Current Account" },
                EntityRef: { name: "Adobe" },
                TotalAmt: 29.99,
                PrivateNote: "Monthly sub",
              },
            ],
          },
        },
      },
    ],
  ]);

  try {
    const txns = await fetchQuickBooksAccountTransactions({
      accessToken: "tok",
      realmId: "193514629168024",
      accountId: "1150040005",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
    });

    assert.equal(txns.length, 1);
    assert.equal(txns[0].sourceId, "9002");
    assert.equal(txns[0].outAmount, 29.99);
  } finally {
    global.fetch = originalFetch;
  }
});


test("fetchQuickBooksAccountTransactions retries HTTP 503/504, forwards redirect:manual + AbortSignal, and does not retry HTTP 400", async () => {
  const attemptsByEntity = new Map();
  const seenInits = [];

  const mockFetch = async (url, init) => {
    seenInits.push(init);
    const decoded = decodeURIComponent(String(url));
    const match = decoded.match(/from\s+(\w+)/i);
    const entity = match ? match[1] : "Unknown";
    const count = (attemptsByEntity.get(entity) || 0) + 1;
    attemptsByEntity.set(entity, count);

    if (entity === "Purchase" && count === 1) {
      return {
        ok: false,
        status: 503,
        statusText: "Service Unavailable",
        headers: { get: () => null },
        text: async () => "Gateway timeout",
      };
    }
    if (entity === "Payment" && count === 1) {
      return {
        ok: false,
        status: 504,
        statusText: "Gateway Timeout",
        headers: { get: () => null },
        text: async () => "Timeout",
      };
    }
    if (entity === "TaxPayment") {
      return {
        ok: false,
        status: 400,
        statusText: "Bad Request",
        headers: { get: () => null },
        text: async () => JSON.stringify({ Fault: { Error: [{ Message: "Invalid query entity TaxPayment" }] } }),
      };
    }
    if (entity === "Purchase") {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            QueryResponse: {
              Purchase: [
                {
                  Id: "9501",
                  TxnDate: "2026-11-12",
                  AccountRef: { value: "83", name: "Starling Bank" },
                  EntityRef: { name: "Figma" },
                  TotalAmt: 42.0,
                  PrivateNote: "Design seats",
                },
              ],
            },
          }),
      };
    }
    if (entity === "Payment") {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            QueryResponse: {
              Payment: [
                {
                  Id: "9502",
                  TxnDate: "2026-11-14",
                  DepositToAccountRef: { value: "83", name: "Starling Bank" },
                  CustomerRef: { name: "Acme Ltd" },
                  TotalAmt: 500.0,
                },
              ],
            },
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ QueryResponse: {} }),
    };
  };

  const txns = await fetchQuickBooksAccountTransactions({
    accessToken: "tok",
    realmId: "193514629168024",
    accountId: "83",
    startDate: "2026-11-01",
    endDate: "2026-11-30",
    fetchImpl: mockFetch,
    sleepImpl: async () => {},
  });

  assert.equal(attemptsByEntity.get("Purchase"), 2);
  assert.equal(attemptsByEntity.get("Payment"), 2);
  assert.equal(attemptsByEntity.get("TaxPayment"), 1);
  assert.equal(txns.length, 2);
  assert.ok(txns.some((t) => t.sourceId === "9501" && t.outAmount === 42));
  assert.ok(txns.some((t) => t.sourceId === "9502" && t.inAmount === 500));
  assert.ok(seenInits.every((init) => init?.redirect === "manual" && init?.signal));
});

test("fetchQuickBooksBankAccounts retries HTTP 503 and getQBCompanyInfo retries HTTP 504 but not HTTP 401", async () => {
  let bankAttempts = 0;
  const accounts = await fetchQuickBooksBankAccounts("tok", "193514629168024", {
    sleepImpl: async () => {},
    fetchImpl: async () => {
      bankAttempts += 1;
      if (bankAttempts === 1) {
        return { ok: false, status: 503, text: async () => "Busy" };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            QueryResponse: {
              Account: [{ Id: "83", Name: "Starling Bank", AccountType: "Bank", Active: true }],
            },
          }),
      };
    },
  });
  assert.equal(bankAttempts, 2);
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].id, "83");

  let info504Attempts = 0;
  const info = await getQBCompanyInfo("tok", "193514629168024", {
    sleepImpl: async () => {},
    fetchImpl: async () => {
      info504Attempts += 1;
      if (info504Attempts === 1) {
        return { ok: false, status: 504, text: async () => "Gateway Timeout" };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            CompanyInfo: { CompanyName: "Acme Co", FiscalYearStartMonth: "April", Country: "GB" },
          }),
      };
    },
  });
  assert.equal(info504Attempts, 2);
  assert.equal(info?.companyName, "Acme Co");

  let info401Attempts = 0;
  const authErr = await getQBCompanyInfo("tok", "193514629168024", {
    sleepImpl: async () => {},
    fetchImpl: async () => {
      info401Attempts += 1;
      return { ok: false, status: 401, text: async () => "Unauthorized" };
    },
  });
  assert.equal(info401Attempts, 1);
  assert.deepEqual(authErr, { authErrorStatus: 401 });
});

test("connectorFetch supports json-only mock Response objects and surfaces statusText", async () => {
  const res = await connectorFetch("https://quickbooks.api.intuit.com/v3/company/123/companyinfo/123", {
    fetchImpl: async () => ({
      status: 503,
      statusText: "Service Unavailable",
      headers: { "retry-after": "2" },
      json: async () => ({ Fault: { Error: [{ Message: "Timed out" }] } }),
    }),
  });
  assert.equal(res.status, 503);
  assert.equal(res.statusText, "Service Unavailable");
  assert.equal(res.ok, false);
  assert.equal(res.headers["retry-after"], "2");
  assert.deepEqual(res.json, { Fault: { Error: [{ Message: "Timed out" }] } });
  assert.ok(res.text.includes("Timed out"));
});

test("Hardened QuickBooks API callers do not use bare fetch() on quickbooks.api.intuit.com", () => {
  const hardenedFiles = [
    "services/quickbooksService.js",
    "services/accountingSuggestionsService.js",
    "services/starterPlService.js",
    "services/taxSetupService.js",
    "services/initialInvoicesService.js",
    "services/cashOpeningService.js",
    "services/year0SetupService.js",
    "services/bankReconciliationStatusService.js",
    "pages/api/integrations/token.js",
  ];
  for (const rel of hardenedFiles) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.ok(src.includes("fetchQuickBooksWithRetry_"), `${rel} must use fetchQuickBooksWithRetry_`);
    assert.doesNotMatch(
      src,
      /\bfetch\s*\(\s*`[^`]*quickbooks\.api\.intuit\.com/,
      `${rel} must not call bare fetch() on quickbooks.api.intuit.com`
    );
  }
});
