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

const {
  applyAlertRemovalToTriageData,
  buildScopedPrecomputedRemovalTargetIds_,
  buildClientScopedRemovalCheck_,
} = await import("../../services/alertState.js");
const {
  parseRecommendedActionCellUpdates_,
  isProtectedTriageJobCol_,
} = await import("../../services/relationalTriageService.js");
const {
  getHandledFingerprintHashes_,
} = await import("../../services/alertMemory.js");
const {
  normalizeDigestAppBaseUrl_,
  filterAlertMemoryRowsForDigestFallback,
} = await import("../../services/dailyAlertsNotifier.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

test("Cat73 Wave2: cross-tenant precomputed pruning strictly scopes by clientName and removes unscoped row collisions", () => {
  const alertA = {
    clientName: "Acme Co",
    sheetName: "InvComp",
    rowNumber: 12,
    flagType: "invoiceDashboardDiscr",
    fingerprintHash: "fp_acme_12",
  };
  const data = {
    alerts: [
      { ...alertA },
      {
        clientName: "Beta Ltd",
        sheetName: "InvComp",
        rowNumber: 12,
        flagType: "invoiceDashboardDiscr",
        fingerprintHash: "fp_beta_12",
      },
    ],
    proactiveAlerts: [
      { clientName: "Acme Co", rowIndex: 7, alertKey: "acme_pro_7", fingerprintHash: "fp_pro_a" },
      { clientName: "Beta Ltd", rowIndex: 7, alertKey: "beta_pro_7", fingerprintHash: "fp_pro_b" },
    ],
    noActionAlerts: [],
    clientsWithFlags: [
      { clientName: "Acme Co", alertCounts: { invoiceDashboardDiscr: 1 }, flags: { invoiceDashboardDiscr: true } },
      { clientName: "Beta Ltd", alertCounts: { invoiceDashboardDiscr: 1 }, flags: { invoiceDashboardDiscr: true } },
    ],
  };

  // Even if someone passes an unscoped legacy ID ("InvComp-12" or "7"), neither Acme nor Beta collides across tenants
  const unscopedAttempt = applyAlertRemovalToTriageData(data, ["InvComp-12", "7"], null);
  assert.equal(unscopedAttempt.removedCount, 0);
  assert.equal(data.alerts.length, 2);
  assert.equal(data.proactiveAlerts.length, 2);

  const scopedIds = buildScopedPrecomputedRemovalTargetIds_(alertA, ["fp_acme_12"]);
  const canRemove = buildClientScopedRemovalCheck_({ isSystemAuthorized: true }, null, [alertA.clientName]);
  assert.equal(canRemove("Acme Co"), true);
  assert.equal(canRemove("Beta Ltd"), false);

  const scopedRes = applyAlertRemovalToTriageData(data, scopedIds, canRemove);
  assert.equal(scopedRes.removedCount, 1);
  assert.deepEqual(
    data.alerts.map((a) => a.clientName),
    ["Beta Ltd"]
  );
  assert.equal(data.proactiveAlerts.length, 2);
});

test("Cat73 Wave2: hardened parseRecommendedActionCellUpdates_ handles quoted values with commas and cell-like substrings", () => {
  const updates = parseRecommendedActionCellUpdates_([
    'Write "PO to B12, Ltd" to A5, Write "" to AQ5 (clear), write Sent to AT5 (invoice 1 status)',
    "write 1500.00 to AP5",
    "write foo to B12 bar to C3",
  ]);
  assert.deepEqual(updates, [
    { cell: "A5", value: "PO to B12, Ltd" },
    { cell: "AQ5", value: "" },
    { cell: "AT5", value: "Sent" },
    { cell: "AP5", value: "1500.00" },
  ]);
});

test("Cat73 Wave2: JobCosting Pipeline % Likelihood protects col AN and analyzer targets col J", () => {
  assert.equal(isProtectedTriageJobCol_("AN", "Pipeline", true), true);
  assert.equal(isProtectedTriageJobCol_("J", "Pipeline", true), false);
  assert.equal(isProtectedTriageJobCol_("AN", "Pipeline", false), false);

  const analyzerSrc = fs.readFileSync(path.join(REPO_ROOT, "services/triageAnalyzerService.js"), "utf8");
  assert.match(analyzerSrc, /name:\s*"% Likelihood"[^}]*col:\s*"J"/);
  assert.doesNotMatch(analyzerSrc, /isJobCostingTab[\s\S]{0,600}name:\s*"% Likelihood"[^}]*col:\s*"AN"/);
});

test("Cat73 Wave2: task_resolved included in AlertMemory handled hashes and preserved cleanly in sweeps", () => {
  const handled = getHandledFingerprintHashes_([
    { fingerprintHash: "fp_done", status: "task_resolved" },
    { fingerprintHash: "fp_open", status: "cached" },
  ]);
  assert.equal(handled.has("fp_done"), true);
  assert.equal(handled.has("fp_open"), false);

  const sweepSrc = fs.readFileSync(path.join(REPO_ROOT, "services/triageSweepService.js"), "utf8");
  assert.match(sweepSrc, /from\s+"\.\/systemConfig\.js"/);
  assert.doesNotMatch(sweepSrc, /async function readSweepSchedule_/);
  assert.doesNotMatch(sweepSrc, /async function markCategoryChecked_/);
  assert.match(sweepSrc, /Preserve manually resolved task status[\s\S]{0,400}status:\s*"task_resolved"/);
});

test("Cat73 Wave2: dailyAlertsNotifier URL normalization & Redis-miss filtering parity", () => {
  assert.equal(normalizeDigestAppBaseUrl_(undefined), "https://app.pulsedashboard.co.uk");
  assert.equal(normalizeDigestAppBaseUrl_("https://app.pulsedashboard.co.uk/pma/"), "https://app.pulsedashboard.co.uk");
  assert.equal(normalizeDigestAppBaseUrl_("https://app.pulsedashboard.co.uk/pma"), "https://app.pulsedashboard.co.uk");
  assert.equal(normalizeDigestAppBaseUrl_("javascript:alert(1)"), "https://app.pulsedashboard.co.uk");

  const rows = [
    { clientName: "Setup Co", alertType: "invoiceDashboardDiscr", category: "discrepancy", status: "cached", cachedOptionsJSON: "[{}]" },
    { clientName: "Live Co", alertType: "invoiceDashboardDiscr", category: "discrepancy", status: "cached", cachedOptionsJSON: "" },
    {
      clientName: "Live Co",
      alertType: "expenseUnreconGaps",
      category: "info",
      status: "cached",
      alertSummary: "Manual Gap: £50",
    },
    {
      clientName: "Live Co",
      alertType: "uninvoiced_new_job",
      category: "proactive",
      status: "cached",
      alertSummary: "Job X uninvoiced new",
      dataSnapshot: JSON.stringify({ stableJobKey: "job-1" }),
    },
    {
      clientName: "Live Co",
      alertType: "uninvoiced_revenue",
      category: "proactive",
      status: "cached",
      alertSummary: "Job X uninvoiced revenue",
      dataSnapshot: JSON.stringify({ stableJobKey: "job-1", isAdminOnly: true }),
    },
  ];
  const filtered = filterAlertMemoryRowsForDigestFallback(rows, new Set(["setup co"]));
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].alertType, "uninvoiced_revenue");
  assert.equal(filtered[0].isAdminOnly, true);
});

test("Cat73 Wave2: static structural contracts (no 409 fallthrough, TriageAnalysisView write filter & info decision, TasksView retired, singular data.alert scrub)", () => {
  const actionsSrc = fs.readFileSync(path.join(REPO_ROOT, "services/triageActionsService.js"), "utf8");
  assert.doesNotMatch(actionsSrc, /if \(directErr\?\.statusCode === 409\) return \{ handled: false \}/);
  assert.match(actionsSrc, /directDelUpd\.unassignedInvoices/);

  const triageApiSrc = fs.readFileSync(path.join(REPO_ROOT, "pages/api/triage.js"), "utf8");
  assert.match(triageApiSrc, /if \(data\.alert && typeof data\.alert === "object"\)/);

  assert.equal(fs.existsSync(path.join(REPO_ROOT, "components/TasksView.jsx")), false);

  const triageAnalysisSrc = fs.readFileSync(path.join(REPO_ROOT, "components/TriageAnalysisView.jsx"), "utf8");
  assert.match(triageAnalysisSrc, /blank all cells/);
  assert.match(triageAnalysisSrc, /const scopedInfoId =[\s\S]{0,2500}record_decision/);

  const alertStateSrc = fs.readFileSync(path.join(REPO_ROOT, "services/alertState.js"), "utf8");
  assert.match(alertStateSrc, /const useSupaEndDate =/);
});
