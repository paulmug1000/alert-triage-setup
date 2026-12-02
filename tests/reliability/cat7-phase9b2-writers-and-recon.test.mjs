import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { computeCash } from "../../services/calcEngine/statementsCalc.js";
import { extractSalariesRollups_ } from "../../services/relationalInputsService.js";
import {
  getAvailableReconTabsFromBundle,
  sliceReconTabValues,
  parseReconPeriodTab,
  projectReconPeriodToGrid,
  computeReconLearningMapFromItems,
} from "../../services/relationalReconService.js";
import {
  didPersistedBankTxnsChange,
  autoReconcileClientBankTransactions,
} from "../../services/bankTransactionsService.js";
import { performTransactionsUpdate } from "../../services/reconTransactionsMerge.js";
import { getLiveClientTabGrid_ } from "../../services/relationalWorkspaceService.js";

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
    path.join(process.cwd(), "services/relationalWorkspaceService.js"),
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
  const wsSrc = fs.readFileSync(
    path.join(process.cwd(), "services/relationalWorkspaceService.js"),
    "utf8"
  );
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
  assert.match(kdSrc, /preloadClientRelationalReconBundle\(sbCtx,\s*\{\s*source:\s*"db"\s*\}\)/);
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
  assert.match(tkiSrc, /standard_charge_out_rate:\s*hasAnyGrid\s*\?\s*parseNumberLoose_\(rawCell\(12,\s*"D"\),\s*0\)\s*:\s*Number\(existing\.standard_charge_out_rate\s*\?\?\s*0\)/);
  assert.match(tkiSrc, /contractor_day_rate:\s*hasAnyGrid\s*\?\s*parseNumberLoose_\(rawCell\(13,\s*"D"\),\s*0\)\s*:\s*Number\(existing\.contractor_day_rate\s*\?\?\s*0\)/);
});

test("Rollout Regression #5: pureRelationalCalcEngine populates HS..HZ and rollup breakdown rawRow indices", () => {
  const engineSrc = fs.readFileSync(
    path.join(process.cwd(), "services/calcEngine/pureRelationalCalcEngine.js"),
    "utf8"
  );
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

test("Recon Regression #5: nativeOutgoingsSyncService no longer passes skipSheetWrite: ctx.reconMode === 'relational'", () => {
  const outSrc = fs.readFileSync(
    path.join(process.cwd(), "services/nativeOutgoingsSyncService.js"),
    "utf8"
  );
  assert.equal(/skipSheetWrite:\s*ctx\.reconMode\s*===\s*"relational"/.test(outSrc), false);
  assert.match(outSrc, /await autoReconcileClientBankTransactions\(\{/);
});
