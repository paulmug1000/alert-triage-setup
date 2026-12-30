import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const APP_ROOT = process.cwd().endsWith("pulse-management-system")
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");

const {
  PRECOMPUTED_KEY,
  buildScopedPrecomputedAlertsPayload,
  invalidatePrecomputedMemoryCache,
  invalidateFastHandledHashesMemoryCache,
} = await import("../../services/precomputedAlertsBootstrapService.js");
const { handleGetPrecomputed } = await import("../../services/triageShared.js");
const { replaceHandledAlertHashesCache } = await import("../../services/alertMemory.js");

function readRel(relPath) {
  return fs.readFileSync(path.join(APP_ROOT, relPath), "utf8");
}

function makeSeededPrecomputed() {
  return {
    computedAt: Date.now() - 5 * 60 * 1000,
    totalAlerts: 2,
    noActionCount: 1,
    alerts: [
      {
        clientName: "AlphaCo",
        type: "invoice",
        flagType: "invoiceDashboardDiscr",
        alertType: "invoiceDashboardDiscr",
        fingerprintHash: "fp_alpha_inv_1",
        summary: { invoiceNo: "#INV-101" },
        data: { flags: ["1"], accounting: ["", "", "", "", "", "INV-101"] },
      },
      {
        clientName: "BetaCo",
        type: "invoice",
        flagType: "invoiceDashboardDiscr",
        alertType: "invoiceDashboardDiscr",
        fingerprintHash: "fp_beta_inv_1",
        summary: { invoiceNo: "INV-201" },
        data: { flags: ["1"], accounting: ["", "", "", "", "", "INV-201"] },
      },
    ],
    noActionAlerts: [
      {
        clientName: "AlphaCo",
        flagType: "retainerInvoicesCreated",
        fingerprintHash: "fp_alpha_na_1",
        flagDetail: "Created retainer row on AlphaCo Confirmed tab",
      },
    ],
    proactiveAlerts: [
      {
        clientName: "AlphaCo",
        alertType: "revenue_mismatch",
        alertKey: "rev_alpha_1",
        fingerprintHash: "fp_alpha_pro_1",
        title: "Check Master sheet Confirmed tab",
        summary: "Variance on Client sheet",
        metadata: { endClientName: "Acme", jobName: "Build" },
      },
      {
        clientName: "AlphaCo",
        alertType: "salary_forecast_in_actual_month",
        alertKey: "sal_alpha_1",
        fingerprintHash: "fp_alpha_sal_1",
        title: "Salary forecast mismatch",
      },
      {
        clientName: "BetaCo",
        alertType: "revenue_mismatch",
        alertKey: "rev_beta_1",
        fingerprintHash: "fp_beta_pro_1",
        title: "Beta variance",
      },
    ],
    clientsWithFlags: [
      {
        clientId: "11111111-1111-4111-8111-111111111111",
        clientName: "AlphaCo",
        clientSheetId: "sheet-alpha-client",
        masterSheetId: "sheet-alpha-master",
        flags: { invoiceDashboardDiscr: true },
      },
      {
        clientId: "22222222-2222-4222-8222-222222222222",
        clientName: "BetaCo",
        clientSheetId: "sheet-beta-client",
        masterSheetId: "sheet-beta-master",
        flags: { invoiceDashboardDiscr: true },
      },
    ],
  };
}

test("Cat196.1: lightweight bootstrap, logger helpers, and alerts-bootstrap API route have zero heavy imports", () => {
  const heavyRe =
    /(?:from\s+["'`][^"'`]*(?:sheetsClient|workspaces|triageEngine|eomTools|systemHealthWatchdog)(?:\.js)?["'`]|from\s+["'`](?:googleapis|@googleapis\/[^"'`]+|google-auth-library)["'`])/;

  for (const rel of [
    "services/activityCacheHelpers.js",
    "services/alertFingerprint.js",
    "services/precomputedAlertHydrationService.js",
    "services/precomputedAlertsBootstrapService.js",
    "pages/api/pma/alerts-bootstrap.js",
  ]) {
    const src = readRel(rel);
    assert.equal(heavyRe.test(src), false, `${rel} must not statically import heavy Sheets/monolith modules`);
  }

  for (const loggerRel of ["services/pmaLogger.js", "services/pulseLogger.js"]) {
    const src = readRel(loggerRel);
    assert.equal(
      /from\s+["'`]\.\/activityService(?:\.js)?["'`]/.test(src),
      false,
      `${loggerRel} must import from activityCacheHelpers.js instead of activityService.js`
    );
  }
});

test("Cat196.2: sheetsClient uses modular @googleapis/* packages instead of umbrella googleapis", () => {
  const src = readRel("services/sheetsClient.js");
  assert.equal(/from\s+["']googleapis["']/.test(src), false);
  assert.match(src, /from\s+["']@googleapis\/sheets["']/);
  assert.match(src, /from\s+["']@googleapis\/drive["']/);
  assert.match(src, /from\s+["']@googleapis\/slides["']/);
  assert.match(src, /from\s+["']google-auth-library["']/);

  const pkg = JSON.parse(readRel("package.json"));
  assert.equal(pkg.dependencies?.googleapis, undefined, "package.json must remove umbrella googleapis");
  assert.ok(pkg.dependencies?.["@googleapis/sheets"]);
  assert.ok(pkg.dependencies?.["@googleapis/drive"]);
  assert.ok(pkg.dependencies?.["@googleapis/slides"]);
  assert.ok(pkg.dependencies?.["google-auth-library"]);
});

test("Cat196.3: buildScopedPrecomputedAlertsPayload (API & SSR modes) matches handleGetPrecomputed and enforces Rule 13/role scoping", async () => {
  const acId = "offline-ac-cat196";
  const { redis, rawSheets } = resetOfflineHarness({
    tables: {
      clients: [
        { id: "11111111-1111-4111-8111-111111111111", client_name: "AlphaCo", status: "live", metadata: {} },
        { id: "22222222-2222-4222-8222-222222222222", client_name: "BetaCo", status: "live", metadata: {} },
      ],
      client_setup_state: [],
      users: [
        { email: "admin@gothrive.uk", full_name: "Admin", role: "Admin", assigned_clients: ["*"], status: "Active" },
        { email: "cm@gothrive.uk", full_name: "CM", role: "ClientManager", assigned_clients: ["AlphaCo"], status: "Active" },
      ],
    },
  });
  invalidatePrecomputedMemoryCache();
  invalidateFastHandledHashesMemoryCache();

  await redis.set(PRECOMPUTED_KEY, JSON.stringify(makeSeededPrecomputed()));
  await replaceHandledAlertHashesCache(acId, {});

  const adminUser = {
    email: "admin@gothrive.uk",
    role: "Admin",
    isAdmin: true,
    isReadOnly: false,
    assignedClients: "*",
  };
  const cmUser = {
    email: "cm@gothrive.uk",
    role: "ClientManager",
    isAdmin: false,
    isReadOnly: false,
    assignedClients: ["AlphaCo"],
  };

  // Full API mode for Admin
  const apiAdmin = await buildScopedPrecomputedAlertsPayload({
    sessionUser: adminUser,
    automationCommanderSheetId: acId,
    persistSession: true,
    hydrateAlerts: false,
    allowSupabaseFallbacks: true,
  });

  // SSR mode for Admin (no session write, no DB fallback)
  const ssrAdmin = await buildScopedPrecomputedAlertsPayload({
    sessionUser: adminUser,
    automationCommanderSheetId: acId,
    persistSession: false,
    hydrateAlerts: false,
    allowSupabaseFallbacks: false,
  });

  assert.equal(apiAdmin.available, true);
  assert.equal(ssrAdmin.available, true);
  assert.equal(ssrAdmin.totalAlerts, apiAdmin.totalAlerts);
  assert.equal(ssrAdmin.noActionCount, apiAdmin.noActionCount);
  assert.deepEqual(
    ssrAdmin.clientsWithFlags.map((c) => ({ n: c.clientName, counts: c.alertCounts })),
    apiAdmin.clientsWithFlags.map((c) => ({ n: c.clientName, counts: c.alertCounts }))
  );
  assert.equal(ssrAdmin.sessionId, undefined, "SSR mode must not mint or persist a triage session");
  assert.equal(apiAdmin.proactiveAlerts.length, 3);
  assert.equal(ssrAdmin.proactiveAlerts.length, 3);

  // Non-admin ClientManager scoping + Rule 13 redaction
  const cmPayload = await buildScopedPrecomputedAlertsPayload({
    sessionUser: cmUser,
    automationCommanderSheetId: acId,
    persistSession: false,
    hydrateAlerts: false,
    allowSupabaseFallbacks: false,
  });

  assert.equal(cmPayload.totalAlerts, 1, "ClientManager should only see AlphaCo alerts");
  assert.deepEqual(cmPayload.clientsWithFlags.map((c) => c.clientName), ["AlphaCo"]);
  assert.equal(cmPayload.clientsWithFlags[0].clientSheetId, undefined);
  assert.equal(cmPayload.clientsWithFlags[0].masterSheetId, undefined);
  assert.ok(
    cmPayload.proactiveAlerts.every((a) => a.clientName === "AlphaCo"),
    "ClientManager must not see BetaCo proactive alerts"
  );
  assert.ok(
    cmPayload.proactiveAlerts.every((a) => !/\bMaster sheet\b|\bClient sheet\b/i.test(a.title || "")),
    "Non-admin proactive alert titles must be sanitized of internal sheet terms"
  );

  // Senior (Restricted) must not see salary-sensitive alerts
  const seniorUser = {
    email: "senior@gothrive.uk",
    role: "Senior (Restricted)",
    isAdmin: false,
    isSenior: true,
    isReadOnly: false,
    assignedClients: ["AlphaCo"],
  };
  const seniorPayload = await buildScopedPrecomputedAlertsPayload({
    sessionUser: seniorUser,
    automationCommanderSheetId: acId,
    persistSession: false,
    hydrateAlerts: false,
    allowSupabaseFallbacks: false,
  });
  assert.ok(
    seniorPayload.proactiveAlerts.every((a) => a.alertType !== "salary_forecast_in_actual_month"),
    "Senior (Restricted) must not see salary-sensitive alerts"
  );

  // handleGetPrecomputed decouples systemHealth by default
  const { req: reqDefault, res: resDefault } = createMockReqRes({
    method: "POST",
    sessionUser: adminUser,
    body: { action: "get_precomputed", automationCommanderSheetId: acId },
  });
  await handleGetPrecomputed(reqDefault, resDefault, rawSheets);
  assert.equal(resDefault.statusCode, 200);
  assert.equal(resDefault.body.available, true);
  assert.equal(resDefault.body.totalAlerts, 2);
  assert.equal(resDefault.body.systemHealth, undefined, "handleGetPrecomputed must not attach systemHealth by default");
});

test("Cat196.4: handleGetPrecomputed matches explicit includeSystemHealth=true contract for Admin", async () => {
  const acId = "offline-ac-cat196-health";
  const { redis, rawSheets } = resetOfflineHarness({
    tables: {
      clients: [
        { id: "11111111-1111-4111-8111-111111111111", client_name: "AlphaCo", status: "live", metadata: {} },
      ],
      client_setup_state: [],
      users: [
        { email: "admin@gothrive.uk", full_name: "Admin", role: "Admin", assigned_clients: ["*"], status: "Active" },
      ],
    },
  });
  invalidatePrecomputedMemoryCache();
  invalidateFastHandledHashesMemoryCache();
  await redis.set(PRECOMPUTED_KEY, JSON.stringify(makeSeededPrecomputed()));
  await replaceHandledAlertHashesCache(acId, {});

  const adminUser = {
    email: "admin@gothrive.uk",
    role: "Admin",
    isAdmin: true,
    isReadOnly: false,
    assignedClients: "*",
  };
  const { req, res } = createMockReqRes({
    method: "POST",
    sessionUser: adminUser,
    body: { action: "get_precomputed", automationCommanderSheetId: acId, includeSystemHealth: true },
  });
  await handleGetPrecomputed(req, res, rawSheets);
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.systemHealth && typeof res.body.systemHealth === "object");
});
