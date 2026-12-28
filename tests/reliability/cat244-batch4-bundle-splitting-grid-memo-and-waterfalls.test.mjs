import { registerHooks } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { SYSTEM_VERSION } = await import("../../config/version.js");
const {
  NO_END_DATE_SHEET_VALUE,
  NO_END_DATE_DISPLAY_LABEL,
  isNoEndDateSentinel,
} = await import("../../utils/noEndDateHelpers.js");
const { sanitizeCsvCell } = await import("../../utils/csvDownload.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readSrc(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function semverGte(a, b) {
  const pa = String(a).split(".").map((n) => Number(n) || 0);
  const pb = String(b).split(".").map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return true;
}

test("Cat244.1: SYSTEM_VERSION >= 3.149, extracted pure helpers work & re-export, and 5 entry imports avoid utils/helpers barrel", () => {
  assert.ok(semverGte(SYSTEM_VERSION, "3.149"), `Expected SYSTEM_VERSION >= 3.149, got ${SYSTEM_VERSION}`);

  // noEndDateHelpers unit behavior
  assert.equal(NO_END_DATE_SHEET_VALUE, "31-Dec-2050");
  assert.equal(NO_END_DATE_DISPLAY_LABEL, "No end date");
  assert.equal(isNoEndDateSentinel("31-Dec-2050"), true);
  assert.equal(isNoEndDateSentinel("2050-12-31"), true);
  assert.equal(isNoEndDateSentinel("No end date"), true);
  assert.equal(isNoEndDateSentinel(55153), true);
  assert.equal(isNoEndDateSentinel(new Date(2050, 11, 31)), true);
  assert.equal(isNoEndDateSentinel("2026-12-31"), false);
  assert.equal(isNoEndDateSentinel(""), false);

  // csvDownload unit behavior
  assert.equal(sanitizeCsvCell("=SUM(A1:A2)"), "'=SUM(A1:A2)");
  assert.equal(sanitizeCsvCell("+1234"), "'+1234");
  assert.equal(sanitizeCsvCell("@cmd"), "'@cmd");
  assert.equal(sanitizeCsvCell("-100.50"), "-100.50");
  assert.equal(sanitizeCsvCell("-£1,200.00"), "-£1,200.00");
  assert.equal(sanitizeCsvCell("-foo"), "'-foo");
  assert.equal(sanitizeCsvCell("Normal label"), "Normal label");

  // Re-exports preserved for backwards compatibility
  assert.match(readSrc("utils/helpersJobsAndAlerts.js"), /from\s+["']\.\/noEndDateHelpers(?:\.js)?["']/);
  assert.match(readSrc("utils/helpers.js"), /from\s+["']\.\/csvDownload(?:\.js)?["']/);

  // 5 entry files rewired off utils/helpers barrel
  for (const rel of [
    "components/ToastHost.jsx",
    "pages/portal/index.jsx",
    "components/portal/PortalErrorCard.jsx",
  ]) {
    const src = readSrc(rel);
    assert.match(src, /from\s+["'][^"']*sanitizeSpreadsheetTerms(?:\.js)?["']/, `${rel} should import sanitizeSpreadsheetTerms directly`);
    assert.doesNotMatch(src, /import\s*\{[^}]*sanitizeSpreadsheetTerms[^}]*\}\s*from\s*["'][^"']*\/helpers(?:\.js)?["']/, `${rel} should not pull sanitizeSpreadsheetTerms from utils/helpers`);
  }
  assert.match(readSrc("components/portal/MonthView.jsx"), /from\s+["']\.\.\/\.\.\/utils\/csvDownload(?:\.js)?["']/);
  assert.doesNotMatch(readSrc("components/portal/MonthView.jsx"), /import\s*\{[^}]*downloadCsv[^}]*\}\s*from\s*["'][^"']*\/helpers(?:\.js)?["']/);
  assert.match(readSrc("services/deepDiveHelper.js"), /from\s+["']\.\.\/utils\/noEndDateHelpers(?:\.js)?["']/);
});

test("Cat244.2: Help contexts, NavShell PortalShell, Notes/Compare drawers, and heavy secondary modals are lazy-loaded", () => {
  const pmaHelp = readSrc("contexts/PmaHelpContext.jsx");
  assert.match(pmaHelp, /dynamic\s*\(\s*\(\)\s*=>\s*import\(/);
  assert.match(pmaHelp, /import\(\s*["']\.\.\/config\/pmaHelpContent["']\s*\)/);
  assert.doesNotMatch(pmaHelp, /masterSheetSettingNotes|MASTER_SHEET_SETTING_NOTES/);

  const portalHelp = readSrc("contexts/PortalHelpContext.jsx");
  assert.match(portalHelp, /dynamic\s*\(\s*\(\)\s*=>\s*import\(/);
  assert.match(portalHelp, /import\(\s*["']\.\.\/config\/portalHelpContent["']\s*\)/);
  assert.doesNotMatch(portalHelp, /masterSheetSettingNotes|MASTER_SHEET_SETTING_NOTES/);

  const navShell = readSrc("components/NavShell.jsx");
  assert.doesNotMatch(navShell, /import\s+PortalShell\s+from/);
  assert.match(navShell, /<PulseTransitionSkeleton/);

  const notesCtx = readSrc("contexts/PulseNotesContext.jsx");
  assert.match(notesCtx, /const\s+PulseNotesDrawer\s*=\s*dynamic\(/);
  assert.match(notesCtx, /hasOpenedDrawer/);

  const compareCtx = readSrc("contexts/PulseCompareContext.jsx");
  assert.match(compareCtx, /const\s+PulseCompareBar\s*=\s*dynamic\(/);
  assert.match(compareCtx, /const\s+PulseCompareDrawer\s*=\s*dynamic\(/);
  assert.match(compareCtx, /import\(\s*["']\.\.\/services\/figureComparisonHelper["']\s*\)/);

  // Heavy secondary modal hosts
  assert.match(readSrc("components/OnboardingChecklistView.jsx"), /const\s+StarterPlModal\s*=\s*dynamic\(/);
  assert.match(readSrc("components/alerts/AlertSelectionSurfaceSection.jsx"), /const\s+OutgoingsDetailModal\s*=\s*dynamic\(/);
  const triageView = readSrc("components/TriageAnalysisView.jsx");
  assert.match(triageView, /const\s+OutgoingsDetailModal\s*=\s*dynamic\(/);
  assert.match(triageView, /const\s+PlaceInvoiceModal\s*=\s*dynamic\(/);
  assert.match(readSrc("components/alerts/MultiLineInvoiceSplitCard.jsx"), /const\s+PlaceInvoiceModal\s*=\s*dynamic\(/);
  assert.match(readSrc("components/inbox/OptionAJobAssignModal.jsx"), /const\s+PlaceInvoiceModal\s*=\s*dynamic\(/);

  // Unused OutgoingsDetailModal import removed from AlertSelectionView
  assert.doesNotMatch(readSrc("components/AlertSelectionView.jsx"), /import\s+OutgoingsDetailModal\s+from/);
});

test("Cat244.3: Grid memoization guards and CashflowView Rules-of-Hooks safety", () => {
  assert.match(readSrc("components/portal/cashflow/CashflowSurfaceSection.jsx"), /compareRenderActive/);

  const cfView = readSrc("components/portal/CashflowView.jsx");
  assert.match(cfView, /cashSeriesMemoRef/);
  assert.match(cfView, /compareSnapshotCacheRef/);
  assert.doesNotMatch(cfView, /compareCacheDepsKey[\s\S]{0,400}\bisOverlayActive\b/);

  // Verify zero React hooks appear after the early `if (error && !data)` return in CashflowView
  const earlyReturnIdx = cfView.indexOf("if (error && !data)");
  assert.ok(earlyReturnIdx > 0, "Expected early return guard in CashflowView");
  const afterEarlyReturn = cfView.slice(earlyReturnIdx);
  const hookAfterReturn = afterEarlyReturn.match(/\buse(?:State|Effect|Memo|Callback|Ref|LayoutEffect|Reducer|Context)\s*\(/);
  assert.equal(hookAfterReturn, null, `Found React hook call after early return in CashflowView: ${hookAfterReturn?.[0]}`);

  assert.match(readSrc("components/eom/ToolsViewSurfaceSection.jsx"), /eomActiveTasksByClient/);
  assert.match(readSrc("components/eom/ToolsViewSurfaceSection.jsx"), /eomOverridesByClient/);
  assert.match(readSrc("components/inbox/UnassignedInboxTray.jsx"), /suggestionsByItemId/);
  assert.match(readSrc("components/setup/StarterPlModal.jsx"), /stripStarterPlReadOnlyFields_/);
  assert.match(readSrc("components/CashEditView.jsx"), /areCashRowPropsEqual/);
  const cfWb = readSrc("components/cashflow/CashflowWorkbenchSurfaceSection.jsx");
  assert.match(cfWb, /accountGroupCounts/);
  assert.match(cfWb, /visibleReconCategories/);
});

test("Cat244.4: Batch API/UI waterfalls eliminated and PMA commissions recalc propagates errors", () => {
  const pmaComm = readSrc("pages/api/pma/commissions.js");
  assert.match(pmaComm, /try\s*\{\s*await\s+recalculateClientPureRelational\(/);
  assert.match(pmaComm, /finally\s*\{\s*await\s+invalidatePmaClientCache\(/);
  assert.doesNotMatch(pmaComm, /recalculateClientPureRelational\([\s\S]{0,300}\)\s*\.catch\(/);

  const saveTable = readSrc("pages/api/portal/save-table-data.js");
  const hoistIdx = saveTable.indexOf("const restrictedOutgoingsRowNums = new Set()");
  const mainLoopAnchor = saveTable.indexOf("const directCellWrites = [];");
  const loopIdx = saveTable.indexOf("for (const u of updates)", mainLoopAnchor);
  assert.ok(hoistIdx > 0 && mainLoopAnchor > hoistIdx && loopIdx > mainLoopAnchor, "restrictedOutgoingsRowNums query must be hoisted before main `for (const u of updates)`");
  const queryIdx = saveTable.indexOf('pulse_outgoing_items');
  assert.ok(queryIdx > hoistIdx && queryIdx < mainLoopAnchor, "pulse_outgoing_items query must execute inside hoisted pre-loop block");
  const loopBody = saveTable.slice(loopIdx, saveTable.indexOf('} else if (canonicalSheetName === "Salaries")'));
  assert.doesNotMatch(loopBody, /\.from\(\s*["']pulse_outgoing_items["']\s*\)/, "save-table-data must not query pulse_outgoing_items inside update loop");

  const triageApi = readSrc("pages/api/triage.js");
  assert.match(triageApi, /batchAuthMemo/);
  assert.match(triageApi, /batchHydrateMemo/);

  assert.match(readSrc("components/alerts/UnlinkedCommissionPayeeCard.jsx"), /fetchCommissionPayeeMetaCoalesced_/);
  assert.match(readSrc("components/AlertSelectionView.jsx"), /Promise\.all/);
  assert.match(readSrc("components/alerts/SnoozedAlertsTabView.jsx"), /Promise\.all/);
});
