import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const {
  RETIRED_ALERT_TYPES,
  isRetiredAlertType,
  getFlagName,
  parseInfoAlertDetail,
  computeClientVisibleAlertCount,
  detectCrmCopiedDeleteSourceTab,
  resolveCrmCopiedDeleteLabel,
  ADMIN_ONLY_PROACTIVE_TYPES,
  ADMIN_ONLY_ALERT_TYPES,
} = await import("../../utils/helpers.js");
const { AUTOLOG_TYPE_PATTERNS } = await import("../../services/triageShared.js");
const { ALERT_TYPE_MANIFEST, validateAlertTypeManifestCompleteness } = await import(
  "../../services/relationalAlertsIdentityService.js"
);
const {
  ALIAS_OR_RETIRED_MANIFEST_KEYS,
  PMA_ALERT_CATALOG_COUNTS,
  ALL_PMA_ALERT_DEFINITIONS,
  validatePmaAlertCatalogCoverage,
} = await import("../../config/pmaAlertDefinitionsCatalog.js");
const { checkRetainerShrinkBlockedFromEntities_ } = await import(
  "../../services/proactiveEntitySecondaryChecks.js"
);
const { checkRetainerShrinkBlocked_ } = await import("../../services/proactiveChecks.js");
const { enrichStaleCrmOverrideAlerts } = await import(
  "../../services/crmOverrideStaleEnrichmentHelper.js"
);
const { buildProactiveFinancialImpactNote } = await import(
  "../../utils/proactiveFinancialImpact.js"
);

const ROOT = process.cwd();

test("Cat270.1: retainerInvoicesCreated/Deleted are retired from emission & counts while staying in manifest", () => {
  assert.equal(isRetiredAlertType("retainerInvoicesCreated"), true);
  assert.equal(isRetiredAlertType("retainerInvoicesDeleted"), true);
  assert.equal(RETIRED_ALERT_TYPES.size, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(AUTOLOG_TYPE_PATTERNS, "retainerInvoicesCreated"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(AUTOLOG_TYPE_PATTERNS, "retainerInvoicesDeleted"), false);

  const visibleCount = computeClientVisibleAlertCount(
    {
      clientName: "Acme",
      flags: {
        retainerInvoicesCreated: true,
        retainerInvoicesDeleted: true,
        expenseAdded: true,
      },
      alertCounts: {
        retainerInvoicesCreated: 4,
        retainerInvoicesDeleted: 2,
        expenseAdded: 1,
      },
    },
    { isAdmin: true }
  );
  assert.equal(visibleCount, 1);

  assert.equal(ALERT_TYPE_MANIFEST.retainerInvoicesCreated.retired, true);
  assert.equal(ALERT_TYPE_MANIFEST.retainerInvoicesDeleted.retired, true);
  assert.equal(ALERT_TYPE_MANIFEST.retainerInvoicesCreated.subjectStrategy, "autolog_info_line");
  assert.equal(validateAlertTypeManifestCompleteness().ok, true);
});

test("Cat270.2: CRM copied-to-confirmed unchecked and delete use plain-English dynamic labels", () => {
  assert.equal(getFlagName("crmCopiedConfUnchecked"), "Confirmed job demoted back to pipeline");
  assert.equal(
    getFlagName("crmCopiedConfDelete"),
    "Confirmed job automatically removed via CRM sync"
  );
  assert.equal(
    getFlagName("crmCopiedConfDelete", {
      flagDetail: "[Pipeline] Deleted Job (Missing from CRM): Row 10, Client A | Deal X (ID: CRM-1)",
    }),
    "Pipeline job automatically removed via CRM sync"
  );
  assert.equal(
    getFlagName("crmCopiedConfDelete", {
      flagDetail: "[Confirmed] Deleted Job: Row 12, Client A | Deal Y (ID: CRM-2)",
    }),
    "Confirmed job automatically removed via CRM sync"
  );
  assert.equal(
    getFlagName("crmCopiedConfDelete", { confirmedRemoved: 0, pipelineRemoved: 2 }),
    "Pipeline job automatically removed via CRM sync"
  );
  assert.equal(
    getFlagName("crmCopiedConfDelete", { confirmedRemoved: 1, pipelineRemoved: 1 }),
    "Confirmed / pipeline job automatically removed via CRM sync"
  );
  assert.equal(
    resolveCrmCopiedDeleteLabel([
      { flagDetail: "[Pipeline] Deleted Job: Row 3, A | B (ID: 1)" },
    ]),
    "Pipeline job automatically removed via CRM sync"
  );
  assert.equal(
    detectCrmCopiedDeleteSourceTab("[Pipeline] Deleted Job (Missing from CRM): Row 4, A | B (ID: 2)"),
    "Pipeline"
  );
  assert.equal(
    parseInfoAlertDetail(
      "crmCopiedConfUnchecked",
      "Copied Status: 'Yes' -> 'No' (Reverted by Source): Acme | Website [CRM-9]"
    ).highlight,
    "Confirmed job demoted back to pipeline."
  );
  assert.equal(
    parseInfoAlertDetail(
      "crmCopiedConfDelete",
      "[Pipeline] Deleted Job (Missing from CRM): Row 7, Acme | Website (ID: CRM-9)"
    ).highlight,
    "Pipeline job automatically removed via CRM sync."
  );
});

test("Cat270.3: Healthy crmCopiedConfChecked hides analysis block in both Admin & Non-Admin alert views", () => {
  for (const relPath of [
    "components/alerts/AlertSelectionSurfaceSection.jsx",
    "components/NonAdminAlertListView.jsx",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, relPath), "utf8");
    assert.match(src, /const isHealthyPromotion\s*=/);
    assert.match(src, /na\.flagType === "crmCopiedConfChecked"/);
    assert.match(src, /analysisBanner\.tone === "ok"/);
    assert.match(src, /\{analysis && !isLoading && !isHealthyPromotion && \(/);
    assert.match(src, /getFlagName\(type, groupAlerts\)/);
  }
});

test("Cat270.4: CrmOverrideAlertCard removes yellow box, formats currency, shows Total invoiced, and enriches dual timestamps", async () => {
  const cardSrc = fs.readFileSync(path.join(ROOT, "components/CrmOverrideAlertCard.jsx"), "utf8");
  assert.doesNotMatch(cardSrc, /#fffbeb/i);
  assert.doesNotMatch(cardSrc, /#fde68a/i);
  assert.match(cardSrc, /formatMoney\(/);
  assert.match(cardSrc, /Total invoiced:/);

  for (const relPath of [
    "components/alerts/AlertSelectionSurfaceSection.jsx",
    "components/NonAdminAlertListView.jsx",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, relPath), "utf8");
    assert.match(src, /Initial CRM discrepancy first seen:/);
    assert.match(src, /Overdue alert first seen:/);
  }

  const jobId = "00000000-0000-4000-8000-000000002701";
  const staleAlerts = [
    {
      alertType: "crm_override_stale",
      projectCode: "CRM-42",
      metadata: {
        projectCode: "CRM-42",
        staleFields: [{ fieldKey: "revenue", forcedValue: 12000, forcedAt: "2026-12-01T10:00:00Z" }],
      },
    },
  ];
  const overridesMap = new Map([["CRM-42", { job_id: jobId, created_at: "2026-12-01T10:00:00Z" }]]);
  const mockSb = {
    from(table) {
      const q = {
        select() { return q; },
        eq() { return q; },
        in() { return q; },
        order() { return q; },
        limit() {
          if (table === "pulse_alerts") {
            return Promise.resolve({
              data: [
                {
                  job_id: jobId,
                  subject_key: "crm:CRM-42",
                  first_seen_at: "2026-11-20T08:15:00Z",
                  payload: { projectCode: "CRM-42" },
                },
              ],
              error: null,
            });
          }
          return Promise.resolve({ data: [], error: null });
        },
      };
      return q;
    },
  };
  await enrichStaleCrmOverrideAlerts({
    supabase: mockSb,
    clientId: "00000000-0000-4000-8000-000000002700",
    staleAlerts,
    overridesMap,
    relBundle: {
      tenantKeyInfo: { currency_symbol: "£" },
      confirmedJobs: [
        {
          id: jobId,
          projectCode: "CRM-42",
          revenueRaw: "12000",
          allInvoices: [
            { invoiceRef: "INV-100", status: "Sent", amountNum: 5000 },
            { invoiceRef: "INV-101", status: "Draft", amountNum: 2000 },
            { invoiceRef: "PLACE-1", status: "Expected", amountNum: 3000 },
            { invoiceRef: "INV-102", status: "Paid", amountNum: 2500 },
          ],
        },
      ],
    },
  });
  assert.equal(staleAlerts[0].totalInvoiced, "7500.00");
  assert.equal(staleAlerts[0].jobRevenue, "12000.00");
  assert.equal(staleAlerts[0].initialDiscrepancyFirstSeen, "2026-11-20T08:15:00Z");
  assert.equal(staleAlerts[0].metadata.totalInvoiced, "7500.00");
});

test("Cat270.5: ProactiveFinancialImpactNote is white with neutral border and bottom Back to clients button is gated", () => {
  const impactSrc = fs.readFileSync(
    path.join(ROOT, "components/alerts/ProactiveFinancialImpactNote.jsx"),
    "utf8"
  );
  assert.match(impactSrc, /backgroundColor:\s*"#ffffff"/);
  assert.doesNotMatch(impactSrc, /borderLeft/);
  assert.doesNotMatch(impactSrc, /#fffbeb/i);

  const note = buildProactiveFinancialImpactNote({
    alertType: "uninvoiced_revenue",
    jobType: "Project",
    isRetainer: false,
    feeRevenue: "5000.00",
    feeInvoiced: "4000.00",
    uninvoicedAmount: "1000.00",
    uninvoicedFee: "1000.00",
  });
  assert.ok(note.detail.length <= 130, `Expected concise detail, got: ${note.detail}`);

  const surfaceSrc = fs.readFileSync(
    path.join(ROOT, "components/alerts/AlertSelectionSurfaceSection.jsx"),
    "utf8"
  );
  const backMatches = surfaceSrc.match(/← Back to clients/g) || [];
  assert.equal(backMatches.length, 2, "Expected both top and bottom Back to clients buttons");
  assert.match(surfaceSrc, /totalVisibleAlertsCount > 1 && filteredVisibleCount > 1/);
});

test("Cat270.6: Retainer shrink blocked detects both legacy numbered and native rowless AutoLog warnings", async () => {
  const nativeLine =
    "⚠️ WARNING: Retainer shrunk, but unable to trim excess child row for Acme Corp | Monthly Retainer due to actuals in row.";
  const legacyLine =
    "⚠️ WARNING: Retainer shrunk, but unable to trim excess child row 14 for Beta Ltd | Support due to actuals.";

  const entityAlerts = checkRetainerShrinkBlockedFromEntities_("TestClient", {
    relationalBundle: {
      automationLogEntries: [
        { timestampFormatted: "2026-12-20 09:00:00", details: `${nativeLine}\n${legacyLine}` },
      ],
      confirmedJobs: [{ id: "job-acme", customer_name: "Acme Corp", job_name: "Monthly Retainer" }],
    },
  });
  assert.equal(entityAlerts.length, 2);
  assert.equal(entityAlerts[0].jobName, "Monthly Retainer");
  assert.equal(entityAlerts[0].jobUuid, "job-acme");
  assert.equal(entityAlerts[1].confirmedRow, 14);
  assert.match(entityAlerts[1].alertKey, /\|row14\|/);

  const gridAlerts = await checkRetainerShrinkBlocked_("TestClient", "ms1", {
    autoLogData: [["2026-12-20T09:00:00Z", "Retainers", "Check", `${nativeLine}\n${legacyLine}`]],
  });
  assert.equal(gridAlerts.length, 2);
  assert.equal(gridAlerts[0].endClientName, "Acme Corp");
  assert.equal(gridAlerts[1].confirmedRow, 14);
});

test("Cat270.7: Unified PMA Settings Alert Definitions catalog covers 100% of active non-alias, non-retired types", () => {
  const cov = validatePmaAlertCatalogCoverage();
  assert.equal(cov.ok, true, `Catalog mismatch: ${JSON.stringify(cov)}`);
  assert.equal(PMA_ALERT_CATALOG_COUNTS.actionable, 7);
  assert.equal(PMA_ALERT_CATALOG_COUNTS.info, 6);
  assert.equal(PMA_ALERT_CATALOG_COUNTS.proactive, 40);
  assert.equal(PMA_ALERT_CATALOG_COUNTS.all, 53);
  for (const retiredOrAlias of ALIAS_OR_RETIRED_MANIFEST_KEYS) {
    assert.equal(
      ALL_PMA_ALERT_DEFINITIONS.some((d) => d.key === retiredOrAlias),
      false,
      `${retiredOrAlias} should not appear in Settings catalog`
    );
  }
  for (const def of ALL_PMA_ALERT_DEFINITIONS) {
    assert.ok(def.name && def.name.trim().length > 0, `Empty name for ${def.key}`);
    assert.ok(def.detail && def.detail.trim().length > 10, `Missing detail for ${def.key}`);
  }
  const settingsSrc = fs.readFileSync(path.join(ROOT, "components/SettingsView.jsx"), "utf8");
  assert.match(settingsSrc, /<PmaAlertDefinitionsSection/);
  assert.doesNotMatch(settingsSrc, /The 17 proactive checks/);
});

test("Cat270.8: external_sheet_sync_error is strictly admin-only across helpers, manifest, and catalog", () => {
  assert.equal(ADMIN_ONLY_PROACTIVE_TYPES.has("external_sheet_sync_error"), true);
  assert.equal(ADMIN_ONLY_ALERT_TYPES.has("external_sheet_sync_error"), true);
  assert.equal(ALERT_TYPE_MANIFEST.external_sheet_sync_error.adminOnly, true);
  const catalogEntry = ALL_PMA_ALERT_DEFINITIONS.find((d) => d.key === "external_sheet_sync_error");
  assert.equal(catalogEntry?.adminOnly, true);
});
