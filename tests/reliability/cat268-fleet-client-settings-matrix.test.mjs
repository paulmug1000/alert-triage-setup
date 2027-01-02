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
const { makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");
const { invalidateSheetContextCache } = await import("../../services/masterEngineCore.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateGlobalSettingsCache } = await import("../../services/globalSettingsService.js");
const {
  getFleetClientSettingsMatrix,
  applyFleetClientSettingsUpdates,
} = await import("../../services/fleetClientSettingsService.js");
const { default: fleetSettingsHandler } = await import(
  "../../pages/api/pma/fleet-client-settings.js"
);
const {
  createSessionForVerifiedEmail,
} = await import("../../services/authService.js");

function clearCaches() {
  invalidateSheetContextCache();
  invalidateMasterEngineCache();
  invalidateTenantKeyInfoCache();
  invalidateGlobalSettingsCache();
}

function makeMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[k] = v;
    },
    getHeader(k) {
      return this.headers[k];
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

function seedThreeClients() {
  const c1Id = makeSyntheticUuid(268001);
  const c2Id = makeSyntheticUuid(268002);
  const archivedId = makeSyntheticUuid(268003);

  return {
    c1Id,
    c2Id,
    archivedId,
    seed: {
      clients: [
        {
          id: c1Id,
          client_name: "Alpha Studio",
          normalized_key: "alpha_studio",
          status: "live",
          master_sheet_id: "sb-master-alpha_studio",
          client_sheet_id: "sb-client-alpha_studio",
          metadata: {
            phase9_calc_mode: "pure_relational",
            grid_storage_retired: true,
            sheet_bridge_mode: "off",
            setupMode: false,
            pulseLive: true,
          },
        },
        {
          id: c2Id,
          client_name: "Beta SelfServe",
          normalized_key: "beta_selfserve",
          status: "live",
          master_sheet_id: "sb-master-beta_selfserve",
          client_sheet_id: "sb-client-beta_selfserve",
          metadata: {
            phase9_calc_mode: "pure_relational",
            grid_storage_retired: true,
            sheet_bridge_mode: "off",
            selfServeEdition: true,
            setupMode: true,
            pulseLive: false,
          },
        },
        {
          id: archivedId,
          client_name: "Archived OldCo",
          normalized_key: "archived_oldco",
          status: "archived",
          master_sheet_id: "sb-master-archived_oldco",
          client_sheet_id: "sb-client-archived_oldco",
          metadata: {},
        },
      ],
      tenant_key_info: [
        {
          client_id: c1Id,
          client_name: "Alpha Studio",
          normalized_key: "alpha_studio",
          fy_start_date: "2026-04-01",
          fy_count: 3,
          primary_currency: "GBP",
          currency_symbol: "£",
          thousands_separator: ",",
          vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
          vat_payment_scheme: "Accrual",
          vat_rate: 0.2,
          paye_cycle: "Monthly",
          employment_allowance_eligible: "No",
          employment_allowance_amount: 0,
          cashflow_contractors_method: "Notes metadata",
          use_gross_profit_method: "Yes",
          revenue_spread_method: "EvenByMonth",
          uneven_split: "Yes",
          hours_per_workday: 7.5,
          personal_income_tax_managed: "Yes",
          external_sheet_linking: "No",
          revenue_or_income_mode: "Revenue",
          direct_costs_mode: "Contractors",
          tax_payment_method: "Standard",
          profit_share_pct: 0,
          profit_share_accrual: "Monthly",
          profit_share_payment: "None",
          making_up_cos_pct: 0,
          job_costing_style: "Standard",
          standard_charge_out_rate: 2750,
          contractor_day_rate: 2000,
          accounting_tool: "Xero",
          crm_tool: "HubSpot",
          crm_drives: "Pipeline",
          recharged_expenses_delivery_pct: 1,
          no_end_date_retainer_months: 18,
          date_adjustment_rules: { noEndDateRetainerMonths: 18 },
          kpi_colour_rules: {
            grossProfit: { greenAbove: 0.5, orangeAbove: 0.45 },
            overheads: { redAbove: 0.3, greenAbove: 0 },
            operatingProfit: { greenAbove: 0.15, orangeAbove: 0.05 },
            staffCostsRatio: { redAbove: 0.7, orangeAbove: 0.65, greenAbove: 0.55 },
          },
          automation_config: {
            invoiceNumberFormatting: "StripPre",
            frequencies: { invoices: "Daily", crm: "Daily", expenses: "Daily" },
            invoices: { monthsToCompare: "6", monthsForOthers: "6", handlingMethod: "Look for slot" },
            expenses: { monthsToCompare: "6", monthsForOthers: "6", handlingMethod: "Look for slot" },
            crm: { monthsToCompare: "6", pipelineAddJobsToConf: "Yes" },
          },
          portal_feature_flags: {
            showStaffCostsRatio: "Yes",
            showCashMenu: "Yes",
            showBudget: "Yes",
            showTaxes: "No",
            showCashflowChart: "Yes",
            showLast12MonthsChart: "Yes",
            showTrendlines: "Yes",
            showLeadSourceAnalysis: "No",
            showExpansionBreakdowns: "Yes",
          },
          tracked_bank_accounts: ["Main Current"],
          product_lines: ["Retainers", "Projects"],
          connector_state: {
            crm_list_config: {
              rowCount: 3,
              headerRows: [[], ["", "", "", "", "", "", "", "", "", "From CRM"]],
            },
          },
          key_info_extra: { kpiParentFormula: true },
        },
        {
          client_id: c2Id,
          client_name: "Beta SelfServe",
          normalized_key: "beta_selfserve",
          fy_start_date: "2026-04-01",
          fy_count: 3,
          primary_currency: "GBP",
          currency_symbol: "£",
          thousands_separator: ",",
          vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
          vat_payment_scheme: "Cash",
          vat_rate: 0.2,
          paye_cycle: "Monthly",
          employment_allowance_eligible: "No",
          employment_allowance_amount: 0,
          cashflow_contractors_method: "Notes metadata",
          use_gross_profit_method: "Yes",
          revenue_spread_method: "EvenByMonth",
          uneven_split: "Yes",
          hours_per_workday: 7.5,
          personal_income_tax_managed: "Yes",
          external_sheet_linking: "No",
          revenue_or_income_mode: "Income",
          direct_costs_mode: "Pass-through",
          tax_payment_method: "Standard",
          profit_share_pct: 0,
          profit_share_accrual: "Monthly",
          profit_share_payment: "None",
          making_up_cos_pct: 0,
          job_costing_style: "Standard",
          standard_charge_out_rate: 2750,
          contractor_day_rate: 2000,
          accounting_tool: "Xero",
          crm_tool: "None",
          crm_drives: "NA",
          recharged_expenses_delivery_pct: 1,
          no_end_date_retainer_months: 18,
          date_adjustment_rules: { noEndDateRetainerMonths: 18 },
          automation_config: {
            invoiceNumberFormatting: "StripPre",
            frequencies: { invoices: "2 hrs", crm: "1 hr", expenses: "2 hrs" },
          },
          portal_feature_flags: {
            showStaffCostsRatio: "Yes",
            showCashMenu: "No",
            showBudget: "No",
            showTaxes: "No",
            showCashflowChart: "No",
            showLast12MonthsChart: "Yes",
            showTrendlines: "Yes",
            showLeadSourceAnalysis: "No",
            showExpansionBreakdowns: "Yes",
          },
          connector_state: {
            crm_list_config: {
              rowCount: 3,
              headerRows: [[], ["", "", "", "", "", "", "", "", "", "All project"]],
            },
          },
          key_info_extra: { kpiParentFormula: true },
        },
      ],
      sync_schedules: [
        {
          client_id: c1Id,
          client_name: "Alpha Studio",
          automation_enabled: true,
          inv_freq: "Daily",
          crm_freq: "Daily",
          exp_freq: "Daily",
        },
        {
          client_id: c2Id,
          client_name: "Beta SelfServe",
          automation_enabled: false,
          inv_freq: "2 hrs",
          crm_freq: "1 hr",
          exp_freq: "2 hrs",
        },
      ],
      pulse_nb_to_find: [
        {
          id: makeSyntheticUuid(268201),
          client_id: c1Id,
          client_name: "Alpha Studio",
          use_targets: "No",
          use_budget_for_targets: "Yes",
          direct_costs_pct: "0%",
          budget_rollups: { perFyListsEnabled: true },
        },
        {
          id: makeSyntheticUuid(268202),
          client_id: c2Id,
          client_name: "Beta SelfServe",
          use_targets: "No",
          use_budget_for_targets: "Yes",
          direct_costs_pct: "0%",
          budget_rollups: { perFyListsEnabled: true },
        },
      ],
      pulse_outgoing_items: [
        {
          id: makeSyntheticUuid(268112),
          client_id: c1Id,
          client_name: "Alpha Studio",
          section: "making_up_cos",
          sort_order: 1,
          sheet_row_num: 112,
          name: "0",
          raw_scalars: { "0": "0" },
        },
      ],
      system_config: [],
    },
  };
}

test("Cat268.1: getFleetClientSettingsMatrix loads non-archived clients with zero Sheets calls and hides sheet IDs", async () => {
  clearCaches();
  const { seed, c1Id, c2Id } = seedThreeClients();
  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: seed,
    supabaseOptions: { strictSchema: true },
  });
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets called during fleet settings matrix read"),
  });

  const matrix = await getFleetClientSettingsMatrix({ supabase });
  assert.equal(matrix.clients.length, 2, "Archived clients must be excluded");

  const alpha = matrix.clients.find((c) => c.clientId === c1Id);
  const beta = matrix.clients.find((c) => c.clientId === c2Id);
  assert.ok(alpha && beta);

  // Never expose raw sheet IDs to the browser
  assert.equal("master_sheet_id" in alpha, false);
  assert.equal("client_sheet_id" in alpha, false);
  assert.equal("masterSheetId" in alpha, false);
  assert.equal("clientSheetId" in alpha, false);

  assert.equal(alpha.isSelfServe, false);
  assert.equal(alpha.values["customisation.revenueFocus"], "Revenue");
  assert.equal(alpha.values["main.vatRate"], "20%");
  assert.equal(alpha.values["crm.defaultDealType"], "From CRM");
  assert.equal(alpha.values["automation.automationEnabled"], "Yes");
  assert.equal(alpha.values["automation.frequencies.invoices"], "Daily");
  assert.equal(alpha.summaries["accounting.cashBankAccountsSummary"], "1 linked");
  assert.equal(alpha.summaries["jobs.productLinesSummary"], "2 lines / 0 map");
  assert.equal(alpha.summaries["customisation.kpiModeSummary"], "Global default");

  assert.equal(beta.isSelfServe, true);
  assert.equal(beta.isSetupMode, true);
  assert.equal(beta.values["main.vatPaymentScheme"], "Cash");
  assert.equal(beta.values["customisation.revenueFocus"], "Income");
  assert.equal(beta.values["customisation.directCostsMode"], "Pass-through");
  assert.equal(beta.values["crm.defaultDealType"], "All project");
  assert.equal(beta.values["automation.automationEnabled"], "No");
  assert.equal(beta.values["pulse.showCashMenu"], "No");

  assert.equal(rawSheets.__calls.length, 0);
});

test("Cat268.2: applyFleetClientSettingsUpdates applies single & bulk edits across all storage tables", async () => {
  clearCaches();
  const { seed, c1Id, c2Id } = seedThreeClients();
  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: seed,
    supabaseOptions: { strictSchema: true },
  });
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets called during fleet settings bulk update"),
  });

  const res = await applyFleetClientSettingsUpdates({
    supabase,
    updatedBy: "admin@example.com",
    updatesByClient: [
      {
        clientId: c1Id,
        clientName: "Alpha Studio",
        changes: {
          "main.personalIncomeTaxManaged": "No",
          "customisation.makingUpCostOfSalePercent": "12%",
          "crm.defaultDealType": "All retainer",
          "automation.automationEnabled": "No",
          "automation.frequencies.invoices": "4 hrs",
          "nbToFind.useTargets": "Yes",
          "nbToFind.useBudgetForTargets": "No",
          "nbToFind.directCostsPct": "15%",
          "nbToFind.perFyListsEnabled": "No",
          "pulse.showTaxes": "Yes",
        },
      },
      {
        clientId: c2Id,
        clientName: "Beta SelfServe",
        changes: {
          "pulse.showLeadSourceAnalysis": "Yes",
          "main.contractorsHandling": "Cell values",
        },
      },
    ],
  });

  assert.equal(res.success, true);
  assert.equal(res.updatedClients, 2);
  assert.equal(res.totalFieldChanges, 12);
  assert.equal(res.failedClients.length, 0);

  const alphaTki = supabase.__getRows("tenant_key_info").find((r) => r.client_id === c1Id);
  assert.equal(alphaTki.personal_income_tax_managed, "No");
  assert.equal(alphaTki.making_up_cos_pct, 0.12);
  assert.equal(alphaTki.portal_feature_flags.showTaxes, "Yes");
  assert.equal(alphaTki.connector_state?.crm_list_config?.headerRows?.[1]?.[9], "All retainer");
  assert.equal(alphaTki.crm_field_mappings?.projectRetainer?.formatRule, "All retainer");

  const alphaSched = supabase.__getRows("sync_schedules").find((r) => r.client_id === c1Id);
  assert.equal(alphaSched.automation_enabled, false);
  assert.equal(alphaSched.inv_freq, "4 hrs");

  const alphaNb = supabase.__getRows("pulse_nb_to_find").find((r) => r.client_id === c1Id);
  assert.equal(alphaNb.use_targets, "Yes");
  assert.equal(alphaNb.use_budget_for_targets, "No");
  assert.equal(alphaNb.direct_costs_pct, "15%");
  assert.equal(alphaNb.budget_rollups?.perFyListsEnabled, false);

  const betaTki = supabase.__getRows("tenant_key_info").find((r) => r.client_id === c2Id);
  assert.equal(betaTki.portal_feature_flags.showLeadSourceAnalysis, "Yes");
  assert.equal(betaTki.cashflow_contractors_method, "Cell values");

  assert.equal(rawSheets.__calls.length, 0);
});

test("Cat268.3: Cross-field invariants, readonly rejection, and unknown key guards", async () => {
  clearCaches();
  const { seed, c1Id, c2Id } = seedThreeClients();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: seed,
    supabaseOptions: { strictSchema: true },
  });

  // Reject read-only link key
  await assert.rejects(
    () =>
      applyFleetClientSettingsUpdates({
        supabase,
        updatesByClient: [
          {
            clientId: c1Id,
            clientName: "Alpha Studio",
            changes: { "main.pulseStartDate": "2027-04-01" },
          },
        ],
      }),
    (err) => err.statusCode === 400
  );

  // Reject unknown key
  await assert.rejects(
    () =>
      applyFleetClientSettingsUpdates({
        supabase,
        updatesByClient: [
          {
            clientId: c1Id,
            clientName: "Alpha Studio",
            changes: { "notARealSetting.foo": "bar" },
          },
        ],
      }),
    (err) => err.statusCode === 400
  );

  // Cross-field: Beta is in Income mode -> Contractors skipped; Alpha switches to Income -> coerced to Pass-through
  const res = await applyFleetClientSettingsUpdates({
    supabase,
    updatesByClient: [
      {
        clientId: c1Id,
        clientName: "Alpha Studio",
        changes: {
          "customisation.revenueFocus": "Income",
          "customisation.directCostsMode": "Contractors",
        },
      },
      {
        clientId: c2Id,
        clientName: "Beta SelfServe",
        changes: {
          "customisation.directCostsMode": "Contractors",
        },
      },
    ],
  });

  assert.equal(res.updatedClients, 1);
  assert.equal(res.skipped.length, 1);
  assert.equal(res.skipped[0].clientName, "Beta SelfServe");
  assert.equal(res.skipped[0].settingId, "customisation.directCostsMode");

  const alphaTki = supabase.__getRows("tenant_key_info").find((r) => r.client_id === c1Id);
  assert.equal(alphaTki.revenue_or_income_mode, "Income");
  assert.equal(alphaTki.direct_costs_mode, "Pass-through");

  const betaTki = supabase.__getRows("tenant_key_info").find((r) => r.client_id === c2Id);
  assert.equal(betaTki.direct_costs_mode, "Pass-through");
});

test("Cat268.4: /api/pma/fleet-client-settings enforces 401/403 auth, Admin role, and read-only session guards", async () => {
  clearCaches();
  const { seed } = seedThreeClients();
  resetOfflineHarness({
    supabaseSeed: {
      ...seed,
      users: [
        {
          email: "member@example.com",
          name: "Member",
          role: "ClientManager",
          status: "Active",
          assigned_clients: ["Alpha Studio"],
          token_version: 1,
        },
        {
          email: "viewer@example.com",
          name: "Viewer",
          role: "ClientUser",
          status: "Active",
          assigned_clients: ["Alpha Studio"],
          token_version: 1,
        },
        {
          email: "admin@example.com",
          name: "Admin",
          role: "Admin",
          status: "Active",
          assigned_clients: ["*"],
          token_version: 1,
        },
      ],
    },
    supabaseOptions: { strictSchema: true },
  });

  // 1. Unauthenticated -> 401
  const res401 = makeMockRes();
  await fleetSettingsHandler({ method: "GET", headers: {}, cookies: {} }, res401);
  assert.equal(res401.statusCode, 401);

  // 2. Non-admin -> 403
  const memberLoginRes = makeMockRes();
  await createSessionForVerifiedEmail("member@example.com", memberLoginRes, "Google");
  const memberCookie = (Array.isArray(memberLoginRes.getHeader("Set-Cookie"))
    ? memberLoginRes.getHeader("Set-Cookie")[0]
    : memberLoginRes.getHeader("Set-Cookie") || "").split(";")[0];
  const res403Member = makeMockRes();
  await fleetSettingsHandler(
    {
      method: "GET",
      headers: { host: "app.pulsedashboard.co.uk", cookie: memberCookie },
      cookies: {},
    },
    res403Member
  );
  assert.equal(res403Member.statusCode, 403);

  // 3. Admin EmailOTP is refused by authService (read-only/OTP cannot obtain Admin write session)
  //    and non-admin read-only POST returns 403.
  const roAdminRes = makeMockRes();
  const roAdminOut = await createSessionForVerifiedEmail("admin@example.com", roAdminRes, "EmailOTP");
  assert.equal(roAdminOut.success, false);

  const roViewerRes = makeMockRes();
  await createSessionForVerifiedEmail("viewer@example.com", roViewerRes, "EmailOTP");
  const roViewerCookie = (Array.isArray(roViewerRes.getHeader("Set-Cookie"))
    ? roViewerRes.getHeader("Set-Cookie")[0]
    : roViewerRes.getHeader("Set-Cookie") || "").split(";")[0];
  const res403Ro = makeMockRes();
  await fleetSettingsHandler(
    {
      method: "POST",
      headers: {
        host: "app.pulsedashboard.co.uk",
        origin: "https://app.pulsedashboard.co.uk",
        cookie: roViewerCookie,
      },
      cookies: {},
      body: { updatesByClient: [] },
    },
    res403Ro
  );
  assert.equal(res403Ro.statusCode, 403);

  // 4. Admin GET -> 200
  const adminLoginRes = makeMockRes();
  await createSessionForVerifiedEmail("admin@example.com", adminLoginRes, "Google");
  const adminCookie = (Array.isArray(adminLoginRes.getHeader("Set-Cookie"))
    ? adminLoginRes.getHeader("Set-Cookie")[0]
    : adminLoginRes.getHeader("Set-Cookie") || "").split(";")[0];
  const res200 = makeMockRes();
  await fleetSettingsHandler(
    {
      method: "GET",
      headers: { host: "app.pulsedashboard.co.uk", cookie: adminCookie },
      cookies: {},
    },
    res200
  );
  assert.equal(res200.statusCode, 200);
  assert.equal(res200.body?.success, true);
  assert.equal(res200.body?.clients?.length, 2);

  // 5. Admin POST with unknown key -> 400
  const res400 = makeMockRes();
  await fleetSettingsHandler(
    {
      method: "POST",
      headers: {
        host: "app.pulsedashboard.co.uk",
        origin: "https://app.pulsedashboard.co.uk",
        cookie: adminCookie,
      },
      cookies: {},
      body: {
        updatesByClient: [
          {
            clientId: seed.clients[0].id,
            clientName: "Alpha Studio",
            changes: { "invalid.key": "x" },
          },
        ],
      },
    },
    res400
  );
  assert.equal(res400.statusCode, 400);

  // 6. Admin POST with templateUpdates -> 200 and refreshed matrix.templates
  const resTpl200 = makeMockRes();
  await fleetSettingsHandler(
    {
      method: "POST",
      headers: {
        host: "app.pulsedashboard.co.uk",
        origin: "https://app.pulsedashboard.co.uk",
        cookie: adminCookie,
      },
      cookies: {},
      body: {
        updatesByClient: [],
        templateUpdates: {
          selfServe: {
            "pulse.showCashMenu": "Yes",
            "automation.frequencies.crm": "4 hrs",
          },
        },
      },
    },
    resTpl200
  );
  assert.equal(resTpl200.statusCode, 200);
  assert.equal(resTpl200.body?.success, true);
  assert.equal(resTpl200.body?.updatedTemplates, 1);
  assert.equal(resTpl200.body?.totalTemplateFieldChanges, 2);
  assert.equal(resTpl200.body?.updatedClients, 0);
  const refreshedSelfServeTpl = resTpl200.body?.matrix?.templates?.find(
    (t) => t.templateKey === "selfServe"
  );
  assert.equal(refreshedSelfServeTpl?.values?.["pulse.showCashMenu"], "Yes");
  assert.equal(refreshedSelfServeTpl?.values?.["automation.frequencies.crm"], "4 hrs");
});

test("Cat268.5: getFleetClientSettingsMatrix returns Standard and Self-serve template columns with zero Sheets calls", async () => {
  clearCaches();
  const { seed } = seedThreeClients();
  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: seed,
    supabaseOptions: { strictSchema: true },
  });
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets called during template matrix read"),
  });

  const matrix = await getFleetClientSettingsMatrix({ supabase });
  assert.equal(Array.isArray(matrix.templates), true);
  assert.equal(matrix.templates.length, 2);

  const [stdTpl, ssTpl] = matrix.templates;
  assert.equal(stdTpl.clientId, "__template_standard__");
  assert.equal(stdTpl.clientId.includes(":"), false);
  assert.equal(stdTpl.templateKey, "standard");
  assert.equal(stdTpl.clientName, "Standard new client");
  assert.equal(stdTpl.isTemplate, true);
  assert.equal(stdTpl.isSelfServe, false);
  assert.equal(stdTpl.values["pulse.showCashMenu"], "Yes");
  assert.equal(stdTpl.values["automation.automationEnabled"], "Yes");
  assert.equal(stdTpl.values["crm.defaultDealType"], "From CRM");
  assert.equal(stdTpl.values["customisation.kpiModeSummary"], "Global default");
  assert.equal(stdTpl.values["kpi.grossProfit.greenAbove"], "49.5%");
  assert.equal(stdTpl.values["accounting.toolInUse"], "");
  assert.equal(stdTpl.values["main.pulseStartDate"], "");

  assert.equal(ssTpl.clientId, "__template_self_serve__");
  assert.equal(ssTpl.clientId.includes(":"), false);
  assert.equal(ssTpl.templateKey, "selfServe");
  assert.equal(ssTpl.clientName, "Self-serve new client");
  assert.equal(ssTpl.isTemplate, true);
  assert.equal(ssTpl.isSelfServe, true);
  assert.equal(ssTpl.values["pulse.showCashMenu"], "No");
  assert.equal(ssTpl.values["automation.automationEnabled"], "No");
  assert.equal(ssTpl.values["crm.defaultDealType"], "All project");
  assert.equal(ssTpl.values["accounting.toolInUse"], "");

  assert.equal(rawSheets.__calls.length, 0);
});

test("Cat268.6: template-only updates persist exact types without mutating existing clients", async () => {
  clearCaches();
  const { seed, c1Id, c2Id } = seedThreeClients();
  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: seed,
    supabaseOptions: { strictSchema: true },
  });
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets called during template-only update"),
  });

  const beforeAlphaTki = structuredClone(
    supabase.__getRows("tenant_key_info").find((r) => r.client_id === c1Id)
  );
  const beforeBetaSched = structuredClone(
    supabase.__getRows("sync_schedules").find((r) => r.client_id === c2Id)
  );
  const beforeAlphaNb = structuredClone(
    supabase.__getRows("pulse_nb_to_find").find((r) => r.client_id === c1Id)
  );

  const res = await applyFleetClientSettingsUpdates({
    supabase,
    updatedBy: "admin@example.com",
    updatesByClient: [],
    templateUpdates: {
      standard: {
        "main.fyCount": "5",
        "main.vatRate": "15%",
        "jobs.jobCostingPct": "25%",
        "accounting.rechargedExpensesDeliveryPct": "0%",
        "automation.automationEnabled": "No",
        "nbToFind.perFyListsEnabled": "No",
        "nbToFind.directCostsPct": "12%",
        "crm.defaultDealType": "All retainer",
      },
    },
  });

  assert.equal(res.success, true);
  assert.equal(res.updatedClients, 0);
  assert.equal(res.totalFieldChanges, 0);
  assert.equal(res.updatedTemplates, 1);
  assert.equal(res.totalTemplateFieldChanges, 8);
  assert.equal(res.failedClients.length, 0);

  const cfgRow = supabase
    .__getRows("system_config")
    .find((r) => r.key === "pulse_global_settings");
  const stdCfg = cfgRow?.value?.newClientDefaults?.standard;
  assert.ok(stdCfg);
  assert.equal(stdCfg.main.fyCount, 5);
  assert.equal(stdCfg.main.vatRate, 0.15);
  assert.equal(stdCfg.main.jobCostingPct, 0.25);
  assert.equal(stdCfg.main.useDirectContractorCosts, "Yes");
  assert.equal(stdCfg.main.rechargedExpensesDeliveryPct, 0);
  assert.equal(stdCfg.automation.automationEnabled, false);
  assert.equal(stdCfg.automation.crmDefaultDealType, "All retainer");
  assert.equal(stdCfg.nbToFind.perFyListsEnabled, false);
  assert.equal(stdCfg.nbToFind.directCostsPct, "12%");
  // Untouched fields preserved
  assert.equal(stdCfg.automation.crm.monthsForOthers, "6");

  // Existing clients must remain untouched
  assert.deepEqual(
    supabase.__getRows("tenant_key_info").find((r) => r.client_id === c1Id),
    beforeAlphaTki
  );
  assert.deepEqual(
    supabase.__getRows("sync_schedules").find((r) => r.client_id === c2Id),
    beforeBetaSched
  );
  assert.deepEqual(
    supabase.__getRows("pulse_nb_to_find").find((r) => r.client_id === c1Id),
    beforeAlphaNb
  );
  assert.equal(rawSheets.__calls.length, 0);
});

test("Cat268.7: combined templateUpdates + updatesByClient succeeds and template guards reject invalid payloads", async () => {
  clearCaches();
  const { seed, c1Id } = seedThreeClients();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: seed,
    supabaseOptions: { strictSchema: true },
  });

  // Unknown template key
  await assert.rejects(
    () =>
      applyFleetClientSettingsUpdates({
        supabase,
        templateUpdates: { enterprise: { "main.vatRate": "10%" } },
      }),
    (err) => err.statusCode === 400
  );

  // Prototype key
  await assert.rejects(
    () =>
      applyFleetClientSettingsUpdates({
        supabase,
        templateUpdates: JSON.parse('{"__proto__":{"main.vatRate":"10%"}}'),
      }),
    (err) => err.statusCode === 400
  );

  // Non-template settings rejected
  for (const forbidden of [
    "accounting.toolInUse",
    "kpi.grossProfit.greenAbove",
    "main.pulseStartDate",
  ]) {
    await assert.rejects(
      () =>
        applyFleetClientSettingsUpdates({
          supabase,
          templateUpdates: { standard: { [forbidden]: "x" } },
        }),
      (err) => err.statusCode === 400
    );
  }

  // Cross-field invariants on templates
  await assert.rejects(
    () =>
      applyFleetClientSettingsUpdates({
        supabase,
        templateUpdates: {
          standard: {
            "customisation.revenueFocus": "Income",
            "customisation.useDirectPassthroughCosts": "No",
          },
        },
      }),
    (err) => err.statusCode === 400
  );
  await assert.rejects(
    () =>
      applyFleetClientSettingsUpdates({
        supabase,
        templateUpdates: {
          standard: {
            "jobs.jobCostingPct": "10%",
            "customisation.useDirectContractorCosts": "No",
          },
        },
      }),
    (err) => err.statusCode === 400
  );

  // Combined template + client update
  const combined = await applyFleetClientSettingsUpdates({
    supabase,
    updatedBy: "admin@example.com",
    templateUpdates: {
      selfServe: { "pulse.showTaxes": "Yes" },
    },
    updatesByClient: [
      {
        clientId: c1Id,
        clientName: "Alpha Studio",
        changes: { "pulse.showTaxes": "Yes" },
      },
    ],
  });
  assert.equal(combined.success, true);
  assert.equal(combined.updatedTemplates, 1);
  assert.equal(combined.updatedClients, 1);
  assert.equal(
    combined.matrix.templates.find((t) => t.templateKey === "selfServe")?.values?.["pulse.showTaxes"],
    "Yes"
  );
  assert.equal(
    combined.matrix.clients.find((c) => c.clientId === c1Id)?.values?.["pulse.showTaxes"],
    "Yes"
  );
});

test("Cat268.8: FleetClientSettingsMatrixView renders no spreadsheet cell references", () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const viewSrc = fs.readFileSync(
    path.resolve(baseDir, "../../components/FleetClientSettingsMatrixView.jsx"),
    "utf8"
  );
  const tableSrc = fs.readFileSync(
    path.resolve(baseDir, "../../components/globalSettings/FleetMatrixTableSection.jsx"),
    "utf8"
  );
  assert.equal(viewSrc.includes("field.cellRef"), false, "field.cellRef must not be referenced in matrix view");
  assert.equal(tableSrc.includes("field.cellRef"), false, "field.cellRef must not be referenced in matrix table section");
  assert.equal(/cell ref/i.test(viewSrc), false, "Placeholder/copy must not mention cell ref");
  assert.equal(/cell ref/i.test(tableSrc), false, "Table section must not mention cell ref");
  assert.ok(viewSrc.includes("visibleTemplates"));
  assert.ok(viewSrc.includes("templateUpdates"));
  assert.ok(tableSrc.includes("visibleTemplates"));
});
