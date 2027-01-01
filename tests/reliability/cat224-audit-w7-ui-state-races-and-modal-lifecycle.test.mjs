import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.cwd());
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("cat224.1: critical crash & modal-lifecycle fixes (B11-F1, B11-F2, B12b-H1, B13b-H1, B13b-H5, B12a-05)", () => {
  const triageAnalysis = read("components/TriageAnalysisView.jsx");
  assert.doesNotMatch(triageAnalysis, /prev\.map\(\(item\)\s*=>\s*item\s*=>\s*alertsShareIdentity/);

  const sendDates = read("components/RetainerChangeSendDatesModal.jsx");
  assert.match(sendDates, /finally\s*\{\s*setSaving\(false\);\s*\}/);
  assert.match(sendDates, /useEffect\(\(\)\s*=>\s*\{\s*if \(!isOpen\) return;\s*setSendDay\("28"\)/);

  const override = read("components/FormulaOverrideConfirmModal.jsx");
  assert.match(override, /Math\.max\(10050,\s*Number\(zIndex\)\s*\|\|\s*10050\)/);
  assert.match(override, /zIndex:\s*overlayZIndex/);

  const taxModal = read("components/ActualTaxBillModal.jsx");
  assert.match(taxModal, /monthOptionsRef\s*=\s*useRef\(monthOptions\)/);
  assert.match(taxModal, /name="rebalanceScheduleMode"/);
  assert.match(taxModal, /rebalanceItems\.map\(/);

  const wb = read("components/cashflow/CashflowWorkbenchSurfaceSection.jsx");
  const guidedCloseIdx = wb.indexOf('dismissToast("cashflow-wb-api");');
  assert.ok(guidedCloseIdx > 0);
  const guidedCloseSlice = wb.slice(Math.max(0, guidedCloseIdx - 220), guidedCloseIdx + 80);
  assert.doesNotMatch(guidedCloseSlice, /setBankTxns\(\[\]\)/);
  assert.doesNotMatch(guidedCloseSlice, /setUnreconItems\(\[\]\)/);

  const rep = read("components/reporting/ReportingTabSurfaceSection.jsx");
  assert.match(rep, /onChange=\{\(\) => handleToggleOverheadRow\(row\)\}/);

  const outgEdit = read("components/OutgoingsEditModal.jsx");
  assert.match(outgEdit, /hasNewPendingBlock/);
  assert.match(outgEdit, /setNewAmount\(""\);/);
});

test("cat224.2: portal MonthView key, CashflowView sliced horizon & SWR bypass decoupling, ErrorBoundary, HomeView & PMA alerts", () => {
  const portalIdx = read("pages/portal/index.jsx");
  assert.match(portalIdx, /<MonthView\s+key=\{selectedClient\?\.clientId \|\| "month"\}/);
  assert.match(portalIdx, /inFlightPerfClientIdRef\.current = null;/);
  assert.match(portalIdx, /activeClientIdRef\.current !== targetClientId/);

  const cfView = read("components/portal/CashflowView.jsx");
  assert.match(cfView, /const ym = Array\.isArray\(activeData\?\.rollingMonthKeys\)/);
  assert.match(cfView, /manualWeeklyBypassRef\.current = false;/);
  assert.match(cfView, /manualWeeklyBypassRef\.current = true;/);

  const errB = read("components/ErrorBoundary.jsx");
  assert.match(errB, /componentDidUpdate\(prevProps\)/);
  assert.match(errB, /props\.resetKey !== prevProps\.resetKey/);

  const app = read("pages/_app.jsx");
  assert.match(app, /resetKey=\{router\?\.asPath \|\| ""\}/);

  const pmaAlerts = read("pages/PMA/alerts.jsx");
  assert.match(pmaAlerts, /pickInitialPmaQuery\(context\.query\)/);

  const ignored = read("components/IgnoredAlertsView.jsx");
  assert.match(ignored, /rehashSuccessMsg/);

  const home = read("components/HomeView.jsx");
  assert.match(home, /if \(effectiveClients\.length === 0 && !managedClient && integrationsLoading\)/);
});

test("cat224.3: debounced-edit flushing, sequence guards & client-switch safety", () => {
  const budget = read("components/BudgetView.jsx");
  assert.match(budget, /hydratedFromStale/);
  assert.match(budget, /\(silent \|\| hydratedFromStale\) && hasConcurrentLocalEdits\(\)/);
  assert.match(budget, /if \(data\?\.requiresFormulaOverride\) \{\s*setSaveStatus\("idle"\);/);

  const wbView = read("components/CashflowWorkbenchView.jsx");
  assert.match(wbView, /const staleArgs = pendingDebounceArgsRef\.current;/);
  assert.match(wbView, /const pendingOnUnmount = pendingDebounceArgsRef\.current;/);

  const triageEngine = read("hooks/useTriageEngine.js");
  assert.match(triageEngine, /proactiveReqSeqRef/);
  assert.match(triageEngine, /setClientAlerts\(\[\]\);/);

  const triagePage = read("pages/triage.jsx");
  assert.match(triagePage, /homeOpSeqRef/);
  assert.match(triagePage, /notesCountSeqRef/);
  assert.match(triagePage, /navGuardRef\.current = null;/);

  const useJobs = read("hooks/useJobs.js");
  assert.match(useJobs, /safeFetchOnce\(`jobs_\$\{cid\}`, doFetch, true, \{ clientId: cid, dataType: cacheKey \}\)/);

  const useComm = read("hooks/useClientCommissions.js");
  assert.match(useComm, /getCacheEpoch/);

  const payHint = read("utils/useCustomerPaymentStatsHint.js");
  assert.match(payHint, /if \(data\?\.success && data\?\.statsByCustomer\)/);
  assert.match(payHint, /setStatsByCustomer\(null\);/);

  const optA = read("components/inbox/OptionAJobAssignModal.jsx");
  assert.match(optA, /const topMatchKeyRef = useRef\(topMatchKey\);/);

  const est = read("components/OutgoingsEstimateModal.jsx");
  assert.match(est, /String\(b\?\.appId \|\| ""\)\.startsWith\("UNRECON-GAP"\)/);

  const intView = read("components/IntegrationsView.jsx");
  assert.match(intView, /setGoogleSheetModalClient\(\(prev\) => \(prev \? mergedClient : null\)\)/);

  const recon4 = read("components/cash/recon/ReconStep4CloseAndPush.jsx");
  assert.match(recon4, /setConfirmFormulaOverride\(null\);/);

  const paritySuite = read("components/AllStagesParitySuite.jsx");
  assert.match(paritySuite, /setStageOutcomes\(\{\}\);/);

  for (const rel of [
    "components/ExpensesView.jsx",
    "components/expenses/YeJournalReviewModal.jsx",
    "components/salaries/DirectorDividendsPanel.jsx",
    "components/JobsView.jsx",
    "components/PushOutgoingsTab.jsx",
    "components/AdminSheetWindowCard.jsx",
    "components/SetupView.jsx",
    "components/DbView.jsx",
    "components/SupabaseBackupManagerPanel.jsx",
    "components/portal/jobs/RetainerLifecycleSection.jsx",
    "components/portal/jobs/JobPhasingScheduleSection.jsx",
  ]) {
    const src = read(rel);
    assert.match(src, /SeqRef|setJobsData\(null\)/, `${rel} must guard client-switch fetches`);
  }
});

