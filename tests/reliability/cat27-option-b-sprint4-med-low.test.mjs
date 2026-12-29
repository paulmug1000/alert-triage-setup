import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const { appendResponseCookies } = await import("../../services/authService.js");
const { isSysAdminUser } = await import("../../services/sheetTokenService.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

function makeMockRes() {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    getHeader(name) {
      return headers[String(name).toLowerCase()];
    },
    setHeader(name, val) {
      headers[String(name).toLowerCase()] = val;
    },
  };
}

test("API2-M4: appendResponseCookies preserves pre-existing Set-Cookie headers", () => {
  const res = makeMockRes();
  res.setHeader("Set-Cookie", "pma_session=refreshed_tok; Path=/; HttpOnly");
  appendResponseCookies(res, "oauth_state=xyz; Path=/; HttpOnly");
  const merged = res.getHeader("Set-Cookie");
  assert.ok(Array.isArray(merged), "Expected Set-Cookie to be an array");
  assert.equal(merged.length, 2);
  assert.match(merged[0], /pma_session=refreshed_tok/);
  assert.match(merged[1], /oauth_state=xyz/);

  // Deduplicating single cookie still appends cleanly
  appendResponseCookies(res, ["extra_cookie=1; Path=/"]);
  assert.equal(res.getHeader("Set-Cookie").length, 3);
});

test("API1-M2/M3/M4/M5/M6/M7 & L1/L2: Wave 1 API hardening contracts hold", () => {
  // API1-M2: cashflowReconService ignores untrusted cashTabSheetId & passes 0 to saveCashflowReconCellsDirect
  const cashRecon = readRel("services/cashflowReconService.js");
  assert.doesNotMatch(cashRecon, /cashTabSheetId\s*=\s*rawCashTabSheetId/);
  assert.match(cashRecon, /getSheetGid\(activeSheets,\s*cleanClientSheetId,\s*"Cash"\)/);

  // API1-M3: batch size caps across controllers/services
  assert.match(readRel("services/alertState.js"), /length > 500/);
  assert.match(readRel("services/tasksController.js"), /length > 500/);
  assert.match(readRel("services/eomTasksService.js"), /orderedTaskIds\.length > 200/);
  assert.match(readRel("services/eomTasksService.js"), /amounts\.length > 100/);
  assert.match(readRel("services/workspacesJobsService.js"), /invoices\.length > 100/);

  // API1-M4: non-admin redaction helper + triage/portal/pma redactions
  assert.equal(typeof isSysAdminUser, "function");
  const tokenSvc = readRel("services/sheetTokenService.js");
  assert.match(tokenSvc, /"mgmtReportsFolderUrl"/);
  const triage = readRel("pages/api/triage.js");
  assert.doesNotMatch(triage, /get_security_audit_logs/);
  assert.match(triage, /const callerIsAdmin = Boolean/);
  assert.match(triage, /formatTriageError\(/);
  assert.match(readRel("pages/api/pma/cash.js"), /const \{ cellRef: _cr, sheetRow: _sr, colIdx: _ci, \.\.\.safeResult \} = result/);
  assert.match(readRel("pages/api/pma/expenses.js"), /delete cleanData\.reconSheetId;/);

  // API1-M5: update_part_paid_date checks valid expense coordinates
  assert.match(readRel("services/proactiveChecks.js"), /Invalid Outgoings cell coordinate/);

  // API1-M6: portal key-data pipeline overflow range reaches JF5000
  assert.match(readRel("pages/api/portal/key-data.js"), /:JF5000/);

  // API1-L2: control-plane & master-engine split 401 vs 403
  assert.match(readRel("pages/api/pma/control-plane.js"), /if \(!sessionUser\)[\s\S]{0,40}res\.status\(401\)/);
  assert.match(readRel("pages/api/pma/master-engine.js"), /!sessionUser\)[\s\S]{0,40}res\.status\(401\)/);
});

test("API2-M2..M5 & API2-L1: Wave 2 setup & integrations contracts hold", () => {
  // API2-M2: batch array upper bounds in setup endpoints
  for (const rel of [
    "pages/api/setup/cash-opening.js",
    "pages/api/setup/initial-tax.js",
    "pages/api/setup/bank-accounts.js",
    "pages/api/setup/starter-pl.js",
    "pages/api/setup/budget.js",
    "pages/api/setup/suggest-crm-mappings.js",
  ]) {
    const src = readRel(rel);
    assert.match(src, /Array\.isArray/, `${rel} missing Array.isArray check`);
    assert.match(src, /status\(400\)/, `${rel} missing 400 cap`);
  }

  // API2-M5: setupService checks duplicate normalized_key and sanitizes formula inputs
  const setupSvc = readRel("services/setupService.js");
  assert.match(setupSvc, /sanitizeFormulaInput/);
  assert.match(setupSvc, /conflictErr\.statusCode = 409/);
  assert.match(readRel("pages/api/setup/provision.js"), /err\?\.statusCode/);

  // API2-M4: all 10 connect endpoints use appendResponseCookies
  for (const tool of [
    "capsule", "clickup", "close", "hubspot", "monday",
    "pipedrive", "attio", "zoho", "notion", "airtable", "asana",
    "quickbooks", "xero", "freeagent", "sage", "excel", "google-sheet",
  ]) {
    const src = readRel(`pages/api/integrations/${tool}/connect.js`);
    assert.match(src, /appendResponseCookies/, `${tool}/connect.js must use appendResponseCookies`);
  }

  // API2-M3 & L1: status, test-source, token redactions & validations
  const intStatus = readRel("pages/api/integrations/status.js");
  assert.match(intStatus, /sanitizeSpreadsheetTerms/);
  assert.match(intStatus, /suggestedTenant: _st/);
  assert.match(intStatus, /delete status\.suggestedTenant/);

  const testSource = readRel("pages/api/integrations/test-source.js");
  assert.match(testSource, /Method not allowed/);
  assert.match(testSource, /\^\[A-Za-z\]\{1,3\}\\d\{1,7\}/);

  const tokenRoute = readRel("pages/api/integrations/token.js");
  assert.match(tokenRoute, /next\.lastError = null;/);
  assert.match(tokenRoute, /rawMonText/);
});

test("FE-P-M1..M6 & FE-P-L2: Wave 3 Pulse Portal contracts hold", () => {
  const jobsPortal = (fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobsView.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  assert.doesNotMatch(jobsPortal, /\(slot /);
  assert.match(jobsPortal, /\(invoice /);

  const shell = readRel("components/portal/PortalShell.jsx");
  assert.match(shell, /user\?\.authProvider !== "EmailOTP" && !isSeniorRestricted/);

  const portalIdx = readRel("pages/portal/index.jsx");
  assert.match(portalIdx, /blockedBySetupGate/);
  assert.match(portalIdx, /isEditingInput \|\| hasOpenDialog/);
  assert.match(portalIdx, /key=\{selectedClient\?\.clientId \|\| "dashboard"\}/);
  assert.match(portalIdx, /hasCash && \(/);
  assert.match(portalIdx, /hasBudget && \(/);

  const ytd = readRel("components/portal/PerformanceYTDView.jsx");
  assert.match(ytd, /every\(\(v\) => v === "—"\)/);

  const cashView = readRel("components/portal/CashflowView.jsx");
  assert.match(cashView, /downloadCsv\([^,]+,\s*exportRows\)/);

  for (const rel of [
    "components/portal/PortalOutgoingsView.jsx",
    "components/portal/PortalSalariesView.jsx",
    "components/portal/AddContractorModal.jsx",
    "components/portal/AddExpenseModal.jsx",
  ]) {
    const src = readRel(rel);
    assert.match(src, /!res\.ok/, `${rel} should check !res.ok`);
    assert.match(src, /sanitizeSpreadsheetTerms/, `${rel} should sanitize non-admin errors`);
  }
});

test("FE-W-M1..M6 & FE-W-L1..L3: Wave 4 PMA Core Views & Hooks contracts hold", () => {
  const views = readRel("components/ViewsScreen.jsx");
  assert.doesNotMatch(views, /isReadOnly=\{false\}/);
  assert.match(views, /isReadOnly=\{Boolean\(user\?\.isReadOnly\)\}/);

  const reconTab = readRel("components/CashflowReconTab.jsx");
  assert.match(reconTab, /const isReadOnly = Boolean\(user\?\.isReadOnly\);/);
  assert.match(reconTab, /isReadOnly=\{isReadOnly\}/);

  const wb = readRel("components/CashflowWorkbenchView.jsx");
  const roGuards = (wb.match(/if \(isReadOnly\b/g) || []).length;
  assert.ok(roGuards >= 9, `Expected >=9 isReadOnly guards in CashflowWorkbenchView, got ${roGuards}`);

  const jobs = readRel("components/JobsView.jsx");
  const portalJobs = (fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobsView.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  assert.match(jobs, /isReadOnly=\{Boolean\(auth\?\.user\?\.isReadOnly\)\}/);
  assert.match(portalJobs, /setExtLinkModalTarget\(\{[\s\S]*?rowNum/);
  assert.match(portalJobs, /const isReadOnly = Boolean\(isReadOnlyProp \|\| user\?\.isReadOnly\);/);

  const pmaJobHost = readRel("components/jobs/PmaJobModalHost.jsx");
  assert.match(pmaJobHost, /isReadOnly=\{isReadOnly\}/);

  assert.match((readModuleFamilySource(process.cwd(), "components/BudgetView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetLowerSectionsAndModals.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetEditableCells.jsx"), "utf8")), /invalidateCachedClientData\(targetKey,\s*"budget"\)/);
  assert.match(readRel("components/OutgoingsView.jsx"), /invalidateCachedClientData\?\.\(activeCid,\s*\["portal_key_data",\s*"portal_direct_costs"\]\)/);
  assert.match(readRel("components/CashEditView.jsx"), /invalidateCachedClientData\(targetCleanId,\s*"cash"\)/);
  assert.doesNotMatch(readRel("components/CashEditView.jsx"), /£0/);

  assert.match(readRel("hooks/useActivity.js"), /activityDataRef\.current/);
  assert.match(readRel("hooks/useTriageEngine.js"), /if \(!user\) return \[\];/);
  assert.match(readRel("hooks/useTriageEngine.js"), /if \(!user\.isReadOnly && \(user\.isAdmin \|\| user\.role === "Admin"\)\)/);
  assert.match(readRel("components/SalariesView.jsx"), /reqSeq === fetchSalariesSeqRef\.current/);
  assert.match(readRel("pages/triage.jsx"), /useEffect\(/);
});

test("FE-M-M1..M8 & FE-M-L1..L5: Wave 5 PMA Modals & Triage contracts hold", () => {
  const intView = readRel("components/IntegrationsView.jsx");
  assert.match(intView, /urlParams\.delete\("masterSheetId"\)/);
  assert.match(intView, /const accTool = getAccountingToolType\(client\.accountingTool, client\.integrations\)/);
  assert.match(intView, /const isSpreadsheetSource = isGoogle \|\| isExcel;/);

  const createBudget = readRel("components/setup/CreateBudgetModal.jsx");
  assert.doesNotMatch(createBudget, /Edit any cell before saving/);

  const outDetail = readRel("components/OutgoingsDetailModal.jsx");
  assert.match(outDetail, /sanitizeSpreadsheetTerms/);

  const revCheck = readRel("components/RevenueCheckTab.jsx");
  assert.match(revCheck, /setNotesEdits\(\{\}\)/);
  assert.match(revCheck, /setError\(err\.message \|\| "Failed to save note"\)/);

  const pmaJobHostDetail = readRel("components/jobs/PmaJobModalHost.jsx");
  assert.match(pmaJobHostDetail, /if \(isReadOnly\) return;/);
  assert.match(pmaJobHostDetail, /sanitizeSpreadsheetTerms/);

  const invEdit = readRel("components/InvoicesEditModal.jsx");
  assert.match(invEdit, /update_invoice_slot save error/);
  assert.match(invEdit, /if \(!res\.ok \|\| !data\?\.success\)/);

  const dcEdit = readRel("components/DirectCostsEditModal.jsx");
  assert.match(dcEdit, /parseFloat\(stripCurrency\(slot\.amount\)\)/);

  const settings = readRel("components/SettingsView.jsx");
  assert.match(settings, /setDailyAlertsEmail\(prevVal\)/);

  const picker = readRel("components/OutgoingsContractorPickerModal.jsx");
  assert.match(picker, /prevClientIdRef/);
  assert.match(picker, /setReplacePrompt\(null\)/);
  assert.match(picker, /setShowNewVendorModal\(false\)/);

  const triageView = readRel("components/TriageAnalysisView.jsx");
  assert.doesNotMatch(triageView, /accounting\?\.\[11\]/);
  assert.match(triageView, /accounting\?\.\[6\]/);
  assert.match(triageView, /sanitizeSpreadsheetTerms\(acceptError\)/);

  for (const rel of [
    "components/RetainerSplitInvoiceModal.jsx",
    "components/RetainerAlertResolutionModal.jsx",
    "components/RetainerChangeSendDatesModal.jsx",
    "components/OutgoingsNewVendorModal.jsx",
    "components/jobs/PmaJobModalHost.jsx",
  ]) {
    const src = readRel(rel);
    assert.match(src, /sanitizeSpreadsheetTerms/, `${rel} must sanitize non-admin errors`);
  }
});
