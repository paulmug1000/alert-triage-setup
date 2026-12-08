import test from "node:test";
import assert from "node:assert/strict";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const { NativeGridTab } = await import("./helpers/nativeGridWorkspace.mjs");
const {
  scoreClientMatch_,
  normalizeClientMatchText_,
  selectBestSlotCandidate_,
  findSlotWithTolerance_,
} = await import("../../services/nativeInvoiceAutomatorService.js");
const {
  evaluatePushInvDetailsToConfirmed_,
  evaluateAuditInvoiceGaps_,
  runOverflowInvoiceRematchLoop_,
} = await import("./helpers/legacyGridAutomatorEvaluators.mjs");
const {
  buildBaseRawMasterTabsFromBundle,
  buildMasterComparisonSeedGridsFromBundle,
} = await import("../../services/relationalMasterService.js");
const {
  evaluateRelationalInvDomain,
  serializeInvTab_,
} = await import("../../services/relationalComparisonEngine.js");

const EPOCH_MS = Date.UTC(1899, 11, 30);
function toSerial(y, m1, d) {
  return Math.round((Date.UTC(y, m1 - 1, d) - EPOCH_MS) / 86400000);
}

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
  return h;
}

function buildHeaderMap(headers) {
  const map = Object.create(null);
  headers.forEach((h, idx) => {
    if (h) map[String(h).trim().replace(/\s+/g, " ")] = idx;
  });
  return map;
}

function makeKeyInfoGrid(clientName = "Eleven", primaryCurrency = "GBP") {
  const vals = Array.from({ length: 40 }, () => new Array(30).fill(""));
  vals[1][1] = toSerial(2025, 4, 1); // B2 tracker start
  vals[3][16] = "Xero"; // Q4 accounting system
  vals[16][1] = primaryCurrency; // B17
  vals[17][5] = "Start date"; // F18
  vals[27][23] = clientName; // X28
  return vals;
}

function makeAlertGrid({
  b32 = 12,
  b33 = 12,
  b39 = "Include",
  d39 = "Look for slot",
  f39 = 2,
  h39 = "Yes",
  b46 = "Yes",
  b47 = "Yes",
  b50 = "50-25-25",
  b51 = 28,
  b52 = 30,
} = {}) {
  const vals = Array.from({ length: 65 }, () => new Array(15).fill(""));
  vals[31][1] = b32;
  vals[32][1] = b33;
  vals[38][1] = b39;
  vals[38][3] = d39;
  vals[38][5] = f39;
  vals[38][7] = h39;
  vals[39] = ["Client mismatch", "Include"];
  vals[40] = ["Inv amt mismatch?", "Include"];
  vals[41] = ["Sent date mismatch?", "Include"];
  vals[42] = ["Duplicate inv no ?", "Ignore"];
  vals[43] = ["Fully paid on mismatch?", "Include"];
  vals[44] = ["Status mismatch?", "Include"];
  vals[45][1] = b46;
  vals[46][1] = b47;
  vals[49][1] = b50;
  vals[50][1] = b51;
  vals[51][1] = b52;
  return vals;
}

function makeConfRow({
  client,
  jobName,
  projectCode = "",
  revenue = 0,
  startDate = "",
  endDate = "",
  vat = "Yes",
  slot1 = null,
  slot2 = null,
  slot3 = null,
}) {
  const r = new Array(105).fill("");
  r[0] = client;
  r[1] = jobName;
  r[2] = projectCode;
  r[17] = 0;
  r[32] = revenue;
  r[33] = 0;
  r[34] = vat;
  r[35] = "Project";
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

function syncConfCalcsFromConfirmed(confirmedTab) {
  const confRows = confirmedTab.getValues();
  const rows = [];
  const header = new Array(200).fill("");
  header[0] = "Client";
  header[1] = "Job name";
  header[146] = "Start Month";
  header[147] = "End Month";
  rows.push(header);

  for (let r = 1; r < confRows.length; r++) {
    const src = confRows[r] || [];
    const out = new Array(200).fill("");
    out[0] = src[0] ?? "";
    out[1] = src[1] ?? "";
    if (!out[0] && !out[1]) {
      rows.push(out);
      continue;
    }
    const startVal = src[37];
    const endVal = src[38];
    out[146] = startVal instanceof Date ? new Date(startVal.getFullYear(), startVal.getMonth(), 1) : startVal || "";
    out[147] = endVal instanceof Date ? new Date(endVal.getFullYear(), endVal.getMonth(), 1) : endVal || "";

    const vatYes = String(src[34] || "").trim().toLowerCase() !== "no";
    const copySlot = (amtCol, refCol, dateCol, daysCol, statusCol, grossCol, vatCol, payDateCol) => {
      const amt = Number(src[amtCol]);
      const hasAmt = Number.isFinite(amt) && amt !== 0;
      out[amtCol] = hasAmt ? amt : "";
      out[refCol] = src[refCol] ?? "";
      const sd = src[dateCol];
      const sdSerial = sd instanceof Date ? toSerial(sd.getFullYear(), sd.getMonth() + 1, sd.getDate()) : sd || "";
      out[dateCol] = sdSerial;
      out[statusCol] = src[statusCol] ?? "";
      const days = Number(src[daysCol]) || 30;
      out[payDateCol] = typeof sdSerial === "number" ? sdSerial + days : "";
      const vatAmt = hasAmt && vatYes ? Math.round(amt * 0.2 * 100) / 100 : 0;
      out[vatCol] = hasAmt ? vatAmt : "";
      out[grossCol] = hasAmt ? Math.round((amt + vatAmt) * 100) / 100 : "";
    };
    copySlot(41, 42, 43, 44, 45, 173, 186, 174);
    copySlot(48, 49, 50, 51, 52, 177, 189, 178);
    copySlot(55, 56, 57, 58, 59, 181, 192, 182);
    rows.push(out);
  }
  return new NativeGridTab({
    sheetRole: "client",
    name: "ConfCalcs",
    valuesGrid: rows,
    formulasGrid: rows.map((r) => [...r]),
  });
}

test("Cat28.1: scoreClientMatch_ true positives and true negatives across legal/stem/typo cases", () => {
  const twoFlints = scoreClientMatch_("Two Flints Brewing Ltd", "Two Flints Brewery");
  assert.ok(twoFlints.score >= 80, `Expected score >= 80, got ${twoFlints.score}`);
  assert.equal(twoFlints.tier, "exact_plus_stem");
  assert.equal(twoFlints.isExact, false);

  const normExact = scoreClientMatch_("FWG Sales Ltd", "FWG Sales Limited");
  assert.equal(normExact.tier, "norm_exact");
  assert.equal(normExact.isExact, true);
  assert.ok(normExact.score >= 95);

  const compactExact = scoreClientMatch_("Gong cha Ltd", "Gongcha");
  assert.equal(compactExact.tier, "compact_exact");
  assert.equal(compactExact.isExact, true);

  const greenPeople = scoreClientMatch_("The Green People Company Limited", "Green People");
  assert.equal(greenPeople.tier, "norm_exact");
  assert.equal(greenPeople.isExact, true);

  const normSub = scoreClientMatch_("Colin Edge / Recruitment Guru", "The Recruitment Guru");
  assert.equal(normSub.tier, "norm_substring");
  assert.ok(normSub.score >= 80);

  const stGeorge = scoreClientMatch_("St George's University of London", "City St. George's, University of London");
  assert.equal(stGeorge.tier, "norm_substring");
  assert.ok(stGeorge.score >= 80);

  const typo = scoreClientMatch_("Brght Sparks", "Bright Sparks");
  assert.equal(typo.tier, "high_dice");
  assert.ok(typo.score >= 68);

  const firstWord = scoreClientMatch_("Acme Solutions", "Acme Digital");
  assert.equal(firstWord.tier, "first_word");
  assert.equal(firstWord.score, 60);

  assert.equal(normalizeClientMatchText_("The Two Flints Brewing Co"), "two flints brewing");

  // True negatives that must remain 0
  const negatives = [
    ["London Community Foundation", "Community Foundation Ireland"],
    ["Two Flints Brewing Ltd", "Two Dogs Brewing Ltd"],
    ["Big Fish Ltd", "Big Dog Ltd"],
    ["Red Bull", "Red Hat"],
    ["May 2025 revenue", "May 2026 revenue"],
  ];
  for (const [a, b] of negatives) {
    const res = scoreClientMatch_(a, b);
    assert.equal(res.score, 0, `Expected 0 for "${a}" vs "${b}", got ${res.score} (${res.tier})`);
  }
});

test("Cat28.2: findSlotWithTolerance_ ranks best match and blocks ambiguous cross-client fuzzy placements", () => {
  const headers = makeFullConfirmedHeaders();
  const headerMap = buildHeaderMap(headers);

  // 1) Exact match on Row 3 beats fuzzy match on Row 2
  const rowsRank = [
    headers,
    makeConfRow({
      client: "Bright Digital Ltd",
      jobName: "SEO Sprint",
      revenue: 5000,
      startDate: new Date(2026, 4, 1),
      endDate: new Date(2026, 4, 31),
      slot1: { amt: 5000, ref: "PLACE-INV-May-26-1111", sendDate: new Date(2026, 4, 15) },
    }),
    makeConfRow({
      client: "Bright Sparks Ltd",
      jobName: "Design Sprint",
      revenue: 5000,
      startDate: new Date(2026, 4, 1),
      endDate: new Date(2026, 4, 31),
      slot1: { amt: 5000, ref: "PLACE-INV-May-26-2222", sendDate: new Date(2026, 4, 15) },
    }),
  ];
  const invExactOverFuzzy = {
    client: "Bright Sparks",
    job: "Design",
    totalExclVat: 5000,
    invoiceNo: "INV-101",
    sentDate: new Date(2026, 4, 20),
    currency: "GBP",
  };
  const m1 = findSlotWithTolerance_(invExactOverFuzzy, rowsRank, headerMap, 2, "Yes", "GBP");
  assert.deepEqual(m1, { row: 3, invSection: 1, matchType: "Full" });

  // 2) Two distinct clients with ambiguous fuzzy match -> blocked (null)
  const rowsAmbig = [
    headers,
    makeConfRow({
      client: "North Star Media",
      jobName: "Campaign",
      projectCode: "NSM-01",
      revenue: 5000,
      startDate: new Date(2026, 4, 1),
      endDate: new Date(2026, 4, 31),
      slot1: { amt: 5000, ref: "PLACE-INV-May-26-3333", sendDate: new Date(2026, 4, 15) },
    }),
    makeConfRow({
      client: "North Star Events",
      jobName: "Conference",
      projectCode: "NSE-09",
      revenue: 5000,
      startDate: new Date(2026, 4, 1),
      endDate: new Date(2026, 4, 31),
      slot1: { amt: 5000, ref: "PLACE-INV-May-26-4444", sendDate: new Date(2026, 4, 15) },
    }),
  ];
  const invAmbig = {
    client: "North Star",
    job: "Invoice 1",
    totalExclVat: 5000,
    invoiceNo: "INV-201",
    sentDate: new Date(2026, 4, 20),
    currency: "GBP",
  };
  assert.equal(findSlotWithTolerance_(invAmbig, rowsAmbig, headerMap, 2, "Yes", "GBP"), null);

  // 3) Same ambiguous clients, but invoice references Project code "NSM-01" -> jobHintBonus breaks tie safely
  const invHinted = { ...invAmbig, job: "NSM-01 Deposit" };
  const m3 = findSlotWithTolerance_(invHinted, rowsAmbig, headerMap, 2, "Yes", "GBP");
  assert.deepEqual(m3, { row: 2, invSection: 1, matchType: "Full" });

  // 4) Exact client match vs fuzzy competitor -> exact client wins cleanly
  const rowsExactVsFuzzy = [
    headers,
    makeConfRow({
      client: "Acme Digital",
      jobName: "Retainer",
      revenue: 5000,
      startDate: new Date(2026, 4, 1),
      endDate: new Date(2026, 4, 31),
      slot1: { amt: 5000, ref: "PLACE-INV-May-26-5555", sendDate: new Date(2026, 4, 15) },
    }),
    makeConfRow({
      client: "Acme",
      jobName: "Website",
      revenue: 5000,
      startDate: new Date(2026, 4, 1),
      endDate: new Date(2026, 4, 31),
      slot1: { amt: 5000, ref: "PLACE-INV-May-26-6666", sendDate: new Date(2026, 4, 15) },
    }),
  ];
  const invExact = {
    client: "Acme",
    job: "Website",
    totalExclVat: 5000,
    invoiceNo: "INV-301",
    sentDate: new Date(2026, 4, 20),
    currency: "GBP",
  };
  assert.deepEqual(findSlotWithTolerance_(invExact, rowsExactVsFuzzy, headerMap, 2, "Yes", "GBP"), {
    row: 3,
    invSection: 1,
    matchType: "Full",
  });

  // 5) Multiple open jobs for the SAME client -> not ambiguous across clients
  const rowsSameClient = [
    headers,
    makeConfRow({
      client: "Two Flints Brewery",
      jobName: "Phase 1",
      revenue: 4687.5,
      startDate: new Date(2026, 11, 1),
      endDate: new Date(2027, 1, 28),
      slot1: { amt: 4687.5, ref: "PLACE-INV-Dec-26-1001", sendDate: new Date(2026, 11, 10) },
    }),
    makeConfRow({
      client: "Two Flints Brewery",
      jobName: "Phase 2",
      revenue: 4687.5,
      startDate: new Date(2026, 11, 1),
      endDate: new Date(2027, 1, 28),
      slot1: { amt: 4687.5, ref: "PLACE-INV-Dec-26-1002", sendDate: new Date(2026, 11, 10) },
    }),
  ];
  const invSameClient = {
    client: "Two Flints Brewing Ltd",
    job: "Phase 1",
    totalExclVat: 4687.5,
    invoiceNo: "1688",
    sentDate: new Date(2026, 11, 7),
    currency: "GBP",
  };
  assert.deepEqual(findSlotWithTolerance_(invSameClient, rowsSameClient, headerMap, 2, "Yes", "GBP"), {
    row: 2,
    invSection: 1,
    matchType: "Full",
  });

  // Direct unit check on selectBestSlotCandidate_ empty input
  assert.equal(selectBestSlotCandidate_([]), null);
});

test("Cat28.3: Two Flints 4-invoice project places 3 in Pass 1, creates overflow row in Step 7b, and places 4th in same-run overflow re-match", async () => {
  const headers = makeFullConfirmedHeaders();
  const jobRow = makeConfRow({
    client: "Two Flints Brewery",
    jobName: "Web Deisgn, Development",
    projectCode: "1AMNPWPAUB3",
    revenue: 18750,
    startDate: new Date(2027, 0, 11),
    endDate: new Date(2027, 4, 10),
    vat: "Yes",
    slot1: { amt: 9375, ref: "PLACE-INV-Jan-27-7781", sendDate: new Date(2027, 0, 1), days: 30 },
    slot2: { amt: 4687.5, ref: "PLACE-INV-Mar-27-1458", sendDate: new Date(2027, 2, 17), days: 30 },
    slot3: { amt: 4687.5, ref: "PLACE-INV-May-27-8960", sendDate: new Date(2027, 4, 31), days: 30 },
  });

  // Pad trailing blank rows for Confirmed sheet moveRows overflow handling
  const confGrid = [headers, jobRow, ...Array.from({ length: 10 }, () => new Array(105).fill(""))];
  const confirmedTab = new NativeGridTab({
    sheetRole: "client",
    name: "Confirmed",
    valuesGrid: confGrid,
    formulasGrid: confGrid.map((r) => [...r]),
    maxRows: 12,
    maxCols: 105,
  });

  const keyInfoGrid = makeKeyInfoGrid("Eleven", "GBP");
  const alertGrid = makeAlertGrid();
  const keyInfoTab = new NativeGridTab({ sheetRole: "master", name: "KeyInfo", valuesGrid: keyInfoGrid, isRemote: false });
  const alertTab = new NativeGridTab({ sheetRole: "master", name: "DataChgAlert", valuesGrid: alertGrid, isRemote: false });

  const invHeaders = [
    "ContactName", "Reference", "", "", "", "InvoiceNumber", "Date", "DueDate", "AmountDue", "AmountPaid", "Type",
    "CurrencyCode", "CurrencyRate", "", "FullyPaidOnDate", "Status", "SentToContact", "Total", "SubTotal", "TotalTax",
  ];
  const invAppHeader1 = [
    "ContactName", "Reference", "", "", "", "InvoiceNumber", "Date", "DueDate", "", "", "Type",
    "CurrencyCode", "CurrencyRate", "", "FullyPaidOnDate", "Status", "SentToContact", "Total", "SubTotal", "TotalTax",
  ];
  const invAppHeader2 = new Array(85).fill("");
  invAppHeader2[72] = "Client";
  invAppHeader2[73] = "Job";
  invAppHeader2[74] = "Total incl VAT";
  invAppHeader2[75] = "Total excl VAT";
  invAppHeader2[76] = "VAT included";
  invAppHeader2[77] = "Invoice no";
  invAppHeader2[78] = "Sent date";
  invAppHeader2[79] = "Due date";
  invAppHeader2[80] = "Fully paid on";
  invAppHeader2[81] = "Status";
  invAppHeader2[82] = "Type";
  invAppHeader2[83] = "Currency";

  const dashRow1 = new Array(90).fill("");
  dashRow1[76] = "Client";
  dashRow1[77] = "Job";
  dashRow1[78] = "Total incl VAT";
  dashRow1[79] = "Total excl VAT";
  dashRow1[80] = "VAT included";
  dashRow1[81] = "Invoice no";
  dashRow1[82] = "Sent date";
  dashRow1[83] = "Fully paid on";
  dashRow1[84] = "Status";
  dashRow1[85] = "Seq";

  const invCompHeader4 = new Array(56).fill("");
  invCompHeader4[0] = "Client";
  invCompHeader4[1] = "Job";
  invCompHeader4[2] = "Total incl VAT";
  invCompHeader4[3] = "Total excl VAT";
  invCompHeader4[4] = "VAT included";
  invCompHeader4[5] = "Invoice no";
  invCompHeader4[6] = "Sent date";
  invCompHeader4[7] = "Due date";
  invCompHeader4[8] = "Fully paid on";
  invCompHeader4[9] = "Status";
  invCompHeader4[10] = "Currency";
  invCompHeader4[12] = "Invoice no";
  invCompHeader4[13] = "Client";
  invCompHeader4[14] = "Total incl VAT";
  invCompHeader4[15] = "Sent date";
  invCompHeader4[16] = "Fully paid on";
  invCompHeader4[17] = "Status";
  invCompHeader4[18] = "Missing invoice?";
  invCompHeader4[19] = "Client mismatch";
  invCompHeader4[20] = "Inv amt mismatch?";
  invCompHeader4[21] = "Sent date mismatch?";
  invCompHeader4[22] = "Duplicate inv no ?";
  invCompHeader4[23] = "Fully paid on mismatch?";
  invCompHeader4[24] = "Status mismatch?";
  invCompHeader4[25] = "Push?";
  invCompHeader4[45] = "Client";
  invCompHeader4[46] = "Job";
  invCompHeader4[47] = "Total incl VAT";
  invCompHeader4[48] = "Total excl VAT";
  invCompHeader4[49] = "VAT included";
  invCompHeader4[50] = "Invoice no";
  invCompHeader4[51] = "Sent date";
  invCompHeader4[52] = "Fully paid on";
  invCompHeader4[53] = "Status";
  invCompHeader4[54] = "Seq";

  const makeXeroInv = (invNo, ref, sentSerial, dueSerial) => ({
    record_kind: "invoice",
    raw_row: [
      "Two Flints Brewing Ltd",
      ref,
      "", "", "",
      invNo,
      sentSerial,
      dueSerial,
      5625,
      0,
      "ACCREC",
      "GBP",
      1,
      "",
      "",
      "AUTHORISED",
      false,
      5625,
      4687.5,
      937.5,
    ],
  });

  const masterBundle = {
    config: {
      inv_headers: invHeaders,
      master_key_info_grid: keyInfoGrid,
      data_chg_alert_grid: alertGrid,
      inv_app_list_meta: {
        headerRows: [["", "", "", "", "", "Right4"], invAppHeader1, invAppHeader2],
        rowCount: 3,
        dashHeaderRows: [[], dashRow1],
        dashRowCount: 2,
        extraCells: [],
      },
      inv_comp_controls: {
        headerRows: [[], ["All", "Sent date", "", "", true], [], [], invCompHeader4],
        rowCount: 5,
      },
    },
    accountingInvoices: [
      makeXeroInv("INV-1688", "TF-001", toSerial(2026, 12, 7), toSerial(2026, 12, 21)),
      makeXeroInv("INV-1689", "TF-002", toSerial(2027, 1, 11), toSerial(2027, 1, 25)),
      makeXeroInv("INV-1690", "TF-003", toSerial(2027, 2, 15), toSerial(2027, 3, 1)),
      makeXeroInv("INV-1691", "TF-004", toSerial(2027, 3, 15), toSerial(2027, 3, 29)),
    ],
  };

  const clientTabs = {
    Confirmed: confirmedTab,
    ConfCalcs: syncConfCalcsFromConfirmed(confirmedTab),
  };

  const rawTabs = buildBaseRawMasterTabsFromBundle(masterBundle);
  const seedTabs = buildMasterComparisonSeedGridsFromBundle(masterBundle);
  const invCompGrid = seedTabs.InvComp.map((r) => [...r]);
  invCompGrid[1][0] = 12;
  invCompGrid[1][4] = true;
  const invRes = evaluateRelationalInvDomain({
    clientId: masterBundle.config.client_id,
    clientName: masterBundle.config.client_name,
    masterBundle,
    confCalcsGrid: clientTabs.ConfCalcs.valuesGrid,
    keyInfoGrid,
    invAppListSeed: seedTabs.InvAppList || [],
    invDashListSeed: seedTabs.InvDashList || [],
    invCompSeed: invCompGrid,
  });
  const grids = {
    InvAppList: serializeInvTab_(invRes, "InvAppList", seedTabs),
    InvDashList: serializeInvTab_(invRes, "InvDashList", seedTabs),
    InvComp: serializeInvTab_(invRes, "InvComp", { ...seedTabs, InvComp: invCompGrid }),
  };

  // Tick all 4 missing invoices as Step 4 does
  const invCompTab = new NativeGridTab({ sheetRole: "master", name: "InvComp", valuesGrid: grids.InvComp, isRemote: false });
  for (let r = 5; r < grids.InvComp.length; r++) {
    if (grids.InvComp[r]?.[18] === 1) invCompTab.setCell(r + 1, 26, true, { recordRemote: false });
  }

  // Step 4: Pass 1 places 3 invoices on Row 2 and updates Client to "Two Flints Brewing Ltd"
  const pushRes = evaluatePushInvDetailsToConfirmed_({
    invCompTab,
    alertTab,
    keyInfoTab,
    confirmedTab,
    nowDate: new Date(2026, 11, 5),
  });
  assert.equal(pushRes.count, 3);
  assert.deepEqual(pushRes.processedInvoices.sort(), ["1688", "1689", "1690"]);
  assert.equal(confirmedTab.getValue(2, 1), "Two Flints Brewing Ltd");

  // Step 7b: Post-match gap audit creates overflow Row 3 with £4,687.50 placeholder
  clientTabs.ConfCalcs = syncConfCalcsFromConfirmed(confirmedTab);
  const gapRes = evaluateAuditInvoiceGaps_({
    keyInfoTab,
    alertTab,
    confirmedTab,
    pipelineTab: null,
    confCalcsTab: clientTabs.ConfCalcs,
    pipeCalcsTab: null,
    nowDate: new Date(2026, 11, 5),
  });
  assert.equal(gapRes.confirmedOverflowRowsCreated, 1);
  assert.equal(confirmedTab.getValue(3, 1), "Two Flints Brewing Ltd");
  assert.equal(confirmedTab.getValue(3, 42), 4687.5);
  assert.match(String(confirmedTab.getValue(3, 43)), /^PLACE-INV-/);

  // Guard checks before running overflow re-match
  const noopZero = await runOverflowInvoiceRematchLoop_({
    ctx: { clientName: "Eleven" },
    masterBundle,
    clientTabs,
    alertTab,
    keyInfoTab,
    invFromAppGrid: rawTabs.InvFromApp,
    invAppListGrid: grids.InvAppList,
    initialOverflowRows: 0,
    refreshConfCalcs: () => {
      clientTabs.ConfCalcs = syncConfCalcsFromConfirmed(confirmedTab);
    },
  });
  assert.equal(noopZero.matchedCount, 0);
  assert.equal(noopZero.passesRun, 0);

  const nonSlotAlert = new NativeGridTab({
    sheetRole: "master",
    name: "DataChgAlert",
    valuesGrid: makeAlertGrid({ d39: "None" }),
    isRemote: false,
  });
  const noopMode = await runOverflowInvoiceRematchLoop_({
    ctx: { clientName: "Eleven" },
    masterBundle,
    clientTabs,
    alertTab: nonSlotAlert,
    keyInfoTab,
    invFromAppGrid: rawTabs.InvFromApp,
    invAppListGrid: grids.InvAppList,
    initialOverflowRows: 1,
    refreshConfCalcs: () => {
      clientTabs.ConfCalcs = syncConfCalcsFromConfirmed(confirmedTab);
    },
  });
  assert.equal(noopMode.matchedCount, 0);
  assert.equal(noopMode.passesRun, 0);

  // Step 7c: Same-run overflow re-match places the 4th invoice (#1691) onto Row 3 Slot 1
  const overflowRes = await runOverflowInvoiceRematchLoop_({
    ctx: { clientName: "Eleven" },
    masterBundle,
    clientTabs,
    alertTab,
    keyInfoTab,
    invFromAppGrid: rawTabs.InvFromApp,
    invAppListGrid: grids.InvAppList,
    nowDate: new Date(2026, 11, 5),
    initialOverflowRows: gapRes.confirmedOverflowRowsCreated,
    maxPasses: 3,
    refreshConfCalcs: () => {
      clientTabs.ConfCalcs = syncConfCalcsFromConfirmed(confirmedTab);
    },
  });
  assert.equal(overflowRes.hasError, false, `Unexpected overflow error: ${overflowRes.error}`);
  assert.equal(overflowRes.passesRun, 1);
  assert.equal(overflowRes.matchedCount, 1);
  assert.deepEqual(overflowRes.processedInvoices, ["1691"]);
  assert.equal(confirmedTab.getValue(3, 43), "1691");
  assert.equal(confirmedTab.getValue(3, 42), 4687.5);
  assert.equal(confirmedTab.getValue(3, 50), "");
});
