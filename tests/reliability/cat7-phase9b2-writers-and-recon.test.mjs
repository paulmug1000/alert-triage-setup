import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";

const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { resolveSupabaseSheetContext, invalidateSheetContextCache } = await import(
  "../../services/masterEngineService.js"
);
const { computeCash } = await import("../../services/calcEngine/statementsCalc.js");
const { extractSalariesRollups_ } = await import("../../services/relationalInputsService.js");
const {
  getAvailableReconTabsFromBundle,
  sliceReconTabValues,
  parseReconPeriodTab,
  projectReconPeriodToGrid,
  computeReconLearningMapFromItems,
  invalidateClientRelationalReconCache,
  rebuildReconPlAddsGridFromPeriods,
} = await import("../../services/relationalReconService.js");
const {
  didPersistedBankTxnsChange,
  didPersistedUnreconItemsChange,
  enrichUnreconciledItemPredictions,
  autoReconcileClientBankTransactions,
  fetchClientReconciledBankTransactions,
} = await import("../../services/bankTransactionsService.js");
const {
  matchAndRemoveFromUnreconPool,
  performTransactionsUpdate,
  resolveTargetBankTxnRow,
} = await import("../../services/reconTransactionsMerge.js");
const { getLiveClientTabGrid_ } = await import("../../services/relationalWorkspaceService.js");
const {
  updateReconTransactionCategory,
  syncReconBankTransactions,
  syncReconUnreconciledItems,
  setReconDa1Platform,
  setReconMonthReadyStatus,
  dismissNewBankTransactions,
} = await import("../../services/cashflowReconService.js");
const { ensureReconTabExists } = await import("../../services/reconTabService.js");
const {
  hydrateLiveReconPeriodGrid,
  sanitizeReconTemplateCloneGrid,
} = await import("../../services/relationalReconLiveService.js");
const { utcYmdToSerial } = await import("../../services/calcEngine/jobVectors.js");

test.after(async () => {
  try {
    const { redisClient } = await import("../../services/redisClient.js");
    if (redisClient?.quit) await redisClient.quit();
    else if (redisClient?.destroy) redisClient.destroy();
  } catch { }
});

function makeBaseTki() {
  return {
    fy_start_date: 45748, // 2025-04-01
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    use_gross_profit_method: "Yes",
    vat_payment_scheme: "Accrual",
    vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    vat_rate: 0.2,
    tax_payment_method: "Standard",
    cashflow_contractors_method: "Notes metadata",
    currency_symbol: "£",
    thousands_separator: ",",
  };
}

test("Stage 9B-2a: getLiveClientTabGrid_ returns empty wrapper for missing context and enforces relational SQL routing", async () => {
  assert.deepEqual(await getLiveClientTabGrid_(null, "Cash"), { data: null });
  assert.deepEqual(await getLiveClientTabGrid_({ clientId: "x" }, ""), { data: null });

  const src = fs.readFileSync(
    path.join(process.cwd(), "services/relationalWorkspaceCore.js"),
    "utf8"
  );
  assert.match(src, /LIVE_FINANCIAL_GRID_TABS\s*=\s*new Set\(/);
  assert.match(src, /LIVE_INPUT_GRID_TABS\s*=\s*new Set\(/);
  assert.match(src, /LIVE_JOB_GRID_TABS\s*=\s*new Set\(/);
  assert.match(src, /loadRelationalFinancialGrids\(sbCtx,\s*\[tabName\]/);
  assert.match(src, /preloadClientRelationalInputsBundle\(sbCtx/);
  assert.match(src, /preloadClientRelationalJobsBundle\(sbCtx/);
});

test("Stage 9B-2a: relational writers eliminate unconditional virtual grid writes and { handled: false } fallbacks", () => {
  const wsSrc = [
    fs.readFileSync(path.join(process.cwd(), "services/relationalWorkspaceCashService.js"), "utf8"),
    readModuleFamilySource(process.cwd(), "services/relationalWorkspaceInputsService.js"),
  ].join("\n");
  const viewsSrc = fs.readFileSync(
    path.join(process.cwd(), "services/relationalViewsService.js"),
    "utf8"
  );
  const triageSrc = fs.readFileSync(
    path.join(process.cwd(), "services/relationalTriageService.js"),
    "utf8"
  );

  // C2#1: updatePerformanceInputCellDirect upserts pulse_financial_statements directly
  assert.match(wsSrc, /statement_type:\s*"performance"/);
  assert.match(wsSrc, /if\s*\(!sbCtx\.gridStorageRetired\s*&&\s*sbCtx\.phase9CalcMode\s*!==\s*"pure_relational"\)/);

  // C2#3: provisionPlCategoryInOutgoingsDirect reads Outgoings via getLiveClientTabGrid_ & PLComp via loadPersistedOrEvaluateMasterComparisonTab
  assert.match(wsSrc, /getLiveClientTabGrid_\(sbCtx,\s*"Outgoings"/);
  assert.match(wsSrc, /loadPersistedOrEvaluateMasterComparisonTab\(resolvedMasterCtx,\s*"PLComp"\)/);

  // C2#2 & C3#2: relationalViewsService has no static virtualGridStore imports and supports Cash notes + empty job slot clearing
  assert.equal(/import\s*\{[^}]*getOrLoadVirtualTabGrid_/.test(viewsSrc), false);
  assert.match(viewsSrc, /notes_grid:\s*nextNotesGrid/);
  assert.match(viewsSrc, /!CASH_USER_ADJ_ROWS\.has\(rowNum\)/);
  assert.match(viewsSrc, /rec\.raw_value\s*=\s*norm\.value\s*===\s*""\s*\?\s*\(isClearedCoreRow\s*\?\s*""\s*:\s*null\)\s*:\s*norm\.value/);
  assert.match(viewsSrc, /if\s*\(!cleanNote\)\s*\{\s*return\s*\{\s*handled:\s*true,\s*success:\s*true,\s*cleanNote:\s*""/);
  assert.match(viewsSrc, /if\s*\(targetTab\s*===\s*"Cash"\)\s*\{[\s\S]*createCashAdjustmentBatchWriter_/);

  // C3#1: relationalTriageService protected-column no-op returns handled: true, cellsWritten: 0
  assert.match(triageSrc, /if\s*\(safeUpdates\.length\s*===\s*0\)\s*\{\s*return\s*\{\s*handled:\s*true,\s*success:\s*true,\s*writeTab,\s*cellsWritten:\s*0/);
});

test("Stage 9B-2a: getAvailableReconTabsFromBundle & sliceReconTabValues preserve CR2 booleans, dates, and trailing trim", () => {
  const bundle = {
    config: {
      tab_list: [{ tab_name: "KeyInfo" }, { tab_name: "2610" }, { tab_name: "Template" }],
    },
    periods: [
      { month_key: "2610" },
      { month_key: "2611" },
    ],
  };
  assert.deepEqual(getAvailableReconTabsFromBundle(bundle), ["KeyInfo", "2610", "Template", "2611"]);

  const tabRec = {
    values_grid: [
      ["Header", "ColB", "", ""],
      [true, "", "", ""],
      ["Bank", 46326, 1234.5, ""],
      ["", "", "", ""],
    ],
    notes_grid: {},
  };

  const cr2 = sliceReconTabValues(tabRec, "2611", {
    startRow0: 1,
    endRow0: 1,
    startCol0: 0,
    endCol0: 0,
    formatted: true,
  });
  assert.deepEqual(cr2, [["TRUE"]]);

  const sliced = sliceReconTabValues(tabRec, "2611", {
    startRow0: 0,
    endRow0: 3,
    startCol0: 0,
    endCol0: 3,
    formatted: true,
  });
  assert.equal(sliced.length, 3);
  assert.deepEqual(sliced[0], ["Header", "ColB"]);
  assert.deepEqual(sliced[1], ["TRUE"]);
  assert.equal(sliced[2].length, 3);
  assert.match(sliced[2][1], /31-Oct-26/);
});

test("Stage 9B-2a: parseReconPeriodTab -> projectReconPeriodToGrid preserves reconciled/unreconciled rows and is_new shading", () => {
  const grid = Array.from({ length: 6 }, () => []);
  grid[0][104] = "Xero";
  grid[1][95] = true;
  // Reconciled row 3 (r0 = 2): Date col B, Bank col C, Payee col D, Out col I, Category col Q
  grid[2][1] = 46326;
  grid[2][2] = "Main Bank";
  grid[2][3] = "Acme Supplier";
  grid[2][8] = 240;
  grid[2][16] = "600 - Office";
  // Unreconciled row 4 (r0 = 3): CF col 83 date, CG col 84 payee, CI col 86 amount, CK col 90 cat, CL col 91 VAT
  grid[3][83] = 46327;
  grid[3][84] = "Unrec Vendor";
  grid[3][86] = -120;
  grid[3][90] = "600 - Office";
  grid[3][91] = "Yes";

  const notesGrid = {
    __bg_colors: {
      "2:1": { red: 0.85, green: 0.92, blue: 0.82 },
    },
  };

  const { periodRow, items } = parseReconPeriodTab({
    clientId: "cid-1",
    clientName: "Test Client",
    monthKey: "2610",
    grid,
    notesGrid,
  });

  assert.equal(periodRow.is_complete, true);
  assert.equal(periodRow.accounting_platform, "Xero");
  assert.equal(items.length, 2);
  const recItem = items.find((it) => it.item_type === "reconciled");
  const unrecItem = items.find((it) => it.item_type === "unreconciled");
  assert.equal(recItem.is_new, true);
  assert.equal(recItem.out_amount, 240);
  assert.equal(unrecItem.vat_amount, 20);
  assert.equal(unrecItem.net_amount, 100);

  const projected = projectReconPeriodToGrid(periodRow, items);
  assert.equal(projected[1][95], true);
  assert.equal(projected[2][3], "Acme Supplier");
  assert.equal(projected[3][84], "Unrec Vendor");
});

test("Stage 9B-2a: cashflowReconService & portal/key-data relational Recon contracts", () => {
  const reconSrc = fs.readFileSync(
    path.join(process.cwd(), "services/cashflowReconService.js"),
    "utf8"
  );
  const kdSrc = fs.readFileSync(
    path.join(process.cwd(), "pages/api/portal/key-data.js"),
    "utf8"
  );

  assert.match(reconSrc, /_forceMode = null/);
  assert.match(reconSrc, /const sheets = needsSheets \? await getSheetsClient\(\) : null/);
  assert.match(reconSrc, /ctxTaxMethod === "Standard" \? "" : ctxTaxMethod/);
  assert.match(reconSrc, /loadPersistedOrEvaluateMasterComparisonTab\(sbCtx,\s*"PLComp"\)/);
  assert.match(reconSrc, /isNewRow0Set\.has\(r0\) \? RESOLVED_GREEN_RGB : null/);
  assert.match(kdSrc, /_forceReconReadMode = null/);
  assert.match(kdSrc, /preloadClientRelationalReconBundle\(sbCtx,\s*\{\s*source:\s*"db"(?:,\s*periodsAndItemsOnly:\s*[^}]+)?\s*\}\)/);
});

test("Rollout Regression #1: cleared core Cash cell raw_value === '' preserves blank '' across computeCash", () => {
  const tki = makeBaseTki();
  const fyCalendar = computeFyCalendar(tki.fy_start_date);
  const res = computeCash({
    calcsRollups: Array.from({ length: 36 }, (_, m) => ({ ym: fyCalendar.months[m].ym })),
    outgoingsResult: {
      R8: new Array(36).fill(0),
      R118: new Array(36).fill(0),
      R247: new Array(36).fill(0),
      R246: new Array(36).fill(0),
      R250: new Array(36).fill(0),
      R273: new Array(36).fill(0),
      R293: new Array(36).fill(0),
    },
    performanceResult: { rows: { R63: new Array(36).fill(0), R58: new Array(36).fill(0) }, fyTotals: [{}, {}, {}] },
    vatResult: {
      vatQuarterIndex: 1,
      rows: {
        R8: new Array(36).fill(0),
        R15: new Array(36).fill(0),
        R22: new Array(36).fill(0),
        R29: new Array(36).fill(0),
        R32: new Array(36).fill(0),
        R33: new Array(36).fill(0),
        R34: new Array(36).fill(0),
        R35: new Array(36).fill(0),
      },
    },
    cashAdjustments: [
      {
        sheet_row_num: 21,
        sheet_col_idx: 15, // month index 14 (15 - 1)
        raw_value: "",
        value: 0,
        formula: "",
      },
    ],
    tenantKeyInfo: tki,
  });

  assert.equal(res.rows.R21[14], "");
});

test("Rollout Regression #2: viewsService wraps (sheets || getSheetsClient()) with Promise.resolve for hybrid mode", () => {
  const vsSrc = fs.readFileSync(
    path.join(process.cwd(), "services/viewsService.js"),
    "utf8"
  );
  assert.match(vsSrc, /Promise\.resolve\(sheets \|\| getSheetsClient\(\)\)\.then\(/);
});

test("Rollout Regression #3: extractSalariesRollups_ tags __static_<c> only for non-formula numeric cells in summary rows", () => {
  const valuesGrid = Array.from({ length: 80 }, () => []);
  const formulasGrid = Array.from({ length: 80 }, () => []);
  valuesGrid[73][11] = 3500;
  formulasGrid[73][11] = 3500;
  valuesGrid[73][18] = 4200;
  formulasGrid[73][18] = "=SUM(S4:S53)";

  const res = extractSalariesRollups_(valuesGrid, {}, new Set(), formulasGrid);
  assert.equal(res.rows["73"]?.__static_11, true);
  assert.equal(res.rows["73"]?.["11"], 3500);
  assert.equal(Object.prototype.hasOwnProperty.call(res.rows["73"] || {}, "__static_18"), false);
});

test("Rollout Regression #4: tenantKeyInfoService defaults blank D12/D13 day rates to 0 (never 2750/2000)", () => {
  const tkiSrc = fs.readFileSync(
    path.join(process.cwd(), "services/tenantKeyInfoService.js"),
    "utf8"
  );
  assert.match(tkiSrc, /standard_charge_out_rate:\s*hasAnyGrid(?:\s*&&\s*\(!preserveMasterOnlyFields\s*\|\|\s*hasRaw\(12,\s*"D"\)\))?\s*\?\s*parseNumberLoose_\(rawCell\(12,\s*"D"\),\s*0\)\s*:\s*Number\(existing\.standard_charge_out_rate\s*\?\?\s*0\)/);
  assert.match(tkiSrc, /contractor_day_rate:\s*hasAnyGrid(?:\s*&&\s*\(!preserveMasterOnlyFields\s*\|\|\s*hasRaw\(13,\s*"D"\)\))?\s*\?\s*parseNumberLoose_\(rawCell\(13,\s*"D"\),\s*0\)\s*:\s*Number\(existing\.contractor_day_rate\s*\?\?\s*0\)/);
});

test("Rollout Regression #5: pureRelationalCalcEngine populates HS..HZ and rollup breakdown rawRow indices", () => {
  const engineSrc = readModuleFamilySource(process.cwd(), "services/calcEngine/pureRelationalCalcEngine.js");
  for (const idx of [34, 35, 37, 39, 40, 42, 43, 45, 226, 227, 228, 229, 230, 231, 232, 233]) {
    assert.match(engineSrc, new RegExp(`rawRow\\[${idx}\\]\\s*=`));
  }
});

test("Recon Regression #1: performTransactionsUpdate normalizes date comparisons and chronological descending sort", () => {
  const res = performTransactionsUpdate({
    currentBankTxns: [
      {
        rowNum: 3,
        date: "30-Oct-26",
        accountName: "Main Bank",
        payee: "Acme Ltd",
        particulars: "Bill 1 payment",
        reference: "INV-1",
        outAmount: "120.00",
        inAmount: "",
        category: "Outgoings",
      },
      {
        rowNum: 4,
        date: "05-Oct-26",
        accountName: "Main Bank",
        payee: "Client Co",
        particulars: "Invoice 2 payment",
        reference: "INV-2",
        outAmount: "",
        inAmount: "500.00",
        category: "Revenue",
      },
    ],
    currentUnreconItems: [],
    incomingApiTxns: [
      {
        date: "2026-10-05",
        accountName: "Main Bank",
        payee: "Client Co",
        particulars: "Invoice 2 payment",
        reference: "INV-2",
        outAmount: "",
        inAmount: "500.00",
        category: "Revenue",
      },
      {
        date: "2026-10-30",
        accountName: "Main Bank",
        payee: "Acme Ltd",
        particulars: "Bill 1 payment",
        reference: "INV-1",
        outAmount: "120.00",
        inAmount: "",
        category: "Outgoings",
      },
    ],
    defaultAccount: "Main Bank",
  });

  assert.equal(res.updatedCount, 0);
  assert.equal(res.newAddedCount, 0);
  assert.equal(res.deletedCount, 0);
  assert.equal(res.nextBankTxns[0].date, "2026-10-30");
  assert.equal(res.nextBankTxns[1].date, "2026-10-05");
});

test("Recon Regression #2: didPersistedBankTxnsChange ignores date formatting & Excel serial ref equivalents, detects real changes", () => {
  const rawTxRows = [
    ["46325", "30-Oct-26", "Main Bank", "Acme Ltd", "Bill 1", "46295", "46295", "", "120.00", "", "", "", "", "", "", "", "Outgoings"],
  ];
  const sameTxns = [
    {
      date: "2026-10-30",
      accountName: "Main Bank",
      payee: "Acme Ltd",
      particulars: "Bill 1",
      reference: "30/09/2026",
      outAmount: "120",
      inAmount: "",
      category: "Outgoings",
      isReconciled: true,
    },
  ];
  assert.equal(didPersistedBankTxnsChange(rawTxRows, sameTxns), false);

  const changedCatTxns = [{ ...sameTxns[0], category: "Contractors" }];
  assert.equal(didPersistedBankTxnsChange(rawTxRows, changedCatTxns), true);
});

test("Recon Regression #3: computeReconLearningMapFromItems excludes uncompleted periods when completedMonthKeys is passed", () => {
  const uncompletedItems = [
    { month_key: "2611", item_type: "reconciled", row_index: 3, out_amount: 2000, in_amount: 0, category: "Transfer", payee: "FYM Creative LTD", particulars: "Bill 06", reference: "06" },
    { month_key: "2611", item_type: "reconciled", row_index: 4, out_amount: 2000, in_amount: 0, category: "Transfer", payee: "FYM Creative LTD", particulars: "Bill 07", reference: "07" },
    { month_key: "2610", item_type: "reconciled", row_index: 3, out_amount: 100, in_amount: 0, category: "Contractors", payee: "DevOne", particulars: "Bill 1", reference: "1" },
    { month_key: "2610", item_type: "reconciled", row_index: 4, out_amount: 100, in_amount: 0, category: "Contractors", payee: "DevOne", particulars: "Bill 2", reference: "2" },
  ];

  const rowsWithOnly2610Complete = computeReconLearningMapFromItems({
    clientId: "cid-test",
    clientName: "Test Co",
    periodMonthKeys: ["2611", "2610"],
    completedMonthKeys: ["2610"],
    reconciledItems: uncompletedItems,
  });
  assert.equal(rowsWithOnly2610Complete.some((r) => r.match_pattern === "fym"), false);
  assert.equal(rowsWithOnly2610Complete.find((r) => r.match_pattern === "devone")?.category, "Contractors");

  const rowsNoneComplete = computeReconLearningMapFromItems({
    clientId: "cid-test",
    clientName: "Test Co",
    periodMonthKeys: ["2611", "2610"],
    completedMonthKeys: [],
    reconciledItems: uncompletedItems,
  });
  assert.deepEqual(rowsNoneComplete, []);
});

test("Recon Regression #4: autoReconcileClientBankTransactions skips uncompleted (CR2 = FALSE) periods and reconciles only CR2 = TRUE", async () => {
  function createMockSheets({ cr2ByTab }) {
    const requestedBatchRanges = [];
    return {
      requestedBatchRanges,
      spreadsheets: {
        get: async () => ({
          data: {
            sheets: [
              { properties: { title: "2611" } },
              { properties: { title: "2610" } },
            ],
          },
        }),
        values: {
          batchGet: async ({ ranges }) => {
            requestedBatchRanges.push(...ranges);
            return {
              data: {
                valueRanges: ranges.map((r) => {
                  if (r.endsWith("!CR2")) {
                    const tab = r.match(/'(\d{4})'!CR2/)?.[1];
                    return { values: [[cr2ByTab[tab] || "FALSE"]] };
                  }
                  if (r.endsWith("!CD4:CI10")) return { values: [] };
                  if (r.endsWith("!A3:Q200")) {
                    return {
                      values: [
                        ["46325", "30-Oct-26", "Main Bank", "Acme Ltd", "Bill 1", "INV-1", "INV-1", "", "120.00", "", "", "", "", "", "", "", "Outgoings"],
                      ],
                    };
                  }
                  if (r.endsWith("!CD4:CN60")) return { values: [] };
                  if (r.endsWith("!H12:H21")) return { values: [["Main Bank"]] };
                  if (r.endsWith("!DA1")) return { values: [["Xero"]] };
                  return { values: [] };
                }),
              },
            };
          },
        },
      },
    };
  }

  // Case A: 2611 is CR2=FALSE, 2610 is CR2=TRUE -> 2611 must be skipped, 2610 runs and skips write as unchanged
  const mockA = createMockSheets({ cr2ByTab: { "2611": "FALSE", "2610": "TRUE" } });
  let fetchedMonths = [];
  const resA = await autoReconcileClientBankTransactions({
    clientName: "Mock Client",
    masterSheetId: "master-id",
    reconSheetId: "recon-id",
    skipSheetWrite: true,
    sheets: mockA,
    fetchApiTransactionsFn: async ({ monthKey }) => {
      fetchedMonths.push(monthKey);
      return {
        transactions: [
          {
            date: "2026-10-30",
            accountName: "Main Bank",
            payee: "Acme Ltd",
            particulars: "Bill 1",
            reference: "INV-1",
            outAmount: "120.00",
            inAmount: "",
            category: "Outgoings",
          },
        ],
        nonCashTransactions: [],
      };
    },
  });
  assert.deepEqual(fetchedMonths, ["2026-10"]);
  assert.equal(resA.reconciledMonths.length, 1);
  assert.equal(resA.reconciledMonths[0].tabName, "2610");
  assert.equal(resA.reconciledMonths[0].skippedUnchanged, true);
  assert.equal(mockA.requestedBatchRanges.some((r) => r.startsWith("'2611'!A3:Q200")), false);
  assert.equal(mockA.requestedBatchRanges.some((r) => r.startsWith("'2611'!CD4:CI10")), false);

  // Case B: All tabs CR2=FALSE -> returns empty reconciledMonths without fetching API transactions
  const mockB = createMockSheets({ cr2ByTab: { "2611": "FALSE", "2610": "FALSE" } });
  let fetchCalled = 0;
  const resB = await autoReconcileClientBankTransactions({
    clientName: "Mock Client",
    masterSheetId: "master-id",
    reconSheetId: "recon-id",
    skipSheetWrite: true,
    sheets: mockB,
    fetchApiTransactionsFn: async () => {
      fetchCalled++;
      return { transactions: [], nonCashTransactions: [] };
    },
  });
  assert.equal(fetchCalled, 0);
  assert.deepEqual(resB.reconciledMonths, []);
});

test("Recon Regression #5: pureOutgoingsAutomatorService no longer passes skipSheetWrite: ctx.reconMode === 'relational'", () => {
  const outSrc = fs.readFileSync(
    path.join(process.cwd(), "services/automators/pureOutgoingsAutomatorService.js"),
    "utf8"
  );
  assert.equal(/skipSheetWrite:\s*ctx\.reconMode\s*===\s*"relational"/.test(outSrc), false);
  assert.match(outSrc, /await autoReconcileClientBankTransactions\(\{/);
});

test("Stage 9B-2b: All 7 Cashflow Recon writers execute direct relational SQL with strictSchema & 0 Sheets calls", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });

  // Build realistic Template + PLAdds in pulse_recon_configs
  const templateGrid = Array.from({ length: 18 }, () => []);
  templateGrid[0][0] = 46326;
  templateGrid[0][95] = "Month ready:";
  templateGrid[0][104] = "Xero";
  templateGrid[1][95] = false;
  templateGrid[2][20] = "Other expenses";
  templateGrid[3][20] = "Revenue";
  templateGrid[16][20] = "Total";

  fixture.tables.pulse_recon_configs[0].template_meta = {
    row_count: 18,
    col_count: 105,
    values_grid: templateGrid,
    formulas_grid: [],
    notes_grid: { "0:1": "Template note", __bg_colors: { "0:1": { red: 0.9, green: 0.9, blue: 0.9 } } },
  };
  fixture.tables.pulse_recon_configs[0].pl_adds_grid = [
    ["Account", "Nov 26", "Dec 26"],
    ["600 - Office", 0, 0],
    ["[Total for month]", 0, 0],
  ];
  // Seed preserved K..P (col 10) and CJ..CL (col 87) BEFORE seeding Supabase harness
  const seedRec3 = fixture.tables.bank_recon_items.find(
    (it) => it.month_key === "2611" && it.item_type === "reconciled" && it.row_index === 3
  );
  seedRec3.raw_row[10] = "Preserved K3";
  const seedUnrec4 = fixture.tables.bank_recon_items.find(
    (it) => it.month_key === "2611" && it.item_type === "unreconciled" && it.row_index === 4
  );
  seedUnrec4.raw_row[6] = "Preserved CJ4";

  invalidateSheetContextCache();
  invalidateClientRelationalReconCache();
  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  // Fail loudly if ANY Google Sheets call is attempted
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Google Sheets called during Stage 9B-2b direct Recon writes") });
  await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  // 1. ensureReconTabExists creates '2612' from Template, sets A1 serial & DA1, updates tab_list[0]
  const createRes = await ensureReconTabExists({
    reconSheetId: fixture.reconSheetId,
    tabName: "2612",
    clientName: fixture.clientName,
    accountingPlatform: "Xero",
  });
  assert.equal(createRes.success, true);
  assert.equal(createRes.created, true);
  assert.equal(createRes.tabName, "2612");

  const period2612 = supabase.__getRows("bank_recon_periods").find((p) => p.month_key === "2612");
  assert.ok(period2612, "Period 2612 must exist in bank_recon_periods");
  assert.equal(period2612.accounting_platform, "Xero");
  assert.equal(period2612.is_complete, false);
  const tkiAfterCreate = supabase.__getRows("tenant_key_info")[0];
  assert.equal(tkiAfterCreate?.connector_state?.recon_meta?.tab_list?.[0]?.tab_name, "2612");

  // Idempotent second call returns alreadyExists: true
  const createAgain = await ensureReconTabExists({
    reconSheetId: fixture.reconSheetId,
    tabName: "2612",
    clientName: fixture.clientName,
  });
  assert.equal(createAgain.alreadyExists, true);
  assert.equal(createAgain.created, false);

  // 2. syncReconBankTransactions writes A3:J, Q3:Q, is_new green shading, preserves K..P, keeps unreconciled untouched
  const bankSyncRes = await syncReconBankTransactions({
    reconSheetId: fixture.reconSheetId,
    tabName: "2611",
    clientName: fixture.clientName,
    transactions: [
      {
        date: "2026-11-14",
        accountName: "Main Bank",
        payee: "PaperCo",
        particulars: "Supplies",
        reference: "REF-10",
        outAmount: "200.00",
        inAmount: "",
        category: "Other expenses",
        isNew: true,
      },
      {
        date: "2026-11-15",
        accountName: "Main Bank",
        payee: "ClientZ",
        particulars: "Retainer A",
        reference: "INV-22",
        outAmount: "",
        inAmount: "1500.00",
        category: "Revenue",
        isNew: false,
      },
      {
        date: "2026-11-16",
        accountName: "Main Bank",
        payee: "ClientZ",
        particulars: "Retainer B",
        reference: "INV-23",
        outAmount: "",
        inAmount: "1800.00",
        category: "Revenue",
        isNew: false,
      },
    ],
  });
  assert.equal(bankSyncRes.success, true);
  assert.equal(bankSyncRes.count, 3);

  const recAfterBank = supabase
    .__getRows("bank_recon_items")
    .filter((it) => it.month_key === "2611" && it.item_type === "reconciled")
    .sort((a, b) => a.row_index - b.row_index);
  assert.equal(recAfterBank.length, 3);
  assert.equal(recAfterBank[0].is_new, true);
  assert.equal(recAfterBank[1].is_new, false);
  assert.equal(recAfterBank[0].raw_row[10], "Preserved K3", "Cols K..P must be preserved during bank txn sync");
  const unrecStillIntact = supabase
    .__getRows("bank_recon_items")
    .filter((it) => it.month_key === "2611" && it.item_type === "unreconciled");
  assert.equal(unrecStillIntact.length, 1, "Unreconciled items must remain untouched during bank sync");

  // 3. updateReconTransactionCategory updates col Q & actuals_summary
  const catRes = await updateReconTransactionCategory({
    reconSheetId: fixture.reconSheetId,
    tabName: "2611",
    rowNum: 3,
    category: "Outgoings",
    clientName: fixture.clientName,
  });
  assert.equal(catRes.success, true);
  const recRow3AfterCat = supabase
    .__getRows("bank_recon_items")
    .find((it) => it.month_key === "2611" && it.item_type === "reconciled" && it.row_index === 3);
  assert.equal(recRow3AfterCat.category, "Outgoings");

  // 4. syncReconUnreconciledItems writes CD4:CI / CM4:CN, preserves CJ..CL, rebuilds PLAdds
  const unrecSyncRes = await syncReconUnreconciledItems({
    reconSheetId: fixture.reconSheetId,
    tabName: "2611",
    clientName: fixture.clientName,
    unreconciledItems: [
      {
        date: "2026-11-22",
        payee: "Hostinger",
        particulars: "Cloud VPS",
        outAmount: "240.00",
        plCategory: "600 - Office",
        vatApplies: "Yes",
      },
    ],
  });
  assert.equal(unrecSyncRes.success, true);
  assert.equal(unrecSyncRes.count, 1);
  const unrecAfterSync = supabase
    .__getRows("bank_recon_items")
    .filter((it) => it.month_key === "2611" && it.item_type === "unreconciled");
  assert.equal(unrecAfterSync.length, 1);
  assert.equal(unrecAfterSync[0].out_amount, 240);
  assert.equal(unrecAfterSync[0].raw_row[6], "Preserved CJ4", "Cols CJ..CL must be preserved");
  const rebuiltAfterUnrec = rebuildReconPlAddsGridFromPeriods({
    periods: supabase.__getRows("bank_recon_periods"),
  });
  assert.equal(rebuiltAfterUnrec[1][1], 200, "PLAdds Nov 26 must reflect 240 / 1.2 = 200 net");

  // 5. setReconDa1Platform switches Xero -> Quickbooks, flipping CZ:DA sign & PLAdds + unreconciled item interpretation
  const da1Res = await setReconDa1Platform({
    reconSheetId: fixture.reconSheetId,
    tabName: "2611",
    platform: "Quickbooks",
    clientName: fixture.clientName,
  });
  assert.equal(da1Res.success, true);
  assert.equal(da1Res.platform, "Quickbooks");
  const p2611AfterDa1 = supabase.__getRows("bank_recon_periods").find((p) => p.month_key === "2611");
  assert.equal(p2611AfterDa1.accounting_platform, "Quickbooks");
  assert.equal(p2611AfterDa1.pl_adds_json.find((x) => x.accountName === "600 - Office")?.amount, -200);
  const rebuiltAfterDa1 = rebuildReconPlAddsGridFromPeriods({
    periods: supabase.__getRows("bank_recon_periods"),
  });
  assert.equal(rebuiltAfterDa1[1][1], -200);

  // 6. dismissNewBankTransactions clears B3:P* shading & sets is_new = false while keeping non-tx bg colors
  const seededNotesGrid = {
    ...(p2611AfterDa1.notes_grid || {}),
    "0:2": "Keep header note",
    __bg_colors: {
      ...(p2611AfterDa1.notes_grid?.__bg_colors || {}),
      "0:2": { red: 0.9, green: 0.9, blue: 0.9 },
    },
  };
  await supabase
    .from("bank_recon_periods")
    .update({ notes_grid: seededNotesGrid })
    .eq("client_id", fixture.clientId)
    .eq("month_key", "2611");
  const dismissRes = await dismissNewBankTransactions({
    reconSheetId: fixture.reconSheetId,
    tabName: "2611",
    clientName: fixture.clientName,
  });
  assert.equal(dismissRes.success, true);
  const p2611AfterDismiss = supabase.__getRows("bank_recon_periods").find((p) => p.month_key === "2611");
  assert.deepEqual(p2611AfterDismiss.notes_grid.__bg_colors?.["0:2"], { red: 0.9, green: 0.9, blue: 0.9 });
  assert.equal(p2611AfterDismiss.notes_grid.__bg_colors?.["2:1"], undefined);
  assert.equal(
    supabase
      .__getRows("bank_recon_items")
      .some((it) => it.month_key === "2611" && it.item_type === "reconciled" && it.is_new),
    false
  );

  // 7. setReconMonthReadyStatus marks 2611 CR2 = false then true and updates learning map
  const readyOff = await setReconMonthReadyStatus({
    reconSheetId: fixture.reconSheetId,
    tabName: "2611",
    isComplete: false,
    clientName: fixture.clientName,
  });
  assert.equal(readyOff.isComplete, false);
  assert.equal(supabase.__getRows("bank_recon_learning_map").length, 0, "Learning map clears when CR2=false");
  const readyOn = await setReconMonthReadyStatus({
    reconSheetId: fixture.reconSheetId,
    tabName: "2611",
    isComplete: true,
    clientName: fixture.clientName,
  });
  assert.equal(readyOn.isComplete, true);
  const p2611Final = supabase.__getRows("bank_recon_periods").find((p) => p.month_key === "2611");
  assert.equal(p2611Final.is_complete, true);
  assert.deepEqual(p2611Final.raw_cr2, { value: true });
  assert.ok(supabase.__getRows("bank_recon_learning_map").some((r) => r.match_pattern === "clientz" && r.category === "Revenue"), "Learning map must rebuild on CR2=true");

  assert.equal(rawSheets.__calls.length, 0, "Zero Google Sheets calls permitted across all 7 direct Recon writers");
});

test("Non-cash unreconciled attribution: syncReconUnreconciledItems persists CD/CE, updates PLAdds, and preserves U3:X16 cash actuals", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  fixture.tables.pulse_recon_configs[0].pl_adds_grid = [
    ["Account", "Nov 26"],
    ["600 - Office", 0],
    ["[Total for month]", 0],
  ];

  invalidateSheetContextCache();
  invalidateClientRelationalReconCache();
  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Google Sheets called during non-cash direct Recon write") });
  await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  await syncReconBankTransactions({
    reconSheetId: fixture.reconSheetId,
    tabName: "2611",
    clientName: fixture.clientName,
    transactions: [
      {
        date: "2026-11-12",
        accountName: "Main Bank",
        payee: "Stationery Shop",
        particulars: "Paper & ink",
        reference: "REF-1",
        outAmount: "500.00",
        inAmount: "",
        category: "Other expenses",
        isNew: false,
      },
    ],
  });

  const periodBefore = supabase.__getRows("bank_recon_periods").find((p) => p.month_key === "2611");
  const actualsBefore = structuredClone(periodBefore.actuals_summary);

  const res = await syncReconUnreconciledItems({
    reconSheetId: fixture.reconSheetId,
    tabName: "2611",
    clientName: fixture.clientName,
    unreconciledItems: [
      {
        date: "2026-11-22",
        accountName: "Capital on Tap - Credit Card",
        isNonCash: true,
        payee: "Adobe Systems",
        particulars: "Creative Cloud",
        outAmount: "120.00",
        plCategory: "600 - Office",
        vatApplies: "Yes",
      },
    ],
  });
  assert.equal(res.success, true);

  const unrecRows = supabase
    .__getRows("bank_recon_items")
    .filter((it) => it.month_key === "2611" && it.item_type === "unreconciled");
  assert.equal(unrecRows.length, 1);
  assert.equal(unrecRows[0].account_name, "Capital on Tap - Credit Card");
  assert.equal(unrecRows[0].metadata?.isNonCash, true);
  assert.equal(unrecRows[0].raw_row[0], "Capital on Tap - Credit Card");
  assert.equal(unrecRows[0].raw_row[1], "Non-cash");

  const periodAfter = supabase.__getRows("bank_recon_periods").find((p) => p.month_key === "2611");
  assert.deepEqual(periodAfter.actuals_summary, actualsBefore, "U3:X16 cash actuals must be untouched by non-cash unreconciled items");
  const rebuiltNonCash = rebuildReconPlAddsGridFromPeriods({
    periods: supabase.__getRows("bank_recon_periods"),
  });
  assert.equal(rebuiltNonCash[1][1], 100, "PLAdds Nov 26 must reflect 120 / 1.2 = 100 net");

  // Round-trip via projectReconPeriodToGrid -> parseReconPeriodTab
  const projected = projectReconPeriodToGrid(periodAfter, unrecRows);
  const reparsed = parseReconPeriodTab({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    monthKey: "2611",
    grid: projected,
    notesGrid: periodAfter.notes_grid,
  });
  const reparsedUnrec = reparsed.items.find((it) => it.item_type === "unreconciled");
  assert.equal(reparsedUnrec.account_name, "Capital on Tap - Credit Card");
  assert.equal(reparsedUnrec.metadata?.isNonCash, true);
});

test("Non-cash isolation: performTransactionsUpdate isolates cash vs non-cash pools and keeps non-cash items out of nextBankTxns", () => {
  const res = performTransactionsUpdate({
    currentBankTxns: [
      {
        id: "cash_1",
        date: "2026-11-10",
        accountName: "Main Bank",
        payee: "Existing Cash",
        outAmount: 50,
        inAmount: 0,
        category: "Outgoings",
        isReconciled: true,
        source: "xero",
      },
      {
        id: "leaked_nc",
        date: "2026-11-12",
        accountName: "Capital on Tap - Credit Card",
        payee: "Old Non-Cash",
        outAmount: 30,
        inAmount: 0,
        isReconciled: false,
        isNonCash: true,
      },
    ],
    currentUnreconItems: [
      {
        id: "u_nc_1",
        date: "2026-11-12",
        accountName: "Capital on Tap - Credit Card",
        isNonCash: true,
        payee: "Adobe Systems",
        outAmount: 120,
        inAmount: 0,
        isNegative: true,
        plCategory: "IT Software",
      },
      {
        id: "u_cash_1",
        date: "2026-11-14",
        accountName: "Main Bank",
        isNonCash: false,
        payee: "Cloud Host",
        outAmount: 75,
        inAmount: 0,
        isNegative: true,
        plCategory: "IT Software",
      },
      {
        id: "u_legacy_1",
        date: "2026-11-16",
        accountName: "",
        payee: "Legacy Coffee",
        outAmount: 15,
        inAmount: 0,
        isNegative: true,
        plCategory: "Subsistence",
      },
    ],
    incomingApiTxns: [
      {
        id: "api_cash_1",
        date: "2026-11-10",
        accountName: "Main Bank",
        payee: "Existing Cash",
        outAmount: 50,
        inAmount: 0,
        source: "xero",
      },
      // Cash API tx with same payee/amount/date as non-cash unreconciled MUST NOT clear u_nc_1
      {
        id: "api_cash_lookalike",
        date: "2026-11-12",
        accountName: "Main Bank",
        payee: "Adobe Systems",
        outAmount: 120,
        inAmount: 0,
        source: "xero",
      },
    ],
    incomingNonCashTxns: [
      // Non-cash API tx with same payee/amount/date as explicitly-cash unreconciled MUST NOT clear u_cash_1
      {
        id: "api_nc_lookalike",
        date: "2026-11-14",
        accountName: "Capital on Tap - Credit Card",
        payee: "Cloud Host",
        outAmount: 75,
        inAmount: 0,
        isNonCash: true,
        source: "xero",
      },
      // Non-cash API tx CAN clear legacy untagged row
      {
        id: "api_nc_legacy",
        date: "2026-11-16",
        accountName: "Capital on Tap - Credit Card",
        payee: "Legacy Coffee",
        outAmount: 15,
        inAmount: 0,
        isNonCash: true,
        source: "xero",
      },
    ],
    defaultAccount: "Main Bank",
  });

  // u_nc_1 and u_cash_1 must BOTH survive; only u_legacy_1 cleared by api_nc_legacy
  assert.equal(res.matchedNonCashCount, 1);
  assert.equal(res.matchedFromUnreconCount, 0);
  assert.deepEqual(res.nextUnreconItems.map((u) => u.id), ["u_nc_1", "u_cash_1"]);
  assert.equal(res.nextBankTxns.some((t) => t.isNonCash === true || t.id === "leaked_nc"), false, "No non-cash items allowed in nextBankTxns");

  // Now test matching u_nc_1 via matching incomingNonCashTxns
  const res2 = performTransactionsUpdate({
    currentBankTxns: res.nextBankTxns,
    currentUnreconItems: res.nextUnreconItems,
    incomingApiTxns: [],
    incomingNonCashTxns: [
      {
        id: "api_nc_adobe",
        date: "2026-11-12",
        accountName: "Capital on Tap - Credit Card",
        payee: "Adobe Systems",
        outAmount: 120,
        inAmount: 0,
        isNonCash: true,
        source: "xero",
      },
    ],
    defaultAccount: "Main Bank",
  });
  assert.equal(res2.matchedNonCashCount, 1);
  assert.deepEqual(res2.nextUnreconItems.map((u) => u.id), ["u_cash_1"]);
});

test("didPersistedUnreconItemsChange tracks accountName/isNonCash while ignoring unchanged legacy rows", () => {
  const legacyRaw = [["", "", "12-Nov-26", "Vercel", "Hosting", "-30.16", "", "", "", "IT Software", "No"]];
  const legacyParsed = [
    {
      date: "12-Nov-26",
      accountName: "",
      isNonCash: false,
      payee: "Vercel",
      particulars: "Hosting",
      outAmount: 30.16,
      inAmount: 0,
      isNegative: true,
      plCategory: "IT Software",
      vatApplies: "No",
    },
  ];
  assert.equal(didPersistedUnreconItemsChange(legacyRaw, legacyParsed, false), false);

  const taggedParsed = [{ ...legacyParsed[0], accountName: "Capital on Tap - Credit Card", isNonCash: true }];
  assert.equal(didPersistedUnreconItemsChange(legacyRaw, taggedParsed, false), true);

  const taggedRaw = [["Capital on Tap - Credit Card", "Non-cash", "12-Nov-26", "Vercel", "Hosting", "-30.16", "", "", "", "IT Software", "No"]];
  assert.equal(didPersistedUnreconItemsChange(taggedRaw, taggedParsed, false), false);
});

test("enrichUnreconciledItemPredictions with isNonCash=true predicts P&L category & VAT for both outflows and refunds", async () => {
  const existingTxns = [
    {
      date: "2026-11-01",
      payee: "Adobe Systems",
      particulars: "Software",
      outAmount: 60,
      inAmount: 0,
      category: "Outgoings",
      plCategory: "IT Software",
      vatApplies: "Yes",
    },
    {
      date: "2026-11-02",
      payee: "Adobe Systems",
      particulars: "Software",
      outAmount: 60,
      inAmount: 0,
      category: "Outgoings",
      plCategory: "IT Software",
      vatApplies: "Yes",
    },
  ];
  const items = [
    { id: "out_1", date: "2026-11-20", payee: "Adobe Systems", particulars: "Monthly plan", outAmount: 60, inAmount: 0, isNegative: true },
    { id: "ref_1", date: "2026-11-21", payee: "Adobe Systems", particulars: "Refund", outAmount: 0, inAmount: 30, isNegative: false },
  ];

  const enriched = await enrichUnreconciledItemPredictions({
    items,
    plAccountOptions: ["IT Software", "Office"],
    existingTransactions: existingTxns,
    isNonCash: true,
  });

  assert.equal(enriched.length, 2);
  for (const it of enriched) {
    assert.equal(it.isNonCash, true);
    assert.equal(it.category, "");
    assert.equal(it.cashflowCategory, "");
    assert.equal(it.plCategory, "IT Software");
    assert.equal(it.vatApplies, "Yes");
    assert.equal(it.isPlSuggested, true);
  }
});

test("Live relational recon hydration replaces stale 2025 Template comparisons with live Cash + Salaries R73/R74/R75", () => {
  const nov25Serial = utcYmdToSerial(2025, 11, 1); // 45962
  const nov26Serial = utcYmdToSerial(2026, 11, 1); // 46327
  const apr25Serial = utcYmdToSerial(2025, 4, 1); // 45748

  const grid = Array.from({ length: 65 }, () => []);
  grid[0][0] = nov25Serial; // Stale A1 from Template
  // U3:X16 actuals (net = in - out)
  grid[2][20] = "Revenue"; grid[2][23] = 86287.11;
  grid[3][20] = "Outgoings"; grid[3][23] = -7681.44;
  grid[4][20] = "Contractors"; grid[4][23] = -22246.82;
  grid[5][20] = "Direct costs"; grid[5][23] = 0;
  grid[6][20] = "Dividends"; grid[6][23] = -7000;
  grid[7][20] = "Salaries"; grid[7][23] = -12915.24;
  grid[8][20] = "PAYE"; grid[8][23] = -5483.06;
  grid[9][20] = "Pension"; grid[9][23] = -513.66;
  grid[10][20] = "Transfer"; grid[10][23] = -941.25;
  grid[11][20] = "Corp tax"; grid[11][23] = 0;
  grid[12][20] = "VAT"; grid[12][23] = -16258.75;
  grid[13][20] = "Non-operating income"; grid[13][23] = 500;
  grid[14][20] = "Non-operating expenses"; grid[14][23] = -125;

  // Stale 2025 Template U20:X65 snapshot
  grid[20][22] = "Cashflow"; grid[20][23] = "Above";
  grid[21][20] = "Revenue:"; grid[21][22] = 16632.88; grid[21][23] = 0;
  grid[22][23] = -16632.88;
  grid[24][20] = "Salaries total:"; grid[24][22] = 7694.58; grid[24][23] = 0;
  grid[25][23] = -7694.58;
  grid[27][21] = "Payroll"; grid[27][22] = 6122.23; grid[27][23] = 0;
  grid[28][23] = -6122.23;
  grid[29][21] = "PAYE"; grid[29][22] = 1436.66; grid[29][23] = 0;
  grid[30][23] = -1436.66;
  grid[31][21] = "Pension"; grid[31][22] = 135.69; grid[31][23] = 0;
  grid[32][23] = -135.69;
  grid[52][20] = "Corp tax + VAT:"; grid[52][22] = 6261.58; grid[52][23] = 0;
  grid[53][20] = "(Compared to Transfer amount)"; grid[53][23] = -6261.58;
  grid[58][20] = "Non-operating income:"; grid[58][22] = 10; grid[58][23] = 0;
  grid[59][23] = -10;
  grid[61][20] = "Non-operating expenses:"; grid[61][22] = 20; grid[61][23] = 0;
  grid[62][23] = -20;

  const cashValuesGrid = Array.from({ length: 30 }, () => []);
  cashValuesGrid[0][1] = apr25Serial;
  cashValuesGrid[0][20] = nov26Serial;
  cashValuesGrid[5][0] = "Confirmed cash incoming"; cashValuesGrid[5][20] = 86287.11;
  cashValuesGrid[7][0] = "Salaries outgoing"; cashValuesGrid[7][20] = -19278.02;
  cashValuesGrid[9][0] = "Dividends as salary outgoing"; cashValuesGrid[9][20] = -7000;
  cashValuesGrid[11][0] = "Contractors outgoing"; cashValuesGrid[11][20] = -23426.63;
  cashValuesGrid[13][0] = "Direct costs outgoing"; cashValuesGrid[13][20] = 0;
  cashValuesGrid[15][0] = "Other expenses outgoing"; cashValuesGrid[15][20] = -11276.63;
  cashValuesGrid[18][0] = "Corporation tax"; cashValuesGrid[18][20] = -9166;
  cashValuesGrid[20][0] = "VAT"; cashValuesGrid[20][20] = -8414.17;
  cashValuesGrid[23][0] = "Non-operating income"; cashValuesGrid[23][20] = 500;
  cashValuesGrid[25][0] = "Non-operating expenses"; cashValuesGrid[25][20] = -100;

  const salCol19 = String(11 + 19 * 7);
  const salariesRollups = {
    rows: {
      "0": { [salCol19]: nov26Serial },
      "72": { [salCol19]: 13281.3 },
      "73": { [salCol19]: 5483.06 },
      "74": { [salCol19]: 513.66 },
    },
  };

  hydrateLiveReconPeriodGrid({
    monthKey: "2611",
    valuesGrid: grid,
    cashValuesGrid,
    salariesRollups,
    tenantKeyInfo: { fy_start_date: apr25Serial, vat_rate: 0.2 },
  });

  assert.equal(grid[0][0], nov26Serial);
  assert.equal(grid[24][22], 19278.02);
  assert.equal(grid[24][23], 18911.96);
  assert.equal(grid[25][23], -366.06);
  assert.equal(grid[27][22], 13281.3);
  assert.equal(grid[27][23], 12915.24);
  assert.equal(grid[28][23], -366.06);
  assert.equal(grid[29][22], 5483.06);
  assert.equal(grid[29][23], 5483.06);
  assert.equal(grid[30][23], 0);
  assert.equal(grid[31][22], 513.66);
  assert.equal(grid[31][23], 513.66);
  assert.equal(grid[32][23], 0);
  assert.equal(grid[53][20], "(Compared to Transfer amount)", "Row 54 label must be preserved");
  assert.equal(grid[53][23], -16638.92);
  assert.equal(grid[58][22], 500);
  assert.equal(grid[58][23], 500);
  assert.equal(grid[59][23], 0);
  assert.equal(grid[61][22], 100);
  assert.equal(grid[61][23], 125);
  assert.equal(grid[62][23], 25);
});

test("Live relational recon hydration builds Revenue (>56 rows), Contractors (OutgNotes sorted), Direct costs & clears stale #N/A / Matched IDs", () => {
  const apr25Serial = utcYmdToSerial(2025, 4, 1);
  const grid = Array.from({ length: 110 }, () => []);
  // Seed stale Template rows with #N/A and stale Matched? IDs
  grid[4][31] = "99";
  grid[4][34] = "#N/A";
  grid[4][41] = 1;
  grid[4][42] = "Matched";
  grid[4][51] = "88";
  grid[4][54] = "Stale Nov 25 Contractor";
  grid[48][54] = "Stale Nov 25 Direct Cost";
  // Live bank transactions in A3:Q
  grid[2] = ["", 46340, "Main Bank", "Client 1", "Inv 1", "", "INV-1", "", "", 1200, "", "", "", "", "", "", "Revenue"];
  grid[3] = ["", 46341, "Main Bank", "Builder Co", "Nov Bill", "", "BILL-1", "", 600, "", "", "", "", "", "", "", "Contractors"];
  grid[4][1] = 46342;
  grid[4][3] = "Print Shop";
  grid[4][8] = 240;
  grid[4][16] = "Direct costs";

  // Build 62 confirmed jobs (tests >56 row capacity up to 100 rows) + 1 retainer child row + 1 direct cost
  const confirmedJobs = [];
  const invoices = [];
  for (let i = 1; i <= 62; i++) {
    const jid = `job-${i}`;
    confirmedJobs.push({
      id: jid,
      tab_type: "confirmed",
      sheet_row_num: i + 1,
      customer_name: `Customer ${i}`,
      job_name: `Project ${i}`,
      job_type: "Project",
      vat_applicable: "Yes",
      revenue: 1000,
      direct_costs: 0,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      raw_cells: [],
    });
    invoices.push({
      job_id: jid,
      row_offset: 0,
      slot_index: 0,
      amount: 1000,
      invoice_ref: `INV-${i}`,
      send_date: "2026-11-05",
      days_to_pay: 5,
      status: "Paid",
      raw_cells: [],
    });
  }
  // Retainer parent + child row (child row must emit blank type)
  confirmedJobs.push({
    id: "ret-1",
    tab_type: "confirmed",
    sheet_row_num: 70,
    customer_name: "Retainer Co",
    job_name: "Monthly Retainer",
    job_type: "Retainer",
    vat_applicable: "No",
    revenue: 500,
    direct_costs: 200,
    start_date: "2026-11-01",
    end_date: "2026-12-31",
    raw_cells: [],
  });
  invoices.push({
    job_id: "ret-1",
    row_offset: 1,
    slot_index: 0,
    amount: 500,
    invoice_ref: "RET-1",
    send_date: "2026-11-01",
    days_to_pay: 10,
    status: "Sent",
    raw_cells: [],
  });
  const expenses = [
    {
      job_id: "ret-1",
      row_offset: 1,
      slot_index: 0,
      description: "Subcontractor Print",
      amount: 200,
      vat_applicable: "Yes",
      received_date: "2026-11-10",
      days_to_pay: 5,
      status: "Paid",
      raw_cells: [],
    },
  ];

  const outgoingItems = [
    {
      id: "outg-13",
      sheet_row_num: 13,
      name: "Contractor A",
      vat_applicable: "Yes",
      monthly_ym_amounts: { "2026-10": 1000, "2026-11": 500 },
    },
  ];
  const contractorEntries = [
    {
      outgoing_item_id: "outg-13",
      sheet_row_num: 13,
      period_ym: "2026-11",
      block_order: 0,
      external_app_id: "APP-LATE-REC",
      amount: 500,
      status: "Paid",
      received_date: "2026-11-20",
      payment_date: "2026-11-25",
      description: "Later Rec Entry",
    },
    {
      outgoing_item_id: "outg-13",
      sheet_row_num: 13,
      period_ym: "2026-10",
      block_order: 0,
      external_app_id: "APP-EARLY-REC",
      amount: 1000,
      status: "Paid",
      received_date: "2026-10-31",
      payment_date: "2026-11-15",
      description: "",
    },
  ];

  const hydrationMeta = {};
  hydrateLiveReconPeriodGrid({
    monthKey: "2611",
    valuesGrid: grid,
    cashValuesGrid: [["", apr25Serial]],
    jobsBundle: { confirmedJobs, invoices, expenses, retainerPeriods: [] },
    inputsBundle: { outgoingItems, contractorEntries },
    tenantKeyInfo: { fy_start_date: apr25Serial, vat_rate: 0.2 },
    outMeta: hydrationMeta,
  });

  // Out-of-band hydration metadata exposes explicit vendor + description + jobType without altering grid cells
  assert.equal(hydrationMeta.contractorRows?.length, 2);
  assert.deepEqual(hydrationMeta.contractorRows[0], {
    vendor: "Contractor A",
    description: "",
    externalAppId: "APP-EARLY-REC",
  });
  assert.deepEqual(hydrationMeta.contractorRows[1], {
    vendor: "Contractor A",
    description: "Later Rec Entry",
    externalAppId: "APP-LATE-REC",
  });
  assert.equal(hydrationMeta.directCostRows?.length, 1);
  assert.deepEqual(hydrationMeta.directCostRows[0], {
    description: "Subcontractor Print",
    externalAppId: "",
    jobType: "",
    expenseUuid: null,
    jobUuid: "ret-1",
    receivedDate: "2026-11-10",
    daysToPay: 5,
    status: "Paid",
    isEditableTiming: false,
  });

  // Bank sides hydrated & stale Matched? IDs cleared
  assert.equal(grid[4][26], "Client 1");
  assert.equal(grid[4][31], "");
  assert.equal(grid[4][46], "Builder Co");
  assert.equal(grid[4][51], "");
  assert.equal(grid[48][46], "Print Shop");

  // Revenue Pulse: 62 projects + 1 retainer child = 63 rows (> 56 row old cap!)
  assert.equal(grid[4][34], "Customer 1");
  assert.equal(grid[65][34], "Customer 62");
  assert.equal(grid[66][34], "Retainer Co");
  assert.equal(grid[66][36], "", "Retainer child row Type must be blank");
  assert.equal(grid[66][41], 63);
  assert.equal(grid[4][42], "", "Stale Matched? must be cleared");

  // Contractors Pulse: sorted ascending by rec_date (Oct 31 before Nov 20), description fallback to contractorName
  assert.equal(grid[4][56], "Contractor A");
  assert.equal(grid[4][57], "APP-EARLY-REC");
  assert.equal(grid[4][58], 1200);
  assert.equal(grid[5][56], "Later Rec Entry");
  assert.equal(grid[5][57], "APP-LATE-REC");
  assert.equal(grid[5][58], 600);

  // Direct Costs Pulse: row 49 (r0 = 48)
  assert.equal(grid[48][54], "Retainer Co");
  assert.equal(grid[48][56], "Subcontractor Print");
  assert.equal(grid[48][57], "", "Retainer child row Type/Ref must be blank");
  assert.equal(grid[48][58], 240);

  // Also verify preloadClientRelationalJobsBundle shape (`jobsByTab.Confirmed`, `invoicesByJobId`, `expensesByJobId`, `relLookup`)
  const bundleShapeGrid = Array.from({ length: 110 }, () => []);
  const invByJob = new Map();
  for (const inv of invoices) {
    if (!invByJob.has(inv.job_id)) invByJob.set(inv.job_id, []);
    invByJob.get(inv.job_id).push(inv);
  }
  const expByJob = new Map();
  for (const exp of expenses) {
    if (!expByJob.has(exp.job_id)) expByJob.set(exp.job_id, []);
    expByJob.get(exp.job_id).push(exp);
  }
  hydrateLiveReconPeriodGrid({
    monthKey: "2611",
    valuesGrid: bundleShapeGrid,
    cashValuesGrid: [["", apr25Serial]],
    jobsBundle: {
      jobsByTab: { Confirmed: confirmedJobs },
      invoicesByJobId: invByJob,
      expensesByJobId: expByJob,
      retainerPeriodsByJobId: new Map(),
      relLookup: {},
    },
    inputsBundle: { outgoingItems, contractorEntries },
    tenantKeyInfo: { fy_start_date: apr25Serial, vat_rate: 0.2 },
  });
  assert.equal(bundleShapeGrid[4][34], "Customer 1");
  assert.equal(bundleShapeGrid[66][34], "Retainer Co");
  assert.equal(bundleShapeGrid[48][54], "Retainer Co");
});

test("ensureReconTabExistsDirect sanitizes stale Template comparisons/breakdowns and sets exact A1 serial with zero Sheets calls", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const nov25Serial = utcYmdToSerial(2025, 11, 1);
  const dec26Serial = utcYmdToSerial(2026, 12, 1);

  const tplGrid = Array.from({ length: 65 }, () => []);
  tplGrid[0][0] = nov25Serial;
  tplGrid[20][22] = "Cashflow"; tplGrid[20][23] = "Above";
  tplGrid[24][20] = "Salaries total:"; tplGrid[24][22] = 7694.58; tplGrid[24][23] = 0;
  tplGrid[25][23] = -7694.58;
  tplGrid[27][21] = "Payroll"; tplGrid[27][22] = 6122.23; tplGrid[27][23] = 0;
  tplGrid[4][34] = "Stale Nov 25 Customer";
  tplGrid[4][38] = 3600;
  fixture.tables.pulse_recon_configs[0].template_meta = { values_grid: tplGrid, notes_grid: {} };

  // Seed Dec 26 Cash & Salaries data in fixture
  const dec26CashCol = 21; // m=20 (Apr 25 + 20 months = Dec 26)
  const cashSalariesRow = fixture.tables.pulse_cashflow_lines.find((r) => r.line_label === "Salaries outgoing");
  if (cashSalariesRow) {
    cashSalariesRow.monthly_values[dec26CashCol - 1] = -18873.8;
  }
  const salCol20 = String(11 + 20 * 7);
  fixture.tables.pulse_nb_to_find[0].salaries_rollups.rows["0"][salCol20] = dec26Serial;
  fixture.tables.pulse_nb_to_find[0].salaries_rollups.rows["72"] = { [salCol20]: 12717.8 };
  fixture.tables.pulse_nb_to_find[0].salaries_rollups.rows["73"] = { [salCol20]: 5881.46 };
  fixture.tables.pulse_nb_to_find[0].salaries_rollups.rows["74"] = { [salCol20]: 274.54 };

  invalidateSheetContextCache();
  invalidateClientRelationalReconCache();
  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Google Sheets called during ensureReconTabExists") });

  const createRes = await ensureReconTabExists({
    reconSheetId: fixture.reconSheetId,
    tabName: "2612",
    clientName: fixture.clientName,
  });
  assert.equal(createRes.created, true);
  assert.equal(rawSheets.__calls.length, 0);

  const p2612 = supabase.__getRows("bank_recon_periods").find((p) => p.month_key === "2612");
  assert.ok(p2612, "2612 period row must exist");
  assert.equal(p2612.period_frame?.headerRows?.[0]?.[0], dec26Serial);
  const payrollComp = (p2612.comparisons_json || []).find((r) => r.cells?.[1] === "Payroll");
  assert.equal(payrollComp?.cells?.[2], 12717.8);
  const staleRev = (p2612.breakdowns_json?.revenue || []).slice(1).find((r) => r.cells?.[9] === "Stale Nov 25 Customer");
  assert.equal(staleRev, undefined, "Stale Template revenue row must be cleared");

  // Also test sanitizeReconTemplateCloneGrid directly
  const cloneTest = Array.from({ length: 10 }, () => []);
  cloneTest[0][0] = nov25Serial;
  cloneTest[4][34] = "Stale";
  sanitizeReconTemplateCloneGrid(cloneTest, "2612");
  assert.equal(cloneTest[0][0], dec26Serial);
  assert.equal(cloneTest[4][34], "");
});

test("resolveTargetBankTxnRow handles exact match, shifted-row relocation, duplicate lines, and conflicts", () => {
  const mkRow = (date, acc, payee, part, ref, outAmt, inAmt, cat) => [
    date, date, acc, payee, part, ref, "", "", outAmt, inAmt, "", "", "", "", "", "", cat,
  ];
  // 0-indexed grid rows; row 24 -> idx 23, row 31 -> idx 30
  const grid = Array.from({ length: 35 }, () => []);
  grid[23] = mkRow("18-Nov-26", "Current Account", "HMRC", "HMRC", "", 1522.24, "", "Transfer");
  grid[30] = mkRow("10-Nov-26", "Current Account", "Capsule", "DEB", "DEB", 19.8, "", "Outgoings");
  grid[16] = mkRow("23-Nov-26", "Current Account", "Love Admin", "DD", "DD", 17, "", "Outgoings");
  grid[18] = mkRow("23-Nov-26", "Current Account", "Love Admin", "DD", "DD", 17, "", "Outgoings");
  grid[19] = mkRow("24-Nov-26", "Current Account", "Vendor X", "Part A", "", 50, "", "Outgoings");
  grid[20] = mkRow("24-Nov-26", "Current Account", "Vendor X", "Part B", "", 50, "", "Contractors");

  // 1. Exact match at requestedRowNum
  const exactRes = resolveTargetBankTxnRow(grid, 24, {
    date: "18-Nov-26",
    accountName: "Current Account",
    payee: "HMRC",
    outAmount: 1522.24,
    inAmount: 0,
  });
  assert.deepEqual(exactRes, { rowNum: 24, rowOrderChanged: false, verified: true, conflict: false });

  // 2. Orinoco shifted-row scenario: browser sends stale rowNum 31 for HMRC -> resolves row 24, not Capsule
  const shiftedRes = resolveTargetBankTxnRow(grid, 31, {
    date: "18-Nov-26",
    accountName: "Current Account",
    payee: "HMRC",
    particulars: "HMRC",
    outAmount: 1522.24,
    inAmount: 0,
    previousCategory: "Transfer",
  });
  assert.deepEqual(shiftedRes, { rowNum: 24, rowOrderChanged: true, verified: true, conflict: false });

  // 3. Identical duplicate lines (Love Admin £17) resolve to closest row when shifted
  const dupRes = resolveTargetBankTxnRow(grid, 20, {
    date: "23-Nov-26",
    accountName: "Current Account",
    payee: "Love Admin",
    particulars: "DD",
    reference: "DD",
    outAmount: 17,
    inAmount: 0,
    previousCategory: "Outgoings",
  });
  assert.equal(dupRes.conflict, false);
  assert.equal(dupRes.rowNum, 19);
  assert.equal(dupRes.rowOrderChanged, true);

  // 4. Not found -> conflict
  const missingRes = resolveTargetBankTxnRow(grid, 31, {
    date: "18-Nov-26",
    payee: "Nonexistent Payee",
    outAmount: 999.99,
    inAmount: 0,
  });
  assert.equal(missingRes.conflict, true);
  assert.equal(missingRes.reason, "not_found");

  // 5. Ambiguous partial match -> conflict
  const ambigRes = resolveTargetBankTxnRow(grid, 31, {
    date: "24-Nov-26",
    payee: "Vendor X",
    outAmount: 50,
    inAmount: 0,
  });
  assert.equal(ambigRes.conflict, true);
  assert.equal(ambigRes.reason, "ambiguous");
});

test("updateReconTransactionCategory relocates shifted row by expectedTx, isolates single-row upsert, and throws 409 on mismatch", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  invalidateSheetContextCache();
  invalidateClientRelationalReconCache();
  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Google Sheets called in pure_relational mode") });

  await syncReconBankTransactions({
    reconSheetId: fixture.reconSheetId,
    tabName: "2611",
    clientName: fixture.clientName,
    transactions: [
      {
        date: "2026-11-18",
        accountName: "Main Bank",
        payee: "HMRC",
        particulars: "HMRC",
        reference: "",
        outAmount: "1522.24",
        inAmount: "",
        category: "Transfer",
        isReconciled: true,
      },
      {
        date: "2026-11-10",
        accountName: "Main Bank",
        payee: "Capsule",
        particulars: "DEB",
        reference: "DEB",
        outAmount: "19.80",
        inAmount: "",
        category: "Outgoings",
        isReconciled: true,
      },
    ],
  });

  // Backdate Capsule's updated_at to verify single-row upsert leaves unrelated rows untouched
  const itemsBefore = supabase
    .__getRows("bank_recon_items")
    .filter((it) => it.month_key === "2611" && it.item_type === "reconciled");
  const hmrcBefore = itemsBefore.find((it) => it.payee === "HMRC");
  const capsuleBefore = itemsBefore.find((it) => it.payee === "Capsule");
  assert.equal(hmrcBefore.row_index, 3);
  assert.equal(capsuleBefore.row_index, 4);
  const hmrcPrevUpdatedAt = hmrcBefore.updated_at;
  const capsulePrevUpdatedAt = capsuleBefore.updated_at;
  await new Promise((r) => setTimeout(r, 15));

  // Send stale rowNum=4 (Capsule's row) with expectedTx for HMRC -> must relocate to row 3
  const res = await updateReconTransactionCategory({
    reconSheetId: fixture.reconSheetId,
    tabName: "2611",
    rowNum: 4,
    category: "PAYE",
    expectedTx: {
      date: "2026-11-18",
      accountName: "Main Bank",
      payee: "HMRC",
      particulars: "HMRC",
      outAmount: "1522.24",
      inAmount: "",
      previousCategory: "Transfer",
    },
    clientName: fixture.clientName,
  });

  assert.equal(res.success, true);
  assert.equal(res.rowNum, 3);
  assert.equal(res.requestedRowNum, 4);
  assert.equal(res.rowOrderChanged, true);

  const itemsAfter = supabase
    .__getRows("bank_recon_items")
    .filter((it) => it.month_key === "2611" && it.item_type === "reconciled");
  const hmrcAfter = itemsAfter.find((it) => it.row_index === 3);
  const capsuleAfter = itemsAfter.find((it) => it.row_index === 4);
  assert.equal(hmrcAfter.category, "PAYE");
  assert.notEqual(hmrcAfter.updated_at, hmrcPrevUpdatedAt, "Target row must be updated");
  assert.equal(capsuleAfter.category, "Outgoings", "Capsule must remain Outgoings");
  assert.equal(capsuleAfter.updated_at, capsulePrevUpdatedAt, "Unrelated row must not be re-upserted");

  // Unmatched expectedTx must fail with 409 RECON_ROW_MISMATCH and mutate nothing
  await assert.rejects(
    () =>
      updateReconTransactionCategory({
        reconSheetId: fixture.reconSheetId,
        tabName: "2611",
        rowNum: 4,
        category: "Salaries",
        expectedTx: {
          date: "2026-11-15",
          payee: "Deleted Tx",
          outAmount: "99.00",
          inAmount: "",
        },
        clientName: fixture.clientName,
      }),
    (err) => err?.statusCode === 409 && err?.code === "RECON_ROW_MISMATCH"
  );
  assert.equal(
    supabase
      .__getRows("bank_recon_items")
      .find((it) => it.month_key === "2611" && it.item_type === "reconciled" && it.row_index === 4)?.category,
    "Outgoings"
  );
});

test("fetchClientReconciledBankTransactions returns descending date order matching performTransactionsUpdate", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  invalidateSheetContextCache();
  invalidateClientRelationalReconCache();
  resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  const { saveIntegrationTokens } = await import("../../services/vaultService.js");
  const prevEncKey = process.env.INTEGRATION_ENCRYPTION_KEY;
  const origFetch = globalThis.fetch;

  try {
    process.env.INTEGRATION_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    await saveIntegrationTokens({
      clientKey: fixture.clientName,
      clientName: fixture.clientName,
      masterSheetId: fixture.masterSheetId,
      tool: "xero",
      tokens: { accessToken: "tok-test", refreshToken: "ref-test", expiresIn: 1800 },
      metadata: { tenantId: "xero-tenant-1", tenantName: "Mock Org" },
    });

    const bankAccId = "00000000-0000-4000-8000-000000000111";
    globalThis.fetch = async (url) => {
      const u = String(url || "");
      if (u.includes("/Accounts")) {
        const accBody = {
          Accounts: [{ AccountID: bankAccId, Name: "Main Bank", Code: "090", Type: "BANK", Status: "ACTIVE" }],
        };
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => accBody,
          text: async () => JSON.stringify(accBody),
        };
      }
      if (u.includes("/BankTransactions")) {
        // Return ascending dates from API to verify service sorts descending
        const body = {
          BankTransactions: [
            {
              BankTransactionID: "tx-1",
              Type: "SPEND",
              DateString: "2026-11-01T00:00:00",
              Total: 25.0,
              IsReconciled: true,
              BankAccount: { AccountID: bankAccId, Name: "Main Bank" },
              Contact: { Name: "Early Supplier" },
              Reference: "R1",
            },
            {
              BankTransactionID: "tx-2",
              Type: "SPEND",
              DateString: "2026-11-30T00:00:00",
              Total: 150.0,
              IsReconciled: true,
              BankAccount: { AccountID: bankAccId, Name: "Main Bank" },
              Contact: { Name: "Late Supplier" },
              Reference: "R2",
            },
          ],
        };
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      }
      if (u.includes("/Payments")) {
        const payBody = { Payments: [] };
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => payBody,
          text: async () => JSON.stringify(payBody),
        };
      }
      if (u.includes("/BankTransfers")) {
        const trfBody = { BankTransfers: [] };
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => trfBody,
          text: async () => JSON.stringify(trfBody),
        };
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    const res = await fetchClientReconciledBankTransactions({
      clientName: fixture.clientName,
      masterSheetId: fixture.masterSheetId,
      reconSheetId: fixture.reconSheetId,
      monthKey: "2026-11",
    });
    assert.equal(res.success, true);
    assert.equal(res.transactions.length, 2);
    assert.equal(res.transactions[0].date, "2026-11-30");
    assert.equal(res.transactions[1].date, "2026-11-01");

    // Verify immediate performTransactionsUpdate produces identical order and didPersistedBankTxnsChange === false
    const rawTxRows = res.transactions.map((t) => [
      t.date,
      t.date,
      t.accountName,
      t.payee,
      t.particulars,
      t.reference,
      "",
      "",
      String(t.outAmount || ""),
      String(t.inAmount || ""),
      "", "", "", "", "", "",
      t.category,
    ]);
    const mergeRes = performTransactionsUpdate({
      currentBankTxns: res.transactions,
      currentUnreconItems: [],
      incomingApiTxns: res.transactions,
      defaultAccount: "Main Bank",
    });
    assert.equal(didPersistedBankTxnsChange(rawTxRows, mergeRes.nextBankTxns), false);
  } finally {
    globalThis.fetch = origFetch;
    if (prevEncKey === undefined) delete process.env.INTEGRATION_ENCRYPTION_KEY;
    else process.env.INTEGRATION_ENCRYPTION_KEY = prevEncKey;
  }
});

test("Xero pagination & LineItems extraction: fetchClientReconciledBankTransactions passes page=1..N, preserves LineItems particulars and GL accountCode", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  invalidateSheetContextCache();
  invalidateClientRelationalReconCache();
  resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  const { saveIntegrationTokens } = await import("../../services/vaultService.js");
  const prevEncKey = process.env.INTEGRATION_ENCRYPTION_KEY;
  const origFetch = globalThis.fetch;

  try {
    process.env.INTEGRATION_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    await saveIntegrationTokens({
      clientKey: fixture.clientName,
      clientName: fixture.clientName,
      masterSheetId: fixture.masterSheetId,
      tool: "xero",
      tokens: { accessToken: "tok-test", refreshToken: "ref-test", expiresIn: 1800 },
      metadata: { tenantId: "xero-tenant-1", tenantName: "Mock Org" },
    });

    const bankAccId = "00000000-0000-4000-8000-000000000222";
    const requestedUrls = [];
    const makeJsonRes = (body) => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => body,
      text: async () => JSON.stringify(body),
    });

    globalThis.fetch = async (url) => {
      const u = String(url || "");
      requestedUrls.push(u);
      if (u.includes("/Accounts")) {
        return makeJsonRes({
          Accounts: [{ AccountID: bankAccId, Name: "Main Bank", Code: "700", Type: "BANK", Status: "ACTIVE" }],
        });
      }
      if (u.includes("/BankTransactions")) {
        assert.match(u, /[?&]page=\d+/);
        const pageNum = Number(u.match(/[?&]page=(\d+)/)?.[1] || 1);
        if (pageNum === 1) {
          const page1Batch = Array.from({ length: 100 }, (_, i) => {
            if (i === 0) {
              return {
                BankTransactionID: "bt-ringgo",
                Type: "SPEND",
                DateString: "2026-09-16T00:00:00",
                Total: 20.1,
                IsReconciled: true,
                BankAccount: { AccountID: bankAccId, Name: "Main Bank" },
                Contact: { Name: "Ringgo" },
                Reference: "",
                LineItems: [{ Description: "Parking - No Documentation", AccountCode: "493" }],
              };
            }
            if (i === 1) {
              return {
                BankTransactionID: "bt-xero",
                Type: "SPEND",
                DateString: "2026-09-28T00:00:00",
                Total: 87.6,
                IsReconciled: true,
                BankAccount: { AccountID: bankAccId, Name: "Main Bank" },
                Contact: { Name: "Xero" },
                Reference: "",
                LineItems: [
                  { Description: "Thomas Wright. Monthly Subscription, Ignite", AccountCode: "835" },
                  { Description: "Rascal Ventures. Monthly Subscription, Grow", AccountCode: "463" },
                  { Description: "Rascal Ventures. Monthly Subscription, Grow", AccountCode: "463" },
                ],
              };
            }
            return {
              BankTransactionID: `bt-fill-${i}`,
              Type: "SPEND",
              DateString: "2026-09-10T00:00:00",
              Total: 5.0 + i,
              IsReconciled: true,
              BankAccount: { AccountID: bankAccId, Name: "Main Bank" },
              Contact: { Name: `Vendor ${i}` },
              Reference: `REF-${i}`,
              LineItems: [{ Description: `Line ${i}`, AccountCode: "400" }],
            };
          });
          return makeJsonRes({ BankTransactions: page1Batch });
        }
        return makeJsonRes({
          BankTransactions: [
            {
              BankTransactionID: "bt-page2",
              Type: "SPEND",
              DateString: "2026-09-29T00:00:00",
              Total: 19.99,
              IsReconciled: true,
              BankAccount: { AccountID: bankAccId, Name: "Main Bank" },
              Contact: { Name: "Page Two Supplier" },
              Reference: "P2",
              LineItems: [{ Description: "Second page item", AccountCode: "463" }],
            },
          ],
        });
      }
      if (u.includes("/Payments")) {
        assert.match(u, /[?&]page=\d+/);
        return makeJsonRes({ Payments: [] });
      }
      if (u.includes("/BankTransfers")) {
        assert.equal(/[?&]page=/.test(u), false, "BankTransfers URL must not include page=");
        return makeJsonRes({ BankTransfers: [] });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    const res = await fetchClientReconciledBankTransactions({
      clientName: fixture.clientName,
      masterSheetId: fixture.masterSheetId,
      reconSheetId: fixture.reconSheetId,
      monthKey: "2026-09",
    });

    assert.equal(res.success, true);
    assert.equal(res.transactions.length, 101);
    assert.ok(requestedUrls.some((u) => u.includes("/BankTransactions") && u.includes("page=1")));
    assert.ok(requestedUrls.some((u) => u.includes("/BankTransactions") && u.includes("page=2")));
    assert.ok(requestedUrls.some((u) => u.includes("/Payments") && u.includes("page=1")));
    assert.equal(requestedUrls.some((u) => u.includes("/Payments") && u.includes("page=2")), false);

    const ringgo = res.transactions.find((t) => t.sourceId === "bt-ringgo");
    const xero = res.transactions.find((t) => t.sourceId === "bt-xero");
    const pageTwo = res.transactions.find((t) => t.sourceId === "bt-page2");
    assert.equal(ringgo?.particulars, "Parking - No Documentation");
    assert.equal(ringgo?.accountCode, "493");
    assert.equal(ringgo?.bankAccountCode, "700");
    assert.equal(
      xero?.particulars,
      "Thomas Wright. Monthly Subscription, Ignite; Rascal Ventures. Monthly Subscription, Grow"
    );
    assert.equal(xero?.accountCode, "835");
    assert.equal(xero?.bankAccountCode, "700");
    assert.equal(pageTwo?.particulars, "Second page item");
  } finally {
    globalThis.fetch = origFetch;
    if (prevEncKey === undefined) delete process.env.INTEGRATION_ENCRYPTION_KEY;
    else process.env.INTEGRATION_ENCRYPTION_KEY = prevEncKey;
  }
});

test("Recon Regression #6: performTransactionsUpdate preserves same-day order, isNew highlights across runs, and Pass 2 particulars enrichment", () => {
  const incomingBase = [
    {
      sourceId: "bt-xero-28",
      date: "2026-09-28",
      accountName: "Main Bank",
      payee: "Xero",
      particulars: "Thomas Wright. Monthly Subscription, Ignite; Rascal Ventures. Monthly Subscription, Grow",
      reference: "",
      outAmount: 87.6,
      inAmount: 0,
      category: "Outgoings",
    },
    {
      sourceId: "pay-miro-28",
      date: "2026-09-28",
      accountName: "Main Bank",
      payee: "RealtimeBoard Inc. dba Miro",
      particulars: "Bill CFBF1A71-0028 payment",
      reference: "CFBF1A71-0028",
      outAmount: 18.18,
      inAmount: 0,
      category: "Outgoings",
    },
    {
      sourceId: "bt-ringgo-16",
      date: "2026-09-16",
      accountName: "Main Bank",
      payee: "Ringgo",
      particulars: "Parking - No Documentation",
      reference: "",
      outAmount: 20.1,
      inAmount: 0,
      category: "Outgoings",
    },
  ];

  // Run 1: Miro already reconciled; Xero matches unreconciled item on 28-Sep-26; Ringgo still unreconciled
  const run1 = performTransactionsUpdate({
    currentBankTxns: [
      {
        rowNum: 3,
        date: "28-Sep-26",
        accountName: "Main Bank",
        payee: "RealtimeBoard Inc. dba Miro",
        particulars: "Bill CFBF1A71-0028 payment",
        reference: "CFBF1A71-0028",
        outAmount: "18.18",
        inAmount: "",
        category: "Outgoings",
        isNew: false,
      },
    ],
    currentUnreconItems: [
      {
        rowNum: 4,
        date: "28-Sep-26",
        accountName: "",
        payee: "Xero",
        particulars: "Direct Debit KPM9KUVLBWHIYTPVID",
        amount: 87.6,
        outAmount: 87.6,
        inAmount: 0,
        isNegative: true,
        category: "Subscriptions",
      },
      {
        rowNum: 5,
        date: "16-Sep-26",
        accountName: "",
        payee: "South Western Railway",
        particulars: "Master Card RINGO ECOM",
        amount: 20.1,
        outAmount: 20.1,
        inAmount: 0,
        isNegative: true,
        category: "Travel - National",
      },
    ],
    incomingApiTxns: incomingBase.slice(0, 2),
    defaultAccount: "Main Bank",
  });

  assert.equal(run1.matchedFromUnreconCount, 1);
  assert.equal(run1.nextUnreconItems.length, 1);
  assert.equal(run1.nextBankTxns.length, 2);
  assert.equal(run1.nextBankTxns[0].payee, "Xero");
  assert.equal(run1.nextBankTxns[0].isNew, true);
  assert.equal(run1.nextBankTxns[1].payee, "RealtimeBoard Inc. dba Miro");
  assert.equal(run1.nextBankTxns[1].isNew, false);

  // Run 2: identical incomingApiTxns with persisted rows -> same-day order unchanged, isNew preserved, didPersistedBankTxnsChange === false
  const persistedRowsRun1 = run1.nextBankTxns.map((t) => [
    t.date,
    t.date,
    t.accountName,
    t.payee,
    t.particulars,
    t.reference,
    "",
    "",
    String(t.outAmount || ""),
    String(t.inAmount || ""),
    "", "", "", "", "", "",
    t.category,
  ]);
  const run2 = performTransactionsUpdate({
    currentBankTxns: run1.nextBankTxns.map((t, idx) => ({ ...t, rowNum: idx + 3 })),
    currentUnreconItems: run1.nextUnreconItems,
    incomingApiTxns: incomingBase.slice(0, 2),
    defaultAccount: "Main Bank",
  });

  assert.equal(run2.matchedFromUnreconCount, 0);
  assert.equal(run2.updatedCount, 0);
  assert.equal(run2.nextBankTxns[0].payee, "Xero");
  assert.equal(run2.nextBankTxns[0].isNew, true);
  assert.equal(run2.nextBankTxns[1].payee, "RealtimeBoard Inc. dba Miro");
  assert.equal(run2.nextBankTxns[1].isNew, false);
  assert.equal(
    didPersistedBankTxnsChange(persistedRowsRun1, run2.nextBankTxns, { existingNewRowNums: new Set([3]) }),
    false
  );

  // Run 3: Ringgo clears -> BOTH Xero (unreviewed) and Ringgo (newly cleared) have isNew: true
  const run3 = performTransactionsUpdate({
    currentBankTxns: run2.nextBankTxns.map((t, idx) => ({ ...t, rowNum: idx + 3 })),
    currentUnreconItems: run2.nextUnreconItems,
    incomingApiTxns: incomingBase,
    defaultAccount: "Main Bank",
  });

  assert.equal(run3.matchedFromUnreconCount, 1);
  assert.equal(run3.nextUnreconItems.length, 0);
  assert.equal(run3.nextBankTxns.find((t) => t.payee === "Xero")?.isNew, true);
  assert.equal(run3.nextBankTxns.find((t) => t.payee === "Ringgo")?.isNew, true);
  assert.equal(run3.nextBankTxns.find((t) => t.payee === "RealtimeBoard Inc. dba Miro")?.isNew, false);

  // Pass 2 enrichment: existing row with particulars === payee matches enriched incoming particulars without losing Column Q category
  const enrichRun = performTransactionsUpdate({
    currentBankTxns: [
      {
        rowNum: 3,
        date: "28-Sep-26",
        accountName: "Main Bank",
        payee: "Xero",
        particulars: "Xero",
        reference: "",
        outAmount: "87.60",
        inAmount: "",
        category: "Outgoings",
        isNew: false,
      },
    ],
    currentUnreconItems: [],
    incomingApiTxns: [
      {
        ...incomingBase[0],
        category: "Other",
      },
    ],
    defaultAccount: "Main Bank",
  });

  assert.equal(enrichRun.newAddedCount, 0);
  assert.equal(enrichRun.deletedCount, 0);
  assert.equal(enrichRun.updatedCount, 1);
  assert.equal(enrichRun.nextBankTxns.length, 1);
  assert.equal(
    enrichRun.nextBankTxns[0].particulars,
    "Thomas Wright. Monthly Subscription, Ignite; Rascal Ventures. Monthly Subscription, Grow"
  );
  assert.equal(enrichRun.nextBankTxns[0].category, "Outgoings");
  assert.equal(enrichRun.nextBankTxns[0].isNew, false);
});

test("Recon Regression #7: autoReconcileClientBankTransactions preserves is_new highlights until dismissed", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  fixture.tables.bank_recon_periods[0] = {
    ...fixture.tables.bank_recon_periods[0],
    is_complete: true,
    raw_cr2: { value: true },
  };
  // Start with Stationery Shop as is_new: false so only the newly cleared Courier Ltd has is_new: true
  const seedRec = fixture.tables.bank_recon_items.find(
    (it) => it.month_key === "2611" && it.item_type === "reconciled"
  );
  if (seedRec) seedRec.is_new = false;

  invalidateSheetContextCache();
  invalidateClientRelationalReconCache();
  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Google Sheets called during relational auto-reconcile test") });

  const fetchApiTransactionsFn = async ({ monthKey }) => ({
    success: true,
    hasTrackedAccounts: true,
    trackedAccountNames: ["Main Bank"],
    trackedNonCashAccountNames: [],
    transactions: monthKey === "2026-11" ? [
      {
        date: "2026-11-20",
        accountName: "Main Bank",
        payee: "Courier Ltd",
        particulars: "Delivery",
        reference: "DEL-1",
        outAmount: 120,
        inAmount: 0,
      },
      {
        date: "2026-11-12",
        accountName: "Main Bank",
        payee: "Stationery Shop",
        particulars: "Paper & ink",
        reference: "REF-1",
        outAmount: 500,
        inAmount: 0,
      },
    ] : [],
    nonCashTransactions: [],
  });

  // 1. First run clears Courier Ltd -> is_new: true persisted in bank_recon_items and __bg_colors
  const res1 = await autoReconcileClientBankTransactions({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    reconSheetId: fixture.reconSheetId,
    fetchApiTransactionsFn,
  });
  assert.equal(res1.success, true);
  assert.equal(res1.reconciledMonths[0]?.matchedFromUnreconCount, 1);

  const itemsAfter1 = supabase.__getRows("bank_recon_items").filter((it) => it.month_key === "2611");
  const courierRowAfter1 = itemsAfter1.find((it) => it.item_type === "reconciled" && it.payee === "Courier Ltd");
  assert.equal(courierRowAfter1?.is_new, true);
  const periodAfter1 = supabase.__getRows("bank_recon_periods").find((p) => p.month_key === "2611");
  const expectedR0 = Number(courierRowAfter1.row_index) - 1;
  assert.ok(periodAfter1?.notes_grid?.__bg_colors?.[`${expectedR0}:1`], "Expected green background color persisted");

  // 2. Second run with identical API response skips unchanged and preserves is_new: true
  const res2 = await autoReconcileClientBankTransactions({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    reconSheetId: fixture.reconSheetId,
    fetchApiTransactionsFn,
  });
  assert.equal(res2.success, true);
  assert.equal(res2.reconciledMonths[0]?.skippedUnchanged, true);
  const courierRowAfter2 = supabase.__getRows("bank_recon_items").find(
    (it) => it.month_key === "2611" && it.item_type === "reconciled" && it.payee === "Courier Ltd"
  );
  assert.equal(courierRowAfter2?.is_new, true);

  // 3. Dismiss highlights -> third run skips unchanged with is_new: false
  await dismissNewBankTransactions({
    reconSheetId: fixture.reconSheetId,
    tabName: "2611",
    clientName: fixture.clientName,
  });
  const res3 = await autoReconcileClientBankTransactions({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    reconSheetId: fixture.reconSheetId,
    fetchApiTransactionsFn,
  });
  assert.equal(res3.success, true);
  assert.equal(res3.reconciledMonths[0]?.skippedUnchanged, true);
  const courierRowAfter3 = supabase.__getRows("bank_recon_items").find(
    (it) => it.month_key === "2611" && it.item_type === "reconciled" && it.payee === "Courier Ltd"
  );
  assert.equal(courierRowAfter3?.is_new, false);
});

test("Recon Regression #8: performTransactionsUpdate & matchAndRemoveFromUnreconPool prevent false-positive clearing of unreconciled items", () => {
  // 1. Thrive reproduction: already-reconciled 27-Nov Chat GPT (-£36) must NOT clear 12-Nov EB *CONNECTED (-£36)
  const chatGptTx = {
    id: "bt_chatgpt",
    rowNum: 25,
    date: "27-Nov-26",
    accountName: "BUSINESS BUSINESS A/C THRIVE MARKE (7896)",
    payee: "Chat GPT",
    particulars: "INT'L XXXXXX0229  OPENAI *CHATGPT SUOPENAI.COM",
    reference: "",
    outAmount: 36,
    inAmount: 0,
    category: "Outgoings",
    isReconciled: true,
    isNew: false,
  };
  const connectedUnrecon = {
    rowNum: 4,
    date: "12-Nov-26",
    accountName: "BUSINESS BUSINESS A/C THRIVE MARKE (7896)",
    payee: "EB *CONNECTED 2026LONDON",
    particulars: "EB *CONNECTED 2026LONDON",
    reference: "",
    amount: 36,
    outAmount: 36,
    inAmount: 0,
    isNegative: true,
    category: "Outgoings",
  };
  const motionflareUnrecon = {
    rowNum: 5,
    date: "20-Nov-26",
    accountName: "BUSINESS BUSINESS A/C THRIVE MARKE (7896)",
    payee: "Int L Motionflare A",
    particulars: "INT'L XXXXXX5199  MOTIONFLARE  INC. MOTIONFLARE.A",
    reference: "",
    amount: 47.49,
    outAmount: 47.49,
    inAmount: 0,
    isNegative: true,
    category: "Outgoings",
  };

  const res1 = performTransactionsUpdate({
    currentBankTxns: [chatGptTx],
    currentUnreconItems: [connectedUnrecon, motionflareUnrecon],
    incomingApiTxns: [{ ...chatGptTx, date: "2026-11-27" }],
    defaultAccount: "BUSINESS BUSINESS A/C THRIVE MARKE (7896)",
  });
  assert.equal(res1.matchedFromUnreconCount, 0);
  assert.equal(res1.newAddedCount, 0);
  assert.equal(res1.nextUnreconItems.length, 2);
  assert.equal(res1.nextBankTxns[0].isNew, false);

  // 2. When Connected (£36) later arrives in Step 2, it clears Connected cleanly while Motionflare stays
  const res2 = performTransactionsUpdate({
    currentBankTxns: res1.nextBankTxns,
    currentUnreconItems: res1.nextUnreconItems,
    incomingApiTxns: [
      { ...chatGptTx, date: "2026-11-27" },
      {
        date: "2026-11-12",
        accountName: "BUSINESS BUSINESS A/C THRIVE MARKE (7896)",
        payee: "Connected",
        particulars: "EB *CONNECTED 2026LONDON",
        reference: "",
        outAmount: 36,
        inAmount: 0,
        category: "Outgoings",
      },
    ],
    defaultAccount: "BUSINESS BUSINESS A/C THRIVE MARKE (7896)",
  });
  assert.equal(res2.newAddedCount, 1);
  assert.equal(res2.matchedFromUnreconCount, 1);
  assert.equal(res2.nextUnreconItems.length, 1);
  assert.equal(res2.nextUnreconItems[0].payee, "Int L Motionflare A");
  const connectedRow = res2.nextBankTxns.find((t) => t.payee === "Connected");
  assert.equal(connectedRow?.isNew, true);

  // 3. Additional Step 1 false-positive guards against already-reconciled exTx
  // 3a. Fortnightly same vendor (£49.50 on 13-Nov vs 25-Nov)
  const resFortnightly = performTransactionsUpdate({
    currentBankTxns: [
      {
        date: "13-Nov-26",
        accountName: "Main Bank",
        payee: "T Varnham",
        particulars: "T Varnham 16 Sandford",
        outAmount: 49.5,
        inAmount: 0,
        category: "Contractors",
        isReconciled: true,
      },
    ],
    currentUnreconItems: [
      {
        date: "25-Nov-26",
        accountName: "Main Bank",
        payee: "T Varnham",
        particulars: "T Varnham 16 Sandford",
        amount: 49.5,
        outAmount: 49.5,
        inAmount: 0,
        isNegative: true,
      },
    ],
    incomingApiTxns: [
      {
        date: "2026-11-13",
        accountName: "Main Bank",
        payee: "T Varnham",
        particulars: "T Varnham 16 Sandford",
        outAmount: 49.5,
        inAmount: 0,
      },
    ],
    defaultAccount: "Main Bank",
  });
  assert.equal(resFortnightly.matchedFromUnreconCount, 0);
  assert.equal(resFortnightly.nextUnreconItems.length, 1);

  // 3b. Consecutive-day same vendor (£13.50 on 19-Nov vs 20-Nov)
  const resConsecutive = performTransactionsUpdate({
    currentBankTxns: [
      {
        date: "19-Nov-26",
        accountName: "Main Bank",
        payee: "Crewe Car Park",
        particulars: "CREWE CAR PARK CREWE",
        outAmount: 13.5,
        inAmount: 0,
        category: "Outgoings",
        isReconciled: true,
      },
    ],
    currentUnreconItems: [
      {
        date: "20-Nov-26",
        accountName: "Main Bank",
        payee: "Crewe Car Park",
        particulars: "CREWE CAR PARK CREWE",
        amount: 13.5,
        outAmount: 13.5,
        inAmount: 0,
        isNegative: true,
      },
    ],
    incomingApiTxns: [
      {
        date: "2026-11-19",
        accountName: "Main Bank",
        payee: "Crewe Car Park",
        particulars: "CREWE CAR PARK CREWE",
        outAmount: 13.5,
        inAmount: 0,
      },
    ],
    defaultAccount: "Main Bank",
  });
  assert.equal(resConsecutive.matchedFromUnreconCount, 0);
  assert.equal(resConsecutive.nextUnreconItems.length, 1);

  // 3c. Same-day same vendor distinct card auth refs (£25.00 Amazon)
  const resSameDayDiffRef = performTransactionsUpdate({
    currentBankTxns: [
      {
        date: "17-Nov-26",
        accountName: "Main Bank",
        payee: "Amazon",
        particulars: "AMAZON UK* 4R3Z049LONDON",
        outAmount: 25,
        inAmount: 0,
        category: "Outgoings",
        isReconciled: true,
      },
    ],
    currentUnreconItems: [
      {
        date: "17-Nov-26",
        accountName: "Main Bank",
        payee: "Amazon",
        particulars: "AMAZON UK* WF8I27WLONDON",
        amount: 25,
        outAmount: 25,
        inAmount: 0,
        isNegative: true,
      },
    ],
    incomingApiTxns: [
      {
        date: "2026-11-17",
        accountName: "Main Bank",
        payee: "Amazon",
        particulars: "AMAZON UK* 4R3Z049LONDON",
        outAmount: 25,
        inAmount: 0,
      },
    ],
    defaultAccount: "Main Bank",
  });
  assert.equal(resSameDayDiffRef.matchedFromUnreconCount, 0);
  assert.equal(resSameDayDiffRef.nextUnreconItems.length, 1);

  // 3d. Same-day different vendor same amount (£36.00)
  const resSameDayDiffVendor = performTransactionsUpdate({
    currentBankTxns: [
      {
        date: "12-Nov-26",
        accountName: "Main Bank",
        payee: "Chat GPT",
        particulars: "OPENAI *CHATGPT",
        outAmount: 36,
        inAmount: 0,
        category: "Outgoings",
        isReconciled: true,
      },
    ],
    currentUnreconItems: [
      {
        date: "12-Nov-26",
        accountName: "Main Bank",
        payee: "EB *CONNECTED 2026LONDON",
        particulars: "EB *CONNECTED 2026LONDON",
        amount: 36,
        outAmount: 36,
        inAmount: 0,
        isNegative: true,
      },
    ],
    incomingApiTxns: [
      {
        date: "2026-11-12",
        accountName: "Main Bank",
        payee: "Chat GPT",
        particulars: "OPENAI *CHATGPT",
        outAmount: 36,
        inAmount: 0,
      },
    ],
    defaultAccount: "Main Bank",
  });
  assert.equal(resSameDayDiffVendor.matchedFromUnreconCount, 0);
  assert.equal(resSameDayDiffVendor.nextUnreconItems.length, 1);

  // 4. Genuine exact duplicate in Step 1 DOES clear
  const resExactDup = performTransactionsUpdate({
    currentBankTxns: [chatGptTx],
    currentUnreconItems: [
      {
        date: "27-Nov-26",
        accountName: "BUSINESS BUSINESS A/C THRIVE MARKE (7896)",
        payee: "Chat GPT",
        particulars: "INT'L XXXXXX0229  OPENAI *CHATGPT SUOPENAI.COM",
        amount: 36,
        outAmount: 36,
        inAmount: 0,
        isNegative: true,
      },
    ],
    incomingApiTxns: [{ ...chatGptTx, date: "2026-11-27" }],
    defaultAccount: "BUSINESS BUSINESS A/C THRIVE MARKE (7896)",
  });
  assert.equal(resExactDup.matchedFromUnreconCount, 1);
  assert.equal(resExactDup.nextUnreconItems.length, 0);

  // 5. Step 1A (pasted unreconciled row with isReconciled: false) DOES clear when reconciled incoming arrives
  const resPastedUnrec = performTransactionsUpdate({
    currentBankTxns: [
      {
        id: "unrec_only_5",
        date: "20-Nov-26",
        accountName: "Main Bank",
        payee: "Int L Motionflare A",
        particulars: "INT'L XXXXXX5199 MOTIONFLARE INC.",
        outAmount: 47.49,
        inAmount: 0,
        category: "Outgoings",
        isReconciled: false,
        source: "unreconciled_pasted",
      },
    ],
    currentUnreconItems: [motionflareUnrecon],
    incomingApiTxns: [
      {
        date: "2026-11-20",
        accountName: "Main Bank",
        payee: "Motionflare",
        particulars: "INT'L XXXXXX5199  MOTIONFLARE  INC. MOTIONFLARE.A",
        outAmount: 47.49,
        inAmount: 0,
      },
    ],
    defaultAccount: "Main Bank",
  });
  assert.equal(resPastedUnrec.matchedFromUnreconCount, 1);
  assert.equal(resPastedUnrec.nextUnreconItems.length, 0);
  assert.equal(resPastedUnrec.nextBankTxns[0]?.isNew, true);

  // 6. Non-cash Step 2b guard: unrelated different-day same-amount non-cash item must NOT clear
  const resNonCash = performTransactionsUpdate({
    currentBankTxns: [],
    currentUnreconItems: [
      {
        date: "12-Nov-26",
        accountName: "Corporate Card",
        isNonCash: true,
        payee: "Card Vendor B",
        particulars: "Card Vendor B",
        amount: 36,
        outAmount: 36,
        inAmount: 0,
        isNegative: true,
      },
    ],
    incomingApiTxns: [],
    incomingNonCashTxns: [
      {
        date: "2026-11-27",
        accountName: "Corporate Card",
        isNonCash: true,
        payee: "Card Vendor A",
        particulars: "Card Vendor A",
        outAmount: 36,
        inAmount: 0,
      },
    ],
    defaultAccount: "Main Bank",
  });
  assert.equal(resNonCash.matchedNonCashCount, 0);
  assert.equal(resNonCash.nextUnreconItems.length, 1);

  // 7. Direct matchAndRemoveFromUnreconPool default threshold check
  const directPool = [{ ...connectedUnrecon }];
  const directMatched = matchAndRemoveFromUnreconPool(
    { ...chatGptTx, date: "2026-11-27" },
    directPool
  );
  assert.equal(directMatched, null);
  assert.equal(directPool.length, 1);
});
