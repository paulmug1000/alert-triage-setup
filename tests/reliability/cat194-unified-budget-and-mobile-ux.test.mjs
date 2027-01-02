import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const readRel = (rel) => readModuleFamilySource(ROOT, rel);

test("Cat194.1: Portal BudgetView wrapper delegates cleanly to unified BudgetView", () => {
  const wrapperSrc = readRel("components/portal/BudgetView.jsx");
  assert.match(wrapperSrc, /import BudgetViewBase from "\.\.\/BudgetView"/);
  assert.match(wrapperSrc, /surface="portal"/);
  assert.ok(wrapperSrc.split(/\r?\n/).length < 100, "Portal wrapper should remain thin (<100 lines)");
});

test("Cat194.2: Unified BudgetView handles dynamic title and strict client-user API isolation", () => {
  const src = readRel("components/BudgetView.jsx");
  assert.match(src, /const pageTitle = canManageBudget \? "Budget" : "Budget overview";/);
  assert.match(src, /if \(!canManageBudget\) return;/);
  assert.match(src, /if \(!canManageBudget \|\| !effectiveClient \|\| !effectiveClientId\) return;/);
  // Rule 13 note modal sanitization for non-sys-admin users
  assert.match(src, /title\.replace\(\/\^Cell note:\\s\*\/i, "Note: "\)/);
  assert.match(src, /sanitizeSpreadsheetTerms/);
  assert.match(src, /selectedClient:\s*effectiveClient/);
  assert.match(src, /<BudgetAssumptionsBar[\s\S]*?selectedClient=\{effectiveClient\}/);
  // Rule 11: no warning emoji
  assert.equal(src.includes("⚠️"), false, "BudgetView must not use decorative warning emojis");
});

test("Cat194.3: PMA Views menu removes budgetOverview and triage redirects legacy deep links", () => {
  const navSrc = readRel("components/NavShell.jsx");
  const viewsSrc = readRel("components/ViewsScreen.jsx");
  const titleSrc = readRel("utils/pmaPageTitle.js");
  const triageSrc = readRel("pages/triage.jsx");

  assert.equal(navSrc.includes("view_budgetOverview"), false, "NavShell must remove view_budgetOverview");
  assert.equal(navSrc.includes('"budgetOverview"'), false, "NavShell must not reference budgetOverview tabId");
  assert.equal(viewsSrc.includes('id: "budgetOverview"'), false, "ViewsScreen must remove budgetOverview tab");
  assert.equal(viewsSrc.includes("BudgetView"), false, "ViewsScreen must not import BudgetView");
  assert.equal(titleSrc.includes('"budgetOverview"'), false, "PMA_VIEW_TAB_LABELS must remove budgetOverview");
  assert.match(triageSrc, /budgetOverview/);
  assert.match(triageSrc, /activeNav\s*=\s*"budget"|setActiveNav\("budget"\)/);
});

test("Cat194.4: Portal page wires unified authoring props and role-gated hidden budgets", () => {
  const portalSrc = readRel("pages/portal/index.jsx");
  assert.match(portalSrc, /const clientHasBudgetFlag = isSelfServeWorkspace\s*\?\s*false\s*:\s*payload && \(payload\.clientInfo\?\.hasBudget !== undefined \|\| payload\.hasBudget !== undefined\)\s*\?\s*Boolean\(payload\.clientInfo\?\.hasBudget \?\? payload\.hasBudget\)\s*:\s*typeof selectedClient\?\.hasBudget === "boolean"\s*\?\s*selectedClient\.hasBudget\s*:\s*false;/);
  assert.match(portalSrc, /const hasBudget = isSelfServeWorkspace\s*\?\s*false\s*:\s*Boolean\(isAdminOrManager \|\| clientHasBudgetFlag\);/);
  assert.match(portalSrc, /viewBudget:\s*canEditBudget \? "Budget" : "Budget overview"/);
  assert.match(portalSrc, /getViewTitle\(activeView, isAdminOrManager\)/);
  assert.match(portalSrc, /invalidateCachedClientData\(activeClient\.clientId, \["budget", "portal_budget"\]\)/);
  assert.match(portalSrc, /<BudgetView[\s\S]*?syncUrl=\{true\}[\s\S]*?onMutated=\{\(\) =>/);
  assert.match(portalSrc, /onVisibilityChanged=\{\(\) =>/);
  assert.match(portalSrc, /tab:\s*"budget"/);
});

test("Cat194.5: Unified Budget and all modals implement mobile portrait UX without 16px overrides", () => {
  const budgetSrc = readRel("components/BudgetView.jsx");
  const assumptionsSrc = readRel("components/budget/BudgetAssumptionsBar.jsx");
  const lowerSrc = readRel("components/budget/BudgetLowerSectionsAndModals.jsx");
  const nonOpSrc = readRel("components/budget/BudgetNonOperatingSection.jsx");
  const salModalsSrc = readRel("components/budget/BudgetSalaryModals.jsx");
  const expModalsSrc = readRel("components/budget/BudgetExpensesModals.jsx");
  const importModalSrc = readRel("components/budget/ImportBudgetSpreadsheetModal.jsx");
  const bonusModalSrc = readRel("components/budget/BudgetPlannedBonusesModal.jsx");

  // Overview matrix 3-month container query sizing & drawers
  assert.match(budgetSrc, /container-type:\s*inline-size;/);
  assert.match(budgetSrc, /title="Manage budget"/);
  assert.match(budgetSrc, /title="Manage budget salaries"/);
  assert.match(lowerSrc, /title="Manage budget expenses"/);
  assert.match(lowerSrc, /budget-targets-mobile-qtr-grid/);
  assert.match(lowerSrc, /compareSnapshot=\{activePopover\?\.compareSnapshot \|\| null\}/);
  assert.match(lowerSrc, /disableJobLinks=\{true\}/);
  assert.match(lowerSrc, /isSysAdmin=\{isSysAdmin\}/);
  assert.match(lowerSrc, /rowMeta\?\.id \|\| row\[activeMetaCols\.nameCol\]\?\.id \|\| sheetRow/);

  // Mobile assumptions grid + proper scrollFieldIntoViewOnMobile(target, container)
  assert.match(assumptionsSrc, /budget-assumptions-grid/);
  assert.equal(assumptionsSrc.includes("onFocus={scrollFieldIntoViewOnMobile}"), false);
  assert.match(assumptionsSrc, /onFocusCapture=\{\(e\) => scrollFieldIntoViewOnMobile\(e\.target, e\.currentTarget\)\}/);

  // Non-operating sticky first col + Rule 13 error sanitization
  assert.match(nonOpSrc, /sanitizeSpreadsheetTerms/);
  assert.match(nonOpSrc, /budget-nonop-table/);
  assert.match(nonOpSrc, /position:\s*sticky;/);

  // Planned bonuses modal fixes mobileViewport?.isMobile bug & uses visual viewport pinning
  assert.equal(bonusModalSrc.includes("mobileViewport?.isMobile"), false);
  assert.equal(bonusModalSrc.includes("mobileViewport?.maxHeight"), false);
  assert.equal(bonusModalSrc.includes("onFocus={scrollFieldIntoViewOnMobile}"), false);
  assert.match(bonusModalSrc, /mobileViewport\.offsetTop/);
  assert.match(bonusModalSrc, /mobileViewport\.height/);
  assert.match(bonusModalSrc, /budget-bonuses-add-form/);

  // All modal files use useMobileVisualViewport + scrollFieldIntoViewOnMobile + zero 16px input overrides
  for (const [name, src] of [
    ["BudgetLowerSectionsAndModals.jsx", lowerSrc],
    ["BudgetSalaryModals.jsx", salModalsSrc],
    ["BudgetExpensesModals.jsx", expModalsSrc],
    ["ImportBudgetSpreadsheetModal.jsx", importModalSrc],
    ["BudgetPlannedBonusesModal.jsx", bonusModalSrc],
  ]) {
    assert.match(src, /useMobileVisualViewport/, `${name} must use useMobileVisualViewport`);
    assert.match(src, /mobileViewport\.offsetTop/, `${name} must pin top to mobileViewport.offsetTop`);
    assert.match(src, /mobileViewport\.height/, `${name} must pin height to mobileViewport.height`);
    assert.match(src, /overscrollBehavior:\s*"contain"/, `${name} must contain scroll inside modal body`);
    assert.match(src, /scrollFieldIntoViewOnMobile\(e\.target,\s*e\.currentTarget\)/, `${name} must pass target and container to scrollFieldIntoViewOnMobile`);
    assert.equal(/(input|select|textarea)[^{]*font-size:\s*16px/i.test(src), false, `${name} must not override form input font-size to 16px (Rule 19)`);
  }
});
