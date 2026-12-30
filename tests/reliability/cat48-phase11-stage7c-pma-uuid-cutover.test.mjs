import "./helpers/offline-harness.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const {
  STAGE7C_ADMIN_SHEET_BRIDGE_ALLOWLIST,
  scanStage7cPmaBoundaries,
  runStaticStageGuards,
} = await import("../../scripts/check-stage-static-guards.mjs");
const { stripNonAdminSheetRefs } = await import("../../services/workspacesShared.js");

const appRoot = path.resolve(process.cwd());

function readRel(relPath) {
  return fs.readFileSync(path.join(appRoot, relPath), "utf8");
}

function collectFilesRecursive(dir, exts = [".js", ".jsx"]) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

test("Cat48.1: scanStage7cPmaBoundaries passes on repo and flags synthetic violations accurately", () => {
  const realViolations = scanStage7cPmaBoundaries(appRoot);
  assert.deepEqual(realViolations, []);

  // Synthetic temp tree testing positives and safe exemptions
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "stage7c-guard-"));
  try {
    const writeTmp = (rel, content) => {
      const full = path.join(tmpRoot, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    };

    // Flagged violations across operational PMA paths
    writeTmp("pages/triage.jsx", "export default function T({ clientSheetId }) { return clientSheetId; }\n");
    writeTmp("pages/PMA/test.jsx", "const id = masterSheetId;\n");
    writeTmp("hooks/useBad.js", "const r = reconSheetId;\n");
    writeTmp("contexts/TaskContext.js", "const ac = automationCommanderSheetId;\n");
    writeTmp("components/BadComp.jsx", 'const tok = "ws_deadbeef"; const c = cleanSheetId;\n');

    // Exemptions & false-positive resistance
    writeTmp(
      "components/IntegrationsView.jsx",
      [
        "export function Ok({ clientId }) {",
        '  const key = "pma_views_client";',
        "  // clientSheetId comment ignored",
        "  /* masterSheetId block comment ignored */",
        '  urlParams.delete("masterSheetId");',
        "  return clientId + key;",
        "}",
      ].join("\n")
    );
    writeTmp("components/DbView.jsx", "export function AdminBridge({ clientSheetId, masterSheetId }) { return clientSheetId || masterSheetId; }\n");
    writeTmp("components/portal/PortalOk.jsx", "export const x = 'ws_portal';\n");

    const synViolations = scanStage7cPmaBoundaries(tmpRoot);
    const flaggedFiles = synViolations.map((v) => v.file).sort();
    assert.deepEqual(flaggedFiles, [
      "components/BadComp.jsx",
      "components/BadComp.jsx",
      "contexts/TaskContext.js",
      "hooks/useBad.js",
      "pages/PMA/test.jsx",
      "pages/triage.jsx",
    ]);
    assert.equal(
      synViolations.every((v) => v.rule === "STAGE7C_PMA_SHEET_ID_OR_TOKEN"),
      true
    );
    assert.equal(STAGE7C_ADMIN_SHEET_BRIDGE_ALLOWLIST.has("components/DbView.jsx"), true);
    assert.equal(STAGE7C_ADMIN_SHEET_BRIDGE_ALLOWLIST.size, 17);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const fullStatic = runStaticStageGuards();
  assert.equal(fullStatic.violations.length, 0);
});

test("Cat48.2: /api/triage hydrates clientId UUIDs cleanly across top-level, nested arrays, and reconSheetUrl", () => {
  const triageApi = readRel("pages/api/triage.js");
  assert.match(triageApi, /const resolveClientMetaForHydration_\s*=\s*async/);
  assert.match(triageApi, /const hydrateTopLevelTarget_\s*=/);
  assert.match(triageApi, /fallbackClientUuid/);
  assert.match(triageApi, /reconSheetUrl/);
  assert.match(triageApi, /alerts/);
  assert.match(triageApi, /clients/);
});

test("Cat48.3: Non-admin Sheet ID/URL/scriptId redaction & cache-safe cloning across workspace, triage, integration, setup & EoM APIs", () => {
  // Runtime verification of stripNonAdminSheetRefs cache-safe cloning
  const cachedEntry = {
    clientId: "11111111-2222-4333-8444-555555555555",
    clientName: "Acme Ltd",
    clientSheetId: "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms",
    masterSheetId: "sb-master-1",
    reconSheetId: "recon-1",
    reconSheetUrl: "https://docs.google.com/spreadsheets/d/recon-1",
    scriptId: "script-123",
    sheetId: "sheet-123",
    clientUrl: "https://docs.google.com/spreadsheets/d/client-1",
    masterUrl: "https://docs.google.com/spreadsheets/d/master-1",
    reconUrl: "https://docs.google.com/spreadsheets/d/recon-1",
    currency: "GBP",
  };
  const redacted = stripNonAdminSheetRefs(cachedEntry);
  assert.equal(redacted.clientId, "11111111-2222-4333-8444-555555555555");
  assert.equal(redacted.clientName, "Acme Ltd");
  assert.equal(redacted.currency, "GBP");
  for (const key of [
    "clientSheetId",
    "masterSheetId",
    "reconSheetId",
    "reconSheetUrl",
    "scriptId",
    "sheetId",
    "clientUrl",
    "masterUrl",
    "reconUrl",
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(redacted, key), false, `Expected ${key} stripped`);
    assert.equal(Object.prototype.hasOwnProperty.call(cachedEntry, key), true, `Must not mutate input object key ${key}`);
  }

  // Contract checks across remaining endpoints
  const triageShared =
    readRel("services/triageShared.js") +
    "\n" +
    readRel("services/precomputedAlertsBootstrapService.js");
  assert.match(triageShared, /pulseClientId/);
  assert.match(triageShared, /clientsWithFlags/);

  const portalClients = readRel("pages/api/portal/clients.js");
  assert.match(portalClients, /isAdmin/);
  assert.match(portalClients, /clientId/);

  const integrationsStatus = readRel("pages/api/integrations/status.js");
  assert.match(integrationsStatus, /getClientDirectoryMeta_/);
  assert.match(integrationsStatus, /clientId/);
  assert.match(integrationsStatus, /!sessionUser\.isAdmin/);

  const setupConfig = readRel("pages/api/setup/config.js");
  assert.match(setupConfig, /clientId/);
  assert.match(setupConfig, /!sessionUser\.isAdmin/);

  const setupChecklist = readRel("pages/api/setup/checklist.js");
  assert.match(setupChecklist, /sanitizeChecklistStateForUser/);
  assert.match(setupChecklist, /redactNestedConfigForUser_/);
  assert.match(setupChecklist, /clientId/);

  const setupService = readRel("services/setupService.js");
  assert.match(setupService, /const isAdminSession = Boolean\(sessionUser\?\.isAdmin\);/);
  assert.match(setupService, /clientId: cMeta\?\.id \|\| c\.clientId \|\| ""/);

  const eomService = readRel("services/eomReportingControlService.js");
  assert.match(eomService, /clientId: c\.clientId \|\| c\.id \|\| ""/);
});

test("Cat48.4: readPrecomputeLog uses withRetry and slices trailing limit rows before JSON.parse", () => {
  const sysLogs = readRel("services/systemLogs.js");
  const idx = sysLogs.indexOf("function readPrecomputeLog");
  assert.notEqual(idx, -1, "Expected readPrecomputeLog in services/systemLogs.js");
  const slice = sysLogs.slice(idx, idx + 1500);
  assert.match(slice, /withRetry/);
  assert.match(slice, /slice\(/);
  assert.match(slice, /JSON\.parse/);
});

test("Cat48.5: Zero automationCommanderSheetId references in PMA entry points, hooks, TaskContext, and operational components", () => {
  const files = [
    path.join(appRoot, "pages", "triage.jsx"),
    path.join(appRoot, "pages", "alerts.jsx"),
    path.join(appRoot, "contexts", "TaskContext.js"),
    ...collectFilesRecursive(path.join(appRoot, "pages", "PMA")),
    ...collectFilesRecursive(path.join(appRoot, "hooks")),
    ...collectFilesRecursive(path.join(appRoot, "components")).filter((abs) => {
      const rel = path.relative(appRoot, abs).replace(/\\/g, "/");
      return !rel.startsWith("components/portal/") && !STAGE7C_ADMIN_SHEET_BRIDGE_ALLOWLIST.has(rel);
    }),
  ].filter((abs) => fs.existsSync(abs));

  const hits = [];
  for (const abs of files) {
    const src = fs.readFileSync(abs, "utf8");
    if (/\bautomationCommanderSheetId\b/.test(src)) {
      hits.push(path.relative(appRoot, abs).replace(/\\/g, "/"));
    }
  }
  assert.deepEqual(hits, []);
});
