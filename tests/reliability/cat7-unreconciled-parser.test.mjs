import test from "node:test";
import assert from "node:assert/strict";

const { parseUnreconciledItems } = await import("../../services/bankTransactionsService.js");

test.after(async () => {
  try {
    const { redisClient } = await import("../../services/redisClient.js");
    if (redisClient?.quit) await redisClient.quit();
    else if (redisClient?.destroy) redisClient.destroy();
  } catch { }
});

test("1. QuickBooks Online UK Pending Excel/CSV rows (Bank detail, From/To, empty From/To, Select payee placeholder)", () => {
  const rows = [
    ["Date", "Bank detail", "From/To", "Category or match", "VAT", "Spent", "Received", "Action"],
    ["14/11/2026", "TRAINLINE.COM LONDON GB", "", "Uncategorised expense", "No VAT", "£55.00", "", "Add"],
    ["18/11/2026", "AMAZON.CO.UK*123-4567", "Select payee", "Office supplies", "20.0% S", "£13.99", "", "Confirm"],
    ["24/11/2026", "ADOBE SYSTEMS SOFTWARE", "Adobe", "Software", "No VAT", "£450.00", "", "Add"],
    ["28/11/2026", "STRIPE REFUND 9981", "Stripe", "Uncategorised income", "20.0% S", "", "£120.00", "Add"],
  ];

  const res = parseUnreconciledItems({ rows, monthKey: "2611" });
  assert.equal(res.success, true);
  assert.equal(res.items.length, 4);

  const [r1, r2, r3, r4] = res.items;

  assert.equal(r1.date, "14-Nov-26");
  assert.equal(r1.payee, "TRAINLINE.COM LONDON GB");
  assert.equal(r1.particulars, "TRAINLINE.COM LONDON GB");
  assert.equal(r1.outAmount, 55);
  assert.equal(r1.inAmount, 0);
  assert.equal(r1.vatApplies, "No");
  assert.notEqual(r1.payee, "Unreconciled item");

  assert.equal(r2.date, "18-Nov-26");
  assert.equal(r2.payee, "AMAZON.CO.UK*123-4567");
  assert.equal(r2.particulars, "AMAZON.CO.UK*123-4567");
  assert.equal(r2.outAmount, 13.99);
  assert.equal(r2.vatApplies, "Yes");

  assert.equal(r3.date, "24-Nov-26");
  assert.equal(r3.payee, "Adobe");
  assert.equal(r3.particulars, "ADOBE SYSTEMS SOFTWARE");
  assert.equal(r3.outAmount, 450);
  assert.equal(r3.vatApplies, "No");

  assert.equal(r4.date, "28-Nov-26");
  assert.equal(r4.payee, "Stripe");
  assert.equal(r4.particulars, "STRIPE REFUND 9981");
  assert.equal(r4.outAmount, 0);
  assert.equal(r4.inAmount, 120);
  assert.equal(r4.vatApplies, "Yes");
});

test("2. QuickBooks Online UK tab-separated clipboard paste with leading checkbox column and trailing empty Received", () => {
  const rawText = [
    "Date\tBank detail\tFrom/To\tCategory or match\tVAT\tSpent\tReceived",
    "\t14/11/2026\tUBER *TRIP LONDON\t\tUncategorised expense\tNo VAT\t55.00\t",
    "\t18/11/2026\tGOOGLE *GSUITE\tGoogle\tSoftware\t20.0% S\t13.99\t",
    "\t24/11/2026\tAPPLE.COM/BILL\tSelect payee\t\tNo VAT\t450.00\t",
  ].join("\n");

  const res = parseUnreconciledItems({ rawText, monthKey: "2611" });
  assert.equal(res.items.length, 3);
  assert.equal(res.items[0].payee, "UBER *TRIP LONDON");
  assert.equal(res.items[0].outAmount, 55);
  assert.equal(res.items[0].vatApplies, "No");

  assert.equal(res.items[1].payee, "Google");
  assert.equal(res.items[1].particulars, "GOOGLE *GSUITE");
  assert.equal(res.items[1].outAmount, 13.99);
  assert.equal(res.items[1].vatApplies, "Yes");

  assert.equal(res.items[2].payee, "APPLE.COM/BILL");
  assert.equal(res.items[2].outAmount, 450);
});

test("3. QuickBooks Online UK header variants (Bank description + Vendor, Supplier / Customer, credit card Charge/Payment, sort arrows & currency)", () => {
  const bankVariantText = [
    "Date ▲\tBank description\tVendor\tCategorise\tVAT\tSpent (£)\tReceived (£)",
    "14/11/2026\tPRET A MANGER 014\t\tTravel\t20% S\t12.50\t",
    "19/11/2026\tSLACK TECHNOLOGIES\tSlack\tSoftware\tOut of scope\t90.00\t",
  ].join("\n");
  const bankRes = parseUnreconciledItems({ rawText: bankVariantText, monthKey: "2611" });
  assert.equal(bankRes.items.length, 2);
  assert.equal(bankRes.items[0].payee, "PRET A MANGER 014");
  assert.equal(bankRes.items[0].vatApplies, "Yes");
  assert.equal(bankRes.items[0].outAmount, 12.5);
  assert.equal(bankRes.items[1].payee, "Slack");
  assert.equal(bankRes.items[1].particulars, "SLACK TECHNOLOGIES");
  assert.equal(bankRes.items[1].vatApplies, "No");

  const supplierVariantRows = [
    ["Date", "Bank detail", "Supplier / Customer", "VAT", "Spent", "Received"],
    ["20/11/2026", "XERO UK LTD INV-101", "", "20.0% S", "36.00", ""],
  ];
  const supRes = parseUnreconciledItems({ rows: supplierVariantRows, monthKey: "2611" });
  assert.equal(supRes.items[0].payee, "XERO UK LTD INV-101");
  assert.equal(supRes.items[0].vatApplies, "Yes");

  const ccCardRows = [
    ["Date", "Bank detail", "Payee", "Charge", "Payment"],
    ["14/11/2026", "BA FLIGHT 204", "British Airways", "450.00", ""],
    ["25/11/2026", "CARD PAYMENT THANK YOU", "HSBC", "", "500.00"],
  ];
  const ccRes = parseUnreconciledItems({ rows: ccCardRows, monthKey: "2611" });
  assert.equal(ccRes.items.length, 2);
  assert.equal(ccRes.items[0].payee, "British Airways");
  assert.equal(ccRes.items[0].particulars, "BA FLIGHT 204");
  assert.equal(ccRes.items[0].outAmount, 450);
  assert.equal(ccRes.items[0].inAmount, 0);
  assert.equal(ccRes.items[1].payee, "HSBC");
  assert.equal(ccRes.items[1].inAmount, 500);
  assert.equal(ccRes.items[1].outAmount, 0);
});

test("4. Headerless QuickBooks tab pastes (7-col with trailing empty Received, 8-col with Action, 6-col without Payee)", () => {
  // 7-col where trailing empty Received tab was kept or trimmed
  const qb7Text = [
    "14/11/2026\tTESCO STORES 3421\t\tCategorise\tNo VAT\t55.00\t",
    "18/11/2026\tBOOTS UK 1102\t\tCategorise\t20.0% S\t13.99",
  ].join("\n");
  const qb7Res = parseUnreconciledItems({ rawText: qb7Text, monthKey: "2611" });
  assert.equal(qb7Res.items.length, 2);
  assert.equal(qb7Res.items[0].payee, "TESCO STORES 3421");
  assert.equal(qb7Res.items[0].vatApplies, "No");
  assert.equal(qb7Res.items[1].payee, "BOOTS UK 1102");
  assert.equal(qb7Res.items[1].vatApplies, "Yes");

  // 8-col with trailing Action
  const qb8Text = [
    "14/11/2026\tDELIVEROO ORDER\t\tCategorise\tNo VAT\t22.40\t\tAdd",
    "18/11/2026\tZOOM.US\tZoom\tCategorise\t20.0% S\t15.59\t\tConfirm",
  ].join("\n");
  const qb8Res = parseUnreconciledItems({ rawText: qb8Text, monthKey: "2611" });
  assert.equal(qb8Res.items.length, 2);
  assert.equal(qb8Res.items[0].payee, "DELIVEROO ORDER");
  assert.equal(qb8Res.items[0].outAmount, 22.4);
  assert.equal(qb8Res.items[1].payee, "Zoom");
  assert.equal(qb8Res.items[1].particulars, "ZOOM.US");

  // 6-col without Payee
  const qb6NoPayeeText = [
    "14/11/2026\tMICROSOFT*STORE\tCategorise\t20.0% S\t55.00\t",
    "24/11/2026\tINTEREST RECEIVED\tCategorise\tNo VAT\t\t12.00",
  ].join("\n");
  const qb6Res = parseUnreconciledItems({ rawText: qb6NoPayeeText, monthKey: "2611" });
  assert.equal(qb6Res.items.length, 2);
  assert.equal(qb6Res.items[0].payee, "MICROSOFT*STORE");
  assert.equal(qb6Res.items[0].outAmount, 55);
  assert.equal(qb6Res.items[0].vatApplies, "Yes");
  assert.equal(qb6Res.items[1].payee, "INTEREST RECEIVED");
  assert.equal(qb6Res.items[1].inAmount, 12);
  assert.equal(qb6Res.items[1].vatApplies, "No");
});

test("5. Unrecognized descriptive column header fallback ignores Category/Status/Action/Balance", () => {
  const rows = [
    ["Date", "Cardholder memo", "Category", "Status", "VAT", "Spent", "Received", "Balance", "Action"],
    ["14/11/2026", "TRAINLINE TICKET EUSTON", "Travel", "Pending", "No VAT", "55.00", "", "1200.00", "Add"],
  ];
  const res = parseUnreconciledItems({ rows, monthKey: "2611" });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].payee, "TRAINLINE TICKET EUSTON");
  assert.equal(res.items[0].particulars, "TRAINLINE TICKET EUSTON");
  assert.equal(res.items[0].outAmount, 55);
  assert.equal(res.items[0].vatApplies, "No");
});

test("6. Xero Bank Reconciliation Summary and Xero Uncoded Statement Lines (Amount vs Balance)", () => {
  const xeroSummaryText = [
    "Bank Reconciliation Summary",
    "Plus Outstanding Payments",
    "Date\tDescription\tReference\tAmount",
    "12 Nov 2026\tAcme Supplies\tINV-441\t150.00",
    "Total Outstanding Payments\t150.00",
    "Plus Unreconciled Statement Lines",
    "Date\tDescription\tReference\tAmount",
    "14 Nov 2026\tCARD PURCHASE SHELL\tREF-901\t-55.00",
    "Total Unreconciled Statement Lines\t-55.00",
  ].join("\n");
  const xeroSummaryRes = parseUnreconciledItems({ rawText: xeroSummaryText, monthKey: "2611" });
  assert.equal(xeroSummaryRes.hasUnreconSection, true);
  assert.equal(xeroSummaryRes.items.length, 2);
  const unrecItem = xeroSummaryRes.items.find(i => i.section === "unreconciled");
  const paymentItem = xeroSummaryRes.items.find(i => i.section === "payments");
  assert.equal(unrecItem.payee, "CARD PURCHASE SHELL");
  assert.equal(unrecItem.reference, "REF-901");
  assert.equal(unrecItem.outAmount, 55);
  assert.equal(unrecItem.selected, true);
  assert.equal(paymentItem.payee, "Acme Supplies");
  assert.equal(paymentItem.outAmount, 150);
  assert.equal(paymentItem.selected, false);

  const xeroUncodedRows = [
    ["Date", "Payee", "Particulars", "Code", "Reference", "Spent", "Received", "Balance"],
    ["18/11/2026", "AWS EMEA", "CLOUD HOSTING", "IT", "INV-882", "13.99", "", "4850.00"],
  ];
  const uncodedRes = parseUnreconciledItems({ rows: xeroUncodedRows, monthKey: "2611" });
  assert.equal(uncodedRes.items.length, 1);
  assert.equal(uncodedRes.items[0].payee, "AWS EMEA");
  assert.equal(uncodedRes.items[0].particulars, "CLOUD HOSTING");
  assert.equal(uncodedRes.items[0].reference, "INV-882");
  assert.equal(uncodedRes.items[0].outAmount, 13.99);
});

test("7. Multi-space Xero paste with blank middle Reference column does not fail", () => {
  const rawText = [
    "Date  Description  Reference  Amount",
    "14 Nov 2026  COSTA COFFEE  -4.50",
    "18 Nov 2026  CLIENT DEPOSIT  INV-100  250.00",
  ].join("\n");
  const res = parseUnreconciledItems({ rawText, monthKey: "2611" });
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].payee, "COSTA COFFEE");
  assert.equal(res.items[0].outAmount, 4.5);
  assert.equal(res.items[1].payee, "CLIENT DEPOSIT");
  assert.equal(res.items[1].reference, "INV-100");
  assert.equal(res.items[1].inAmount, 250);
});

test("8. Quoted multi-line CSV/TSV cell and month-first date format (Nov 14, 2026)", () => {
  const csvText = [
    'Date,Bank detail,From/To,VAT,Spent,Received',
    '"Nov 14, 2026","AMAZON UK\nORDER 123","",No VAT,55.00,',
    '"Nov 18, 2026","ANTHROPIC\nCLAUDE PRO","Anthropic",20.0% S,18.00,',
  ].join("\n");
  const res = parseUnreconciledItems({ rawText: csvText, monthKey: "2611" });
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].date, "14-Nov-26");
  assert.equal(res.items[0].payee, "AMAZON UK ORDER 123");
  assert.equal(res.items[0].outAmount, 55);
  assert.equal(res.items[0].vatApplies, "No");
  assert.equal(res.items[1].date, "18-Nov-26");
  assert.equal(res.items[1].payee, "Anthropic");
  assert.equal(res.items[1].particulars, "ANTHROPIC CLAUDE PRO");
  assert.equal(res.items[1].vatApplies, "Yes");
});
