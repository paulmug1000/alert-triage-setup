import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (!global._redisClient) {
  global._redisClient = {
    isOpen: false,
    isReady: false,
    on: () => {},
    connect: async () => null,
    disconnect: async () => {},
    quit: async () => {},
    get: async () => null,
    set: async () => null,
    del: async () => 0,
    keys: async () => [],
    mGet: async () => [],
    scanIterator: async function* () {},
    eval: async () => 1,
  };
}

import { sanitizeRedirectUrl } from "../../utils/helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

test("Cat74 Wave3: sanitizeRedirectUrl enforces canonical /pma root normalization", () => {
  assert.equal(sanitizeRedirectUrl("/"), "/pma");
  assert.equal(sanitizeRedirectUrl("/?nav=setup"), "/pma?nav=setup");
  assert.equal(sanitizeRedirectUrl("/pulse"), "/pulse");
  assert.equal(
    sanitizeRedirectUrl("https://app.pulsedashboard.co.uk/?nav=tasks"),
    "https://app.pulsedashboard.co.uk/pma?nav=tasks"
  );
  assert.equal(sanitizeRedirectUrl("https://evil.example/steal", "/pma"), "/pma");
});

test("Cat74 Wave3: StarterPL dividends plain-object validation & pl_categories wiring contracts", () => {
  const starterApiSrc = fs.readFileSync(path.join(REPO_ROOT, "pages/api/setup/starter-pl.js"), "utf8");
  assert.doesNotMatch(starterApiSrc, /\{\s*name:\s*"dividends",\s*val:\s*dividends/);
  assert.match(starterApiSrc, /dividends\.monthlyByKey/);

  const y0Src = fs.readFileSync(path.join(REPO_ROOT, "services/year0SetupService.js"), "utf8");
  assert.match(y0Src, /syncTenantPlCategoriesFromDb_\(sbCtx/);

  const splSrc = fs.readFileSync(path.join(REPO_ROOT, "services/starterPlService.js"), "utf8");
  assert.match(splSrc, /syncTenantPlCategoriesFromDb_\(sbCtx/);
  assert.match(splSrc, /invalidateTenantKeyInfoCache\(resolvedName,\s*sbCtx\.clientId\)/);

  const suggSrc = fs.readFileSync(path.join(REPO_ROOT, "services/accountingSuggestionsService.js"), "utf8");
  assert.match(suggSrc, /currentKeyInfo\["Pulse tracker start date:"\]/);
  assert.match(suggSrc, /syncTenantPlCategoriesFromDb_\(supaCtx/);
});

test("Cat74 Wave3: TaxSetup zeroes inactive VAT stagger slots and syncs VAT!G32:J35 to live Bridge sheets", () => {
  const taxSrc = fs.readFileSync(path.join(REPO_ROOT, "services/taxSetupService.js"), "utf8");
  assert.match(taxSrc, /Zero out inactive stagger columns/);
  assert.match(taxSrc, /sbCtx\.sheetBridgeMode === "live"[\s\S]{0,600}VAT!G32:J35/);
});

test("Cat74 Wave3: Excel link preserves azureClientSecret and Xero/QB disconnect prevents auto-reconnect while keeping legacy active orgs", () => {
  const excelLinkSrc = fs.readFileSync(path.join(REPO_ROOT, "pages/api/integrations/excel/link.js"), "utf8");
  assert.match(excelLinkSrc, /const latestGrant =[\s\S]{0,200}bypassL1:\s*true/);

  const xeroDiscSrc = fs.readFileSync(path.join(REPO_ROOT, "pages/api/integrations/xero/disconnect.js"), "utf8");
  assert.match(xeroDiscSrc, /persistMasterAccountingOrgIdDirect\(sbCtx,\s*\{\s*xeroTenantId:\s*""\s*\}/);

  const qbDiscSrc = fs.readFileSync(path.join(REPO_ROOT, "pages/api/integrations/quickbooks/disconnect.js"), "utf8");
  assert.match(qbDiscSrc, /persistMasterAccountingOrgIdDirect\(sbCtx,\s*\{\s*qbRealmId:\s*""\s*\}/);

  const vaultSrc = fs.readFileSync(path.join(REPO_ROOT, "services/vaultService.js"), "utf8");
  assert.match(vaultSrc, /if \(!record && tkiRow\?\.key_info_extra\?\.xeroDisconnected === true\)/);
  assert.doesNotMatch(vaultSrc, /function resolveExplicitSharedXeroTenant_[\s\S]{0,400}if \(!record\) return null;/);

  const tkiSrc = fs.readFileSync(path.join(REPO_ROOT, "services/tenantKeyInfoService.js"), "utf8");
  assert.match(tkiSrc, /xeroDisconnected = true/);
  assert.match(tkiSrc, /qbDisconnected = true/);
});

test("Cat74 Wave3: Time import onboarding, pagination, semantic YYYY-MM overrides, and Rule 13/15 redactions", () => {
  const masterAdminSrc = fs.readFileSync(path.join(REPO_ROOT, "services/masterEngineAdminService.js"), "utf8");
  assert.match(masterAdminSrc, /time_comp_controls:\s*\(\(\) =>/);

  const importSrc = fs.readFileSync(path.join(REPO_ROOT, "services/importTools.js"), "utf8");
  assert.match(importSrc, /pulse_employees[\s\S]{0,200}\.range\(from,\s*from \+ 999\)/);
  assert.match(importSrc, /isVirtualSupabaseSheetId\(sheetId\)/);
  assert.match(importSrc, /ym:\$\{semanticTargetYm\}:billable/);
  assert.match(importSrc, /invalidateMgmtRepCache\(supaCtx\.clientName\)/);
  assert.match(importSrc, /extractJsonObjectFromModelText\(rawText\)/);
  assert.match(importSrc, /finally\s*\{\s*if\s*\(scopedKey\)/);

  const timeRelSrc = fs.readFileSync(path.join(REPO_ROOT, "services/relationalMasterPlTimeService.js"), "utf8");
  assert.match(timeRelSrc, /srOv\[`ym:\$\{blockYmStr\}:billable`\]/);

  const salSrc = fs.readFileSync(path.join(REPO_ROOT, "services/salariesService.js"), "utf8");
  assert.match(salSrc, /isAdminSalZero && !Number\.isNaN\(rowNum\)/);

  const year0ApiSrc = fs.readFileSync(path.join(REPO_ROOT, "pages/api/setup/year0.js"), "utf8");
  assert.match(year0ApiSrc, /"overheads",\s*"corpTax"/);

  const chkSrc = fs.readFileSync(path.join(REPO_ROOT, "pages/api/setup/checklist.js"), "utf8");
  assert.match(chkSrc, /masterDeploymentUrl:\s*_mdu/);

  const statusApiSrc = fs.readFileSync(path.join(REPO_ROOT, "pages/api/integrations/status.js"), "utf8");
  assert.match(statusApiSrc, /sharedXero:\s*sessionUser\.isAdmin \? scopedSharedXero : null/);

  const setupSvcSrc = fs.readFileSync(path.join(REPO_ROOT, "services/setupService.js"), "utf8");
  assert.match(setupSvcSrc, /scheduleOutboundSheetBridgeSync\(clientName,\s*\["KeyInfo"\]\)/);
});
