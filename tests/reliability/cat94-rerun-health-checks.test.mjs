import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { SYSTEM_VERSION } = await import("../../config/version.js");
const triageHandler = (await import("../../pages/api/triage.js")).default;

const TEST_AC_ID = "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M";

test("Cat94.1: rerun_health_checks API action enforces Admin-only auth, rate limiting, and cron lock coordination", () => {
  const triageSrc = fs.readFileSync(path.join(rootDir, "pages/api/triage.js"), "utf8");

  const readOnlyMatch = triageSrc.match(/const READ_ONLY_ACTIONS = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(readOnlyMatch, "READ_ONLY_ACTIONS set should exist");
  assert.doesNotMatch(readOnlyMatch[1], /rerun_health_checks/);

  const publicMatch = triageSrc.match(/const PUBLIC_ACTIONS = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(publicMatch, "PUBLIC_ACTIONS set should exist");
  assert.doesNotMatch(publicMatch[1], /rerun_health_checks/);

  const fastMatch = triageSrc.match(/const FAST_NO_SHEETS_ACTIONS = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(fastMatch, "FAST_NO_SHEETS_ACTIONS set should exist");
  assert.match(fastMatch[1], /"rerun_health_checks"/);

  const adminMatch = triageSrc.match(/const ADMIN_ONLY_TRIAGE_ACTIONS = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(adminMatch, "ADMIN_ONLY_TRIAGE_ACTIONS set should exist");
  assert.match(adminMatch[1], /"rerun_health_checks"/);

  const handlerSliceMatch = triageSrc.match(/else if \(action === "rerun_health_checks"\)([\s\S]*?)(?=else if \(action ===)/);
  assert.ok(handlerSliceMatch, "rerun_health_checks handler block should exist");
  const block = handlerSliceMatch[1];
  assert.match(block, /checkRateLimit\("rerun-health-checks"/);
  assert.match(block, /pulse:cron:parity_monitor_inflight/);
  assert.match(block, /NX:\s*true/);
  assert.match(block, /dryRunEmail:\s*true/);
  assert.match(block, /persistState:\s*true/);
  assert.match(block, /persistTelemetry:\s*true/);
});

test("Cat94.2: /api/triage rerun_health_checks rejects unauthenticated, non-admin, and read-only callers", async () => {
  resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
  });

  // 1. Unauthenticated caller -> 401
  const { req: unauthReq, res: unauthRes } = createMockReqRes({
    method: "POST",
    body: { action: "rerun_health_checks", automationCommanderSheetId: TEST_AC_ID },
  });
  await triageHandler(unauthReq, unauthRes);
  assert.equal(unauthRes.statusCode, 401);

  // 2. Non-admin ClientManager caller -> 403
  const { req: cmReq, res: cmRes } = createMockReqRes({
    method: "POST",
    body: { action: "rerun_health_checks", automationCommanderSheetId: TEST_AC_ID },
    sessionUser: {
      email: "manager@pulsedashboard.co.uk",
      role: "ClientManager",
      isAdmin: false,
      assignedClients: "*",
    },
  });
  await triageHandler(cmReq, cmRes);
  assert.equal(cmRes.statusCode, 403);

  // 3. Read-only admin caller -> 403
  const { req: roReq, res: roRes } = createMockReqRes({
    method: "POST",
    body: { action: "rerun_health_checks", automationCommanderSheetId: TEST_AC_ID },
    sessionUser: {
      email: "admin@pulsedashboard.co.uk",
      role: "Admin",
      isAdmin: true,
      isReadOnly: true,
      assignedClients: "*",
    },
  });
  await triageHandler(roReq, roRes);
  assert.equal(roRes.statusCode, 403);
});

test("Cat94.3: HomeView, useTriageEngine, and pages/triage wire Re-run health checks in sentence case and bump SYSTEM_VERSION", () => {
  const homeSrc = fs.readFileSync(path.join(rootDir, "components/HomeView.jsx"), "utf8");
  const hookSrc = fs.readFileSync(path.join(rootDir, "hooks/useTriageEngine.js"), "utf8");
  const pageSrc = fs.readFileSync(path.join(rootDir, "pages/triage.jsx"), "utf8");

  assert.match(hookSrc, /action:\s*"rerun_health_checks"/);
  assert.match(hookSrc, /rerunHealthChecks/);
  assert.match(hookSrc, /rerunningHealthChecks/);
  assert.match(hookSrc, /if\s*\(!isAdminUser\s*\|\|\s*rerunningHealthChecksRef\.current\)\s*return\s*null;/);
  assert.match(hookSrc, /toast\.success\(data\.message,\s*\{\s*id:\s*"system-health-recheck"\s*\}\)/);
  assert.match(hookSrc, /toast\.error\([\s\S]*id:\s*"system-health-recheck"/);
  assert.doesNotMatch(hookSrc, /\bhealthCheckNotice\b/);

  assert.match(pageSrc, /onRerunHealthChecks=\{isAdmin \? triageEngine\.rerunHealthChecks : undefined\}/);
  assert.match(pageSrc, /rerunningHealthChecks=\{triageEngine\.rerunningHealthChecks\}/);
  assert.doesNotMatch(pageSrc, /\bhealthCheckNotice\b/);

  assert.match(homeSrc, /Re-run health checks/);
  assert.match(homeSrc, /Re-running checks\.\.\./);
  assert.match(homeSrc, /Re-check status/);
  assert.doesNotMatch(homeSrc, /Re-Run Health Checks/);

  assert.match(SYSTEM_VERSION, /^\d+\.\d{3}$/);
  assert.ok(parseFloat(SYSTEM_VERSION) >= 2.707, `Expected SYSTEM_VERSION >= 2.707, got ${SYSTEM_VERSION}`);
});
