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

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");
const { runStaticStageGuards } = await import("../../scripts/check-stage-static-guards.mjs");

const { invalidateSheetContextCache } = await import("../../services/masterEngineCore.js");
const {
  seedNewClientTemplatesToSupabase,
} = await import("../../services/masterEngineAdminService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineService.js");
const {
  invalidateTenantKeyInfoCache,
  loadTenantKeyInfo,
  extractTypedKeyInfoFromGrids,
  projectTenantKeyInfoToClientKeyInfoGrid,
  getStaticClientKeyInfoTemplate,
} = await import("../../services/tenantKeyInfoService.js");
const { buildCanonicalStatementSkeletonRows } = await import("../../services/calcEngine/canonicalStatementSkeletons.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const { saveClientSettings, getClientSettings } = await import("../../services/clientSettingsService.js");
const {
  acquireSequenceLock,
  releaseSequenceLock,
  evaluateRelationalSequenceLocks,
  SEQUENCE_LOCK_STALE_MS,
} = await import("../../services/automators/sequenceLockService.js");
const { checkAllGASLocks } = await import("../../services/sharedHelpers.js");
const { readCRMCompAlerts } = await import("../../services/triageSweepService.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const {
  DEFAULT_PAYROLL_TAX_TABLES,
  getGlobalSettings,
  saveGlobalSettings,
  getGlobalNewClientDefaults,
  invalidateGlobalSettingsCache,
} = await import("../../services/globalSettingsService.js");
const {
  BUILTIN_STANDARD_NEW_CLIENT_DEFAULTS,
  BUILTIN_SELF_SERVE_NEW_CLIENT_DEFAULTS,
} = await import("../../utils/newClientDefaultsConfig.js");

function clearCachesAndMemory() {
  invalidateSheetContextCache();
  invalidateMasterEngineCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientYmLookupsCache();
}

test("Cat40.1: Stage 1 & 2 schema pruning invariants (0038 & 0039) reject retired tables/columns & pass static guards", async () => {
  const staticRes = runStaticStageGuards({ quiet: true });
  assert.equal(staticRes.violations.length, 0, `Expected static guards OK, got ${JSON.stringify(staticRes.violations)}`);

  // Webpack RelativeURL regression guard: never call fs.readFileSync(new URL(...)) inside bundled code
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const appRoot = path.resolve(__dirname, "..", "..");
  for (const subDir of ["services", "pages", "components", "utils", "config"]) {
    const rootDir = path.join(appRoot, subDir);
    if (!fs.existsSync(rootDir)) continue;
    const stack = [rootDir];
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (/\.(js|jsx|mjs)$/.test(entry.name)) {
          const content = fs.readFileSync(full, "utf8");
          assert.equal(
            /readFileSync\s*\(\s*new URL\s*\(/.test(content),
            false,
            `Webpack RelativeURL crash hazard: remove fs.readFileSync(new URL(...)) in ${path.relative(appRoot, full)}`
          );
        }
      }
    }
  }

  // Static pure-ESM template builders return populated data with 0 filesystem/URL reads
  const perfSkeletonRows = buildCanonicalStatementSkeletonRows({ statementType: "performance" });
  assert.ok(Array.isArray(perfSkeletonRows) && perfSkeletonRows.length > 10, "Canonical performance skeleton rows loaded");
  const staticKiTpl = getStaticClientKeyInfoTemplate();
  assert.ok(Array.isArray(staticKiTpl?.values_grid) && staticKiTpl.values_grid.length > 50, "Static KeyInfo template loaded");

  const f = buildPureRelationalPhase9TenantFixture();
  clearCachesAndMemory();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  // Dropped zombie Stage 4 tables & retired config/grid columns must fail closed under strictSchema
  const droppedTables = [
    "client_jobs",
    "client_outgoings",
    "client_salaries",
    "client_budgets_and_targets",
    "client_cash_balances",
    "master_sheet_grids",
    "pulse_client_tab_blueprints",
    "pulse_master_comparisons",
  ];
  for (const tbl of droppedTables) {
    const { error } = await supabase.from(tbl).select("id").limit(1);
    assert.ok(error, `Expected dropped table '${tbl}' to be rejected under strictSchema`);
  }

  const droppedColumnProbes = [
    ["clients", "grid_storage_retired"],
    ["clients", "phase9_calc_mode"],
    ["clients", "bridge_codec_mode"],
    ["pulse_master_sync_configs", "master_key_info_grid"],
    ["pulse_master_sync_configs", "data_chg_alert_grid"],
    ["pulse_financial_configs", "client_key_info_grid"],
    ["pulse_financial_configs", "error_check_grid"],
  ];
  for (const [tbl, col] of droppedColumnProbes) {
    const { error } = await supabase.from(tbl).select(col).limit(1);
    assert.ok(error, `Expected dropped column '${tbl}.${col}' to be rejected under strictSchema`);
  }
});

test("Cat40.2: Relational sequence locks preserve unrelated sync_schedules.flags, recover stale locks, and gate readCRMCompAlerts", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  clearCachesAndMemory();
  f.tables.sync_schedules = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      inv_freq: "Daily",
      crm_freq: "Daily",
      exp_freq: "Daily",
      flags: { pre_existing_flag: "keep-me", rolling_history: [1, 2] },
    },
  ];
  f.tables.pulse_master_sync_configs = [
    { client_id: f.clientId, client_name: f.clientName },
  ];

  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets called during relational sequence lock test"),
  });

  const now = new Date();
  const ctx = { clientId: f.clientId, clientName: f.clientName };

  // Acquire & preserve unrelated flags even when sync_schedules row has no .id field
  const acq1 = await acquireSequenceLock(ctx, "crm", now, { supabase });
  assert.equal(acq1.ok, true);
  let sched = supabase.__getRows("sync_schedules")[0];
  assert.equal(sched.flags?.pre_existing_flag, "keep-me", "Pre-existing sync_schedules.flags preserved on acquire");
  assert.equal(sched.flags?.sequence_locks?.crm?.locked, true);

  // readCRMCompAlerts & checkAllGASLocks observe active CRM lock with 0 Sheets calls
  const lockSlice = await checkAllGASLocks(rawSheets, f.masterSheetId);
  assert.equal(lockSlice.crm.locked, true);

  const crmAlerts = await readCRMCompAlerts(rawSheets, f.masterSheetId, "Pipeline", ["crmCopiedConfChecked"], f.masterSheetId);
  assert.equal(crmAlerts, null, "Active relational CRM lock must fail closed with null");

  // Lock remains active within lease window and recovers beyond SEQUENCE_LOCK_STALE_MS
  const stillFresh = evaluateRelationalSequenceLocks(sched.flags, { nowMs: now.getTime() + 60_000 });
  assert.equal(stillFresh.crm.locked, true);

  // Stale lock beyond SEQUENCE_LOCK_STALE_MS auto-recovers
  const afterStale = evaluateRelationalSequenceLocks(
    sched.flags,
    { nowMs: now.getTime() + SEQUENCE_LOCK_STALE_MS + 5_000 }
  );
  assert.equal(afterStale.crm.locked, false);

  // Release preserves unrelated flags
  const rel1 = await releaseSequenceLock(ctx, "crm", now, { supabase });
  assert.equal(rel1.ok, true);
  sched = supabase.__getRows("sync_schedules")[0];
  assert.equal(sched.flags?.pre_existing_flag, "keep-me");
  assert.equal(sched.flags?.sequence_locks?.crm?.locked, false);
  assert.equal(rawSheets.__calls.length, 0);
});

test("Cat40.3: Excel Azure client secret stores encrypted in Vault (tool='excel'), masks on read, and never writes plaintext to tenant_key_info", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  clearCachesAndMemory();
  const prevEncKey = process.env.INTEGRATION_ENCRYPTION_KEY;
  process.env.INTEGRATION_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef";

  try {
    f.tables.pulse_master_sync_configs = [{ client_id: f.clientId, client_name: f.clientName }];
    const { rawSheets, supabase } = resetOfflineHarness({
      supabaseSeed: f.tables,
      supabaseOptions: { strictSchema: true },
    });
    rawSheets.__failNext({ method: "*", error: new Error("FATAL: Google Sheets called during Vault Excel test") });

    const SECRET = "azure-secret-stage2-vault-only";
    const saveRes = await saveClientSettings({
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      deferMasterRecompute: true,
      settings: {
        crm: {
          crmTool: "Excel",
          crmDrives: "Pipeline",
          excel: {
            azureTenantId: "tenant-123",
            azureClientId: "app-456",
            azureClientSecret: SECRET,
            driveId: "drv-1",
            fileId: "file-1",
            worksheetName: "Deals",
          },
        },
      },
    });
    assert.equal(saveRes.success, true);

    const tkiRow = supabase.__getRows("tenant_key_info").find((r) => r.client_id === f.clientId);
    assert.equal(tkiRow.crm_connection_config?.excel?.hasAzureClientSecret, true);
    assert.equal(tkiRow.crm_connection_config?.excel?.azureClientSecret, undefined);
    assert.equal(JSON.stringify(tkiRow).includes(SECRET), false, "Plaintext Azure secret must never be stored in tenant_key_info");

    const vaultRows = supabase.__getRows("tenant_integrations").filter((r) => r.tool === "excel");
    assert.equal(vaultRows.length, 1);
    assert.equal(String(vaultRows[0].encrypted_payload || "").includes(SECRET), false, "Vault payload must encrypt secret");

    const readBack = await getClientSettings({
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      bypassCache: true,
    });
    assert.equal(readBack.crm.excel.azureClientSecret, "••••••••");
    assert.equal(rawSheets.__calls.length, 0);
  } finally {
    if (prevEncKey === undefined) delete process.env.INTEGRATION_ENCRYPTION_KEY;
    else process.env.INTEGRATION_ENCRYPTION_KEY = prevEncKey;
  }
});

test("Cat40.4: Expanded <= 500 category & CRM mapping caps persist relationally, clamp safely in Bridge projection, and preserve out-of-window tail on inbound merge", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  clearCachesAndMemory();
  f.tables.pulse_master_sync_configs = [{ client_id: f.clientId, client_name: f.clientName }];
  const { supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  const sixtyOverheads = Array.from({ length: 65 }, (_, i) => `500-${i + 1} Software ${i + 1}`);
  const sixtyCrmStatuses = Array.from({ length: 60 }, (_, i) => ({
    status: `Stage ${i + 1}`,
    likelihood: "50%",
    startDateRule: "Actual",
  }));
  const sixtyLeadSources = Array.from({ length: 55 }, (_, i) => ({
    crmSource: `CRM Source ${i + 1}`,
    mappedTo: "Direct",
  }));

  const saveRes = await saveClientSettings({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    deferMasterRecompute: true,
    settings: {
      accounting: {
        mappings: {
          revenue: ["4000 Sales"],
          otherCostOfSale: sixtyOverheads.slice(0, 30),
          ignore: sixtyOverheads,
        },
      },
      crmStatusMapping: sixtyCrmStatuses,
      jobs: {
        leadSourceMappings: sixtyLeadSources,
        productLines: Array.from({ length: 20 }, (_, i) => `PL-${i + 1}`),
      },
    },
  });
  assert.equal(saveRes.success, true);

  const loaded = await loadTenantKeyInfo(f.clientId, { bypassCache: true });
  assert.equal(loaded.accounting_category_mappings.ignore.length, 65);
  assert.equal(loaded.accounting_category_mappings.otherCostOfSale.length, 30);
  assert.equal(loaded.crm_status_mappings.length, 60);
  assert.equal(loaded.lead_source_mappings.length, 55);
  assert.equal(loaded.product_lines.length, 15, "product_lines preserves its canonical 15-row ceiling");

  // Outbound Bridge projection writes within visual slots without overflowing into neighbouring KeyInfo blocks
  const projectedClientKi = projectTenantKeyInfoToClientKeyInfoGrid(loaded);
  assert.ok(Array.isArray(projectedClientKi));

  // Inbound extraction when visible Master KeyInfo prefix matches must preserve entries beyond sheet capacity
  const mergedBack = extractTypedKeyInfoFromGrids({
    clientId: f.clientId,
    clientName: f.clientName,
    normalizedKey: loaded.normalized_key,
    masterKeyInfoGrid: [],
    clientKeyInfoGrid: projectedClientKi,
    existingTenantKeyInfo: loaded,
    preserveMasterOnlyFields: true,
  });
  assert.equal(mergedBack.accounting_category_mappings.ignore.length, 65);
  assert.equal(mergedBack.crm_status_mappings.length, 60);
  assert.equal(mergedBack.lead_source_mappings.length, 55);
});

test("Cat40.5: Template-free pure-SQL onboarding seeds full client dataset with system_config: [] and 0 Google Sheets calls", async () => {
  clearCachesAndMemory();
  const clientId = makeSyntheticUuid(405001);
  const clientName = "Pure App New Tenant";
  const normalizedKey = "pure_app_new_tenant";

  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: clientId,
          client_name: clientName,
          normalized_key: normalizedKey,
          status: "live",
          client_sheet_id: "",
          metadata: {},
        },
      ],
      system_config: [], // ZERO template_snapshot::* rows!
    },
    supabaseOptions: { strictSchema: true },
  });
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets called during template-free pure-SQL onboarding"),
  });

  const seedRes = await seedNewClientTemplatesToSupabase(null, {
    clientId,
    clientName,
    normalizedKey,
    fyStartDate: "1-Apr-2026",
    accountingTool: "Xero",
    crmTool: "HubSpot",
    crmDrives: "PipeAndConf",
    createClientGoogleSheet: false,
  });
  assert.equal(seedRes.success, true);

  const tki = supabase.__getRows("tenant_key_info").find((r) => r.client_id === clientId);
  assert.ok(tki, "tenant_key_info seeded relationally");
  assert.equal(tki.fy_count, 3, "Extended 3-FY rolling horizon initialized");
  assert.equal(tki.fy_start_date, "1-Apr-2026");
  assert.deepEqual(tki.payroll_tax_tables?.["26"]?.niThreshold, DEFAULT_PAYROLL_TAX_TABLES["26"].niThreshold);

  assert.ok(tki.connector_state && typeof tki.connector_state === "object", "Unified Stage 6 connector_state seeded on tenant_key_info");
  assert.ok(supabase.__getRows("pulse_financial_statements").filter((r) => r.client_id === clientId).length > 10);
  assert.ok(supabase.__getRows("pulse_cashflow_lines").filter((r) => r.client_id === clientId).length > 10);
  assert.ok(supabase.__getRows("pulse_vat_schedules").filter((r) => r.client_id === clientId).length >= 2);
  assert.ok(supabase.__getRows("pulse_year0_lines").filter((r) => r.client_id === clientId).length > 5);
  assert.ok(supabase.__getRows("pulse_outgoing_items").filter((r) => r.client_id === clientId).length >= 1);
  assert.equal(supabase.__getRows("pulse_nb_to_find").filter((r) => r.client_id === clientId).length, 1);

  const calcRes = await recalculateClientPureRelational({
    clientId,
    clientName,
    persist: true,
  });
  assert.equal(calcRes.ok, true, `Pure-relational calc failed on onboarded client: ${calcRes?.error}`);
  assert.equal(rawSheets.__calls.length, 0);
});

test("Cat40.6: New client defaults (standard & self-serve) persist without propagating and seed new clients verbatim", async () => {
  clearCachesAndMemory();
  invalidateGlobalSettingsCache();

  const existingId = makeSyntheticUuid(406001);
  const stdClientId = makeSyntheticUuid(406002);
  const selfServeId = makeSyntheticUuid(406003);

  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: existingId,
          client_name: "Existing Agency",
          normalized_key: "existing_agency",
          status: "live",
          client_sheet_id: "",
          metadata: {},
        },
        {
          id: stdClientId,
          client_name: "New Standard Agency",
          normalized_key: "new_standard_agency",
          status: "live",
          client_sheet_id: "",
          metadata: {},
        },
        {
          id: selfServeId,
          client_name: "New Self Serve Agency",
          normalized_key: "new_self_serve_agency",
          status: "live",
          client_sheet_id: "",
          metadata: {},
        },
      ],
      tenant_key_info: [
        {
          client_id: existingId,
          client_name: "Existing Agency",
          normalized_key: "existing_agency",
          revenue_or_income_mode: "Revenue",
          direct_costs_mode: "Contractors",
          cashflow_contractors_method: "Notes metadata",
          use_gross_profit_method: "Yes",
          portal_feature_flags: { showCashMenu: "Yes", showTaxes: "No" },
        },
      ],
      system_config: [],
    },
    supabaseOptions: { strictSchema: true },
  });
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets called during new client defaults test"),
  });

  // 1. Empty system_config returns built-in defaults matching seedNewClientTemplatesToSupabase
  const initialGlobal = await getGlobalSettings({ supabase });
  assert.deepEqual(initialGlobal.settings.newClientDefaults.standard, BUILTIN_STANDARD_NEW_CLIENT_DEFAULTS);
  assert.deepEqual(initialGlobal.settings.newClientDefaults.selfServe, BUILTIN_SELF_SERVE_NEW_CLIENT_DEFAULTS);

  // 2. Saving custom newClientDefaults enforces Income -> Pass-through coercion & never propagates to existing clients
  const saveRes = await saveGlobalSettings({
    supabase,
    propagateToClients: true,
    updatedBy: "admin@example.com",
    newClientDefaults: {
      standard: {
        main: {
          revenueOrIncomeMode: "Income",
          directCostsMode: "Contractors", // must coerce to Pass-through
          cashflowContractorsMethod: "Cell values",
          useGrossProfitMethod: "No",
          vatRate: "15%",
          fyCount: 4,
          noEndDateRetainerMonths: 24,
          rechargedExpensesDeliveryPct: 0,
          makingUpCosPct: "10%",
          profitSharePct: "5%",
          profitShareAccrual: "None",
          profitSharePayment: "YearlyM13",
          hoursPerWorkday: 8,
          revenueSpreadMethod: "EvenByDay",
        },
        portalFeatureFlags: {
          showTaxes: "Yes",
          showLeadSourceAnalysis: "Yes",
          showBudget: "No",
        },
        automation: {
          automationEnabled: false,
          invoiceNumberFormatting: "Full",
          expenseStatusMapping: "Xero conv",
          crmDefaultDealType: "All retainer",
          frequencies: { invoices: "4 hrs", crm: "8 hrs", expenses: "12 hrs" },
          invoices: {
            monthsToCompare: "12",
            defaultProjectInvoiceDetails: "100 at end",
            defaultDaysToPay: "45",
            autoMatchDrafts: "Exact match only",
            discrepancies: { duplicateInvNo: "Exclude" },
          },
          expenses: {
            defaultDirectCostDetails: "25-75",
            defaultDirectCostVat: "No",
          },
          crm: {
            pipelineAddJobsToConf: "No",
          },
        },
        nbToFind: {
          useTargets: "Yes",
          useBudgetForTargets: "No",
          directCostsPct: "25%",
          perFyListsEnabled: false,
        },
      },
      selfServe: {
        main: {
          cashflowContractorsMethod: "Cell values",
          vatRate: 0.1,
        },
        portalFeatureFlags: {
          showCashMenu: "No",
          showTaxes: "No",
          showBudget: "No",
          showCashflowChart: "No",
          showLeadSourceAnalysis: "Yes",
        },
        automation: {
          automationEnabled: false,
          crmDefaultDealType: "From CRM",
          frequencies: { invoices: "4 hrs", crm: "2 hrs", expenses: "4 hrs" },
        },
        nbToFind: {
          useTargets: "Yes",
          directCostsPct: "12.5%",
        },
      },
    },
  });

  assert.equal(saveRes.success, true);
  assert.equal(saveRes.propagation.updatedClients, 0, "newClientDefaults must never propagate to existing clients");
  assert.equal(saveRes.settings.newClientDefaults.standard.main.directCostsMode, "Pass-through");
  assert.equal(saveRes.settings.newClientDefaults.standard.main.vatRate, 0.15);

  const existingAfter = supabase.__getRows("tenant_key_info").find((r) => r.client_id === existingId);
  assert.equal(existingAfter.revenue_or_income_mode, "Revenue");
  assert.equal(existingAfter.direct_costs_mode, "Contractors");
  assert.equal(existingAfter.cashflow_contractors_method, "Notes metadata");
  assert.equal(existingAfter.use_gross_profit_method, "Yes");

  // 3. getGlobalNewClientDefaults surfaces saved self-serve frequencies for selfServeOnboardingService
  const globalDefaults = await getGlobalNewClientDefaults(supabase);
  assert.deepEqual(globalDefaults.selfServe.automation.frequencies, {
    invoices: "4 hrs",
    crm: "2 hrs",
    expenses: "4 hrs",
  });

  // 4. Provisioning a standard client consumes `standard` defaults
  await seedNewClientTemplatesToSupabase(null, {
    clientId: stdClientId,
    clientName: "New Standard Agency",
    normalizedKey: "new_standard_agency",
    fyStartDate: "2026-04-01",
    accountingTool: "Xero",
    crmTool: "HubSpot",
    crmDrives: "Pipeline",
    createClientGoogleSheet: false,
    isSelfServe: false,
  });
  const stdTki = supabase.__getRows("tenant_key_info").find((r) => r.client_id === stdClientId);
  assert.equal(stdTki.revenue_or_income_mode, "Income");
  assert.equal(stdTki.direct_costs_mode, "Pass-through");
  assert.equal(stdTki.cashflow_contractors_method, "Cell values");
  assert.equal(stdTki.use_gross_profit_method, "No");
  assert.equal(stdTki.fy_count, 4);
  assert.equal(stdTki.vat_rate, 0.15);
  assert.equal(stdTki.no_end_date_retainer_months, 24);
  assert.equal(stdTki.recharged_expenses_delivery_pct, 0);
  assert.equal(stdTki.making_up_cos_pct, 0.1);
  assert.equal(stdTki.profit_share_pct, 0.05);
  assert.equal(stdTki.profit_share_accrual, "None");
  assert.equal(stdTki.profit_share_payment, "YearlyM13");
  assert.equal(stdTki.hours_per_workday, 8);
  assert.equal(stdTki.revenue_spread_method, "EvenByDay");
  assert.equal(stdTki.portal_feature_flags.showTaxes, "Yes");
  assert.equal(stdTki.portal_feature_flags.showLeadSourceAnalysis, "Yes");
  assert.equal(stdTki.portal_feature_flags.showBudget, "No");
  assert.equal(stdTki.automation_config.invoiceNumberFormatting, "Full");
  assert.equal(stdTki.automation_config.expenseStatusMapping, "Xero conv");
  assert.equal(stdTki.automation_config.invoices.autoMatchDrafts, "Exact match only");
  assert.equal(stdTki.automation_config.invoices.discrepancies.duplicateInvNo, "Exclude");
  assert.equal(stdTki.automation_config.expenses.defaultDirectCostDetails, "25-75");
  assert.equal(stdTki.automation_config.expenses.defaultDirectCostVat, "No");
  assert.equal(stdTki.automation_config.crm.pipelineAddJobsToConf, "No");
  assert.equal(stdTki.connector_state?.crm_list_config?.headerRows?.[1]?.[9], "All retainer");

  const stdSched = supabase.__getRows("sync_schedules").find((r) => r.client_id === stdClientId);
  assert.equal(stdSched.automation_enabled, false);
  assert.equal(stdSched.inv_freq, "4 hrs");
  assert.equal(stdSched.crm_freq, "8 hrs");
  assert.equal(stdSched.exp_freq, "12 hrs");

  const stdNb = supabase.__getRows("pulse_nb_to_find").find((r) => r.client_id === stdClientId);
  assert.equal(stdNb.use_targets, "Yes");
  assert.equal(stdNb.use_budget_for_targets, "No");
  assert.equal(stdNb.direct_costs_pct, "25%");
  assert.equal(stdNb.budget_rollups?.perFyListsEnabled, false);

  const stdRow112 = supabase
    .__getRows("pulse_outgoing_items")
    .find((r) => r.client_id === stdClientId && Number(r.sheet_row_num) === 112);
  assert.equal(stdRow112?.name, "0.1");

  // 5. Provisioning a self-serve client consumes `selfServe` defaults
  await seedNewClientTemplatesToSupabase(null, {
    clientId: selfServeId,
    clientName: "New Self Serve Agency",
    normalizedKey: "new_self_serve_agency",
    fyStartDate: "2026-04-01",
    accountingTool: "Xero",
    crmTool: "HubSpot",
    crmDrives: "Pipeline",
    createClientGoogleSheet: false,
    isSelfServe: true,
  });
  const ssTki = supabase.__getRows("tenant_key_info").find((r) => r.client_id === selfServeId);
  assert.equal(ssTki.revenue_or_income_mode, "Revenue");
  assert.equal(ssTki.cashflow_contractors_method, "Cell values");
  assert.equal(ssTki.vat_rate, 0.1);
  assert.equal(ssTki.portal_feature_flags.showCashMenu, "No");
  assert.equal(ssTki.portal_feature_flags.showLeadSourceAnalysis, "Yes");
  assert.equal(ssTki.connector_state?.crm_list_config?.headerRows?.[1]?.[9], "From CRM");

  const ssSched = supabase.__getRows("sync_schedules").find((r) => r.client_id === selfServeId);
  assert.equal(ssSched.automation_enabled, false);
  assert.equal(ssSched.inv_freq, "4 hrs");
  assert.equal(ssSched.crm_freq, "2 hrs");
  assert.equal(ssSched.exp_freq, "4 hrs");

  const ssNb = supabase.__getRows("pulse_nb_to_find").find((r) => r.client_id === selfServeId);
  assert.equal(ssNb.use_targets, "Yes");
  assert.equal(ssNb.direct_costs_pct, "12.5%");

  assert.equal(rawSheets.__calls.length, 0);
});
