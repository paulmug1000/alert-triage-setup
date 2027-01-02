import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.cwd());
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("cat225.1: mobile visual-viewport spread ordering (inset/bottom placed before mobileViewport spread) & sticky-column selectors", () => {
  const modalFiles = [
    "components/salaries/OneOffBonusesModal.jsx",
    "components/salaries/SalariesPayrollModals.jsx",
    "components/salaries/TemporaryAdjustmentsModal.jsx",
    "components/CashBankBreakdownModal.jsx",
    "components/setup/CashOpeningModal.jsx",
    "components/setup/CategoryMappingSuggestionModal.jsx",
    "components/setup/CrmMappingSuggestionModal.jsx",
    "components/setup/MatchCrmPipelineModal.jsx",
    "components/setup/SelectBankAccountsModal.jsx",
    "components/setup/InitialTaxPaymentsModal.jsx",
    "components/setup/InitialInvoiceSetupModal.jsx",
    "components/setup/CreateBudgetModal.jsx",
    "components/setup/Year0SetupModal.jsx",
    "components/setup/StarterPlModal.jsx",
    "components/integrations/ExcelLinkModal.jsx",
    "components/integrations/GoogleSheetLinkModal.jsx",
    "components/OnboardClientModal.jsx",
  ];

  for (const rel of modalFiles) {
    const src = read(rel);
    assert.doesNotMatch(
      src,
      /\.\.\.\(mobileViewport\s*\?[^}]*\}\s*:\s*\{\}\)\s*,\s*(?:inset|top|bottom)\s*:/s,
      `${rel} must place inset/top/bottom BEFORE ...(mobileViewport ? ... : {})`
    );
  }

  const salDrawer = read("components/SalariesBreakdownDrawer.jsx");
  assert.match(salDrawer, /overflowX:\s*"auto"/);

  const budStyles = read("components/budget/BudgetMobileDrawersAndStyles.jsx");
  assert.match(budStyles, /th:first-child:not\(\.budget-drag-grip-col\)/);

  const budLower = read("components/budget/BudgetLowerSectionsAndModals.jsx");
  assert.match(budLower, /th:first-child:not\(\.budget-drag-grip-col\)/);

  const portalSal = read("components/portal/PortalSalariesView.jsx");
  assert.match(portalSal, /colSpan=\{headers\.length \+ \(!isSeniorRestricted \? 1 : 0\)\}/);

  const portalDc = read("components/portal/PortalDirectCostsView.jsx");
  assert.match(portalDc, /portal-dc-inline-summary/);
});

test("cat225.2: 0-day payment terms preservation, validation & dirty guards, and FY reuse chips", () => {
  for (const rel of [
    "components/DirectCostsEditModal.jsx",
    "components/InvoicesEditModal.jsx",
    "components/outgoings/ContractorCommitmentsPanel.jsx",
  ]) {
    const src = read(rel);
    assert.doesNotMatch(src, /parseInt\([^)]*daysToPay[^)]*\)\s*\|\|\s*30/);
    assert.doesNotMatch(src, /parseInt\([^)]*paymentLagDays[^)]*\)\s*\|\|\s*30/);
    assert.match(src, /Number\.isFinite\([^)]+\)\s*&&\s*[a-zA-Z0-9_]+\s*>=\s*0|resolveZeroSafeDaysToPay\(/);
  }

  const invEdit = read("components/InvoicesEditModal.jsx");
  assert.doesNotMatch(invEdit, /setOverridePaymentDate\(addDaysYmd\(sendYmd,\s*num\)\)/);
  assert.match(invEdit, /const ok = await doDelete\(\);\s*if \(ok\) setShowNewJobModal\(false\);/);

  const invNewJob = read("components/InvoicesNewJobModal.jsx");
  assert.match(invNewJob, /JSON\.parse\(baselineRef\.current \|\| "\{\}"\)/);
  assert.match(invNewJob, /rechargedExpenses:\s*hasRechargedExpenses && Math\.abs\(rechNum\) > 0\.005/);

  const outgEdit = read("components/OutgoingsEditModal.jsx");
  assert.match(outgEdit, /\{!isRealBill && !isPaid && \(/);

  const budNonOp = read("components/budget/BudgetNonOperatingSection.jsx");
  assert.match(budNonOp, /const effectiveEnabled = Boolean\(enabledDraft \|\| hasNonZeroMonthly\);/);

  const budExpModals = read("components/budget/BudgetExpensesModals.jsx");
  assert.match(budExpModals, /overwriteMode === "zero-only" && Math\.abs\(curVal\) > 0\.005 \? curVal : nextRaw/);

  const y0 = read("components/Year0EditView.jsx");
  assert.match(y0, /guardAction\(\(\) => onBackToSetup\(selectedClient\?\.clientName \|\| ""\)\)/);

  const rep = read("components/ReportingTab.jsx");
  assert.match(rep, /targetClients = targetClients\.filter\(c => Boolean\(c\.folderUrl\)\);/);

  const styleEditor = read("components/ReportStyleEditorModal.jsx");
  assert.match(styleEditor, /disabled=\{saving \|\| resetting\}/);
  assert.match(styleEditor, /await resp\.json\(\)\.catch\(\(\) => \(\{\}\)\)/);

  const addContractor = read("components/portal/AddContractorModal.jsx");
  assert.match(addContractor, /setWorkType\("custom"\);/);
  assert.match(addContractor, /setCustomDeliveryPct\(String\(parsedDel\)\);/);

  const addExpense = read("components/portal/AddExpenseModal.jsx");
  assert.match(addExpense, /cashScheduleMode/);
  assert.match(addExpense, /effectiveVatRate/);

  const contractorExp = read("components/portal/ContractorExpenseModal.jsx");
  assert.match(contractorExp, /jobsList=\{effectiveJobsList\}/);

  const salMatrix = read("components/salaries/SalariesMonthlyMatrix.jsx");
  assert.match(salMatrix, /const isMatrixFiltered = Boolean\(/);
});

test("cat225.3: multi-currency symbols, error surfacing, and EOM cross-check UI sub-state resets", () => {
  const cashEdit = read("components/CashEditView.jsx");
  assert.match(cashEdit, /thousandsSeparator=\{cashData\?\.thousandsSeparator \|\| ","\}/);

  const outgDetail = read("components/OutgoingsDetailModal.jsx");
  assert.match(outgDetail, /→ \$\{currencySymbol\}0\.00/);

  const outgEst = read("components/OutgoingsEstimateModal.jsx");
  assert.match(outgEst, /Amount \(\{effectiveCurrencySymbol\}\) \*/);

  const taxDrawer = read("components/TaxTransferBreakdownDrawer.jsx");
  assert.match(taxDrawer, /function formatGBP\(num,\s*currencySymbol = "£"\)/);
  assert.match(read("components/cashflow/CashflowReconSurfaceSection.jsx"), /<TaxTransferBreakdownDrawer\s+taxBreakdown=\{effectiveTaxBreakdown\}[\s\S]{0,400}currencySymbol=\{bankReconStatus\?\.currencySymbol \|\| "£"\}/);
  assert.match(read("components/cashflow/CashflowWorkbenchSurfaceSection.jsx"), /<TaxTransferBreakdownDrawer\s+taxBreakdown=\{taxBreakdown\}[\s\S]{0,400}currencySymbol=\{reconData\?\.currencySymbol \|\| "£"\}/);

  assert.match(read("components/eomCrossCheck/EomCrossCheckStep1Revenue.jsx"), /within \$\{currencySymbol\}1\.00/);
  assert.match(read("components/eomCrossCheck/EomCrossCheckStep3Payroll.jsx"), /within \$\{currencySymbol\}1\.00/);
  assert.match(read("components/eomCrossCheck/EomCrossCheckStep4Overheads.jsx"), /within \{currencySymbol\}1\.00/);

  assert.match(read("components/eomCrossCheck/EomCrossCheckDetailModal.jsx"), /setOpen\(Boolean\(signoff\)\);/);
  assert.match(read("components/eomCrossCheck/EomCrossCheckStep1Revenue.jsx"), /setShowSyncDetails\(false\);/);
  assert.match(read("components/eomCrossCheck/EomCrossCheckStep3Payroll.jsx"), /parseFloat\(String\(reclassAmount \|\| ""\)\) > 0/);

  const wbView = read("components/CashflowWorkbenchView.jsx");
  assert.match(wbView, /if \(!resp\.ok \|\| json\?\.success === false\)/);

  const scenarios = read("components/portal/ScenariosView.jsx");
  assert.match(scenarios, /Unable to load saved scenarios\./);

  const globals = read("hooks/useAppGlobals.js");
  assert.match(globals, /inFlightMetaRef\.current\.set\(key,\s*\{\s*clientId:\s*targetClientId,\s*dataType\s*\}\)/);

  const integrations = read("components/IntegrationsView.jsx");
  assert.match(integrations, /Failed to load integration statuses\./);

  const setupView = read("components/SetupView.jsx");
  assert.match(setupView, /Failed to load client setup overview\./);

  const reconTable = read("components/cash/recon/ReconStep2TransactionsTable.jsx");
  assert.match(reconTable, /if \(!ruleResp\.ok \|\| ruleJson\?\.success === false\)/);

  const timingDrawer = read("components/cash/recon/ReconTimingShiftDrawer.jsx");
  assert.match(timingDrawer, /if \(!clearResp\.ok \|\| clearJson\?\.success === false\)/);

  const guided = read("components/cash/recon/GuidedCashflowReconView.jsx");
  assert.match(guided, /if \(resp1\.ok && json1\?\.success && \(!resp2\.ok \|\| !json2\?\.success\)\)/);
});

test("cat225.4: low backend hygiene fixes (OUTG_SCOPE_LABELS, 180m cap, FY10+, negative margin, pure-relational VAT, btb monthYm)", () => {
  assert.match(read("services/calcEngine/pureRelationalRecalcRunner.js"), /OUTG_SCOPE_LABELS/);
  assert.match(read("services/portalScenariosService.js"), /180/);
  assert.match(read("services/budgetPmaShared.js"), /fy_months_by_index\[String\(fyIdx\)\]/);
  assert.match(read("utils/fyLabelHelper.js"), /1\[0-9\]\|0\?\[0-9\]/);
  assert.match(read("utils/performanceKpisHelper.js"), /Math\.abs\(ytdRev\)\s*>\s*0\.005/);
  assert.match(read("services/initialInvoicesService.js"), /every 4 months/);
  assert.match(read("services/btbTasksService.js"), /monthYm:\s*targetMonthYm/);
});

test("cat225.5: Rule 11 sentence-case copy and minimal emoji cleanup", () => {
  assert.match(read("components/NavShell.jsx"), /Select client/);
  assert.doesNotMatch(read("components/NavShell.jsx"), /\bSelect Client\b/);
  assert.match(read("components/HomeView.jsx"), /setup mode/);
  assert.match(read("components/portal/CompanyChooser.jsx"), /Pulse dashboard/);
  assert.match(read("components/portal/CompanyChooser.jsx"), /Back to dashboard/);
  assert.match(read("components/portal/SetupHoldingGate.jsx"), /Active connections:/);
  assert.match(read("components/Skeleton.jsx"), /Management area/);
  assert.match(read("components/ActivityView.jsx"), /VAT updated/);
  assert.match(read("components/ActivityView.jsx"), /Date moved/);
  assert.match(read("components/EditableSheetEditor.jsx"), /Budget editor —/);
  assert.match(read("components/settings/PmaAlertDefinitionsSection.jsx"), /"Run checks now"/);
  assert.doesNotMatch(read("components/SettingsView.jsx"), /▶ Run Checks Now/);
  assert.match(read("components/OnboardingChecklistView.jsx"), /Pulse live \(in setup\)/);
  assert.match(read("components/OnboardingChecklistView.jsx"), /Setup mode active/);
  assert.match(read("components/KeyInfoSettingsForm.jsx"), /Income \(default\)/);
  assert.doesNotMatch(read("components/setup/CategoryMappingSuggestionModal.jsx"), /⚠️ Section holds/);
  assert.doesNotMatch(read("components/EditSetupProcessView.jsx"), /⚠️/);
  assert.match(read("components/portal/MonthView.jsx"), /Current month/);
  assert.match(read("components/portal/PerformanceYTDView.jsx"), /YTD total/);
  assert.match(read("components/portal/CashflowBreakdownView.jsx"), /\["Confirmed invoices"\]/);
  assert.match(read("components/portal/CashflowBreakdownView.jsx"), /\["Pipeline invoices"\]/);
  // cat63 & figureComparison.test.mjs preserve "Net Payroll" verbatim
  assert.match(read("components/portal/CashflowBreakdownView.jsx"), /"Net Payroll"/);
  assert.match(read("components/AlertSelectionView.jsx"), /"Missing expense"/);
  assert.match(read("components/alerts/AlertSelectionSurfaceSection.jsx"), /"Proactive alert"/);
  assert.match(read("components/NonAdminAlertListView.jsx"), /"Proactive alert"/);
  assert.match(read("components/TriageAnalysisView.jsx"), /← Back to alert list/);
  assert.match(read("components/PushOutgoingsTab.jsx"), /Push checkbox/);
  assert.match(read("components/PushOutgoingsTab.jsx"), /Account \/ category/);
  assert.match(read("components/OutgoingsContractorPickerModal.jsx"), /Expense month/);
  assert.match(read("components/OutgoingsContractorPickerModal.jsx"), /Likely match/);
  assert.match(read("components/eom/ToolsViewSurfaceSection.jsx"), /From template library/);
  assert.match(read("components/eom/ToolsViewSurfaceSection.jsx"), /Custom task/);
  assert.match(read("components/VATView.jsx"), /"corporation tax"\}\s*period/);
  assert.match(read("components/cashflow/CashflowWorkbenchSurfaceSection.jsx"), /Plus unreconciled statement lines only/);
  assert.match(read("components/setup/ClientSettingsTabsSection.jsx"), /CRM data field:/);
  assert.match(read("components/setup/ClientSettingsTabsSection.jsx"), /Job classification output:/);
  assert.match(read("components/portal/jobs/JobPhasingScheduleSection.jsx"), /Set valid start and end dates to view monthly phasing\./);
  assert.match(read("components/portal/jobs/JobPhasingScheduleSection.jsx"), /Reset to straight line/);
  assert.match(read("components/portal/jobs/JobPhasingScheduleSection.jsx"), /Saved when you save this job/);
});
