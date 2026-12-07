import test from "node:test";
import assert from "node:assert/strict";

const { fetchQuickBooksAccountTransactions } = await import("../../services/quickbooksService.js");
const { autoCategorizeTransaction } = await import("../../services/bankTransactionsService.js");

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
