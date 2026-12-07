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
} = await import("../../services/plQuarantineService.js");
const { computeExpenseTransactionBreakdownEdits_ } = await import("../../services/nativeOutgoingsSyncService.js");
const { syncExpenseTransactionBreakdownPureEntity } = await import("../../services/automators/pureOutgoingsAutomatorService.js");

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
