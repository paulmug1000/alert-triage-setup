import test from "node:test";
import assert from "node:assert/strict";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const {
  scoreClientMatch_,
  normalizeClientMatchText_,
  findSlotWithTolerance_,
} = await import("../../services/nativeInvoiceAutomatorService.js");
const {
  extractProjectCodesFromText_,
  computeTieredJobHintBonus_,
  buildInvoiceMetaLookupFromMasterBundle_,
  buildConsolidatedClientsMap_,
  evaluateDraftMatchPolicy_,
  buildTriageSplitInvoiceRecommendation_,
} = await import("../../services/invoiceMatchingHelpers.js");
const {
  extractProjectCodeFromLineText,
  normalizeMissingInvoiceLineItems,
  buildLineNewJobDefaults,
  evaluateInvoicePlacementDateMismatch,
} = await import("../../utils/helpers.js");

function makeFullConfirmedHeaders() {
  const h = new Array(105).fill("");
  h[0] = "Client";
  h[1] = "Job name";
  h[2] = "Project code";
  h[17] = "Recharged expenses (excl VAT)";
  h[32] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  h[33] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
  h[34] = "VAT?";
  h[35] = "Project / retainer";
  h[37] = "Start date";
  h[38] = "End date";
  h[41] = "Project invoice 1 / monthly retainer (excl VAT)";
  h[42] = "Inv 1 ref";
  h[43] = "Inv 1 SEND date";
  h[44] = "Inv 1 days to pay";
  h[45] = "Inv 1 status";
  h[48] = "Project invoice 2 (excl VAT)";
  h[49] = "Inv 2 ref";
  h[50] = "Inv 2 SEND date";
  h[51] = "Inv 2 days to pay";
  h[52] = "Inv 2 status";
  h[55] = "Project invoice 3 (excl VAT)";
  h[56] = "Inv 3 ref";
  h[57] = "Inv 3 SEND date";
  h[58] = "Inv 3 days to pay";
  h[59] = "Inv 3 status";
  return h;
}

function buildHeaderMap(headers) {
  const map = Object.create(null);
  headers.forEach((h, idx) => {
    if (h) map[String(h).trim().replace(/\s+/g, " ")] = idx;
  });
  return map;
}

function makeConfRow({
  client,
  jobName,
  projectCode = "",
  revenue = 0,
  recharged = 0,
  startDate = "",
  endDate = "",
  type = "Project",
  vat = "Yes",
  slot1 = null,
  slot2 = null,
  slot3 = null,
}) {
  const r = new Array(105).fill("");
  r[0] = client;
  r[1] = jobName;
  r[2] = projectCode;
  r[17] = recharged;
  r[32] = revenue;
  r[33] = 0;
  r[34] = vat;
  r[35] = type;
  r[37] = startDate;
  r[38] = endDate;
  const slots = [
    { data: slot1, base: 41 },
    { data: slot2, base: 48 },
    { data: slot3, base: 55 },
  ];
  for (const { data, base } of slots) {
    if (!data) continue;
    if (data.amt !== undefined) r[base] = data.amt;
    if (data.ref !== undefined) r[base + 1] = data.ref;
    if (data.sendDate !== undefined) r[base + 2] = data.sendDate;
    if (data.days !== undefined) r[base + 3] = data.days;
    if (data.status !== undefined) r[base + 4] = data.status;
  }
  return r;
}

test("Cat29.1: RV-1234 regression — blocks consolidated multi-job false positive via line guard, consolidated client guard, and Exact-match draft guard", () => {
  const headers = makeFullConfirmedHeaders();
  const headerMap = buildHeaderMap(headers);

  const rv1234LineItems = [
    { a: 2500, d: "Support & maintenance (November) CRM-256", r: 0 },
    { a: 2900, d: "Digital Producer Support CRM-1576", r: 0 },
    { a: 1820, d: "SEO Extended Reporting CRM-2439\nPart 2 of 2", r: 0 },
    { a: 1820, d: "Conversion Tracking\nPart 2 of 2", r: 0 },
    { a: 8000, d: "Meta Locator RSC-3156 - PRICE TBC", r: 0 },
  ];

  // Ensure 3-segment PO numbers are NOT parsed as project codes
  assert.deepEqual(extractProjectCodesFromText_("November 26 - PO GCG-2025-0017"), []);
  assert.deepEqual(extractProjectCodesFromText_("Meta Locator RSC-3156"), ["RSC-3156"]);

  // Prior consolidated history for Gong cha Ltd (invoices 1209 & 1219 split across multiple jobs)
  const confirmedData = [
    headers,
    makeConfRow({
      client: "Gong cha Ltd",
      jobName: "GC: General account management - 2026",
      projectCode: "RSC-1640",
      revenue: 26100,
      startDate: new Date(2026, 0, 1),
      endDate: new Date(2026, 11, 31),
      slot1: { amt: 2900, ref: "1209", sendDate: new Date(2026, 9, 12), status: "Paid" },
      slot2: { amt: 2900, ref: "1219", sendDate: new Date(2026, 10, 5), status: "Paid" },
      slot3: { amt: 2900, ref: "PLACE-INV-Dec-26-1001", sendDate: new Date(2026, 11, 28) },
    }),
    makeConfRow({
      client: "Gong cha Ltd",
      jobName: "GC : S&M : Sep",
      projectCode: "RSC-296",
      revenue: 2500,
      startDate: new Date(2026, 8, 1),
      endDate: new Date(2026, 8, 30),
      slot1: { amt: 2500, ref: "1209", sendDate: new Date(2026, 9, 12), status: "Paid" },
    }),
    makeConfRow({
      client: "Gong cha Ltd",
      jobName: "GC : S&M : Oct",
      projectCode: "RSC-296",
      revenue: 2500,
      startDate: new Date(2026, 9, 1),
      endDate: new Date(2026, 9, 31),
      slot1: { amt: 2500, ref: "1219", sendDate: new Date(2026, 10, 5), status: "Paid" },
    }),
    makeConfRow({
      client: "Gong cha Ltd",
      jobName: "GC : Store locator replacement",
      projectCode: "RSC-3156",
      revenue: 16875,
      startDate: new Date(2026, 10, 2),
      endDate: new Date(2027, 1, 26),
      slot1: { amt: 4218.75, ref: "PLACE-INV-Nov-26-1111", sendDate: new Date(2026, 10, 28) },
      slot2: { amt: 4218.75, ref: "PLACE-INV-Dec-26-2222", sendDate: new Date(2026, 11, 28) },
      slot3: { amt: 4218.75, ref: "PLACE-INV-Jan-27-3333", sendDate: new Date(2027, 0, 28) },
    }),
  ];

  const rv1234 = {
    client: "Gong cha Ltd",
    job: "November 26 - PO GCG-2025-0017",
    totalExclVat: 17040,
    invoiceNo: "1234",
    sentDate: new Date(2026, 10, 5),
    status: "Draft",
    rawStatus: "DRAFT",
    currency: "GBP",
    lineItems: rv1234LineItems,
  };

  // 1) All guards together -> blocked
  assert.equal(
    findSlotWithTolerance_(rv1234, confirmedData, headerMap, 2, "Yes", "GBP", null, {
      invoiceMethod: "Whole",
      autoMatchDrafts: "Exact match only",
    }),
    null
  );

  // 2) Line guard alone (even as Sent invoice and no consolidated history) -> blocked
  const cleanStoreLocatorOnly = [headers, confirmedData[4]];
  assert.equal(
    findSlotWithTolerance_({ ...rv1234, status: "Sent", rawStatus: "AUTHORISED" }, cleanStoreLocatorOnly, headerMap, 2, "Yes", "GBP", null, {
      invoiceMethod: "Whole",
      autoMatchDrafts: "Yes",
    }),
    null
  );

  // 3) Consolidated-client guard alone (generic multi-line descriptions without project codes) -> blocked
  const rvGenericLines = {
    ...rv1234,
    status: "Sent",
    rawStatus: "AUTHORISED",
    lineItems: [
      { a: 9040, d: "November phase deliverables" },
      { a: 8000, d: "Additional milestone billing" },
    ],
  };
  assert.equal(
    findSlotWithTolerance_(rvGenericLines, confirmedData, headerMap, 2, "Yes", "GBP", null, {
      invoiceMethod: "Whole",
      autoMatchDrafts: "Yes",
    }),
    null
  );

  // 4) Draft "Exact match only" guard alone (no line items, £165 gap on uncorroborated revenue fallback) -> blocked
  assert.equal(
    findSlotWithTolerance_({ ...rv1234, lineItems: [] }, cleanStoreLocatorOnly, headerMap, 2, "Yes", "GBP", null, {
      invoiceMethod: "Whole",
      autoMatchDrafts: "Exact match only",
    }),
    null
  );
});

test("Cat29.2: Legitimate multi-line single-job invoices and £0 narrative lines still match cleanly", () => {
  const headers = makeFullConfirmedHeaders();
  const headerMap = buildHeaderMap(headers);
  const rows = [
    headers,
    makeConfRow({
      client: "Owlicity",
      jobName: "Owlicity Support",
      projectCode: "RSC-1184",
      revenue: 646.3,
      startDate: new Date(2026, 9, 1),
      endDate: new Date(2026, 9, 31),
      slot1: { amt: 646.3, ref: "PLACE-INV-Oct-26-9001", sendDate: new Date(2026, 9, 28) },
    }),
    makeConfRow({
      client: "ETEX",
      jobName: "Data Cleanse Stage 3",
      projectCode: "RSC-2362",
      revenue: 21840,
      startDate: new Date(2026, 10, 1),
      endDate: new Date(2026, 11, 31),
      slot1: { amt: 10920, ref: "PLACE-INV-Nov-26-9002", sendDate: new Date(2026, 10, 20) },
      slot2: { amt: 10920, ref: "PLACE-INV-Dec-26-9003", sendDate: new Date(2026, 11, 20) },
    }),
  ];

  // Role-breakdown single job invoice (2 non-zero lines, same job)
  const owlicityInv = {
    client: "Owlicity",
    job: "October 2026",
    totalExclVat: 646.3,
    invoiceNo: "1230",
    sentDate: new Date(2026, 9, 25),
    status: "Sent",
    currency: "GBP",
    lineItems: [
      { a: 255, d: "Automation Engineer - 2.45 hrs", r: 0 },
      { a: 391.3, d: "Ops Lead - 3.5 hrs", r: 0 },
    ],
  };
  assert.deepEqual(
    findSlotWithTolerance_(owlicityInv, rows, headerMap, 2, "Yes", "GBP"),
    { row: 2, invSection: 1, matchType: "Full" }
  );

  // £0 narrative line + 1 billable line -> treated as 1 non-zero line
  const etexInv = {
    client: "ETEX",
    job: "PO 4012955522: Data Cleanse - 50% upfront",
    totalExclVat: 10920,
    invoiceNo: "1196",
    sentDate: new Date(2026, 10, 20),
    status: "Sent",
    currency: "GBP",
    lineItems: [
      { a: 0, d: "Phase 3 - 50% upfront\nData Cleanse: Stage 3\nPO 4012955522" },
      { a: 10920, d: "Stage 3 - Data Cleanse Part 1 of 2" },
    ],
  };
  assert.deepEqual(
    findSlotWithTolerance_(etexInv, rows, headerMap, 2, "Yes", "GBP"),
    { row: 3, invSection: 1, matchType: "Full" }
  );
});

test("Cat29.3: Consolidated-client detection ignores same-job part-paid tranches and permits single-line invoices", () => {
  const headers = makeFullConfirmedHeaders();
  const headerMap = buildHeaderMap(headers);
  const rows = [
    headers,
    makeConfRow({
      client: "PartPaid Client Ltd",
      jobName: "Main Project",
      revenue: 10000,
      slot1: { amt: 4000, ref: "2001", sendDate: new Date(2026, 8, 1), status: "Part-paid" },
      slot2: { amt: 6000, ref: "2001", sendDate: new Date(2026, 8, 1), status: "Part-paid (balance)" },
    }),
    makeConfRow({
      client: "PartPaid Client Ltd",
      jobName: "Follow-on Phase",
      revenue: 5000,
      slot1: { amt: 5000, ref: "2002", sendDate: new Date(2026, 9, 1), status: "Paid" },
    }),
  ];
  const consMap = buildConsolidatedClientsMap_(rows, headerMap, normalizeClientMatchText_);
  const info = consMap.get("partpaid client");
  assert.equal(info.splitInvoices, 0);
  assert.equal(info.isConsolidated, false);
});

test("Cat29.4: Draft autoMatchDrafts modes ('No', 'Exact match only', 'Yes') work in both Whole and Lines modes", () => {
  const headers = makeFullConfirmedHeaders();
  const headerMap = buildHeaderMap(headers);
  const rows = [
    headers,
    makeConfRow({
      client: "Acme Co",
      jobName: "Website Rebuild",
      projectCode: "ACM-10",
      revenue: 5000,
      startDate: new Date(2026, 10, 1),
      endDate: new Date(2026, 10, 30),
      slot1: { amt: 5000, ref: "PLACE-INV-Nov-26-5001", sendDate: new Date(2026, 10, 15) },
    }),
  ];
  const exactDraft = {
    client: "Acme Co",
    job: "ACM-10 Website Rebuild",
    totalExclVat: 5000,
    invoiceNo: "9001",
    sentDate: new Date(2026, 10, 15),
    status: "Draft",
    rawStatus: "DRAFT",
    currency: "GBP",
  };

  assert.equal(
    findSlotWithTolerance_(exactDraft, rows, headerMap, 2, "Yes", "GBP", null, { autoMatchDrafts: "No" }),
    null
  );
  assert.deepEqual(
    findSlotWithTolerance_(exactDraft, rows, headerMap, 2, "Yes", "GBP", null, { autoMatchDrafts: "Exact match only" }),
    { row: 2, invSection: 1, matchType: "Full" }
  );
  // 1% loose draft (£5,040 vs £5,000 -> £40 diff) allowed under "Yes", blocked under "Exact match only"
  const looseDraft = { ...exactDraft, totalExclVat: 5040 };
  assert.equal(
    findSlotWithTolerance_(looseDraft, rows, headerMap, 2, "Yes", "GBP", null, { autoMatchDrafts: "Exact match only" }),
    null
  );
  assert.deepEqual(
    findSlotWithTolerance_(looseDraft, rows, headerMap, 2, "Yes", "GBP", null, { autoMatchDrafts: "Yes" }),
    { row: 2, invSection: 1, matchType: "Full" }
  );

  // Direct unit check on Pass 2 blocked under Exact match only
  assert.equal(
    evaluateDraftMatchPolicy_({
      invoiceData: exactDraft,
      autoMatchDrafts: "Exact match only",
      candidate: { matchType: "Half", isExactClient: true, amountDiffPence: 0, jobHintBonus: 25, slotPriority: 3 },
    }).allowed,
    false
  );
});

test("Cat29.5: Lines mode (ANRPR / Thrive style) never collides on -1/-2 refs, ignores Whole-mode multi-line blocks, and uses tiered hints", () => {
  const masterBundle = {
    accountingInvoices: [
      {
        record_kind: "invoice",
        external_id: "3799-1",
        invoice_number: "6539-1",
        contact_name: "Charing Cross Productions",
        status: "PAID",
        sub_total: 1667,
        currency_rate: 1,
        recharged_amount: 0,
        line_items: [{ a: 1667, d: "PR fees for Wild About You (instalment 2 of 3)" }],
      },
      {
        record_kind: "invoice",
        external_id: "3799-2",
        invoice_number: "6539-2",
        contact_name: "Charing Cross Productions",
        status: "PAID",
        sub_total: 250,
        currency_rate: 1,
        recharged_amount: 250,
        line_items: [{ a: 250, d: "Travel expenses", r: 1 }],
      },
    ],
  };

  const lookup = buildInvoiceMetaLookupFromMasterBundle_(masterBundle, "Full", "Lines");
  assert.equal(lookup.find("6539-1")?.subTotal, 1667);
  assert.equal(lookup.find("6539-2")?.subTotal, 250);
  assert.equal(lookup.find("6539"), null);

  const headers = makeFullConfirmedHeaders();
  const headerMap = buildHeaderMap(headers);
  const rows = [
    headers,
    makeConfRow({
      client: "Charing Cross Productions",
      jobName: "Wild About You",
      revenue: 5000,
      startDate: new Date(2026, 7, 1),
      endDate: new Date(2026, 9, 31),
      slot1: { amt: 1667, ref: "PLACE-INV-Sep-26-1001", sendDate: new Date(2026, 8, 15) },
    }),
    makeConfRow({
      client: "Charing Cross Productions",
      jobName: "Another Show",
      revenue: 5000,
      startDate: new Date(2026, 7, 1),
      endDate: new Date(2026, 9, 31),
      slot1: { amt: 1667, ref: "PLACE-INV-Sep-26-1002", sendDate: new Date(2026, 8, 15) },
    }),
  ];

  // Boilerplate-stripped tiered hint matches "Wild About You" even with "PR fees for ... (instalment 2 of 3)"
  const invLine = {
    client: "Charing Cross Productions",
    job: "PR fees for Wild About You (instalment 2 of 3)",
    totalExclVat: 1667,
    invoiceNo: "6539-1",
    sentDate: new Date(2026, 8, 15),
    status: "Paid",
    currency: "GBP",
    lineItems: masterBundle.accountingInvoices[0].line_items,
  };
  const hint = computeTieredJobHintBonus_(invLine, rows[1], headerMap, {
    allowLineDescriptions: true,
    normalizeTextFn: normalizeClientMatchText_,
  });
  assert.ok(hint.bonus >= 10);

  assert.deepEqual(
    findSlotWithTolerance_(invLine, rows, headerMap, 2, "Yes", "GBP", null, { invoiceMethod: "Lines" }),
    { row: 2, invSection: 1, matchType: "Full" }
  );
});

test("Cat29.6: Date-proximity ranking, same-client multi-job ambiguity guard, and Pass 2 25%/75% splits", () => {
  const headers = makeFullConfirmedHeaders();
  const headerMap = buildHeaderMap(headers);

  // Date proximity picks Row 3 (expected Dec 15) over Row 2 (expected Oct 20) for Dec 14 invoice
  const rowsDate = [
    headers,
    makeConfRow({
      client: "Beta Ltd",
      jobName: "Alpha Stream",
      revenue: 3000,
      startDate: new Date(2026, 9, 1),
      endDate: new Date(2026, 11, 31),
      slot1: { amt: 3000, ref: "PLACE-INV-Oct-26-1", sendDate: new Date(2026, 9, 20) },
    }),
    makeConfRow({
      client: "Beta Ltd",
      jobName: "Omega Stream",
      revenue: 3000,
      startDate: new Date(2026, 9, 1),
      endDate: new Date(2026, 11, 31),
      slot1: { amt: 3000, ref: "PLACE-INV-Dec-26-2", sendDate: new Date(2026, 11, 15) },
    }),
  ];
  const invDate = {
    client: "Beta Ltd",
    job: "Monthly invoice",
    totalExclVat: 3000,
    invoiceNo: "3001",
    sentDate: new Date(2026, 11, 14),
    status: "Sent",
    currency: "GBP",
  };
  assert.deepEqual(
    findSlotWithTolerance_(invDate, rowsDate, headerMap, 2, "Yes", "GBP"),
    { row: 3, invSection: 1, matchType: "Full" }
  );

  // Same-client ambiguity guard: two unhinted jobs with identical dates (within 15 days) -> null
  const rowsTie = [
    headers,
    makeConfRow({
      client: "Beta Ltd",
      jobName: "Stream One",
      revenue: 3000,
      startDate: new Date(2026, 11, 1),
      endDate: new Date(2026, 11, 31),
      slot1: { amt: 3000, ref: "PLACE-INV-Dec-26-3", sendDate: new Date(2026, 11, 15) },
    }),
    makeConfRow({
      client: "Beta Ltd",
      jobName: "Stream Two",
      revenue: 3000,
      startDate: new Date(2026, 11, 1),
      endDate: new Date(2026, 11, 31),
      slot1: { amt: 3000, ref: "PLACE-INV-Dec-26-4", sendDate: new Date(2026, 11, 16) },
    }),
  ];
  assert.equal(findSlotWithTolerance_(invDate, rowsTie, headerMap, 2, "Yes", "GBP"), null);

  // Line-item description breaks tie safely!
  assert.deepEqual(
    findSlotWithTolerance_(
      { ...invDate, lineItems: [{ a: 3000, d: "Delivery for Stream Two" }] },
      rowsTie,
      headerMap,
      2,
      "Yes",
      "GBP"
    ),
    { row: 3, invSection: 1, matchType: "Full" }
  );

  // Same job with 2 open slots does NOT self-block
  const singleJobMultiSlot = [
    headers,
    makeConfRow({
      client: "Beta Ltd",
      jobName: "Stream One",
      revenue: 6000,
      startDate: new Date(2026, 11, 1),
      endDate: new Date(2026, 11, 31),
      slot1: { amt: 3000, ref: "PLACE-INV-Dec-26-5", sendDate: new Date(2026, 11, 15) },
      slot2: { amt: 3000, ref: "PLACE-INV-Dec-26-6", sendDate: new Date(2026, 11, 15) },
    }),
  ];
  assert.deepEqual(
    findSlotWithTolerance_(invDate, singleJobMultiSlot, headerMap, 2, "Yes", "GBP"),
    { row: 2, invSection: 1, matchType: "Full" }
  );

  // Pass 2 supports 25% (Quarter) and 75% (ThreeQuarter)
  const quarterRows = [
    headers,
    makeConfRow({
      client: "Milestone Client",
      jobName: "Discovery Build",
      revenue: 10000,
      startDate: new Date(2026, 10, 1),
      endDate: new Date(2026, 11, 31),
      slot1: { amt: 5000, ref: "PLACE-INV-Nov-26-10", sendDate: new Date(2026, 10, 15) },
    }),
  ];
  assert.deepEqual(
    findSlotWithTolerance_(
      { client: "Milestone Client", job: "25% Deposit", totalExclVat: 2500, invoiceNo: "M-1", sentDate: new Date(2026, 10, 5), currency: "GBP" },
      quarterRows,
      headerMap,
      2,
      "Yes",
      "GBP"
    ),
    { row: 2, invSection: 1, matchType: "Quarter" }
  );
  assert.deepEqual(
    findSlotWithTolerance_(
      { client: "Milestone Client", job: "75% Final", totalExclVat: 7500, invoiceNo: "M-2", sentDate: new Date(2026, 11, 5), currency: "GBP" },
      quarterRows,
      headerMap,
      2,
      "Yes",
      "GBP"
    ),
    { row: 2, invSection: 1, matchType: "ThreeQuarter" }
  );
});

test("Cat29.7: Triage buildTriageSplitInvoiceRecommendation_ builds partial & full splits in Whole mode and skips Lines mode", () => {
  const rvLineItems = [
    { a: 2500, d: "Support & maintenance (November) CRM-256", r: 0 },
    { a: 2900, d: "Digital Producer Support CRM-1576", r: 0 },
    { a: 1820, d: "SEO Extended Reporting CRM-2439\nPart 2 of 2", r: 0 },
    { a: 1820, d: "Conversion Tracking\nPart 2 of 2", r: 0 },
    { a: 8000, d: "Meta Locator RSC-3156", r: 0 },
  ];

  const partialCandidates = [
    {
      parentRowNum: 159,
      jobUuid: "11111111-1111-1111-1111-111111111159",
      client: "Gong cha Ltd",
      jobName: "GC: General account management - 2026",
      projectCode: "RSC-1640",
      revenueNum: 26100,
      uninvoicedRevenue: 2900,
      nonRealSlots: [{ sheetRow: 161, slotNum: 3, amt: 2900, isManualPlaceholder: false }],
      firstAvailSlot: { sheetRow: 161, slotNum: 3, amt: 2900 },
    },
    {
      parentRowNum: 176,
      jobUuid: "11111111-1111-1111-1111-111111111176",
      client: "Gong cha Ltd",
      jobName: "GC : Store locator replacement",
      projectCode: "RSC-3156",
      revenueNum: 16875,
      uninvoicedRevenue: 16875,
      nonRealSlots: [{ sheetRow: 176, slotNum: 1, amt: 4218.75, isManualPlaceholder: false }],
      firstAvailSlot: { sheetRow: 176, slotNum: 1, amt: 4218.75 },
    },
  ];

  const partialSplit = buildTriageSplitInvoiceRecommendation_({
    invoiceRef: "1234",
    invoiceClient: "Gong cha Ltd",
    invoiceAmount: 17040,
    sentDate: "5-Nov-26",
    daysToPay: 30,
    invoiceStatus: "Draft",
    lineItems: rvLineItems,
    candidateJobs: partialCandidates,
    pipelineJobs: [{ client: "Gong cha Ltd", jobName: "Support & maintenance (November)", projectCode: "CRM-256" }],
    invoiceMethod: "Whole",
    scoreClientMatchFn: scoreClientMatch_,
    normalizeTextFn: normalizeClientMatchText_,
  });

  assert.ok(partialSplit);
  assert.equal(partialSplit.matchType, "split_invoice");
  assert.equal(partialSplit.isFullSplit, false);
  assert.equal(partialSplit.splitAllocations.length, 2);
  assert.equal(partialSplit.allocatedTotal, 10900);
  assert.equal(partialSplit.unallocatedTotal, 6140);
  assert.equal(partialSplit.unmatchedLines.length, 3);
  assert.match(partialSplit.unmatchedLines[0].pipelineHint, /Found in pipeline/);

  // Full split when all 5 jobs exist in Confirmed
  const fullCandidates = [
    ...partialCandidates,
    {
      parentRowNum: 180,
      client: "Gong cha Ltd",
      jobName: "Support & maintenance (November)",
      projectCode: "CRM-256",
      revenueNum: 2500,
      uninvoicedRevenue: 2500,
      nonRealSlots: [{ sheetRow: 180, slotNum: 1, amt: 2500, isManualPlaceholder: false }],
      firstAvailSlot: { sheetRow: 180, slotNum: 1, amt: 2500 },
    },
    {
      parentRowNum: 181,
      client: "Gong cha Ltd",
      jobName: "SEO Extended Reporting",
      projectCode: "CRM-2439",
      revenueNum: 3640,
      uninvoicedRevenue: 1820,
      nonRealSlots: [{ sheetRow: 181, slotNum: 2, amt: 1820, isManualPlaceholder: false }],
      firstAvailSlot: { sheetRow: 181, slotNum: 2, amt: 1820 },
    },
    {
      parentRowNum: 182,
      client: "Gong cha Ltd",
      jobName: "Conversion Tracking",
      projectCode: "RSC-9999",
      revenueNum: 3640,
      uninvoicedRevenue: 1820,
      nonRealSlots: [{ sheetRow: 182, slotNum: 2, amt: 1820, isManualPlaceholder: false }],
      firstAvailSlot: { sheetRow: 182, slotNum: 2, amt: 1820 },
    },
  ];
  const fullSplit = buildTriageSplitInvoiceRecommendation_({
    invoiceRef: "1234",
    invoiceClient: "Gong cha Ltd",
    invoiceAmount: 17040,
    lineItems: rvLineItems,
    candidateJobs: fullCandidates,
    invoiceMethod: "Whole",
    scoreClientMatchFn: scoreClientMatch_,
    normalizeTextFn: normalizeClientMatchText_,
  });
  assert.ok(fullSplit);
  assert.equal(fullSplit.isFullSplit, true);
  assert.equal(fullSplit.splitAllocations.length, 5);
  assert.equal(fullSplit.allocatedTotal, 17040);
  assert.equal(fullSplit.unmatchedLines.length, 0);

  // Disabled in Lines mode
  assert.equal(
    buildTriageSplitInvoiceRecommendation_({
      invoiceRef: "1234-1",
      invoiceClient: "Gong cha Ltd",
      invoiceAmount: 17040,
      lineItems: rvLineItems,
      candidateJobs: fullCandidates,
      invoiceMethod: "Lines",
      scoreClientMatchFn: scoreClientMatch_,
      normalizeTextFn: normalizeClientMatchText_,
    }),
    null
  );
});

test("Cat29.8: buildTriageSplitInvoiceRecommendation_ enriches structured pipelineJob metadata, skips copied pipeline jobs, and emits perLineSuggestions", () => {
  const lineItems = [
    { a: 3187.5, d: "Meta Locator RSC-3156 (November and December)", r: 0, ac: "202", an: "Sales - projects" },
    { a: 5000, d: "Support & maintenance (November and December) CRM-256", r: 0, ac: "202", an: "Sales - projects" },
    { a: 2250, d: "Storyblok Preview Workflow RSC-2698", r: 0, ac: "202", an: "Sales - projects" },
  ];

  const candidateJobs = [
    {
      parentRowNum: 176,
      jobUuid: "11111111-1111-1111-1111-111111111176",
      client: "Gong cha Ltd",
      jobName: "GC : Store locator replacement",
      projectCode: "RSC-3156",
      revenueNum: 16875,
      uninvoicedRevenue: 16875,
      nonRealSlots: [{ sheetRow: 176, slotNum: 1, amt: 4218.75, isManualPlaceholder: false }],
      firstAvailSlot: { sheetRow: 176, slotNum: 1, amt: 4218.75 },
    },
  ];

  const pipelineJobs = [
    {
      rowNum: 50,
      jobUuid: "22222222-2222-2222-2222-222222222050",
      client: "Gong cha Ltd",
      jobName: "Old copied CRM-256 job",
      projectCode: "CRM-256",
      copiedToConfirmed: "Yes",
    },
    {
      rowNum: 61,
      jobUuid: "22222222-2222-2222-2222-222222222061",
      client: "Gong cha Ltd",
      jobName: "Support & maintenance (Nov/Dec)",
      projectCode: "CRM-256",
      revenue: "5000",
      projectRetainer: "Project",
      startDate: "1-Nov-26",
      endDate: "31-Dec-26",
      copiedToConfirmed: "",
    },
  ];

  const res = buildTriageSplitInvoiceRecommendation_({
    invoiceRef: "1234",
    invoiceClient: "Gong cha Ltd",
    invoiceAmount: 10437.5,
    sentDate: "15-Dec-26",
    daysToPay: 30,
    invoiceStatus: "Sent",
    lineItems,
    candidateJobs,
    pipelineJobs,
    invoiceMethod: "Whole",
    scoreClientMatchFn: scoreClientMatch_,
    normalizeTextFn: normalizeClientMatchText_,
  });

  assert.ok(res);
  assert.equal(res.unmatchedLines.length, 2);
  assert.equal(res.unmatchedLines[0].pipelineJob?.rowNum, 61);
  assert.equal(res.unmatchedLines[0].pipelineJob?.jobUuid, "22222222-2222-2222-2222-222222222061");
  assert.equal(res.unmatchedLines[0].pipelineJob?.projectCode, "CRM-256");
  assert.equal(res.unmatchedLines[1].pipelineJob, undefined);

  assert.equal(res.perLineSuggestions.length, 3);
  assert.equal(res.perLineSuggestions[0].matchedJob?.projectCode, "RSC-3156");
  assert.equal(res.perLineSuggestions[1].matchedJob, null);
  assert.equal(res.perLineSuggestions[1].pipelineJob?.jobUuid, "22222222-2222-2222-2222-222222222061");
  assert.equal(res.perLineSuggestions[2].matchedJob, null);
  assert.equal(res.perLineSuggestions[2].pipelineJob, null);
});

test("Cat29.9: Browser-safe line helpers extract project codes safely, preserve indices, and build new job pre-fill defaults", () => {
  assert.equal(extractProjectCodeFromLineText("Support & maintenance (November and December) CRM-256"), "CRM-256");
  assert.equal(extractProjectCodeFromLineText("November 26 - PO GCG-2025-0017"), "");
  assert.equal(extractProjectCodeFromLineText("Q1 2026 PO-1234 FY-2026"), "");
  assert.equal(extractProjectCodeFromLineText("ezCater store links RSC-3546 (recharge to US)"), "RSC-3546");

  const rawLines = [
    { a: 0, d: "Header note PO GCG-2025-0017", r: 0 },
    { a: 5000, d: "Support & maintenance (November and December) CRM-256", r: 0, ac: "202", an: "Sales - projects" },
    { a: 1500, d: "ezCater store links RSC-3546 (recharge to US)", r: 1, ac: "202", an: "Sales - projects" },
    { a: 750, d: "Brand facts and llms.txt \nConsistent store counts and facts across\nGong cha's sites", r: 0, ac: "202", an: "Sales - projects" },
  ];
  const normalized = normalizeMissingInvoiceLineItems(rawLines);
  assert.equal(normalized.length, 3);
  assert.deepEqual(normalized.map((l) => l.rawIndex), [1, 2, 3]);

  const parentInv = { job: "November 26 - PO GCG-2025-0017", vatAmount: 3997.5 };
  const def1 = buildLineNewJobDefaults(normalized[0], parentInv);
  assert.equal(def1.projectCode, "CRM-256");
  assert.equal(def1.jobName, "Support & maintenance (November and December)");
  assert.equal(def1.amount, 5000);
  assert.equal(def1.detectedRechargedAmount, 0);
  assert.equal(def1.vatAmount, 1000);

  const def2 = buildLineNewJobDefaults(normalized[1], parentInv);
  assert.equal(def2.projectCode, "RSC-3546");
  assert.equal(def2.detectedRechargedAmount, 1500);

  const def3 = buildLineNewJobDefaults(normalized[2], { job: "Fallback", vatAmount: 0 });
  assert.equal(def3.projectCode, "");
  assert.equal(def3.jobName, "Brand facts and llms.txt");
  assert.equal(def3.vatAmount, 0);
});

test("Cat29.10: evaluateInvoicePlacementDateMismatch only applies retainer-month phrasing and thresholds to retainers, not same-month projects", () => {
  const sameMonthProject = {
    client: "Gong cha Ltd",
    jobName: "Short Oct Project",
    projectRetainer: "Project",
    rows: [{ rowNum: 10, startDate: "22-Oct-26", endDate: "27-Oct-26", projectRetainer: "Project" }],
  };

  // Same-month Project with invoice 49 days after end date (<= 90 days): no warning and no "retainer month" wording
  const withinWindow = evaluateInvoicePlacementDateMismatch({
    invoiceList: [{ invoiceNo: "1234", sentDate: "15-Dec-2026" }],
    job: sameMonthProject,
    isRetainer: false,
  });
  assert.equal(withinWindow, null);

  // Same-month Project with invoice > 90 days after end date: warns as a job end-date mismatch, never a retainer
  const farAfterProject = evaluateInvoicePlacementDateMismatch({
    invoiceList: [{ invoiceNo: "1234", sentDate: "15-Feb-2027" }],
    job: sameMonthProject,
    isRetainer: false,
  });
  assert.ok(farAfterProject);
  assert.equal(farAfterProject.isRetainerMonth, false);
  assert.equal(farAfterProject.requireAck, false);
  assert.ok(farAfterProject.message.includes("days after the job end date (27-Oct-26)"));
  assert.equal(/retainer/i.test(farAfterProject.message), false);

  // Variable Retainer or single-month Retainer: uses retainer-month check and phrasing
  const singleMonthRetainer = {
    client: "Gong cha Ltd",
    jobName: "Monthly Support Retainer",
    projectRetainer: "Retainer",
    isVariableRetainer: true,
    rows: [{ rowNum: 20, startDate: "1-Oct-26", endDate: "31-Oct-26", projectRetainer: "Retainer", isVariableRetainer: true }],
  };
  const retainerMismatch = evaluateInvoicePlacementDateMismatch({
    invoiceList: [{ invoiceNo: "1234", sentDate: "15-Dec-2026" }],
    job: singleMonthRetainer,
    isRetainer: true,
    isVarRetainer: true,
  });
  assert.ok(retainerMismatch);
  assert.equal(retainerMismatch.isRetainerMonth, true);
  assert.ok(retainerMismatch.message.includes("2 months after this retainer month (1-Oct-26 to 31-Oct-26)"));
});
