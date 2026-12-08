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
  extractQuarantinedPLCategoriesWithAmounts,
  mergePlUpdatesIntoPlFromAppGrid,
  detectPLSectionForAccount,
  matchJournalTransactionsForCategory_,
} = await import("../../services/plQuarantineService.js");
const {
  computeOutgoingsPLRowValues_,
} = await import("../../services/proactiveChecks.js");
const {
  computeExpenseTransactionBreakdownEdits_,
  computePushOutgoingsGridEdits_,
} = await import("../../services/nativeOutgoingsSyncService.js");
const { syncExpenseTransactionBreakdownPureEntity } = await import("../../services/automators/pureOutgoingsAutomatorService.js");
const { getSupabaseAdmin } = await import("../../services/supabaseClient.js");

function makeExcelSerial(year, month1, day) {
  const utc = Date.UTC(year, month1 - 1, day);
  return Math.round(utc / 86400000 + 25569);
}

test("Cat39.1: extractQuarantinedPLCategoriesWithAmounts parses headers, matches codes, detects sections, sorts, and strips coordinates", () => {
  const plCompGrid = Array.from({ length: 235 }, () => Array(10).fill(""));
  plCompGrid[179][1] = "Extra Ignore";
  plCompGrid[180][1] = "#N/A";
  plCompGrid[181][1] = "AI Tools";
  plCompGrid[182][1] = "410 - Software";
  plCompGrid[183][1] = "Other expenses";
  plCompGrid[184][1] = "ai tools"; // duplicate normalized name should be deduped
  plCompGrid[185][1] = "Dormant Account";

  const augSerial = makeExcelSerial(2026, 8, 1);
  const plFromAppGrid = [
    ["Description", augSerial, "Sep 26", "October 2026", "2026-11"],
    ["Cost of sales", "", "", "", ""],
    ["429 - AI Tools", 120, 0, 450.5, 0],
    ["Operating expenses", "", "", "", ""],
    ["410 - Software", 0, 299.99, 0, 0],
    ["Other expenses", 0, 0, "(50.00)", 0],
    ["Total Operating Expenses", 120, 299.99, 400.5, 0],
  ];

  const items = extractQuarantinedPLCategoriesWithAmounts({
    plCompGrid,
    plFromAppGrid,
    targetMonthKey: "2026-10",
    clientName: "Acme Ltd",
  });

  assert.equal(items.length, 4, "Skips Extra Ignore / #N/A and deduplicates normalized names");

  // Sorting: target-month non-zero sorted by |targetMonthAmount| desc first
  assert.equal(items[0].cleanName, "AI Tools");
  assert.equal(items[0].targetMonthAmount, 450.5);
  assert.equal(items[0].hasTargetMonthAmount, true);
  assert.equal(items[0].plSectionType, "Cost of sales (Direct costs)");
  assert.equal(items[0].suggestedClassification, "delivery_expense");
  assert.equal(items[0].totalHeldAmount, 570.5);
  assert.deepEqual(
    items[0].monthlyAmounts.map((m) => [m.monthKey, m.amount]),
    [
      ["2026-10", 450.5],
      ["2026-08", 120],
    ]
  );

  // "Other expenses" has -50 in target month and must default to non_delivery_expense
  assert.equal(items[1].cleanName, "Other expenses");
  assert.equal(items[1].targetMonthAmount, -50);
  assert.equal(items[1].hasTargetMonthAmount, true);
  assert.equal(items[1].suggestedClassification, "non_delivery_expense");

  // Next: non-zero in other month ("Software" in Sep 26)
  assert.equal(items[2].cleanName, "Software");
  assert.equal(items[2].hasTargetMonthAmount, false);
  assert.equal(items[2].targetMonthAmount, 0);
  assert.equal(items[2].plSectionType, "Operating expenses (Overheads)");
  assert.equal(items[2].suggestedClassification, "non_delivery_expense");
  assert.equal(items[2].totalHeldAmount, 299.99);

  // Last: zero across all months
  assert.equal(items[3].cleanName, "Dormant Account");
  assert.equal(items[3].hasTargetMonthAmount, false);
  assert.equal(items[3].monthlyAmounts.length, 0);

  // Rule 13: no spreadsheet coordinates leaked
  for (const item of items) {
    assert.equal(Object.prototype.hasOwnProperty.call(item, "quarantineRow"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(item, "sheetRow"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(item, "colLetter"), false);
  }
});

test("Cat39.2: mergePlUpdatesIntoPlFromAppGrid adds new month columns and rows without mutating input grid", () => {
  const original = [
    ["Description", "September 2026"],
    ["600 - Office", 100],
  ];
  const merged = mergePlUpdatesIntoPlFromAppGrid(original, [
    {
      monthKey: "2026-10",
      targetYear: 2026,
      targetMonth: 9,
      freshPl: {
        categories: new Map([
          ["office", { originalTitle: "600 - Office", amount: 150 }],
          ["brand new saas", { originalTitle: "712 - Brand New SaaS", amount: 890 }],
        ]),
      },
    },
  ]);

  assert.equal(original[0].length, 2, "Original header must not be mutated");
  assert.equal(original.length, 2, "Original rows must not be mutated");
  assert.equal(merged[0].length, 3);
  assert.equal(merged[1][2], 150);
  assert.equal(merged[2][0], "712 - Brand New SaaS");
  assert.equal(merged[2][2], 890);
});

test("Cat39.3: computeExpenseTransactionBreakdownEdits_ quarantines brand-new category discovered in single-month live P&L fetch on the same run", async () => {
  const outgoingsValues = Array.from({ length: 310 }, () => Array(50).fill(""));
  outgoingsValues[0][6] = "Oct 26";
  outgoingsValues[117][0] = "Other expenses";
  outgoingsValues[124][0] = "Other expenses";
  outgoingsValues[125][0] = "600 - Office";
  outgoingsValues[226][0] = "Total other expenses";

  const plCompGrid = Array.from({ length: 240 }, () => Array(20).fill(""));
  plCompGrid[19][5] = "Overhead";
  plCompGrid[88][4] = "600 - Office";

  // Initial PLFromApp does NOT contain the newly posted "750 - New AI Tool" yet
  const plFromAppGrid = [
    ["Description", "September 2026"],
    ["600 - Office", 100],
  ];
  const keyInfoGrid = Array.from({ length: 60 }, () => Array(55).fill(""));

  const res = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues,
    plCompGrid,
    plFromAppGrid,
    keyInfoGrid,
    reconTabsMap: {
      "2610": (() => {
        const g = Array.from({ length: 5 }, () => Array(100).fill(""));
        g[1][95] = true; // CR2 = true (month finalized/reconciled)
        return g;
      })(),
    },
    expenseRows: [],
    storedFingerprints: {},
    nowDate: new Date("2026-10-31T12:00:00Z"),
    allowQuarantine: true,
    fetchSingleMonthPlFn: async () => ({
      categories: new Map([
        ["office", { originalTitle: "600 - Office", amount: 125 }],
        ["new ai tool", { originalTitle: "750 - New AI Tool", amount: 640 }],
      ]),
      depreciation: 0,
    }),
  });

  assert.equal(res.success, true);
  assert.equal(res.quarantined.length, 1, "Brand-new category from live P&L fetch must be quarantined immediately");
  assert.equal(res.quarantined[0].cleanTitle, "New AI Tool");
  assert.ok(
    res.nextPlCompB180To229.some((r) => String(r?.[0] || "") === "New AI Tool"),
    "nextPlCompB180To229 must include newly quarantined category"
  );
  const outCatNames = res.nextOutgoingsValues.slice(125, 225).map((r) => String(r?.[0] || ""));
  assert.ok(!outCatNames.some((n) => n.toLowerCase().includes("new ai tool")), "Quarantined category must NOT be written into Outgoings");
});

test("Cat39.4: syncExpenseTransactionBreakdownPureEntity returns pre-existing and newly quarantined categories with targetMonthAmount", async () => {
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

  const seedColsAtoE = Array.from({ length: 235 }, () => ["", "", "", "", ""]);
  seedColsAtoE[179][1] = "Extra Ignore";
  seedColsAtoE[180][1] = "Existing Held Fee";

  tables.pulse_master_sync_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      pl_headers: ["Description", "October 2026", "November 2026"],
      pl_comp_meta: { seedColsAtoE },
      master_key_info_grid: Array.from({ length: 185 }, () => Array(55).fill("")),
      script_properties: {},
    },
  ];
  tables.accounting_pl_lines = [
    {
      id: "00000000-0000-4000-8000-000000390001",
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 2,
      row_kind: "section",
      account_name: "Operating expenses",
      raw_row: ["Operating expenses", "", ""],
      monthly_amounts: {},
    },
    {
      id: "00000000-0000-4000-8000-000000390002",
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 3,
      row_kind: "line",
      account_name: "Existing Held Fee",
      raw_row: ["Existing Held Fee", 100, 320],
      monthly_amounts: { "October 2026": 100, "November 2026": 320 },
    },
  ];

  // Fixture already seeds bank_recon_periods with month_key: "2611" / is_complete: true
  resetOfflineHarness({
    supabaseSeed: tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const plCompGridOverride = Array.from({ length: 235 }, () => Array(25).fill(""));
  plCompGridOverride[19][5] = "Overhead";
  plCompGridOverride[179][1] = "Extra Ignore";
  plCompGridOverride[180][1] = "Existing Held Fee";

  const res = await syncExpenseTransactionBreakdownPureEntity(ctx, {
    dryRun: true,
    targetMonthKey: "2026-11",
    plCompGridOverride,
    nowDate: new Date("2026-11-30T12:00:00Z"),
    fetchSingleMonthPlFnOverride: async (_from, _to, _y, _m, mKey) => {
      if (mKey !== "2026-11") return null;
      return {
        categories: new Map([
          ["existing held fee", { originalTitle: "Existing Held Fee", amount: 320 }],
          ["brand new travel", { originalTitle: "880 - Brand New Travel", amount: 775.25 }],
        ]),
        depreciation: 0,
      };
    },
  });

  assert.equal(res.success, true);
  assert.equal(res.newlyQuarantinedCount, 1);
  assert.equal(res.quarantinedCategories.length, 2);

  const brandNew = res.quarantinedCategories.find((c) => c.cleanName === "Brand New Travel");
  const existing = res.quarantinedCategories.find((c) => c.cleanName === "Existing Held Fee");
  assert.ok(brandNew, "Newly quarantined category from single-month P&L must be returned");
  assert.equal(brandNew.targetMonthAmount, 775.25);
  assert.equal(brandNew.hasTargetMonthAmount, true);
  assert.ok(existing, "Pre-existing quarantined category must also be returned");
  assert.equal(existing.targetMonthAmount, 320);
  assert.equal(existing.hasTargetMonthAmount, true);
});

test("Cat39.5: computeExpenseTransactionBreakdownEdits_ handles mid-list Depreciation Expense without hiding or re-quarantining categories below it", async () => {
  const outgoingsValues = Array.from({ length: 310 }, () => Array(50).fill(""));
  outgoingsValues[0][6] = "Nov 26";
  outgoingsValues[123][0] = "Other expenses";
  outgoingsValues[125][0] = "Advertising & Marketing";
  outgoingsValues[149][0] = "Depreciation Expense"; // row 150 mid-list legacy row
  outgoingsValues[151][0] = "Direct expenses"; // row 152 below mid-list depreciation
  outgoingsValues[154][0] = "Rent"; // row 155 below mid-list depreciation
  outgoingsValues[223][0] = "Depreciation expense"; // row 224 canonical bottom row
  outgoingsValues[224][0] = "Recharged expenses (forecast)";
  outgoingsValues[225][0] = "Recharged expenses recovery";
  outgoingsValues[226][0] = "Total other expenses";

  const plCompGrid = Array.from({ length: 240 }, () => Array(25).fill(""));
  plCompGrid[0][5] = "Nov 26";
  plCompGrid[19][5] = "Overhead";
  plCompGrid[86][5] = true;
  plCompGrid[88][4] = "Advertising & Marketing";
  plCompGrid[88][5] = 100;
  plCompGrid[89][4] = "Direct expenses";
  plCompGrid[89][5] = 450;
  plCompGrid[90][4] = "Rent";
  plCompGrid[90][5] = 290;
  // Depreciation total row in Col E
  plCompGrid[95][4] = "Depreciation total";
  plCompGrid[95][5] = 175;

  const plFromAppGrid = [
    ["Description", "November 2026"],
    ["Advertising & Marketing", 100],
    ["Direct expenses", 450],
    ["Rent", 290],
    ["Depreciation Expense", 175],
  ];

  const reconTabsMap = {
    "2611": (() => {
      const g = Array.from({ length: 5 }, () => Array(100).fill(""));
      g[1][95] = true;
      return g;
    })(),
  };

  const res = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues,
    plCompGrid,
    plFromAppGrid,
    keyInfoGrid: Array.from({ length: 60 }, () => Array(55).fill("")),
    reconTabsMap,
    expenseRows: [],
    storedFingerprints: {},
    nowDate: new Date("2026-11-30T12:00:00Z"),
    allowQuarantine: true,
  });

  assert.equal(res.success, true);
  assert.equal(res.quarantined.length, 0, "Categories below mid-list Depreciation Expense must NOT be quarantined");
  assert.equal(res.nextOutgoingsValues[151][6], 450, "Row 152 (Direct expenses) updated with P&L actual");
  assert.equal(res.nextOutgoingsValues[154][6], 290, "Row 155 (Rent) updated with P&L actual");
  assert.equal(res.nextOutgoingsValues[223][6], 175, "Canonical row 224 receives depreciation");
  assert.equal(res.nextOutgoingsValues[149][6], "", "Mid-list row 150 must not double-count depreciation");
  assert.ok(res.dirtyCategoryRowNums.includes(152));
  assert.ok(res.dirtyCategoryRowNums.includes(155));
  assert.ok(res.dirtyCategoryRowNums.includes(224));
  assert.ok(!res.dirtyCategoryRowNums.includes(156), "Untouched blank row 156 must not be marked dirty");
});

test("Cat39.6: computePushOutgoingsGridEdits_ updates categories below mid-list Depreciation Expense in both modes without false no-blank-rows warnings", () => {
  const makeOutgoings = () => {
    const g = Array.from({ length: 240 }, () => Array(50).fill(""));
    g[0][6] = "Nov 26";
    g[123][0] = "Other expenses";
    g[125][0] = "Advertising & Marketing";
    g[149][0] = "Depreciation Expense";
    g[154][0] = "Rent";
    g[223][0] = "Depreciation expense";
    g[224][0] = "Recharged expenses (forecast)";
    g[225][0] = "Recharged expenses recovery";
    g[226][0] = "Total other expenses";
    return g;
  };

  const plCompGrid = Array.from({ length: 120 }, () => Array(26).fill(""));
  plCompGrid[0][5] = "Nov 26";
  plCompGrid[0][19] = "Nov 26";
  plCompGrid[86][5] = true;
  plCompGrid[86][19] = true;
  plCompGrid[88][4] = "Advertising & Marketing";
  plCompGrid[88][5] = 100;
  plCompGrid[88][19] = 100;
  plCompGrid[89][4] = "Rent";
  plCompGrid[89][5] = 290;
  plCompGrid[89][19] = 290;
  plCompGrid[90][4] = "Subscriptions";
  plCompGrid[90][5] = 55;
  plCompGrid[90][19] = 55;
  plCompGrid[95][4] = "Depreciation total";
  plCompGrid[95][5] = 0;
  plCompGrid[95][19] = 0;

  for (const includeUnreconciled of [false, true]) {
    const res = computePushOutgoingsGridEdits_({
      plCompGrid,
      outgoingsValues: makeOutgoings(),
      includeUnreconciled,
    });
    assert.equal(res.success, true);
    assert.equal(res.warnings.length, 0, `No blank-row warnings expected when includeUnreconciled=${includeUnreconciled}`);
    assert.equal(res.nextValues[154][6], 290, "Existing Rent row 155 updated in place");
    assert.equal(res.nextValues[126][0], "Subscriptions", "New category placed cleanly in first available blank row");
    assert.equal(res.nextValues[126][6], 55);
  }
});

test("Cat39.7: syncExpenseTransactionBreakdownPureEntity preserves concurrently classified Outgoings rows and never resurrects cleared quarantine slots", async () => {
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

  const seedColsAtoE = Array.from({ length: 235 }, () => ["", "", "", "", ""]);
  seedColsAtoE[179][1] = "Charitable And Political Donations";

  tables.pulse_master_sync_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      pl_headers: ["Description", "November 2026"],
      pl_comp_meta: { seedColsAtoE },
      master_key_info_grid: Array.from({ length: 185 }, () => Array(55).fill("")),
      script_properties: {},
    },
  ];
  tables.accounting_pl_lines = [
    {
      id: "00000000-0000-4000-8000-000000390101",
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 2,
      row_kind: "section",
      account_name: "Operating expenses",
      raw_row: ["Operating expenses", ""],
      monthly_amounts: {},
    },
    {
      id: "00000000-0000-4000-8000-000000390102",
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 3,
      row_kind: "line",
      account_name: "Rent",
      raw_row: ["Rent", 290],
      monthly_amounts: { "November 2026": 290 },
    },
  ];

  // Seed Outgoings with mid-list Depreciation Expense (row 150), Rent (row 155), and canonical Depreciation (row 224)
  const makeOutRow = (idSuffix, rowNum, name) => ({
    id: `00000000-0000-4000-8000-00000039${String(idSuffix).padStart(4, "0")}`,
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    section: "expense",
    sort_order: rowNum,
    sheet_row_num: rowNum,
    name,
    vat_applicable: "Yes",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 0,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: {},
    monthly_ym_amounts: {},
    fy_totals: {},
    raw_scalars: name ? { "0": name, "1": "Yes", "2": "Curr", "3": "Curr", "4": 0 } : {},
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
    semantic_formulas: {},
  });

  tables.pulse_outgoing_items = [
    makeOutRow(126, 126, "Advertising & Marketing"),
    makeOutRow(150, 150, "Depreciation Expense"),
    makeOutRow(155, 155, "Rent"),
    makeOutRow(156, 156, ""), // Blank at start of sync
    makeOutRow(224, 224, "Depreciation expense"),
  ];

  const harness = resetOfflineHarness({
    supabaseSeed: tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const plCompGridOverride = Array.from({ length: 235 }, () => Array(25).fill(""));
  plCompGridOverride[19][5] = "Overhead";
  plCompGridOverride[88][4] = "Rent";
  plCompGridOverride[179][1] = "Charitable And Political Donations";

  let concurrentFired = false;
  const res = await syncExpenseTransactionBreakdownPureEntity(ctx, {
    dryRun: false,
    skipBankAutoRecon: true,
    skipComparisonRecompute: true,
    targetMonthKey: "2026-11",
    plCompGridOverride,
    nowDate: new Date("2026-11-30T12:00:00Z"),
    fetchSingleMonthPlFnOverride: async (_from, _to, _y, _m, mKey) => {
      if (mKey !== "2026-11") return null;
      if (!concurrentFired) {
        concurrentFired = true;
        // Simulate concurrent classification of "Charitable And Political Donations" into row 156 while sync is in flight
        const sb = getSupabaseAdmin();
        await sb
          .from("pulse_outgoing_items")
          .update({
            name: "Charitable And Political Donations",
            raw_scalars: { "0": "Charitable And Political Donations", "1": "Yes", "2": "Curr", "3": "Curr", "4": 0 },
          })
          .eq("client_id", fixture.clientId)
          .eq("sheet_row_num", 156);

        const nextConcurrentSeed = Array.from({ length: 235 }, () => ["", "", "", "", ""]);
        const { patchTenantConnectorConfig } = await import("../../services/stage6SchemaStatus.js");
        await patchTenantConnectorConfig(
          fixture.clientId,
          { pl_comp_meta: { seedColsAtoE: nextConcurrentSeed } },
          { supabase: sb, clientName: fixture.clientName }
        );
      }
      return {
        categories: new Map([
          ["rent", { originalTitle: "Rent", amount: 290 }],
          ["charitable and political donations", { originalTitle: "Charitable And Political Donations", amount: 145 }],
          ["new travel", { originalTitle: "910 - New Travel", amount: 88 }],
        ]),
        depreciation: 0,
      };
    },
  });

  assert.equal(res.success, true);

  // 1. Row 156 must NOT be wiped back to ""
  const outRows = harness.supabase.__getRows("pulse_outgoing_items");
  const row156 = outRows.find((r) => r.sheet_row_num === 156);
  assert.equal(row156?.name, "Charitable And Political Donations", "Concurrently classified row 156 must survive background sync");

  // 2. Only "New Travel" should be in pl_comp_meta quarantine (Rent not re-quarantined, Charitable not resurrected)
  const tkiRows = harness.supabase.__getRows("tenant_key_info");
  const finalSeed = tkiRows[0]?.connector_state?.pl_comp_meta?.seedColsAtoE || [];
  const quarantinedVals = [];
  for (let r0 = 179; r0 <= 228 && r0 < finalSeed.length; r0++) {
    const v = String(finalSeed[r0]?.[1] || "").trim();
    if (v) quarantinedVals.push(v);
  }
  assert.deepEqual(quarantinedVals, ["New Travel"]);
  assert.deepEqual(
    res.quarantinedCategories.map((c) => c.cleanName),
    ["New Travel"]
  );
});

test("Cat39.8: computeOutgoingsPLRowValues_ uses exact normalized account matching and never copies substring-overlapping categories", () => {
  // Outgoings header cols: 0..5 = metadata, 6 = July 2026, 7 = November 2026
  const outHeaders = ["Category", "VAT", "Type", "Freq", "Del%", "Sort", "July 2026", "November 2026"];
  const templateRow = Array(10).fill("");

  // Case A: blank row + earlier "Office space rental - cost of sale" + later exact "469 - Rent"
  const plAppWithBoth = [
    ["Description", "July 2026", "November 2026"],
    ["", 999, 999],
    ["Office space rental - cost of sale", 1075, 290],
    ["469 - Rent", 0, 86],
  ];
  const plCompWithBoth = [
    ["", "Account", "", "", "Combined", "July 2026", "November 2026"],
    ["", "Office space rental - cost of sale", "", "", "Office space rental - cost of sale", 1075, 290],
    ["", "Rent", "", "", "469 - Rent", 0, 86],
  ];
  const resExact = computeOutgoingsPLRowValues_("Rent", 155, plAppWithBoth, plCompWithBoth, outHeaders, templateRow);
  assert.ok(resExact);
  // rowValues[0] corresponds to col 6 (July 2026), rowValues[1] corresponds to col 7 (November 2026)
  assert.equal(resExact.rowValues[0], "", "July 2026 must stay blank (0/absent for Rent), never 1075 or 999");
  assert.equal(resExact.rowValues[1], 86, "November 2026 must match exact Rent (86), never 290");

  // Case B: "Rent" does NOT exist yet in PLFromApp or PLComp — only "Office space rental - cost of sale" & blank row exist
  const plAppOnlyRental = [
    ["Description", "July 2026", "November 2026"],
    ["", 999, 999],
    ["Office space rental - cost of sale", 1075, 290],
  ];
  const plCompOnlyRental = [
    ["", "Account", "", "", "Combined", "July 2026", "November 2026"],
    ["", "Office space rental - cost of sale", "", "", "Office space rental - cost of sale", 1075, 290],
  ];
  const resNoRent = computeOutgoingsPLRowValues_("Rent", 155, plAppOnlyRental, plCompOnlyRental, outHeaders, templateRow);
  assert.ok(resNoRent);
  assert.equal(resNoRent.rowValues[0], "", "Absent Rent must never copy 1075 from Office space rental");
  assert.equal(resNoRent.rowValues[1], "", "Absent Rent must never copy 290 from Office space rental");
  assert.equal(resNoRent.decimalColIndices.length, 0);
});

test("Cat39.9: detectPLSectionForAccount prefers exact matches over earlier Cost of Sales substring hits and blocks partial-word matches", () => {
  // Case A: Cost of Sales has "Office space rental - cost of sale" before Operating Expenses "469 - Rent"
  const plWithBoth = [
    ["Less Cost of Sales"],
    ["Office space rental - cost of sale"],
    ["Less Operating Expenses"],
    ["469 - Rent"],
  ];
  const resA = detectPLSectionForAccount(plWithBoth, "Rent");
  assert.equal(resA?.sectionType, "Operating expenses (Overheads)");
  assert.equal(resA?.suggestedClassification, "non_delivery_expense");

  // Case B: Only "Office space rental - cost of sale" exists ("rental" must NOT partial-word match "rent")
  const plOnlyRental = [
    ["Less Cost of Sales"],
    ["Office space rental - cost of sale"],
    ["Less Operating Expenses"],
    ["Insurance"],
  ];
  const resB = detectPLSectionForAccount(plOnlyRental, "Rent");
  assert.notEqual(resB?.sectionType, "Cost of sales (Direct costs)");

  // Case C: Whole-word fallback works when only "Rent and Rates" exists
  const plWholeWord = [
    ["Less Cost of Sales"],
    ["310 - Hosting"],
    ["Less Operating Expenses"],
    ["Rent and Rates"],
  ];
  const resC = detectPLSectionForAccount(plWholeWord, "Rent");
  assert.equal(resC?.sectionType, "Operating expenses (Overheads)");
  assert.equal(resC?.suggestedClassification, "non_delivery_expense");
});

test("Cat39.10: matchJournalTransactionsForCategory_ prefers exact account match and blocks partial-word false positives", () => {
  const rows = [
    { account: "Office space rental - cost of sale", desc: "Holborn rental", vat: 20 },
    { account: "469 - Rent", desc: "Growth Perspective", vat: 0 },
  ];
  const exactRent = matchJournalTransactionsForCategory_(rows, "rent", (r) => r.account, (r) => r.desc);
  assert.equal(exactRent.length, 1);
  assert.equal(exactRent[0].vat, 0, "Exact Rent VAT=0 must not be polluted by Office space rental VAT=20");

  // Absent Rent must NOT partial-word match "rental" in account or description
  const onlyRentalRows = [{ account: "Office space rental - cost of sale", desc: "Holborn rental", vat: 20 }];
  const noRentMatch = matchJournalTransactionsForCategory_(onlyRentalRows, "rent", (r) => r.account, (r) => r.desc);
  assert.equal(noRentMatch.length, 0);
});
