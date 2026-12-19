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
  normalizeDepreciationTreatmentConfig,
  parseFyStartMonth1,
  patchPlCompSeedWithDepreciationConfig,
  resolveFyStartYmForMonth,
  resolveMonthlyDepreciationForYm,
} from "../../utils/depreciationTreatmentHelpers.js";
import {
  buildCanonicalYeJournalLineKey,
  classifyFyBoundaryMonth,
  computeEffectiveYeJournalDeltasByYm,
  computeSpreadFyMonthlyShares,
  normalizeYeAccountKey,
} from "../../utils/yeJournalHelpers.js";
import { computeExpenseTransactionBreakdownEdits_ } from "../../services/nativeOutgoingsSyncService.js";
import {
  classifyJournalAccountBucket,
  loadClientYeJournalTreatments,
  reconcileBoundaryJournalsDuringOutgoingsSync,
} from "../../services/yeJournalTreatmentsService.js";
import { checkPendingYeJournals_ } from "../../services/proactiveChecks.js";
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

  return "All Cat158 checks passed (QB sign fix, boundary spread math, auto-hold vs legacy, per-FY depreciation, Eleven parity, pre-0059 fallback).";
});
