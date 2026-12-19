import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

const { computeDragEdgeScrollDelta } = await import("../../utils/budgetCalcHelper.js");
const { reconstructBridgeInputsTabFromBundle } = await import(
  "../../services/sheetBridge/sheetBridgeTabReconstructor.js"
);
const { invalidateMasterEngineCache, invalidateSheetContextCache } = await import(
  "../../services/masterEngineService.js"
);
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache: invalidateMasterCoreCache } = await import("../../services/masterEngineCore.js");
const { memoryCache } = await import("../../services/cacheService.js");
const { fetchExpensesData } = await import("../../services/expensesService.js");
const {
  saveExpenseAmountDirect,
  saveExpenseBatchDirect,
  invalidateClientYmLookupsCache,
} = await import("../../services/relationalWorkspaceInputsService.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");

test("Cat56-1: computeDragEdgeScrollDelta returns signed smooth speed near top/bottom edges and 0 in deadzone", () => {
  // Center deadzone returns 0
  assert.equal(computeDragEdgeScrollDelta(450, 0, 900), 0);
  assert.equal(computeDragEdgeScrollDelta(100, 0, 900, { edgePx: 100 }), 0);
  assert.equal(computeDragEdgeScrollDelta(800, 0, 900, { edgePx: 100 }), 0);

  // Near top edge: negative scroll deltas (scroll up), faster closer to viewTop
  const topMild = computeDragEdgeScrollDelta(80, 0, 900, { edgePx: 100, minStep: 4, maxStep: 24 });
  const topStrong = computeDragEdgeScrollDelta(5, 0, 900, { edgePx: 100, minStep: 4, maxStep: 24 });
  const topClamped = computeDragEdgeScrollDelta(-50, 0, 900, { edgePx: 100, minStep: 4, maxStep: 24 });
  assert.ok(topMild < 0, "Near top edge should scroll upward (negative)");
  assert.ok(topStrong < topMild, "Closer to top edge should scroll faster");
  assert.equal(topClamped, -24, "Above viewTop clamps at -maxStep");

  // Near bottom edge: positive scroll deltas (scroll down), faster closer to viewBottom
  const botMild = computeDragEdgeScrollDelta(820, 0, 900, { edgePx: 100, minStep: 4, maxStep: 24 });
  const botStrong = computeDragEdgeScrollDelta(895, 0, 900, { edgePx: 100, minStep: 4, maxStep: 24 });
  const botClamped = computeDragEdgeScrollDelta(960, 0, 900, { edgePx: 100, minStep: 4, maxStep: 24 });
  assert.ok(botMild > 0, "Near bottom edge should scroll downward (positive)");
  assert.ok(botStrong > botMild, "Closer to bottom edge should scroll faster");
  assert.equal(botClamped, 24, "Below viewBottom clamps at +maxStep");

  // Small viewport clamps edge zone to 1/3 height so center deadzone remains 0
  assert.equal(computeDragEdgeScrollDelta(90, 0, 180, { edgePx: 100 }), 0);
  assert.ok(computeDragEdgeScrollDelta(10, 0, 180, { edgePx: 100 }) < 0);
  assert.ok(computeDragEdgeScrollDelta(170, 0, 180, { edgePx: 100 }) > 0);

  // Invalid / non-finite bounds
  assert.equal(computeDragEdgeScrollDelta(NaN, 0, 900), 0);
  assert.equal(computeDragEdgeScrollDelta(50, 500, 500), 0);
  assert.equal(computeDragEdgeScrollDelta(50, 0, 900, { edgePx: 0 }), 0);
});

test("Cat56-2: BudgetView wires window dragover rAF edge auto-scroll during expense row drag", () => {
  const src = readRel("components/BudgetView.jsx");
  assert.match(src, /computeDragEdgeScrollDelta/);
  assert.match(src, /addEventListener\(["']dragover["']/);
  assert.match(src, /addEventListener\(["']drop["']/);
  assert.match(src, /addEventListener\(["']dragend["']/);
  assert.match(src, /requestAnimationFrame/);
  assert.match(src, /cancelAnimationFrame/);
  assert.match(src, /scrollBy|scrollTop/);
});

test("Cat56-3: reconstructBridgeInputsTabFromBundle dynamically computes Outgoings FY totals and heals stale stored totals", () => {
  const mkMonthlyBand = (startCol, val) => {
    const out = {};
    for (let i = 0; i < 12; i++) out[String(startCol + i)] = val;
    return out;
  };

  const bundle = {
    rollups: {
      _outgoingsRollups: {
        rowCount: 306,
        rows: {
          "0": {
            "0": "Category",
            "6": "Jan 26",
            "21": "Jan 27",
            "36": "Jan 28",
            "19": "FY26 total",
            "34": "FY27 total",
            "49": "FY28 total",
          },
        },
      },
    },
    outgoingItems: [
      {
        // Row 135 (ANRPR scenario): 12x 1000 in FY2 with stale fy_totals { "1": 9023.91, "2": 8040, "3": 0 }
        sheet_row_num: 135,
        name: "Office expenses, repairs & maintenance",
        raw_scalars: { "0": "Office expenses, repairs & maintenance", "1": "Yes", "4": 0 },
        monthly_amounts: {
          "6": 900,
          "7": 899.58,
          ...mkMonthlyBand(21, 1000),
        },
        fy_totals: { "1": 9023.91, "2": 8040, "3": 0 },
      },
      {
        // Row 133 (Eleven scenario): months cleared to blank while stale fy_totals kept 500
        sheet_row_num: 133,
        name: "Cleared category",
        raw_scalars: { "0": "Cleared category", "1": "No", "4": 0 },
        monthly_amounts: {},
        fy_totals: { "1": 0, "2": 500, "3": 0 },
      },
      {
        // Unused blank row: empty total cells must stay blank
        sheet_row_num: 140,
        name: "",
        raw_scalars: {},
        monthly_amounts: {},
        fy_totals: {},
      },
      {
        // Row 112 (Making up CoS % setting row): preserves existing col values and is not forced to 0
        sheet_row_num: 112,
        name: "Making up CoS %",
        raw_scalars: { "0": "Making up CoS %" },
        monthly_amounts: {},
        fy_totals: { "2": "" },
      },
      {
        // European formatted matching total string (like cat6 test): preserved verbatim when numeric value matches sum
        sheet_row_num: 129,
        name: "Marketing EU",
        raw_scalars: { "0": "Marketing EU", "1": "No", "4": 0 },
        monthly_amounts: { "6": "€1.250" },
        fy_totals: { "1": "€1.250" },
      },
    ],
  };

  const { valuesGrid } = reconstructBridgeInputsTabFromBundle(bundle, "Outgoings");

  assert.equal(valuesGrid[134]?.[19], 1799.58, "FY1 row 135 total must sum live FY1 months");
  assert.equal(valuesGrid[134]?.[34], 12000, "FY2 row 135 total must equal 12,000 (not stale 8040)");
  assert.equal(valuesGrid[134]?.[49], 0, "FY3 row 135 with stale 0 total and empty months resolves cleanly to 0");

  assert.equal(valuesGrid[132]?.[34], 0, "Cleared row 133 with stale fy_totals=500 resolves to 0");
  assert.equal(valuesGrid[139]?.[34], undefined, "Blank unused row leaves total column blank");
  assert.equal(valuesGrid[111]?.[34], undefined, "Row 112 setting row is not forced to 0");
  assert.equal(valuesGrid[128]?.[19], "€1.250", "Matching pre-formatted European currency total string is preserved");
});

test("Cat56-4: Direct expense writes and pureRelationalCalcEngine persist accurate pulse_outgoing_items.fy_totals and remain idempotent", async () => {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateMasterCoreCache();
  invalidateClientYmLookupsCache();
  memoryCache.clear();

  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(56001),
    clientName: "ANRPR Totals Parity Co",
    clientSheetId: "sb-client-56001",
    masterSheetId: "sb-master-56001",
    reconSheetId: "sb-recon-56001",
    includeTabHeaders: false,
  });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.clients[0].inputs_mode = "relational";
  f.tables.clients[0].phase8_mode = "pure_relational";
  f.tables.pulse_client_tab_blueprints = [];

  const MONTHS = [
    "Jan 26", "Feb 26", "Mar 26", "Apr 26", "May 26", "Jun 26",
    "Jul 26", "Aug 26", "Sep 26", "Oct 26", "Nov 26", "Dec 26",
    "Jan 27", "Feb 27", "Mar 27", "Apr 27", "May 27", "Jun 27",
    "Jul 27", "Aug 27", "Sep 27", "Oct 27", "Nov 27", "Dec 27",
    "Jan 28", "Feb 28", "Mar 28", "Apr 28", "May 28", "Jun 28",
    "Jul 28", "Aug 28", "Sep 28", "Oct 28", "Nov 28", "Dec 28",
  ];
  const colPositions = [
    ...Array.from({ length: 12 }, (_, i) => 6 + i),
    ...Array.from({ length: 12 }, (_, i) => 21 + i),
    ...Array.from({ length: 12 }, (_, i) => 36 + i),
  ];
  const headerRow = {
    "0": "Category",
    "1": "VAT?",
    "4": "Del",
    "19": "FY26 total",
    "34": "FY27 total",
    "49": "FY28 total",
  };
  colPositions.forEach((c, idx) => {
    headerRow[String(c)] = MONTHS[idx];
  });

  f.tables.tenant_key_info[0].fy_start_date = "2026-01-01";
  f.tables.pulse_nb_to_find[0].outgoings_rollups = { rowCount: 306, rows: { "0": { ...headerRow } } };

  const outBase = f.tables.pulse_outgoing_items[0];
  const officeRowId = makeSyntheticUuid(56135);
  const fy2MonthlyAmounts = {};
  const fy2YmAmounts = {};
  for (let m = 0; m < 12; m++) {
    const col = 21 + m;
    const ym = `2027-${String(m + 1).padStart(2, "0")}`;
    fy2MonthlyAmounts[String(col)] = 1000;
    fy2YmAmounts[ym] = 1000;
  }

  f.tables.pulse_outgoing_items = [
    {
      ...outBase,
      id: officeRowId,
      section: "expense",
      sheet_row_num: 135,
      sort_order: 135,
      name: "Office expenses, repairs & maintenance",
      vat_applicable: "Yes",
      delivery_pct: 0,
      monthly_amounts: { ...fy2MonthlyAmounts },
      monthly_ym_amounts: { ...fy2YmAmounts },
      fy_totals: { "1": 0, "2": 8040, "3": 0 }, // Stale DB value matching bug report
      raw_scalars: { "0": "Office expenses, repairs & maintenance", "1": "Yes", "4": 0 },
    },
  ];

  const h = resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });

  // 1. Even BEFORE any write/recalc, fetchExpensesData returns accurate £12,000 total instead of stale £8,040
  const initialData = await fetchExpensesData("ANRPR Totals Parity Co", "sb-client-56001", false);
  const initialOffice = initialData.expenses.find((e) => e.sheetRow === 135);
  assert.ok(initialOffice, "Expected Office expenses row 135");
  assert.equal(initialOffice.fyData?.fy2?.total, "£12,000", "Read path must compute £12,000 even with stale DB fy_totals");

  // 2. saveExpenseBatchDirect updating all 12 FY2 months to £10,000 persists fy_totals["2"] = 120000
  const batchUpdates = [];
  for (let m = 0; m < 12; m++) {
    const colIdx = 21 + m;
    const ym = `2027-${String(m + 1).padStart(2, "0")}`;
    batchUpdates.push({ sheetRow: 135, colIdx, monthKey: ym, value: "10000" });
  }
  const batchRes = await saveExpenseBatchDirect({
    clientName: "ANRPR Totals Parity Co",
    clientSheetId: "sb-client-56001",
    updates: batchUpdates,
    isSysAdmin: true,
  });
  assert.equal(batchRes.handled, true);
  assert.equal(batchRes.savedValuesCount, 12);

  let rowInDb = h.supabase.__getRows("pulse_outgoing_items").find((r) => r.id === officeRowId);
  assert.equal(rowInDb?.fy_totals?.["2"], 120000, "saveExpenseBatchDirect must persist fy_totals['2'] = 120000");

  memoryCache.clear();
  const afterBatchData = await fetchExpensesData("ANRPR Totals Parity Co", "sb-client-56001", false);
  const afterBatchOffice = afterBatchData.expenses.find((e) => e.sheetRow === 135);
  assert.equal(afterBatchOffice?.fyData?.fy2?.total, "£120,000", "fetchExpensesData reflects £120,000 total after batch save");

  // 3. saveExpenseAmountDirect updating Jan 27 (col 21) to 5000 persists fy_totals["2"] = 115000
  const singleRes = await saveExpenseAmountDirect({
    clientName: "ANRPR Totals Parity Co",
    clientSheetId: "sb-client-56001",
    sheetRow: 135,
    outgoingItemUuid: officeRowId,
    monthlyAmounts: { "2027-01": 5000 },
    isSysAdmin: true,
  });
  assert.equal(singleRes.handled, true);

  rowInDb = h.supabase.__getRows("pulse_outgoing_items").find((r) => r.id === officeRowId);
  assert.equal(rowInDb?.fy_totals?.["2"], 115000, "saveExpenseAmountDirect must persist fy_totals['2'] = 115000");

  const clientId = f.tables.clients[0].id;
  // 4. Simulate corrupted stale fy_totals in DB -> recalculateClientPureRelational heals it & 2nd pass is idempotent
  const { error: corruptErr } = await h.supabase
    .from("pulse_outgoing_items")
    .update({ fy_totals: { "2": 8040 } })
    .eq("id", officeRowId);
  assert.equal(corruptErr, null);
  const pass1 = await recalculateClientPureRelational({ clientId, clientName: "ANRPR Totals Parity Co", persist: true });
  assert.equal(pass1.ok, true);
  assert.ok(pass1.counts.outgoingItemTotalsUpdated >= 1, "Pass 1 must repair stale pulse_outgoing_items.fy_totals");

  rowInDb = h.supabase.__getRows("pulse_outgoing_items").find((r) => r.id === officeRowId);
  assert.equal(rowInDb?.fy_totals?.["2"], 115000, "recalculateClientPureRelational must persist healed fy_totals['2'] = 115000");

  const pass2 = await recalculateClientPureRelational({ clientId, clientName: "ANRPR Totals Parity Co", persist: true });
  assert.equal(pass2.ok, true);
  assert.equal(pass2.counts.outgoingItemTotalsUpdated, 0, "Second pass must be 100% idempotent with 0 fy_totals diffs");
});

test("Cat56-5: Expenses totals sum live monthly allocations rather than accumulating deltas on stale cached total", () => {
  const src = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.match(src, /currentAllocs\.reduce\(\(sum,\s*v\)\s*=>\s*sum\s*\+\s*parseMoney/);
  assert.doesNotMatch(src, /parseNum\(fyEntry\.total\)\s*\+\s*delta/);
});
