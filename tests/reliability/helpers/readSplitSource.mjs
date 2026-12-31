import fs from "node:fs";
import path from "node:path";

/**
 * Registry mapping split parent entry modules to all files in their module
 * family so static source-contract tests inspect the full split family verbatim
 * without monkey-patching `node:fs`.
 */
export const SPLIT_MODULE_FAMILIES = {
  "services/proactiveChecks.js": [
    "services/proactiveChecks.js",
    "services/proactiveOutgoingsAndPartPaidChecks.js",
    "services/proactiveAdvisoryAndActionChecks.js",
  ],
  "services/commissionsService.js": [
    "services/commissionsSharedHelpers.js",
    "services/commissionsService.js",
    "services/commissionsCrudAndReconcileService.js",
    "services/commissionsPortalModelsService.js",
  ],
  "services/relationalRetainersService.js": [
    "services/relationalRetainersShared.js",
    "services/relationalRetainersService.js",
    "services/relationalVariableRetainersService.js",
  ],
  "services/budgetPmaService.js": [
    "services/budgetPmaShared.js",
    "services/budgetPmaService.js",
    "services/budgetPmaStructureAndSnapshotsService.js",
  ],
  "components/BudgetView.jsx": [
    "components/BudgetView.jsx",
    "components/budget/computeBudgetViewModel.js",
    "components/budget/computeBudgetOverviewModel.js",
    "components/budget/BudgetOverviewAndHeaderSection.jsx",
    "components/budget/BudgetSalariesSection.jsx",
    "components/budget/BudgetMobileDrawersAndStyles.jsx",
    "components/budget/BudgetLowerSectionsAndModals.jsx",
    "components/budget/BudgetEditableCells.jsx",
  ],
  "components/portal/PortalOutgoingsView.jsx": [
    "components/portal/PortalOutgoingsView.jsx",
    "components/portal/outgoings/outgoingsSharedHelpers.jsx",
    "components/portal/outgoings/OutgoingsTableSection.jsx",
    "components/portal/outgoings/OutgoingsSurfaceAndModals.jsx",
  ],
  "services/relationalWorkspaceInputsService.js": [
    "services/relationalWorkspaceInputsService.js",
    "services/relationalWorkspaceOutgoingsService.js",
  ],
  "services/clientSheetBridgeService.js": [
    "services/clientSheetBridgeService.js",
    "services/clientSheetBridgeSyncAndParityService.js",
  ],
  "utils/helpers.js": [
    "utils/helpers.js",
    "utils/helpersJobsAndAlerts.js",
  ],
  "services/proactiveEntityChecks.js": [
    "services/proactiveEntityChecks.js",
    "services/proactiveEntitySecondaryChecks.js",
  ],
  "services/phase8BridgeLayoutService.js": [
    "services/phase8BridgeLayoutService.js",
    "services/phase8BridgeRepackAndCutoverService.js",
  ],
  "services/triageAnalyzerService.js": [
    "services/triageAnalyzerService.js",
    "services/triageAnalyzerExpenseAndCrmService.js",
  ],
  "components/ClientSettingsView.jsx": [
    "components/ClientSettingsView.jsx",
    "components/setup/ClientSettingsTabsSection.jsx",
  ],
  "components/portal/PortalJobsView.jsx": [
    "components/portal/PortalJobsView.jsx",
    "components/portal/jobs/PortalJobsSurfaceSection.jsx",
  ],
  "services/nativeAccountingPullService.js": [
    "services/nativeAccountingPullService.js",
    "services/nativeAccountingPlAndJournalsService.js",
  ],
  "services/deepDiveHelper.js": [
    "services/deepDiveHelper.js",
    "services/deepDiveBuilderAndScenariosHelper.js",
  ],
  "services/triageSweepService.js": [
    "services/triageSweepService.js",
    "services/triageFlagSweepRunnerService.js",
  ],
  "services/relationalJobsService.js": [
    "services/relationalJobsService.js",
    "services/relationalJobsReadAndParityService.js",
  ],
  "services/calcEngine/pureRelationalCalcEngine.js": [
    "services/calcEngine/pureRelationalCalcEngine.js",
    "services/calcEngine/pureRelationalRecalcRunner.js",
  ],
  "services/workspacesJobsService.js": [
    "services/workspacesJobsService.js",
    "services/workspacesJobsCreationAndLifecycleService.js",
  ],
  "components/CashflowReconTab.jsx": [
    "components/CashflowReconTab.jsx",
    "components/cashflow/CashflowReconSurfaceSection.jsx",
  ],
  "components/CashflowWorkbenchView.jsx": [
    "components/CashflowWorkbenchView.jsx",
    "components/cashflow/CashflowWorkbenchSurfaceSection.jsx",
  ],
  "components/AlertSelectionView.jsx": [
    "components/AlertSelectionView.jsx",
    "components/alerts/AlertSelectionSurfaceSection.jsx",
  ],
  "services/relationalInputsService.js": [
    "services/relationalInputsService.js",
    "services/relationalInputsReconcileAndParityService.js",
  ],
  "services/relationalComparisonEngine.js": [
    "services/relationalComparisonEngine.js",
    "services/relationalComparisonPersistenceService.js",
  ],
  "services/mgmtRepEngine.js": [
    "services/mgmtRepEngine.js",
    "services/mgmtRepChartsAndSlidesService.js",
  ],
  "services/systemHealthWatchdog.js": [
    "services/systemHealthWatchdog.js",
    "services/systemHealthNotifierAndStageAudits.js",
  ],
  "components/ReportingTab.jsx": [
    "components/ReportingTab.jsx",
    "components/reporting/ReportingTabSurfaceSection.jsx",
  ],
  "components/ToolsView.jsx": [
    "components/ToolsView.jsx",
    "components/eom/ToolsViewSurfaceSection.jsx",
  ],
  "components/portal/CashflowView.jsx": [
    "components/portal/CashflowView.jsx",
    "components/portal/cashflow/CashflowSurfaceSection.jsx",
  ],
  "components/VATView.jsx": [
    "components/VATView.jsx",
    "components/taxes/VATViewSurfaceSection.jsx",
  ],
  "services/unifiedRetainerService.js": [
    "services/unifiedRetainerService.js",
    "services/unifiedRetainerConsolidationHelper.js",
  ],
};

function normalizeRelKey(relPath) {
  return String(relPath || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

export function readModuleFamilySource(rootDir, relPath) {
  const key = normalizeRelKey(relPath);
  const family = SPLIT_MODULE_FAMILIES[key];
  if (!family) {
    return fs.readFileSync(path.join(rootDir, key), "utf8");
  }
  return family
    .map((memberRel) => fs.readFileSync(path.join(rootDir, memberRel), "utf8"))
    .join("\n");
}
