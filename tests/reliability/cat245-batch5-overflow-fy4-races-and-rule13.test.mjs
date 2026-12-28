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
const { toPositiveRowNum, toOptionalInt, toNonNegativeColIdx } = await import("../../utils/rowNumHelpers.js");
const {
  getBudgetFyMetaCols,
  mapBudgetColToCanonicalScalar,
  getBudgetColFyIdx,
} = await import("../../utils/budgetCalcHelper.js");
const { sanitizeSpreadsheetTerms } = await import("../../utils/sanitizeSpreadsheetTerms.js");
const { sanitizeSpreadsheetTerms: helpersSanitizeTerms, sanitizeFormulaInput: helpersSanitizeFormula } = await import("../../utils/helpers.js");
const { sanitizeFormulaInput: permsSanitizeFormula } = await import("../../services/userPermissions.js");
const { sanitizeCashAdjustmentInput } = await import("../../services/cashflowReconService.js");
const { parseMoney } = await import("../../utils/formatMoney.js");
const { getLondonTodayYmd, getLondonCurrentYm } = await import("../../utils/londonDate.js");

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

test("Cat245.1: SYSTEM_VERSION >= 3.150, overflow helpers reject null/empty/bool/0, and 17 backend sites hardened", () => {
  assert.ok(semverGte(SYSTEM_VERSION, "3.150"), `Expected SYSTEM_VERSION >= 3.150, got ${SYSTEM_VERSION}`);

  // Pure helper unit matrix
  for (const bad of [null, undefined, "", false, true, 0, -1, 1.5, NaN, Infinity, "0", "-5", "abc"]) {
    assert.equal(toPositiveRowNum(bad), null, `toPositiveRowNum(${String(bad)}) should be null`);
  }
  assert.equal(toPositiveRowNum(14), 14);
  assert.equal(toPositiveRowNum("14"), 14);
  assert.equal(toPositiveRowNum(1), 1);

  assert.equal(toNonNegativeColIdx(0), 0);
  assert.equal(toNonNegativeColIdx("0"), 0);
  assert.equal(toNonNegativeColIdx(null), null);
  assert.equal(toNonNegativeColIdx(""), null);
  assert.equal(toNonNegativeColIdx(-1), null);

  assert.equal(toOptionalInt(null, { min: 1, max: 31 }), null);
  assert.equal(toOptionalInt("", { min: 1, max: 31 }), null);
  assert.equal(toOptionalInt(0, { min: 1, max: 31 }), null);
  assert.equal(toOptionalInt(32, { min: 1, max: 31 }), null);
  assert.equal(toOptionalInt(28, { min: 1, max: 31 }), 28);
  assert.equal(toOptionalInt(0, { min: 0 }), 0);

  // Source guards across hardened backend files
  for (const rel of [
    "services/relationalWorkspaceCatalogService.js",
    "services/commissionsService.js",
    "services/budgetPmaService.js",
    "services/budgetPmaStructureAndSnapshotsService.js",
    "services/relationalInputsReconcileAndParityService.js",
    "services/calcEngine/outgoingsCalc.js",
    "services/calcEngine/salariesCalc.js",
    "services/employeeAdjustmentsService.js",
    "services/taxBillsService.js",
    "services/relationalViewsService.js",
    "services/relationalWorkspaceCashService.js",
    "services/budgetSalarySyncService.js",
  ]) {
    assert.match(readSrc(rel), /toPositiveRowNum/, `${rel} should use toPositiveRowNum`);
  }
  assert.match(readSrc("services/weeklyCashflowEngine.js"), /toOptionalInt\(payProfile\?\.netPayDay,\s*\{\s*min:\s*1,\s*max:\s*31\s*\}\)/);
  assert.match(readSrc("services/triageAnalyzerService.js"), /toNonNegativeColIdx\(ce\.sheet_col_idx\)/);
  assert.match(readSrc("pages/api/pma/salaries.js"), /toOptionalInt\(rawFyIdx,\s*\{\s*min:\s*0\s*\}\)/);
  assert.match(readSrc("pages/api/portal/salaries.js"), /toOptionalInt\(rawFyIdx,\s*\{\s*min:\s*0\s*\}\)/);
});

test("Cat245.2: budgetCalcHelper FY0..FY6 columns have zero collisions and round-trip cleanly; portal index clamping", () => {
  const seenCols = new Set();
  for (let idx = 0; idx <= 6; idx++) {
    const meta = getBudgetFyMetaCols(idx, true);
    assert.equal(meta.fyIdx, idx);
    if (idx === 3) {
      assert.equal(meta.monthStartCol, 51);
      assert.equal(meta.totalCol, 64);
    }
    const cols = [
      meta.nameCol,
      meta.equivCol,
      meta.startCol,
      meta.endCol,
      meta.delCol,
      meta.costCol,
      meta.totalCol,
      ...Array.from({ length: 12 }, (_, m) => meta.monthStartCol + m),
    ];
    for (const c of cols) {
      assert.ok(!seenCols.has(c), `Column collision detected at col ${c} (fyIdx=${idx})`);
      seenCols.add(c);
      assert.equal(getBudgetColFyIdx(c), idx, `getBudgetColFyIdx(${c}) should be ${idx}`);
    }
    assert.deepEqual(mapBudgetColToCanonicalScalar(meta.nameCol), { scalarIdx: 0, fyIdx: idx });
    assert.deepEqual(mapBudgetColToCanonicalScalar(meta.equivCol), { scalarIdx: 1, fyIdx: idx });
    assert.deepEqual(mapBudgetColToCanonicalScalar(meta.startCol), { scalarIdx: 2, fyIdx: idx });
    assert.deepEqual(mapBudgetColToCanonicalScalar(meta.endCol), { scalarIdx: 3, fyIdx: idx });
    assert.deepEqual(mapBudgetColToCanonicalScalar(meta.delCol), { scalarIdx: 4, fyIdx: idx });
    assert.deepEqual(mapBudgetColToCanonicalScalar(meta.costCol), { scalarIdx: 5, fyIdx: idx });
  }

  const bv = readSrc("components/portal/BudgetVarianceView.jsx");
  assert.match(bv, /setUserYearIdx\(null\)/);
  assert.match(bv, /Math\.min\(maxBudgetYearIdx,\s*Math\.max\(0,/);

  const cb = readSrc("components/portal/CashflowBreakdownView.jsx");
  assert.match(cb, /selectedMonthIdx >= availableMonths\.length/);
});

test("Cat245.3: Silent backend and UI calculation / data-loss fixes in place", () => {
  assert.match(readSrc("services/relationalJobsService.js"), /bundle\.relLookup\?\.seriesById/);
  assert.match(readSrc("services/relationalMasterService.js"), /const upgraded = await preloadClientRelationalMasterBundle/);
  const paac = readSrc("services/proactiveAdvisoryAndActionChecks.js");
  assert.match(paac, /Could not resolve target month for contractor entry/);
  assert.match(paac, /!updRes\?\.handled \|\| updRes\?\.success === false/);
  assert.match(paac, /rollbackSplitRetainer_/);
  assert.match(readSrc("services/crmPreflightService.js"), /probe\.reason === "gsheet_service_account_skip"/);
  assert.match(readSrc("services/calcEngine/jobVectors.js"), /pipelineVectors[\s\S]{0,600}r\.hasCompiledCustomSchedule/);
  assert.match(readSrc("services/automators/pureExpenseAutomatorService.js"), /hasActivePeriodInvoice: isUnifiedPeriod \? !isPausedPeriod : periodPosInv > 0\.005/);
  assert.match(readSrc("services/automators/pureOutgoingsAutomatorService.js"), /r0 >= 319/);
  assert.match(readSrc("services/nativeOutgoingsSyncService.js"), /if \(r >= 319 && c >= 0 && c < COLS\)/);
  assert.match(readSrc("services/quickbooksService.js"), /resolveQbHomeAmount_\(dep,\s*"TotalAmt"\)/);

  assert.match(readSrc("components/salaries/SalariesMonthlyMatrix.jsx"), /getEaNum\(ea,\s*"erNic"\)/);
  assert.doesNotMatch(readSrc("components/salaries/SalariesMonthlyMatrix.jsx"), /getEaNum\(ea,\s*"erNi"\)/);
  assert.match(readSrc("components/setup/StarterPlModal.jsx"), /fixedForecastAmt !== null/);
  assert.match(readSrc("components/portal/cashflow/CashflowSurfaceSection.jsx"), /isCombinedTaxCat/);
  assert.match(readSrc("components/portal/CashflowBreakdownView.jsx"), /const effVatMult = 1 \+ normVat;/);
  assert.doesNotMatch(readSrc("components/PlaceInvoiceModal.jsx"), /\[isOpen, invoiceInitKey, job\?\.jobName, job\?\.client, hasClientMismatch, invoiceList\]/);
  assert.match(readSrc("components/portal/directCosts/BillLineSplitterPanel.jsx"), /initDefaultsRef\.current/);
  assert.match(readSrc("components/portal/ContractorExpenseModal.jsx"), /billNetAmount=\{parseMoney\(/);
});

test("Cat245.4: React AbortController / reqSeqRef race guards and undefined-undefined elimination", () => {
  assert.match(readSrc("contexts/TaskContext.js"), /notesSeqRef/);
  assert.match(readSrc("components/CrossCheckView.jsx"), /crossCheckReqSeqRef/);
  assert.match(readSrc("components/ClientSettingsView.jsx"), /settingsReqSeqRef/);
  assert.match(readSrc("components/ToolsView.jsx"), /bankAccountsSeqRef/);
  assert.match(readSrc("components/OnboardingChecklistView.jsx"), /controller\.abort\(\)/);
  assert.match(readSrc("components/DirectCostsEditModal.jsx"), /loadedJobsClientKeyRef/);
  assert.match(readSrc("components/InvoicesEditModal.jsx"), /loadedJobsClientKeyRef/);
  assert.match(readSrc("components/portal/PortalSalariesView.jsx"), /matrixReqSeqRef/);
  assert.match(readSrc("components/portal/PortalOutgoingsView.jsx"), /pmaExpReqSeqRef/);
  const wb = readSrc("components/CashflowWorkbenchView.jsx");
  assert.match(wb, /targetCtxOverride/);
  assert.match(wb, /const staleArgs = pendingDebounceArgsRef\.current;/);
  assert.match(wb, /const pendingOnUnmount = pendingDebounceArgsRef\.current;/);
  assert.match(readSrc("components/ViewsScreen.jsx"), /reqSeqRef\.current\.payload/);
  assert.match(readSrc("hooks/useTriageEngine.js"), /startTriageSeqRef/);
  assert.match(readSrc("hooks/useTriageEngine.js"), /alertsShareIdentity\(a,\s*alert\)/);
  assert.match(readSrc("components/TriageAnalysisView.jsx"), /rerunSeqRef/);
  assert.doesNotMatch(readSrc("components/TriageAnalysisView.jsx"), /const alertId = `\$\{alert2?\.sheetName\}-\$\{alert2?\.rowNumber\}`/);
});

test("Cat245.5: Rule 13 sanitization parity, formula/CWE-1236 guards, and EUR/TZ hygiene", () => {
  // Re-exported single source of truth
  assert.equal(helpersSanitizeTerms, sanitizeSpreadsheetTerms);
  assert.equal(sanitizeSpreadsheetTerms("Pending database migration (0056) in AlertMemory"), "Pending system update in Pulse configuration");
  assert.equal(sanitizeSpreadsheetTerms("Linked Google Sheet cell failed"), "linked data source failed");
  assert.doesNotMatch(sanitizeSpreadsheetTerms("Error in Google Sheets / Google Apps Script / SweepSchedule / RepControl / ChartRefs"), /Google Sheet|Google Apps Script|SweepSchedule|RepControl|ChartRefs/i);

  // Formula injection parity across helpers.js, userPermissions.js, and cashflowReconService.js
  for (const fn of [helpersSanitizeFormula, permsSanitizeFormula]) {
    assert.equal(fn("-500"), "-500");
    assert.equal(fn("+25.5"), "+25.5");
    assert.equal(fn("-£181"), "-181");
    assert.equal(fn("+Infinity"), "'+Infinity");
    assert.equal(fn("-Infinity"), "'-Infinity");
    assert.equal(fn("Infinity"), "Infinity");
    assert.equal(fn("\t500"), "'\t500");
    assert.equal(fn("\rcmd"), "'\rcmd");
    assert.equal(fn("\t=1+1"), "'=1+1");
  }
  assert.equal(sanitizeCashAdjustmentInput("-500"), "-500");
  assert.equal(sanitizeCashAdjustmentInput("+Infinity"), "'+Infinity");
  assert.equal(sanitizeCashAdjustmentInput("-Infinity"), "'-Infinity");

  // UI Rule 13 guards
  assert.match(readSrc("components/cash/CashAdjustmentsDrawer.jsx"), /isSysAdmin\s*\?\s*"Composable adjustments database migration \(0056\)/);
  assert.match(readSrc("components/cash/CashRoleExtensions.jsx"), /isSysAdmin=\{isSysAdmin\}/);
  assert.match(readSrc("components/TriageAnalysisView.jsx"), /isSysAdmin \? rechargedDiagnosis\.summary : sanitizeSpreadsheetTerms/);

  // EUR parsing & London date helpers
  assert.equal(parseMoney("€12.500", "."), 12500);
  assert.equal(parseMoney("€1.250,50", "."), 1250.5);
  assert.equal(parseMoney("$5,000.00"), 5000);
  assert.match(getLondonTodayYmd(new Date("2026-07-01T23:30:00Z")), /^2026-07-02$/);
  assert.match(getLondonCurrentYm(new Date("2026-06-30T23:30:00Z")), /^2026-07$/);
});
