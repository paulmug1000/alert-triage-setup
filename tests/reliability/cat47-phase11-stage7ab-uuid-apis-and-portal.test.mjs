import "./helpers/offline-harness.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const {
  isUuidString,
  wrapSheetId,
  unwrapSheetId,
  maskResponseSheetIdsForUser,
} = await import("../../services/sheetTokenService.js");
const {
  getCashLineSemanticMeta,
  CASH_PAYROLL_DIVIDEND_METRIC_KEYS,
} = await import("../../utils/cashRowKeys.js");
const {
  getBudgetLineSemanticMeta,
  BUDGET_PAYROLL_DIVIDEND_METRIC_KEYS,
} = await import("../../utils/budgetRowKeys.js");
const { redactPortalPerformanceForUser } = await import("../../utils/helpers.js");
const { scanStage7bPortalBoundaries, runStaticStageGuards } = await import(
  "../../scripts/check-stage-static-guards.mjs"
);

const appRoot = path.resolve(process.cwd());

function readRel(relPath) {
  return fs.readFileSync(path.join(appRoot, relPath), "utf8");
}

test("Cat47.1: sheetTokenService preserves UUIDs while masking legacy Sheet IDs", () => {
  const clientUuid = "11111111-2222-4333-8444-555555555555";
  const rawGoogleSheetId = "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms";
  const sbSheetId = "sb-client-stage7ab";
  const wrapped = wrapSheetId(rawGoogleSheetId);

  assert.equal(isUuidString(clientUuid), true);
  assert.equal(isUuidString(rawGoogleSheetId), false);
  assert.equal(isUuidString(wrapped), false);

  assert.equal(unwrapSheetId(clientUuid), clientUuid);
  assert.equal(unwrapSheetId(wrapped), rawGoogleSheetId);
  assert.equal(unwrapSheetId("ws_tampered_invalid_payload"), "__INVALID_WS_TOKEN__");

  const nonAdminPayload = {
    clientId: clientUuid,
    clientName: "Stage 7 Co",
    clientSheetId: rawGoogleSheetId,
    masterSheetId: sbSheetId,
    nested: {
      clientId: clientUuid,
      sheetId: rawGoogleSheetId,
      sheetIds: [rawGoogleSheetId, sbSheetId],
      clientSheetIds: [rawGoogleSheetId, sbSheetId],
    },
    legacyClientIdWithSheetId: {
      clientId: rawGoogleSheetId,
    },
  };

  const seniorUser = { email: "senior@example.com", role: "Senior (Restricted)", isAdmin: false };
  const masked = maskResponseSheetIdsForUser(nonAdminPayload, seniorUser);

  assert.equal(masked.clientId, clientUuid);
  assert.equal(masked.nested.clientId, clientUuid);
  assert.equal(masked.legacyClientIdWithSheetId.clientId.startsWith("ws_"), true);
  assert.equal(masked.clientSheetId.startsWith("ws_"), true);
  assert.equal(masked.masterSheetId.startsWith("ws_"), true);
  assert.equal(masked.nested.sheetId.startsWith("ws_"), true);
  assert.equal(masked.nested.sheetIds[0].startsWith("ws_"), true);
  assert.equal(masked.nested.sheetIds[1].startsWith("ws_"), true);
  assert.equal(masked.nested.clientSheetIds[0].startsWith("ws_"), true);
  assert.equal(masked.nested.clientSheetIds[1].startsWith("ws_"), true);
});

test("Cat47.2: Semantic cash/budget row keys & sensitivity-first Senior redaction", () => {
  const divAdj = getCashLineSemanticMeta(11);
  assert.equal(divAdj.metricKey, "dividends_adjustment");
  assert.equal(divAdj.sensitivity, "payroll_or_dividends");
  assert.equal(CASH_PAYROLL_DIVIDEND_METRIC_KEYS.has(divAdj.metricKey), true);

  const corpTaxAdj = getCashLineSemanticMeta(20);
  assert.equal(corpTaxAdj.metricKey, "corp_tax_adjustment");
  assert.equal(corpTaxAdj.sensitivity, null);

  const salFallback = getCashLineSemanticMeta(null, "Salaries Outgoing Forecast");
  assert.equal(salFallback.metricKey, "salaries_outgoing");
  assert.equal(salFallback.sensitivity, "payroll_or_dividends");

  const staffDelivery = getBudgetLineSemanticMeta(29);
  assert.equal(staffDelivery.metricKey, "staff_costs_delivery");
  assert.equal(staffDelivery.sensitivity, "payroll_or_dividends");
  assert.equal(BUDGET_PAYROLL_DIVIDEND_METRIC_KEYS.has(staffDelivery.metricKey), true);

  const nonSensBudget = getBudgetLineSemanticMeta(null, "Other overheads");
  assert.equal(nonSensBudget.metricKey, "other_overheads");
  assert.equal(nonSensBudget.sensitivity, null);

  const samplePerf = {
    years: [
      {
        yearLabel: "FY26",
        rows: [
          {
            label: "Confirmed revenue",
            metricKey: "confirmed_revenue",
            sensitivity: null,
            monthlyValues: [10000, 12000],
            monthlyMath: [null, null],
            totalVal: 22000,
            totalMath: null,
          },
          {
            label: "Custom opaque label",
            metricKey: "staff_costs_delivery",
            sensitivity: "payroll_or_dividends",
            monthlyValues: [4500, 4600],
            monthlyMath: ["4500", "4600"],
            totalVal: 9100,
            totalMath: "4500+4600",
          },
        ],
      },
    ],
  };

  const seniorUser = { email: "senior@example.com", role: "Senior (Restricted)", isSenior: true, isAdmin: false };
  const adminUser = { email: "admin@example.com", role: "Admin", isAdmin: true };

  const redacted = redactPortalPerformanceForUser(samplePerf, seniorUser);
  assert.deepEqual(redacted.years[0].rows[0].monthlyValues, [10000, 12000]);
  assert.equal(redacted.years[0].rows[0].totalVal, 22000);
  assert.deepEqual(redacted.years[0].rows[1].monthlyValues, ["—", "—"]);
  assert.deepEqual(redacted.years[0].rows[1].monthlyMath, [null, null]);
  assert.equal(redacted.years[0].rows[1].totalVal, "—");
  assert.equal(redacted.years[0].rows[1].totalMath, null);

  const adminView = redactPortalPerformanceForUser(samplePerf, adminUser);
  assert.deepEqual(adminView.years[0].rows[1].monthlyValues, [4500, 4600]);
  assert.equal(adminView.years[0].rows[1].totalVal, 9100);
});

test("Cat47.3: Stage 7A dual-contract UUID API routes support clientId/pulseClientId and semantic contracts", () => {
  const cashRoute = readRel("pages/api/portal/cash.js");
  assert.match(cashRoute, /req\.query\.clientId\s*\|\|\s*req\.body\?\.clientId/);
  assert.match(cashRoute, /CASH_PAYROLL_DIVIDEND_METRIC_KEYS/);
  assert.match(cashRoute, /metricKey:\s*cashMeta\.metricKey/);

  const budgetRoute = readRel("pages/api/portal/budget.js");
  assert.match(budgetRoute, /req\.query\.clientId\s*\|\|\s*req\.body\?\.clientId/);
  assert.match(budgetRoute, /BUDGET_PAYROLL_DIVIDEND_METRIC_KEYS/);
  assert.match(budgetRoute, /metricKey:\s*budMeta\.metricKey/);

  const saveTableRoute = readRel("pages/api/portal/save-table-data.js");
  assert.match(saveTableRoute, /entityWrites/);
  assert.match(saveTableRoute, /outgoingItemUuid/);
  assert.match(saveTableRoute, /clientId/);

  for (const rel of [
    "pages/api/portal/update-outgoing-note.js",
    "pages/api/portal/clients.js",
    "pages/api/client-settings.js",
    "pages/api/triage.js",
    "pages/api/setup/status.js",
  ]) {
    const src = readRel(rel);
    assert.match(src, /clientId/, `${rel} should support clientId UUID`);
  }

  for (const rel of [
    "pages/api/integrations/excel/inspect.js",
    "pages/api/integrations/excel/link.js",
    "pages/api/integrations/import.js",
  ]) {
    const src = readRel(rel);
    assert.match(src, /pulseClientId/, `${rel} should use pulseClientId to avoid Azure clientId collision`);
  }
});

test("Cat47.4: Stage 7B Portal static firewall reports 0 violations across all Portal files", () => {
  const portalViolations = scanStage7bPortalBoundaries(appRoot);
  assert.deepEqual(portalViolations, []);

  const fullStatic = runStaticStageGuards();
  const stage7bViolations = fullStatic.violations.filter(
    (v) => v.rule === "STAGE7B_PORTAL_SHEET_COORDINATE_OR_ID"
  );
  assert.deepEqual(stage7bViolations, []);
});

test("Cat47.5: Shared modals support dual clientId/pulseClientId props and PortalJobsView supports unpinned jobs", () => {
  for (const rel of [
    "components/OutgoingsEditVendorModal.jsx",
    "components/AssignAccountingItemsModal.jsx",
    "components/InvoicesNewJobModal.jsx",
    "components/ExpenseDetailsModal.jsx",
    "components/InvoiceDetailsModal.jsx",
    "components/integrations/GoogleSheetLinkModal.jsx",
  ]) {
    const src = readRel(rel);
    assert.match(src, /clientId/, `${rel} should accept clientId alongside legacy PMA props`);
  }

  const excelModal = readRel("components/integrations/ExcelLinkModal.jsx");
  assert.match(excelModal, /pulseClientId/, "ExcelLinkModal must accept pulseClientId to avoid Azure clientId collision");

  const jobsPortal = (fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobsView.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  assert.match(jobsPortal, /const isPersistedEditingJob = Boolean\(editingJob\?\.jobUuid \|\| editingJob\?\.rowNumber\);/);
  assert.match(jobsPortal, /onClick=\{\(\) => isPersistedEditingJob && setAssignModalType\("invoice"\)\}/);
  assert.match(jobsPortal, /onClick=\{\(\) => isPersistedEditingJob && setAssignModalType\("directCost"\)\}/);
});
