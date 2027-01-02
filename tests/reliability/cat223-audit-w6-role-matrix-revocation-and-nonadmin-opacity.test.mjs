import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.cwd());
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("cat223.1: session revocation fallback, deleteUserByEmail, and ssrSession bypassCache", () => {
  const rev = read("services/sessionRevocationStore.js");
  assert.match(rev, /if\s*\(\s*latest\s*===\s*0\s*\|\|\s*!redisChecked\s*\)/);

  const perms = read("services/userPermissions.js");
  assert.match(perms, /recordUserRevokedAt\s*\(\s*normalizedEmail/);

  const ssr = read("services/ssrSession.js");
  assert.match(ssr, /async function loadLiveUserForSsr\(email,\s*\{\s*bypassCache\s*=\s*false\s*\}\s*=\s*\{\}\)/);
  assert.match(ssr, /forceBypassUserCache\s*=\s*true/);
  assert.match(ssr, /loadLiveUserForSsr\(sessionUser\.email,\s*\{\s*bypassCache:\s*forceBypassUserCache\s*\}\)/);
});

test("cat223.2: API non-admin redaction and triage pre-dispatch guards", () => {
  const keyinfo = read("pages/api/setup/keyinfo.js");
  assert.match(keyinfo, /masterDeploymentUrl/);

  const intStatus = read("pages/api/integrations/status.js");
  assert.match(intStatus, /sessionUser\.isAdmin[\s\S]{0,120}sharedXero\?\.reconnectRequired|sharedXero\?\.reconnectRequired[\s\S]{0,120}sessionUser\.isAdmin/);

  const pmaExp = read("pages/api/pma/expenses.js");
  assert.match(pmaExp, /sanitizeExpResult\(result\)/);

  const pmaSal = read("pages/api/pma/salaries.js");
  assert.match(pmaSal, /masterSheetId:\s*_msId/);
  assert.match(pmaSal, /clientSheetId:\s*_csId/);

  const pmaNb = read("pages/api/pma/nbtofind.js");
  assert.match(pmaNb, /inputsReadMode/);

  const portalNb = read("pages/api/portal/nbtofind.js");
  assert.match(portalNb, /function sanitizeNotesDeep\(/);
  assert.match(portalNb, /inputsReadMode:\s*_irm/);

  const triage = read("pages/api/triage.js");
  assert.match(triage, /"eom_apply_default_tasks"/);
  assert.match(triage, /q\.reconSheetUrl\s*\?\s*extractSheetIdFromUrl\(q\.reconSheetUrl\)\s*:\s*null/);
  assert.match(triage, /action === "eom_get_plcomp_data" \|\| action === "eom_get_pl_comp_data"/);
  const ppBlock = triage.slice(triage.indexOf('action === "update_part_paid_date"'), triage.indexOf('action === "resolve_salary_forecast_mismatch"'));
  assert.match(ppBlock, /isReadOnlySession\(sessionUser\)/);
  assert.match(ppBlock, /checkTriageClientAuth\(/);

  for (const rel of [
    "pages/api/portal/save-job.js",
    "pages/api/portal/confirm-job.js",
    "pages/api/portal/unconfirm-job.js",
    "pages/api/portal/delete-job.js",
  ]) {
    const src = read(rel);
    assert.match(src, /isPortalAdmin/, `${rel} must gate row coordinates on isPortalAdmin`);
  }
});

test("cat223.3: Portal surface isolation, formula blocking, read-only & feature-flag gating", () => {
  const pSal = read("components/portal/PortalSalariesView.jsx");
  assert.match(pSal, /const canEnterFormula = Boolean\(isAdmin && surface !== "portal"\)/);
  assert.doesNotMatch(pSal, /surface=\{canManagePayroll \? "pma" : "portal"\}/);

  const pOutg = read("components/portal/PortalOutgoingsView.jsx");
  assert.match(pOutg, /user\?\.role !== "ClientManager"/);

  const pDc = read("components/portal/PortalDirectCostDetailModal.jsx");
  assert.doesNotMatch(pDc, /surface=\{effectiveSysAdmin \? "pma" : "portal"\}/);

  const pNb = read("components/portal/PortalNBToFindView.jsx");
  assert.match(pNb, /if \(isFormulaVal && !isSysAdmin\)/);

  const phasing = read("components/portal/jobs/JobPhasingScheduleSection.jsx");
  assert.match(phasing, /isRevTab \? revLocked : isReadOnly/);
  assert.match(phasing, /effectiveTab === "revenue" \? revLocked : isReadOnly/);

  const scen = read("components/portal/ScenariosView.jsx");
  assert.match(scen, /showCashMenu = true/);
  assert.match(scen, /isReadOnly = false/);
  assert.match(scen, /const effectiveViewMode = showCashMenu \? viewMode : "pnl"/);

  const scenPanels = read("components/portal/ScenariosHorizonPanels.jsx");
  assert.match(scenPanels, /\{!isReadOnly && \(\s*<button/);

  const outgModals = read("components/portal/outgoings/OutgoingsSurfaceAndModals.jsx");
  assert.match(outgModals, /\{showAddContractorModal && !isReadOnly &&/);
  assert.match(outgModals, /\{showAddExpenseModal && !isReadOnly &&/);

  const invNew = read("components/InvoicesNewJobModal.jsx");
  assert.match(invNew, /surface !== "portal"/);

  const dd = read("components/portal/DeepDivePopover.jsx");
  assert.doesNotMatch(dd, /Pending Recon/);
  assert.doesNotMatch(dd, /Cashflow Reconciliation/);
  assert.match(dd, /Pending reconciliation/);
});

test("cat223.4: PMA admin self-gating, formula blocking, KPI reset & terminology opacity", () => {
  const bCells = read("components/budget/BudgetEditableCells.jsx");
  assert.match(bCells, /isPercent[\s\S]{0,60}formatBudgetPctDisplay\(parseNum\(str\)\)/);

  const edSheet = read("components/EditableSheetEditor.jsx");
  assert.match(edSheet, /isAdmin = false,\s*\n\s*isSysAdmin = false/);
  assert.match(edSheet, /allowFormula: Boolean\(isSysAdmin\)/);

  const csTabs = read("components/setup/ClientSettingsTabsSection.jsx");
  assert.match(csTabs, /\{effectiveIsAdmin && activeSection === "main" &&/);
  assert.match(csTabs, /\{effectiveIsAdmin && activeSection === "automation" &&/);
  assert.match(csTabs, /\{effectiveIsAdmin && \(\s*<div style=\{\{ display: "flex", alignItems: "center", gap: "8px" \}\}>/);

  const csView = read("components/ClientSettingsView.jsx");
  assert.match(csView, /const effectiveIsAdmin = Boolean\(!user\?\.isReadOnly &&/);

  const intView = read("components/IntegrationsView.jsx");
  assert.match(intView, /brokerTestResult=\{isAdmin \? brokerResultsMap/);
  assert.match(intView, /!user\?\.isReadOnly &&/);

  const ob = read("components/OnboardingChecklistView.jsx");
  assert.match(ob, /isUserAdmin \? task\.description : sanitizeSpreadsheetTerms\(task\.description\)/);

  const mob = read("components/mobile/MobileNativeRuntime.jsx");
  assert.match(mob, /pulse_cached_all_clients/);
  assert.match(mob, /pma_managed_client/);

  for (const rel of [
    "components/AdminWorkbookInspectorModal.jsx",
    "components/FormattedVirtualSheetModal.jsx",
    "components/MasterComparisonSheetModal.jsx",
    "components/AdminRelationalInspectorModal.jsx",
  ]) {
    const src = read(rel);
    assert.match(src, /!isSysAdmin\) return null/, `${rel} must self-gate on isSysAdmin`);
  }

  const picker = read("components/OutgoingsContractorPickerModal.jsx");
  assert.match(picker, /Place expense against contractor/);
});
