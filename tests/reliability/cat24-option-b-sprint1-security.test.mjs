import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const {
  formatGoogleSheetAccessError_,
  parseExternalNumericValue,
  SERVICE_ACCOUNT_EMAIL,
} = await import("../../services/externalSheetLinksService.js");
const { extractCanonicalGoogleSheetId_ } = await import("../../services/googleSheetService.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

test("API1-C1 + API1-H4: externalSheetLinksService redacts internal details for non-admins and enforces feature/SSRF guards", () => {
  const err403 = Object.assign(new Error("The caller does not have permission"), { status: 403 });
  const err404 = Object.assign(new Error("Requested entity was not found"), { status: 404 });
  const errGeneric = new Error(`Failed hitting sheet 1AbCdEfGhIjKlMnOpQrStUvWxYz for ${SERVICE_ACCOUNT_EMAIL}`);

  const nonAdmin403 = formatGoogleSheetAccessError_(err403, "1AbCdEfGhIjKlMnOpQrStUvWxYz", { isSysAdmin: false });
  const nonAdmin404 = formatGoogleSheetAccessError_(err404, "1AbCdEfGhIjKlMnOpQrStUvWxYz", { isSysAdmin: false });
  const nonAdminGen = formatGoogleSheetAccessError_(errGeneric, "1AbCdEfGhIjKlMnOpQrStUvWxYz", { isSysAdmin: false });

  for (const msg of [nonAdmin403, nonAdmin404, nonAdminGen]) {
    assert.ok(!msg.includes(SERVICE_ACCOUNT_EMAIL), `Non-admin error leaked SA email: ${msg}`);
    assert.ok(!msg.includes("1AbCdEfGhIjKlMnOpQrStUvWxYz"), `Non-admin error leaked sheet ID: ${msg}`);
  }

  const admin403 = formatGoogleSheetAccessError_(err403, "1AbCdEfGhIjKlMnOpQrStUvWxYz", { isSysAdmin: true });
  assert.ok(admin403.includes(SERVICE_ACCOUNT_EMAIL), "SysAdmin 403 message should retain SA email diagnostic");

  const nonNumRes = parseExternalNumericValue("SECRET_TEXT_XYZ", "SECRET_TEXT_XYZ");
  assert.equal(nonNumRes.ok, false);
  assert.ok(!nonNumRes.error.includes("SECRET_TEXT_XYZ"), "parseExternalNumericValue must not echo raw cell text");

  const svcSrc = readRel("services/externalSheetLinksService.js");
  assert.match(svcSrc, /import\s+\{\s*assertExternalCrmSpreadsheet\s*\}\s+from\s+"\.\/googleSheetService\.js"/);
  for (const fnName of ["inspectExternalGoogleSheet", "previewExternalSheetCell"]) {
    const fnIdx = svcSrc.indexOf(`export async function ${fnName}`);
    assert.ok(fnIdx >= 0, `Missing ${fnName}`);
    const slice = svcSrc.slice(fnIdx, fnIdx + 1200);
    assert.ok(slice.includes("assertExternalCrmSpreadsheet("), `${fnName} must enforce assertExternalCrmSpreadsheet`);
  }
  const linkFnIdx = svcSrc.indexOf("export async function linkJobFieldToExternalSheet");
  const linkSlice = svcSrc.slice(linkFnIdx, linkFnIdx + 3000);
  assert.ok(linkSlice.includes("previewExternalSheetCell("), "linkJobFieldToExternalSheet must delegate through previewExternalSheetCell");

  const apiSrc = readRel("pages/api/pma/external-sheet-link.js");
  const flagIdx = apiSrc.indexOf("isClientExternalSheetLinkingEnabled");
  const inspectIdx = apiSrc.indexOf("inspectExternalGoogleSheet(");
  const previewIdx = apiSrc.indexOf("previewExternalSheetCell(");
  assert.ok(flagIdx > 0 && inspectIdx > flagIdx && previewIdx > flagIdx, "Feature flag check must execute before inspect & preview");
});

test("API2-C1: extractCanonicalGoogleSheetId_ strictly validates Google Sheet URLs/IDs and inspect route rejects mismatches", () => {
  const validId = "1aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789";
  assert.equal(extractCanonicalGoogleSheetId_(`https://docs.google.com/spreadsheets/d/${validId}/edit#gid=0`), validId);
  assert.equal(extractCanonicalGoogleSheetId_(validId), validId);

  assert.equal(extractCanonicalGoogleSheetId_("https://evil.com/spreadsheets/d/12345678901234567890/edit"), null);
  assert.equal(extractCanonicalGoogleSheetId_("https://docs.google.com/spreadsheets/d/abc/../../etc"), null);
  assert.equal(extractCanonicalGoogleSheetId_("1234567890abcdef#gid=0"), null);
  assert.equal(extractCanonicalGoogleSheetId_("1234567890abcdef?foo=bar"), null);
  assert.equal(extractCanonicalGoogleSheetId_("too-short"), null);

  const inspectApi = readRel("pages/api/integrations/google-sheet/inspect.js");
  assert.ok(inspectApi.includes("extractCanonicalGoogleSheetId_"));
  assert.ok(inspectApi.includes("Google Sheet URL and Sheet ID do not match."));
  assert.ok(inspectApi.includes("sheetId: canonicalRequestedSheetId"));

  const gsSvc = readRel("services/googleSheetService.js");
  assert.ok(gsSvc.includes("encodeURIComponent(targetId)"));
  assert.ok(gsSvc.includes('redirect: "manual"'));
});

test("FE-W-C6: useOutgoings clears tenant state on client switch and avoids cross-tenant contractor merge or render-phase cache mutation", () => {
  const src = readRel("hooks/useOutgoings.js");
  assert.ok(src.includes("setOutgoingsInbox([])"), "Must clear outgoingsInbox on client switch");
  assert.ok(src.includes("setDirectCostsJobs(null)"), "Must clear directCostsJobs on client switch");
  assert.ok(src.includes("clientId: cid"), "Must stamp clientId on outgoingsData");
  assert.ok(!/prev\?\.contractors/.test(src), "Must never merge prev.contractors across tenants");
  const applyIdx = src.indexOf("applyGridData");
  const applySlice = src.slice(applyIdx, applyIdx + 2500);
  const setOutIdx = applySlice.indexOf("setOutgoingsData(");
  const setCacheIdx = applySlice.indexOf("setCachedClientData(");
  assert.ok(setCacheIdx !== -1 && setOutIdx !== -1 && setCacheIdx < setOutIdx, "setCachedClientData must run outside setOutgoingsData updater");
});

test("API1-H1 + API2-H3: outbound token/secret fetches use redirect: manual with explicit 3xx rejection", () => {
  const filesToCheck = [
    "pages/api/auth/oauth/google/callback.js",
    "pages/api/auth/oauth/microsoft/callback.js",
    "pages/api/integrations/test-source.js",
    "pages/api/integrations/excel/callback.js",
    "pages/api/integrations/google-sheet/callback.js",
    "services/googleSheetService.js",
    "services/pipedriveService.js",
    "services/hubspotService.js",
    "services/capsuleService.js",
    "services/clickupService.js",
    "services/closeService.js",
    "services/mondayService.js",
    "services/attioService.js",
    "services/zohoService.js",
    "services/notionService.js",
    "services/airtableService.js",
    "services/asanaService.js",
    "services/crmSourcePickerService.js",
  ];
  for (const rel of filesToCheck) {
    const src = readRel(rel);
    const fetchCount = (src.match(/await fetch\(/g) || []).length;
    const manualCount = (src.match(/redirect:\s*"manual"/g) || []).length;
    const redirectGuardCount = (src.match(/(status\s*>=\s*300\s*&&[\s\S]{0,40}status\s*<\s*400|!res\.ok)/g) || []).length;
    assert.ok(fetchCount > 0, `Expected fetch calls in ${rel}`);
    assert.ok(manualCount >= fetchCount, `${rel} has ${fetchCount} fetch calls but only ${manualCount} redirect: "manual"`);
    assert.ok(redirectGuardCount >= 1, `${rel} must fail closed on 3xx/!ok responses`);
  }
});

test("API1-H2 + API1-H3: expense-attachment checks canAccessPma and authService checkRateLimit awaits ensureRedisConnected", () => {
  const attSrc = readRel("pages/api/pma/expense-attachment.js");
  assert.ok(attSrc.includes("canAccessPma(sessionUser)"), "expense-attachment route must enforce canAccessPma");

  const authSrc = readRel("services/authService.js");
  const rlIdx = authSrc.indexOf("export async function checkRateLimit");
  const rlSlice = authSrc.slice(rlIdx, rlIdx + 800);
  const connIdx = rlSlice.indexOf("ensureRedisConnected");
  const incrIdx = rlSlice.indexOf("redisClient.incr");
  assert.ok(connIdx > 0 && incrIdx > connIdx, "checkRateLimit must await ensureRedisConnected before redisClient.incr");
});

test("API2-H1 + API2-H2: setup redaction clones before stripping and all 26 integration routes enforce non-admin-identical sheet binding", () => {
  const checklistSrc = readRel("pages/api/setup/checklist.js");
  const redactIdx = checklistSrc.indexOf("function redactNestedConfigForUser_");
  const sanitizeIdx = checklistSrc.indexOf("function sanitizeChecklistStateForUser");
  assert.ok(redactIdx !== -1 && redactIdx < sanitizeIdx, "redactNestedConfigForUser_ must be defined at module top level");
  assert.ok(checklistSrc.includes("azureTenantId") && checklistSrc.includes("availableTenants") && checklistSrc.includes("hasRealReconSheet"));

  const configSrc = readRel("pages/api/setup/config.js");
  assert.ok(configSrc.includes("Access denied to this client."));
  assert.ok(!configSrc.includes("delete data.accountingStatus.availableTenants; delete"), "config.js must clone before deleting");

  const integrationRoutes = [
    "pages/api/integrations/token.js",
    "pages/api/integrations/status.js",
    "pages/api/integrations/test-source.js",
    "pages/api/integrations/google-sheet/picker-token.js",
    "pages/api/integrations/google-sheet/link.js",
    "pages/api/integrations/excel/link.js",
    "pages/api/integrations/crm-sources.js",
    ...["xero", "quickbooks", "freeagent", "sage", "hubspot", "pipedrive", "monday", "clickup", "close", "capsule", "attio", "zoho", "notion", "airtable", "asana", "google-sheet", "excel"].flatMap((p) => [
      `pages/api/integrations/${p}/connect.js`,
      `pages/api/integrations/${p}/disconnect.js`,
    ]),
  ];
  assert.equal(integrationRoutes.length, 41);
  for (const rel of integrationRoutes) {
    const src = readRel(rel);
    assert.ok(!/!sessionUser\.isAdmin\s*&&[\s\S]{0,80}verifyUserAuthorizedForSheet/.test(src), `${rel} still bypasses verifyUserAuthorizedForSheet for admins`);
  }
  const xeroConnect = readRel("pages/api/integrations/xero/connect.js");
  const xeroDisconnect = readRel("pages/api/integrations/xero/disconnect.js");
  assert.ok(xeroConnect.includes("Central Xero advisor grant connection must not specify a client workspace ID."));
  assert.ok(xeroDisconnect.includes("Central Xero advisor grant disconnect must not specify a client workspace ID."));
});

test("API2-H4 + API2-H5 + API2-H6: callback verification, token IP throttling & unified 401, import pcs_ secret separation", () => {
  const excelCb = readRel("pages/api/integrations/excel/callback.js");
  assert.ok(excelCb.includes("Microsoft authentication verification failed."));

  const gsCb = readRel("pages/api/integrations/google-sheet/callback.js");
  assert.ok(gsCb.includes("Google authentication verification failed."));

  const qbCb = readRel("pages/api/integrations/quickbooks/callback.js");
  assert.ok(qbCb.includes("missing_realm_id"));

  const tokenApi = readRel("pages/api/integrations/token.js");
  assert.ok(tokenApi.includes('"int-token-ip"'));
  assert.ok(!/Unrecognized masterSheetId\./.test(tokenApi), "token.js must not leak Unrecognized masterSheetId on invalid credentials");

  const importApi = readRel("pages/api/integrations/import.js");
  assert.ok(importApi.includes('!fallbackSec.startsWith("pcs_")'));
  assert.ok(importApi.includes("Provided Xero credentials could not be verified"));
  assert.ok(importApi.includes("Provided QuickBooks credentials could not be verified"));
});

test("FE-M-H1 + FE-M-H2 + FE-M-H3: setup modals reset on close/switch, ExcelLinkModal scopes sessionStorage, MatchCrmPipeline redacts cleanly", () => {
  const modalPaths = [
    "components/setup/AccountingSettingsSuggestionModal.jsx",
    "components/setup/CrmMappingSuggestionModal.jsx",
    "components/setup/MatchCrmPipelineModal.jsx",
    "components/setup/Year0SetupModal.jsx",
    "components/setup/StarterPlModal.jsx",
    "components/setup/CreateBudgetModal.jsx",
    "components/setup/SelectBankAccountsModal.jsx",
    "components/setup/CashOpeningModal.jsx",
    "components/setup/InitialTaxPaymentsModal.jsx",
  ];
  for (const rel of modalPaths) {
    const src = readRel(rel);
    assert.ok(src.includes("isOpen") && /if\s*\(\s*!isOpen[\s\S]{0,40}return\s+null/.test(src), `${rel} should remain gated cleanly`);
    assert.ok(/useEffect\(\(\)\s*=>\s*\{[\s\S]{0,600}(!isOpen|setData\(null\)|setScanData\(null\)|setError|setFeedback)/.test(src), `${rel} must reset state on close/client switch`);
  }

  const excelModal = readRel("components/integrations/ExcelLinkModal.jsx");
  assert.ok(excelModal.includes("pulse_pending_excel_url:"));
  assert.ok(excelModal.includes('sessionStorage.removeItem("pulse_pending_excel_url")'));

  const matchApi = readRel("pages/api/setup/match-crm-pipeline.js");
  assert.ok(matchApi.includes("canPullFreshCrm"));
  assert.ok(!matchApi.includes("rowNum: undefined"));

  const matchModal = readRel("components/setup/MatchCrmPipelineModal.jsx");
  assert.ok(matchModal.includes("canPullFreshCrm"));
});
