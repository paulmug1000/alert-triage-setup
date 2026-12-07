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
const { invalidateClientRelationalReconCache } = await import("../../services/relationalReconService.js");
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
  const wbSrc = fs.readFileSync(path.join(process.cwd(), "components/CashflowWorkbenchView.jsx"), "utf8");
  const tabSrc = fs.readFileSync(path.join(process.cwd(), "components/CashflowReconTab.jsx"), "utf8");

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
  const wbSrc = fs.readFileSync(path.join(process.cwd(), "components/CashflowWorkbenchView.jsx"), "utf8");
  const tabSrc = fs.readFileSync(path.join(process.cwd(), "components/CashflowReconTab.jsx"), "utf8");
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
  const wbSrc = fs.readFileSync(path.join(process.cwd(), "components/CashflowWorkbenchView.jsx"), "utf8");
  assert.match(wbSrc, /filterNonCashAdditions\(nonCashUnreconItems,\s*\{\s*filterCategory,\s*filterAccount,\s*searchTerm,?\s*\}\)/);
  assert.match(wbSrc, /\{filteredNonCashUnreconItems\.length > 0 && \(/);
  assert.match(wbSrc, /\{reviewNonCashItems\.length > 0 && \(/);
});
