import test from "node:test";
import assert from "node:assert/strict";

const makeUuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const {
  buildAllocatedInvoiceRefVariants,
  matchesAllocatedInvoiceRef,
} = await import("../../utils/helpers.js");
const {
  checkRevenueMismatch_,
  checkUninvoicedRevenue_,
  detectPeriodMultiplier_,
} = await import("../../services/proactiveChecks.js");
const {
  checkRevenueMismatchFromEntities_,
  checkUninvoicedRevenueFromEntities_,
  buildCreditNoteAllocationIndex_,
  resolveEffectiveFixedRetainerChildBuckets_,
} = await import("../../services/proactiveEntityChecks.js");
const { resolveLiveInvoiceSlot_ } = await import("../../services/workspacesShared.js");
const { findAvailableSlotInGroup_ } = await import("../../services/accountingCatalogService.js");
const { resolveTargetInvoiceEntitySlot } = await import("../../services/domain/jobItemsDomainService.js");

const NOW = new Date("2026-12-22T00:00:00Z");

function makeSheetHeader() {
  const h = new Array(108).fill("");
  h[0] = "Client";
  h[1] = "Job name";
  h[32] = "Revenue";
  h[33] = "Direct costs";
  h[34] = "VAT";
  h[35] = "Project / Retainer";
  h[37] = "Start date";
  h[38] = "End date";
  return h;
}

function makeFixedRetainerParentRow(customer, jobName, monthlyRev, startStr, endStr) {
  const r = new Array(108).fill("");
  r[0] = customer;
  r[1] = jobName;
  r[32] = monthlyRev;
  r[33] = 0;
  r[34] = "Yes";
  r[35] = "Retainer";
  r[37] = startStr;
  r[38] = endStr;
  return r;
}

function makeRetainerChildRow(customer, jobName, slot1, slot2 = null, slot3 = null) {
  const r = new Array(108).fill("");
  r[0] = customer;
  r[1] = jobName;
  r[34] = "Yes";
  const putSlot = (base, s) => {
    if (!s) return;
    r[base] = s.amount;
    r[base + 1] = s.ref;
    r[base + 2] = s.sendDate;
    r[base + 3] = s.days ?? 30;
    r[base + 4] = s.status ?? "Paid";
    if (s.recharged) r[base + 5] = s.recharged;
  };
  putSlot(41, slot1);
  putSlot(48, slot2);
  putSlot(55, slot3);
  return r;
}

function buildRelationalSharedData({
  jobId = makeUuid(18801),
  customer = "Growth Society",
  jobName = "Judge Retainer",
  monthlyRev = 1350,
  startDate = "1-Nov-25",
  endDate = "31-Aug-26",
  periods = [],
  invoices = [],
  accountingInvoices = [],
  now = NOW,
}) {
  const jobRow = {
    id: jobId,
    tab_type: "confirmed",
    sheet_row_num: 480,
    sheet_child_row_count: periods.length,
    customer_name: customer,
    job_name: jobName,
    project_code: "",
    revenue: monthlyRev,
    direct_costs: 0,
    recharged_expenses: 0,
    vat_applicable: "Yes",
    job_type: "Retainer",
    start_date: startDate,
    end_date: endDate,
    no_end_date: false,
    raw_scalars: {
      "0": customer,
      "1": jobName,
      "32": monthlyRev,
      "33": 0,
      "34": "Yes",
      "35": "Retainer",
      "37": startDate,
      "38": endDate,
    },
    extra_fields: {},
  };

  const retainerPeriodsByJobId = new Map([[jobId, periods]]);
  const invoicesByJobId = new Map([[jobId, invoices]]);
  const expensesByJobId = new Map();

  return {
    now,
    postMonthEndAlertDays: 5,
    accountingInvoices,
    relationalBundle: {
      confirmedJobs: [jobRow],
      pipelineJobs: [],
      outgoingItems: [],
      invoicesByJobId,
      expensesByJobId,
      retainerPeriodsByJobId,
      seriesById: new Map(),
      bridgeByTab: { Confirmed: new Map(), Pipeline: new Map() },
      accountingInvoices,
      tenantKeyInfo: { primary_currency: "GBP" },
    },
  };
}

function buildJudgePeriodsAndInvoices({ cnRowOffset = 11, cnSlotIndex = 0, cnSendDate = "30-Apr-26", cnAcctId = makeUuid(18899) } = {}) {
  const jobId = makeUuid(18801);
  const months = [
    ["2025-11", "1-Nov-25", "1280", 1350],
    ["2025-12", "1-Dec-25", "1330", 1350],
    ["2026-01", "1-Jan-26", "1388", 1350],
    ["2026-02", "1-Feb-26", "1439", 1350],
    ["2026-03", "1-Mar-26", "1491", 1350],
    ["2026-04", "1-Apr-26", "1542", 1800],
    ["2026-05", "1-May-26", "1598", 1350],
    ["2026-06", "1-Jun-26", "1649", 1350],
    ["2026-07", "1-Jul-26", "1701", 1350],
    ["2026-08", "1-Aug-26", "1751", 1350],
  ];

  const periods = months.map(([ym], idx) => ({
    id: makeUuid(18810 + idx),
    job_id: jobId,
    period_index: idx,
    period_ym: ym,
    metadata: { sourceRowOffset: idx + 1 },
  }));

  const invoices = months.map(([ym, sendDate, ref, amt], idx) => ({
    id: makeUuid(18830 + idx),
    job_id: jobId,
    retainer_period_id: periods[idx].id,
    accounting_invoice_id: ref === "1542" ? makeUuid(18898) : null,
    row_offset: idx + 1,
    slot_index: 0,
    slot_order: idx,
    is_placeholder: false,
    amount: amt,
    invoice_ref: ref,
    send_date: sendDate,
    days_to_pay: 30,
    status: "Paid",
    of_which_recharged: 0,
    raw_cells: [amt, ref, sendDate, 30, "Paid", "", ""],
  }));

  let cnPeriodId;
  if (cnRowOffset > periods.length) {
    cnPeriodId = makeUuid(18829);
    periods.push({
      id: cnPeriodId,
      job_id: jobId,
      period_index: periods.length,
      period_ym: "2026-04",
      metadata: { sourceRowOffset: cnRowOffset },
    });
  } else {
    cnPeriodId = periods[cnRowOffset - 1].id;
  }

  invoices.push({
    id: makeUuid(18850),
    job_id: jobId,
    retainer_period_id: cnPeriodId,
    accounting_invoice_id: cnAcctId,
    row_offset: cnRowOffset,
    slot_index: cnSlotIndex,
    slot_order: 20,
    is_placeholder: false,
    amount: -450,
    invoice_ref: "CN-1595",
    send_date: cnSendDate,
    days_to_pay: 0,
    status: "Paid",
    of_which_recharged: 0,
    raw_cells: [-450, "CN-1595", cnSendDate, 0, "Paid", "", ""],
  });

  const accountingInvoices = [
    {
      id: makeUuid(18898),
      external_id: "xero-inv-1542",
      invoice_number: "INV-1542",
      contact_name: "Growth Society",
      invoice_type: "ACCREC",
      status: "PAID",
      currency_code: "GBP",
      credit_note_meta: null,
      raw_row: [],
    },
    {
      id: makeUuid(18899),
      external_id: "xero-cn-1595",
      invoice_number: "CN-1595",
      contact_name: "Growth Society",
      invoice_type: "ACCRECCREDIT",
      status: "PAID",
      currency_code: "GBP",
      credit_note_meta: {
        isCreditNote: true,
        allocatedInvoiceNumbers: ["INV-1542"],
        allocatedInvoiceIds: ["xero-inv-1542"],
        remainingCredit: 0,
      },
      raw_row: [],
    },
  ];

  return { jobId, periods, invoices, accountingInvoices };
}

function buildJudgeSheetRows({ cnPlacement = "orphan_row_11", cnSendDate = "30-Apr-26" } = {}) {
  const rows = [
    makeSheetHeader(),
    makeFixedRetainerParentRow("Growth Society", "Judge Retainer", 1350, "1-Nov-25", "31-Aug-26"),
  ];
  const months = [
    ["1-Nov-25", "1280", 1350],
    ["1-Dec-25", "1330", 1350],
    ["1-Jan-26", "1388", 1350],
    ["1-Feb-26", "1439", 1350],
    ["1-Mar-26", "1491", 1350],
    ["1-Apr-26", "1542", 1800],
    ["1-May-26", "1598", 1350],
    ["1-Jun-26", "1649", 1350],
    ["1-Jul-26", "1701", 1350],
    ["1-Aug-26", "1751", 1350],
  ];
  const cnSlot = { amount: -450, ref: "CN-1595", sendDate: cnSendDate, days: 0, status: "Paid" };
  months.forEach(([sendDate, ref, amt], idx) => {
    const s2 =
      (cnPlacement === "apr_slot_2" && idx === 5) || (cnPlacement === "may_slot_2" && idx === 6)
        ? cnSlot
        : null;
    rows.push(
      makeRetainerChildRow(
        "Growth Society",
        "Judge Retainer",
        { amount: amt, ref, sendDate, status: "Paid" },
        s2
      )
    );
  });
  if (cnPlacement === "orphan_row_11") {
    rows.push(makeRetainerChildRow("Growth Society", "Judge Retainer", cnSlot));
  }
  return rows;
}

test("Cat188.1: allocated invoice ref variant matching strips #, INV-, SI-, and leading zeros", () => {
  const variants = buildAllocatedInvoiceRefVariants(["INV-1542", "#001999", "SI_4567"]);
  assert.equal(matchesAllocatedInvoiceRef("1542", variants), true);
  assert.equal(matchesAllocatedInvoiceRef("INV-1542", variants), true);
  assert.equal(matchesAllocatedInvoiceRef("1999", variants), true);
  assert.equal(matchesAllocatedInvoiceRef("4567", variants), true);
  assert.equal(matchesAllocatedInvoiceRef("1543", variants), false);
  assert.equal(matchesAllocatedInvoiceRef("PLACE-INV-1542", variants), false);
});

test("Cat188.2: Same-row Slot 2 credit note nets out over-billing (both entity & grid checks)", async () => {
  const relData = buildJudgePeriodsAndInvoices({ cnRowOffset: 6, cnSlotIndex: 1, cnSendDate: "30-Apr-26" });
  const sharedRel = buildRelationalSharedData(relData);
  assert.equal(checkRevenueMismatchFromEntities_("Get Better", sharedRel).length, 0);
  assert.equal(checkUninvoicedRevenueFromEntities_("Get Better", sharedRel).length, 0);

  const sharedGrid = {
    now: NOW,
    postMonthEndAlertDays: 5,
    confirmedData: buildJudgeSheetRows({ cnPlacement: "apr_slot_2" }),
    accountingInvoices: relData.accountingInvoices,
  };
  assert.equal((await checkRevenueMismatch_("Get Better", "c-gb", sharedGrid)).length, 0);
  assert.equal((await checkUninvoicedRevenue_("Get Better", "c-gb", sharedGrid)).length, 0);
});

test("Cat188.3: Cross-period credit note dated in May allocated to INV-1542 clears both Apr over-billing and May shortfall", async () => {
  const relData = buildJudgePeriodsAndInvoices({ cnRowOffset: 7, cnSlotIndex: 1, cnSendDate: "5-May-26" });
  const sharedRel = buildRelationalSharedData(relData);
  assert.equal(checkRevenueMismatchFromEntities_("Get Better", sharedRel).length, 0);
  assert.equal(checkUninvoicedRevenueFromEntities_("Get Better", sharedRel).length, 0);

  const sharedGrid = {
    now: NOW,
    postMonthEndAlertDays: 5,
    confirmedData: buildJudgeSheetRows({ cnPlacement: "may_slot_2", cnSendDate: "5-May-26" }),
    accountingInvoices: relData.accountingInvoices,
  };
  assert.equal((await checkRevenueMismatch_("Get Better", "c-gb", sharedGrid)).length, 0);
  assert.equal((await checkUninvoicedRevenue_("Get Better", "c-gb", sharedGrid)).length, 0);
});

test("Cat188.4: Exact Judge Retainer repro (orphan 11th child row holding CN-1595) raises 0 revenue_mismatch and 0 Sep 2026 uninvoiced_revenue", async () => {
  const relData = buildJudgePeriodsAndInvoices({ cnRowOffset: 11, cnSlotIndex: 0, cnSendDate: "30-Apr-26" });
  const sharedRel = buildRelationalSharedData(relData);
  assert.equal(checkRevenueMismatchFromEntities_("Get Better", sharedRel).length, 0);
  assert.equal(checkUninvoicedRevenueFromEntities_("Get Better", sharedRel).length, 0);

  const sharedGrid = {
    now: NOW,
    postMonthEndAlertDays: 5,
    confirmedData: buildJudgeSheetRows({ cnPlacement: "orphan_row_11" }),
    accountingInvoices: relData.accountingInvoices,
  };
  assert.equal((await checkRevenueMismatch_("Get Better", "c-gb", sharedGrid)).length, 0);
  assert.equal((await checkUninvoicedRevenue_("Get Better", "c-gb", sharedGrid)).length, 0);
});

test("Cat188.5: Orphan credit-note-only child row past end_date WITHOUT credit_note_meta still raises 0 phantom Sep 2026 uninvoiced_revenue", async () => {
  const relData = buildJudgePeriodsAndInvoices({ cnRowOffset: 11, cnSlotIndex: 0, cnSendDate: "30-Apr-26", cnAcctId: null });
  const sharedRel = buildRelationalSharedData({ ...relData, accountingInvoices: [] });
  assert.equal(checkUninvoicedRevenueFromEntities_("Get Better", sharedRel).length, 0);

  const sharedGrid = {
    now: NOW,
    postMonthEndAlertDays: 5,
    confirmedData: buildJudgeSheetRows({ cnPlacement: "orphan_row_11" }),
    accountingInvoices: [],
  };
  assert.equal((await checkUninvoicedRevenue_("Get Better", "c-gb", sharedGrid)).length, 0);
});

test("Cat188.6: Genuine partial-credit shortfall on same period STILL raises uninvoiced_revenue for £450", async () => {
  const jobId = makeUuid(18860);
  const periods = [
    { id: makeUuid(18861), job_id: jobId, period_index: 0, period_ym: "2026-04", metadata: { sourceRowOffset: 1 } },
  ];
  const invoices = [
    {
      id: makeUuid(18862), job_id: jobId, retainer_period_id: periods[0].id,
      row_offset: 1, slot_index: 0, slot_order: 0, is_placeholder: false,
      amount: 1350, invoice_ref: "1542", send_date: "1-Apr-26", status: "Paid", of_which_recharged: 0,
      raw_cells: [1350, "1542", "1-Apr-26", 30, "Paid", "", ""],
    },
    {
      id: makeUuid(18863), job_id: jobId, retainer_period_id: periods[0].id,
      row_offset: 1, slot_index: 1, slot_order: 1, is_placeholder: false,
      amount: -450, invoice_ref: "CN-1595", send_date: "30-Apr-26", status: "Paid", of_which_recharged: 0,
      raw_cells: [-450, "CN-1595", "30-Apr-26", 0, "Paid", "", ""],
    },
  ];
  const sharedRel = buildRelationalSharedData({
    jobId, startDate: "1-Apr-26", endDate: "30-Apr-26", monthlyRev: 1350, periods, invoices,
  });
  const entityAlerts = checkUninvoicedRevenueFromEntities_("Get Better", sharedRel);
  assert.equal(entityAlerts.length, 1);
  assert.equal(entityAlerts[0].uninvoicedFee, "450.00");

  const gridRows = [
    makeSheetHeader(),
    makeFixedRetainerParentRow("Growth Society", "Judge Retainer", 1350, "1-Apr-26", "30-Apr-26"),
    makeRetainerChildRow(
      "Growth Society",
      "Judge Retainer",
      { amount: 1350, ref: "1542", sendDate: "1-Apr-26", status: "Paid" },
      { amount: -450, ref: "CN-1595", sendDate: "30-Apr-26", days: 0, status: "Paid" }
    ),
  ];
  const gridAlerts = await checkUninvoicedRevenue_("Get Better", "c-gb", { now: NOW, postMonthEndAlertDays: 5, confirmedData: gridRows });
  assert.equal(gridAlerts.length, 1);
  assert.equal(gridAlerts[0].uninvoicedFee, "450.00");
});

test("Cat188.7: detectPeriodMultiplier_ and credit-note re-attribution preserve schedule spans", () => {
  // £1,000/mo retainer with £2,000 invoice + -£1,000 CN -> 1 month (not 2)
  const oneMonthNet = makeRetainerChildRow(
    "Growth Society",
    "Ret",
    { amount: 2000, ref: "1001", sendDate: "1-Apr-26", status: "Paid" },
    { amount: -1000, ref: "CN-1001", sendDate: "15-Apr-26", days: 0, status: "Paid" }
  );
  assert.equal(detectPeriodMultiplier_(oneMonthNet, 1000), 1);

  // Quarterly £3,000 invoice 100% credited with -£3,000 CN -> falls back to positiveInvAmt => 3 months
  const qtrCredited = makeRetainerChildRow(
    "Growth Society",
    "Ret",
    { amount: 3000, ref: "1002", sendDate: "1-Apr-26", status: "Paid" },
    { amount: -3000, ref: "CN-1002", sendDate: "15-Apr-26", days: 0, status: "Paid" }
  );
  assert.equal(detectPeriodMultiplier_(qtrCredited, 1000), 3);

  // Verify resolveEffectiveFixedRetainerChildBuckets_ maps CN by allocatedInvoiceIds even if invoice number omitted
  const cnIdx = buildCreditNoteAllocationIndex_({
    accountingInvoices: [
      { id: "db-1", external_id: "x-1", invoice_number: "INV-1542", contact_name: "Growth Society", invoice_type: "ACCREC" },
      {
        id: "db-cn", external_id: "x-cn", invoice_number: "CN-1595", contact_name: "Growth Society", invoice_type: "ACCRECCREDIT",
        credit_note_meta: { isCreditNote: true, allocatedInvoiceNumbers: [], allocatedInvoiceIds: ["x-1"] },
      },
    ],
  });
  const eff = resolveEffectiveFixedRetainerChildBuckets_(
    [
      { rowOffset: 1, sheetRow: 3, invoices: [{ amountNum: 1800, invoiceRef: "1542", status: "Paid" }] },
      { rowOffset: 2, sheetRow: 4, invoices: [{ amountNum: -450, invoiceRef: "CN-1595", status: "Paid" }] },
    ],
    "Growth Society",
    cnIdx
  );
  assert.equal(eff[0].invoices.length, 2);
  assert.equal(eff[1].isCreditNoteOnlyOriginal, true);
  assert.equal(eff[1].invoices.length, 0);
});

test("Cat188.8: All 3 slot resolvers place a later-month credit note into Slot 2 of the allocated invoice's period row", async () => {
  const cachedAllRows = [
    makeSheetHeader(),
    makeFixedRetainerParentRow("Growth Society", "Judge Retainer", 1350, "1-Nov-25", "31-Aug-26"), // Row 2
    makeRetainerChildRow("Growth Society", "Judge Retainer", { amount: 1800, ref: "1542", sendDate: "1-Apr-26", status: "Paid" }), // Row 3 (Apr)
    makeRetainerChildRow("Growth Society", "Judge Retainer", { amount: 1350, ref: "1598", sendDate: "1-May-26", status: "Paid" }), // Row 4 (May)
    makeRetainerChildRow("Growth Society", "Judge Retainer", { amount: 1350, ref: "", sendDate: "28-Jun-26", status: "" }), // Row 5 (future placeholder)
  ];

  // 1. resolveLiveInvoiceSlot_
  const liveSlot = await resolveLiveInvoiceSlot_(
    null,
    "sheet-gb",
    "Confirmed",
    [2, 3, 4, 5],
    2,
    1,
    { amount: -450, invoiceNo: "CN-1595", sentDate: "5-May-26", status: "Paid", allocatedInvoiceNumbers: ["INV-1542"] },
    { preferRequestedIfValid: false, cachedAllRows, inMemoryOnly: true }
  );
  assert.equal(liveSlot.rowNum, 3, "resolveLiveInvoiceSlot_ must prefer Apr row holding 1542 over May date row");
  assert.equal(liveSlot.slotNum, 2);

  // 2. findAvailableSlotInGroup_
  const catSlot = findAvailableSlotInGroup_(
    { parentRowNum: 2, lastRowNum: 5, allRowNums: [2, 3, 4, 5], parentRow: cachedAllRows[1], allRows: cachedAllRows },
    "invoice",
    "2026-05",
    { isCreditNote: true, allocatedInvoiceNumbers: ["INV-1542"] }
  );
  assert.ok(catSlot, "findAvailableSlotInGroup_ must find empty Slot 2 on Apr row");
  assert.equal(catSlot.rowNum, 3);
  assert.equal(catSlot.slotNum, 2);

  // 3. resolveTargetInvoiceEntitySlot (both update empty slot AND insert fallback attaching to Apr period)
  const pApr = { id: makeUuid(18881), period_index: 0, period_ym: "2026-04", metadata: { sourceRowOffset: 1 } };
  const pMay = { id: makeUuid(18882), period_index: 1, period_ym: "2026-05", metadata: { sourceRowOffset: 2 } };
  const invApr = { id: makeUuid(18883), retainer_period_id: pApr.id, row_offset: 1, slot_index: 0, amount: 1800, invoice_ref: "1542", send_date: "1-Apr-26", status: "Paid" };
  const invAprEmpty = { id: makeUuid(18884), retainer_period_id: pApr.id, row_offset: 1, slot_index: 1, amount: 0, invoice_ref: "", send_date: "", status: "" };
  const invMay = { id: makeUuid(18885), retainer_period_id: pMay.id, row_offset: 2, slot_index: 0, amount: 1350, invoice_ref: "1598", send_date: "1-May-26", status: "Paid" };
  const invMayEmpty = { id: makeUuid(18886), retainer_period_id: pMay.id, row_offset: 2, slot_index: 1, amount: 0, invoice_ref: "", send_date: "", status: "" };
  const jobEnt = { job_type: "Retainer", uneven_split: "" };

  const entUpd = resolveTargetInvoiceEntitySlot({
    tabName: "Confirmed",
    job: jobEnt,
    retainerPeriods: [pApr, pMay],
    invoices: [invApr, invAprEmpty, invMay, invMayEmpty],
    incomingInvoice: { amount: -450, invoiceNo: "CN-1595", sentDate: "5-May-26", status: "Paid", allocatedInvoiceNumbers: ["INV-1542"] },
  });
  assert.equal(entUpd.action, "update");
  assert.equal(entUpd.item.id, invAprEmpty.id, "resolveTargetInvoiceEntitySlot must choose empty Slot 2 on Apr period");

  const entIns = resolveTargetInvoiceEntitySlot({
    tabName: "Confirmed",
    job: jobEnt,
    retainerPeriods: [pApr, pMay],
    invoices: [invApr, invMay],
    incomingInvoice: { amount: -450, invoiceNo: "CN-1595", sentDate: "5-May-26", status: "Paid", allocatedInvoiceNumbers: ["INV-1542"] },
  });
  assert.equal(entIns.action, "insert");
  assert.equal(entIns.retainerPeriodId, pApr.id, "insert fallback must attach credit note to Apr retainerPeriodId");
});
