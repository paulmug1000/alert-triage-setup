import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

function readRel(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function createMockLocalStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(String(k), String(v));
    },
    removeItem(k) {
      map.delete(String(k));
    },
    keys() {
      return [...map.keys()];
    },
    _map: map,
  };
}

test("Cat196.1: browser control-plane cache uses pulse_cached_ keys, scopes by admin email, deduplicates concurrent fetchAdminDirectory calls, and supports targeted invalidation", async () => {
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  const storage = createMockLocalStorage();
  globalThis.window = { localStorage: storage };

  let fetchCalls = 0;
  let lastBody = null;
  globalThis.fetch = async (url, opts) => {
    fetchCalls += 1;
    assert.equal(url, "/api/pma/control-plane");
    assert.equal(opts?.method, "POST");
    lastBody = JSON.parse(opts.body);
    await new Promise((r) => setTimeout(r, 15));
    return {
      ok: true,
      async json() {
        return {
          success: true,
          clients: [{ id: "c1", client_name: "Acme Ltd", status: "live" }],
          templates: { clientTemplateId: "tpl-1" },
          users: [{ email: "admin@pulse.test", role: "Admin", status: "Active" }],
          clientNames: ["Acme Ltd"],
          clientStatusMap: { "Acme Ltd": "live" },
        };
      },
    };
  };

  try {
    const cacheMod = await import("../../utils/pmaControlPlaneCache.js");
    cacheMod.invalidateAllControlPlaneBrowserCaches();

    // Concurrent calls for the same admin email coalesce into a single HTTP request
    const [r1, r2] = await Promise.all([
      cacheMod.fetchAdminDirectory({ userEmail: "Admin@Pulse.test" }),
      cacheMod.fetchAdminDirectory({ userEmail: "admin@pulse.test" }),
    ]);

    assert.equal(fetchCalls, 1, "Concurrent fetchAdminDirectory calls must deduplicate");
    assert.equal(lastBody.action, "get_admin_directory");
    assert.equal(r1.clients.length, 1);
    assert.equal(r2.users.length, 1);

    // Keys must use pulse_cached_ prefix so logout automatically wipes them
    const storedKeys = storage.keys();
    assert.ok(storedKeys.length === 2, `Expected 2 localStorage entries, got ${storedKeys.length}`);
    for (const k of storedKeys) {
      assert.ok(k.startsWith("pulse_cached_"), `Key "${k}" must start with pulse_cached_`);
    }

    // Scoped by admin email
    const ownClients = cacheMod.getCachedClientsRegistry("admin@pulse.test");
    const ownUsers = cacheMod.getCachedUsersDirectory("ADMIN@PULSE.TEST");
    assert.ok(ownClients?.isFresh);
    assert.equal(ownClients.data.clients[0].client_name, "Acme Ltd");
    assert.ok(ownUsers?.isFresh);
    assert.equal(ownUsers.data.users[0].email, "admin@pulse.test");

    assert.equal(cacheMod.getCachedClientsRegistry("other@pulse.test"), null);
    assert.equal(cacheMod.getCachedUsersDirectory("other@pulse.test"), null);

    // Targeted users invalidation notifies subscribers and keeps clients cache intact
    const events = [];
    const unsubscribe = cacheMod.subscribeControlPlaneCacheInvalidation((ev) => events.push(ev));
    cacheMod.invalidateUsersDirectoryBrowserCache({ notify: true });
    unsubscribe();

    assert.deepEqual(events, [{ scope: "users" }]);
    assert.equal(cacheMod.getCachedUsersDirectory("admin@pulse.test"), null);
    assert.ok(cacheMod.getCachedClientsRegistry("admin@pulse.test"), "Clients cache should remain intact");

    cacheMod.invalidateAllControlPlaneBrowserCaches();
  } finally {
    globalThis.window = prevWindow;
    globalThis.fetch = prevFetch;
  }
});

test("Cat196.2: control-plane API caches lean clients registry, combines directory fetch, avoids Sheets/getAllClients in list_users, and invalidates across services", () => {
  const cpSrc = readRel("pages/api/pma/control-plane.js");
  assert.match(cpSrc, /action === "get_admin_directory"/);
  assert.match(cpSrc, /REDIS_CLIENTS_REGISTRY_KEY/);
  assert.match(cpSrc, /CLIENT_REGISTRY_SELECT_COLS/);
  assert.match(cpSrc, /function stripClientRegistryRow_/);
  assert.match(cpSrc, /const \{ metadata: _meta, \.\.\.lean \} = normalized;/);
  assert.doesNotMatch(cpSrc, /\.from\("clients"\)\s*\.\s*select\("\*"\)/, "control-plane must use explicit column projection for clients registry");
  assert.doesNotMatch(cpSrc, /from "\.\.\/\.\.\/\.\.\/services\/workspaces\.js"/, "workspaces.js should be lazily imported only when needed");
  assert.doesNotMatch(cpSrc, /getAllClients\(/, "list_users and get_admin_directory must derive client lists from lean cached registry");

  const listUsersBlock = cpSrc.slice(cpSrc.indexOf('if (action === "list_users")'), cpSrc.indexOf('if (action === "save_user")'));
  assert.doesNotMatch(listUsersBlock, /loadSheetsClient_\(/, "list_users must not eagerly load Google Sheets client");
  assert.doesNotMatch(listUsersBlock, /getSheetsClient\(/, "list_users must not eagerly load Google Sheets client");

  const saveTplBlock = cpSrc.slice(cpSrc.indexOf('if (action === "save_provisioning_templates")'), cpSrc.indexOf('if (action === "rename_client")'));
  assert.match(saveTplBlock, /del2TierCache\(REDIS_CLIENTS_REGISTRY_KEY\)/);

  const cacheSvcSrc = readRel("services/cacheService.js");
  assert.match(cacheSvcSrc, /export const REDIS_CLIENTS_REGISTRY_KEY = "pma:control_plane:clients_registry"/);
  const invBlock = cacheSvcSrc.slice(
    cacheSvcSrc.indexOf("export async function invalidateAllClientsRedisKeys"),
    cacheSvcSrc.indexOf("export async function get2TierCache")
  );
  assert.match(invBlock, /memoryCache\.del\(REDIS_CLIENTS_REGISTRY_KEY\)/);
  assert.match(invBlock, /keys = \[REDIS_CLIENTS_REGISTRY_KEY\]/);

  const wsSrc = readRel("services/workspacesShared.js");
  const clearBlock = wsSrc.slice(
    wsSrc.indexOf("export function clearAllClientsMemoryCache"),
    wsSrc.indexOf("export let assignedExpensesTabVerified")
  );
  assert.match(clearBlock, /memoryCache\.del\("pma:control_plane:clients_registry"\)/);
});

test("Cat196.3: SettingsView renders Notifications below Alert system for admins while keeping it on the non-admin Notifications tab", () => {
  const settingsSrc = readRel("components/SettingsView.jsx");
  assert.match(settingsSrc, /\{!effectiveIsAdmin && notificationsSection\}/);

  const alertSysIdx = settingsSrc.indexOf("{/* Alert System */}");
  const notifBelowIdx = settingsSrc.indexOf("{notificationsSection}", settingsSrc.indexOf("{!settingsLoading && ("));
  const claudeUsageIdx = settingsSrc.indexOf("{/* Claude API Usage */}");
  assert.ok(alertSysIdx > 0, "Alert System marker must exist");
  assert.ok(notifBelowIdx > alertSysIdx, "Notifications section must render below Alert system for admins");
  assert.ok(claudeUsageIdx > notifBelowIdx, "Notifications section must render before Claude API usage");

  // Ensure ClientRegistryCard receives currentUserEmail and triage.jsx invalidates browser control-plane caches
  assert.match(settingsSrc, /<ClientRegistryCard\s+currentUserEmail=\{user\?\.email \|\| ""\}/);
  const triageSrc = readRel("pages/triage.jsx");
  assert.match(triageSrc, /invalidateAllControlPlaneBrowserCaches\(\)/);
});

test("Cat196.4: obsolete Triage diagnostic UI, API route, service export, and help entry are completely removed", () => {
  const files = [
    "components/SettingsView.jsx",
    "pages/api/triage.js",
    "services/triageEngine.js",
    "services/triageSweepService.js",
    "config/pmaHelpContent.js",
  ];
  for (const rel of files) {
    const src = readRel(rel);
    assert.doesNotMatch(src, /Triage diagnostic/i, `${rel} must not reference "Triage diagnostic"`);
    assert.doesNotMatch(src, /debug_compare_triage/, `${rel} must not reference "debug_compare_triage"`);
    assert.doesNotMatch(src, /handleDebugCompareTriage/, `${rel} must not reference "handleDebugCompareTriage"`);
    assert.doesNotMatch(src, /system\.triageDiagnostic/, `${rel} must not reference "system.triageDiagnostic"`);
  }
});

test("Cat196.5: ClientRegistryCard groups non-live clients into a collapsed-by-default section beneath the main live table", () => {
  const src = readRel("components/ClientRegistryCard.jsx");
  assert.match(src, /const \[showNonLive, setShowNonLive\] = useState\(false\);/);
  assert.match(src, /const savedStatus = String\(originalMap\[key\]\?\.status \|\| row\.status \|\| "live"\)/);
  assert.match(src, /const isNonLiveStatusFilter = statusFilter !== "all" && statusFilter !== "live";/);
  assert.match(src, /\(hasSearchQuery && liveRows\.length === 0 && nonLiveRows\.length > 0\)/);
  assert.match(src, /aria-expanded=\{isNonLiveExpanded\}/);
  assert.match(src, />Non-live clients</);

  const liveTableIdx = src.indexOf("renderClientsTable(\n              liveRows,");
  const nonLiveSectionIdx = src.indexOf(">Non-live clients<");
  assert.ok(liveTableIdx > 0, "Main live clients table render must exist");
  assert.ok(nonLiveSectionIdx > liveTableIdx, "Non-live clients section must sit beneath the main live table");
});
