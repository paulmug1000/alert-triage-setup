import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import {
  ACTIONABLE_ALERT_TYPE_ORDER,
  INFO_ALERT_TYPE_ORDER,
  PROACTIVE_ALERT_TYPE_ORDER,
  compareAlertTypesByOrder,
  compareAlertsDeterministically,
  groupAlertsDeterministically,
  getProactiveAlertBulkKey,
} from "../../utils/helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..", "..");

function makeBeyondBlueprintAlerts() {
  // Exact hash-interleaved order reproduced from Redis triage_precomputed for Beyond the Blueprint
  return [
    {
      alertType: "direct_costs_mismatch",
      rowIndex: null,
      fingerprintHash: "2e109ea9c863e153",
      alertKey: "direct_costs_mismatch|Beyond the Blueprint|Transform UK|Way forward planning with Exec|Confirmed|budget:20021.25|exp:26271.25",
      metadata: { endClientName: "Transform UK", jobName: "Way forward planning with Exec" },
    },
    {
      alertType: "unreceived_expenses",
      rowIndex: null,
      fingerprintHash: "3598db52fb71fa64",
      alertKey: "unreceived_expenses|Beyond the Blueprint|Channel 4 Television|channel 4 television|exec session facilitation|code:d71d7779-37fb-48b2-8661-22d821c697b7|unrec:540.91|budget:5790.91|ph:1",
      metadata: { endClientName: "Channel 4 Television", jobName: "Exec session facilitation", projectCode: "d71d7779-37fb-48b2-8661-22d821c697b7" },
    },
    {
      alertType: "uninvoiced_revenue",
      rowIndex: null,
      fingerprintHash: "49bb6435234f7f45",
      alertKey: "uninvoiced_revenue|Beyond the Blueprint|Transform UK|transform uk|ben 121 coaching|code:435219f3-b07c-47ae-9a0a-6a9bd8e95f4b|uninv:2916.33|rev:5833.00|drafts:0",
      metadata: { endClientName: "Transform UK", jobName: "Ben 121 coaching", projectCode: "435219f3-b07c-47ae-9a0a-6a9bd8e95f4b" },
    },
    {
      alertType: "direct_costs_mismatch",
      rowIndex: null,
      fingerprintHash: "4e35dffb8887dd89",
      alertKey: "direct_costs_mismatch|Beyond the Blueprint|UK Agri-tech Centre Limited|Sprint 2 - Oct/Nov (Strategic dialogue with Exec + broader team)|Confirmed|budget:54527.47|exp:64077.47",
      metadata: { endClientName: "UK Agri-tech Centre Limited", jobName: "Sprint 2 - Oct/Nov (Strategic dialogue with Exec + broader team)" },
    },
    {
      alertType: "direct_costs_mismatch",
      rowIndex: null,
      fingerprintHash: "55b5af16f28a38f2",
      alertKey: "direct_costs_mismatch|Beyond the Blueprint|HAB Law|Phase 1 - Diagnostic only|Confirmed|105a91a8-290e-464d-860a-d1a3d5fc82af|budget:11104.75|exp:23398.75",
      metadata: { endClientName: "HAB Law", jobName: "Phase 1 - Diagnostic only" },
    },
    {
      alertType: "unreceived_expenses",
      rowIndex: null,
      fingerprintHash: "914de9c387478d3c",
      alertKey: "unreceived_expenses|Beyond the Blueprint|Transform UK|transform uk|ben 121 coaching|code:435219f3-b07c-47ae-9a0a-6a9bd8e95f4b|unrec:745.04|budget:4825.48|ph:1",
      metadata: { endClientName: "Transform UK", jobName: "Ben 121 coaching", projectCode: "435219f3-b07c-47ae-9a0a-6a9bd8e95f4b" },
    },
    {
      alertType: "direct_costs_mismatch",
      rowIndex: null,
      fingerprintHash: "a900ca84f35f5eec",
      alertKey: "direct_costs_mismatch|Beyond the Blueprint|UK Agri-tech Centre Limited|Initial Phase|Confirmed|budget:14526.00|exp:24750.00",
      metadata: { endClientName: "UK Agri-tech Centre Limited", jobName: "Initial Phase" },
    },
    {
      alertType: "direct_costs_mismatch",
      rowIndex: null,
      fingerprintHash: "bcfc18a2150d2e92",
      alertKey: "direct_costs_mismatch|Beyond the Blueprint|Transform UK|Domains Team Coaching|Confirmed|03b8fb6c-b159-4eac-be5e-3ce14a41f39d|budget:12068.75|exp:18068.76",
      metadata: { endClientName: "Transform UK", jobName: "Domains Team Coaching" },
    },
    {
      alertType: "direct_costs_mismatch",
      rowIndex: null,
      fingerprintHash: "ffb35f0556b327d2",
      alertKey: "direct_costs_mismatch|Beyond the Blueprint|Transform UK|Jane Barrett Coaching (Q1 2026)|Confirmed|budget:1989.27|exp:2642.18",
      metadata: { endClientName: "Transform UK", jobName: "Jane Barrett Coaching (Q1 2026)" },
    },
  ];
}

function flattenGroupedKeys(grouped) {
  return Object.entries(grouped).map(([type, items]) => ({
    type,
    keys: items.map((a) => a.alertKey || a.fingerprintHash || a.id),
  }));
}

test("Beyond the Blueprint proactive alerts preserve group and item order across sequential acknowledgements", () => {
  let remaining = makeBeyondBlueprintAlerts();
  const initialGrouped = groupAlertsDeterministically(
    remaining,
    (pa) => pa.alertType || "unknown",
    PROACTIVE_ALERT_TYPE_ORDER
  );
  const initialOrder = flattenGroupedKeys(initialGrouped);

  assert.deepEqual(
    initialOrder.map((g) => g.type),
    ["direct_costs_mismatch", "uninvoiced_revenue", "unreceived_expenses"],
    "canonical proactive group order must remain fixed regardless of hash-interleaved input"
  );

  // Sequentially acknowledge the first visible alert on screen until empty
  let currentOrder = initialOrder;
  while (remaining.length > 0) {
    const firstVisibleKey = currentOrder[0].keys[0];
    remaining = remaining.filter((a) => a.alertKey !== firstVisibleKey);

    const nextGrouped = groupAlertsDeterministically(
      remaining,
      (pa) => pa.alertType || "unknown",
      PROACTIVE_ALERT_TYPE_ORDER
    );
    const nextOrder = flattenGroupedKeys(nextGrouped);

    // Every surviving group and every surviving item must appear in the exact relative order
    const expectedFromPrevious = currentOrder
      .map((g) => ({
        type: g.type,
        keys: g.keys.filter((k) => k !== firstVisibleKey),
      }))
      .filter((g) => g.keys.length > 0);

    assert.deepEqual(
      nextOrder,
      expectedFromPrevious,
      `acknowledging ${firstVisibleKey} must never reorder surviving groups or items`
    );
    currentOrder = nextOrder;
  }
});

test("groupAlertsDeterministically is deletion-invariant for info and actionable alerts and places unknown types deterministically after known types", () => {
  const infoAlerts = [
    { flagType: "crmCopiedConfDelete", fingerprintHash: "h4", flagDetail: "Beta - Job Z" },
    { flagType: "custom_beta_flag", fingerprintHash: "h6", flagDetail: "Beta detail" },
    { flagType: "invoiceStaleUnsentChanges", fingerprintHash: "h1", flagDetail: "Acme - Inv 1" },
    { flagType: "custom_alpha_flag", fingerprintHash: "h5", flagDetail: "Alpha detail" },
    { flagType: "expenseAdded", fingerprintHash: "h3", flagDetail: "Acme - Exp 2" },
    { flagType: "invoiceStaleUnsentChanges", fingerprintHash: "h2", flagDetail: "Beta - Inv 2" },
  ];

  const groupedInfo = groupAlertsDeterministically(
    infoAlerts,
    (na) => na.flagType || "unknown",
    INFO_ALERT_TYPE_ORDER
  );
  assert.deepEqual(Object.keys(groupedInfo), [
    "invoiceStaleUnsentChanges",
    "expenseAdded",
    "crmCopiedConfDelete",
    "custom_alpha_flag",
    "custom_beta_flag",
  ]);

  // Removing the first item of the top group leaves the remaining groups in identical order
  const afterAck = groupAlertsDeterministically(
    infoAlerts.filter((a) => a.fingerprintHash !== "h1"),
    (na) => na.flagType || "unknown",
    INFO_ALERT_TYPE_ORDER
  );
  assert.deepEqual(Object.keys(afterAck), Object.keys(groupedInfo));
  assert.deepEqual(
    afterAck.invoiceStaleUnsentChanges.map((a) => a.fingerprintHash),
    ["h2"]
  );

  const actionableAlerts = [
    { flagType: "crmConfAppDiscr", sheetName: "CRMComp", rowNumber: 12, fingerprintHash: "a3", data: { sheetData: ["Client B", "Job B"] } },
    { flagType: "invoiceDashboardDiscr", sheetName: "InvComp", rowNumber: 5, fingerprintHash: "a1", summary: { client: "Client B", invoiceNo: "102" } },
    { flagType: "invoiceDashboardDiscr", sheetName: "InvComp", rowNumber: 3, fingerprintHash: "a0", summary: { client: "Client A", invoiceNo: "101" } },
    { flagType: "contractorsDashboardDiscr", sheetName: "DirComp", rowNumber: 9, fingerprintHash: "a2", summary: { description: "Contractor X" } },
  ];
  const groupedAct = groupAlertsDeterministically(
    actionableAlerts,
    (a) => a.flagType || a.alertType || a.type || "unknown",
    ACTIONABLE_ALERT_TYPE_ORDER
  );
  assert.deepEqual(Object.keys(groupedAct), [
    "invoiceDashboardDiscr",
    "contractorsDashboardDiscr",
    "crmConfAppDiscr",
  ]);
  assert.deepEqual(
    groupedAct.invoiceDashboardDiscr.map((a) => a.fingerprintHash),
    ["a0", "a1"]
  );
});

test("groupAlertsDeterministically produces identical output regardless of backend input order", () => {
  const forward = makeBeyondBlueprintAlerts();
  const reversed = [...forward].reverse();
  const rotated = [...forward.slice(4), ...forward.slice(0, 4)];

  const g1 = flattenGroupedKeys(groupAlertsDeterministically(forward, (a) => a.alertType, PROACTIVE_ALERT_TYPE_ORDER));
  const g2 = flattenGroupedKeys(groupAlertsDeterministically(reversed, (a) => a.alertType, PROACTIVE_ALERT_TYPE_ORDER));
  const g3 = flattenGroupedKeys(groupAlertsDeterministically(rotated, (a) => a.alertType, PROACTIVE_ALERT_TYPE_ORDER));

  assert.deepEqual(g2, g1);
  assert.deepEqual(g3, g1);
  assert.equal(compareAlertTypesByOrder("retainer_invoice", "direct_costs_mismatch", PROACTIVE_ALERT_TYPE_ORDER) < 0, true);
  assert.equal(compareAlertsDeterministically(forward[0], forward[1]) !== 0, true);
});

test("getProactiveAlertBulkKey produces distinct non-empty keys when rowIndex is null", () => {
  const alerts = makeBeyondBlueprintAlerts();
  const keys = alerts.map((a) => getProactiveAlertBulkKey(a));
  assert.equal(keys.every(Boolean), true);
  assert.equal(new Set(keys).size, alerts.length);
  assert.equal(getProactiveAlertBulkKey({ rowIndex: 42 }), "row-42");
  assert.equal(getProactiveAlertBulkKey({ fingerprintHash: "abc123", rowIndex: null }), "abc123");
});

test("AlertSelectionView, useTriageEngine, and ClientSelectionView wire deterministic grouping and stale-closure guards", () => {
  const alertSelectionSrc = fs.readFileSync(path.join(APP_ROOT, "components", "AlertSelectionView.jsx"), "utf8");
  const triageEngineSrc = fs.readFileSync(path.join(APP_ROOT, "hooks", "useTriageEngine.js"), "utf8");
  const clientSelectionSrc = fs.readFileSync(path.join(APP_ROOT, "components", "ClientSelectionView.jsx"), "utf8");

  assert.match(alertSelectionSrc, /groupAlertsDeterministically\(\s*visibleNoActionAlerts/);
  assert.match(alertSelectionSrc, /groupAlertsDeterministically\(\s*clientProactiveAlertsList/);
  assert.match(alertSelectionSrc, /resolvedNoActionFlagsRef/);
  assert.match(alertSelectionSrc, /setResolvedNoActionFlags\(\s*prev\s*=>/);
  assert.match(alertSelectionSrc, /getProactiveAlertBulkKey/);
  assert.doesNotMatch(alertSelectionSrc, /proactiveBulkSelected\.has\(a\.rowIndex\)/);
  assert.doesNotMatch(alertSelectionSrc, /proactiveBulkSelected\.has\(alert\.rowIndex\)/);

  assert.match(triageEngineSrc, /groupAlertsDeterministically\(\s*filteredAlerts/);
  assert.match(clientSelectionSrc, /ACTIONABLE_ALERT_TYPE_ORDER/);
  assert.match(clientSelectionSrc, /compareAlertTypesByOrder\([^)]*INFO_ALERT_TYPE_ORDER/);
  assert.match(clientSelectionSrc, /compareAlertTypesByOrder\([^)]*PROACTIVE_ALERT_TYPE_ORDER/);
});
