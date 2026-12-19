/**
 * Reliability Suite: Cat 151 — Zero-Drift Decomposition of Compound Legacy
 * Cashflow Adjustments (`services/cashAdjustmentsDecomposer.js`).
 */
import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

const {
  parseSignedArithmeticTerms,
  buildClientCategoryTermDictionary,
  decomposeMultiTermArithmeticItem,
  decomposeAutoCommissionItem,
} = await import("../../services/cashAdjustmentsDecomposer.js");

const { compileCategoryMonthProjection } = await import("../../services/cashAdjustmentsCompiler.js");
const { evalSafeArithmeticFormula_ } = await import("../../services/calcEngine/outgoingsCalc.js");
const { parseArgs } = await import("../../scripts/decompose-compound-cash-adjustments.mjs");

test("Cat151.1: Multi-term arithmetic decomposition, dictionary learning, +VAT, cancellation, and variance labels", () => {
  // Pure arithmetic parser
  const parsed = parseSignedArithmeticTerms("=-473.84-2378");
  assert.equal(parsed.isMultiTerm, true);
  assert.deepEqual(parsed.terms, [-473.84, -2378]);
  assert.equal(parsed.sum, -2851.84);
  assert.equal(parseSignedArithmeticTerms("=-5906.86-T16").isMultiTerm, false);

  // Orinoco per-line notes
  const orinocoSplit = decomposeMultiTermArithmeticItem({
    item: {
      id: "ori-1",
      client_id: "c-ori",
      client_name: "Orinoco",
      target_row_key: "other_cash_movements",
      period_ym: "2027-01",
      pipeline_scope: "both",
      effect_mode: "delta",
      source_kind: "legacy_backfill",
      amount: -2851.84,
    },
    rawFormula: "=-473.84-2378",
    noteText: "£473.84 - PAYE debt repayments\n£2,378 - VAT debt repayments",
  });
  assert.equal(orinocoSplit.length, 2);
  assert.equal(orinocoSplit[0].amount, -473.84);
  assert.match(orinocoSplit[0].title, /PAYE debt/i);
  assert.equal(orinocoSplit[1].amount, -2378);
  assert.match(orinocoSplit[1].title, /VAT debt/i);

  // Cross-month dictionary learning (Advance Online un-noted months)
  const dict = buildClientCategoryTermDictionary([
    {
      targetRowKey: "other_cash_movements",
      rawFormula: "=-14800.72-10023.42-898.56-331.39",
      noteText:
        "£14,800.72 - Funding Circle loan payment\n£10,023.42 - IWOCA loan payment\n£898.56 + £331.39 - Bounce Back Loans",
    },
  ]);
  const aoSplit = decomposeMultiTermArithmeticItem({
    item: {
      id: "ao-1",
      client_id: "c-ao",
      client_name: "Advance Online",
      target_row_key: "other_cash_movements",
      period_ym: "2026-08",
      pipeline_scope: "both",
      effect_mode: "delta",
      source_kind: "legacy_backfill",
      amount: -26054.09,
    },
    rawFormula: "=-14800.72-10023.42-898.56-331.39",
    noteText: "",
    termDictionary: dict,
  });
  assert.equal(aoSplit.length, 4);
  assert.match(aoSplit[0].title, /Funding Circle/i);
  assert.match(aoSplit[1].title, /IWOCA/i);
  assert.match(aoSplit[2].title, /Bounce Back Loan/i);
  assert.match(aoSplit[3].title, /Bounce Back Loan/i);
  assert.equal(
    Math.round(aoSplit.reduce((a, b) => a + b.amount, 0) * 100) / 100,
    -26054.09
  );

  // +VAT gross matching (Eleven 2025-08: £1,625 + VAT -> 1950, £700 + VAT -> 840)
  const elevenVat = decomposeMultiTermArithmeticItem({
    item: {
      id: "el-vat",
      client_id: "c-el",
      target_row_key: "contractors_adjustment",
      period_ym: "2025-08",
      pipeline_scope: "both",
      effect_mode: "delta",
      source_kind: "legacy_backfill",
      amount: 6822,
    },
    rawFormula: "=4032+1950+840",
    noteText:
      "£4,032 - James Bradford (J1) not paid in August, moved to September\n£1,625 + VAT - Nick Carter not paid in Aug, moved to September\n£700 + VAT - Paddy O'Hara not paid in Aug, moved to September",
  });
  assert.equal(elevenVat.length, 3);
  assert.match(elevenVat[0].title, /James Bradford/i);
  assert.match(elevenVat[1].title, /Nick Carter/i);
  assert.match(elevenVat[2].title, /Paddy O'Hara/i);

  // Explicit "MOVING TO OCT" zero-sum scratchpad cancellation (Eleven 2025-09)
  const elevenCancel = decomposeMultiTermArithmeticItem({
    item: {
      id: "el-sep",
      client_id: "c-el",
      target_row_key: "contractors_adjustment",
      period_ym: "2025-09",
      pipeline_scope: "both",
      effect_mode: "delta",
      source_kind: "legacy_backfill",
      amount: 2016,
    },
    rawFormula: "=+4032-2016-1950-1950+1950+1950-840+840",
    noteText:
      "£4,032 - James Bradford (J1) not paid in August, moved to September\nBUT £2,016 PAID TO JAMES IN SEP FOR JUL INCOICE\n\n26-Aug: £1,625 + VAT Nick Carter not paid in July OR August, so moving two of them into September\nMOVING TO OCT\n\n£700 + VAT - Paddy O'Hara not paid in Aug, moved to September\nMOVING TO OCT",
  });
  assert.equal(elevenCancel.length, 2, "explicitly cancelled scratchpad pairs removed");
  assert.deepEqual(
    elevenCancel.map((x) => x.amount),
    [4032, -2016]
  );

  // Distinct suppliers with equal & opposite amounts MUST NOT be cancelled (Orinoco 2025-09)
  const orinocoDistinct = decomposeMultiTermArithmeticItem({
    item: {
      id: "ori-sep",
      client_id: "c-ori",
      target_row_key: "contractors_adjustment",
      period_ym: "2025-09",
      pipeline_scope: "both",
      effect_mode: "delta",
      source_kind: "legacy_backfill",
      amount: -1650,
    },
    rawFormula: "=+1200-1200-1650",
    noteText:
      "-£1,200 Boxyard TV invoice paid in Sep rather than Aug\n+£1,200 - Enrique Rovia not paid in Sep\n-£1650 Hayley costs from Jun/Jul",
  });
  assert.equal(orinocoDistinct.length, 3, "distinct suppliers +1200 and -1200 preserved");

  // Single-note variance pattern (Rascal =17080-15411)
  const rascal = decomposeMultiTermArithmeticItem({
    item: {
      id: "ras-1",
      client_id: "c-ras",
      target_row_key: "vat_adjustment",
      period_ym: "2025-10",
      pipeline_scope: "both",
      effect_mode: "delta",
      source_kind: "legacy_backfill",
      amount: 1669,
    },
    rawFormula: "=17080-15411",
    noteText: "Actual VAT return is £15,411",
  });
  assert.equal(rascal.length, 2);
  assert.match(rascal[0].title, /reverse modelled vat/i);
  assert.match(rascal[1].title, /actual vat return/i);
});

test("Cat151.2: Auto Commission Cash normalization, delta split, and pin_total+commission exact 0.00p equivalence", () => {
  // Pure commission item
  const pure = decomposeAutoCommissionItem({
    item: {
      id: "c-pure",
      client_id: "c1",
      target_row_key: "other_expenses_adjustment",
      period_ym: "2027-02",
      pipeline_scope: "both",
      effect_mode: "delta",
      source_kind: "legacy_backfill",
      amount: 1242.94,
      client_note: "[Auto Commission Cash: +1242.94]",
    },
  });
  assert.equal(pure.action, "update_in_place");
  assert.equal(pure.patch.source_kind, "commission_auto");
  assert.equal(pure.patch.title, "Commission payout timing adjustment");
  assert.equal(pure.patch.client_note, "");

  // Compound delta + commission
  const deltaSplit = decomposeAutoCommissionItem({
    item: {
      id: "c-delta",
      client_id: "c-el",
      target_row_key: "other_expenses_adjustment",
      period_ym: "2026-04",
      pipeline_scope: "both",
      effect_mode: "delta",
      source_kind: "legacy_backfill",
      amount: -829.04,
      client_note: "Difference between actuals and P&L\n[Auto Commission Cash: +250.00]",
    },
  });
  assert.equal(deltaSplit.action, "replace");
  assert.equal(deltaSplit.items.length, 2);
  assert.equal(deltaSplit.items[0].amount, -1079.04);
  assert.equal(deltaSplit.items[0].source_kind, "legacy_backfill");
  assert.equal(deltaSplit.items[1].amount, 250);
  assert.equal(deltaSplit.items[1].source_kind, "commission_auto");

  // Compound pin_total + commission (both operand orders)
  for (const tc of [
    {
      formula: "=-5906.86-T16+(609.37)",
      semFormula: "=-5906.86-@{cash.primary.other_expenses_outgoing:2026-10}+(609.37)",
      commAmt: 609.37,
      pinTarget: -5906.86,
      baseRowVal: -6493.41,
      colIdx: 19, // T = col 20 -> colIdx 19
      ym: "2026-10",
    },
    {
      formula: "=-P16-3175.46+(475)",
      semFormula: "=-@{cash.primary.other_expenses_outgoing:2026-06}-3175.46+(475)",
      commAmt: 475,
      pinTarget: -3175.46,
      baseRowVal: -4165.56,
      colIdx: 15, // P = col 16 -> colIdx 15
      ym: "2026-06",
    },
  ]) {
    const plan = decomposeAutoCommissionItem({
      item: {
        id: `pin-${tc.ym}`,
        client_id: "c-el",
        target_row_key: "other_expenses_adjustment",
        period_ym: tc.ym,
        pipeline_scope: "both",
        effect_mode: "formula",
        source_kind: "legacy_backfill",
        amount: 0,
        formula_expr: tc.formula,
        semantic_formula: tc.semFormula,
        client_note: `[Auto Commission Cash: +${tc.commAmt.toFixed(2)}]`,
      },
      rawFormula: tc.formula,
      rawSemFormula: tc.semFormula,
      noteText: `[Auto Commission Cash: +${tc.commAmt.toFixed(2)}]`,
    });
    assert.equal(plan.action, "replace");
    assert.equal(plan.items[0].effect_mode, "pin_total");
    assert.equal(plan.items[0].amount, tc.pinTarget);
    assert.equal(plan.items[1].effect_mode, "delta");
    assert.equal(plan.items[1].source_kind, "commission_auto");
    assert.equal(plan.items[1].amount, tc.commAmt);

    // Verify 0.00p compiled equivalence against original formula
    const compiled = compileCategoryMonthProjection({
      targetRowKey: "other_expenses_adjustment",
      periodYm: tc.ym,
      activeItems: plan.items,
      bridgeColIdx: tc.colIdx,
    });
    const origEval = evalSafeArithmeticFormula_(
      tc.formula.replace(/[A-Z]+16/, `(${tc.baseRowVal})`)
    );
    const compEval = evalSafeArithmeticFormula_(
      compiled.primary.formula.replace(/[A-Z]+16/, `(${tc.baseRowVal})`)
    );
    assert.ok(
      Math.abs(origEval - compEval) < 1e-6,
      `expected exact equivalence for ${tc.ym}: ${origEval} vs ${compEval}`
    );
  }
});

test("Cat151.3: Decomposer idempotency and CLI dry-run default safety", () => {
  const alreadyClean = decomposeAutoCommissionItem({
    item: {
      id: "clean-1",
      target_row_key: "other_expenses_adjustment",
      period_ym: "2027-02",
      effect_mode: "delta",
      source_kind: "commission_auto",
      amount: 100,
      title: "Commission payout timing adjustment",
      client_note: "",
    },
  });
  assert.equal(alreadyClean, null);

  assert.equal(parseArgs([]).dryRun, true);
  assert.equal(parseArgs([]).apply, false);
  assert.equal(parseArgs(["--apply"]).apply, true);

  const commSvc = fs.readFileSync(path.join(ROOT, "services/commissionsService.js"), "utf8");
  assert.ok(
    commSvc.includes("clientHasComposableItems"),
    "commissionsService handles composable items directly without double-counting"
  );
});
