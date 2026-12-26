import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  SPLIT_RECON_CATEGORY,
  detectHmrcTaxReference,
  evaluateBankReconRules,
  expandSplitTemplateForSignedAmount,
  validateAndNormalizeItemSplits,
  buildContextualLearningRows,
  indexLearningRowsIntoMap,
} from "../../utils/bankReconRulesAndLearningEngine.js";
import { autoCategorizeTransaction } from "../../services/bankTransactionsService.js";
import { performTransactionsUpdate } from "../../services/reconTransactionsMerge.js";
import {
  computeReconLearningMapFromItems,
  recomputeReconPeriodSummaryFromItems_,
} from "../../services/relationalReconService.js";
import { hydrateLiveReconPeriodGrid } from "../../services/relationalReconLiveService.js";
import {
  computeLiveSignedCategoryActuals,
  normalizeLoadedUnreconItems,
  serializeUnreconItemsForSave,
} from "../../components/cash/recon/reconWorkflowUtils.js";
import { parseSupabaseMigrationsSchema, HIGH_VOLUME_TABLES } from "../../scripts/lib/supabaseSchemaParser.mjs";
import { RELATIONAL_BACKUP_TABLES } from "../../services/supabaseBackupService.js";
import { RELATIONAL_DOMAIN_TABLES } from "../../services/relationalDomainTables.js";
import { INSPECTABLE_RELATIONAL_TABLES } from "../../services/relationalAdminInspectorService.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");

test("Cat215.1: Migration 0078 schema & platform registries are wired consistently", () => {
  const schema = parseSupabaseMigrationsSchema(path.join(rootDir, "supabase/migrations"));
  assert.ok(schema.tables.has("pulse_bank_recon_rules"), "pulse_bank_recon_rules table parsed");
  assert.ok(schema.tables.has("pulse_bank_recon_item_splits"), "pulse_bank_recon_item_splits table parsed");
  const lmCols = schema.tables.get("bank_recon_learning_map");
  assert.ok(lmCols.has("pattern_kind"), "bank_recon_learning_map.pattern_kind parsed");
  assert.ok(lmCols.has("direction"), "bank_recon_learning_map.direction parsed");
  assert.ok(lmCols.has("account_name"), "bank_recon_learning_map.account_name parsed");
  assert.ok(lmCols.has("pl_category"), "bank_recon_learning_map.pl_category parsed");
  assert.ok(lmCols.has("vat_applies"), "bank_recon_learning_map.vat_applies parsed");

  assert.ok(HIGH_VOLUME_TABLES.has("pulse_bank_recon_rules"));
  assert.ok(HIGH_VOLUME_TABLES.has("pulse_bank_recon_item_splits"));

  const backupIdxItems = RELATIONAL_BACKUP_TABLES.findIndex((t) => t.table === "bank_recon_items");
  const backupIdxSplits = RELATIONAL_BACKUP_TABLES.findIndex((t) => t.table === "pulse_bank_recon_item_splits");
  const backupIdxRules = RELATIONAL_BACKUP_TABLES.findIndex((t) => t.table === "pulse_bank_recon_rules");
  assert.ok(backupIdxItems >= 0 && backupIdxSplits > backupIdxItems, "splits must restore after bank_recon_items");
  assert.ok(backupIdxRules >= 0, "rules registered in backup tables");

  assert.ok(RELATIONAL_DOMAIN_TABLES.pl.includes("pulse_bank_recon_item_splits"));
  assert.ok(INSPECTABLE_RELATIONAL_TABLES.pulse_bank_recon_rules);
  assert.ok(INSPECTABLE_RELATIONAL_TABLES.pulse_bank_recon_item_splits);
});

test("Cat215.2: HMRC reference disambiguator beats generic token history without overriding GL mapping", () => {
  const tokenMap = new Map([["hmrc", { category: "PAYE", probability: 0.94 }]]);

  const payeTx = { payee: "HMRC", particulars: "Bank payment", reference: "120PA001234562607", outAmount: 2150, inAmount: 0 };
  const ctTx = { payee: "HMRC", particulars: "Annual tax", reference: "1234567890A00101A", outAmount: 8400, inAmount: 0 };
  const vatTx = { payee: "HMRC", particulars: "VAT", reference: "GB123456789", outAmount: 3200, inAmount: 0 };

  assert.equal(detectHmrcTaxReference(payeTx)?.category, "PAYE");
  assert.equal(detectHmrcTaxReference(ctTx)?.category, "Corp tax");
  assert.equal(detectHmrcTaxReference(vatTx)?.category, "VAT");

  assert.equal(autoCategorizeTransaction(payeTx, tokenMap).category, "PAYE");
  assert.equal(autoCategorizeTransaction(ctTx, tokenMap).category, "Corp tax");
  assert.equal(autoCategorizeTransaction(vatTx, tokenMap).category, "VAT");
  assert.equal(autoCategorizeTransaction(vatTx, tokenMap).provenance, "hmrc_ref");

  // Tier 1 GL Mapped still wins over Tier 3 HMRC disambiguator
  const glTaxTx = {
    sourceType: "qb_tax_payment",
    payee: "HMRC",
    reference: "120PA00123456",
    outAmount: 500,
    inAmount: 0,
  };
  const glPred = autoCategorizeTransaction(glTaxTx, tokenMap);
  assert.equal(glPred.category, "VAT");
  assert.equal(glPred.reason, "GL Mapped");
});

test("Cat215.3: Priority rules & split_template expansion match multi-condition criteria safely", () => {
  const rules = [
    {
      id: "r-low",
      rule_name: "Generic director catch-all",
      priority: 50,
      is_active: true,
      direction: "outflow",
      payee_match_mode: "contains",
      payee_pattern: "Jane Director",
      action_mode: "single",
      target_cash_category: "Dividends",
    },
    {
      id: "r-high",
      rule_name: "Director salary + dividend split",
      priority: 10,
      is_active: true,
      direction: "outflow",
      account_name_match: "Starling",
      payee_match_mode: "contains",
      payee_pattern: "Jane Director",
      amount_min: 4000,
      amount_max: 6000,
      day_of_month_min: 24,
      day_of_month_max: 31,
      action_mode: "split",
      split_template: [
        { allocationMode: "fixed", value: 1047.5, cashCategory: "Salaries", vatApplies: "No", note: "Monthly salary" },
        { allocationMode: "remainder", cashCategory: "Dividends", vatApplies: "No", note: "Balance dividend" },
      ],
    },
  ];

  const matchTx = {
    date: "2026-11-28",
    accountName: "Starling Business",
    payee: "Jane Director",
    reference: "MONTHLY",
    outAmount: 5000,
    inAmount: 0,
  };
  const hit = evaluateBankReconRules(matchTx, rules);
  assert.ok(hit?.matched);
  assert.equal(hit.ruleId, "r-high");
  assert.equal(hit.category, SPLIT_RECON_CATEGORY);
  assert.equal(hit.splits.length, 2);
  assert.equal(hit.splits[0].gross_amount, -1047.5);
  assert.equal(hit.splits[0].cash_category, "Salaries");
  assert.equal(hit.splits[1].gross_amount, -3952.5);
  assert.equal(hit.splits[1].cash_category, "Dividends");

  // Out of amount/day bounds falls through to lower-priority rule
  const smallTx = {
    date: "2026-11-10",
    accountName: "Starling Business",
    payee: "Jane Director",
    outAmount: 500,
    inAmount: 0,
  };
  const hit2 = evaluateBankReconRules(smallTx, rules);
  assert.equal(hit2.ruleId, "r-low");
  assert.equal(hit2.category, "Dividends");

  // Percent rounding residual adjusted to penny
  const pctLegs = expandSplitTemplateForSignedAmount(-100, [
    { allocationMode: "percent", value: 33.33, cashCategory: "Outgoings" },
    { allocationMode: "percent", value: 33.33, cashCategory: "Direct costs" },
    { allocationMode: "percent", value: 33.33, cashCategory: "Contractors" },
  ]);
  assert.ok(pctLegs);
  const pctSum = Math.round(pctLegs.reduce((s, l) => s + l.gross_amount, 0) * 100) / 100;
  assert.equal(pctSum, -100);
});

test("Cat215.4: Contextual phrase learning spans 12 months with recency decay and P&L/VAT learning", () => {
  const completedMonthKeys = [
    "2612", "2611", "2610", "2609", "2608", "2607",
    "2606", "2605", "2604", "2603", "2602", "2601",
  ];
  const recItems = [
    // Older months categorized vendor as Outgoings
    { month_key: "2601", item_type: "reconciled", row_index: 3, account_name: "Starling", payee: "CloudHost Ltd", reference: "INV-01", out_amount: 120, in_amount: 0, category: "Outgoings", raw_row: [] },
    { month_key: "2602", item_type: "reconciled", row_index: 3, account_name: "Starling", payee: "CloudHost Ltd", reference: "INV-02", out_amount: 120, in_amount: 0, category: "Outgoings", raw_row: [] },
    // Recent 3 months recategorized as Direct costs (higher recency weight)
    { month_key: "2610", item_type: "reconciled", row_index: 3, account_name: "Starling", payee: "CloudHost Ltd", reference: "INV-10", out_amount: 120, in_amount: 0, category: "Direct costs", raw_row: [] },
    { month_key: "2611", item_type: "reconciled", row_index: 3, account_name: "Starling", payee: "CloudHost Ltd", reference: "INV-11", out_amount: 120, in_amount: 0, category: "Direct costs", raw_row: [] },
    { month_key: "2612", item_type: "reconciled", row_index: 3, account_name: "Starling", payee: "CloudHost Ltd", reference: "INV-12", out_amount: 120, in_amount: 0, category: "Direct costs", raw_row: [] },
  ];
  const unrecItems = [
    { month_key: "2611", item_type: "unreconciled", row_index: 4, account_name: "Starling", payee: "SaaS Corp", out_amount: 60, in_amount: 0, category: "Software subscriptions", vat_applies: "Yes", raw_row: [] },
    { month_key: "2612", item_type: "unreconciled", row_index: 4, account_name: "Starling", payee: "SaaS Corp", out_amount: 60, in_amount: 0, category: "Software subscriptions", vat_applies: "Yes", raw_row: [] },
  ];

  const ctxRows = buildContextualLearningRows({
    clientId: "c1",
    clientName: "TestCo",
    completedMonthKeys,
    reconciledItems: recItems,
    unreconciledItems: unrecItems,
  });
  const learnMap = indexLearningRowsIntoMap(ctxRows, []);
  const pred = autoCategorizeTransaction(
    { accountName: "Starling", payee: "CloudHost Ltd", reference: "INV-13", outAmount: 120, inAmount: 0 },
    learnMap
  );
  assert.equal(pred.category, "Direct costs");
  assert.equal(pred.provenance, "learned_payee_account");

  const saasPred = autoCategorizeTransaction(
    { accountName: "Starling", payee: "SaaS Corp", outAmount: 60, inAmount: 0 },
    learnMap
  );
  assert.equal(saasPred.category, "Outgoings");
  assert.equal(saasPred.plCategory, "Software subscriptions");
  assert.equal(saasPred.vatApplies, "Yes");

  // Default token-only call skips [Split] and keeps exact backward compatibility
  const tokenRows = computeReconLearningMapFromItems({
    clientId: "c1",
    clientName: "TestCo",
    completedMonthKeys: ["2612", "2611"],
    reconciledItems: [
      { month_key: "2612", item_type: "reconciled", row_index: 3, payee: "SplitVendor", out_amount: 500, in_amount: 0, category: "[Split]", raw_row: [] },
      { month_key: "2611", item_type: "reconciled", row_index: 3, payee: "SplitVendor", out_amount: 500, in_amount: 0, category: "[Split]", raw_row: [] },
    ],
  });
  assert.equal(tokenRows.length, 0, "[Split] parent rows must not pollute token learning");
});

test("Cat215.5: 1:N split rollups reconcile penny-accurately across summary, live grid, UI actuals, and merge", () => {
  const splitsDir = validateAndNormalizeItemSplits(-5000, [
    { cash_category: "Salaries", gross_amount: -1047.5, vat_applies: "No", note: "Salary" },
    { cash_category: "Dividends", gross_amount: -3952.5, vat_applies: "No", note: "Dividend" },
  ]);
  const splitsStripe = validateAndNormalizeItemSplits(970, [
    { cash_category: "Revenue", gross_amount: 1000, vat_applies: "No", note: "Gross sales" },
    { cash_category: "Outgoings", gross_amount: -30, vat_applies: "No", note: "Stripe fee" },
  ]);
  const splitsUnrec = validateAndNormalizeItemSplits(-1200, [
    { cash_category: "Outgoings", pl_category: "Software", gross_amount: -600, vat_applies: "Yes" },
    { cash_category: "Outgoings", pl_category: "Travel", gross_amount: -600, vat_applies: "No" },
  ]);

  const period = {
    id: "p1",
    client_id: "c1",
    client_name: "TestCo",
    month_key: "2611",
    iso_month: "2026-11",
    accounting_platform: "Xero",
    actuals_summary: {
      Revenue: { out: "0", in: "0", net: 0 },
      Salaries: { out: "0", in: "0", net: 0 },
      Dividends: { out: "0", in: "0", net: 0 },
      Outgoings: { out: "0", in: "0", net: 0 },
    },
    period_frame: { hasDa1: true, headerRows: [[], []], sparseCells: [] },
    pl_adds_json: [],
  };

  const items = [
    {
      id: "i1",
      item_type: "reconciled",
      row_index: 3,
      payee: "Jane Director",
      out_amount: 5000,
      in_amount: 0,
      category: SPLIT_RECON_CATEGORY,
      splits: splitsDir,
      raw_row: [],
    },
    {
      id: "i2",
      item_type: "reconciled",
      row_index: 4,
      payee: "Stripe",
      out_amount: 0,
      in_amount: 970,
      category: SPLIT_RECON_CATEGORY,
      splits: splitsStripe,
      raw_row: [],
    },
    {
      id: "i3",
      item_type: "unreconciled",
      row_index: 4,
      payee: "Mixed Card",
      out_amount: 1200,
      in_amount: 0,
      category: SPLIT_RECON_CATEGORY,
      splits: splitsUnrec,
      raw_row: [],
    },
  ];

  const { periodRow, plAdjustmentRows } = recomputeReconPeriodSummaryFromItems_({ period, items });
  assert.equal(periodRow.actuals_summary.Salaries.net, -1047.5);
  assert.equal(periodRow.actuals_summary.Dividends.net, -3952.5);
  assert.equal(periodRow.actuals_summary.Revenue.net, 1000);
  assert.equal(periodRow.actuals_summary.Outgoings.net, -30);

  const softwareAdj = plAdjustmentRows.find((r) => r.account_name === "Software");
  const travelAdj = plAdjustmentRows.find((r) => r.account_name === "Travel");
  assert.equal(softwareAdj?.amount, 500, "£600 gross at 20% VAT -> £500 net P&L add");
  assert.equal(travelAdj?.amount, 600, "£600 gross with No VAT -> £600 net P&L add");

  // Live grid Revenue bank side includes Stripe split leg (+£1,000)
  const grid = Array.from({ length: 20 }, () => new Array(70).fill(""));
  grid[3] = ["", "2026-11-12", "Starling", "Stripe", "Payout", "", "STR-1", "", "", 970, "", "", "", "", "", "", "[Split]"];
  hydrateLiveReconPeriodGrid({ monthKey: "2611", valuesGrid: grid, periodItems: items });
  assert.equal(grid[4][25 + 5], 1000, "Stripe Revenue split leg appears in Z5:AR104 Revenue breakdown");

  // UI live actuals rollup matches server summary
  const uiActuals = computeLiveSignedCategoryActuals([
    { category: "[Split]", splits: splitsDir, outAmount: 5000, inAmount: 0 },
    { category: "[Split]", splits: splitsStripe, outAmount: 0, inAmount: 970 },
  ]);
  assert.equal(uiActuals.salaries, -1047.5);
  assert.equal(uiActuals.dividends, -3952.5);
  assert.equal(uiActuals.revenue, 1000);
  assert.equal(uiActuals.outgoings, -30);

  // Merge preserves [Split] when amount is unchanged
  const mergeRes = performTransactionsUpdate({
    currentBankTxns: [
      { id: "e1", date: "2026-11-28", payee: "Jane Director", outAmount: 5000, inAmount: 0, category: "[Split]", splits: splitsDir, isReconciled: true },
    ],
    currentUnreconItems: [],
    incomingApiTxns: [
      { id: "a1", date: "2026-11-28", payee: "Jane Director", outAmount: 5000, inAmount: 0, category: "Outgoings" },
    ],
  });
  assert.equal(mergeRes.nextBankTxns[0].category, "[Split]");
  assert.equal(mergeRes.nextBankTxns[0].splits.length, 2);

  // Unreconciled [Split] round-trips cleanly through normalizeLoadedUnreconItems & serializeUnreconItemsForSave
  const normalizedUnrec = normalizeLoadedUnreconItems([
    {
      rowNum: 4,
      date: "2026-11-28",
      accountName: "Starling",
      payee: "Mixed Card",
      outAmount: 1200,
      inAmount: 0,
      category: "[Split]",
      splits: splitsUnrec,
    },
  ]);
  assert.equal(normalizedUnrec[0].category, "[Split]");
  assert.equal(normalizedUnrec[0].cashflowCategory, "[Split]");
  assert.equal(normalizedUnrec[0].plCategory, "");
  assert.equal(normalizedUnrec[0].splits.length, 2);
  const serializedUnrec = serializeUnreconItemsForSave(normalizedUnrec);
  assert.equal(serializedUnrec[0].category, "[Split]");
  assert.equal(serializedUnrec[0].splits.length, 2);
});

test("Cat215.6: Security — zero user-pattern RegExp compilation in rules/splits engine & service", () => {
  const engineSrc = fs.readFileSync(path.join(rootDir, "utils/bankReconRulesAndLearningEngine.js"), "utf8");
  const serviceSrc = fs.readFileSync(path.join(rootDir, "services/bankReconRulesAndSplitsService.js"), "utf8");
  assert.equal(/new\s+RegExp\s*\(/.test(engineSrc), false, "engine must never compile dynamic RegExp");
  assert.equal(/new\s+RegExp\s*\(/.test(serviceSrc), false, "service must never compile dynamic RegExp");
});
