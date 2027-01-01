import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const {
  CASH_ACTUAL_CLOSING_ROW_KEY,
  CASH_T2_MIRROR_KEY_PAIRS,
  cashRowNumToKey,
  resolveCashRowKeyToNum,
  getCashRowMeta,
  isCashCellEditableByRowKey,
} = await import("../../utils/cashRowKeys.js");

const {
  synthesizeReconFormulaFromSpec_,
  resolveReconRowNum_,
  resolveReconCol_,
  isAllowedNonAdminReconFormula_,
} = await import("../../services/cashflowReconService.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

test("FE-W-C1: cashRowKeys round-trips all canonical rows with zero sheet/row substrings and enforces editability", () => {
  const seen = new Set();
  for (let r = 2; r <= 76; r++) {
    if (r >= 39 && r <= 42) continue;
    const key = cashRowNumToKey(r);
    assert.ok(key, `Expected rowKey for row ${r}`);
    assert.ok(!/sheet|row/i.test(key), `Key ${key} leaked forbidden term`);
    assert.ok(!seen.has(key), `Duplicate key ${key}`);
    seen.add(key);
    assert.equal(resolveCashRowKeyToNum(key), r);
  }

  assert.equal(getCashRowMeta(36).rowRole, "actual_closing_balance");
  assert.equal(getCashRowMeta(36).rowKey, CASH_ACTUAL_CLOSING_ROW_KEY);
  assert.equal(getCashRowMeta(32).rowRole, "net_cash_movement");
  assert.equal(getCashRowMeta(76).rowRole, "closing_balance");
  assert.equal(CASH_T2_MIRROR_KEY_PAIRS.length, 12);

  assert.equal(isCashCellEditableByRowKey(CASH_ACTUAL_CLOSING_ROW_KEY, 1), true);
  assert.equal(isCashCellEditableByRowKey("t1_opening_balance", 1), true);
  assert.equal(isCashCellEditableByRowKey("t1_opening_balance", 2), false);
  assert.equal(isCashCellEditableByRowKey("t1_closing_balance", 1), false);
  assert.equal(isCashCellEditableByRowKey("t1_item_7", 5), true);
  assert.equal(isCashCellEditableByRowKey("nonexistent_key", 1), false);
});

test("FE-W-C1 + FE-W-C5: CashEditView uses matrixRef/dragRangeRef synchronously and semantic rowKeys without API leaks", () => {
  const cashViewSrc = readRel("components/CashEditView.jsx");
  assert.match(cashViewSrc, /matrixRef\.current/);
  assert.match(cashViewSrc, /dragRangeRef\.current/);
  assert.doesNotMatch(cashViewSrc, /newMatrix\[`\$\{c\.sheetRow\}_\$\{c\.colIdx\}`\]/);
  assert.doesNotMatch(cashViewSrc, /matrix\[`36_\$\{/);

  const cashApiSrc = readRel("pages/api/pma/cash.js");
  assert.match(cashApiSrc, /cells:\s*\(row\.cells\s*\|\|\s*\[\]\)\.map\(\(\{\s*formula:\s*_f,\s*cellRef:\s*_cr/);
  assert.match(cashApiSrc, /const rowKey = req\.body\?\.rowKey \|\| null/);
});

test("FE-W-C2: synthesizeReconFormulaFromSpec_ generates valid whitelisted formulas and rejects malformed specs", () => {
  const singleFormula = synthesizeReconFormulaFromSpec_({
    kind: "single_recon",
    actualAmount: 1234.5,
    baseRowKey: cashRowNumToKey(6),
    colIdx: 5,
  });
  assert.equal(singleFormula, "=1234.50-F6");
  assert.equal(isAllowedNonAdminReconFormula_(singleFormula), true);

  const contiguousTransfer = synthesizeReconFormulaFromSpec_({
    kind: "transfer_recon",
    actualAmount: 5000,
    corpBaseRowKey: cashRowNumToKey(19),
    corpAdjRowKey: cashRowNumToKey(20),
    vatBaseRowKey: cashRowNumToKey(21),
    colIdx: 6,
  });
  assert.equal(contiguousTransfer, "=5000.00-SUM(G19:G21)");
  assert.equal(isAllowedNonAdminReconFormula_(contiguousTransfer), true);

  const nonContiguousTransfer = synthesizeReconFormulaFromSpec_({
    kind: "transfer_recon",
    actualAmount: 5000,
    corpBaseRowKey: cashRowNumToKey(18),
    corpAdjRowKey: cashRowNumToKey(20),
    vatBaseRowKey: cashRowNumToKey(22),
    colIdx: 6,
  });
  assert.equal(nonContiguousTransfer, "=5000.00-(G18+G20+G22)");
  assert.equal(isAllowedNonAdminReconFormula_(nonContiguousTransfer), true);

  const linkedOffset = synthesizeReconFormulaFromSpec_({
    kind: "linked_offset",
    sourceRowKey: cashRowNumToKey(7),
    targetColIdx: 4,
  });
  assert.equal(linkedOffset, "=-E7");
  assert.equal(isAllowedNonAdminReconFormula_(linkedOffset), true);

  assert.equal(resolveReconRowNum_(null, "t1_recon_40"), 40);
  assert.deepEqual(resolveReconCol_(1, null), { colIdx: 1, colLetter: "B" });

  assert.throws(() => synthesizeReconFormulaFromSpec_({ kind: "unknown", colIdx: 1 }), /Unsupported/);
  assert.throws(
    () => synthesizeReconFormulaFromSpec_({ kind: "single_recon", actualAmount: "bad", baseRowKey: cashRowNumToKey(6), colIdx: 1 }),
    /Invalid single recon/
  );

  const reconTabSrc = readRel("components/CashflowReconTab.jsx");
  assert.doesNotMatch(reconTabSrc, /const cellRef = `\$\{colLetter\}\$\{row\.sheetRow\}`/);
  assert.doesNotMatch(reconTabSrc, /const linkedFormula = `=-\$\{targetCol\.colLetter\}\$\{m\.adjSheetRow\}`/);
  assert.match(reconTabSrc, /formulaSpec:\s*\{[\s\S]*kind:\s*"single_recon"/);
  assert.match(reconTabSrc, /nextValueSpec\s*=\s*\{[\s\S]*kind:\s*"linked_offset"/);
});

test("FE-W-C3 + FE-W-C4: PortalNBToFindView and SalariesView key mutable state semantically and backend supports YYYY-MM / blank row fallbacks", () => {
  const nbViewSrc = readRel("components/portal/PortalNBToFindView.jsx");
  assert.doesNotMatch(nbViewSrc, /initial\[m\.colLetter\]\s*=/);
  assert.doesNotMatch(nbViewSrc, /value=\{targetInputs\[m\.colLetter\]/);
  assert.match(nbViewSrc, /action:\s*"save_settings"/);
  assert.match(nbViewSrc, /u\.isoMonth \|\| u\.monthKey/);

  const nbSvcSrc = readRel("services/nbToFindService.js");
  assert.match(nbSvcSrc, /NBtoFind!A1:AV1/);
  assert.match(nbSvcSrc, /isoMonthToColLetter/);

  const salViewSrc = readRel("components/SalariesView.jsx");
  const salMatrixSrc = readRel("components/salaries/SalariesMonthlyMatrix.jsx");
  const salModalsSrc = readRel("components/salaries/SalariesPayrollModals.jsx");
  const portalSalSrc = readRel("components/portal/PortalSalariesView.jsx");
  assert.match(salMatrixSrc, /export const getEmpKey =/);
  assert.match(salModalsSrc, /export const getEmpKey =/);
  assert.match(portalSalSrc, /category="dividends"/);
  assert.match(salViewSrc, /<PortalSalariesView/);
  for (const s of [salViewSrc, salMatrixSrc, salModalsSrc]) {
    assert.doesNotMatch(s, /zeroingRow === ea\.sheetRow/);
    assert.doesNotMatch(s, /key=\{emp\.sheetRow\}/);
  }

  const salSvcSrc = readRel("services/salariesService.js");
  assert.match(salSvcSrc, /Salaries!A4:A53/);
  assert.match(salSvcSrc, /Salaries!L1:JC1/);
  assert.match(salSvcSrc, /Outgoings!A1:BA1/);
});

test("FE-P-C1 + FE-P-C2 + FE-M-H8: PortalOutgoingsView emits per-unlocked-cell writes and OutgoingsEditVendorModal uses secured portal route", () => {
  const outViewSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.doesNotMatch(outViewSrc, /Outgoings!\$\{startCol\}\$\{item\.rowNumber\}:\$\{endCol\}\$\{item\.rowNumber\}/);
  assert.match(outViewSrc, /category === "contractors" && !isReadOnly/);
  assert.match(outViewSrc, /surface="portal"|surface=\{surface \|\| "portal"\}/);
  assert.match(outViewSrc, /isReadOnly=\{isReadOnly\}/);

  const vendorModalSrc = readRel("components/OutgoingsEditVendorModal.jsx");
  assert.match(vendorModalSrc, /\/api\/portal\/update-outgoing-vendor/);
  assert.match(vendorModalSrc, /sanitizeSpreadsheetTerms/);
  assert.match(vendorModalSrc, /!res\.ok \|\| !data\?\.success/);
  assert.match(vendorModalSrc, /effectiveReadOnly/);

  const vendorApiSrc = readRel("pages/api/portal/update-outgoing-vendor.js");
  for (const sym of [
    "assertTrustedOrigin",
    "resolveLiveSessionUser",
    "isReadOnlySession",
    "installSheetIdBoundary",
    "checkRateLimit",
    "verifyUserAuthorizedForSheet",
    "assertClientPortalLive",
    "flushImmediateAndScheduleBackgroundClientRecomputes",
    "handleUpdateOutgoingsVendor",
  ]) {
    assert.ok(vendorApiSrc.includes(sym), `Missing Rule 15 control ${sym} in update-outgoing-vendor.js`);
  }
});

test("FE-P-C3: InvoicesNewJobModal and PortalJobsView use secured /api/portal/create-job-from-invoice with zIndex 10050 and rollback", () => {
  const invModalSrc = readRel("components/InvoicesNewJobModal.jsx");
  assert.match(invModalSrc, /Math\.max\(10050,\s*Number\(zIndex\)\s*\|\|\s*10050\)/);
  assert.match(invModalSrc, /zIndex:\s*overlayZIndex/);
  assert.match(invModalSrc, /if \(surface === "portal"\) return;/);
  assert.match(invModalSrc, /\/api\/portal\/create-job-from-invoice/);
  assert.match(invModalSrc, /sanitizeSpreadsheetTerms/);
  assert.match(invModalSrc, /!auth\.user\?\.isReadOnly && \(auth\.user\?\.isAdmin/);

  const jobsViewSrc = (fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobsView.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  assert.match(jobsViewSrc, /surface="portal"|surface=\{surface \|\| "portal"\}/);
  assert.match(jobsViewSrc, /setEditingJob\(\(prev\) => \(prev \? \{ \.\.\.prev, invoices: previousInvoices \} : prev\)\)/);

  const createJobApiSrc = readRel("pages/api/portal/create-job-from-invoice.js");
  for (const sym of [
    "assertTrustedOrigin",
    "resolveLiveSessionUser",
    "isReadOnlySession",
    "installSheetIdBoundary",
    "checkRateLimit",
    "verifyUserAuthorizedForSheet",
    "assertClientPortalLive",
    "flushImmediateAndScheduleBackgroundClientRecomputes",
    "handleCreateJobFromInvoice",
  ]) {
    assert.ok(createJobApiSrc.includes(sym), `Missing Rule 15 control ${sym} in create-job-from-invoice.js`);
  }
});

test("FE-P-C4 + FE-M-C1 + FE-M-C2: Portal budget empty state, StarterPlModal wizard keys, and JobsNewJobModal InvoiceCostMonthControl props", () => {
  const portalIndexSrc = readRel("pages/portal/index.jsx");
  assert.match(portalIndexSrc, /data\.hasBudget === false/);
  assert.match(portalIndexSrc, /!performanceData && !loadingPerformance && !perfError/);
  assert.match(portalIndexSrc, /!cashflowData && !loadingCashflow && !cashError/);
  assert.match(portalIndexSrc, /!budgetData && !loadingBudget && !budgetError/);

  const budgetSrc = readRel("components/portal/BudgetView.jsx") + "\n" + readRel("components/BudgetView.jsx");
  const bvSrc = readRel("components/portal/BudgetVarianceView.jsx");
  for (const src of [budgetSrc, bvSrc]) {
    const emptyIdx = src.indexOf("data.hasBudget === false");
    const skelIdx = src.indexOf("<BudgetSkeleton />");
    assert.ok(emptyIdx !== -1 && skelIdx !== -1 && emptyIdx < skelIdx, "hasBudget === false must render before BudgetSkeleton");
  }

  const starterSrc = readRel("components/setup/StarterPlModal.jsx");
  const wizardMatch = starterSrc.match(/const WIZARD_STEPS = \[([\s\S]*?)\];/);
  assert.ok(wizardMatch, "Expected WIZARD_STEPS in StarterPlModal.jsx");
  assert.doesNotMatch(wizardMatch[1], /\{\s*id:\s*\d+\s*,\s*id:/);
  assert.match(wizardMatch[1], /num:\s*2/);
  assert.match(wizardMatch[1], /num:\s*5/);

  const portalJobsSrc = (fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobsView.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  assert.match(portalJobsSrc, /<InvoiceCostMonthControl[\s\S]*?onChange=/);
});
