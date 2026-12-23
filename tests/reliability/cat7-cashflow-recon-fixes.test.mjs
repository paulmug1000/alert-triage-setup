import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache, computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { saveCashBatchDirect } = await import("../../services/relationalWorkspaceService.js");
const { saveCashflowReconCellsDirect } = await import("../../services/relationalViewsService.js");
const { computeCash } = await import("../../services/calcEngine/statementsCalc.js");
const { setControlPlaneSource } = await import("../../services/supabaseClient.js");
const { getCashflowReconData } = await import("../../services/cashflowReconService.js");
const { invalidateClientRelationalReconCache, rebuildReconPlAddsGridFromPeriods } = await import("../../services/relationalReconService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { resolveSupabaseSheetContext } = await import("../../services/masterEngineService.js");
const { evaluateRelationalPLCompDirect } = await import("../../services/relationalMasterPlTimeService.js");
const { computeExpenseTransactionBreakdownEdits_ } = await import("../../services/nativeOutgoingsSyncService.js");
const { extractChartOfAccountDisplayName, buildCompletePlAccountOptions, buildExcludedPlCategoryKeys } = await import("../../services/utils/plCategoryHelpers.js");
const { buildCombinedTaxBreakdown, formatTaxTotalTooltip, filterNonCashAdditions } = await import("../../utils/cashflowComparisonHelpers.js");

function makeStrictHarness(fixture) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  setControlPlaneSource("db");
  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
}

test.after(async () => {
  try {
    const { redisClient } = await import("../../services/redisClient.js");
    if (redisClient?.quit) await redisClient.quit();
    else if (redisClient?.destroy) redisClient.destroy();
  } catch { }
});

test("saveCashflowReconCellsDirect compiles & persists semantic_formula for RECON adjustment formulas and recomputes non-zero Cash row 17", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const { rawSheets, supabase } = makeStrictHarness(fixture);
  rawSheets.__failNext({ method: "*", error: new Error("Sheets must not be called in pure_relational mode") });

  // Ensure FY starts 2025-04-01 so colIdx 20 (colLetter "U") = 2026-11 (m = 19)
  const fyCalendar = computeFyCalendar(45748);
  assert.equal(fyCalendar.months[19].ym, "2026-11");

  const saveRes = await saveCashflowReconCellsDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    updates: [{ rowNum: 17, colIdx: 20, colLetter: "U", value: "=-6675.77-U16" }],
    isAdmin: true,
  });
  assert.equal(saveRes.handled, true);
  assert.equal(saveRes.success, true);

  const adjRow = supabase
    .__getRows("pulse_cash_adjustments")
    .find((a) => a.sheet_row_num === 17 && a.sheet_col_idx === 20);
  assert.ok(adjRow, "Expected Row 17 col 20 adjustment row to be saved");
  assert.equal(adjRow.formula, "=-6675.77-U16");
  assert.equal(adjRow.semantic_formula, "=-6675.77-@{cash.primary.other_expenses_outgoing:2026-11}");

  const cashRes = computeCash({
    calcsRollups: new Array(36).fill({}),
    outgoingsResult: { R250: new Array(36).fill(2863.05) },
    cashAdjustments: supabase.__getRows("pulse_cash_adjustments"),
    tenantKeyInfo: { fy_start_date: 45748 },
    fyCalendar,
  });
  // U16 = -2863.05 => =-6675.77 - (-2863.05) = -3812.72
  assert.equal(Math.round(cashRes.rows.R17[19] * 100) / 100, -3812.72);

  // Overwriting with static value must clear semantic_formula
  await saveCashflowReconCellsDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    updates: [{ rowNum: 17, colIdx: 20, colLetter: "U", value: 250 }],
    isAdmin: true,
  });
  const staticAdjRow = supabase
    .__getRows("pulse_cash_adjustments")
    .find((a) => a.sheet_row_num === 17 && a.sheet_col_idx === 20);
  assert.equal(staticAdjRow.formula, "");
  assert.equal(staticAdjRow.semantic_formula, "");
  assert.equal(staticAdjRow.numeric_value, 250);

  // Clearing cell must also clear/delete formula & semantic_formula so old formula never ghosts back
  await saveCashflowReconCellsDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    updates: [{ rowNum: 17, colIdx: 20, colLetter: "U", value: "" }],
    isAdmin: true,
  });
  const clearedRow = supabase
    .__getRows("pulse_cash_adjustments")
    .find((a) => a.sheet_row_num === 17 && a.sheet_col_idx === 20);
  assert.equal(clearedRow, undefined);
});

test("saveCashBatchDirect persists Row 36 multi-account formula with semantic_formula & numeric_value and updates R36 / R37", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const { rawSheets, supabase } = makeStrictHarness(fixture);
  rawSheets.__failNext({ method: "*", error: new Error("Sheets must not be called in pure_relational mode") });

  const fyCalendar = computeFyCalendar(45748);
  const saveRes = await saveCashBatchDirect({
    clientName: fixture.clientName,
    clientSheetId: fixture.clientSheetId,
    updates: [{ sheetRow: 36, colIdx: 20, colLetter: "U", value: "=26782.63+51023.55+30000" }],
    isAdmin: true,
    preserveBankBreakdown: true,
  });
  assert.equal(saveRes.handled, true);
  assert.equal(saveRes.success, true);

  const r36Row = supabase
    .__getRows("pulse_cash_adjustments")
    .find((a) => a.sheet_row_num === 36 && a.sheet_col_idx === 20);
  assert.ok(r36Row, "Expected Row 36 col 20 row to be persisted");
  assert.equal(r36Row.formula, "=26782.63+51023.55+30000");
  assert.equal(r36Row.semantic_formula, "=26782.63+51023.55+30000");
  assert.equal(r36Row.numeric_value, 107806.18);

  const cashRes = computeCash({
    calcsRollups: new Array(36).fill({}),
    outgoingsResult: { R250: new Array(36).fill(0) },
    cashAdjustments: supabase.__getRows("pulse_cash_adjustments"),
    tenantKeyInfo: { fy_start_date: 45748 },
    fyCalendar,
  });
  assert.equal(Math.round(cashRes.rows.R36[19] * 100) / 100, 107806.18);
  assert.equal(Math.round(cashRes.rows.R37[19] * 100) / 100, Math.round((107806.18 - cashRes.rows.R34[19]) * 100) / 100);
});

test("computeCash evaluates vertical range SUM(T19:T21), future-month offset =-U17, and legacy blank semantic_formula fallback", async () => {
  const fyCalendar = computeFyCalendar(45748);
  // m=18 (colIdx 19, T) = 2026-10; m=19 (colIdx 20, U) = 2026-11; m=20 (colIdx 21, V) = 2026-12
  const out250 = new Array(36).fill(0);
  out250[19] = 2863.05; // U16 = -2863.05

  const cashRes = computeCash({
    calcsRollups: new Array(36).fill({}),
    outgoingsResult: { R250: out250 },
    performanceResult: {
      rows: {
        R63: Object.assign(new Array(36).fill(0), { 17: 5000 }), // T19 = -5000 in Transfers mode
      },
      fyTotals: [{}, {}, {}],
    },
    vatResult: {
      vatQuarterIndex: 1,
      rows: {
        R8: Object.assign(new Array(36).fill(0), { 17: 3000 }), // T21 = -3000 in Transfers/Accrual mode
      },
    },
    cashAdjustments: [
      // Combined transfer recon formula with explicit semantic_formula using '..' range
      {
        sheet_row_num: 22,
        sheet_col_idx: 19,
        period_ym: "2026-10",
        formula: "=-18700-SUM(T19:T21)",
        semantic_formula: "=-18700-SUM(@{cash.primary.corporation_tax..vat:2026-10})",
        raw_value: "",
        numeric_value: null,
      },
      // Legacy Row 17 formula with blank semantic_formula (must compile & evaluate on-the-fly, NOT return 0)
      {
        sheet_row_num: 17,
        sheet_col_idx: 20,
        period_ym: "2026-11",
        formula: "=-6675.77-U16",
        semantic_formula: "",
        raw_value: "",
        numeric_value: null,
      },
      // Next-month future offset referencing prior month's Row 17
      {
        sheet_row_num: 17,
        sheet_col_idx: 21,
        period_ym: "2026-12",
        formula: "=-U17",
        semantic_formula: "=-@{cash.primary.other_expenses_adjustment:2026-11}",
        raw_value: "",
        numeric_value: null,
      },
    ],
    tenantKeyInfo: {
      fy_start_date: 45748,
      tax_payment_method: "Transfers",
      vat_payment_scheme: "Accrual",
    },
    fyCalendar,
  });

  // T19 = -5000, T20 = 0, T21 = -3000 => SUM(T19:T21) = -8000 => -18700 - (-8000) = -10700
  assert.equal(Math.round(cashRes.rows.R22[18] * 100) / 100, -10700);
  // Legacy fallback U17 = -6675.77 - (-2863.05) = -3812.72
  assert.equal(Math.round(cashRes.rows.R17[19] * 100) / 100, -3812.72);
  // Future-month offset V17 = -U17 = +3812.72
  assert.equal(Math.round(cashRes.rows.R17[20] * 100) / 100, 3812.72);
});

test("Frontend guards: CashflowWorkbenchView narrows reconData deps and both views guard Difference/In balance behind non-empty value", () => {
  const wbSrc = readModuleFamilySource(process.cwd(), "components/CashflowWorkbenchView.jsx");
  const tabSrc = readModuleFamilySource(process.cwd(), "components/CashflowReconTab.jsx");

  // Ensure defaultAccount & nonCashAccounts no longer depend on whole `[reconData]`
  assert.match(wbSrc, /const defaultAccount = useMemo\([\s\S]*?\}, \[reconData\?\.trackedBankAccounts\]\);/);
  assert.match(wbSrc, /const nonCashAccounts = useMemo\([\s\S]*?\}, \[reconData\?\.trackedNonCashBankAccounts\]\);/);

  // Ensure empty Difference cells never render "In balance" or "£0.00"
  assert.match(wbSrc, /const hasCellVal = cell\?\.v !== undefined && cell\?\.v !== null && String\(cell\.v\)\.trim\(\) !== "";/);
  assert.match(wbSrc, /Actual balance missing/);
  assert.match(wbSrc, /Not entered/);

  assert.match(tabSrc, /const hasTargetVal = targetCell\?\.v !== undefined && targetCell\?\.v !== null && String\(targetCell\.v\)\.trim\(\) !== "";/);
  assert.match(tabSrc, /Actual balance missing/);
  assert.match(tabSrc, /Not entered/);
  assert.equal(/In Balance ✓/.test(tabSrc), false, "Sentence case Rule 11: In Balance ✓ must be In balance ✓");

  // Row-order / category-save safety guards
  assert.match(wbSrc, /expectedTx/);
  assert.match(wbSrc, /enqueueReconWrite/);
  assert.match(wbSrc, /assignReconciledRowNums/);
  assert.match(wbSrc, /fromUserEdit:\s*lastBankTxnsMutationWasUserEditRef\.current/);
  assert.match(tabSrc, /await workbenchActionsRef\.current\?\.flushPendingWrites\?\.\(\)/);
  assert.match(tabSrc, /if \(syncData\?\.success\)[\s\S]*?await loadData\(selectedClient,\s*\{\s*silent:\s*true\s*\}\)/);
  assert.match(tabSrc, /if \(!prevActuals \|\| !liveActualsFromUserEditRef\.current\) return;/);
  assert.match(tabSrc, /let combinedTransferEmitted = false;/);
});

test("getCashflowReconData excludes Row 23 VAT quarter indicator row in Transfers mode so only Row 21 maps to vat", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({
    includeTabHeaders: true,
    taxPaymentMethod: "Transfers",
  });
  const r23Monthly = new Array(36).fill("");
  r23Monthly[19] = "VAT"; // 2026-11 (m=19) VAT quarter indicator
  fixture.tables.pulse_cashflow_lines.push(
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      row_index: 20,
      section: "cash",
      line_label: "Corporation tax adjustment",
      monthly_values: new Array(36).fill(0),
      raw_row: ["Corporation tax adjustment", ...new Array(36).fill(0)],
    },
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      row_index: 22,
      section: "cash",
      line_label: "VAT adjustment",
      monthly_values: new Array(36).fill(0),
      raw_row: ["VAT adjustment", ...new Array(36).fill(0)],
    },
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      row_index: 23,
      section: "cash",
      line_label: "VAT",
      monthly_values: r23Monthly,
      raw_row: ["VAT", ...r23Monthly],
    }
  );
  invalidateClientRelationalReconCache();
  const { rawSheets } = makeStrictHarness(fixture);
  rawSheets.__failNext({ method: "*", error: new Error("Sheets must not be called in pure_relational mode") });

  const recon = await getCashflowReconData({
    clientSheetId: fixture.clientSheetId,
    masterSheetId: fixture.masterSheetId,
    reconSheetId: fixture.reconSheetId,
    targetMonthKey: "2026-11",
    clientName: fixture.clientName,
  });

  assert.equal(recon.success, true);
  assert.equal(recon.isTransfersMode, true);
  const vatRows = (recon.rows || []).filter((r) => r.mappedItemType === "vat");
  assert.equal(vatRows.length, 1, "Expected exactly 1 mapped vat row (Row 21), excluding Row 23 VAT indicator");
  assert.equal(vatRows[0].sheetRow, 21);
  assert.equal((recon.rows || []).some((r) => r.sheetRow === 23), false, "Row 23 VAT indicator must be excluded");
});

test("buildCombinedTaxBreakdown & formatTaxTotalTooltip compute signed Transfer + Corp tax + VAT breakdown and ANRPR-style net totals", () => {
  const bankTxns = [
    { id: "t1", date: "2026-11-02", payee: "ANRPR LTD (6308)", inAmount: "10000", outAmount: "", category: "Transfer", isReconciled: true },
    { id: "t2", date: "2026-11-02", payee: "HMRC", particulars: "HMRC VAT", inAmount: "", outAmount: "17446.97", category: "VAT", isReconciled: true },
    { id: "t3", date: "2026-11-17", payee: "ANRPR LTD (6308)", inAmount: "2500", outAmount: "", category: "Transfer", isReconciled: true },
    { id: "t4", date: "2026-11-20", payee: "ANRPR LTD (6308)", inAmount: "", outAmount: "6000", category: "Transfer", isReconciled: true },
    { id: "t5", date: "2026-11-20", payee: "ANRPR LTD (6308)", inAmount: "", outAmount: "16000", category: "Transfer", isReconciled: true },
    { id: "t6", date: "2026-11-27", payee: "ANRPR LTD (6308)", inAmount: "5000", outAmount: "", category: "Transfer", isReconciled: true },
    // Non-tax categories must be excluded
    { id: "n1", date: "2026-11-10", payee: "Customer A", inAmount: "66353.92", outAmount: "", category: "Revenue", isReconciled: true },
    { id: "n2", date: "2026-11-13", payee: "HMRC", inAmount: "", outAmount: "5150.18", category: "PAYE", isReconciled: true },
    { id: "n3", date: "2026-11-15", payee: "Staff", inAmount: "", outAmount: "16766.59", category: "Salaries", isReconciled: true },
    { id: "n4", date: "2026-11-18", payee: "Supplier", inAmount: "", outAmount: "8515.70", category: "Outgoings", isReconciled: true },
    { id: "n5", date: "2026-11-21", payee: "Grant", inAmount: "500", outAmount: "", category: "Non-operating income", isReconciled: true },
  ];

  const bd = buildCombinedTaxBreakdown({ bankTxns });
  assert.ok(bd);
  assert.equal(bd.hasDetailedInOut, true);
  assert.equal(bd.hasMixedCategories, true);
  assert.equal(bd.transactions.length, 6);

  const byKey = Object.fromEntries(bd.rows.map((r) => [r.key, r]));
  assert.equal(byKey.transfer.count, 5);
  assert.equal(byKey.transfer.inTotal, 17500);
  assert.equal(byKey.transfer.outTotal, 22000);
  assert.equal(byKey.transfer.net, -4500);

  assert.equal(byKey.corpTax.count, 0);
  assert.equal(byKey.corpTax.net, 0);

  assert.equal(byKey.vat.count, 1);
  assert.equal(byKey.vat.inTotal, 0);
  assert.equal(byKey.vat.outTotal, 17446.97);
  assert.equal(byKey.vat.net, -17446.97);

  assert.equal(bd.total.count, 6);
  assert.equal(bd.total.inTotal, 17500);
  assert.equal(bd.total.outTotal, 39446.97);
  assert.equal(bd.total.net, -21946.97);

  const tooltip = formatTaxTotalTooltip({
    taxBreakdown: bd,
    txVal: -21946.97,
    combinedTotalVal: -13797.17,
    isMatch: false,
  });
  assert.match(tooltip, /Variance: Tax total -£21,946\.97 vs Pulse total -£13,797\.17/);
  assert.match(tooltip, /Transfer: -£4,500\.00 \(In £17,500\.00, Out £22,000\.00\)/);
  assert.match(tooltip, /Corporation tax: £0\.00/);
  assert.match(tooltip, /VAT: -£17,446\.97/);
  assert.match(tooltip, /Click Breakdown to inspect full tax details\./);
  assert.equal(/\b(sheet|spreadsheet|tab|cell|row)\b/i.test(tooltip), false, "Tooltip must not contain spreadsheet terms (Rule 13)");

  // Fallback when bankTxns is empty and only reconActuals is provided
  const fallback = buildCombinedTaxBreakdown({
    bankTxns: [],
    reconActuals: { transfer: -4500, corpTax: -1000, vat: -17446.97 },
  });
  assert.ok(fallback);
  assert.equal(fallback.hasDetailedInOut, false);
  assert.equal(fallback.transactions.length, 0);
  assert.equal(fallback.total.net, -22946.97);
});

test("Frontend guards: TaxTransferBreakdownDrawer is wired into both CashflowWorkbenchView and CashflowReconTab", () => {
  const wbSrc = readModuleFamilySource(process.cwd(), "components/CashflowWorkbenchView.jsx");
  const tabSrc = readModuleFamilySource(process.cwd(), "components/CashflowReconTab.jsx");
  const drawerSrc = fs.readFileSync(path.join(process.cwd(), "components/TaxTransferBreakdownDrawer.jsx"), "utf8");

  assert.match(wbSrc, /import TaxTransferBreakdownDrawer from "\.\/TaxTransferBreakdownDrawer";/);
  assert.match(wbSrc, /<TaxTransferBreakdownDrawer[\s\S]*?gridRow="5"/);
  assert.match(wbSrc, /formatTaxTotalTooltip\(/);
  assert.match(wbSrc, /gridTemplateRows:\s*taxDrawerOpen\s*\?\s*"auto auto auto auto auto"\s*:\s*"auto auto auto auto"/);

  assert.match(tabSrc, /import TaxTransferBreakdownDrawer from "\.\/TaxTransferBreakdownDrawer";/);
  assert.match(tabSrc, /<TaxTransferBreakdownDrawer[\s\S]*?gridRow="5"/);
  assert.match(tabSrc, /formatTaxTotalTooltip\(/);
  assert.match(tabSrc, /gridTemplateRows:\s*taxDrawerOpen\s*\?\s*"auto auto auto auto auto"\s*:\s*"auto auto auto auto"/);

  assert.equal(/\b(sheet|spreadsheet|tab|cell|google sheets?|keyinfo|importrange)\b/i.test(drawerSrc), false, "Drawer must not expose spreadsheet terms to users (Rule 13)");
  const drawerTextLiterals = drawerSrc.match(/(?:>[^<{}]+<|"[^"]*"|'[^']*'|`[^`]*`)/g) || [];
  for (const lit of drawerTextLiterals) {
    assert.equal(/\brow\b/i.test(lit), false, `Drawer visible text must not expose 'row' (Rule 13): ${lit}`);
  }
});

test("filterNonCashAdditions filters by category, account, and search term without false-positive substring matches", () => {
  const nonCashItems = [
    {
      rowNum: 4,
      date: "14-Nov-26",
      accountName: "Business credit card",
      isNonCash: true,
      payee: "Waitrose",
      particulars: "Waitrose",
      amount: 55,
      outAmount: 55,
      inAmount: 0,
      isNegative: true,
      plCategory: "Subsistence",
      vatApplies: "No",
    },
    {
      rowNum: 5,
      date: "18-Nov-26",
      accountName: "Business credit card",
      isNonCash: true,
      payee: "ITSU LONDON AT0123",
      particulars: "ITSU LONDON AT0123",
      amount: 13.99,
      outAmount: 13.99,
      inAmount: 0,
      isNegative: true,
      plCategory: "Subsistence",
      vatApplies: "Yes",
    },
    {
      rowNum: 6,
      date: "24-Nov-26",
      accountName: "Business credit card",
      isNonCash: true,
      payee: "John Lewis",
      particulars: "John Lewis",
      amount: 450,
      outAmount: 450,
      inAmount: 0,
      isNegative: true,
      plCategory: "Staff Christmas gifting trivial benefit",
      vatApplies: "No",
    },
  ];

  // Default: all items returned
  assert.equal(filterNonCashAdditions(nonCashItems, {}).length, 3);

  // Cashflow category filters hide non-cash items (except Unreconciled / Non-cash)
  for (const cashCat of ["Outgoings", "Transfer", "VAT", "Salaries", "Revenue", "Contractors"]) {
    assert.deepEqual(
      filterNonCashAdditions(nonCashItems, { filterCategory: cashCat }),
      [],
      `Expected cashflow category "${cashCat}" to exclude all non-cash items`
    );
  }
  assert.equal(filterNonCashAdditions(nonCashItems, { filterCategory: "Unreconciled" }).length, 3);

  // Account filter
  assert.deepEqual(
    filterNonCashAdditions(nonCashItems, { filterAccount: "HSBC Small Business Current Account" }),
    []
  );
  assert.equal(
    filterNonCashAdditions(nonCashItems, { filterAccount: "Business credit card" }).length,
    3
  );

  // Search term matches payee, P&L category, exact amount, account, and keyword prefixes
  assert.deepEqual(
    filterNonCashAdditions(nonCashItems, { searchTerm: "Waitrose" }).map((i) => i.payee),
    ["Waitrose"]
  );
  assert.equal(filterNonCashAdditions(nonCashItems, { searchTerm: "Subsistence" }).length, 2);
  assert.deepEqual(
    filterNonCashAdditions(nonCashItems, { searchTerm: "450" }).map((i) => i.payee),
    ["John Lewis"]
  );
  assert.deepEqual(
    filterNonCashAdditions(nonCashItems, { searchTerm: "£13.99" }).map((i) => i.payee),
    ["ITSU LONDON AT0123"]
  );
  assert.equal(filterNonCashAdditions(nonCashItems, { searchTerm: "credit card" }).length, 3);
  assert.equal(filterNonCashAdditions(nonCashItems, { searchTerm: "non-cash" }).length, 3);
  assert.equal(filterNonCashAdditions(nonCashItems, { searchTerm: "unreconciled" }).length, 3);
  assert.equal(filterNonCashAdditions(nonCashItems, { searchTerm: "p&l" }).length, 3);

  // Regression: partial cashflow tokens like "con" (Contractors), "cash", or "hmrc" must NOT falsely match
  assert.deepEqual(filterNonCashAdditions(nonCashItems, { searchTerm: "con" }), []);
  assert.deepEqual(filterNonCashAdditions(nonCashItems, { searchTerm: "cash" }), []);
  assert.deepEqual(filterNonCashAdditions(nonCashItems, { searchTerm: "hmrc" }), []);

  // Source-contract assertions for CashflowWorkbenchView
  const wbSrc = readModuleFamilySource(process.cwd(), "components/CashflowWorkbenchView.jsx");
  assert.match(wbSrc, /filterNonCashAdditions\(nonCashUnreconItems,\s*\{\s*filterCategory,\s*filterAccount,\s*searchTerm,?\s*\}\)/);
  assert.match(wbSrc, /\{filteredNonCashUnreconItems\.length > 0 && \(/);
  assert.match(wbSrc, /\{reviewNonCashItems\.length > 0 && \(/);
});

test("extractChartOfAccountDisplayName normalizes Xero, QuickBooks, and plain dashed account names", () => {
  assert.equal(extractChartOfAccountDisplayName("494 - Travel - International"), "Travel - International");
  assert.equal(extractChartOfAccountDisplayName("065 / 1 - Amort of goodwill"), "Amort of goodwill");
  assert.equal(extractChartOfAccountDisplayName("SH-30000 - Shopify Fees"), "Shopify Fees");
  assert.equal(extractChartOfAccountDisplayName("REVFEES - Revolut Merchant Fees"), "Revolut Merchant Fees");
  assert.equal(extractChartOfAccountDisplayName("60000 - Advertising and Promotion"), "Advertising and Promotion");
  assert.equal(extractChartOfAccountDisplayName("Bank charges - Bank charges"), "Bank charges");
  assert.equal(extractChartOfAccountDisplayName("Travel - International - Travel - International"), "Travel - International");
  assert.equal(extractChartOfAccountDisplayName("Travel - International"), "Travel - International");
  assert.equal(extractChartOfAccountDisplayName("Entertainment - 0%"), "Entertainment - 0%");
});

test("getCashflowReconData & buildCompletePlAccountOptions include Outgoings and Chart of Accounts expense codes while excluding mapped/quarantined buckets", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });

  // Seed tenant_key_info with mappings, contractor/passthrough exclusions, and full CoA
  const tki = fixture.tables.tenant_key_info[0];
  const overflowCos = Array.from({ length: 21 }, (_, idx) => (idx === 20 ? "Overflow CoS Category" : `CoS Slot ${idx + 1}`));
  tki.accounting_category_mappings = {
    ignore: ["Description", "Total Operating Expenses"],
    revenue: ["Sales"],
    cosStaffCosts: ["Sub-contractors - partners"],
    nonCosStaffCosts: ["Salaries"],
    corporationTax: ["Corporation Tax"],
    depreciation: ["Depreciation Expense"],
    nonOperatingIncome: ["Interest Income"],
    nonOperatingExpenses: ["Interest Paid"],
    otherCostOfSale: overflowCos,
  };
  tki.contractor_categories = ["325 - Sub-contractors - partners"];
  tki.passthrough_categories = ["318 - Pass-through Print"];
  tki.chart_of_accounts = [
    "318 - Pass-through Print",
    "325 - Sub-contractors - partners",
    "404 - Bank Fees",
    "416 - Depreciation Expense",
    "437 - Interest Paid",
    "477 - Salaries",
    "489 - Telephone & Internet",
    "494 - Travel - International",
    "500 - Corporation Tax",
    "499 - Quarantined Expense",
  ];

  // Seed PLComp metadata including a quarantined item in B180 and active PLFromApp row
  const plMetaColsAtoE = Array.from({ length: 185 }, () => ["", "", "", "", ""]);
  plMetaColsAtoE[0] = ["Section", "Category", "", "", "Pulse Category"];
  plMetaColsAtoE[5][0] = "NICs";
  plMetaColsAtoE[80][0] = "Sales";
  plMetaColsAtoE[97][0] = "Ignore";
  plMetaColsAtoE[179][1] = "Quarantined Expense"; // B180

  fixture.tables.pulse_master_sync_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      pl_headers: ["Description", "Nov-26", "Dec-26", "Jan-27", "Feb-27", "Mar-27", "Apr-27", "Nov-26", "Dec-26", "Jan-27", "Feb-27", "Mar-27", "Apr-27"],
      year0_pl_headers: [],
      pl_comp_meta: {
        rowCount: 185,
        headerRow: ["Section", "Category", "", "", "Pulse Category"],
        seedColsAtoE: plMetaColsAtoE,
        extraCells: [],
      },
      time_comp_controls: { rowCount: 65, headerRows: [], extraRowsAfter62: [] },
    },
  ];
  fixture.tables.accounting_pl_lines = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 2,
      section: "Overheads",
      account_name: "General Expenses",
      monthly_amounts: [0, 0, 0, 0, 0, 0, 120, 0, 0, 0, 0, 0],
      raw_row: ["General Expenses", "", "", "", "", "", "", 120, 0, 0, 0, 0, 0],
    },
  ];
  fixture.tables.pulse_outgoing_items = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "expense",
      sort_order: 126,
      sheet_row_num: 126,
      name: "General Expenses",
    },
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "expense",
      sort_order: 127,
      sheet_row_num: 127,
      name: "Travel - International",
    },
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "expense",
      sort_order: 224,
      sheet_row_num: 224,
      name: "Depreciation expense",
    },
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "system",
      sort_order: 225,
      sheet_row_num: 225,
      name: "Recharged expenses (forecast)",
    },
  ];

  invalidateClientRelationalReconCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  const { rawSheets } = makeStrictHarness(fixture);
  rawSheets.__failNext({ method: "*", error: new Error("Sheets must not be called in pure_relational mode") });

  const recon = await getCashflowReconData({
    clientSheetId: fixture.clientSheetId,
    masterSheetId: fixture.masterSheetId,
    reconSheetId: fixture.reconSheetId,
    targetMonthKey: "2026-11",
    clientName: fixture.clientName,
  });

  assert.equal(recon.success, true);
  const opts = recon.plAccountOptions || [];
  assert.ok(opts.includes("General Expenses"), "Includes active PLFromApp category");
  assert.ok(opts.includes("Overflow CoS Category"), "Includes >20-slot otherCostOfSale overflow");
  assert.ok(opts.includes("Travel - International"), "Includes Outgoings-only category not in PLFromApp");
  assert.ok(opts.includes("Bank Fees"), "Includes CoA category not in PLFromApp");
  assert.ok(opts.includes("Telephone & Internet"), "Includes CoA category not in PLFromApp or Outgoings");

  for (const excluded of [
    "Sub-contractors - partners",
    "Pass-through Print",
    "Salaries",
    "Corporation Tax",
    "Depreciation Expense",
    "Depreciation expense",
    "Interest Income",
    "Interest Paid",
    "Sales",
    "Quarantined Expense",
    "Recharged expenses (forecast)",
    "Total Operating Expenses",
  ]) {
    assert.equal(opts.includes(excluded), false, `Excluded category "${excluded}" must not appear in plAccountOptions`);
  }

  // Verify alphabetical case-insensitive sort
  const sortedCopy = [...opts].sort((a, b) => a.localeCompare(b, "en-GB", { sensitivity: "base" }));
  assert.deepEqual(opts, sortedCopy);

  // Verify helper handles empty active list with excluded CoA cleanly
  const excludedKeys = buildExcludedPlCategoryKeys({ tenantKeyInfo: tki, plCompB180To229: [["Quarantined Expense"]] });
  const directBuilt = buildCompletePlAccountOptions({
    activePlCompCategories: [],
    otherCostOfSale: tki.accounting_category_mappings.otherCostOfSale,
    outgoingsCategoryNames: ["Travel - International", "Depreciation expense"],
    chartOfAccounts: tki.chart_of_accounts,
    excludedKeys,
  });
  assert.ok(directBuilt.includes("Bank Fees"));
  assert.equal(directBuilt.includes("Depreciation expense"), false);
});

test("rebuildReconPlAddsGridFromPeriods self-heals broken #REF! headers and evaluateRelationalPLCompDirect surfaces PLAdds-only categories", async () => {
  // 1. Direct synthesis from broken #REF! pl_adds_grid
  const brokenGrid = [
    [],
    ["#REF! (Please use a desktop web browser to connect this sheet.)", 0, 0],
    ["", 0, 0],
  ];
  const periods = [
    {
      month_key: "2611",
      col_count: 119,
      pl_adds_json: [
        { rowNum: 3, accountName: "#REF! (Please use a desktop web browser to connect this sheet.)", amount: 0 },
        { rowNum: 4, accountName: "Direct costs", amount: 500 },
        { rowNum: 5, accountName: "Not an expense", amount: 100 },
        { rowNum: 6, accountName: "Travel - International", amount: 250 },
      ],
    },
  ];
  const healed = rebuildReconPlAddsGridFromPeriods({ plAddsGrid: brokenGrid, periods });
  assert.equal(healed[0][0], "Category");
  assert.equal(typeof healed[0][1], "number");
  assert.equal(healed[1][0], "Travel - International");
  assert.equal(healed[1][1], 250);
  assert.equal(healed[2][0], "[Total for month]");
  assert.equal(healed[2][1], 250);
  assert.equal(healed.some((r) => String(r[0]).includes("#REF!") || r[0] === "Direct costs" || r[0] === "Not an expense"), false);

  // 2. Integration with evaluateRelationalPLCompDirect
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const plMetaColsAtoE = Array.from({ length: 185 }, () => ["", "", "", "", ""]);
  plMetaColsAtoE[0] = ["Section", "Category", "", "", "Pulse Category"];
  plMetaColsAtoE[5][0] = "NICs";
  plMetaColsAtoE[80][0] = "Sales";
  plMetaColsAtoE[97][0] = "Ignore";

  fixture.tables.tenant_key_info[0].accounting_category_mappings = {
    revenue: ["Sales"],
    otherCostOfSale: [],
  };
  fixture.tables.pulse_master_sync_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      pl_headers: ["Description", "", "", "", "", "", "", 46327, 46357, 46388, 46419, 46447, 46478],
      year0_pl_headers: [],
      pl_comp_meta: {
        rowCount: 185,
        headerRow: ["Section", "Category", "", "", "Pulse Category"],
        seedColsAtoE: plMetaColsAtoE,
        extraCells: [],
      },
      time_comp_controls: { rowCount: 65, headerRows: [], extraRowsAfter62: [] },
    },
  ];
  fixture.tables.accounting_pl_lines = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 2,
      section: "Overheads",
      account_name: "General Expenses",
      monthly_amounts: [0, 0, 0, 0, 0, 0, 100, 0, 0, 0, 0, 0],
      raw_row: ["General Expenses", "", "", "", "", "", "", 100, 0, 0, 0, 0, 0],
    },
  ];
  fixture.tables.pulse_recon_configs[0].pl_adds_grid = brokenGrid;
  fixture.tables.bank_recon_periods = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      month_key: "2611",
      is_complete: true,
      col_count: 119,
      pl_adds_json: [
        { rowNum: 3, accountName: "#REF! (Please use a desktop web browser to connect this sheet.)", amount: 0 },
        { rowNum: 4, accountName: "Travel - International", amount: 250 },
      ],
    },
  ];

  invalidateClientRelationalReconCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  makeStrictHarness(fixture);
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  const plDirect = await evaluateRelationalPLCompDirect(ctx);
  const grid = plDirect.grid;
  const travelRowIdx = grid.findIndex((r, idx) => idx >= 88 && r?.[4] === "Travel - International");
  assert.ok(travelRowIdx >= 88, "PLAdds-only expense category must be appended to PLComp!E89+");
  assert.equal(grid[travelRowIdx][12], 250, "PLComp Col M (PLAdds) must hold 250");
  assert.equal(grid[travelRowIdx][19], 250, "PLComp Col T (Combined) must hold 250");
  assert.equal(grid[82][12], 250, "PLComp Row 83 Col M total must include PLAdds-only category");
  assert.equal(grid[83][12], 250, "PLComp Row 84 [Total for month] must equal 250");
  assert.equal(grid[84][12], 0, "PLComp Row 85 variance must equal 0");

  // 3. When no extra-category PLAdds exist in displayed months, PLComp E89+ must remain unchanged
  fixture.tables.bank_recon_periods[0].pl_adds_json = [
    { rowNum: 3, accountName: "#REF! (Please use a desktop web browser to connect this sheet.)", amount: 0 },
  ];
  makeStrictHarness(fixture);
  const ctxNoExtra = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const plNoExtra = await evaluateRelationalPLCompDirect(ctxNoExtra);
  assert.equal(
    plNoExtra.grid.some((r, idx) => idx >= 88 && r?.[4] === "Travel - International"),
    false,
    "PLComp must remain unchanged when no extra-category PLAdds exist"
  );
});

test("computeExpenseTransactionBreakdownEdits_ processes Outgoings-only and Chart-of-Accounts-only unreconciled categories while rejecting quarantined ones", async () => {
  const plCompGrid = Array.from({ length: 240 }, () => Array(25).fill(""));
  plCompGrid[0][5] = "Nov 26";
  plCompGrid[88][4] = "General Expenses";
  plCompGrid[88][5] = 0;
  plCompGrid[179][1] = "Quarantined Expense"; // B180

  const plFromAppGrid = [
    ["Description", "Nov 26"],
    ["General Expenses", 100],
  ];

  const outgoingsValues = Array.from({ length: 310 }, () => Array(50).fill(""));
  outgoingsValues[0][6] = "Nov 26";
  outgoingsValues[123][0] = "Other expenses";
  outgoingsValues[125][0] = "General Expenses";
  outgoingsValues[126][0] = "Travel - International"; // Outgoings-only (not in PLComp/PLFromApp)
  outgoingsValues[223][0] = "Depreciation expense";
  outgoingsValues[226][0] = "Total other expenses";

  const reconGrid = Array.from({ length: 10 }, () => Array(105).fill(""));
  reconGrid[0][95] = "Ready";
  reconGrid[1][95] = true; // CR2 finalized
  reconGrid[0][104] = "Xero";
  // Row 4 (idx 3): Existing Outgoings-only category
  reconGrid[3][83] = "15-Nov-26";
  reconGrid[3][84] = "British Airways";
  reconGrid[3][86] = "-120";
  reconGrid[3][90] = "Travel - International";
  reconGrid[3][91] = "No";
  // Row 5 (idx 4): Chart-of-Accounts-only category (not yet in Outgoings or PLComp)
  reconGrid[4][83] = "16-Nov-26";
  reconGrid[4][84] = "BT Business";
  reconGrid[4][86] = "-60";
  reconGrid[4][90] = "Telephone & Internet";
  reconGrid[4][91] = "Yes"; // £50 net + £10 VAT
  // Row 6 (idx 5): Quarantined category (must still be rejected)
  reconGrid[5][83] = "17-Nov-26";
  reconGrid[5][84] = "Blocked Supplier";
  reconGrid[5][86] = "-99";
  reconGrid[5][90] = "Quarantined Expense";
  reconGrid[5][91] = "No";

  const tenantKeyInfo = {
    chart_of_accounts: [
      "489 - Telephone & Internet",
      "494 - Travel - International",
      "499 - Quarantined Expense",
    ],
    accounting_category_mappings: { otherCostOfSale: [] },
    contractor_categories: [],
    passthrough_categories: [],
  };

  const res = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues,
    outgoingsFormulas: outgoingsValues,
    plCompGrid,
    plFromAppGrid,
    tenantKeyInfo,
    reconTabsMap: { "2611": reconGrid },
    expenseRows: [],
    storedFingerprints: { "2026-11": { count: 0, netSum: 0, catSig: "", depChecked: true, lastCheckedAt: Date.now() } },
    nowDate: new Date("2026-12-01T00:00:00Z"),
    allowQuarantine: false,
  });

  assert.equal(res.success, true);
  // Existing Outgoings-only row updated
  assert.equal(res.nextOutgoingsValues[126][6], 120);
  // CoA-only category allocated into first blank row (row 128 -> idx 127)
  assert.equal(res.addedCategoryRows.length, 1);
  assert.equal(res.addedCategoryRows[0].rowNum, 128);
  assert.equal(res.addedCategoryRows[0].name, "Telephone & Internet");
  assert.equal(res.nextOutgoingsValues[127][0], "Telephone & Internet");
  assert.equal(res.nextOutgoingsValues[127][6], 50);

  // Row 300 breakdown JSON includes Travel & Telephone, excludes Quarantined Expense
  const row300 = JSON.parse(res.nextOutgoingsValues[299][6]);
  assert.ok(row300.some((t) => t.c === "Travel - International" && t.n === 120 && t.u === true));
  assert.ok(row300.some((t) => t.c === "Telephone & Internet" && t.n === 50 && t.v === 10 && t.u === true));
  assert.equal(row300.some((t) => t.c === "Quarantined Expense"), false);
});
