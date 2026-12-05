import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

const { NativeGridTab } = await import("../../services/nativeGridWorkspace.js");
const {
  DEFAULT_STALE_PUSH_DAYS,
  parseStalePushDays,
  parseInfoAlertDetail,
} = await import("../../utils/helpers.js");
const { AUTOLOG_TYPE_PATTERNS } = await import("../../services/triageShared.js");
const { extractTypedKeyInfoFromGrids } = await import("../../services/tenantKeyInfoService.js");
const {
  evaluateAuditInvoiceGaps_,
  evaluateUpdateStaleUnsentInvoices_,
  evaluateUpdateOverdueInvoicesInConfirmed_,
  evaluatePushInvDetailsToConfirmed_,
} = await import("../../services/nativeInvoiceAutomatorService.js");
const {
  runExpenseSheetAudit_,
  evaluateUpdateStaleExpensesInConfirmed_,
  evaluateUpdateOverdueExpensesInOutgoings_,
  evaluatePushExpDetails_,
} = await import("../../services/nativeExpenseAutomatorService.js");
const {
  extractStaleAlertSlotKey_,
  calendarDaysElapsedUk_,
  selectEligibleStaleAutoLogAlerts_,
} = await import("../../services/triageSweepService.js");

function makeKeyInfoTab(clientName = "Client Cat27", primaryCurrency = "GBP") {
  const vals = Array.from({ length: 40 }, () => new Array(30).fill(""));
  vals[16][1] = primaryCurrency; // B17 primary currency (or tracker start in other contexts; B17 is primaryCurrency for invoices)
  vals[17][5] = "Start date";
  vals[27][23] = clientName; // X28
  return new NativeGridTab({ sheetRole: "master", name: "KeyInfo", valuesGrid: vals, formulasGrid: vals });
}

function makeAlertTab({ b39 = "Include", d39 = "Look for slot", f39 = 0, b47 = "Yes", b50 = "50-50", b51 = 28, b52 = 30, b105 = "100 at start", b106 = 28, h111 = "Look for slot", j111 = 0, b111 = "Include" } = {}) {
  const vals = Array.from({ length: 125 }, () => new Array(15).fill(""));
  vals[38][1] = b39;
  vals[38][3] = d39;
  vals[38][5] = f39;
  vals[46][1] = b47;
  vals[49][1] = b50;
  vals[50][1] = b51;
  vals[51][1] = b52;
  vals[104][1] = b105;
  vals[105][1] = b106;
  vals[110][1] = b111;
  vals[110][7] = h111;
  vals[110][9] = j111;
  return new NativeGridTab({ sheetRole: "master", name: "DataChgAlert", valuesGrid: vals, formulasGrid: vals });
}

function makeFullConfirmedHeaders() {
  const h = new Array(105).fill("");
  h[0] = "Client";
  h[1] = "Job name";
  h[2] = "Project code";
  h[17] = "Recharged expenses (excl VAT)";
  h[32] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  h[33] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
  h[35] = "Project / retainer";
  h[37] = "Start date";
  h[38] = "End date";
  // Invoice slots 1..3
  h[41] = "Project invoice 1 / monthly retainer (excl VAT)";
  h[42] = "Inv 1 ref";
  h[43] = "Inv 1 SEND date";
  h[44] = "Inv 1 days to pay";
  h[45] = "Inv 1 status";
  h[46] = "Inv 1 due date";
  h[47] = "Inv 1 descr.";
  h[48] = "Project invoice 2 (excl VAT)";
  h[49] = "Inv 2 ref";
  h[50] = "Inv 2 SEND date";
  h[51] = "Inv 2 days to pay";
  h[52] = "Inv 2 status";
  h[53] = "Inv 2 due date";
  h[54] = "Inv 2 descr.";
  h[55] = "Project invoice 3 (excl VAT)";
  h[56] = "Inv 3 ref";
  h[57] = "Inv 3 SEND date";
  h[58] = "Inv 3 days to pay";
  h[59] = "Inv 3 status";
  h[60] = "Inv 3 due date";
  h[61] = "Inv 3 descr.";
  // Expense slots 1..3
  h[75] = "Direct inv 1 descr.";
  h[76] = "Direct inv 1 amt";
  h[77] = "Direct inv 1 VAT?";
  h[78] = "Direct inv 1 rec date";
  h[79] = "Direct inv 1 days to pay";
  h[80] = "Direct inv 1 status";
  h[81] = "Dir inv 1 app id";
  h[82] = "Direct inv 2 descr.";
  h[83] = "Direct inv 2 amt";
  h[84] = "Direct inv 2 VAT?";
  h[85] = "Direct inv 2 rec date";
  h[86] = "Direct inv 2 days to pay";
  h[87] = "Direct inv 2 status";
  h[88] = "Dir inv 2 app id";
  h[89] = "Direct inv 3 descr.";
  h[90] = "Direct inv 3 amt";
  h[91] = "Direct inv 3 VAT?";
  h[92] = "Direct inv 3 rec date";
  h[93] = "Direct inv 3 days to pay";
  h[94] = "Direct inv 3 status";
  h[95] = "Dir inv 3 app id";
  return h;
}

function sameYmd(d, y, m0, day) {
  assert.ok(d instanceof Date, `Expected Date, got ${d}`);
  assert.equal(d.getFullYear(), y);
  assert.equal(d.getMonth(), m0);
  assert.equal(d.getDate(), day);
}

test("Cat27.1: parseStalePushDays handles defaults, Off/0 disable values, bounds, and preserves settings across grid rebuilds", () => {
  assert.equal(DEFAULT_STALE_PUSH_DAYS, 10);
  assert.equal(parseStalePushDays(undefined), 10);
  assert.equal(parseStalePushDays(null), 10);
  assert.equal(parseStalePushDays(""), 10);
  assert.equal(parseStalePushDays("10"), 10);
  assert.equal(parseStalePushDays("0"), 0);
  assert.equal(parseStalePushDays(0), 0);
  assert.equal(parseStalePushDays("Off"), 0);
  assert.equal(parseStalePushDays("disabled"), 0);
  assert.equal(parseStalePushDays("-5"), 10);
  assert.equal(parseStalePushDays("150"), 90);
  assert.equal(parseStalePushDays("14"), 14);

  const dcaGrid = Array.from({ length: 120 }, () => new Array(25).fill(""));
  const kiGrid = Array.from({ length: 40 }, () => new Array(30).fill(""));
  const extractedZero = extractTypedKeyInfoFromGrids({
    clientId: "00000000-0000-0000-0000-000000000001",
    clientName: "Test Client",
    masterKeyInfoGrid: kiGrid,
    dataChgAlertGrid: dcaGrid,
    existingTenantKeyInfo: {
      automation_config: {
        invoices: { stalePushDays: "0" },
        expenses: { stalePushDays: "14" },
      },
    },
  });
  assert.equal(extractedZero.automation_config.invoices.stalePushDays, "0");
  assert.equal(extractedZero.automation_config.expenses.stalePushDays, "14");
});

test("Cat27.2: Unified Confirmed stale unsent invoices roll to today + N, keep PLACE-INV silent, leave Gap Audit hands-off on existing Confirmed placeholders, and respect pushDays=0", () => {
  const nowDate = new Date(2026, 4, 2, 9, 0, 0); // 02-May-2026
  const keyInfoTab = makeKeyInfoTab("Client Cat27");
  const alertTab = makeAlertTab({ b50: "100 at end", b52: 30 });
  const headers = makeFullConfirmedHeaders();

  // Row 2: Manual blank-ref invoice (14-day terms, Send=01-May-26 -> Pay=15-May-26, still in May!)
  const r2 = new Array(105).fill("");
  r2[0] = "Acme Ltd"; r2[1] = "Website Build"; r2[32] = 5000; r2[35] = "Project";
  r2[37] = new Date(2026, 3, 1); r2[38] = new Date(2026, 4, 31);
  r2[41] = 5000; r2[42] = ""; r2[43] = new Date(2026, 4, 1); r2[44] = 14; r2[45] = "";

  // Row 3: Existing PLACE-INV placeholder (30-day terms, Send=01-May-26)
  const r3 = new Array(105).fill("");
  r3[0] = "Beta Co"; r3[1] = "Brand Refresh"; r3[32] = 3000; r3[35] = "Project";
  r3[37] = new Date(2026, 3, 1); r3[38] = new Date(2026, 3, 30);
  r3[41] = 3000; r3[42] = "PLACE-INV-Apr-26-1234"; r3[43] = new Date(2026, 4, 1); r3[44] = 30; r3[45] = "";

  // Row 4: Project with uninvoiced budget in past (tests Gap Audit seeding NEW placeholder at today + 10 = 12-May-26)
  const r4 = new Array(105).fill("");
  r4[0] = "Gamma Inc"; r4[1] = "Audit Project"; r4[32] = 2000; r4[35] = "Project";
  r4[37] = new Date(2026, 3, 1); r4[38] = new Date(2026, 3, 20);

  // Row 5: Retainer child row with mid-month past send date (Send=15-Apr-26, Pay=15-May-26)
  const r5 = new Array(105).fill("");
  r5[0] = "Delta PLC"; r5[1] = "Monthly SEO"; r5[35] = "Retainer";
  r5[41] = 1200; r5[42] = ""; r5[43] = new Date(2026, 3, 15); r5[44] = 30; r5[45] = "";

  const confVals = [headers, r2, r3, r4, r5];
  const confirmedTab = new NativeGridTab({ sheetRole: "client", name: "Confirmed", valuesGrid: confVals, formulasGrid: confVals });

  const confCalcsVals = [["Start month", "End month"], [new Date(2026, 3, 1), new Date(2026, 4, 1)], [new Date(2026, 3, 1), new Date(2026, 3, 1)], [new Date(2026, 3, 1), new Date(2026, 3, 1)], [new Date(2026, 3, 1), new Date(2026, 3, 1)]];
  const confCalcsTab = new NativeGridTab({ sheetRole: "client", name: "ConfCalcs", valuesGrid: confCalcsVals, formulasGrid: confCalcsVals });
  const emptyPipe = new NativeGridTab({ sheetRole: "client", name: "Pipeline", valuesGrid: [headers], formulasGrid: [headers] });
  const emptyPipeCalcs = new NativeGridTab({ sheetRole: "client", name: "PipeCalcs", valuesGrid: [["Start month", "End month"]], formulasGrid: [["Start month", "End month"]] });

  // Step 3: Gap Audit seeds Row 4 at 12-May-26, and leaves Row 3's existing PLACE-INV date (01-May-26) untouched
  const gapRes = evaluateAuditInvoiceGaps_({
    keyInfoTab,
    alertTab,
    confirmedTab,
    pipelineTab: emptyPipe,
    confCalcsTab,
    pipeCalcsTab: emptyPipeCalcs,
    nowDate,
    pushDays: 10,
  });
  assert.equal(gapRes.hasError, undefined);
  sameYmd(confirmedTab.getValue(4, 44), 2026, 4, 12); // Row 4 seeded at today + 10 = 12-May-26
  sameYmd(confirmedTab.getValue(3, 44), 2026, 4, 1);  // Row 3 untouched by Gap Audit!

  // Step 5: Stale sweep rolls Row 2, Row 3 (PLACE-INV), and Row 5 all to 12-May-26
  const staleRes = evaluateUpdateStaleUnsentInvoices_({
    keyInfoTab,
    confirmedTab,
    nowDate,
    pushDays: 10,
  });
  assert.equal(staleRes.count, 3);
  sameYmd(confirmedTab.getValue(2, 44), 2026, 4, 12);
  sameYmd(confirmedTab.getValue(3, 44), 2026, 4, 12);
  sameYmd(confirmedTab.getValue(5, 44), 2026, 4, 12);

  // Manual & retainer rows emit alerting "Stale Invoice - Row"; PLACE-INV emits silent "Auto-Placeholder Invoice"
  const stalePatterns = AUTOLOG_TYPE_PATTERNS.invoiceStaleUnsentChanges;
  const alertingLogs = staleRes.logs.filter((l) => stalePatterns.some((p) => l.includes(p)));
  const autoLogs = staleRes.logs.filter((l) => l.includes("Auto-Placeholder Invoice"));
  assert.equal(alertingLogs.length, 2);
  assert.equal(autoLogs.length, 1);
  assert.ok(autoLogs[0].includes("Beta Co"));

  // Check parseInfoAlertDetail parses comma-separated £1,200.00 and updated highlight text
  const parsed = parseInfoAlertDetail("invoiceStaleUnsentChanges", alertingLogs[1]);
  assert.equal(parsed.invoiceAmount, "£1,200.00");
  assert.equal(parsed.highlight, "Stale unsent invoice send date moved forward.");

  // 2nd-pass idempotency on same day
  const pass2 = evaluateUpdateStaleUnsentInvoices_({ keyInfoTab, confirmedTab, nowDate, pushDays: 10 });
  assert.equal(pass2.count, 0);

  // pushDays=0 disables stale sweep
  const offRow = new Array(105).fill("");
  offRow[0] = "Off Co"; offRow[1] = "Job"; offRow[41] = 100; offRow[43] = new Date(2026, 3, 1);
  const offTab = new NativeGridTab({ sheetRole: "client", name: "Confirmed", valuesGrid: [headers, offRow], formulasGrid: [headers, offRow] });
  const offRes = evaluateUpdateStaleUnsentInvoices_({ keyInfoTab, confirmedTab: offTab, nowDate, pushDays: 0 });
  assert.equal(offRes.count, 0);
});

test("Cat27.3: Overdue already-sent invoices exclude blank status, move expected pay date to today + N (DST-safe), and preserve B47 gate", () => {
  const keyInfoTab = makeKeyInfoTab("Client Cat27");
  const alertTab = makeAlertTab({ b47: "Yes", b52: 30 });
  const headers = makeFullConfirmedHeaders();

  // Test across UK BST transition (20-Mar-2026 -> +10d = 30-Mar-2026, crossing 29-Mar clock change!)
  const dstNow = new Date(2026, 2, 20, 9, 0, 0);

  // Row 2: Blank status with Send=01-Feb-26, Days=30 -> MUST NOT be extended by Step 6
  const rBlank = new Array(105).fill("");
  rBlank[0] = "Blank Co"; rBlank[1] = "Unsent"; rBlank[43] = new Date(2026, 1, 1); rBlank[44] = 30; rBlank[45] = "";

  // Row 3: Sent invoice with Send=01-Feb-26, Days=30 (expected pay 03-Mar-26 < 20-Mar-26) -> target 30-Mar-26 (57 days)
  const rSent = new Array(105).fill("");
  rSent[0] = "Sent Co"; rSent[1] = "Raised"; rSent[43] = new Date(2026, 1, 1); rSent[44] = 30; rSent[45] = "Sent";

  // Row 4: Draft invoice with Send=10-Mar-26, Days=14 (expected pay 24-Mar-26 >= 20-Mar-26) -> NOT overdue yet
  const rFuture = new Array(105).fill("");
  rFuture[0] = "Future Co"; rFuture[1] = "Not Due"; rFuture[43] = new Date(2026, 2, 10); rFuture[44] = 14; rFuture[45] = "Draft";

  // Row 5: Part-paid (balance) with missing Days -> backfilled to land on 30-Mar-26 (39 days from 19-Feb-26)
  const rPartPaid = new Array(105).fill("");
  rPartPaid[0] = "Part Co"; rPartPaid[1] = "Balance"; rPartPaid[43] = new Date(2026, 1, 19); rPartPaid[44] = ""; rPartPaid[45] = "Part-paid (balance)";

  const confVals = [headers, rBlank, rSent, rFuture, rPartPaid];
  const confirmedTab = new NativeGridTab({ sheetRole: "client", name: "Confirmed", valuesGrid: confVals, formulasGrid: confVals });

  const res = evaluateUpdateOverdueInvoicesInConfirmed_({
    alertTab,
    keyInfoTab,
    confirmedTab,
    nowDate: dstNow,
    pushDays: 10,
  });

  assert.equal(res.count, 2);
  assert.equal(confirmedTab.getValue(2, 45), 30, "Blank status must not have Days to pay extended");
  assert.equal(confirmedTab.getValue(3, 45), 57, "Sent invoice extended DST-safely from 01-Feb to 30-Mar (57 days)");
  assert.equal(confirmedTab.getValue(4, 45), 14, "Not-yet-overdue invoice left untouched");
  assert.equal(confirmedTab.getValue(5, 45), 39, "Part-paid balance missing days backfilled to 30-Mar (39 days)");

  // 2nd-pass idempotency
  const pass2 = evaluateUpdateOverdueInvoicesInConfirmed_({ alertTab, keyInfoTab, confirmedTab, nowDate: dstNow, pushDays: 10 });
  assert.equal(pass2.count, 0);

  // B47 = No disables Step 6
  const alertOff = makeAlertTab({ b47: "No" });
  const resOff = evaluateUpdateOverdueInvoicesInConfirmed_({ alertTab: alertOff, keyInfoTab, confirmedTab, nowDate: dstNow, pushDays: 10 });
  assert.equal(resOff.count, 0);
});

test("Cat27.4: Matching month-boundary grace matches manual invoice and expense slots rolled across month end even with monthTolerance=0", () => {
  const keyInfoTab = makeKeyInfoTab("Client Cat27", "GBP");
  const alertTab = makeAlertTab({ d39: "Look for slot", f39: 0, h111: "Look for slot", j111: 0 });
  const headers = makeFullConfirmedHeaders();

  const row = new Array(105).fill("");
  row[0] = "Rollover Client";
  row[1] = "May Project";
  row[32] = 1000;
  row[33] = 400;
  row[35] = "Project";
  row[37] = new Date(2026, 4, 1);
  row[38] = new Date(2026, 4, 31);
  // Manual invoice rolled 25-May-26 -> 04-Jun-26
  row[41] = 1000;
  row[42] = "";
  row[43] = new Date(2026, 5, 4);
  row[44] = 30;
  row[45] = "";
  // Manual expense rolled 25-May-26 -> 04-Jun-26
  row[75] = "Freelance Dev";
  row[76] = 400;
  row[78] = new Date(2026, 5, 4);
  row[79] = 30;
  row[80] = "";
  row[81] = "";

  const confirmedTab = new NativeGridTab({
    sheetRole: "client",
    name: "Confirmed",
    valuesGrid: [headers, row],
    formulasGrid: [headers, row],
    notesGrid: {
      "1:43": "25-May-26 09:00: Send date of stale unsent invoice changed from 25-May-26 to 04-Jun-26. Client: Rollover Client, Job: May Project",
      "1:78": "25-May-26 0900: Receive date changed from 25-May-26 to 04-Jun-26",
    },
  });

  // Build InvComp matching Xero invoice raised on 28-May-26 (monthTolerance = 0!)
  const invCompRows = Array.from({ length: 6 }, () => new Array(35).fill(""));
  // Put headers in proper columns for InvComp
  const invHeaders = new Array(35).fill("");
  invHeaders[0] = "Client"; invHeaders[1] = "Job"; invHeaders[2] = "Total excl VAT"; invHeaders[5] = "Invoice no";
  invHeaders[6] = "Sent date"; invHeaders[7] = "Due date"; invHeaders[8] = "Fully paid on"; invHeaders[9] = "Status";
  invHeaders[10] = "Currency"; invHeaders[11] = "Push?"; invHeaders[18] = "Missing invoice?";
  invCompRows[4] = invHeaders;
  const invEntry = new Array(35).fill("");
  invEntry[0] = "Rollover Client"; invEntry[1] = "May Project"; invEntry[2] = 1000; invEntry[5] = "INV-9001";
  invEntry[6] = new Date(2026, 4, 28); invEntry[9] = "Sent"; invEntry[10] = "GBP"; invEntry[11] = true; invEntry[18] = 1;
  invCompRows[5] = invEntry;

  const invRes = evaluatePushInvDetailsToConfirmed_({
    invCompTab: new NativeGridTab({ sheetRole: "master", name: "InvComp", valuesGrid: invCompRows, formulasGrid: invCompRows }),
    alertTab,
    keyInfoTab,
    confirmedTab,
    nowDate: new Date(2026, 4, 29),
  });
  assert.equal(invRes.count, 1, "Manual invoice rolled May->Jun should match May Xero invoice via stale note grace");
  assert.equal(confirmedTab.getValue(2, 43), "INV-9001");

  // Out-of-window Jan invoice should NOT match via May->Jun grace
  const confirmedTabJan = new NativeGridTab({
    sheetRole: "client",
    name: "Confirmed",
    valuesGrid: [headers, [...row]],
    formulasGrid: [headers, [...row]],
    notesGrid: {
      "1:43": "25-May-26 09:00: Send date of stale unsent invoice changed from 25-May-26 to 04-Jun-26.",
    },
  });
  const janEntry = [...invEntry];
  janEntry[5] = "INV-9002";
  janEntry[6] = new Date(2026, 0, 28);
  const invCompJan = [...invCompRows.slice(0, 5), janEntry];
  const invResJan = evaluatePushInvDetailsToConfirmed_({
    invCompTab: new NativeGridTab({ sheetRole: "master", name: "InvComp", valuesGrid: invCompJan, formulasGrid: invCompJan }),
    alertTab,
    keyInfoTab,
    confirmedTab: confirmedTabJan,
    nowDate: new Date(2026, 4, 29),
  });
  assert.equal(invResJan.count, 0, "Jan invoice must not match May->Jun stale grace window");

  // Expense matching across May->Jun rollover
  const dirSections = new Array(32).fill("");
  dirSections[0] = "App";
  dirSections[7] = "Dashboard compare";
  const dirHeaders = new Array(32).fill("");
  dirHeaders[0] = "Transaction ID"; dirHeaders[1] = "Date"; dirHeaders[2] = "Description"; dirHeaders[3] = "Amount";
  dirHeaders[4] = "VAT"; dirHeaders[5] = "Status"; dirHeaders[6] = "Date Paid";
  dirHeaders[7] = "Push?"; dirHeaders[8] = "Missing cost?";
  const dirEntry = new Array(32).fill("");
  dirEntry[0] = "BILL-801"; dirEntry[1] = new Date(2026, 4, 28); dirEntry[2] = "Freelance Dev";
  dirEntry[3] = 400; dirEntry[4] = 0; dirEntry[5] = "Authorised";
  dirEntry[7] = true; dirEntry[8] = 1;
  const dirCompRows = Array.from({ length: 6 }, () => new Array(32).fill(""));
  dirCompRows[3] = dirSections;
  dirCompRows[4] = dirHeaders;
  dirCompRows[5] = dirEntry;

  const outgoingsTab = new NativeGridTab({ sheetRole: "client", name: "Outgoings", valuesGrid: [["Vendor"], ["Contractors"], ["Total contractor cost"]], formulasGrid: [["Vendor"], ["Contractors"], ["Total contractor cost"]] });
  const expRes = evaluatePushExpDetails_({
    dirCompTab: new NativeGridTab({ sheetRole: "master", name: "DirComp", valuesGrid: dirCompRows, formulasGrid: dirCompRows }),
    alertTab,
    keyInfoTab,
    confirmedTab,
    outgoingsTab,
    nowDate: new Date(2026, 4, 29),
  });
  assert.equal(expRes.count, 1, "Manual expense rolled May->Jun should match May Xero bill via stale note grace");
  assert.equal(confirmedTab.getValue(2, 82), "BILL-801");
});

test("Cat27.5: Confirmed direct costs roll unreceived manual + PLACE-EXP to today + N (even with B47=No), keep PLACE-EXP silent, extend overdue Received days with B47=Yes, and keep Outgoings on 28th pay run", () => {
  const nowDate = new Date(2026, 4, 2, 9, 0, 0); // 02-May-2026
  const keyInfoTab = makeKeyInfoTab("Client Cat27");
  const alertOff = makeAlertTab({ b47: "No", b105: "100 at start" });
  const alertOn = makeAlertTab({ b47: "Yes", b105: "100 at start" });
  const headers = makeFullConfirmedHeaders();

  // Row 2: Manual blank-ID unreceived direct cost (Rec=01-May-26)
  const r2 = new Array(105).fill("");
  r2[0] = "Client A"; r2[1] = "Job A"; r2[33] = 500; r2[35] = "Project"; r2[37] = new Date(2026, 3, 1); r2[38] = new Date(2026, 4, 31);
  r2[75] = "Designer"; r2[76] = 500; r2[78] = new Date(2026, 4, 1); r2[79] = 30; r2[80] = ""; r2[81] = "";

  // Row 3: Existing PLACE-EXP unreceived direct cost (Rec=01-May-26)
  const r3 = new Array(105).fill("");
  r3[0] = "Client B"; r3[1] = "Job B"; r3[33] = 800; r3[35] = "Project"; r3[37] = new Date(2026, 3, 1); r3[38] = new Date(2026, 3, 30);
  r3[75] = "Placeholder Entry - Project Direct Cost"; r3[76] = 800; r3[78] = new Date(2026, 4, 1); r3[79] = 30; r3[80] = ""; r3[81] = "PLACE-EXP-May-26-9999";

  // Row 4: Already Received direct cost overdue (Rec=01-Mar-26, Days=30 -> Pay=31-Mar-26 < 02-May-26)
  const r4 = new Array(105).fill("");
  r4[0] = "Client C"; r4[1] = "Job C"; r4[33] = 600; r4[35] = "Project"; r4[37] = new Date(2026, 2, 1); r4[38] = new Date(2026, 3, 30);
  r4[75] = "Contractor"; r4[76] = 600; r4[78] = new Date(2026, 2, 1); r4[79] = 30; r4[80] = "Received"; r4[81] = "XERO-BILL-1";

  // Row 5: Unallocated project direct cost -> seeded at today + 7 (09-May-26) by runExpenseSheetAudit_
  const r5 = new Array(105).fill("");
  r5[0] = "Client D"; r5[1] = "Job D"; r5[33] = 400; r5[35] = "Project"; r5[37] = new Date(2026, 3, 1); r5[38] = new Date(2026, 3, 15);

  const confVals = [headers, r2, r3, r4, r5];
  const confirmedTab = new NativeGridTab({ sheetRole: "client", name: "Confirmed", valuesGrid: confVals, formulasGrid: confVals });
  const confCalcsVals = [["Start month", "End month"], [new Date(2026, 3, 1), new Date(2026, 4, 1)], [new Date(2026, 3, 1), new Date(2026, 3, 1)], [new Date(2026, 2, 1), new Date(2026, 3, 1)], [new Date(2026, 3, 1), new Date(2026, 3, 1)]];
  const confCalcsTab = new NativeGridTab({ sheetRole: "client", name: "ConfCalcs", valuesGrid: confCalcsVals, formulasGrid: confCalcsVals });

  // Step 4/8: Expense gap audit seeds Row 5 at 09-May-26 (pushDays=7) and leaves Row 3's existing PLACE-EXP date untouched
  runExpenseSheetAudit_({ targetTab: confirmedTab, calcsTab: confCalcsTab, alertTab: alertOff, sheetName: "Confirmed", nowDate, pushDays: 7 });
  sameYmd(confirmedTab.getValue(5, 79), 2026, 4, 9);
  sameYmd(confirmedTab.getValue(3, 79), 2026, 4, 1);

  // Step 9a with B47=No: still rolls unreceived Row 2 & Row 3 to 09-May-26, does NOT touch Received Row 4
  const expOffRes = evaluateUpdateStaleExpensesInConfirmed_({ alertTab: alertOff, keyInfoTab, confirmedTab, nowDate, pushDays: 7 });
  assert.equal(expOffRes.count, 2);
  sameYmd(confirmedTab.getValue(2, 79), 2026, 4, 9);
  sameYmd(confirmedTab.getValue(3, 79), 2026, 4, 9);
  assert.equal(confirmedTab.getValue(4, 80), 30, "Received overdue days must stay gated by B47=Yes");

  const expPatterns = AUTOLOG_TYPE_PATTERNS.expenseUnreconGaps;
  assert.equal(expOffRes.logs.filter((l) => expPatterns.some((p) => l.includes(p))).length, 1);
  assert.equal(expOffRes.logs.filter((l) => l.includes("Auto-Placeholder Expense")).length, 1);

  // Step 9a with B47=Yes: extends Received Row 4 to target 09-May-26 (69 days from 01-Mar-26)
  const expOnRes = evaluateUpdateStaleExpensesInConfirmed_({ alertTab: alertOn, keyInfoTab, confirmedTab, nowDate, pushDays: 7 });
  assert.equal(expOnRes.count, 1);
  assert.equal(confirmedTab.getValue(4, 80), 69);

  // Outgoings stays on 28th monthly pay run (e.g. on 22-May-26 > 20th cutoff -> 28-Jun-26)
  const outVals = Array.from({ length: 5 }, () => new Array(8).fill(""));
  outVals[0][6] = new Date(2026, 3, 1);
  outVals[3][0] = "Freelancer";
  outVals[3][2] = "Curr";
  outVals[3][3] = "Curr";
  outVals[3][6] = 1000;
  const outTab = new NativeGridTab({
    sheetRole: "client",
    name: "Outgoings",
    valuesGrid: outVals,
    formulasGrid: outVals,
    notesGrid: { "3:6": "{App ID: PLACE-EXP-Apr26-1}{Amt: 1000}{Status: }{Rec date: 05-Apr-26}{Pay date: 28-Apr-26}" },
  });
  const outRes = evaluateUpdateOverdueExpensesInOutgoings_({ keyInfoTab, outgoingsTab: outTab, nowDate: new Date(2026, 4, 22) });
  assert.equal(outRes.count, 1);
  assert.match(outTab.getNote(4, 7), /\{Pay date:\s*28-Jun-26\}/);
});

test("Cat27.6: Slot-level deduplication and X-day alert delay for stale unsent/unreceived alerts", () => {
  const clientName = "Client Cat27";
  const line1 = "[Confirmed] Stale Invoice - Row 48, Acme | Website (Project), Slot 1: £1,000.00, Date moved 01-May-26 -> 11-May-26";
  const line2 = "[Confirmed] Stale Invoice - Row 48, Acme | Website (Project), Slot 1: £1,000.00, Date moved 11-May-26 -> 21-May-26";
  const row49Line = "[Confirmed] Stale Invoice - Row 49, Acme | Website (Retainer), Slot 1: £1,000.00, Date moved 01-May-26 -> 11-May-26";

  // Multi-row retainer rows remain distinct slot keys
  assert.notEqual(
    extractStaleAlertSlotKey_("invoiceStaleUnsentChanges", line1),
    extractStaleAlertSlotKey_("invoiceStaleUnsentChanges", row49Line)
  );
  assert.equal(
    extractStaleAlertSlotKey_("invoiceStaleUnsentChanges", line1),
    extractStaleAlertSlotKey_("invoiceStaleUnsentChanges", line2)
  );

  // Day 0 -> Day 9 after push: suppressed
  const push1Iso = "2026-05-01T22:30:00.000Z"; // 23:30 BST on 01-May
  const day9Now = Date.parse("2026-05-10T09:00:00.000Z"); // 10:00 BST on 10-May = 9 UK calendar days
  assert.equal(calendarDaysElapsedUk_(Date.parse(push1Iso), day9Now), 9);
  const suppressed = selectEligibleStaleAutoLogAlerts_({
    clientName,
    autoLogType: "invoiceStaleUnsentChanges",
    activeEntries: [{ line: line1, ts: push1Iso }],
    delayDays: 10,
    existingMemoryRows: [],
    nowMs: day9Now,
  });
  assert.equal(suppressed.length, 0);

  // Day 10 -> 1 alert raised
  const day10Now = Date.parse("2026-05-11T07:00:00.000Z"); // 08:00 BST on 11-May = 10 UK calendar days
  const raisedDay10 = selectEligibleStaleAutoLogAlerts_({
    clientName,
    autoLogType: "invoiceStaleUnsentChanges",
    activeEntries: [{ line: line1, ts: push1Iso }],
    delayDays: 10,
    existingMemoryRows: [],
    nowMs: day10Now,
  });
  assert.equal(raisedDay10.length, 1);
  assert.equal(raisedDay10[0].summary, line1);
  assert.equal(raisedDay10[0].firstPushedAt, push1Iso);

  // Day 11 after 2nd push: deduplicated to 1 alert showing latest move, timer stays anchored on push1Iso
  const push2Iso = "2026-05-11T10:00:00.000Z";
  const raisedDay11 = selectEligibleStaleAutoLogAlerts_({
    clientName,
    autoLogType: "invoiceStaleUnsentChanges",
    activeEntries: [
      { line: line2, ts: push2Iso },
      { line: line1, ts: push1Iso },
    ],
    delayDays: 10,
    existingMemoryRows: [
      {
        clientName,
        alertType: "invoiceStaleUnsentChanges",
        fingerprintHash: raisedDay10[0]._fingerprint,
        status: "cached",
        alertSummary: line1,
        dataSnapshot: JSON.stringify({ timestamp: push1Iso, firstPushedAt: push1Iso }),
      },
    ],
    nowMs: Date.parse("2026-05-12T09:00:00.000Z"),
  });
  assert.equal(raisedDay11.length, 1);
  assert.equal(raisedDay11[0].summary, line2);
  assert.equal(raisedDay11[0].firstPushedAt, push1Iso);
  assert.equal(raisedDay11[0].pushCount, 2);

  // Handled/acknowledged on Day 10, pushed again on Day 11 -> quiet until Day 21 (10 days after push2Iso)
  const handledMem = [
    {
      clientName,
      alertType: "invoiceStaleUnsentChanges",
      fingerprintHash: raisedDay10[0]._fingerprint,
      status: "accepted",
      alertSummary: line1,
      dataSnapshot: JSON.stringify({ timestamp: push1Iso, firstPushedAt: push1Iso }),
    },
  ];
  const day15Check = selectEligibleStaleAutoLogAlerts_({
    clientName,
    autoLogType: "invoiceStaleUnsentChanges",
    activeEntries: [
      { line: line2, ts: push2Iso },
      { line: line1, ts: push1Iso },
    ],
    delayDays: 10,
    existingMemoryRows: handledMem,
    nowMs: Date.parse("2026-05-16T09:00:00.000Z"), // 5 days after push2Iso
  });
  assert.equal(day15Check.length, 1);
  assert.equal(day15Check[0].timestamp, push1Iso, "Pre-delay re-push keeps old timestamp so Case 3 stays acknowledged");

  const day21Check = selectEligibleStaleAutoLogAlerts_({
    clientName,
    autoLogType: "invoiceStaleUnsentChanges",
    activeEntries: [
      { line: line2, ts: push2Iso },
      { line: line1, ts: push1Iso },
    ],
    delayDays: 10,
    existingMemoryRows: handledMem,
    nowMs: Date.parse("2026-05-21T09:00:00.000Z"), // 10 days after push2Iso
  });
  assert.equal(day21Check.length, 1);
  assert.equal(day21Check[0].timestamp, push2Iso, "After 10 days from new push, emits newer timestamp so Case 3 revives");
  assert.equal(day21Check[0].summary, line2);

  // Legacy pre-upgrade hash migration tracking
  const legacyHashLine1 = createHash("sha256").update(`${clientName}|invoiceStaleUnsentChanges|${line1}`).digest("hex").substring(0, 16);
  const migratedCheck = selectEligibleStaleAutoLogAlerts_({
    clientName,
    autoLogType: "invoiceStaleUnsentChanges",
    activeEntries: [{ line: line2, ts: push2Iso }, { line: line1, ts: push1Iso }],
    delayDays: 10,
    existingMemoryRows: [{
      clientName,
      alertType: "invoiceStaleUnsentChanges",
      fingerprintHash: legacyHashLine1,
      status: "cached",
      alertSummary: line1,
      dataSnapshot: JSON.stringify({ timestamp: push1Iso }),
    }],
    nowMs: Date.parse("2026-05-12T09:00:00.000Z"),
  });
  assert.ok(migratedCheck[0]._matchedLegacyFingerprints.includes(legacyHashLine1));
});
