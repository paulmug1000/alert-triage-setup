import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { memoryCache, REDIS_CLIENTS_REGISTRY_KEY } = await import("../../services/cacheService.js");
const { redisClient } = await import("../../services/redisClient.js");
const {
  INTEGRATIONS_STATUS_CACHE_KEY,
  invalidateIntegrationsCache,
} = await import("../../services/vaultService.js");
const { invalidateClientSettingsCaches_ } = await import("../../services/clientSettingsService.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function readRepo(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

test("Cat257.1: invalidateClientSettingsCaches_ deletes integrations status cache in Redis + memoryCache and updates pulse:setup with crmDrives + updatedAt", async () => {
  resetOfflineHarness();
  memoryCache.clear();

  const defaultAc = process.env.AUTOMATION_COMMANDER_SHEET_ID || "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M";
  const allClientsKey = `pulse:all_clients:${defaultAc}`;
  const setupKey = "pulse:setup:apptest";
  const savedAt = "2026-12-29T12:55:00.000Z";

  const staleIntegrations = {
    allClients: [{ clientName: "APPTEST", accountingTool: "Xero", crmTool: "Google Sheet", crmDrives: "Pipeline" }],
    sharedXero: null,
  };
  await redisClient.set(INTEGRATIONS_STATUS_CACHE_KEY, JSON.stringify(staleIntegrations));
  memoryCache.set(INTEGRATIONS_STATUS_CACHE_KEY, staleIntegrations, 300);

  await redisClient.set(
    setupKey,
    JSON.stringify({
      clientName: "APPTEST",
      masterSheetId: "sb-master-apptest",
      accountingTool: "Xero",
      crmTool: "Google Sheet",
      crmDrives: "Pipeline",
      updatedAt: "2026-11-10T07:18:36.882Z",
    })
  );
  await redisClient.set(allClientsKey, JSON.stringify({ clientsArray: [{ clientName: "APPTEST", accountingTool: "Xero" }] }));
  await redisClient.set(REDIS_CLIENTS_REGISTRY_KEY, JSON.stringify([{ clientName: "APPTEST" }]));

  await invalidateClientSettingsCaches_({
    clientName: "APPTEST",
    clientId: "00000000-0000-4000-8000-000000000001",
    masterSheetId: "sb-master-apptest",
    clientSheetId: "sb-client-apptest",
    settings: {
      accounting: { toolInUse: "FreeAgent" },
      crm: { crmDrives: "PipeAndConf" },
    },
    savedAt,
  });

  assert.equal(await redisClient.get(INTEGRATIONS_STATUS_CACHE_KEY), null);
  assert.equal(memoryCache.get(INTEGRATIONS_STATUS_CACHE_KEY), null);
  assert.equal(await redisClient.get(allClientsKey), null);
  assert.equal(await redisClient.get(REDIS_CLIENTS_REGISTRY_KEY), null);

  const nextSetupRaw = await redisClient.get(setupKey);
  assert.ok(nextSetupRaw, "pulse:setup:apptest must remain populated with updated tools");
  const nextSetup = JSON.parse(nextSetupRaw);
  assert.equal(nextSetup.accountingTool, "FreeAgent");
  assert.equal(nextSetup.crmTool, "Google Sheet");
  assert.equal(nextSetup.crmDrives, "PipeAndConf");
  assert.equal(nextSetup.updatedAt, savedAt);
});

test("Cat257.2: invalidateIntegrationsCache clears L1 memoryCache and Redis even if Redis starts closed", async () => {
  resetOfflineHarness();
  memoryCache.clear();

  const cachedPayload = { allClients: [{ clientName: "APPTEST", accountingTool: "Xero" }], sharedXero: null };
  await redisClient.set(INTEGRATIONS_STATUS_CACHE_KEY, JSON.stringify(cachedPayload));
  memoryCache.set(INTEGRATIONS_STATUS_CACHE_KEY, cachedPayload, 300);

  // Case A: Redis stays closed -> L1 memoryCache must still be cleared
  const origIsOpen = redisClient.isOpen;
  const origIsReady = redisClient.isReady;
  const origConnect = redisClient.connect;
  const origRedisUrl = process.env.REDIS_URL;
  try {
    redisClient.isOpen = false;
    redisClient.isReady = false;
    delete process.env.REDIS_URL;
    await invalidateIntegrationsCache();
    assert.equal(memoryCache.get(INTEGRATIONS_STATUS_CACHE_KEY), null);

    // Case B: Redis starts closed and opens on ensureRedisConnected -> both L1 and Redis are cleared
    memoryCache.set(INTEGRATIONS_STATUS_CACHE_KEY, cachedPayload, 300);
    process.env.REDIS_URL = "redis://localhost:6379";
    redisClient.connect = async () => {
      redisClient.isOpen = true;
      redisClient.isReady = true;
      return redisClient;
    };
    await invalidateIntegrationsCache();
    assert.equal(memoryCache.get(INTEGRATIONS_STATUS_CACHE_KEY), null);
    assert.equal(await redisClient.get(INTEGRATIONS_STATUS_CACHE_KEY), null);
  } finally {
    redisClient.isOpen = origIsOpen;
    redisClient.isReady = origIsReady;
    redisClient.connect = origConnect;
    if (origRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = origRedisUrl;
  }
});

test("Cat257.3: API status route uses shared memoryCache, calls ensureRedisConnected, and guards fallbackConfig with sheetSyncedAt", () => {
  const statusSrc = readRepo("pages/api/integrations/status.js");
  assert.doesNotMatch(statusSrc, /_allIntegrationsStatusCache/);
  assert.match(statusSrc, /import\s+\{\s*memoryCache\s*\}\s+from\s+"\.\.\/\.\.\/\.\.\/services\/cacheService\.js"/);
  assert.match(statusSrc, /ensureRedisConnected\(500\)/);
  assert.match(statusSrc, /memoryCache\.del\(cacheKey\)/);
  assert.match(statusSrc, /memoryCache\.set\(cacheKey,\s*cachedData,\s*INTEGRATIONS_STATUS_L1_TTL_SECONDS\)/);
  assert.match(statusSrc, /!cfg\.updatedAt\s*&&\s*!cfg\.sheetSyncedAt\s*&&\s*c\.fallbackConfig\?\.accountingTool/);
  assert.match(statusSrc, /!cfg\.updatedAt\s*&&\s*!cfg\.sheetSyncedAt\s*&&\s*c\.fallbackConfig\?\.crmTool/);
  assert.match(statusSrc, /!cfg\.updatedAt\s*&&\s*!cfg\.sheetSyncedAt\s*&&\s*c\.fallbackConfig\?\.crmDrives/);
});

test("Cat257.4: tenant_key_info takes precedence over shadow copies, mirrors stay in sync, SSR supports FreeAgent/Sage, and PMA UI refreshes on save", () => {
  const settingsSrc = readRepo("services/clientSettingsService.js");
  assert.match(settingsSrc, /import\s+\{\s*invalidateIntegrationsCache\s*\}\s+from\s+"\.\/vaultService\.js"/);
  assert.match(settingsSrc, /async function mirrorIntegrationToolsToClientMetadataAndSetupState_/);
  assert.match(settingsSrc, /settings\.crm\?\.crmDrives[\s\S]{0,80}nextSetup\.crmDrives/);
  assert.match(settingsSrc, /invalidateIntegrationsCache\(\)/);
  assert.doesNotMatch(settingsSrc, /\.from\("clients"\)\.select\("\*"\)/);
  assert.doesNotMatch(settingsSrc, /\.from\("client_setup_state"\)\.select\("\*"\)/);

  const setupSrc = readRepo("services/setupService.js");
  assert.match(setupSrc, /let fellBackToMetadataOnly = false;/);
  assert.match(setupSrc, /const needsSheetSync = forceSheetSync \|\| fellBackToMetadataOnly \|\| !hasCachedTools;/);
  assert.match(setupSrc, /sheetSyncedAt:\s*config\?\.sheetSyncedAt \|\| null/);
  assert.match(setupSrc, /const loadedFromRedis = Boolean\(config\);/);
  assert.match(setupSrc, /await invalidateIntegrationsCache\(\);/);
  assert.match(setupSrc, /accountingTool:\s*tkiRow\?\.accounting_tool \|\| s\.accounting_tool \|\| cRow\?\.metadata\?\.accountingTool \|\| ""/);
  assert.match(setupSrc, /crmTool:\s*tkiRow\?\.crm_tool \|\| s\.crm_tool \|\| cRow\?\.metadata\?\.crmTool \|\| ""/);
  assert.match(setupSrc, /crmDrives !== undefined \? \{ crm_drives: crmDrives \} : \{\}/);

  const wsSrc = readRepo("services/workspacesShared.js");
  assert.match(wsSrc, /const accountingTool = ki\?\.accounting_tool \|\| c\.metadata\?\.accountingTool \|\| "None";/);
  assert.match(wsSrc, /const crmTool = ki\?\.crm_tool \|\| c\.metadata\?\.crmTool \|\| "None";/);
  assert.match(wsSrc, /const crmDrives = ki\?\.crm_drives \|\| c\.metadata\?\.crmDrives \|\| "NA";/);

  const ssrSrc = readRepo("services/ssrSession.js");
  assert.match(ssrSrc, /const accountingTool = ki\?\.accounting_tool \|\| c\.metadata\?\.accountingTool \|\| "None";/);
  assert.match(ssrSrc, /hasAccountingIntegration:\s*hasActiveAccountingIntegration\(accountingTool\)/);
  assert.match(ssrSrc, /c\.hasAccountingIntegration \?\? hasActiveAccountingIntegration\(accTool\)/);
  assert.doesNotMatch(ssrSrc, /\["xero",\s*"quickbooks",\s*"qb"\]/);

  const clientSettingsUi = readRepo("components/ClientSettingsView.jsx");
  assert.match(clientSettingsUi, /settingsToSave\?\.accounting \|\| settingsToSave\?\.crm \|\| settingsToSave\?\.customisation \|\| settingsToSave\?\.main[\s\S]{0,60}onClientsChanged\?\.\(\);/);

  const triageUi = readRepo("pages/triage.jsx");
  const matches = triageUi.match(/localStorage\.removeItem\("pulse_cached_integrations_data"\);[\s\S]{0,200}fetchIntegrationsStatus\(\);/g) || [];
  assert.equal(matches.length, 2, "Both SetupView and SettingsView onClientsChanged handlers must clear integrations localStorage and refetch");
});

test("Cat257.5: PortalJobsSurfaceSection forwards every PortalJobEditModal & PortalJobModalItemsSection ctx key, and SetupView gates Request tool connections on setupMode", () => {
  const jobsViewSrc = readRepo("components/portal/PortalJobsView.jsx");
  const surfaceSrc = readRepo("components/portal/jobs/PortalJobsSurfaceSection.jsx");
  const modalSrc = readRepo("components/portal/PortalJobEditModal.jsx");
  const itemsSrc = readRepo("components/portal/PortalJobModalItemsSection.jsx");

  const jobsCtxMatch = jobsViewSrc.match(/const jobsSurfaceCtx = \{([\s\S]*?)\};\s*return <PortalJobsSurfaceSection/);
  assert.ok(jobsCtxMatch, "Expected jobsSurfaceCtx object in PortalJobsView.jsx");
  const jobsCtxKeys = new Set(
    jobsCtxMatch[1]
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^[A-Za-z0-9_]+[,:]/.test(l))
      .map((l) => l.split(/[,:]/)[0].trim())
  );

  const modalPassMatch = surfaceSrc.match(/<PortalJobEditModal\s+ctx=\{\s*\{([\s\S]*?)\}\s*\}/);
  assert.ok(modalPassMatch, "Expected <PortalJobEditModal ctx={{ ... }} /> in PortalJobsSurfaceSection.jsx");
  const forwardsFullCtx = /\.\.\.ctx\b/.test(modalPassMatch[1]);
  const modalPassKeys = new Set(
    modalPassMatch[1]
      .split(",")
      .map((x) => x.split(":")[0].trim())
      .filter((k) => k && !k.startsWith("..."))
  );

  const extractDestructuredCtxKeys = (src) => {
    const m = src.match(/const\s*\{([\s\S]*?)\}\s*=\s*ctx;/);
    assert.ok(m, "Expected const { ... } = ctx; block");
    return m[1]
      .split(",")
      .map((x) => x.split("=")[0].split(":")[0].trim())
      .filter(Boolean);
  };

  for (const key of [
    ...extractDestructuredCtxKeys(modalSrc),
    ...extractDestructuredCtxKeys(itemsSrc),
  ]) {
    assert.ok(jobsCtxKeys.has(key), `PortalJobsView jobsSurfaceCtx must include "${key}"`);
    assert.ok(
      forwardsFullCtx || modalPassKeys.has(key),
      `PortalJobsSurfaceSection must forward "${key}" into PortalJobEditModal`
    );
  }

  for (const requiredKey of [
    "bookingOptions",
    "setBookingOptions",
    "deleteBookingCorrection",
    "setDeleteBookingCorrection",
    "invoiceNumberFormatting",
  ]) {
    assert.ok(
      modalPassKeys.has(requiredKey),
      `PortalJobsSurfaceSection should explicitly include "${requiredKey}" in PortalJobEditModal ctx`
    );
  }

  const setupSrc = readRepo("components/SetupView.jsx");
  assert.match(setupSrc, /if\s*\(!setupMode\s*&&\s*newVal\)/);
  assert.match(setupSrc, /const savedVal = Boolean\(data\.config\.requestConnections\);/);
  assert.match(setupSrc, /const requestConnDisabled = savingLifecycle \|\| !setupMode \|\| isAllOAuthConnected;/);
  assert.match(setupSrc, /disabled=\{requestConnDisabled(?:\s*\|\|\s*isReadOnly)?\}/);
  assert.match(setupSrc, /Enable setup mode first to request tool connections from client users\./);
});
