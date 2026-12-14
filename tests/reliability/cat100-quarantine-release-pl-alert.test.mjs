import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture } = await import("./fixtures/format-v2-snapshots.mjs");

const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
} = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const {
  recordReleasedQuarantineCategory,
  peekReleasedQuarantineCategories,
  acknowledgeReleasedQuarantineCategories,
  clearReleasedQuarantineCategoriesForTest_,
} = await import("../../services/plQuarantineService.js");
const { computeExpenseTransactionBreakdownEdits_ } = await import("../../services/nativeOutgoingsSyncService.js");
const { syncExpenseTransactionBreakdownPureEntity } = await import("../../services/automators/pureOutgoingsAutomatorService.js");
const { parseRetroactiveOutgoingsDetail } = await import("../../utils/helpers.js");

function makeReconReadyGrid() {
  const g = Array.from({ length: 5 }, () => Array(100).fill(""));
  g[1][95] = true; // CR2 = true (month finalized)
  return g;
}

function makeBaseOutgoingsGrid({ monthHeaders = ["Nov 26"], categories = [], row300ByCol = {} } = {}) {
  const grid = Array.from({ length: 310 }, () => Array(50).fill(""));
  monthHeaders.forEach((hdr, idx) => {
    grid[0][6 + idx] = hdr;
  });
  grid[117][0] = "Overheads";
  grid[123][0] = "Other expenses";
  grid[224][0] = "Recharged expenses (forecast)";
  grid[225][0] = "Recharged expenses recovery";
  grid[226][0] = "Total other expenses";

  for (const cat of categories) {
    const r0 = cat.rowNum - 1;
    grid[r0][0] = cat.name;
    grid[r0][1] = cat.vat || "Yes";
    grid[r0][2] = "Curr";
    grid[r0][3] = "Curr";
    grid[r0][4] = cat.deliveryPct || "0%";
    grid[r0][5] = "100%";
    for (const [colOffset, val] of Object.entries(cat.valuesByOffset || {})) {
      grid[r0][6 + Number(colOffset)] = val;
    }
  }

  for (const [colOffset, txns] of Object.entries(row300ByCol)) {
    grid[299][6 + Number(colOffset)] = JSON.stringify(txns);
    grid[303][6 + Number(colOffset)] = 0;
    grid[304][6 + Number(colOffset)] = 0;
  }

  return grid;
}

test("Cat100.1: pre-populated category released from quarantine emits P&L update alert with bill attribution and zero bogus variance", async () => {
  const existingTxns = [
    {
      d: "16-Nov-26",
      c: "Office space rental - cost of sale",
      s: "Maslow Kensington (Three day passes)",
      r: "",
      n: 412,
      v: 0,
      g: 412,
      p: "16-Nov-26",
      u: false,
    },
    {
      d: "13-Nov-26",
      c: "Consulting",
      s: "Thrive (Monthly Retainer)",
      r: "",
      n: 4542.24,
      v: 0,
      g: 4542.24,
      p: "13-Nov-26",
      u: false,
    },
  ];

  const outgoingsValues = makeBaseOutgoingsGrid({
    monthHeaders: ["Nov 26"],
    categories: [
      { rowNum: 126, name: "Consulting", valuesByOffset: { 0: 4542.24 } },
      { rowNum: 151, name: "Office space rental - cost of sale", deliveryPct: "100%", valuesByOffset: { 0: 412 } },
      // Synchronously pre-populated at 1075 before breakdown sync runs
      { rowNum: 157, name: "Cost Of Goods Sold", deliveryPct: "100%", valuesByOffset: { 0: 1075 } },
    ],
    row300ByCol: { 0: existingTxns },
  });

  const plCompGrid = Array.from({ length: 240 }, () => Array(25).fill(""));
  plCompGrid[0][5] = "Nov 26";
  plCompGrid[19][5] = "Overhead";
  plCompGrid[29][4] = "Office space rental - cost of sale";
  plCompGrid[29][5] = 412;
  plCompGrid[30][4] = "Cost Of Goods Sold";
  plCompGrid[30][5] = 1075;
  plCompGrid[88][4] = "Consulting";
  plCompGrid[88][5] = 4542.24;

  const plFromAppGrid = [
    ["Description", "November 2026"],
    ["Office space rental - cost of sale", 412],
    ["Cost Of Goods Sold", 1075],
    ["Consulting", 4542.24],
  ];

  const expenseRows = [
    [
      "2026-11-16",
      "Maslow Kensington (Three day passes)",
      412,
      0,
      412,
      "",
      "330 - Office space rental - cost of sale",
      "PAID",
      "exp-1",
      "2026-11-16",
    ],
    [
      "2026-11-13",
      "Thrive (Monthly Retainer)",
      4542.24,
      0,
      4542.24,
      "",
      "412 - Consulting",
      "PAID",
      "exp-2",
      "2026-11-13",
    ],
    [
      "2026-11-10",
      "Anomalous Space Ltd (Full-day home service (9–5) and cleaning fee (10 Nov 2026) for Uncharted)",
      1075,
      215,
      1290,
      "3213",
      "310 - Cost Of Goods Sold",
      "AUTHORISED",
      "exp-3",
      "2026-11-29",
    ],
  ];

  const res = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues,
    plCompGrid,
    plFromAppGrid,
    keyInfoGrid: Array.from({ length: 60 }, () => Array(55).fill("")),
    reconTabsMap: { "2611": makeReconReadyGrid() },
    expenseRows,
    storedFingerprints: {
      "2026-11": { count: 3, netSum: 6029.24, catSig: "cost of goods sold:1:1075.00", depChecked: true, lastCheckedAt: Date.now() },
    },
    nowDate: new Date("2026-12-14T08:00:00Z"),
    allowQuarantine: true,
    releasedQuarantineCategories: [{ normName: "cost of goods sold", prePopulatedBaselineZero: true }],
  });

  assert.equal(res.success, true);
  assert.equal(res.dirtyCategoryRowNums.includes(157), false, "Already pre-populated row 157 should not be redundantly re-marked dirty");

  const updateEntries = res.autoLogEntries.filter((e) => e.summary.startsWith("P&L outgoings updated:"));
  assert.equal(updateEntries.length, 1);
  assert.equal(updateEntries[0].summary, "P&L outgoings updated: 2026-11 (+£1,075.00)");
  assert.ok(
    updateEntries[0].details.includes("Nov 2026: Automated P&L sync updated expenses for finalised month: £4,954.24 → £6,029.24 (+£1,075.00):"),
    `Unexpected header: ${updateEntries[0].details}`
  );
  assert.ok(
    updateEntries[0].details.includes("• Cost Of Goods Sold (released from quarantine): £0.00 → £1,075.00 (+£1,075.00)"),
    `Missing released bullet: ${updateEntries[0].details}`
  );
  assert.ok(
    updateEntries[0].details.includes("Added: Anomalous Space Ltd (Full-day home service (9–5) and cleaning fee (10 Nov 2026) for Uncharted) [Ref: 3213] on 10-Nov-26 (+£1,075.00)"),
    `Missing bill attribution: ${updateEntries[0].details}`
  );
  assert.equal(
    updateEntries[0].details.includes("Prior manual/forecast variance adjusted"),
    false,
    "Must not emit bogus prior manual/forecast variance line"
  );

  const parsed = parseRetroactiveOutgoingsDetail(updateEntries[0].details, updateEntries[0].summary);
  assert.equal(parsed.hasMoreDetails, true);
  assert.equal(parsed.basicLines.length, 2);
  assert.equal(parsed.basicLines[1], "• Cost Of Goods Sold (released from quarantine): £0.00 → £1,075.00 (+£1,075.00)");
});

test("Cat100.2: combines released quarantine category and another category change in the same finalized month into one seamless alert", async () => {
  const existingTxns = [
    {
      d: "16-Nov-26",
      c: "Office space rental - cost of sale",
      s: "Maslow Kensington",
      r: "",
      n: 412,
      v: 0,
      g: 412,
      p: "16-Nov-26",
      u: false,
    },
    {
      d: "13-Nov-26",
      c: "Consulting",
      s: "Thrive",
      r: "",
      n: 4542.24,
      v: 0,
      g: 4542.24,
      p: "13-Nov-26",
      u: false,
    },
  ];

  const outgoingsValues = makeBaseOutgoingsGrid({
    monthHeaders: ["Nov 26"],
    categories: [
      { rowNum: 126, name: "Consulting", valuesByOffset: { 0: 4542.24 } },
      { rowNum: 151, name: "Office space rental - cost of sale", deliveryPct: "100%", valuesByOffset: { 0: 412 } },
      { rowNum: 157, name: "Cost Of Goods Sold", deliveryPct: "100%", valuesByOffset: { 0: 1075 } },
    ],
    row300ByCol: { 0: existingTxns },
  });

  const plCompGrid = Array.from({ length: 240 }, () => Array(25).fill(""));
  plCompGrid[0][5] = "Nov 26";
  plCompGrid[19][5] = "Overhead";
  plCompGrid[29][4] = "Office space rental - cost of sale";
  plCompGrid[29][5] = 462;
  plCompGrid[30][4] = "Cost Of Goods Sold";
  plCompGrid[30][5] = 1075;
  plCompGrid[88][4] = "Consulting";
  plCompGrid[88][5] = 4542.24;

  const plFromAppGrid = [
    ["Description", "November 2026"],
    ["Office space rental - cost of sale", 462],
    ["Cost Of Goods Sold", 1075],
    ["Consulting", 4542.24],
  ];

  const expenseRows = [
    ["2026-11-16", "Maslow Kensington", 412, 0, 412, "", "330 - Office space rental - cost of sale", "PAID", "e1", "2026-11-16"],
    ["2026-11-23", "Uncommon (Day pass shared working space)", 50, 10, 60, "", "330 - Office space rental - cost of sale", "PAID", "e2", "2026-11-23"],
    ["2026-11-13", "Thrive", 4542.24, 0, 4542.24, "", "412 - Consulting", "PAID", "e3", "2026-11-13"],
    ["2026-11-10", "Anomalous Space Ltd", 1075, 215, 1290, "3213", "310 - Cost Of Goods Sold", "AUTHORISED", "e4", "2026-11-29"],
  ];

  const res = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues,
    plCompGrid,
    plFromAppGrid,
    keyInfoGrid: Array.from({ length: 60 }, () => Array(55).fill("")),
    reconTabsMap: { "2611": makeReconReadyGrid() },
    expenseRows,
    storedFingerprints: {},
    nowDate: new Date("2026-12-14T08:00:00Z"),
    allowQuarantine: true,
    releasedQuarantineCategories: [{ normName: "cost of goods sold", prePopulatedBaselineZero: true }],
  });

  assert.equal(res.success, true);
  const updateEntries = res.autoLogEntries.filter((e) => e.summary.startsWith("P&L outgoings updated:"));
  assert.equal(updateEntries.length, 1);
  assert.equal(updateEntries[0].summary, "P&L outgoings updated: 2026-11 (+£1,125.00)");
  assert.ok(updateEntries[0].details.includes("£4,954.24 → £6,079.24 (+£1,125.00):"));
  assert.ok(updateEntries[0].details.includes("• Office space rental - cost of sale: £412.00 → £462.00 (+£50.00)"));
  assert.ok(updateEntries[0].details.includes("• Cost Of Goods Sold (released from quarantine): £0.00 → £1,075.00 (+£1,075.00)"));
});

test("Cat100.3: multi-month release skips zero and unfinalized months, emits alerts for non-zero finalized months including negative credit notes", async () => {
  const outgoingsValues = makeBaseOutgoingsGrid({
    monthHeaders: ["Sep 26", "Oct 26", "Nov 26", "Dec 26"],
    categories: [
      { rowNum: 126, name: "Consulting", valuesByOffset: { 0: 100, 1: 100, 2: 100, 3: 100 } },
      { rowNum: 157, name: "Cost Of Goods Sold", deliveryPct: "100%", valuesByOffset: { 0: "", 1: 200, 2: 1075, 3: 300 } },
      { rowNum: 158, name: "Supplier Rebate", deliveryPct: "100%", valuesByOffset: { 0: "", 1: -50, 2: "", 3: "" } },
    ],
    row300ByCol: {
      0: [{ d: "10-Sep-26", c: "Consulting", s: "Retainer", r: "", n: 100, v: 0, g: 100, p: "10-Sep-26", u: false }],
      1: [{ d: "10-Oct-26", c: "Consulting", s: "Retainer", r: "", n: 100, v: 0, g: 100, p: "10-Oct-26", u: false }],
      2: [{ d: "10-Nov-26", c: "Consulting", s: "Retainer", r: "", n: 100, v: 0, g: 100, p: "10-Nov-26", u: false }],
    },
  });

  const plCompGrid = Array.from({ length: 240 }, () => Array(25).fill(""));
  plCompGrid[0][5] = "Sep 26";
  plCompGrid[0][6] = "Oct 26";
  plCompGrid[0][7] = "Nov 26";
  plCompGrid[0][8] = "Dec 26";
  plCompGrid[19][5] = "Overhead";
  plCompGrid[30][4] = "Cost Of Goods Sold";
  plCompGrid[30][5] = 0;
  plCompGrid[30][6] = 200;
  plCompGrid[30][7] = 1075;
  plCompGrid[30][8] = 300;
  plCompGrid[31][4] = "Supplier Rebate";
  plCompGrid[31][5] = 0;
  plCompGrid[31][6] = -50;
  plCompGrid[31][7] = 0;
  plCompGrid[31][8] = 0;
  plCompGrid[88][4] = "Consulting";
  plCompGrid[88][5] = 100;
  plCompGrid[88][6] = 100;
  plCompGrid[88][7] = 100;
  plCompGrid[88][8] = 100;

  const plFromAppGrid = [
    ["Description", "September 2026", "October 2026", "November 2026", "December 2026"],
    ["Cost Of Goods Sold", 0, 200, 1075, 300],
    ["Supplier Rebate", 0, -50, 0, 0],
    ["Consulting", 100, 100, 100, 100],
  ];

  const expenseRows = [
    ["2026-09-10", "Retainer", 100, 0, 100, "", "412 - Consulting", "PAID", "s1", "2026-09-10"],
    ["2026-10-10", "Retainer", 100, 0, 100, "", "412 - Consulting", "PAID", "o1", "2026-10-10"],
    ["2026-10-15", "October Event", 200, 0, 200, "R-1", "310 - Cost Of Goods Sold", "PAID", "o2", "2026-10-15"],
    ["2026-10-20", "Venue Credit Note", -50, 0, -50, "CN-1", "311 - Supplier Rebate", "PAID", "o3", "2026-10-20"],
    ["2026-11-10", "Retainer", 100, 0, 100, "", "412 - Consulting", "PAID", "n1", "2026-11-10"],
    ["2026-11-10", "Anomalous Space Ltd", 1075, 215, 1290, "3213", "310 - Cost Of Goods Sold", "AUTHORISED", "n2", "2026-11-29"],
  ];

  const res = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues,
    plCompGrid,
    plFromAppGrid,
    keyInfoGrid: Array.from({ length: 60 }, () => Array(55).fill("")),
    reconTabsMap: {
      "2609": makeReconReadyGrid(),
      "2610": makeReconReadyGrid(),
      "2611": makeReconReadyGrid(),
      // 2612 unfinalized (CR2 false)
      "2612": Array.from({ length: 5 }, () => Array(100).fill("")),
    },
    expenseRows,
    storedFingerprints: {},
    nowDate: new Date("2026-12-14T08:00:00Z"),
    allowQuarantine: true,
    releasedQuarantineCategories: [
      { normName: "cost of goods sold", prePopulatedBaselineZero: true },
      { normName: "supplier rebate", prePopulatedBaselineZero: true },
    ],
  });

  assert.equal(res.success, true);
  const updateEntries = res.autoLogEntries.filter((e) => e.summary.startsWith("P&L outgoings updated:"));
  assert.equal(updateEntries.length, 2, "Only finalized non-zero months (2026-10 and 2026-11) should alert");
  assert.equal(updateEntries[0].summary, "P&L outgoings updated: 2026-10 (+£150.00)");
  assert.ok(updateEntries[0].details.includes("• Cost Of Goods Sold (released from quarantine): £0.00 → £200.00 (+£200.00)"));
  assert.ok(updateEntries[0].details.includes("• Supplier Rebate (released from quarantine): £0.00 → -£50.00 (-£50.00)"));
  assert.equal(updateEntries[1].summary, "P&L outgoings updated: 2026-11 (+£1,075.00)");
  assert.ok(updateEntries[1].details.includes("• Cost Of Goods Sold (released from quarantine): £0.00 → £1,075.00 (+£1,075.00)"));
});

test("Cat100.4: already-existed Outgoings row (prePopulatedBaselineZero=false) preserves prior forecast delta instead of zeroing", async () => {
  const outgoingsValues = makeBaseOutgoingsGrid({
    monthHeaders: ["Nov 26"],
    categories: [{ rowNum: 155, name: "Rent", valuesByOffset: { 0: 290 } }],
  });

  const plCompGrid = Array.from({ length: 240 }, () => Array(25).fill(""));
  plCompGrid[0][5] = "Nov 26";
  plCompGrid[19][5] = "Overhead";
  plCompGrid[88][4] = "Rent";
  plCompGrid[88][5] = 86;

  const plFromAppGrid = [
    ["Description", "November 2026"],
    ["Rent", 86],
  ];

  const expenseRows = [
    ["2026-11-27", "Growth Perspective Ltd", 50, 10, 60, "INV-0090", "469 - Rent", "PAID", "r1", "2026-12-07"],
    ["2026-11-30", "Growth Perspective", 36, 7.2, 43.2, "INV-0094", "469 - Rent", "PAID", "r2", "2026-12-07"],
  ];

  const res = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues,
    plCompGrid,
    plFromAppGrid,
    keyInfoGrid: Array.from({ length: 60 }, () => Array(55).fill("")),
    reconTabsMap: { "2611": makeReconReadyGrid() },
    expenseRows,
    storedFingerprints: {},
    nowDate: new Date("2026-12-14T08:00:00Z"),
    allowQuarantine: true,
    releasedQuarantineCategories: [{ normName: "rent", prePopulatedBaselineZero: false }],
  });

  assert.equal(res.success, true);
  const updateEntries = res.autoLogEntries.filter((e) => e.summary.startsWith("P&L outgoings updated:"));
  assert.equal(updateEntries.length, 1);
  assert.equal(updateEntries[0].summary, "P&L outgoings updated: 2026-11 (-£204.00)");
  assert.ok(updateEntries[0].details.includes("• Rent (released from quarantine): £290.00 → £86.00 (-£204.00)"));
});

test("Cat100.5: end-to-end plQuarantineService + syncExpenseTransactionBreakdownPureEntity logs alert once, skips consumption on dryRun, and preserves concurrent releases", async () => {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientYmLookupsCache();

  const fixture = buildPureRelationalPhase9TenantFixture();
  const tables = JSON.parse(JSON.stringify(fixture.tables));
  tables.clients = (tables.clients || []).map((c) => ({
    ...c,
    sheet_bridge_mode: "off",
    stage3_automator_mode: "pure_entity",
    metadata: {
      ...(c.metadata || {}),
      stage1_read_mode: "pure_entity",
      stage2_write_mode: "pure_entity",
      stage3_automator_mode: "pure_entity",
      sheet_bridge_mode: "off",
    },
  }));

  tables.pulse_master_sync_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      pl_headers: ["Description", "November 2026"],
      pl_comp_meta: { seedColsAtoE: Array.from({ length: 235 }, () => ["", "", "", "", ""]) },
      master_key_info_grid: Array.from({ length: 185 }, () => Array(55).fill("")),
      script_properties: {},
    },
  ];
  tables.accounting_pl_lines = [
    {
      id: "00000000-0000-4000-8000-000001000001",
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 2,
      row_kind: "section",
      account_name: "Less Cost of Sales",
      raw_row: ["Less Cost of Sales", ""],
      monthly_amounts: {},
    },
    {
      id: "00000000-0000-4000-8000-000001000002",
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 3,
      row_kind: "line",
      account_name: "Cost Of Goods Sold",
      raw_row: ["Cost Of Goods Sold", 1075],
      monthly_amounts: { "November 2026": 1075 },
    },
  ];
  tables.accounting_direct_costs = [
    {
      id: "00000000-0000-4000-8000-000001000010",
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      txn_date: "2026-11-10",
      description: "Anomalous Space Ltd",
      net_amount: 1075,
      vat_amount: 215,
      gross_amount: 1290,
      reference: "3213",
      account_name: "310 - Cost Of Goods Sold",
      status: "AUTHORISED",
      external_id: "bill-3213",
      paid_date: "2026-11-29",
      currency_code: "GBP",
      currency_rate: 1,
      raw_row: ["2026-11-10", "Anomalous Space Ltd", 1075, 215, 1290, "3213", "310 - Cost Of Goods Sold", "AUTHORISED", "bill-3213", "2026-11-29"],
    },
  ];
  tables.pulse_outgoing_items = [
    {
      id: "00000000-0000-4000-8000-000001000020",
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "expense",
      sort_order: 157,
      sheet_row_num: 157,
      name: "Cost Of Goods Sold",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: { "22": 1075 },
      monthly_ym_amounts: { "2026-11": 1075 },
      fy_totals: {},
      raw_scalars: { "0": "Cost Of Goods Sold", "1": "Yes", "2": "Curr", "3": "Curr", "4": 1 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    },
  ];
  tables.pulse_automation_logs = [];

  const harness = resetOfflineHarness({
    supabaseSeed: tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  await clearReleasedQuarantineCategoriesForTest_(fixture.clientName);
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  const plCompGridOverride = Array.from({ length: 240 }, () => Array(25).fill(""));
  plCompGridOverride[0][5] = "Nov 26";
  plCompGridOverride[19][5] = "Overhead";
  plCompGridOverride[29][4] = "Cost Of Goods Sold";
  plCompGridOverride[29][5] = 1075;

  await recordReleasedQuarantineCategory(fixture.clientName, {
    categoryName: "310 - Cost Of Goods Sold",
    prePopulatedBaselineZero: true,
  });

  // 1. dryRun: true must NOT consume the pending marker
  const dryRes = await syncExpenseTransactionBreakdownPureEntity(ctx, {
    dryRun: true,
    skipBankAutoRecon: true,
    skipComparisonRecompute: true,
    plCompGridOverride,
    nowDate: new Date("2026-12-14T08:00:00Z"),
  });
  assert.equal(dryRes.success, true);
  assert.equal((await peekReleasedQuarantineCategories(fixture.clientName)).length, 1);

  // 2. Live commit writes alert to pulse_automation_logs and clears the pending marker
  const liveRes1 = await syncExpenseTransactionBreakdownPureEntity(ctx, {
    dryRun: false,
    skipBankAutoRecon: true,
    skipComparisonRecompute: true,
    plCompGridOverride,
    nowDate: new Date("2026-12-14T08:00:00Z"),
    fetchSingleMonthPlFnOverride: async () => null,
    injectedExpenseRows: [
      ["2026-11-10", "Anomalous Space Ltd", 1075, 215, 1290, "3213", "310 - Cost Of Goods Sold", "AUTHORISED", "bill-3213", "2026-11-29"],
    ],
  });
  assert.equal(liveRes1.success, true);
  assert.equal((await peekReleasedQuarantineCategories(fixture.clientName)).length, 0);

  const logsAfterFirst = harness.supabase.__getRows("pulse_automation_logs");
  assert.equal(logsAfterFirst.length, 1);
  assert.equal(logsAfterFirst[0].summary, "P&L outgoings updated: 2026-11 (+£1,075.00)");
  assert.ok(logsAfterFirst[0].details.includes("Cost Of Goods Sold (released from quarantine): £0.00 → £1,075.00 (+£1,075.00)"));

  // 3. Immediate second sync must emit zero duplicate alerts
  const liveRes2 = await syncExpenseTransactionBreakdownPureEntity(ctx, {
    dryRun: false,
    skipBankAutoRecon: true,
    skipComparisonRecompute: true,
    plCompGridOverride,
    nowDate: new Date("2026-12-14T08:05:00Z"),
    fetchSingleMonthPlFnOverride: async () => null,
    injectedExpenseRows: [
      ["2026-11-10", "Anomalous Space Ltd", 1075, 215, 1290, "3213", "310 - Cost Of Goods Sold", "AUTHORISED", "bill-3213", "2026-11-29"],
    ],
  });
  assert.equal(liveRes2.success, true);
  assert.equal(harness.supabase.__getRows("pulse_automation_logs").length, 1);

  // 4. Concurrent classification B arriving while A is in flight must survive acknowledging A
  await recordReleasedQuarantineCategory(fixture.clientName, {
    categoryName: "Cost Of Goods Sold",
    prePopulatedBaselineZero: true,
  });
  const peekedA = await peekReleasedQuarantineCategories(fixture.clientName);
  await recordReleasedQuarantineCategory(fixture.clientName, {
    categoryName: "Rent",
    prePopulatedBaselineZero: true,
  });
  await acknowledgeReleasedQuarantineCategories(fixture.clientName, peekedA);
  const remaining = await peekReleasedQuarantineCategories(fixture.clientName);
  assert.deepEqual(
    remaining.map((r) => r.normName),
    ["rent"]
  );
  await clearReleasedQuarantineCategoriesForTest_(fixture.clientName);
});
