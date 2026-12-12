/**
 * ============================================================================
 * CATEGORY 83: CLIENT SHEET `Monthly` TAB RETIREMENT & FORMULA REWRITES
 * ============================================================================
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  parseCliArgs,
  validateFormulaSyntax,
  buildInvoicesSentFormula,
  buildCashIncomingConfFormula,
  buildCashIncomingPipeFormula,
  buildContrPaymentsFormula,
  buildBtbClientListFormula,
} from "../../scripts/retire-client-monthly-tab.mjs";
import { RETIRED_CLIENT_TABS } from "../../scripts/remove-client-year0-tab.mjs";

const DATE_CELLS = ["R3", "AU3", "BX3"];

test("Cat83 (1): CLI parser defaults strictly to dryRun=true unless --apply is passed", () => {
  const def = parseCliArgs([]);
  assert.equal(def.dryRun, true);
  assert.equal(def.apply, false);
  assert.equal(def.template, false);
  assert.equal(def.allClients, false);
  assert.equal(def.only, "");

  const onlyDry = parseCliArgs(["--only", "APPTEST"]);
  assert.equal(onlyDry.dryRun, true);
  assert.equal(onlyDry.apply, false);
  assert.equal(onlyDry.only, "APPTEST");

  const applyAll = parseCliArgs(["--template", "--all-clients", "--apply"]);
  assert.equal(applyAll.dryRun, false);
  assert.equal(applyAll.apply, true);
  assert.equal(applyAll.template, true);
  assert.equal(applyAll.allClients, true);

  const explicitDry = parseCliArgs(["--apply", "--dry-run", "--only=Ayefour Design"]);
  assert.equal(explicitDry.dryRun, true);
  assert.equal(explicitDry.apply, false);
  assert.equal(explicitDry.only, "Ayefour Design");
});

test("Cat83 (2): validateFormulaSyntax rejects non-formulas, #REF!, Monthly!, malformed ranges, and unbalanced parens", () => {
  assert.throws(() => validateFormulaSyntax("SUM(A1:A2)", "no-eq"), /non-formula/i);
  assert.throws(() => validateFormulaSyntax("=ConfCalcs!#REF!", "ref"), /#REF!/);
  assert.throws(() => validateFormulaSyntax("=Monthly!$A:$A", "monthly"), /Monthly!/i);
  assert.throws(() => validateFormulaSyntax("='Monthly'!A1", "quoted-monthly"), /Monthly!/i);
  assert.throws(() => validateFormulaSyntax("=SUM(A2:100)", "bad-range"), /missing column letter/i);
  assert.throws(() => validateFormulaSyntax("=SUM(A1:A2", "unbalanced"), /Unbalanced/i);
  assert.throws(() => validateFormulaSyntax("=LET(blk1, 1, blk1)", "a1-collision"), /Invalid LET identifier/i);
  assert.throws(() => validateFormulaSyntax("=LET(m1, 1, m1)", "a1-collision-2"), /Invalid LET identifier/i);
  assert.equal(validateFormulaSyntax('=IF(A1=")", 1, 2)', "quoted-paren"), '=IF(A1=")", 1, 2)');
});

test("Cat83 (3): Drill-down formulas avoid Monthly!, avoid hardcoded row caps, and preserve exact columns", () => {
  for (const dateCell of DATE_CELLS) {
    const inv = buildInvoicesSentFormula(dateCell);
    validateFormulaSyntax(inv, `InvoicesSent(${dateCell})`);
    assert.match(inv, new RegExp(`INT\\(${dateCell}\\)`));
    assert.match(inv, /ConfCalcs!\$A\$2:\$A/);
    assert.match(inv, /ConfCalcs!\$GF\$2:\$GF/);
    assert.match(inv, /ConfCalcs!\$GM\$2:\$GM/);
    assert.match(inv, /\bblock_1\b.*\bblock_2\b.*\bblock_3\b/s);
    assert.doesNotMatch(inv, /\b(?:b1|b2|b3|blk1|blk2|blk3|m1|m2)\b/);
    assert.doesNotMatch(inv, /\$5002|\$1000/);

    const cic = buildCashIncomingConfFormula(dateCell);
    validateFormulaSyntax(cic, `CashIncomingConf(${dateCell})`);
    assert.match(cic, new RegExp(`INT\\(${dateCell}\\)`));
    assert.match(cic, /ConfCalcs!\$FT\$2:\$FT/);
    assert.match(cic, /ConfCalcs!\$GC\$2:\$GC/);
    assert.match(cic, /\bblock_1\b.*\bblock_2\b.*\bblock_3\b/s);
    assert.doesNotMatch(cic, /\b(?:b1|b2|b3|blk1|blk2|blk3|m1|m2)\b/);
    assert.doesNotMatch(cic, /\$5002|\$1000/);

    const cip = buildCashIncomingPipeFormula(dateCell);
    validateFormulaSyntax(cip, `CashIncomingPipe(${dateCell})`);
    assert.match(cip, new RegExp(`INT\\(${dateCell}\\)`));
    assert.match(cip, /PipeCalcs!\$A\$2:\$A/);
    assert.match(cip, /PipeCalcs!\$AN\$2:\$AN > 0/);
    assert.match(cip, /PipeCalcs!\$DD\$2:\$DD <> "Yes"/);
    assert.match(cip, /\bblock_1\b.*\bblock_2\b.*\bblock_3\b/s);
    assert.doesNotMatch(cip, /\b(?:b1|b2|b3|blk1|blk2|blk3|m1|m2)\b/);
    assert.doesNotMatch(cip, /\$5002|\$1000/);
  }
});

test("Cat83 (4): ContrPayments formula supports both Notes metadata and Cell values modes verbatim", () => {
  for (const dateCell of DATE_CELLS) {
    const f = buildContrPaymentsFormula(dateCell);
    validateFormulaSyntax(f, `ContrPayments(${dateCell})`);
    assert.match(f, new RegExp(`INT\\(${dateCell}\\)`));
    assert.match(f, /KeyInfo!\$B\$20 = "Notes metadata"/);
    assert.match(f, /OutgNotes!\$GW\$3:\$HG\$1002/);
    assert.match(f, /OutgNotes!\$HD\$3:\$HD\$1002/);
    assert.match(f, /REGEXMATCH\(OutgNotes!\$HG\$3:\$HG\$1002, "OG"\)/);
    assert.match(f, /MATCH\("Contractors", Outgoings!\$A:\$A, 0\)/);
    assert.match(f, /MATCH\("Total contr\. cost - delivery", Outgoings!\$A:\$A, 0\)/);
    assert.match(f, /ISNUMBER\(amts\) \* \(amts > 0\) \* \(og_pay = "Curr"\)/);
    assert.match(f, /ISNUMBER\(amts\) \* \(amts > 0\) \* \(og_pay = "Next"\)/);
    assert.doesNotMatch(f, /\b(?:b1|b2|b3|blk1|blk2|blk3|m1|m2)\b/);
    assert.match(f, /c_a \/ \(1 \+ tax_rate\)/);
    assert.match(f, /c_a \* tax_rate/);
  }
});

test("Cat83 (5): Beyond the Blueprint client list formula uses open-ended ConfCalcs with ISNUMBER guards & RETIRED_CLIENT_TABS includes Monthly", () => {
  const btb = buildBtbClientListFormula();
  validateFormulaSyntax(btb, "BeyondTheBlueprint");
  assert.match(btb, /DATE\(YEAR\(A\$5\), 1, 1\)/);
  assert.match(btb, /DATE\(YEAR\(A\$5\), 12, 31\)/);
  assert.match(btb, /ConfCalcs!\$A\$2:\$A/);
  assert.match(btb, /ISNUMBER\(eq_col\)/);
  assert.match(btb, /ISNUMBER\(er_col\)/);
  assert.doesNotMatch(btb, /\$5002/);

  assert.ok(RETIRED_CLIENT_TABS.includes("Monthly"), "RETIRED_CLIENT_TABS must include Monthly");
});
