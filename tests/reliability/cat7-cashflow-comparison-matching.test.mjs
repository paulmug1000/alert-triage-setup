import test from "node:test";
import assert from "node:assert/strict";

const {
  buildAlignedComparison,
  parseContractorDescription,
  getPulseCardDisplay,
  formatPulseRefLabel,
  summarizeSettlementVariances,
} = await import("../../utils/cashflowComparisonHelpers.js");

test("Eleven Nov 26 screenshot scenario: 1:2 J1 Technology and 1:3 Digilytiks contractor matching", () => {
  const bankItems = [
    {
      date: "3-Nov-26",
      payee: "J1 Technology Ltd",
      particulars: "Bill 00069 payment",
      ref: "00069",
      outAmt: "£4,282.40",
      inAmt: "",
    },
    {
      date: "24-Nov-26",
      payee: "Digilytiks Ltd",
      particulars: "Bill INV-10731 payment",
      ref: "INV-10731",
      outAmt: "£305.00",
      inAmt: "",
    },
  ];

  const pulseItems = [
    {
      client: "",
      job: "",
      description: "J1 Technology Ltd (INVOICE from J1 Technology for Eleven — Hours: works completed (September 2026).)",
      ref: "4106f074-9362-433f-890f-f3b771d5057b",
      amount: "£2,642.40",
      payDate: 46329,
      status: "Paid",
    },
    {
      client: "",
      job: "",
      description: "J1 Technology Ltd (Invoice #00039 (1 April - 2025) - unpaid balance - carried forward)",
      ref: "4106f074-9362-433f-890f-f3b771d5057b-2",
      amount: "£1,640.00",
      payDate: 46329,
      status: "Paid",
    },
    {
      client: "",
      job: "",
      description: "Roua Studio (Invoice from Roua Studio for Eleven — Primal Strength Cart Drawer (02 Nov 2026).)",
      ref: "b429941a-e838-4ebe-93f7-722bedba8a64",
      amount: "£639.81",
      payDate: 46328,
      status: "Paid",
    },
    {
      client: "",
      job: "",
      description: "Digilytiks Ltd (Primal Strength - Gym Type Parameter)",
      ref: "399b2a98-6af7-4d03-ab5b-565086a5e1b1",
      amount: "£140.00",
      payDate: 46350,
      status: "Paid",
    },
    {
      client: "",
      job: "",
      description: "Digilytiks Ltd (TRIP Drinks - Transfer FB Cookies to Ecom Site)",
      ref: "399b2a98-6af7-4d03-ab5b-565086a5e1b1-2",
      amount: "£110.00",
      payDate: 46350,
      status: "Paid",
    },
    {
      client: "",
      job: "",
      description: "Digilytiks Ltd (Dog-G8 - Tracking Issues Review)",
      ref: "399b2a98-6af7-4d03-ab5b-565086a5e1b1-3",
      amount: "£55.00",
      payDate: 46350,
      status: "Paid",
    },
  ];

  const res = buildAlignedComparison(bankItems, pulseItems, { type: "contractors" });

  assert.equal(res.unmatchedBank.length, 0);
  assert.equal(res.unmatchedPulse.length, 1);
  assert.match(res.unmatchedPulse[0].description, /^Roua Studio/);
  assert.equal(res.matchedPairs.length, 2);

  const j1Pair = res.matchedPairs.find((mp) => mp.bank.payee === "J1 Technology Ltd");
  assert.ok(j1Pair);
  assert.equal(j1Pair.isMultiPulse, true);
  assert.equal(j1Pair.matchType, "payee_bill_uuid_multi_pulse");
  assert.equal(j1Pair.pulse.length, 2);
  assert.equal(j1Pair.pulseTotal, 4282.4);

  const digiPair = res.matchedPairs.find((mp) => mp.bank.payee === "Digilytiks Ltd");
  assert.ok(digiPair);
  assert.equal(digiPair.isMultiPulse, true);
  assert.equal(digiPair.matchType, "payee_bill_uuid_multi_pulse");
  assert.equal(digiPair.pulse.length, 3);
  assert.equal(digiPair.pulseTotal, 305);
});

test("Base-UUID grouping picks the exact shared bill lines when contractor has multiple bills", () => {
  const bankItems = [
    {
      date: "10-Nov-26",
      payee: "J1 Technology Ltd",
      particulars: "Bill payment",
      ref: "",
      outAmt: "£300.00",
    },
  ];

  // Unrelated £100 + £200 items from bill A and £150 + £150 items from bill B:
  // Full sum is £600, so Pass 4A must select the exact bill B pair (both sum to £300, bill B shares UUID).
  const pulseItems = [
    {
      client: "",
      description: "J1 Technology Ltd (Older bill A line 1)",
      ref: "aaaaaaaa-1111-2222-3333-444444444444",
      amount: "£100.00",
      status: "Paid",
    },
    {
      client: "",
      description: "J1 Technology Ltd (New bill B line 1)",
      ref: "bbbbbbbb-1111-2222-3333-444444444444",
      amount: "£150.00",
      status: "Paid",
    },
    {
      client: "",
      description: "J1 Technology Ltd (Older bill A line 2)",
      ref: "aaaaaaaa-1111-2222-3333-444444444444-2",
      amount: "£250.00",
      status: "Paid",
    },
    {
      client: "",
      description: "J1 Technology Ltd (New bill B line 2)",
      ref: "bbbbbbbb-1111-2222-3333-444444444444-2",
      amount: "£150.00",
      status: "Paid",
    },
  ];

  const res = buildAlignedComparison(bankItems, pulseItems, { type: "contractors" });
  assert.equal(res.matchedPairs.length, 1);
  assert.equal(res.matchedPairs[0].matchType, "payee_bill_uuid_multi_pulse");
  assert.deepEqual(
    res.matchedPairs[0].pulse.map((p) => p.ref),
    ["bbbbbbbb-1111-2222-3333-444444444444", "bbbbbbbb-1111-2222-3333-444444444444-2"]
  );
  assert.equal(res.unmatchedPulse.length, 2);
});

test("Legal suffix normalisation matches Limited vs Ltd", () => {
  const bankItems = [
    { date: "3-Nov-26", payee: "J1 Technology Limited", particulars: "", ref: "", outAmt: "£500.00" },
  ];
  const pulseItems = [
    { client: "", description: "J1 Technology Ltd (Retainer)", ref: "11111111-2222-3333-4444-555555555555", amount: "£200.00", status: "Paid" },
    { client: "", description: "J1 Technology Ltd (Add-on)", ref: "11111111-2222-3333-4444-555555555555-2", amount: "£300.00", status: "Paid" },
  ];

  const res = buildAlignedComparison(bankItems, pulseItems, { type: "contractors" });
  assert.equal(res.matchedPairs.length, 1);
  assert.equal(res.matchedPairs[0].pulse.length, 2);
});

test("Names inside parenthesised detail do not false-match another bank payee", () => {
  const bankItems = [
    { date: "15-Nov-26", payee: "TRIP Drinks Ltd", particulars: "Refund", ref: "", outAmt: "£100.00" },
  ];
  const pulseItems = [
    {
      client: "",
      description: "Digilytiks Ltd (TRIP Drinks - Transfer FB Cookies to Ecom Site)",
      ref: "399b2a98-6af7-4d03-ab5b-565086a5e1b1-2",
      amount: "£110.00",
      status: "Paid",
    },
    {
      client: "",
      description: "Digilytiks Ltd (Other client work)",
      ref: "399b2a98-6af7-4d03-ab5b-565086a5e1b1-3",
      amount: "£55.00",
      status: "Paid",
    },
  ];

  const res = buildAlignedComparison(bankItems, pulseItems, { type: "contractors" });
  assert.equal(res.matchedPairs.length, 0);
  assert.equal(res.unmatchedBank.length, 1);
  assert.equal(res.unmatchedPulse.length, 2);
});

test("UUID refs do not trigger false Pass 1 numeric ref matches", () => {
  const bankItems = [
    {
      date: "12-Nov-26",
      payee: "Other Supplier",
      particulars: "Bill 4106 payment",
      ref: "4106",
      outAmt: "£250.00",
    },
  ];
  const pulseItems = [
    {
      client: "",
      description: "J1 Technology Ltd (Work)",
      ref: "4106f074-9362-433f-890f-f3b771d5057b",
      amount: "£250.00",
      status: "Paid",
    },
  ];

  const res = buildAlignedComparison(bankItems, pulseItems, { type: "contractors" });
  // Pass 5 amount-only fallback will still match 1:1 when only one £250 exists,
  // but crucially Pass 1 ref_exact MUST NOT claim a UUID ref matched "4106".
  assert.equal(res.matchedPairs[0]?.matchType, "amt_only");
});

test("parseContractorDescription handles nested parens, parens in vendor name, and plain strings", () => {
  assert.deepEqual(
    parseContractorDescription("J1 Technology Ltd (INVOICE from J1 Technology for Eleven — Hours (September 2026).)"),
    {
      vendorName: "J1 Technology Ltd",
      detail: "INVOICE from J1 Technology for Eleven — Hours (September 2026).",
    }
  );
  assert.deepEqual(
    parseContractorDescription("Acme (UK) Ltd (Invoice 123)"),
    { vendorName: "Acme (UK) Ltd", detail: "Invoice 123" }
  );
  assert.deepEqual(
    parseContractorDescription("Roua Studio"),
    { vendorName: "Roua Studio", detail: "" }
  );
});

test("getPulseCardDisplay & formatPulseRefLabel omit literal Client prefix and raw UUIDs", () => {
  const contractor = {
    client: "",
    job: "",
    description: "J1 Technology Ltd (Invoice #00039 - carried forward)",
    ref: "4106f074-9362-433f-890f-f3b771d5057b-2",
    payDate: "2026-11-03",
    amount: "£1,640.00",
    status: "Paid",
  };
  const disp = getPulseCardDisplay(contractor, "contractors");
  assert.equal(disp.header, "J1 Technology Ltd");
  assert.equal(disp.subtext, "Invoice #00039 - carried forward");
  assert.doesNotMatch(disp.header, /\bClient\b/i);

  const label = formatPulseRefLabel(contractor, "contractors", "Contractor bill");
  assert.equal(label, "3-Nov-26");

  const labelNoDate = formatPulseRefLabel({ ref: contractor.ref }, "contractors", "Contractor bill");
  assert.equal(labelNoDate, "Contractor bill");

  const labelWithBill = formatPulseRefLabel({ ref: "00069" }, "contractors", "Contractor bill");
  assert.equal(labelWithBill, "Bill 00069");
});

test("Direct costs matching resolves supplier name from type when bank payee is supplier", () => {
  const bankItems = [
    {
      date: "18-Nov-26",
      payee: "Time For Copywriters Ltd",
      particulars: "Bill payment",
      ref: "",
      outAmt: "£750.00",
    },
  ];
  const pulseItems = [
    {
      client: "Yondr",
      job: "Editorial",
      type: "Time For Copywriters (Part 1)",
      ref: "",
      amount: "£500.00",
      status: "Paid",
    },
    {
      client: "Yondr",
      job: "Editorial",
      type: "Time For Copywriters (Part 2)",
      ref: "",
      amount: "£250.00",
      status: "Paid",
    },
  ];

  const res = buildAlignedComparison(bankItems, pulseItems, { type: "direct_costs" });
  assert.equal(res.matchedPairs.length, 1);
  assert.equal(res.matchedPairs[0].isMultiPulse, true);
  assert.equal(res.matchedPairs[0].pulse.length, 2);

  // Also check summarizeSettlementVariances does not emit raw UUIDs when bank ref exists
  const varSummary = summarizeSettlementVariances(
    {
      variancePairs: [
        {
          bank: { payee: "J1 Technology Ltd", ref: "00069" },
          pulse: { client: "", description: "J1 Technology Ltd (Work)", ref: "4106f074-9362-433f-890f-f3b771d5057b" },
          bankTotal: 100,
          pulseTotal: 105,
          amountDiff: -5,
          cashImpact: 5,
          variancePct: -4.76,
        },
      ],
      totalCashVariance: 5,
    },
    "contractors"
  );
  assert.equal(varSummary.items[0].clientOrPayee, "J1 Technology Ltd");
  assert.equal(varSummary.items[0].ref, "00069");
});

test("Direct costs card display shows vendor name, bill description, job context, and date + job type footer", () => {
  const retainerDc = {
    client: "Yondr | Editorial",
    job: "Editorial work - Oct 2026",
    type: "Time For Copywriters (Bill)",
    ref: "Retainer",
    expDate: "30-Nov-26",
    amount: "935",
    status: "Paid",
  };
  assert.deepEqual(getPulseCardDisplay(retainerDc, "direct_costs"), {
    header: "Time For Copywriters",
    subtext: "Bill",
    context: "Yondr | Editorial — Editorial work - Oct 2026",
  });
  assert.equal(formatPulseRefLabel(retainerDc, "direct_costs", "Direct cost"), "30-Nov-26 • Retainer");

  const projectDc = {
    client: "Placefirst",
    job: "Oxfordshire | Nuneaton | Edinburgh",
    type: "Lucidity (Copywriting - Placefirst - PF2610-02 - Oxford Listings)",
    ref: "Project",
    expDate: "30-Nov-26",
    amount: "644",
    status: "Paid",
  };
  assert.deepEqual(getPulseCardDisplay(projectDc, "direct_costs"), {
    header: "Lucidity",
    subtext: "Copywriting - Placefirst - PF2610-02 - Oxford Listings",
    context: "Placefirst — Oxfordshire | Nuneaton | Edinburgh",
  });
  assert.equal(formatPulseRefLabel(projectDc, "direct_costs", "Direct cost"), "30-Nov-26 • Project");

  const genericPlaceholder = {
    client: "Haines",
    job: "Campaign retainer (Sep 2026-)",
    type: "Placeholder Entry - Retainer Direct Cost",
    ref: "",
    expDate: "19-Nov-26",
    amount: "910",
    status: "",
  };
  assert.deepEqual(getPulseCardDisplay(genericPlaceholder, "direct_costs"), {
    header: "Haines — Campaign retainer (Sep 2026-)",
    subtext: "Placeholder Entry - Retainer Direct Cost",
    context: "",
  });
  assert.equal(formatPulseRefLabel(genericPlaceholder, "direct_costs", "Direct cost"), "19-Nov-26");
});

test("Contractors card display and matching handle explicit vendor, aliases, multi-space QB format, No Desc, and placeholders", () => {
  // Explicit vendor with unstructured custom description
  const explicitVendorItem = {
    client: "",
    job: "",
    vendor: "Contractor A",
    description: "Later Rec Entry",
    ref: "APP-LATE-REC",
    payDate: "25-Nov-26",
    amount: "£600.00",
    status: "Paid",
  };
  assert.deepEqual(getPulseCardDisplay(explicitVendorItem, "contractors"), {
    header: "Contractor A",
    subtext: "Later Rec Entry",
    context: "",
  });
  const bankMatch = buildAlignedComparison(
    [{ date: "25-Nov-26", payee: "Contractor A", particulars: "Nov bill", ref: "", outAmt: "£600.00" }],
    [explicitVendorItem],
    { type: "contractors" }
  );
  assert.equal(bankMatch.matchedPairs.length, 1);
  assert.equal(bankMatch.matchedPairs[0].matchType, "amt_name_date");

  // Structured description takes precedence over noisy alias vendor name
  assert.deepEqual(
    getPulseCardDisplay(
      { client: "", job: "", vendor: "Scott Coello - Cribble", description: "Cribble (Production: Animatic)" },
      "contractors"
    ),
    { header: "Cribble", subtext: "Production: Animatic", context: "" }
  );

  // QuickBooks multi-space padded description
  assert.deepEqual(
    parseContractorDescription("Flavia FC         ANRPR 135"),
    { vendorName: "Flavia FC", detail: "ANRPR 135" }
  );

  // "No Desc" formats
  assert.deepEqual(parseContractorDescription("Noughts & Ones (No Desc)"), { vendorName: "Noughts & Ones", detail: "" });
  assert.deepEqual(parseContractorDescription("No Desc (J1 Technology Ltd)"), { vendorName: "J1 Technology Ltd", detail: "" });

  // Contractor placeholder entry + synthetic ref suppressed in footer
  const contractorPlaceholder = {
    client: "",
    job: "",
    vendor: "Maria Boggi",
    description: "Placeholder Entry - Maria Boggi",
    ref: "PLACE-EXP-Apr-25-Maria-3305",
    payDate: "28-Nov-26",
    amount: "560",
    status: "",
  };
  assert.deepEqual(getPulseCardDisplay(contractorPlaceholder, "contractors"), {
    header: "Maria Boggi",
    subtext: "Placeholder entry",
    context: "",
  });
  assert.equal(formatPulseRefLabel(contractorPlaceholder, "contractors", "Contractor bill"), "28-Nov-26");
});
