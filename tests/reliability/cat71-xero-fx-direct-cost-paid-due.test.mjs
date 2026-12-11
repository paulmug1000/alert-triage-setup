import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const { pullNativeAccountingDirectCosts } = await import(
  "../../services/nativeAccountingPullService.js"
);

const fakeSleep = async () => {};

function makeCostKeyInfo(targetCodes = ["335 - Freelancers", "336 - Contractors"]) {
  const ki = Array.from({ length: 45 }, () => new Array(52).fill(""));
  ki[1][1] = new Date("2026-11-01T00:00:00Z"); // B2
  ki[3][16] = "Xero"; // Q4
  ki[1][23] = "xero-tenant-fx"; // X2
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

test("Cat71 Xero ACCPAY foreign-currency bills convert amountDue and amountPaid to GBP once without double division", async () => {
  const ctx = { clientId: "mock-fx-1", clientName: "XERO_FX_PAID_DUE_TEST", connectorPullMode: "native" };
  const ki = makeCostKeyInfo(["335 - Freelancers", "336 - Contractors"]);
  const xeroAccounts = {
    Accounts: [
      { Code: "335", Name: "Freelancers" },
      { Code: "336", Name: "Contractors" },
    ],
  };

  const bills = [
    // 1. Single-line PAID ZAR bill (Alex Weiss GBL_002)
    {
      InvoiceID: "fx-bill-zar-1",
      DateString: "2026-12-01",
      DueDateString: "2026-12-31",
      Contact: { Name: "Alex Weiss" },
      Reference: "GBL_002",
      Status: "PAID",
      Total: 8321,
      AmountPaid: 8321,
      AmountDue: 0,
      AmountCredited: 0,
      CurrencyCode: "ZAR",
      CurrencyRate: 22.6097,
      Payments: [{ Status: "AUTHORISED", Date: "2026-12-04" }],
      LineItems: [
        {
          LineItemID: "fx-line-zar-1",
          Description: "Design Services",
          LineAmount: 8321,
          TaxAmount: 0,
          AccountCode: "335",
        },
      ],
    },
    // 2. Single-line PAID EUR bill (Justine Nguyen 2026-11)
    {
      InvoiceID: "fx-bill-eur-paid-1",
      DateString: "2026-12-03",
      DueDateString: "2027-01-02",
      Contact: { Name: "Justine Nguyen" },
      Reference: "2026-11",
      Status: "PAID",
      Total: 3300,
      AmountPaid: 3300,
      AmountDue: 0,
      AmountCredited: 0,
      CurrencyCode: "EUR",
      CurrencyRate: 1.1992,
      Payments: [{ Status: "AUTHORISED", Date: "2026-12-04" }],
      LineItems: [
        {
          LineItemID: "fx-line-eur-paid-1",
          Description: "CRM Strategy",
          LineAmount: 3300,
          TaxAmount: 0,
          AccountCode: "335",
        },
      ],
    },
    // 3. Single-line AUTHORISED (unpaid) EUR bill
    {
      InvoiceID: "fx-bill-eur-open-1",
      DateString: "2026-11-28",
      DueDateString: "2026-12-28",
      Contact: { Name: "Vinny Walsh" },
      Reference: "VW-2026-11-003",
      Status: "AUTHORISED",
      Total: 1670.2,
      AmountPaid: 0,
      AmountDue: 1670.2,
      AmountCredited: 0,
      CurrencyCode: "EUR",
      CurrencyRate: 1.19847,
      Payments: [],
      LineItems: [
        {
          LineItemID: "fx-line-eur-open-1",
          Description: "Full Stack Engineering",
          LineAmount: 1670.2,
          TaxAmount: 0,
          AccountCode: "335",
        },
      ],
    },
    // 4. Multi-line PART-PAID EUR bill
    {
      InvoiceID: "fx-bill-eur-pp-1",
      DateString: "2026-11-20",
      DueDateString: "2026-12-20",
      Contact: { Name: "Part Paid Contractor" },
      Reference: "PP-EUR-1",
      Status: "AUTHORISED",
      Total: 3000,
      AmountPaid: 1500,
      AmountDue: 1500,
      AmountCredited: 0,
      CurrencyCode: "EUR",
      CurrencyRate: 1.2,
      Payments: [{ Status: "AUTHORISED", Date: "2026-11-25" }],
      LineItems: [
        {
          LineItemID: "fx-line-eur-pp-1a",
          Description: "Part Paid Phase Alpha",
          LineAmount: 1800,
          TaxAmount: 0,
          AccountCode: "335",
        },
        {
          LineItemID: "fx-line-eur-pp-1b",
          Description: "Part Paid Phase Beta",
          LineAmount: 1200,
          TaxAmount: 0,
          AccountCode: "335",
        },
      ],
    },
    // 5. Multi-line EUR bill with a credit note
    {
      InvoiceID: "fx-bill-eur-cn-1",
      DateString: "2026-11-18",
      DueDateString: "2026-12-18",
      Contact: { Name: "Credit Note Contractor" },
      Reference: "CN-EUR-1",
      Status: "AUTHORISED",
      Total: 1000,
      AmountCredited: 200,
      AmountPaid: 500,
      AmountDue: 300,
      CurrencyCode: "EUR",
      CurrencyRate: 1.25,
      Payments: [{ Status: "AUTHORISED", Date: "2026-11-22" }],
      LineItems: [
        {
          LineItemID: "fx-line-eur-cn-1a",
          Description: "Credit Split Line 1",
          LineAmount: 600,
          TaxAmount: 0,
          AccountCode: "336",
        },
        {
          LineItemID: "fx-line-eur-cn-1b",
          Description: "Credit Split Line 2",
          LineAmount: 400,
          TaxAmount: 0,
          AccountCode: "336",
        },
      ],
    },
    // 6. Multi-line GBP bill (CurrencyRate: 1)
    {
      InvoiceID: "gbp-bill-1",
      DateString: "2026-11-15",
      DueDateString: "2026-12-15",
      Contact: { Name: "UK Contractor" },
      Reference: "UK-001",
      Status: "AUTHORISED",
      Total: 600,
      AmountCredited: 0,
      AmountPaid: 240,
      AmountDue: 360,
      CurrencyCode: "GBP",
      CurrencyRate: 1,
      Payments: [{ Status: "AUTHORISED", Date: "2026-11-19" }],
      LineItems: [
        {
          LineItemID: "gbp-line-1a",
          Description: "GBP Line A",
          LineAmount: 400,
          TaxAmount: 80,
          AccountCode: "335",
        },
        {
          LineItemID: "gbp-line-1b",
          Description: "GBP Line B",
          LineAmount: 100,
          TaxAmount: 20,
          AccountCode: "335",
        },
      ],
    },
  ];

  const res = await pullNativeAccountingDirectCosts(ctx, {
    tokenOverride: { accessToken: "tok", tenantId: "xero-tenant-fx" },
    fetchImpl: makeMockFetch([
      { match: "/2.0/Accounts", body: xeroAccounts },
      { match: (u) => u.includes("ACCPAY") && u.includes("page=1"), body: { Invoices: bills } },
      { match: "ACCPAY", body: { Invoices: [] } },
      { match: "SPEND", body: { BankTransactions: [] } },
      { match: "ManualJournals", body: { ManualJournals: [] } },
    ]),
    sleepImpl: fakeSleep,
    persistToDb: false,
    keyInfoOverride: ki,
    existingGridOverride: [],
    nowDate: new Date("2026-12-11T12:00:00Z"),
  });

  // 1. Single-line PAID ZAR bill
  const rZar = gridRowByDesc(res.nextGrid, "Design Services");
  assert.ok(rZar);
  assert.equal(rZar[2], 368.03);
  assert.equal(rZar[4], 368.03);
  assert.equal(rZar[10], "ZAR");
  assert.equal(rZar[11], 22.6097);
  assert.equal(rZar[12], 0);
  assert.equal(rZar[13], 368.03);

  // 2. Single-line PAID EUR bill
  const rEurPaid = gridRowByDesc(res.nextGrid, "CRM Strategy");
  assert.ok(rEurPaid);
  assert.equal(rEurPaid[2], 2751.83);
  assert.equal(rEurPaid[4], 2751.83);
  assert.equal(rEurPaid[10], "EUR");
  assert.equal(rEurPaid[11], 1.1992);
  assert.equal(rEurPaid[12], 0);
  assert.equal(rEurPaid[13], 2751.83);

  // 3. Single-line AUTHORISED (unpaid) EUR bill
  const rEurOpen = gridRowByDesc(res.nextGrid, "Full Stack Engineering");
  assert.ok(rEurOpen);
  assert.equal(rEurOpen[2], 1393.61);
  assert.equal(rEurOpen[4], 1393.61);
  assert.equal(rEurOpen[10], "EUR");
  assert.equal(rEurOpen[11], 1.19847);
  assert.equal(rEurOpen[12], 1393.61);
  assert.equal(rEurOpen[13], 0);

  // 4. Multi-line PART-PAID EUR bill
  const rPp1 = gridRowByDesc(res.nextGrid, "Part Paid Phase Alpha");
  const rPp2 = gridRowByDesc(res.nextGrid, "Part Paid Phase Beta");
  assert.ok(rPp1 && rPp2);
  assert.equal(rPp1[4], 1500);
  assert.equal(rPp1[12], 750);
  assert.equal(rPp1[13], 750);
  assert.equal(rPp2[4], 1000);
  assert.equal(rPp2[12], 500);
  assert.equal(rPp2[13], 500);

  // 5. Multi-line EUR bill with credit note
  const rCn1 = gridRowByDesc(res.nextGrid, "Credit Split Line 1");
  const rCn2 = gridRowByDesc(res.nextGrid, "Credit Split Line 2");
  assert.ok(rCn1 && rCn2);
  assert.equal(rCn1[4], 384);
  assert.equal(rCn1[12], 144);
  assert.equal(rCn1[13], 240);
  assert.equal(rCn2[4], 256);
  assert.equal(rCn2[12], 96);
  assert.equal(rCn2[13], 160);

  // 6. GBP bill (CurrencyRate: 1)
  const rGbp1 = gridRowByDesc(res.nextGrid, "GBP Line A");
  const rGbp2 = gridRowByDesc(res.nextGrid, "GBP Line B");
  assert.ok(rGbp1 && rGbp2);
  assert.equal(rGbp1[2], 400);
  assert.equal(rGbp1[4], 480);
  assert.equal(rGbp1[10], "GBP");
  assert.equal(rGbp1[11], 1);
  assert.equal(rGbp1[12], 288);
  assert.equal(rGbp1[13], 192);
  assert.equal(rGbp2[2], 100);
  assert.equal(rGbp2[4], 120);
  assert.equal(rGbp2[12], 72);
  assert.equal(rGbp2[13], 48);
});
