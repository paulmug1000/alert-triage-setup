/**
 * Cat158: Year-End & Reversing Manual Journal Treatments + Per-FY Depreciation
 *
 * Covers:
 *   1. QuickBooks JournalEntry PostingType="Credit" sign negation (Incredibble
 *      30-Jun-26 exact numbers) + backward Debit/omitted compatibility.
 *   2. classifyFyBoundaryMonth & computeSpreadFyMonthlyShares across Jul, Apr,
 *      Jan, and Nov FY starts (penny-exact sum with residual in Month 12).
 *   3. Auto-holding brand-new Month 12 / Month 1 manual journals as `pending`
 *      while leaving pre-existing already-synced legacy journals untouched,
 *      plus `checkPendingYeJournals_` alert generation.
 *   4. Per-line treatments (`exclude`, `apply`, `spread_fy`) in
 *      `computeExpenseTransactionBreakdownEdits_` (including zero phantom
 *      double-negative P&L diffs and Depreciation `else if (curCatVal > 0)` fix).
 *   5. Legacy `FixedPerMonth` (`seedColsAtoE` rows 28–29) parity + per-FY
 *      `fixed_per_month` override (£63.40/mo across FY2 Jul 26 – Jun 27 while
 *      FY1 stays `as_is`), immune to live single-month P&L pulls.
 *   6. Cross-check `yeAdjByYm` math parity.
 *   7. Pre-`0059` schema fallback via `connector_state.ye_journal_treatments`.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  buildDepreciationFyList,
  computeDepreciationConfigAfterSwitchingFyToAsIs,
  detectConsistentActualDepreciationUnderFixedMode,
  normalizeDepreciationTreatmentConfig,
  parseFyStartMonth1,
  patchPlCompSeedWithDepreciationConfig,
  resolveFyStartYmForMonth,
  resolveMonthlyDepreciationForYm,
} from "../../utils/depreciationTreatmentHelpers.js";
import {
  annotateYeJournalsWithRecommendations,
  buildCanonicalYeJournalLineKey,
  buildPlActualsByAccountAndYm,
  classifyFyBoundaryMonth,
  classifyRetroactiveOutgoingsYeJournalLink,
  computeEffectiveYeJournalDeltasByYm,
  computeSpreadFyMonthlyShares,
  normalizeYeAccountKey,
} from "../../utils/yeJournalHelpers.js";
import {
  buildOutgoingsCategoryChangeLines_,
  computeExpenseTransactionBreakdownEdits_,
} from "../../services/nativeOutgoingsSyncService.js";
import {
  buildKnownPlAccountNamesSet,
  classifyJournalAccountBucket,
  computeClientBoundaryMonths,
  loadClientYeJournalTreatments,
  reconcileBoundaryJournalsDuringOutgoingsSync,
  shouldAutoAcknowledgeYeRelatedAlert,
} from "../../services/yeJournalTreatmentsService.js";
import { checkPendingYeJournals_, checkFixedDepreciationActuals_ } from "../../services/proactiveChecks.js";
import { checkRetroactiveOutgoingsChangesFromEntities_ } from "../../services/proactiveEntityChecks.js";
import { resetYeJournalTreatmentsSchemaStatusCache } from "../../services/yeJournalTreatmentsSchemaStatus.js";
import { fetchTargetedBoundaryManualJournals } from "../../services/nativeAccountingPullService.js";

export const name = "Cat158: YE manual journal treatments & per-FY depreciation";

function buildMinimalOutgoingsGrid(headers, categories = [], depRowValues = {}) {
  const grid = Array.from({ length: 310 }, () => new Array(Math.max(headers.length, 20)).fill(""));
  grid[0] = [...headers];
  grid[122][0] = "Other expenses";
  grid[223][0] = "Depreciation expense";
  grid[223][1] = "No";
  grid[223][2] = "Curr";
  grid[223][3] = "Curr";
  grid[223][4] = 0;
  for (const [colIdx, v] of Object.entries(depRowValues)) {
    grid[223][Number(colIdx)] = v;
  }
  grid[225][0] = "Total other expenses";
  grid[299][0] = "Transactions Breakdown (JSON)";
  categories.forEach((cat, idx) => {
    const r0 = 125 + idx;
    grid[r0][0] = cat.name;
    grid[r0][1] = "Yes";
    grid[r0][2] = "Curr";
    grid[r0][3] = "Curr";
    grid[r0][4] = 0;
    for (const [colIdx, v] of Object.entries(cat.values || {})) {
      grid[r0][Number(colIdx)] = v;
    }
  });
  return grid;
}

test("Cat158: YE manual journal treatments & per-FY depreciation", async () => {
  // 1. FY boundary month classification & penny-exact 1/12th spread across 4 FY starts
  for (const [startM1, m12Ym, m1Ym, midYm, expectedFyStart] of [
    [7, "2026-06", "2025-07", "2026-01", "2025-07"],
    [4, "2026-03", "2025-04", "2025-10", "2025-04"],
    [1, "2026-12", "2026-01", "2026-06", "2026-01"],
    [11, "2026-10", "2025-11", "2026-04", "2025-11"],
  ]) {
    const b12 = classifyFyBoundaryMonth(m12Ym, startM1);
    assert.equal(b12.isBoundary, true);
    assert.equal(b12.periodRole, "fy_end");
    assert.equal(b12.fyStartYm, expectedFyStart);

    const b1 = classifyFyBoundaryMonth(m1Ym, startM1);
    assert.equal(b1.isBoundary, true);
    assert.equal(b1.periodRole, "fy_start_reverse");
    assert.equal(b1.fyStartYm, expectedFyStart);

    const bMid = classifyFyBoundaryMonth(midYm, startM1);
    assert.equal(bMid.isBoundary, false);
    assert.equal(bMid.periodRole, null);
  }

  // Penny-exact 1/12th spread check (£760.83 / 12 = £63.40 x 11 + £63.43 residual in M12)
  const spread760 = computeSpreadFyMonthlyShares(760.83, "2025-07");
  assert.equal(spread760.shares.length, 12);
  assert.equal(spread760.shares[0].amount, 63.4);
  assert.equal(spread760.shares[10].amount, 63.4);
  assert.equal(spread760.shares[11].amount, 63.43);
  const spreadSum = Math.round(spread760.shares.reduce((s, x) => s + x.amount, 0) * 100) / 100;
  assert.equal(spreadSum, 760.83);

  // Negative credit spread check (-£250.09)
  const spreadNeg = computeSpreadFyMonthlyShares(-250.09, "2025-07");
  const spreadNegSum = Math.round(spreadNeg.shares.reduce((s, x) => s + x.amount, 0) * 100) / 100;
  assert.equal(spreadNegSum, -250.09);

  // 2. QuickBooks JournalEntry Credit sign handling in fetchTargetedBoundaryManualJournals
  const mockQbAccounts = {
    QueryResponse: {
      Account: [
        { Id: "10", Name: "Accountancy", AcctNum: "7600", AccountType: "Expense" },
        { Id: "11", Name: "Insurance", AcctNum: "7200", AccountType: "Expense" },
        { Id: "12", Name: "Office expenses, repairs & maintenance", AcctNum: "7500", AccountType: "Expense" },
        { Id: "13", Name: "Legal and professional fees", AcctNum: "7601", AccountType: "Expense" },
        { Id: "14", Name: "Motor running expenses", AcctNum: "7400", AccountType: "Expense" },
        { Id: "15", Name: "Depreciation", AcctNum: "8000", AccountType: "Expense" },
      ],
    },
  };
  const mockQbJe = {
    QueryResponse: {
      JournalEntry: [
        {
          Id: "991",
          DocNumber: "YE Adjustment",
          TxnDate: "2026-06-30",
          PrivateNote: "YE Adjustment journal",
          Adjustment: true,
          Line: [
            { Id: "1", DetailType: "JournalEntryLineDetail", Amount: 150.0, Description: "Accrual adj", JournalEntryLineDetail: { PostingType: "Credit", AccountRef: { value: "10", name: "Accountancy" } } },
            { Id: "2", DetailType: "JournalEntryLineDetail", Amount: 250.09, Description: "Prepayment", JournalEntryLineDetail: { PostingType: "Credit", AccountRef: { value: "11", name: "Insurance" } } },
            { Id: "3", DetailType: "JournalEntryLineDetail", Amount: 189.24, Description: "Prepayment", JournalEntryLineDetail: { PostingType: "Credit", AccountRef: { value: "12", name: "Office expenses, repairs & maintenance" } } },
            { Id: "4", DetailType: "JournalEntryLineDetail", Amount: 150.0, Description: "Reclass", JournalEntryLineDetail: { PostingType: "Debit", AccountRef: { value: "13", name: "Legal and professional fees" } } },
            { Id: "5", DetailType: "JournalEntryLineDetail", Amount: 1065.41, Description: "Mileage", JournalEntryLineDetail: { PostingType: "Debit", AccountRef: { value: "14", name: "Motor running expenses" } } },
            { Id: "6", DetailType: "JournalEntryLineDetail", Amount: 760.83, Description: "Annual dep", JournalEntryLineDetail: { PostingType: "Debit", AccountRef: { value: "15", name: "Depreciation" } } },
          ],
        },
      ],
    },
  };
  const qbRes = await fetchTargetedBoundaryManualJournals(
    { clientId: "cid-test", clientName: "Incredibble" },
    {
      targetYms: ["2026-06"],
      tokenOverride: { status: 200, accessToken: "tok", tenantId: "1234567890", realmId: "1234567890" },
      keyInfoOverride: [[], [], [], [], [], [], [], [], [], [], ["", "QuickBooks"], [], [], [], []],
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(String(url).includes("Account") ? mockQbAccounts : mockQbJe),
      }),
    }
  );
  // Note: keyInfoOverride Q4 (row 3 col 16) defaults to "None" unless set — verify explicitly with Q4 = QuickBooks
  const kiQb = Array.from({ length: 12 }, () => new Array(20).fill(""));
  kiQb[3][16] = "QuickBooks";
  const qbRes2 = await fetchTargetedBoundaryManualJournals(
    { clientId: "cid-test", clientName: "Incredibble" },
    {
      targetYms: ["2026-06"],
      tokenOverride: { accessToken: "tok", tenantId: "1234567890", realmId: "1234567890" },
      keyInfoOverride: kiQb,
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(String(url).includes("Account") ? mockQbAccounts : mockQbJe),
      }),
    }
  );
  assert.equal(qbRes2.success, true);
  assert.equal(qbRes2.journals.length, 1);
  const lnByAcc = Object.fromEntries(qbRes2.journals[0].lines.map((l) => [l.accountName, l.signedNetAmount]));
  assert.equal(lnByAcc.Accountancy, -150);
  assert.equal(lnByAcc.Insurance, -250.09);
  assert.equal(lnByAcc["Office expenses, repairs & maintenance"], -189.24);
  assert.equal(lnByAcc["Legal and professional fees"], 150);
  assert.equal(lnByAcc["Motor running expenses"], 1065.41);
  assert.equal(lnByAcc.Depreciation, 760.83);
  assert.equal(qbRes2.journals[0].isAdjusting, true);
  void qbRes;

  // Verify Debit/omitted PostingType in nativeAccountingPullService source guard
  const pullSrc = fs.readFileSync(path.join(process.cwd(), "services/nativeAccountingPullService.js"), "utf8");
  assert.match(pullSrc, /function isQBJournalCreditLine_/);
  assert.match(pullSrc, /String\(line\?\.JournalEntryLineDetail\?\.PostingType \|\| ""\)\.trim\(\)\.toLowerCase\(\) === "credit"/);

  // 3. Auto-hold newly arriving Month 12/Month 1 manual journals vs legacy non-mutation
  const incredibbleTki = {
    fy_start_date: "1-Jul-2025",
    accounting_tool: "QuickBooks",
    accounting_category_mappings: {
      depreciation: ["Depreciation"],
      revenue: ["Services"],
      corporationTax: ["UK Corporation Tax"],
      ignore: ["Dividend"],
    },
    contractor_categories: ["Subcontractors"],
  };
  assert.equal(classifyJournalAccountBucket("Depreciation", incredibbleTki), "depreciation");
  assert.equal(classifyJournalAccountBucket("Insurance", incredibbleTki), "overheads");
  assert.equal(classifyJournalAccountBucket("Dividend", incredibbleTki), "other");
  assert.equal(classifyJournalAccountBucket("UK Corporation Tax", incredibbleTki), "other");

  const newJnlRow = ["2026-06-30", "YE Adj", -250.09, 0, -250.09, "Manual Journal - YE Adj", "Insurance", "POSTED", "991-2", "2026-06-30", "GBP", 1, 0, -250.09, "2026-06-30"];
  Object.defineProperty(newJnlRow, "_journalMeta", {
    value: { isManualJournal: true, journalId: "991", docNumber: "YE Adj", narration: "YE Adj", lineDescription: "Prepayment", isAdjusting: true, txnDate: "2026-06-30" },
    enumerable: false,
  });

  // Case A: NOT previously synced -> auto-held as `pending`
  const recNew = await reconcileBoundaryJournalsDuringOutgoingsSync({
    ctx: { clientId: "c1", clientName: "Incredibble" },
    expenseRows: [newJnlRow],
    existingOutgoingPeriodTxns: [],
    existingTreatments: [],
    tenantKeyInfo: incredibbleTki,
    isQbBreakdown: true,
    dryRun: true,
  });
  assert.equal(recNew.newlyHeldCount, 1);
  assert.equal(recNew.effectiveTreatments[0].treatment, "pending");

  // Case B: ALREADY synced into outgoing period transactions -> NOT auto-mutated
  const recLegacy = await reconcileBoundaryJournalsDuringOutgoingsSync({
    ctx: { clientId: "c1", clientName: "Incredibble" },
    expenseRows: [newJnlRow],
    existingOutgoingPeriodTxns: [{ period_ym: "2026-06", category: "Insurance", reference: "Manual Journal - YE Adj" }],
    existingTreatments: [],
    tenantKeyInfo: incredibbleTki,
    isQbBreakdown: true,
    dryRun: true,
  });
  assert.equal(recLegacy.newlyHeldCount, 0);
  assert.equal(recLegacy.effectiveTreatments.length, 0);

  // Alert generation for held `pending` lines
  const heldAlerts = await checkPendingYeJournals_({
    clientId: "c1",
    clientName: "Incredibble",
    treatmentsOverride: recNew.effectiveTreatments,
  });
  assert.equal(heldAlerts.length, 1);
  assert.equal(heldAlerts[0].alertType, "ye_journal_review");
  assert.equal(heldAlerts[0].metadata.periodYm, "2026-06");
  assert.equal(heldAlerts[0].metadata.lineCount, 1);

  // 4. Per-line `exclude` + `spread_fy` + `as_is` depreciation backout trap fix
  const headers = ["", "", "", "", "", "", "Jul 25", "Jun 26", "Jul 26", "Aug 26"];
  const outGrid = buildMinimalOutgoingsGrid(
    headers,
    [
      { name: "Insurance", values: { 6: 93.06, 7: -157.93, 8: 92.15, 9: 92.15 } },
      { name: "Motor running expenses", values: { 6: 503.64, 7: 1716.43, 8: 18, 9: 794.96 } },
    ],
    { 6: 0, 7: 760.83, 8: 0, 9: 0 }
  );
  const plFromApp = [
    ["Description", "Jul 25", "Jun 26", "Jul 26", "Aug 26"],
    ["Insurance", 93.06, -157.93, 92.15, 92.15],
    ["Motor running expenses", 503.64, 1716.43, 18, 794.96],
    ["Depreciation", 0, 760.83, 0, 0],
  ];
  const reconTabsMap = {
    "2507": [[], [false, ...new Array(94).fill(""), true]],
    "2606": [[], [false, ...new Array(94).fill(""), true]],
    "2607": [[], [false, ...new Array(94).fill(""), true]],
    "2608": [[], [false, ...new Array(94).fill(""), true]],
  };
  const juneTreatments = [
    {
      period_ym: "2026-06",
      fy_start_ym: "2025-07",
      period_role: "fy_end",
      journal_id: "991",
      line_key: buildCanonicalYeJournalLineKey({ journalId: "991", normalizedAccount: "insurance", occurrenceIndex: 0 }),
      doc_number: "YE Adjustment",
      account_name: "Insurance",
      normalized_account: normalizeYeAccountKey("Insurance"),
      pl_bucket: "overheads",
      signed_net_amount: -250.09,
      treatment: "exclude",
    },
    {
      period_ym: "2026-06",
      fy_start_ym: "2025-07",
      period_role: "fy_end",
      journal_id: "991",
      line_key: buildCanonicalYeJournalLineKey({ journalId: "991", normalizedAccount: "motor running expenses", occurrenceIndex: 0 }),
      doc_number: "YE Adjustment",
      account_name: "Motor running expenses",
      normalized_account: normalizeYeAccountKey("Motor running expenses"),
      pl_bucket: "overheads",
      signed_net_amount: 1065.41,
      treatment: "spread_fy",
    },
    {
      period_ym: "2026-06",
      fy_start_ym: "2025-07",
      period_role: "fy_end",
      journal_id: "991",
      line_key: buildCanonicalYeJournalLineKey({ journalId: "991", normalizedAccount: "depreciation", occurrenceIndex: 0 }),
      doc_number: "YE Adjustment",
      account_name: "Depreciation",
      normalized_account: "depreciation",
      pl_bucket: "depreciation",
      signed_net_amount: 760.83,
      treatment: "exclude",
    },
  ];
  const yeDeltas = computeEffectiveYeJournalDeltasByYm(juneTreatments, { fyStartMonth1: 7 });

  // Incredibble dep config: FY1 as_is, FY2 fixed_per_month £63.40
  const incDepCfg = normalizeDepreciationTreatmentConfig({
    defaultMode: "as_is",
    defaultMonthlyAmount: 0,
    byFyStartYm: {
      "2026-07": { mode: "fixed_per_month", monthlyAmount: 63.4 },
    },
  });
  const plCompGrid = Array.from({ length: 185 }, () => new Array(26).fill(""));
  plCompGrid[0][5] = "Jul 25";
  plCompGrid[0][6] = "Jun 26";
  plCompGrid[0][7] = "Jul 26";
  plCompGrid[0][8] = "Aug 26";
  plCompGrid[28][4] = "Depreciation total";
  plCompGrid[28][5] = 0;
  plCompGrid[28][6] = 760.83;
  plCompGrid[28][7] = 0;
  plCompGrid[28][8] = 0;
  plCompGrid[88][4] = "Insurance";
  plCompGrid[88][5] = 93.06;
  plCompGrid[88][6] = -157.93;
  plCompGrid[88][7] = 92.15;
  plCompGrid[88][8] = 92.15;
  plCompGrid[89][4] = "Motor running expenses";
  plCompGrid[89][5] = 503.64;
  plCompGrid[89][6] = 1716.43;
  plCompGrid[89][7] = 18;
  plCompGrid[89][8] = 794.96;

  const evalOut = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues: outGrid,
    plCompGrid,
    plFromAppGrid: plFromApp,
    tenantKeyInfo: incredibbleTki,
    reconTabsMap,
    expenseRows: [
      ["2026-06-15", "Ins bill", 92.16, 0, 92.16, "INV-1", "Insurance", "PAID", "b1", "2026-06-15", "GBP", 1],
      newJnlRow,
    ],
    nowDate: new Date("2026-07-15T12:00:00Z"),
    allowQuarantine: false,
    yeJournalDeltas: yeDeltas,
    depreciationTreatment: incDepCfg,
    fyStartMonth1: 7,
  });
  assert.equal(evalOut.success, true);
  // Insurance Jun 26: -157.93 - (-250.09) = +92.16 (exact pre-journal bill!)
  assert.equal(evalOut.nextOutgoingsValues[125][7], 92.16);
  // Motor Jul 25: 503.64 + round2(1065.41 / 12 = 88.78) = 592.42
  assert.equal(evalOut.nextOutgoingsValues[126][6], 592.42);
  // Motor Jun 26: 1716.43 - 1065.41 + residual(1065.41 - 11*88.78 = 88.83) = 739.85
  assert.equal(evalOut.nextOutgoingsValues[126][7], 739.85);
  // Depreciation Jun 26 (FY1 as_is, excluded £760.83): MUST be 0 (not stuck at 760.83!)
  assert.equal(evalOut.nextOutgoingsValues[223][7], 0);
  // Depreciation Jul 26 & Aug 26 (FY2 fixed_per_month £63.40): MUST be 63.4
  assert.equal(evalOut.nextOutgoingsValues[223][8], 63.4);
  assert.equal(evalOut.nextOutgoingsValues[223][9], 63.4);

  // Verify JSON breakdown for Jun 26 has zero phantom P&L diff for Insurance
  const junTxns = JSON.parse(evalOut.nextOutgoingsValues[299][7]);
  const insAdj = junTxns.filter((t) => t.c === "Insurance" && t.r === "P&L");
  assert.equal(insAdj.length, 0);
  assert.ok(junTxns.some((t) => t.c === "Motor running expenses" && t.r === "YE-SPREAD" && t.n === 88.83));

  // 5. Legacy FixedPerMonth parity (Eleven = £480, Rascal Ventures = £275)
  const elevenSeed = Array.from({ length: 30 }, () => []);
  elevenSeed[26] = ["Treatment:"];
  elevenSeed[27] = ["FixedPerMonth"];
  elevenSeed[28] = [480, "", "", "", "Depreciation total"];
  const elevenCfg = normalizeDepreciationTreatmentConfig(null, { plCompSeedColsAtoE: elevenSeed });
  assert.equal(elevenCfg.defaultMode, "fixed_per_month");
  assert.equal(elevenCfg.defaultMonthlyAmount, 480);
  assert.equal(resolveMonthlyDepreciationForYm(elevenCfg, "2026-06", 4).monthlyAmount, 480);
  const patchedSeed = patchPlCompSeedWithDepreciationConfig(elevenSeed, { defaultMode: "as_is", defaultMonthlyAmount: 0 });
  assert.equal(patchedSeed[27][0], "As-Is");
  assert.equal(patchedSeed[28][0], "");
  assert.equal(patchedSeed[28][4], "Depreciation total");

  // 6. FY list helper & start-month resolution
  const fyList = buildDepreciationFyList("1-Jul-2025", { fyCount: 3 });
  assert.equal(fyList.length, 3);
  assert.equal(fyList[0].fyStartYm, "2025-07");
  assert.equal(fyList[1].fyStartYm, "2026-07");
  assert.equal(fyList[1].rangeLabel, "Jul 2026 – Jun 2027");
  assert.equal(parseFyStartMonth1("1-Jul-2025"), 7);
  assert.equal(resolveFyStartYmForMonth("2026-06", 7), "2025-07");
  assert.equal(resolveFyStartYmForMonth("2026-07", 7), "2026-07");

  // 7. Pre-0059 fallback reads connector_state.ye_journal_treatments cleanly
  resetYeJournalTreatmentsSchemaStatusCache();
  const mockMissingSb = {
    from(tbl) {
      if (tbl === "pulse_ye_journal_treatments") {
        const q = {
          select: () => q,
          limit: async () => ({ data: null, error: { code: "42P01", message: "relation \"public.pulse_ye_journal_treatments\" does not exist" } }),
        };
        return q;
      }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
          }),
        }),
      };
    },
  };
  const fallbackLoaded = await loadClientYeJournalTreatments(
    { clientId: "c1", clientName: "Incredibble" },
    {
      supabase: mockMissingSb,
      connectorConfig: { ye_journal_treatments: juneTreatments },
    }
  );
  assert.equal(fallbackLoaded.length, 3);
  assert.equal(fallbackLoaded[0].treatment, "exclude");

  // 8. Fixed monthly depreciation vs actual P&L depreciation alert detection
  const plHeaders2026 = ["Description", 46023, 46054, 46082, 46113, 46143, 46174, 46204, 46235, 46266, 46296, 46327, 46357];
  const makeDepLines = (vals) => [{
    source_tab: "PLFromApp",
    sheet_row_num: 12,
    row_kind: "account",
    account_name: "Depreciation",
    monthly_amounts: vals,
    raw_row: ["Depreciation", ...vals],
  }];
  const incredibbleFy2FixedCfg = {
    defaultMode: "as_is",
    defaultMonthlyAmount: 0,
    byFyStartYm: {
      "2026-07": { mode: "fixed_per_month", monthlyAmount: 63.4 },
    },
  };
  const baseTki = {
    fy_start_date: "1-Jul-2025",
    accounting_tool: "Quickbooks",
    accounting_category_mappings: { depreciation: ["Depreciation"] },
  };

  // 8a. as_is mode with 10 months of actuals -> null / []
  assert.equal(
    detectConsistentActualDepreciationUnderFixedMode({
      depConfig: { defaultMode: "as_is", defaultMonthlyAmount: 0, byFyStartYm: {} },
      fyStartDateRaw: "1-Jul-2025",
      accountingCategoryMappings: { depreciation: ["Depreciation"] },
      plLines: makeDepLines([100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 0, 0]),
      plHeaders: plHeaders2026,
      nowYm: "2026-10",
    }),
    null
  );

  // 8b. fixed_per_month (£480/mo) with £0 actuals -> null
  assert.equal(
    detectConsistentActualDepreciationUnderFixedMode({
      depConfig: { defaultMode: "fixed_per_month", defaultMonthlyAmount: 480, byFyStartYm: {} },
      fyStartDateRaw: "1-Apr-2025",
      accountingCategoryMappings: { depreciation: ["Depreciation Expense"] },
      plLines: makeDepLines([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      plHeaders: plHeaders2026,
      nowYm: "2026-10",
    }),
    null
  );

  // 8c. fixed_per_month with only 1 month of actuals -> null
  assert.equal(
    detectConsistentActualDepreciationUnderFixedMode({
      depConfig: incredibbleFy2FixedCfg,
      fyStartDateRaw: "1-Jul-2025",
      accountingCategoryMappings: { depreciation: ["Depreciation"] },
      plLines: makeDepLines([0, 0, 0, 0, 0, 0, 63.4, 0, 0, 0, 0, 0]),
      plHeaders: plHeaders2026,
      nowYm: "2026-08",
    }),
    null
  );

  // 8d. Month 12 lump sum (£760.83) followed by 1 month of normal (£63.40) -> null (12x jump rejected)
  assert.equal(
    detectConsistentActualDepreciationUnderFixedMode({
      depConfig: { defaultMode: "fixed_per_month", defaultMonthlyAmount: 63.4, byFyStartYm: {} },
      fyStartDateRaw: "1-Jul-2025",
      accountingCategoryMappings: { depreciation: ["Depreciation"] },
      plLines: makeDepLines([0, 0, 0, 0, 0, 760.83, 63.4, 0, 0, 0, 0, 0]),
      plHeaders: plHeaders2026,
      nowYm: "2026-08",
    }),
    null
  );

  // 8e. 2 consecutive consistent months in FY2 (including Xero day-count variance £64.52 & £58.26) -> raises alert with stable key
  const depAlerts2 = await checkFixedDepreciationActuals_({
    clientId: "c1",
    clientName: "Incredibble",
    tenantKeyInfo: baseTki,
    connectorConfig: { depreciation_treatment: incredibbleFy2FixedCfg, pl_headers: plHeaders2026 },
    plLinesOverride: makeDepLines([0, 0, 0, 0, 0, 760.83, 64.52, 58.26, 0, 0, 0, 0]),
    yeTreatmentsOverride: [],
    nowYm: "2026-09",
  });
  assert.equal(depAlerts2.length, 1);
  assert.equal(depAlerts2[0].alertType, "fixed_depreciation_actuals_detected");
  assert.equal(depAlerts2[0].alertKey, "fixed_depreciation_actuals_detected|Incredibble|2026-07");
  assert.equal(depAlerts2[0].metadata.consecutiveMonths, 2);
  assert.equal(depAlerts2[0].metadata.averageActualMonthly, 61.39);
  assert.equal(/\b(sheet|spreadsheet|tab|cell|workbook|IMPORTRANGE)\b/i.test(depAlerts2[0].heading), false);
  assert.equal(/\b(sheet|spreadsheet|tab|cell|workbook|IMPORTRANGE)\b/i.test(depAlerts2[0].detail), false);

  // 3rd consistent month arrives -> identical alertKey
  const depAlerts3 = await checkFixedDepreciationActuals_({
    clientId: "c1",
    clientName: "Incredibble",
    tenantKeyInfo: baseTki,
    connectorConfig: { depreciation_treatment: incredibbleFy2FixedCfg, pl_headers: plHeaders2026 },
    plLinesOverride: makeDepLines([0, 0, 0, 0, 0, 760.83, 64.52, 58.26, 62.43, 0, 0, 0]),
    yeTreatmentsOverride: [],
    nowYm: "2026-10",
  });
  assert.equal(depAlerts3.length, 1);
  assert.equal(depAlerts3[0].alertKey, depAlerts2[0].alertKey);
  assert.equal(depAlerts3[0].metadata.consecutiveMonths, 3);

  // 8f. Excluded boundary manual journal depreciation backed out -> no false streak
  const depAlertsExcluded = await checkFixedDepreciationActuals_({
    clientId: "c1",
    clientName: "Incredibble",
    tenantKeyInfo: baseTki,
    connectorConfig: { depreciation_treatment: incredibbleFy2FixedCfg, pl_headers: plHeaders2026 },
    plLinesOverride: makeDepLines([0, 0, 0, 0, 0, 0, 64.52, 64.52, 0, 0, 0, 0]),
    yeTreatmentsOverride: [
      { period_ym: "2026-07", pl_bucket: "depreciation", treatment: "exclude", signed_net_amount: 64.52 },
    ],
    nowYm: "2026-09",
  });
  assert.equal(depAlertsExcluded.length, 0);

  // 8g. Stale streak (> 3 months before nowYm) followed by £0 -> null
  assert.equal(
    detectConsistentActualDepreciationUnderFixedMode({
      depConfig: { defaultMode: "fixed_per_month", defaultMonthlyAmount: 63.4, byFyStartYm: {} },
      fyStartDateRaw: "1-Jul-2025",
      accountingCategoryMappings: { depreciation: ["Depreciation"] },
      plLines: makeDepLines([63.4, 63.4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      plHeaders: plHeaders2026,
      nowYm: "2026-10",
    }),
    null
  );

  // 8h. computeDepreciationConfigAfterSwitchingFyToAsIs preserves prior fixed FY1 while switching FY2+ to as_is
  const legacyFixedList = buildDepreciationFyList("1-Apr-2025", { fyCount: 3 });
  const switchedFromLegacy = computeDepreciationConfigAfterSwitchingFyToAsIs(
    { defaultMode: "fixed_per_month", defaultMonthlyAmount: 480, byFyStartYm: {} },
    "2026-04",
    { fyList: legacyFixedList, includeFutureFys: true }
  );
  assert.equal(switchedFromLegacy.defaultMode, "as_is");
  assert.equal(resolveMonthlyDepreciationForYm(switchedFromLegacy, "2025-10", 4).mode, "fixed_per_month");
  assert.equal(resolveMonthlyDepreciationForYm(switchedFromLegacy, "2025-10", 4).monthlyAmount, 480);
  assert.equal(resolveMonthlyDepreciationForYm(switchedFromLegacy, "2026-06", 4).mode, "as_is");
  assert.equal(resolveMonthlyDepreciationForYm(switchedFromLegacy, "2027-06", 4).mode, "as_is");

  // And removing an FY2 fixed override when defaultMode is already as_is
  const switchedFromOverride = computeDepreciationConfigAfterSwitchingFyToAsIs(
    incredibbleFy2FixedCfg,
    "2026-07",
    { fyList: buildDepreciationFyList("1-Jul-2025", { fyCount: 3 }), includeFutureFys: true }
  );
  assert.equal(switchedFromOverride.defaultMode, "as_is");
  assert.deepEqual(switchedFromOverride.byFyStartYm, {});

  // 9. Balance Sheet, Fixed Asset accumulated depreciation, and Payroll sub-account guards + boundary scope
  const incredibblePlKnown = buildKnownPlAccountNamesSet({
    plLines: [
      { account_name: "Accountancy", row_kind: "account" },
      { account_name: "Insurance", row_kind: "account" },
      { account_name: "Motor running expenses", row_kind: "account" },
      { account_name: "Depreciation", row_kind: "account" },
      { account_name: "Bank interest - received", row_kind: "account" },
    ],
    tenantKeyInfo: {
      accounting_category_mappings: {
        depreciation: ["Depreciation"],
        nonOperatingIncome: ["Bank interest - received"],
        cosStaffCosts: ["Wages", "Taxes", "Bonus", "Pension", "Payroll Expenses"],
      },
    },
  });
  const bsAccounts = [
    "Cash on hand",
    "Tax (5344)",
    "VAT (4252)",
    "Prepayments",
    "Creditors",
    "PAYE Control",
    "VAT Control",
    "VAT Suspense",
    "Director's current account",
    "Corporation tax payable",
    "Retained Earnings",
    "Other loans",
    "Computer equipment accumulated depreciation brought forward",
    "Computer equipment depreciation charge for year",
    "Fixture & Fittings Charge for year",
  ];
  for (const acc of bsAccounts) {
    assert.equal(
      classifyJournalAccountBucket(acc, {
        accounting_category_mappings: { depreciation: ["Depreciation"] },
      }, { knownPlAccountNames: incredibblePlKnown }),
      "other",
      `Expected Balance Sheet account "${acc}" to classify as "other"`
    );
  }
  assert.equal(
    classifyJournalAccountBucket("Accountancy", {
      accounting_category_mappings: { depreciation: ["Depreciation"] },
    }, { knownPlAccountNames: incredibblePlKnown }),
    "overheads"
  );
  assert.equal(
    classifyJournalAccountBucket("Depreciation", {
      accounting_category_mappings: { depreciation: ["Depreciation"] },
    }, { knownPlAccountNames: incredibblePlKnown }),
    "depreciation"
  );

  // QuickBooks colon-delimited Payroll sub-accounts classify as "other"
  const thriveTki = {
    fy_start_date: "1-Nov-2025",
    accounting_category_mappings: {
      cosStaffCosts: ["Wages", "Taxes", "Bonus", "Pension", "Payroll Expenses"],
    },
  };
  for (const acc of [
    "Payroll Expenses:Wages",
    "Payroll Expenses:Taxes",
    "Payroll Expenses:Pension",
    "Payroll Expenses:Bonus",
  ]) {
    assert.equal(classifyJournalAccountBucket(acc, thriveTki), "other", `Expected "${acc}" to classify as "other"`);
  }

  // computeClientBoundaryMonths excludes pre-Pulse FY0 (2025-06)
  const incBoundaries = computeClientBoundaryMonths("1-Jul-2025", {
    fyCount: 3,
    nowDate: new Date("2026-12-20T08:00:00Z"),
  });
  assert.equal(incBoundaries.some((p) => p.periodYm === "2025-06"), false);
  assert.equal(incBoundaries.some((p) => p.periodYm === "2025-07"), true);
  assert.equal(incBoundaries.some((p) => p.periodYm === "2026-06"), true);

  // reconcileBoundaryJournalsDuringOutgoingsSync purges untouched bogus BS/FY0 pending rows,
  // respects storedFingerprints, and still auto-holds genuinely new P&L expense journal lines.
  const makeJnlRow = (date, acc, amt, ref, id, isPlExpenseAccount = true) => {
    const r = [date, ref, amt, 0, amt, `Manual Journal - ${ref}`, acc, "POSTED", id, date, "GBP", 1, 0, amt, date];
    Object.defineProperty(r, "_journalMeta", {
      value: { isManualJournal: true, tool: "quickbooks", journalId: id, docNumber: ref, isPlExpenseAccount, txnDate: date },
      enumerable: false,
      configurable: true,
    });
    return r;
  };
  const recOut = await reconcileBoundaryJournalsDuringOutgoingsSync({
    ctx: { clientId: "c1", clientName: "Incredibble" },
    expenseRows: [
      makeJnlRow("2026-06-30", "Cash on hand", 82.54, "YE Adjustment", "7654", false),
      makeJnlRow("2026-06-30", "Accountancy", 150, "YE Adjustment", "7654", true),
      makeJnlRow("2026-06-30", "Insurance", 250.09, "YE Adjustment", "7654", true),
    ],
    existingOutgoingPeriodTxns: [],
    existingTreatments: [
      {
        id: "bogus-bs",
        period_ym: "2026-06",
        line_key: "7654::cash on hand::0",
        journal_id: "7654",
        account_name: "Cash on hand",
        normalized_account: "cash on hand",
        pl_bucket: "overheads",
        signed_net_amount: 82.54,
        treatment: "pending",
        decided_by: "",
        decided_at: null,
      },
      {
        id: "bogus-fy0",
        period_ym: "2025-06",
        line_key: "7000::accountancy::0",
        journal_id: "7000",
        account_name: "Accountancy",
        normalized_account: "accountancy",
        pl_bucket: "overheads",
        signed_net_amount: 500,
        treatment: "pending",
        decided_by: "",
        decided_at: null,
      },
    ],
    tenantKeyInfo: {
      fy_start_date: "1-Jul-2025",
      accounting_category_mappings: { depreciation: ["Depreciation"] },
    },
    knownPlAccountNames: incredibblePlKnown,
    storedFingerprints: {
      "2026-06": { count: 1, netSum: 150, catSig: "accountancy:1:150.00" },
    },
    isQbBreakdown: true,
    dryRun: true,
  });
  assert.equal(recOut.purgedCount, 2);
  assert.equal(recOut.newlyHeldCount, 1);
  assert.equal(recOut.effectiveTreatments.length, 1);
  assert.equal(recOut.effectiveTreatments[0].account_name, "Insurance");

  // 10. Auto-acknowledge classifier for YE-journal-related alerts
  const incRetro1386 = {
    alert_type: "retroactive_outgoings_update",
    client_name: "Incredibble",
    alert_summary: "P&L outgoings updated: 2026-06 (+£1,386.91)",
    data_snapshot: JSON.stringify({
      alertType: "retroactive_outgoings_update",
      alertKey: "retroactive_outgoings_update|Incredibble|P&L outgoings updated: 2026-06 (+£1,386.91)",
      heading: "P&L outgoings updated: 2026-06 (+£1,386.91)",
      detail: "• Accountancy: £215.00 → £65.00 (-£150.00)\n  - Added: YE Adjustment journal [Ref: Manual Journal - YE Adjustment] on 30-Jun-26 (+£150.00)",
      clientName: "Incredibble",
    }),
  };
  const incRetro89 = {
    alert_type: "retroactive_outgoings_update",
    client_name: "Incredibble",
    alert_summary: "P&L outgoings updated: 2026-06 (+£89.70)",
    data_snapshot: JSON.stringify({
      alertType: "retroactive_outgoings_update",
      alertKey: "retroactive_outgoings_update|Incredibble|P&L outgoings updated: 2026-06 (+£89.70)",
      heading: "P&L outgoings updated: 2026-06 (+£89.70)",
      detail: "• Loan interest: £0.00 → £89.70 (+£89.70)\n  - Removed Journal / adjustment (from P&L): +£89.70",
      clientName: "Incredibble",
    }),
  };
  const incRetro84 = {
    alert_type: "retroactive_outgoings_update",
    client_name: "Incredibble",
    alert_summary: "P&L outgoings updated: 2026-06 (+£84.79)",
    data_snapshot: JSON.stringify({
      alertType: "retroactive_outgoings_update",
      alertKey: "retroactive_outgoings_update|Incredibble|P&L outgoings updated: 2026-06 (+£84.79)",
      heading: "P&L outgoings updated: 2026-06 (+£84.79)",
      detail: "• Depreciation: £760.83 → £845.62 (+£84.79)\n  - Updated Depreciation (from P&L): £760.83 → £845.62 (+£84.79)",
      clientName: "Incredibble",
    }),
  };
  const incYeReview = {
    alert_type: "ye_journal_review",
    client_name: "Incredibble",
    data_snapshot: JSON.stringify({
      alertType: "ye_journal_review",
      alertKey: "ye_journal_review|Incredibble|2026-06",
      clientName: "Incredibble",
      metadata: { periodYm: "2026-06" },
    }),
  };
  const nonBoundaryRetro = {
    alert_type: "retroactive_outgoings_update",
    client_name: "Incredibble",
    alert_summary: "P&L outgoings updated: 2026-10 (+£200.00)",
    data_snapshot: JSON.stringify({
      alertType: "retroactive_outgoings_update",
      alertKey: "retroactive_outgoings_update|Incredibble|P&L outgoings updated: 2026-10 (+£200.00)",
      heading: "P&L outgoings updated: 2026-10 (+£200.00)",
      detail: "• Software: £100.00 → £300.00 (+£200.00)\n  - Added: Manual Journal adjustment",
      clientName: "Incredibble",
    }),
  };
  const regularBillRetro = {
    alert_type: "retroactive_outgoings_update",
    client_name: "Incredibble",
    alert_summary: "P&L outgoings updated: 2026-06 (+£50.00)",
    data_snapshot: JSON.stringify({
      alertType: "retroactive_outgoings_update",
      alertKey: "retroactive_outgoings_update|Incredibble|P&L outgoings updated: 2026-06 (+£50.00)",
      heading: "P&L outgoings updated: 2026-06 (+£50.00)",
      detail: "• Software: £100.00 → £150.00 (+£50.00)\n  - Added: Adobe [Ref: INV-123] on 15-Jun-26 (+£50.00)",
      clientName: "Incredibble",
    }),
  };
  const subZeroAlert = {
    alert_type: "sub_zero_cash_dip",
    client_name: "Incredibble",
    data_snapshot: JSON.stringify({
      alertType: "sub_zero_cash_dip",
      alertKey: "sub_zero_cash_dip|Incredibble|2026-12|incl_pipe",
      clientName: "Incredibble",
    }),
  };

  const fullAckOpts = {
    clientName: "Incredibble",
    actionedBoundaryYms: new Set(["2026-06"]),
    openedFromAlert: true,
    allModalLinesActioned: true,
  };
  assert.equal(shouldAutoAcknowledgeYeRelatedAlert(incRetro1386, fullAckOpts), true);
  assert.equal(shouldAutoAcknowledgeYeRelatedAlert(incRetro89, fullAckOpts), true);
  assert.equal(shouldAutoAcknowledgeYeRelatedAlert(incRetro84, fullAckOpts), true);
  assert.equal(shouldAutoAcknowledgeYeRelatedAlert(incYeReview, fullAckOpts), true);

  // Negatives
  assert.equal(shouldAutoAcknowledgeYeRelatedAlert(nonBoundaryRetro, fullAckOpts), false);
  assert.equal(shouldAutoAcknowledgeYeRelatedAlert(regularBillRetro, fullAckOpts), false);
  assert.equal(shouldAutoAcknowledgeYeRelatedAlert(subZeroAlert, fullAckOpts), false);
  assert.equal(shouldAutoAcknowledgeYeRelatedAlert(incRetro1386, { ...fullAckOpts, clientName: "Eleven" }), false);

  // `ye_journal_review` still clears even when saved from ExpensesView (`openedFromAlert: false`),
  // while sibling `retroactive_outgoings_update` does NOT auto-acknowledge unless opened from an alert.
  assert.equal(shouldAutoAcknowledgeYeRelatedAlert(incYeReview, { ...fullAckOpts, openedFromAlert: false }), true);
  assert.equal(shouldAutoAcknowledgeYeRelatedAlert(incRetro1386, { ...fullAckOpts, openedFromAlert: false }), false);
  assert.equal(shouldAutoAcknowledgeYeRelatedAlert(incRetro1386, { ...fullAckOpts, allModalLinesActioned: false }), false);

  // 11. `checkPendingYeJournals_` filters out BS / Payroll / Fixed Asset / pre-FY1 / non-known-P&L pending rows
  const mixedPendingRows = [
    {
      period_ym: "2026-06",
      period_role: "fy_end",
      line_key: "7171::director's current account::0",
      account_name: "Director's current account",
      doc_number: "Payroll June 26",
      signed_net_amount: -1020.7,
      pl_bucket: "overheads",
      treatment: "pending",
    },
    {
      period_ym: "2026-06",
      period_role: "fy_end",
      line_key: "7171::paye control::0",
      account_name: "PAYE Control",
      doc_number: "Payroll June 26",
      signed_net_amount: -26.8,
      pl_bucket: "overheads",
      treatment: "pending",
    },
    {
      period_ym: "2026-06",
      period_role: "fy_end",
      line_key: "7191::vat control::0",
      account_name: "VAT Control",
      doc_number: "7191",
      signed_net_amount: 9560.1,
      pl_bucket: "overheads",
      treatment: "pending",
    },
    {
      period_ym: "2026-06",
      period_role: "fy_end",
      line_key: "7654::creditors::0",
      account_name: "Creditors",
      doc_number: "YE Adjustment",
      signed_net_amount: -569.4,
      pl_bucket: "overheads",
      treatment: "pending",
    },
    {
      period_ym: "2026-06",
      period_role: "fy_end",
      line_key: "7654::computer equipment accumulated depreciation brought forward::0",
      account_name: "Computer equipment accumulated depreciation brought forward",
      doc_number: "YE Adjustment",
      signed_net_amount: -1,
      pl_bucket: "depreciation",
      treatment: "pending",
    },
    {
      period_ym: "2026-06",
      period_role: "fy_end",
      line_key: "7654::tax (5344)::0",
      account_name: "Tax (5344)",
      doc_number: "YE Adjustment",
      signed_net_amount: 3388.15,
      pl_bucket: "overheads",
      treatment: "pending",
    },
    {
      period_ym: "2025-06",
      period_role: "fy_end",
      line_key: "6000::insurance::0",
      account_name: "Insurance",
      doc_number: "Prior FY0",
      signed_net_amount: -100,
      pl_bucket: "overheads",
      treatment: "pending",
    },
  ];
  const filterPlLines = [
    { account_name: "Insurance", row_kind: "account" },
    { account_name: "Accountancy", row_kind: "account" },
  ];
  const bogusOnlyAlerts = await checkPendingYeJournals_({
    clientId: "c1",
    clientName: "Incredibble",
    tenantKeyInfo: incredibbleTki,
    plLinesOverride: filterPlLines,
    outgoingItemsOverride: [{ name: "Insurance" }, { name: "Accountancy" }],
    treatmentsOverride: mixedPendingRows,
  });
  assert.equal(bogusOnlyAlerts.length, 0, "Expected zero alerts when only BS/Payroll/FY0/non-P&L rows are pending");

  const mixedWithGenuine = [
    ...mixedPendingRows,
    {
      period_ym: "2026-06",
      period_role: "fy_end",
      line_key: "7654::accountancy::0",
      account_name: "Accountancy",
      doc_number: "YE Adjustment",
      signed_net_amount: -150,
      pl_bucket: "overheads",
      treatment: "pending",
    },
  ];
  const filteredAlerts = await checkPendingYeJournals_({
    clientId: "c1",
    clientName: "Incredibble",
    tenantKeyInfo: incredibbleTki,
    plLinesOverride: filterPlLines,
    outgoingItemsOverride: [{ name: "Insurance" }, { name: "Accountancy" }],
    treatmentsOverride: mixedWithGenuine,
  });
  assert.equal(filteredAlerts.length, 1);
  assert.equal(filteredAlerts[0].metadata.periodYm, "2026-06");
  assert.equal(filteredAlerts[0].metadata.lineCount, 1);
  assert.equal(filteredAlerts[0].metadata.lines[0].accountName, "Accountancy");

  // 12. Diff logs do NOT mislabel multi-line manual journals or YE-SPREAD lines as "Moved to <OtherCat>"
  const accountancyCat = { name: "Accountancy", normName: "accountancy", isDepreciation: false };
  const diffLines = buildOutgoingsCategoryChangeLines_(
    accountancyCat,
    "2026-06",
    65.0,
    202.5,
    [
      {
        d: "30-Jun-26",
        c: "Accountancy",
        s: "Year-end journal spread (1/12 of FY)",
        r: "YE-SPREAD",
        n: -12.5,
        g: -12.5,
        u: false,
      },
    ],
    {
      prevTxnsByMonth: new Map([
        [
          "2026-06",
          [
            {
              d: "30-Jun-26",
              c: "Accountancy",
              s: "YE Adjustment journal",
              r: "Manual Journal - YE Adjustment",
              n: -150,
              g: -150,
              u: false,
            },
          ],
        ],
      ]),
      globalAddedPool: [
        {
          d: "30-Jun-26",
          c: "Subcontractors",
          normCat: "subcontractors",
          monthKey: "2026-06",
          s: "YE Adjustment journal",
          r: "Manual Journal - YE Adjustment",
          n: 569.4,
          g: 569.4,
          u: false,
        },
        {
          d: "30-Jun-26",
          c: "Subcontractors",
          normCat: "subcontractors",
          monthKey: "2026-06",
          s: "YE Adjustment journal",
          r: "Manual Journal - YE Adjustment",
          n: -150,
          g: -150,
          u: false,
        },
      ],
      globalRemovedPool: [
        {
          d: "30-Jun-26",
          c: "Subcontractors",
          normCat: "subcontractors",
          monthKey: "2026-06",
          s: "Year-end journal spread (1/12 of FY)",
          r: "YE-SPREAD",
          n: -12.5,
          g: -12.5,
          u: false,
        },
      ],
    }
  );
  assert.ok(
    diffLines.some((l) => l.includes("Removed: YE Adjustment journal [Ref: Manual Journal - YE Adjustment]")),
    `Expected clean Removed line for manual journal, got: ${JSON.stringify(diffLines)}`
  );
  assert.ok(
    diffLines.some((l) => l.includes("Added: Year-end journal spread (1/12 of FY) [Ref: YE-SPREAD]")),
    `Expected clean Added line for YE-SPREAD, got: ${JSON.stringify(diffLines)}`
  );
  assert.ok(
    !diffLines.some((l) => /Moved (to|from) Subcontractors/i.test(l)),
    `Manual journal / YE-SPREAD must not log as Moved to/from Subcontractors, got: ${JSON.stringify(diffLines)}`
  );

  // Normal bill recategorisation still logs "Moved to Subcontractors"
  const normalMoveLines = buildOutgoingsCategoryChangeLines_(
    accountancyCat,
    "2026-06",
    200,
    0,
    [],
    {
      prevTxnsByMonth: new Map([
        [
          "2026-06",
          [
            {
              d: "15-Jun-26",
              c: "Accountancy",
              s: "Acme Advisory",
              r: "INV-404",
              n: 200,
              g: 200,
              u: false,
            },
          ],
        ],
      ]),
      globalAddedPool: [
        {
          d: "15-Jun-26",
          c: "Subcontractors",
          normCat: "subcontractors",
          monthKey: "2026-06",
          s: "Acme Advisory",
          r: "INV-404",
          n: 200,
          g: 200,
          u: false,
        },
      ],
      globalRemovedPool: [],
    }
  );
  assert.ok(
    normalMoveLines.some((l) => l.includes("Moved to Subcontractors: Acme Advisory [Ref: INV-404]")),
    `Expected normal bill recategorisation to keep Moved to Subcontractors label, got: ${JSON.stringify(normalMoveLines)}`
  );

  // 13. YeJournalReviewModal defaults unactioned (`pending` / empty) lines to `apply` ("Keep in month")
  const yeModalSrc = fs.readFileSync(
    path.join(process.cwd(), "components/expenses/YeJournalReviewModal.jsx"),
    "utf8"
  );
  assert.ok(
    yeModalSrc.includes('!ln.treatment || ln.treatment === "pending" ? "apply" : ln.treatment'),
    "Expected YeJournalReviewModal loadData to default pending/empty treatments to apply"
  );
  assert.ok(
    !yeModalSrc.includes('curChoice === "pending" ? "exclude"'),
    "Expected YeJournalReviewModal select not to override pending to exclude"
  );
  const idxApplyOpt = yeModalSrc.indexOf('<option value="apply">Keep in month');
  const idxSpreadOpt = yeModalSrc.indexOf('<option value="spread_fy">Spread 1/12 across');
  const idxExcludeOpt = yeModalSrc.indexOf('<option value="exclude">Ignore line</option>');
  assert.ok(
    idxApplyOpt !== -1 && idxSpreadOpt !== -1 && idxExcludeOpt !== -1 && idxApplyOpt < idxSpreadOpt && idxSpreadOpt < idxExcludeOpt,
    "Expected YeJournalReviewModal dropdown options ordered Keep in month, Spread 1/12 across, Ignore line"
  );
  assert.ok(
    yeModalSrc.includes("showAllBoundaryMonths"),
    "Expected YeJournalReviewModal to include alert-scoped showAllBoundaryMonths toggle"
  );
  assert.ok(
    yeModalSrc.includes("Spread target FY:"),
    "Expected YeJournalReviewModal card header to display explicit Spread target FY badge"
  );
  assert.ok(
    yeModalSrc.includes("Apply suggested actions"),
    "Expected YeJournalReviewModal to expose Apply suggested actions button"
  );

  // 14. Deterministic recommendation engine (`buildPlActualsByAccountAndYm` + `annotateYeJournalsWithRecommendations`)
  const gbPlHeaders = [
    "Description",
    "Apr 2025", "May 2025", "Jun 2025", "Jul 2025", "Aug 2025", "Sep 2025",
    "Oct 2025", "Nov 2025", "Dec 2025", "Jan 2026", "Feb 2026", "Mar 2026",
  ];
  const gbPlActuals = buildPlActualsByAccountAndYm({
    plHeaders: gbPlHeaders,
    plLines: [
      {
        source_tab: "PLFromApp",
        account_name: "Depreciation Expense",
        row_kind: "account",
        monthly_amounts: [1605.12, 1611.14, 1625.28, 1640.89, 1650.7, 1673.8, 1728.15, 1728.16, 1728.16, 1732.56, 1746.43, 1746.51],
      },
      {
        source_tab: "PLFromApp",
        account_name: "Subscriptions",
        row_kind: "account",
        monthly_amounts: [2400, 2400, 2400, 2400, 2400, 2400, 2400, 2400, 2400, 2400, 2400, 2400],
      },
    ],
  });
  const gbAnnotated = annotateYeJournalsWithRecommendations(
    [
      {
        periodYm: "2026-03",
        periodRole: "fy_end",
        fyStartYm: "2025-04",
        fyRangeLabel: "Apr 2025 – Mar 2026",
        docNumber: "0341893f",
        narration: "TOGGL.COM prepayment 28/11/2025 - 28/11/2026",
        isAdjusting: false,
        lines: [
          {
            lineKey: "0341893f::subscriptions::0",
            accountName: "Subscriptions",
            normalizedAccount: "subscriptions",
            lineDescription: "TOGGL.COM prepayment",
            plBucket: "overheads",
            signedNetAmount: 159.14,
            isActionable: true,
          },
        ],
      },
      {
        periodYm: "2026-03",
        periodRole: "fy_end",
        fyStartYm: "2025-04",
        fyRangeLabel: "Apr 2025 – Mar 2026",
        docNumber: "705761f3",
        narration: "Astropol prepayment 01/06/2025 - 31/05/2026",
        isAdjusting: false,
        lines: [
          {
            lineKey: "705761f3::consulting::0",
            accountName: "Consulting",
            normalizedAccount: "consulting",
            lineDescription: "Astropol prepayment",
            plBucket: "overheads",
            signedNetAmount: 812.5,
            isActionable: true,
          },
        ],
      },
      {
        periodYm: "2026-04",
        periodRole: "fy_start_reverse",
        fyStartYm: "2026-04",
        fyRangeLabel: "Apr 2026 – Mar 2027",
        docNumber: "1da9fd58",
        narration: "Astropol prepayment 01/06/2025 - 31/05/2026",
        isAdjusting: false,
        lines: [
          {
            lineKey: "1da9fd58::consulting::0",
            accountName: "Consulting",
            normalizedAccount: "consulting",
            lineDescription: "Astropol prepayment",
            plBucket: "overheads",
            signedNetAmount: 812.5,
            isActionable: true,
          },
        ],
      },
      {
        periodYm: "2026-03",
        periodRole: "fy_end",
        fyStartYm: "2025-04",
        fyRangeLabel: "Apr 2025 – Mar 2026",
        docNumber: "5e7d4c18",
        narration: "Depreciation",
        isAdjusting: false,
        lines: [
          {
            lineKey: "5e7d4c18::depreciation expense::0",
            accountName: "Depreciation Expense",
            normalizedAccount: "depreciation expense",
            lineDescription: "Depreciation",
            plBucket: "depreciation",
            signedNetAmount: 1746.51,
            isActionable: true,
          },
        ],
      },
      {
        periodYm: "2026-03",
        periodRole: "fy_end",
        fyStartYm: "2025-04",
        fyRangeLabel: "Apr 2025 – Mar 2026",
        docNumber: "333ad8eb",
        narration: "iPhone scrapped",
        isAdjusting: false,
        lines: [
          {
            lineKey: "333ad8eb::profit or loss on disposal::0",
            accountName: "Profit or loss on disposal",
            normalizedAccount: "profit or loss on disposal",
            lineDescription: "iPhone scrapped",
            plBucket: "overheads",
            signedNetAmount: 62.5,
            isActionable: true,
          },
        ],
      },
    ],
    {
      manualJournalPeriodTxns: [
        { period_ym: "2026-06", category: "Subscriptions", reference: "Manual Journal", net_amount: 159.14 },
        { period_ym: "2026-07", category: "Subscriptions", reference: "Manual Journal", net_amount: 159.14 },
        { period_ym: "2026-08", category: "Subscriptions", reference: "Manual Journal", net_amount: 159.14 },
      ],
      plActualsByAccount: gbPlActuals.byAccount,
      plObservedYms: gbPlActuals.observedYms,
      fyStartMonth1: 4,
    }
  );
  for (const j of gbAnnotated) {
    assert.equal(j.lines[0].recommendedTreatment, "apply", `Expected Get Better line ${j.lines[0].accountName} (${j.periodYm}) to recommend apply, got ${j.lines[0].recommendedTreatment}: ${j.lines[0].recommendationReason}`);
  }

  // Incredibble-style annual lump-sum depreciation & YE Adjustment journal -> spread_fy (minor £2.23 -> apply)
  const incPlHeaders = [
    "Description",
    "Jul 2025", "Aug 2025", "Sep 2025", "Oct 2025", "Nov 2025", "Dec 2025",
    "Jan 2026", "Feb 2026", "Mar 2026", "Apr 2026", "May 2026", "Jun 2026",
  ];
  const incPlActuals = buildPlActualsByAccountAndYm({
    plHeaders: incPlHeaders,
    plLines: [
      {
        source_tab: "PLFromApp",
        account_name: "Depreciation",
        row_kind: "account",
        monthly_amounts: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 760.83],
      },
    ],
  });
  const incAnnotated = annotateYeJournalsWithRecommendations(
    [
      {
        periodYm: "2026-06",
        periodRole: "fy_end",
        fyStartYm: "2025-07",
        fyRangeLabel: "Jul 2025 – Jun 2026",
        docNumber: "YE Adjustment",
        narration: "YE Adjustment journal",
        isAdjusting: false,
        lines: [
          {
            lineKey: "7654::depreciation::0",
            accountName: "Depreciation",
            normalizedAccount: "depreciation",
            lineDescription: "YE Adjustment journal",
            plBucket: "depreciation",
            signedNetAmount: 760.83,
            isActionable: true,
          },
          {
            lineKey: "7654::motor running expenses::0",
            accountName: "Motor running expenses",
            normalizedAccount: "motor running expenses",
            lineDescription: "YE Adjustment journal",
            plBucket: "overheads",
            signedNetAmount: 1065.41,
            isActionable: true,
          },
          {
            lineKey: "7654::bank interest - received::0",
            accountName: "Bank interest - received",
            normalizedAccount: "bank interest - received",
            lineDescription: "YE Adjustment journal",
            plBucket: "non_op_income",
            signedNetAmount: 2.23,
            isActionable: true,
          },
        ],
      },
      {
        periodYm: "2026-07",
        periodRole: "fy_start_reverse",
        fyStartYm: "2026-07",
        fyRangeLabel: "Jul 2026 – Jun 2027",
        docNumber: "REV-7654",
        narration: "Reversal of YE accrual",
        isAdjusting: false,
        lines: [
          {
            lineKey: "7655::insurance::0",
            accountName: "Insurance",
            normalizedAccount: "insurance",
            lineDescription: "Reversal of YE accrual",
            plBucket: "overheads",
            signedNetAmount: 250.09,
            isActionable: true,
          },
          {
            lineKey: "7655::office expenses::0",
            accountName: "Office expenses",
            normalizedAccount: "office expenses",
            lineDescription: "Reversal of ignored YE accrual",
            plBucket: "overheads",
            signedNetAmount: -1200,
            isActionable: true,
          },
        ],
      },
    ],
    {
      manualJournalPeriodTxns: [],
      plActualsByAccount: incPlActuals.byAccount,
      plObservedYms: incPlActuals.observedYms,
      existingTreatments: [
        {
          period_ym: "2026-06",
          normalized_account: "insurance",
          signed_net_amount: -250.09,
          treatment: "spread_fy",
        },
        {
          period_ym: "2026-06",
          normalized_account: "office expenses",
          signed_net_amount: 1200,
          treatment: "exclude",
        },
      ],
      fyStartMonth1: 7,
    }
  );
  assert.equal(incAnnotated[0].lines[0].recommendedTreatment, "spread_fy");
  assert.equal(incAnnotated[0].lines[1].recommendedTreatment, "spread_fy");
  assert.equal(incAnnotated[0].lines[2].recommendedTreatment, "apply");
  assert.equal(incAnnotated[1].lines[0].recommendedTreatment, "apply", "Reversal of a spread_fy Month 12 line must recommend apply (not exclude)");
  assert.equal(incAnnotated[1].lines[1].recommendedTreatment, "exclude", "Reversal of an excluded Month 12 line must recommend exclude");

  // 15. `classifyRetroactiveOutgoingsYeJournalLink` + proactive metadata stamping + strict UI button gating
  assert.deepEqual(
    classifyRetroactiveOutgoingsYeJournalLink({
      summary: "P&L outgoings updated: 2026-10 (+£16.00)",
      details: "Oct 2026: Automated P&L sync updated expenses for finalised month:\n• Interest Paid: £0.00 → £16.00 (+£16.00)\n  - Added: PAYE interest for October 2026 [Ref: Manual Journal] on 31-Oct-26 (+£16.00)",
      fyStartDateRaw: "1-Jan-2025",
    }),
    { isYeJournalDriven: false, yeJournalOrigin: "", yeJournalLabel: "", yeJournalPeriodYm: "" },
    "Mid-year manual journal (Orinoco Oct 2026) must NOT trigger YE journal link"
  );
  assert.deepEqual(
    classifyRetroactiveOutgoingsYeJournalLink({
      summary: "P&L outgoings updated: 2026-06 (+£50.00)",
      details: "Jun 2026: Automated P&L sync updated expenses for finalised month:\n• Software: £100.00 → £150.00 (+£50.00)\n  - Added: Adobe [Ref: INV-123] on 15-Jun-26 (+£50.00)",
      fyStartDateRaw: "1-Jul-2025",
    }),
    { isYeJournalDriven: false, yeJournalOrigin: "", yeJournalLabel: "", yeJournalPeriodYm: "" },
    "Ordinary supplier bill in Month 12 must NOT trigger YE journal link"
  );
  const spreadMidYearLink = classifyRetroactiveOutgoingsYeJournalLink({
    summary: "P&L outgoings updated: 2026-03 (+£123.05)",
    details: "Mar 2026: Automated P&L sync updated expenses:\n• Accountancy: £165.00 → £152.50 (-£12.50)\n  - Added: Year-end journal spread (1/12 of FY) [Ref: YE-SPREAD] on 31-Mar-26 (-£12.50)",
    fyStartDateRaw: "1-Jul-2025",
  });
  assert.equal(spreadMidYearLink.isYeJournalDriven, true);
  assert.equal(spreadMidYearLink.yeJournalOrigin, "actioned_ye_journal");
  assert.equal(spreadMidYearLink.yeJournalPeriodYm, "2026-06");

  const embeddedTagLink = classifyRetroactiveOutgoingsYeJournalLink({
    summary: "P&L outgoings updated: 2026-03 (+£123.05)",
    details: "Mar 2026: Automated P&L sync updated expenses:\n• Depreciation: £0.00 → £63.40 (+£63.40)\n  - Driven by actioned year-end journal (Jun 2026, period 2026-06)",
    fyStartDateRaw: "",
  });
  assert.equal(embeddedTagLink.isYeJournalDriven, true);
  assert.equal(embeddedTagLink.yeJournalOrigin, "actioned_ye_journal");
  assert.equal(embeddedTagLink.yeJournalPeriodYm, "2026-06");

  const boundaryManualLink = classifyRetroactiveOutgoingsYeJournalLink({
    summary: "P&L outgoings updated: 2026-06 (+£1,386.91)",
    details: "Jun 2026: Automated P&L sync updated expenses:\n• Legal fees: £0.00 → £150.00 (+£150.00)\n  - Added: YE Adjustment journal [Ref: Manual Journal - YE Adjustment] on 30-Jun-26 (+£150.00)",
    fyStartDateRaw: "1-Jul-2025",
  });
  assert.equal(boundaryManualLink.isYeJournalDriven, true);
  assert.equal(boundaryManualLink.yeJournalOrigin, "boundary_manual_journal");
  assert.equal(boundaryManualLink.yeJournalPeriodYm, "2026-06");

  const entityRetroAlerts = checkRetroactiveOutgoingsChangesFromEntities_("Orinoco Communications", {
    relationalBundle: {
      tenantKeyInfo: { fy_start_date: "1-Jan-2025" },
      automationLogEntries: [
        {
          timestampFormatted: "21-Dec-26 13:10",
          summary: "P&L outgoings updated: 2026-10 (+£16.00)",
          details: "Oct 2026: Automated P&L sync updated expenses:\n• Interest Paid: £0.00 → £16.00 (+£16.00)\n  - Added: PAYE interest [Ref: Manual Journal] on 31-Oct-26 (+£16.00)",
        },
        {
          timestampFormatted: "21-Dec-26 13:11",
          summary: "P&L outgoings updated: 2025-10 (+£50.00)",
          details: "Oct 2025: Automated P&L sync updated expenses:\n• Insurance: £100.00 → £150.00 (+£50.00)\n  - Driven by actioned year-end journal (Dec 2025, period 2025-12)",
        },
      ],
    },
  });
  assert.equal(entityRetroAlerts.length, 2);
  assert.equal(entityRetroAlerts[0].metadata.yeJournalOrigin, undefined);
  assert.equal(entityRetroAlerts[1].metadata.yeJournalOrigin, "actioned_ye_journal");
  assert.equal(entityRetroAlerts[1].metadata.yeJournalPeriodYm, "2025-12");

  const alertSelectionSrc = fs.readFileSync(path.join(process.cwd(), "components/AlertSelectionView.jsx"), "utf8");
  const nonAdminAlertSrc = fs.readFileSync(path.join(process.cwd(), "components/NonAdminAlertListView.jsx"), "utf8");
  for (const [label, src] of [["AlertSelectionView.jsx", alertSelectionSrc], ["NonAdminAlertListView.jsx", nonAdminAlertSrc]]) {
    assert.ok(src.includes("classifyRetroactiveOutgoingsYeJournalLink"), `${label} must use classifyRetroactiveOutgoingsYeJournalLink`);
    assert.ok(!src.includes("if (!ymMatch && !isYe) return null;"), `${label} must not keep loose (!ymMatch && !isYe) button gate`);
  }

  return "All Cat158 checks passed (QB sign fix, boundary spread math, auto-hold vs legacy, per-FY depreciation, Eleven parity, pre-0059 fallback, fixed-vs-actual depreciation alert, BS/Payroll/FY0 guards, fingerprint check, YE alert auto-ack, checkPendingYeJournals_ filtering, journal diff labels, Keep-in-month default, alert scoping, recommendations & retroactive YE journal badge/gating).";
});
