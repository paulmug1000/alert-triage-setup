import test from "node:test";
import assert from "node:assert/strict";

const {
  DEFAULT_STALE_ROLL_GRACE_DAYS,
} = await import("../../utils/helpers.js");
const {
  findSlotWithTolerance_,
  checkStaleNoteDateGrace_,
} = await import("../../services/nativeInvoiceAutomatorService.js");
const {
  checkExpenseStaleNoteDateGrace_,
} = await import("../../services/nativeExpenseAutomatorService.js");
const {
  updateStaleUnsentInvoicesOnRepo_,
} = await import("../../services/automators/pureInvoiceAutomatorService.js");
const {
  runPureRollForwardStaleConfirmedExpensesDirect,
} = await import("../../services/automators/pureExpenseAutomatorService.js");
const {
  extractJobInvoiceOriginalSendDate,
  buildJobInvoiceOriginalSendPatch,
} = await import("../../services/invoiceTimingSchemaStatus.js");
const {
  extractJobExpenseOriginalReceivedDate,
  buildJobExpenseOriginalReceivedPatch,
} = await import("../../services/apTimingAndAllocationsSchemaStatus.js");
const {
  checkRetainerInvoicesFromEntities_,
} = await import("../../services/proactiveEntityChecks.js");
const {
  packTabJobsToVirtualLayout,
} = await import("../../services/phase8BridgeLayoutService.js");

function makeConfirmedHeaders() {
  const headers = new Array(62).fill("");
  headers[0] = "Client";
  headers[1] = "Job name";
  headers[2] = "Project code";
  headers[3] = "Date confirmed";
  headers[4] = "Lead source";
  headers[5] = "VAT?";
  headers[6] = "Project / retainer";
  headers[7] = "Start date";
  headers[8] = "End date";
  headers[9] = "No end date";
  headers[10] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  headers[11] = "Direct costs (excl VAT)";
  headers[12] = "Recharged expenses (excl VAT)";
  headers[30] = "Uneven split";
  headers[33] = "Direct costs";
  for (let s = 1; s <= 3; s++) {
    const base = 41 + (s - 1) * 7;
    headers[base] = s === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${s} (excl VAT)`;
    headers[base + 1] = `Inv ${s} ref`;
    headers[base + 2] = `Inv ${s} SEND date`;
    headers[base + 3] = `Inv ${s} days to pay`;
    headers[base + 4] = `Inv ${s} status`;
    headers[base + 5] = `Inv ${s} of which recharged (excl VAT)`;
    headers[base + 6] = `Inv ${s} cost month`;
  }
  const map = {};
  headers.forEach((h, i) => {
    if (h) map[h] = i;
  });
  return { headers, headerMap: map };
}

function makeMockAutomatorRepo({ confirmedJobs = [], invoicesByJob = {}, expensesByJob = {} } = {}) {
  const invMap = new Map(Object.entries(invoicesByJob).map(([k, v]) => [k, [...v]]));
  const expMap = new Map(Object.entries(expensesByJob).map(([k, v]) => [k, [...v]]));
  const dirtyTabs = new Set();
  const upsertedInvs = [];
  const upsertedExps = [];
  return {
    clientId: "cli-test",
    clientName: "Test Client",
    tenantKeyInfo: { automation_config: { invoices: { stalePushDays: 10 }, expenses: { stalePushDays: 10 } } },
    confirmedJobs,
    pipelineJobs: [],
    dirtyTabs,
    upsertedInvs,
    upsertedExps,
    getInvoicesForJob: (jobId) => invMap.get(jobId) || [],
    getExpensesForJob: (jobId) => expMap.get(jobId) || [],
    getPeriodsForJob: () => [],
    syncInvoiceRawCells: () => {},
    syncExpenseRawCells: () => {},
    upsertInvoice: (inv) => upsertedInvs.push(inv),
    upsertExpense: (exp) => upsertedExps.push(exp),
    markJobTabDirty: (tab) => dirtyTabs.add(tab),
  };
}

test("Cat264.1: findSlotWithTolerance_ blocks leapfrogging overridden uninvoiced Dec 26 into Jan 27, but allows Jan 27 when Dec 26 is invoiced or invoice is in Jan 27", () => {
  const { headers, headerMap } = makeConfirmedHeaders();

  const makeRow = () => new Array(62).fill("");
  const parent = makeRow();
  parent[0] = "Yondr | Editorial";
  parent[1] = "Editorial work";
  parent[5] = "Yes";
  parent[6] = "Retainer";
  parent[7] = new Date(2026, 1, 1);
  parent[8] = new Date(2050, 11, 31);
  parent[10] = 4170;

  const nov = makeRow();
  nov[0] = "Yondr | Editorial";
  nov[1] = "Editorial work";
  nov[41] = 3246;
  nov[42] = "T305879586";
  nov[43] = new Date(2026, 10, 30);
  nov[45] = "Paid";

  const decUnsent = makeRow();
  decUnsent[0] = "Yondr | Editorial";
  decUnsent[1] = "Editorial work";
  decUnsent[41] = 2140; // manual override != £4,170
  decUnsent[42] = "";
  decUnsent[43] = new Date(2027, 0, 8); // rolled from 28-Dec-26

  const janForecast = makeRow();
  janForecast[0] = "Yondr | Editorial";
  janForecast[1] = "Editorial work";
  janForecast[41] = 4170;
  janForecast[42] = "";
  janForecast[43] = new Date(2027, 0, 31);

  const periodYmsByRow1 = { 3: "2026-11", 4: "2026-12", 5: "2027-01" };
  const origSendByRow1 = { 4: "2026-12-28" };
  const tabAdapter = {
    getNote: () => "",
    getPeriodYm: (r1) => periodYmsByRow1[r1] || "",
    getOriginalSendDate: (r1) => origSendByRow1[r1] || "",
  };

  const decInvoice = {
    client: "Yondr | Editorial",
    job: "Retained service Dec",
    totalExclVat: 4195.88,
    sentDate: new Date(2026, 11, 29),
    invoiceNo: "T305879590",
    currency: "GBP",
  };

  // Dec 26 uninvoiced override (£2,140) -> Dec invoice (£4,195.88, 29-Dec-26) MUST NOT leapfrog into Jan 27
  const blocked = findSlotWithTolerance_(
    decInvoice,
    [headers, parent, nov, decUnsent, janForecast],
    headerMap,
    2,
    "Yes",
    "GBP",
    tabAdapter
  );
  assert.equal(blocked, null, "Must not leapfrog uninvoiced Dec 26 override into Jan 27");

  // Jan 27 invoice (28-Jan-27) still matches Jan 27 even when Dec 26 is uninvoiced? No — sourceYm (2027-01) > firstYm (2026-12) and >= candYm (2027-01)
  const janInvoice = {
    client: "Yondr | Editorial",
    job: "Retained service Jan",
    totalExclVat: 4170,
    sentDate: new Date(2027, 0, 28),
    invoiceNo: "T305879595",
    currency: "GBP",
  };
  const allowedJan = findSlotWithTolerance_(
    janInvoice,
    [headers, parent, nov, decUnsent, janForecast],
    headerMap,
    1,
    "Yes",
    "GBP",
    tabAdapter
  );
  assert.ok(allowedJan, "Jan 27 invoice should match Jan 27 forecast");
  assert.equal(allowedJan.row, 5);

  // When Dec 26 IS invoiced, a matching invoice dated in Dec 26 can still match Jan 27 within tolerance
  const decInvoiced = [...decUnsent];
  decInvoiced[42] = "T305879590";
  decInvoiced[45] = "Sent";
  const matchedWhenDecDone = findSlotWithTolerance_(
    { ...decInvoice, invoiceNo: "T305879599" },
    [headers, parent, nov, decInvoiced, janForecast],
    headerMap,
    1,
    "Yes",
    "GBP",
    tabAdapter
  );
  assert.ok(matchedWhenDecDone, "Jan 27 matches when Dec 26 is already invoiced");
  assert.equal(matchedWhenDecDone.row, 5);
});

test("Cat264.2: 5-day stale roll grace period and original scheduled date capture/clear for invoices and expenses", async () => {
  assert.equal(DEFAULT_STALE_ROLL_GRACE_DAYS, 5);

  // Invoice 1-4 days overdue -> NOT rolled
  const invEarly = {
    id: "inv-early",
    job_id: "job-1",
    amount: 1000,
    invoice_ref: "",
    send_date: "26-Dec-26",
    days_to_pay: 30,
    status: "",
    field_notes: {},
    cell_notes: {},
  };
  const repoEarly = makeMockAutomatorRepo({
    confirmedJobs: [{ id: "job-1", customer_name: "Acme", job_name: "Retainer" }],
    invoicesByJob: { "job-1": [invEarly] },
  });
  const resEarly = updateStaleUnsentInvoicesOnRepo_(repoEarly, {
    nowDate: new Date(2026, 11, 30, 9, 0, 0), // 4 days overdue
    pushDays: 10,
  });
  assert.equal(resEarly.count, 0, "4-day overdue invoice must stay unrolled");
  assert.equal(invEarly.send_date, "26-Dec-26");

  // Invoice 5 days overdue -> ROLLED, records original_send_date + _sendTiming
  const invDay5 = {
    id: "inv-day5",
    job_id: "job-1",
    amount: 1000,
    invoice_ref: "",
    send_date: "25-Dec-26",
    days_to_pay: 30,
    status: "",
    field_notes: {},
    cell_notes: {},
  };
  const repoDay5 = makeMockAutomatorRepo({
    confirmedJobs: [{ id: "job-1", customer_name: "Acme", job_name: "Retainer" }],
    invoicesByJob: { "job-1": [invDay5] },
  });
  const resDay5 = updateStaleUnsentInvoicesOnRepo_(repoDay5, {
    nowDate: new Date(2026, 11, 30, 9, 0, 0), // 5 days overdue
    pushDays: 10,
  });
  assert.equal(resDay5.count, 1, "5-day overdue invoice should roll");
  assert.equal(invDay5.original_send_date, "2026-12-25");
  assert.equal(invDay5.field_notes._sendTiming.originalSendDate, "2026-12-25");
  assert.equal(extractJobInvoiceOriginalSendDate(invDay5), "2026-12-25");

  // Subsequent roll preserves original_send_date (2026-12-25, NOT the intermediate rolled date)
  const resSecondRoll = updateStaleUnsentInvoicesOnRepo_(repoDay5, {
    nowDate: new Date(2027, 0, 20, 9, 0, 0),
    pushDays: 10,
  });
  assert.equal(resSecondRoll.count, 1);
  assert.equal(invDay5.original_send_date, "2026-12-25");
  assert.equal(extractJobInvoiceOriginalSendDate(invDay5), "2026-12-25");

  // Pre-migration vs post-migration patch helpers
  const prePatch = buildJobInvoiceOriginalSendPatch("2026-12-25", { typedReady: false, existingFieldNotes: { a: "1" } });
  assert.equal(prePatch.original_send_date, undefined);
  assert.deepEqual(prePatch.field_notes._sendTiming, { originalSendDate: "2026-12-25" });
  const postClearPatch = buildJobInvoiceOriginalSendPatch("", { typedReady: true, existingFieldNotes: prePatch.field_notes });
  assert.equal(postClearPatch.original_send_date, "");
  assert.equal(postClearPatch.field_notes._sendTiming, undefined);

  // Expense 4 days overdue -> NOT rolled; 5 days overdue -> ROLLED with original_received_date
  const expEarly = {
    id: "exp-early",
    job_id: "job-1",
    amount: 500,
    external_app_id: "PLACE-EXP-1",
    received_date: "26-Dec-26",
    days_to_pay: 30,
    status: "",
    field_notes: {},
    cell_notes: {},
  };
  const expDay5 = {
    id: "exp-day5",
    job_id: "job-1",
    amount: 500,
    external_app_id: "PLACE-EXP-2",
    received_date: "25-Dec-26",
    days_to_pay: 30,
    status: "",
    field_notes: {},
    cell_notes: {},
  };
  const expRepo = makeMockAutomatorRepo({
    confirmedJobs: [{ id: "job-1", customer_name: "Acme", job_name: "Retainer" }],
    expensesByJob: { "job-1": [expEarly, expDay5] },
  });
  const expRes = await runPureRollForwardStaleConfirmedExpensesDirect(
    { clientId: "cli-test", clientName: "Test Client" },
    { dryRun: true, nowDate: new Date(2026, 11, 30, 9, 0, 0), repoOverride: expRepo }
  );
  assert.equal(expRes.count, 1, "Only 5-day overdue forecast expense should roll");
  assert.equal(expEarly.received_date, "26-Dec-26");
  assert.equal(expDay5.original_received_date, "2026-12-25");
  assert.equal(extractJobExpenseOriginalReceivedDate(expDay5), "2026-12-25");
  const expPrePatch = buildJobExpenseOriginalReceivedPatch("2026-12-25", { typedReady: false });
  assert.deepEqual(expPrePatch.field_notes._receiveTiming, { originalReceivedDate: "2026-12-25" });
});

test("Cat264.3: checkStaleNoteDateGrace_ and checkExpenseStaleNoteDateGrace_ prioritize structured original date over stale text notes", () => {
  const pollutedNote = "[26-Dec 14:30] Send date of stale unsent invoice changed from 26-May-26 to 5-Jan-27 (214d overdue)";
  const invSlotDate = new Date(2027, 2, 30); // Mar 2027
  const may2026Src = new Date(2026, 4, 28); // May 2026

  // Legacy fallback (no structured date): regex matches polluted note
  assert.equal(checkStaleNoteDateGrace_(may2026Src, invSlotDate, pollutedNote, 0, ""), true);
  // Structured original date present (Mar 2027): ignores polluted text note!
  assert.equal(checkStaleNoteDateGrace_(may2026Src, invSlotDate, pollutedNote, 0, "2027-03-30"), false);

  const pollutedExpNote = "26-Dec-26 1430: Receive date changed from 26-May-26 to 05-Jan-27";
  assert.equal(checkExpenseStaleNoteDateGrace_(may2026Src, invSlotDate, pollutedExpNote, 0, ""), true);
  assert.equal(checkExpenseStaleNoteDateGrace_(may2026Src, invSlotDate, pollutedExpNote, 0, "2027-03-30"), false);
});

test("Cat264.4: checkRetainerInvoicesFromEntities_ keeps lastInvoiceDate < expectedByDate and notes later misplaced period invoice", async () => {
  const jobId = "job-ed-1";
  const bundle = {
    confirmedJobs: [
      {
        id: jobId,
        tab_type: "confirmed",
        customer_name: "Yondr | Editorial",
        job_name: "Editorial work",
        job_type: "Retainer",
        revenue: 4170,
        start_date: "1-Feb-26",
        end_date: "31-Dec-2050",
        no_end_date: true,
        sheet_row_num: 40,
        sheet_child_row_count: 3,
      },
    ],
    pipelineJobs: [],
    retainerPeriodsByJobId: new Map([
      [
        jobId,
        [
          { id: "p-nov", job_id: jobId, period_index: 0, period_ym: "2026-11", revenue: 3246, metadata: { sourceRowOffset: 1 } },
          { id: "p-dec", job_id: jobId, period_index: 1, period_ym: "2026-12", revenue: 2140, is_manual_override: true, metadata: { sourceRowOffset: 2, revenueOverridden: true } },
          { id: "p-jan", job_id: jobId, period_index: 2, period_ym: "2027-01", revenue: 4170, metadata: { sourceRowOffset: 3 } },
        ],
      ],
    ]),
    invoicesByJobId: new Map([
      [
        jobId,
        [
          { id: "i-nov", job_id: jobId, row_offset: 1, slot_index: 0, invoice_ref: "T305879586", amount: 3246, send_date: "30-Nov-26", status: "Paid" },
          { id: "i-dec", job_id: jobId, row_offset: 2, slot_index: 0, invoice_ref: "", amount: 2140, send_date: "8-Jan-27", original_send_date: "2026-12-28", status: "" },
          { id: "i-jan", job_id: jobId, row_offset: 3, slot_index: 0, invoice_ref: "T305879590", amount: 4195.88, send_date: "29-Dec-26", status: "Sent" },
        ],
      ],
    ]),
    expensesByJobId: new Map([[jobId, []]]),
    seriesById: new Map(),
    invCompCandidateRows: [],
  };

  const alerts = await checkRetainerInvoicesFromEntities_("Incredibble", {
    relationalBundle: bundle,
    now: new Date(2026, 11, 30, 12, 0, 0),
  });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].expectedByDate, "28-Dec-26");
  assert.equal(alerts[0].lastInvoiceDate, "30-Nov-26", "Must exclude later misplaced 29-Dec-26 invoice from lastInvoiceDate");
  assert.ok(alerts[0].detail.includes("T305879590"), "Should warn that T305879590 is attached to a later period");
});

test("Cat264.5: packTabJobsToVirtualLayout sorts fixed/unified retainer invPlacements and expPlacements by row_offset ascending regardless of UUID insertion order", () => {
  const jobId = "job-order-1";
  const job = {
    id: jobId,
    tab_type: "confirmed",
    job_type: "Retainer",
    sort_order: 1,
    customer_name: "Yondr",
    job_name: "Editorial work",
  };
  const periods = [
    { id: "p-0", period_index: 0, period_ym: "2026-11" },
    { id: "p-1", period_index: 1, period_ym: "2026-12" },
    { id: "p-2", period_index: 2, period_ym: "2027-01" },
  ];
  // Intentionally scrambled insertion order (Jan, Nov, Dec)
  const invoices = [
    { id: "aaa", job_id: jobId, retainer_period_id: "p-2", row_offset: 3, slot_index: 0, slot_order: 0 },
    { id: "bbb", job_id: jobId, retainer_period_id: "p-0", row_offset: 1, slot_index: 0, slot_order: 2 },
    { id: "ccc", job_id: jobId, retainer_period_id: "p-1", row_offset: 2, slot_index: 0, slot_order: 1 },
  ];
  const expenses = [
    { id: "e-aaa", job_id: jobId, retainer_period_id: "p-2", row_offset: 3, slot_index: 0, slot_order: 0 },
    { id: "e-bbb", job_id: jobId, retainer_period_id: "p-0", row_offset: 1, slot_index: 0, slot_order: 2 },
    { id: "e-ccc", job_id: jobId, retainer_period_id: "p-1", row_offset: 2, slot_index: 0, slot_order: 1 },
  ];

  const placements = packTabJobsToVirtualLayout({
    jobs: [job],
    invoicesByJobId: new Map([[jobId, invoices]]),
    expensesByJobId: new Map([[jobId, expenses]]),
    retainerPeriodsByJobId: new Map([[jobId, periods]]),
    seriesById: new Map(),
    honorPinnedBridgeLayout: false,
  });

  assert.equal(placements.length, 1);
  assert.deepEqual(
    placements[0].invPlacements.map((p) => p.rowOffset),
    [1, 2, 3],
    "invPlacements must be sorted ascending by rowOffset"
  );
  assert.deepEqual(
    placements[0].expPlacements.map((p) => p.rowOffset),
    [1, 2, 3],
    "expPlacements must be sorted ascending by rowOffset"
  );
});
