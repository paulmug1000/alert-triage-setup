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

const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
  invalidateMasterEngineCache,
} = await import("../../services/masterEngineService.js");
const {
  extractTypedKeyInfoFromGrids,
  invalidateTenantKeyInfoCache,
} = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const { loadPureAutomatorRepo } = await import("../../services/automators/relationalAutomatorRepo.js");
const {
  evaluateRelationalCrmDomain,
  computeAndPersistRelationalDiscrepancies,
  verifyRelationalDiscrepanciesParity,
  invalidateClientRelationalDiscrepanciesCache,
} = await import("../../services/relationalComparisonEngine.js");
const { buildMasterComparisonSeedGridsFromBundle } = await import("../../services/relationalMasterService.js");
const { runPureCrmSequenceDirect } = await import("../../services/automators/pureCrmAutomatorService.js");
const { memoryCache } = await import("../../services/cacheService.js");
const { getProactiveCardTitle } = await import("../../utils/helpers.js");

const {
  CRM_OVERRIDE_GRACE_DAYS,
  canUserOverrideCrm,
  extractCrmFieldMappingsFromTki,
  normalizeOverrideProjectCode,
  resolveCrmTabFieldLocks,
  resolveCrmFieldLocksForClient,
  isCrmJobFieldLocked,
} = await import("../../utils/crmSyncPermissions.js");
const { resolveCrmSyncLockStateDirect_ } = await import("../../services/relationalWorkspaceJobsCoreService.js");

const {
  reconcileCrmOverridesAgainstDeals,
  serializeCrmOverridesForClient,
  normalizeCrmOverrideScalarValue,
} = await import("../../services/crmOverridesService.js");

function makeMasterSeedGrids() {
  const keyInfo = Array.from({ length: 30 }, () => new Array(26).fill(""));
  keyInfo[1][1] = "2026-04-01";
  keyInfo[7][1] = "Cash";
  keyInfo[8][1] = 0.2;
  keyInfo[10][3] = "Standard";
  keyInfo[11][3] = 800;
  keyInfo[12][3] = 400;
  keyInfo[14][3] = "Dates";
  keyInfo[17][5] = "Raw date rounding";
  keyInfo[8][16] = "PipeAndConf";
  keyInfo[7][16] = "HubSpot";
  keyInfo[27][23] = "sheet-phase9-client";

  const alert = Array.from({ length: 120 }, () => new Array(68).fill(""));
  alert[1][2] = "Confirmed";
  alert[2][2] = "Pipeline";
  alert[3][1] = 28;
  alert[54][1] = "All";
  alert[55][1] = "All";
  // Pipeline CRM left settings (rows 58..64, col 1)
  alert[58][0] = "Missing job?"; alert[58][1] = "Include";
  alert[59][0] = "Client mismatch?"; alert[59][1] = "Include";
  alert[60][0] = "Job name mismatch?"; alert[60][1] = "Include";
  alert[61][0] = "Revenue mismatch?"; alert[61][1] = "Include";
  alert[62][0] = "Direct costs mismatch?"; alert[62][1] = "Include";
  alert[63][0] = "Start date mismatch?"; alert[63][1] = "Include";
  alert[64][0] = "End date mismatch?"; alert[64][1] = "Include";
  alert[65][0] = "% likel. mismatch"; alert[65][1] = "Include";
  // Confirmed CRM left settings (rows 58..64, col 4)
  alert[58][3] = "Missing job?"; alert[58][4] = "Include";
  alert[59][3] = "Client mismatch?"; alert[59][4] = "Include";
  alert[60][3] = "Job name mismatch?"; alert[60][4] = "Include";
  alert[61][3] = "Revenue mismatch?"; alert[61][4] = "Include";
  alert[62][3] = "Direct costs mismatch?"; alert[62][4] = "Include";
  alert[63][3] = "Start date mismatch?"; alert[63][4] = "Include";
  alert[64][3] = "End date mismatch?"; alert[64][4] = "Include";
  // Right settings (rows 71..78, col 1 = pipe, col 4 = conf)
  alert[71][0] = "Missing job?"; alert[71][1] = "Include";
  alert[72][0] = "Client mismatch?"; alert[72][1] = "Include";
  alert[73][0] = "Job name mismatch?"; alert[73][1] = "Include";
  alert[74][0] = "Revenue mismatch?"; alert[74][1] = "Include";
  alert[75][0] = "Direct costs mismatch?"; alert[75][1] = "Include";
  alert[76][0] = "Start date mismatch?"; alert[76][1] = "Include";
  alert[77][0] = "End date mismatch?"; alert[77][1] = "Include";
  alert[78][0] = "% likel. mismatch"; alert[78][1] = "Include";

  alert[71][3] = "Missing job?"; alert[71][4] = "Include";
  alert[72][3] = "Client mismatch?"; alert[72][4] = "Include";
  alert[73][3] = "Job name mismatch?"; alert[73][4] = "Include";
  alert[74][3] = "Revenue mismatch?"; alert[74][4] = "Include";
  alert[75][3] = "Direct costs mismatch?"; alert[75][4] = "Include";
  alert[76][3] = "Start date mismatch?"; alert[76][4] = "Include";
  alert[77][3] = "End date mismatch?"; alert[77][4] = "Include";
  alert[78][3] = "% likel. mismatch"; alert[78][4] = "Include";

  const crmRawHeaders = [
    "Client", "Job name", "Project code", "Revenue", "Direct costs",
    "Start date", "End date", "% likel.", "Status", "Project / retainer",
    "Lead src", "Date added", "Prod. line", "VAT?", "Extra",
  ];
  const crmList = Array.from({ length: 4 }, () => new Array(160).fill(""));
  crmList[0][0] = "Other";
  crmList[1][0] = "Other";
  crmList[1][3] = "Actual";
  crmList[1][5] = "Actual";
  crmList[1][6] = "Actual";
  crmList[1][7] = "Actual";
  crmList[1][9] = "From CRM";
  crmList[1][10] = "Actual";
  crmList[1][12] = "Actual";
  crmList[1][79] = "Start date";
  crmList[1][106] = "Won";
  crmList[1][107] = "Likelihood 100%";
  crmList[1][109] = "Won";
  crmList[1][111] = "Or";
  crmList[1][131] = "Open";
  crmList[1][132] = "And";
  crmList[1][133] = "Won";
  crmList[1][134] = "Lost";
  crmRawHeaders.forEach((h, i) => {
    crmList[1][27 + i] = h;
    crmList[2][i] = h;
    crmList[2][78 + i] = h;
    crmList[2][103 + i] = h;
    crmList[2][124 + i] = h;
  });

  const crmComp = Array.from({ length: 6 }, () => new Array(220).fill(""));
  crmComp[1][0] = "All";
  crmComp[1][1] = "Pipeline";
  crmComp[1][4] = true;
  crmComp[3][0] = "Dashboard compare";
  crmComp[3][59] = "Dashboard compare";
  crmComp[3][61] = "Actions required";
  crmComp[3][149] = "CRM compare";
  crmComp[3][168] = "CRM compare";
  crmComp[3][170] = "Actions required 2";

  const a5Hdrs = ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Status", "Project / retainer"];
  a5Hdrs.forEach((h, i) => { crmComp[4][i] = h; });
  const euHdrs = ["Project code", "Client", "Job name", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Status", "Project / retainer"];
  euHdrs.forEach((h, i) => { crmComp[4][150 + i] = h; });
  const xHdrs = ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Status", "Project / retainer", "Lead src", "Date originally added to pipeline", "Prod. line", "VAT?", "Extra"];
  xHdrs.forEach((h, i) => { crmComp[4][23 + i] = h; });
  const dmHdrs = ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Copied to confirmed tab?", "Date originally added to pipeline", "Lead src", "Prod. line", "VAT?"];
  dmHdrs.forEach((h, i) => {
    crmComp[4][116 + i] = h;
    crmComp[4][135 + i] = h;
    if (i < 10) crmComp[4][40 + i] = h;
  });
  const leftFlags = ["Missing job?", "Client mismatch?", "Job name mismatch?", "Revenue mismatch?", "Direct costs mismatch?", "Start date mismatch?", "End date mismatch?", "% likel. mismatch"];
  leftFlags.forEach((h, i) => { crmComp[4][50 + i] = h; });
  crmComp[4][59] = "Update?";
  ["Client", "Job name", "Project code", "Date originally added to pipeline", "Lead src", "Revenue", "Direct costs", "VAT?", "Project / retainer", "Prod. line", "Start date", "End date", "% likel.", "Copied to confirmed tab?"].forEach((h, idx) => {
    const colMap = [61, 62, 63, 64, 65, 93, 94, 95, 96, 97, 98, 99, 100, 101];
    crmComp[4][colMap[idx]] = h;
  });
  const rightFlags = ["Missing job?", "Client mismatch?", "Job name mismatch?", "Revenue mismatch?", "Direct costs mismatch?", "Start date mismatch?", "End date mismatch?", "% likel. mismatch"];
  rightFlags.forEach((h, i) => { crmComp[4][160 + i] = h; });
  crmComp[4][168] = "Push?";
  ["Client", "Job name", "Project code", "Date originally added to pipeline", "Lead src", "Revenue", "Direct costs", "VAT?", "Project / retainer", "Prod. line", "Start date", "End date", "% likel.", "Copied to confirmed tab?"].forEach((h, idx) => {
    const colMap = [170, 171, 172, 173, 174, 202, 203, 204, 205, 206, 207, 208, 209, 210];
    crmComp[4][colMap[idx]] = h;
  });

  return { keyInfo, alert, crmRawHeaders, crmList, crmComp };
}

function makeStrictHarness(fixture, { mutateAlertGrid = null, mutateSeeds = null, crmConfRules = null } = {}) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalMasterCache();
  invalidateClientYmLookupsCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();

  const tables = JSON.parse(JSON.stringify(fixture.tables));
  const seeds = makeMasterSeedGrids();
  if (typeof mutateAlertGrid === "function") mutateAlertGrid(seeds.alert);
  if (typeof mutateSeeds === "function") mutateSeeds(seeds);

  tables.clients = (tables.clients || []).map((c) => ({
    ...c,
    metadata: {
      ...(c.metadata || {}),
      stage1_read_mode: "pure_entity",
      stage2_write_mode: "pure_entity",
      stage3_automator_mode: "pure_entity",
      sheet_bridge_mode: "off",
    },
  }));
  tables.pulse_client_tab_blueprints = [];
  tables.pulse_crm_overrides = tables.pulse_crm_overrides || [];

  if (tables.tenant_key_info?.[0]) {
    const prevTki = tables.tenant_key_info[0];
    const extracted = extractTypedKeyInfoFromGrids({
      clientId: fixture.clientId,
      clientName: fixture.clientName,
      normalizedKey: prevTki.normalized_key,
      masterKeyInfoGrid: seeds.keyInfo,
      dataChgAlertGrid: seeds.alert,
      existingTenantKeyInfo: prevTki,
    });
    if (crmConfRules) {
      extracted.automation_config = {
        ...(extracted.automation_config || {}),
        crm: {
          ...(extracted.automation_config?.crm || {}),
          rules: {
            ...(extracted.automation_config?.crm?.rules || {}),
            ...crmConfRules,
          },
        },
      };
    }
    tables.tenant_key_info[0] = extracted;
  }

  tables.pulse_master_sync_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      inv_headers: ["Contact", "Reference", "Total (Incl Tax)", "Total (Excl Tax)", "TotalTax", "InvoiceNumber", "InvoiceDate", "DueDate", "Fully Paid On", "Status", "InvoiceID", "SentToContact"],
      inv_app_list_meta: { headerRows: [], dashHeaderRows: [] },
      inv_comp_controls: { headerRows: [] },
      jnl_headers: ["Contact", "Description", "Total", "VAT", "Date", "DueDate", "Status", "ExpenseID"],
      jnl_app_list_meta: { headerRows: [], dashHeaderRows: [] },
      dir_comp_controls: { headerRows: [] },
      crm_raw_headers: seeds.crmRawHeaders,
      crm_list_config: { headerRows: seeds.crmList.slice(0, 3) },
      crm_comp_controls: { headerRows: seeds.crmComp.slice(0, 5) },
      script_properties: {},
    },
  ];

  const harness = resetOfflineHarness({
    supabaseSeed: tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  return { harness, seeds };
}

test("Cat15.1 Role permissions & rule-aware field-level locks (Part 1 + Option 1a)", () => {
  assert.equal(canUserOverrideCrm({ role: "Admin" }), true);
  assert.equal(canUserOverrideCrm({ isAdmin: true }), true);
  assert.equal(canUserOverrideCrm({ role: "ClientManager" }), true);
  assert.equal(canUserOverrideCrm({ role: "Senior" }), true);
  assert.equal(canUserOverrideCrm({ role: "Standard" }), true);
  assert.equal(canUserOverrideCrm({ role: "Senior (Restricted)" }), true);
  assert.equal(canUserOverrideCrm({ role: "ClientUser" }), true);
  assert.equal(canUserOverrideCrm({ role: "Admin", isReadOnly: true }), false);
  assert.equal(canUserOverrideCrm({ role: "ClientManager", isReadOnly: true }), false);
  assert.equal(canUserOverrideCrm({ role: "ClientUser", isReadOnly: true }), false);
  assert.equal(canUserOverrideCrm(null), false);

  const rules = {
    dashConf: [
      { label: "Missing job?", gasAction: "Include" },
      { label: "Client mismatch?", gasAction: "Include" },
      { label: "Job name mismatch?", gasAction: "Include" },
      { label: "Revenue mismatch?", gasAction: "Include" },
      { label: "Direct costs mismatch?", gasAction: "Ignore" },
      { label: "Start date mismatch?", gasAction: "Ignore" },
      { label: "End date mismatch?", gasAction: "Include" },
    ],
    crmConf: [
      { label: "Client mismatch?", gasAction: "Include" },
      { label: "Job name mismatch?", gasAction: "Include" },
      { label: "Revenue mismatch?", gasAction: "Include" },
      { label: "Direct costs mismatch?", gasAction: "Ignore" },
      // Single-side Ignore only on Start Date -> must stay locked
      { label: "Start date mismatch?", gasAction: "Include" },
      { label: "End date mismatch?", gasAction: "Include" },
    ],
    dashPipe: [
      { label: "Missing job?", gasAction: "Include" },
      { label: "Client mismatch?", gasAction: "Include" },
      { label: "Job name mismatch?", gasAction: "Include" },
      { label: "Revenue mismatch?", gasAction: "Ignore" },
      { label: "Direct costs mismatch?", gasAction: "Include" },
      { label: "Start date mismatch?", gasAction: "Include" },
      { label: "End date mismatch?", gasAction: "Include" },
      { label: "% likel. mismatch", gasAction: "Ignore" },
    ],
    crmPipe: [
      { label: "Client mismatch?", gasAction: "Include" },
      { label: "Job name mismatch?", gasAction: "Include" },
      { label: "Revenue mismatch?", gasAction: "Ignore" },
      { label: "Direct costs mismatch?", gasAction: "Include" },
      { label: "Start date mismatch?", gasAction: "Include" },
      { label: "End date mismatch?", gasAction: "Include" },
      { label: "% likel. mismatch", gasAction: "Ignore" },
    ],
  };

  const mappings = {
    // Option 1a: unmapped directCosts WITHOUT both-side Ignore on Pipeline stays locked
    directCosts: { crmField: "" },
    leadSource: { crmField: "" },
    productLine: { crmField: "Product Line" },
    dateAddedToPipeline: { crmField: "" },
    projectRetainer: { crmField: "", formatRule: "From CRM" },
  };

  const locks = resolveCrmFieldLocksForClient({
    crmTool: "HubSpot",
    crmDrives: "PipeAndConf",
    crmFieldMappings: mappings,
    crmRules: rules,
    isJobCosting: false,
  });

  // Confirmed tab
  assert.equal(locks.Confirmed.isCrmDrivenTab, true);
  assert.equal(locks.Confirmed.lockedFields.client, true);
  assert.equal(locks.Confirmed.lockedFields.revenue, true);
  assert.equal(locks.Confirmed.lockedFields.directCosts, false, "Confirmed Direct costs unlocks when both rules are Ignore");
  assert.equal(locks.Confirmed.lockedFields.startDate, true, "Single-sided Ignore stays locked");
  assert.equal(locks.Confirmed.lockedFields.vat, false, "VAT always unlocked");
  assert.equal(locks.Confirmed.lockedFields.dateConf, false, "Confirmed Date confirmed always unlocked");
  assert.equal(locks.Confirmed.lockedFields.leadSrc, false, "Unmapped lead source unlocks");
  assert.equal(locks.Confirmed.lockedFields.prodLine, true, "Mapped product line stays locked");
  assert.equal(locks.Confirmed.lockedFields.projectRetainer, false, "Unmapped From CRM type unlocks");
  assert.equal(locks.Confirmed.lockedFields.rechargedExpenses, false);
  assert.equal(locks.Confirmed.lockedFields.projectCode, true);
  assert.equal(locks.Confirmed.lockedFields.status, true);

  // Pipeline tab
  assert.equal(locks.Pipeline.isCrmDrivenTab, true);
  assert.equal(locks.Pipeline.lockedFields.revenue, false, "Pipeline Revenue unlocks on both-side Ignore");
  assert.equal(locks.Pipeline.lockedFields.directCosts, true, "Option 1a: unmapped Pipeline Direct costs without both-side Ignore stays locked");
  assert.equal(locks.Pipeline.lockedFields.likelihood, false, "Pipeline likelihood unlocks on both-side Ignore");
  assert.equal(locks.Pipeline.lockedFields.dateConf, false, "Unmapped dateAddedToPipeline unlocks Pipeline Date added");

  // Type formatRule fixed non-"From CRM" (e.g. "Fixed: Project") keeps Type locked
  const retFixedLock = resolveCrmTabFieldLocks({
    crmTool: "HubSpot",
    crmDrives: "Confirmed",
    crmFieldMappings: { ...mappings, projectRetainer: { crmField: "", formatRule: "Fixed Project" } },
    crmRules: rules,
    tabName: "Confirmed",
  });
  assert.equal(retFixedLock.lockedFields.projectRetainer, true);

  // JobCosting unlocks directCosts automatically
  const jcLocks = resolveCrmFieldLocksForClient({
    crmTool: "HubSpot",
    crmDrives: "PipeAndConf",
    crmFieldMappings: mappings,
    crmRules: { ...rules, dashConf: rules.dashConf.map((r) => ({ ...r, gasAction: "Include" })), crmConf: rules.crmConf.map((r) => ({ ...r, gasAction: "Include" })) },
    isJobCosting: true,
  });
  assert.equal(jcLocks.Confirmed.lockedFields.directCosts, false);
  assert.equal(jcLocks.Pipeline.lockedFields.directCosts, false);

  // Non-CRM-driven tab unlocks all fields
  const pipeOnlyLocks = resolveCrmFieldLocksForClient({
    crmTool: "HubSpot",
    crmDrives: "Pipeline",
    crmFieldMappings: mappings,
    crmRules: rules,
  });
  assert.equal(pipeOnlyLocks.Confirmed.isCrmDrivenTab, false);
  assert.equal(pipeOnlyLocks.Confirmed.lockedFields.projectCode, false);
  assert.equal(isCrmJobFieldLocked({ tabName: "Confirmed", projectCode: "HS-1" }, "revenue", { crmTool: "HubSpot", crmDrives: "Pipeline", crmFieldLocks: pipeOnlyLocks }), false);
  assert.equal(isCrmJobFieldLocked({ tabName: "Pipeline", projectCode: "HS-1" }, "client", { crmTool: "HubSpot", crmDrives: "Pipeline", crmFieldLocks: pipeOnlyLocks }), true);
});

test("Cat15.2 CRMComp Left Revenue (row 61) & Right End Date (row 77) ignore rules + override suppression", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const confJob = fixture.tables.pulse_jobs.find((j) => j.id === fixture.jobConfId);
  // Seed CRM deal for P9-001 and introduce Revenue & End date mismatches on the Confirmed job
  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(9761),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "P9-001",
      company_name: "Alpha Ltd",
      deal_name: "Phase 9 Core Build",
      revenue: 5000,
      direct_costs: 1000,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "Direct",
      date_added: "2026-10-15",
      product_line: "",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: ["Alpha Ltd", "Phase 9 Core Build", "P9-001", 5000, 1000, "2026-11-01", "2026-11-30", 1, "Won", "Project", "Direct", "2026-10-15", "", "Yes", ""],
    },
  ];
  confJob.revenue = 4200;
  confJob.end_date = "2026-12-15";
  confJob.raw_scalars = { ...(confJob.raw_scalars || {}), "32": 4200, "38": "2026-12-15" };

  // 1) Ignore Left Revenue (row 61, col 4 = "Ignore") and Right End Date (row 77, col 4 = "Ignore")
  const { harness } = makeStrictHarness(fixture, {
    mutateAlertGrid: (alert) => {
      alert[61][4] = "Ignore"; // dashConf Revenue mismatch
      alert[77][4] = "Ignore"; // crmConf End date mismatch
    },
  });
  const ctx1 = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const repo = await loadPureAutomatorRepo(ctx1, {
    includeConfirmed: true,
    includePipeline: true,
    includeMasterTables: ["crmDeals"],
  });
  const seeds = buildMasterComparisonSeedGridsFromBundle(repo.masterBundle);
  const crmResIgnored = evaluateRelationalCrmDomain({
    clientId: repo.clientId,
    clientName: repo.clientName,
    masterBundle: repo.masterBundle,
    confCalcsGrid: [],
    pipeCalcsGrid: [],
    dataChgAlertGrid: repo.masterBundle.config.data_chg_alert_grid,
    keyInfoGrid: repo.masterBundle.config.master_key_info_grid,
    crmListSeed: seeds.CRMList,
    crmCompSeed: seeds.CRMComp,
    crmMode: "Confirmed",
    entityInputs: repo.buildComparisonEntityInputs(),
  });
  assert.equal(harness.rawSheets.__calls.length, 0);

  const rightFlagged = crmResIgnored.flaggedRows.find((r) => r.side === "pulse_vs_app" && r.entity_key === "P9-001");
  assert.ok(rightFlagged, "Should flag un-ignored Right mismatch (e.g. Revenue mismatch)");
  assert.equal(rightFlagged.action_payload.HA, "<IGNORE>", "Right End date action HA must honor rule row 77 Ignore");

  const leftFlagged = crmResIgnored.flaggedRows.find((r) => r.side === "app_vs_pulse" && r.entity_key === "P9-001");
  assert.ok(leftFlagged, "Should emit Left flagged row when Left mismatch exists");
  assert.equal(leftFlagged.action_payload.CP, "<IGNORE>", "Left Revenue action CP must honor rule row 61 Ignore");

  // 2) Active override on P9-001 suppresses overridden field mismatches while leaving un-overridden mismatches active
  confJob.customer_name = "Mismatch Unoverridden Client";
  confJob.raw_scalars = { ...(confJob.raw_scalars || {}), "0": "Mismatch Unoverridden Client" };
  const overridesMap = new Map([
    [
      "P9-001",
      {
        project_code: "P9-001",
        project_code_norm: "P9-001",
        field_overrides: {
          revenue: { forcedValue: 4200, crmBaselineValue: 5000, graceEndsAt: "2027-01-01T00:00:00.000Z" },
          endDate: { forcedValue: "2026-12-15", crmBaselineValue: "2026-11-30", graceEndsAt: "2027-01-01T00:00:00.000Z" },
        },
        stage_override: null,
        conflict_state: null,
        superseded_events: [],
      },
    ],
  ]);

  const { harness: h2 } = makeStrictHarness(fixture);
  const ctx2 = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const repo2 = await loadPureAutomatorRepo(ctx2, {
    includeConfirmed: true,
    includePipeline: true,
    includeMasterTables: ["crmDeals"],
  });
  const seeds2 = buildMasterComparisonSeedGridsFromBundle(repo2.masterBundle);
  const crmResOv = evaluateRelationalCrmDomain({
    clientId: repo2.clientId,
    clientName: repo2.clientName,
    masterBundle: repo2.masterBundle,
    confCalcsGrid: [],
    pipeCalcsGrid: [],
    dataChgAlertGrid: repo2.masterBundle.config.data_chg_alert_grid,
    keyInfoGrid: repo2.masterBundle.config.master_key_info_grid,
    crmListSeed: seeds2.CRMList,
    crmCompSeed: seeds2.CRMComp,
    crmMode: "Confirmed",
    entityInputs: repo2.buildComparisonEntityInputs(),
    crmOverridesByCode: overridesMap,
  });
  assert.equal(h2.rawSheets.__calls.length, 0);

  const ovRightRow = crmResOv.flaggedRows.find((r) => r.side === "pulse_vs_app" && r.entity_key === "P9-001");
  assert.ok(ovRightRow, "Un-overridden client mismatch should still flag");
  assert.equal(ovRightRow.discrepancy_flags.clientMismatch, true);
  assert.equal(ovRightRow.discrepancy_flags.revenueMismatch, false, "Overridden revenue must suppress flag");
  assert.equal(ovRightRow.discrepancy_flags.endDateMismatch, false, "Overridden endDate must suppress flag");
  assert.equal(ovRightRow.action_payload.GU, "<IGNORE>", "Overridden revenue action suppressed");
  assert.equal(ovRightRow.action_payload.HA, "<IGNORE>", "Overridden endDate action suppressed");
  assert.equal(ovRightRow.action_payload.FO, "Alpha Ltd", "Un-overridden client action still emits CRM value");
});

test("Cat15.3 reconcileCrmOverridesAgainstDeals & serializeCrmOverridesForClient (Option 2a, catch-up, conflict, grace, Portal redaction)", () => {
  const now = new Date("2026-12-10T12:00:00.000Z");

  // Case A: Unchanged CRM baseline keeps override active
  const mapA = new Map([
    [
      "CODE-A",
      {
        project_code: "CODE-A",
        project_code_norm: "CODE-A",
        end_client_name: "Acme",
        job_name: "Keep Override",
        field_overrides: {
          revenue: {
            forcedValue: 8000,
            crmBaselineValue: 5000,
            forcedBy: "pm@agency.co.uk",
            forcedAt: "2026-12-01T10:00:00.000Z",
            graceEndsAt: "2026-12-15T10:00:00.000Z",
            note: "Approved fee increase",
          },
        },
        stage_override: null,
        conflict_state: null,
        superseded_events: [],
      },
    ],
  ]);
  const resA = reconcileCrmOverridesAgainstDeals({
    overridesMap: mapA,
    crmDealsByCode: new Map([["CODE-A", { projectCode: "CODE-A", revenue: 5000, status: "Won" }]]),
    nowDate: now,
  });
  assert.equal(resA.rowsToUpsert.length, 0);
  assert.equal(resA.rowsToDelete.length, 0);
  assert.ok(resA.effectiveOverridesByCode.get("CODE-A")?.field_overrides?.revenue);

  // Case B: CRM catches up to forced value -> silent retire (no superseded_events)
  const resB = reconcileCrmOverridesAgainstDeals({
    overridesMap: mapA,
    crmDealsByCode: new Map([["CODE-A", { projectCode: "CODE-A", revenue: 8000, status: "Won" }]]),
    nowDate: now,
  });
  assert.equal(resB.rowsToDelete.length, 1);
  assert.equal(resB.rowsToUpsert.length, 0);
  assert.equal(resB.effectiveOverridesByCode.size, 0);

  // Case C: CRM changes to DIFFERENT scalar value -> Option 2a auto-retire + superseded_events alert
  const resC = reconcileCrmOverridesAgainstDeals({
    overridesMap: mapA,
    crmDealsByCode: new Map([["CODE-A", { projectCode: "CODE-A", revenue: 9250, status: "Won" }]]),
    nowDate: now,
  });
  assert.equal(resC.rowsToUpsert.length, 1);
  const upC = resC.rowsToUpsert[0];
  assert.deepEqual(upC.field_overrides, {});
  assert.equal(upC.superseded_events.length, 1);
  assert.equal(upC.superseded_events[0].fieldKey, "revenue");
  assert.equal(upC.superseded_events[0].forcedValue, 8000);
  assert.equal(upC.superseded_events[0].newCrmValue, 9250);
  assert.ok(resC.logs.some((l) => /superseding PMA override.*alert raised/i.test(l)));

  // Case D & E: Forced Confirmed marked Lost in CRM OR removed from CRM -> conflict raised & stays Confirmed
  const mapDE = new Map([
    [
      "CODE-LOST",
      {
        project_code: "CODE-LOST",
        project_code_norm: "CODE-LOST",
        end_client_name: "Beta",
        job_name: "Forced Confirmed Deal",
        field_overrides: {},
        stage_override: {
          forcedStage: "confirmed",
          crmBaselineStatus: "Proposal",
          crmBaselineLikelihood: 50,
          forcedBy: "admin@agency.co.uk",
          forcedAt: "2026-11-20T09:00:00.000Z",
          graceEndsAt: "2026-12-04T09:00:00.000Z", // expired before `now` -> stale!
          note: "Verbal sign-off",
        },
        conflict_state: null,
        superseded_events: [],
      },
    ],
    [
      "CODE-GONE",
      {
        project_code: "CODE-GONE",
        project_code_norm: "CODE-GONE",
        crm_tool: "HubSpot",
        end_client_name: "Gamma",
        job_name: "Removed Deal",
        field_overrides: {},
        stage_override: {
          forcedStage: "confirmed",
          crmFoundAtOverride: true,
          crmBaselineStatus: "Proposal",
          crmBaselineLikelihood: 75,
          forcedBy: "admin@agency.co.uk",
          forcedAt: "2026-12-05T09:00:00.000Z",
          graceEndsAt: "2026-12-19T09:00:00.000Z",
          note: "",
        },
        conflict_state: null,
        superseded_events: [],
      },
    ],
    [
      "CODE-ORPHAN",
      {
        project_code: "CODE-ORPHAN",
        project_code_norm: "CODE-ORPHAN",
        crm_tool: "Google Sheet",
        end_client_name: "Haines",
        job_name: "Orphaned Deal",
        field_overrides: {},
        stage_override: {
          forcedStage: "confirmed",
          crmFoundAtOverride: false,
          crmBaselineStatus: "",
          crmBaselineLikelihood: "",
          forcedBy: "admin@agency.co.uk",
          forcedAt: "2026-12-05T09:00:00.000Z",
          graceEndsAt: "2026-12-19T09:00:00.000Z",
          note: "Job confirmed",
        },
        conflict_state: null,
        superseded_events: [],
      },
    ],
  ]);
  const resDE = reconcileCrmOverridesAgainstDeals({
    overridesMap: mapDE,
    crmDealsByCode: new Map([["CODE-LOST", { projectCode: "CODE-LOST", status: "Lost", likelihood: 0 }]]),
    confirmedRuleFn: (d) => d.status === "Won",
    pipelineRuleFn: (d) => d.status !== "Lost" && Number(normalizeCrmOverrideScalarValue("likelihood", d.likelihood)) > 0,
    nowDate: now,
  });
  assert.equal(resDE.effectiveOverridesByCode.get("CODE-LOST")?.stage_override?.forcedStage, "confirmed");
  assert.equal(resDE.effectiveOverridesByCode.get("CODE-LOST")?.conflict_state?.kind, "crm_marked_lost");
  assert.equal(resDE.effectiveOverridesByCode.get("CODE-GONE")?.stage_override?.forcedStage, "confirmed");
  assert.equal(resDE.effectiveOverridesByCode.get("CODE-GONE")?.conflict_state?.kind, "crm_removed");
  assert.equal(resDE.effectiveOverridesByCode.get("CODE-GONE")?.conflict_state?.wasPresentAtOverride, true);
  assert.equal(resDE.effectiveOverridesByCode.get("CODE-ORPHAN")?.stage_override?.forcedStage, "confirmed");
  assert.equal(resDE.effectiveOverridesByCode.get("CODE-ORPHAN")?.conflict_state?.kind, "crm_not_found");
  assert.equal(resDE.effectiveOverridesByCode.get("CODE-ORPHAN")?.conflict_state?.wasPresentAtOverride, false);

  // Serialization check: PMA full metadata + 14-day stale detection vs Portal redaction
  const serializedMap = new Map(resDE.rowsToUpsert.map((r) => [r.project_code_norm, r]));
  const pmaSer = serializeCrmOverridesForClient(serializedMap, { isPortal: false, nowMs: now.getTime() });
  assert.equal(pmaSer["CODE-LOST"].stale, true, "Grace elapsed past 14 days sets stale = true");
  assert.equal(pmaSer["CODE-LOST"].hasActiveOverride, true);
  assert.equal(pmaSer["CODE-LOST"].note, "Verbal sign-off");
  assert.match(pmaSer["CODE-LOST"].conflictReason, /Lost/i);
  assert.equal(pmaSer["CODE-GONE"].stale, false);
  assert.equal(pmaSer["CODE-GONE"].conflictReason, "Deal removed from CRM");
  assert.equal(pmaSer["CODE-ORPHAN"].conflictReason, "No matching deal found in CRM");
  assert.equal(
    getProactiveCardTitle({
      alertType: "crm_override_conflict",
      metadata: {
        endClientName: "Gamma",
        jobName: "Removed Deal",
        crmTool: "HubSpot",
        conflict: pmaSer["CODE-GONE"].conflictState,
      },
    }),
    "HubSpot deal missing for forced job — Gamma — Removed Deal"
  );
  assert.equal(
    getProactiveCardTitle({
      alertType: "crm_override_conflict",
      metadata: {
        endClientName: "Haines",
        jobName: "Orphaned Deal",
        crmTool: "Google Sheet",
        conflict: pmaSer["CODE-ORPHAN"].conflictState,
      },
    }),
    "No matching Google Sheet deal for forced job — Haines — Orphaned Deal"
  );

  // Add a historical superseded event row to verify Portal omits it and redacts sensitive fields
  serializedMap.set("CODE-HIST", {
    ...upC,
    stage_override: {
      forcedStage: "confirmed",
      forcedBy: "secret-admin@agency.co.uk",
      note: "Internal pricing note",
      graceEndsAt: "2026-12-20T00:00:00.000Z",
    },
    conflict_state: { kind: "crm_marked_lost", crmStatus: "Closed Lost" },
  });
  const portalSer = serializeCrmOverridesForClient(serializedMap, { isPortal: true, nowMs: now.getTime() });
  assert.deepEqual(Object.keys(portalSer["CODE-HIST"]).sort(), ["activeFields", "projectCode", "stageOverride", "updatedAt"]);
  assert.equal(portalSer["CODE-HIST"].stageOverride, "confirmed");
  assert.equal(portalSer["CODE-HIST"].note, undefined);
  assert.equal(portalSer["CODE-HIST"].conflictState, undefined);
  assert.equal(portalSer["CODE-HIST"].conflictReason, undefined);
  assert.equal(portalSer["CODE-HIST"].supersededEvents, undefined);
  assert.equal(CRM_OVERRIDE_GRACE_DAYS, 14);
  assert.equal(normalizeOverrideProjectCode(" hs-42 "), "HS-42");
});

test("Cat15.4 pureCrmAutomatorService: Confirmed DELETE blocks jobs with real linked expenses + Pipeline->Confirmed preserves <IGNORE> fields", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const expJobId = makeSyntheticUuid(9771);
  // Confirmed CRM job with NO real invoices, ONLY a real linked expense (Received)
  fixture.tables.pulse_jobs.push({
    ...fixture.tables.pulse_jobs[0],
    id: expJobId,
    tab_type: "confirmed",
    sort_order: 6,
    sheet_row_num: 6,
    sheet_child_row_count: 0,
    customer_name: "Exp Guard Co",
    job_name: "Confirmed With Expense Only",
    project_code: "HS-EXP-DEL",
    revenue: 3000,
    direct_costs: 600,
    recharged_expenses: 0,
    raw_scalars: {
      "0": "Exp Guard Co",
      "1": "Confirmed With Expense Only",
      "2": "HS-EXP-DEL",
      "32": 3000,
      "33": 600,
      "34": "Yes",
      "35": "Project",
      "36": "2026-11-01",
      "37": "2026-11-30",
    },
    custom_formulas: {},
    extra_fields: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });
  fixture.tables.pulse_job_expenses.push({
    id: makeSyntheticUuid(9772),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    job_id: expJobId,
    tab_type: "confirmed",
    sheet_row_num: 6,
    slot_index: 1,
    external_app_id: "EXP-REAL-1",
    description: "Contractor bill",
    amount: 600,
    received_date: "10-Nov-26",
    payment_date: "10-Dec-26",
    status: "Received",
    sort_order: 1,
  });

  // Pipeline job that is being promoted to Confirmed while Conf rules set Direct Costs & Prod. Line to <IGNORE>
  const pipeJob = fixture.tables.pulse_jobs.find((j) => j.id === fixture.jobPipeId);
  pipeJob.project_code = "HS-PROMO-IGN";
  pipeJob.customer_name = "Carryover Ltd";
  pipeJob.job_name = "Pipeline Won Carryover";
  pipeJob.revenue = 7500;
  pipeJob.direct_costs = 1950;
  pipeJob.product_line = "Advisory";
  pipeJob.lead_source = "Referral";
  pipeJob.raw_scalars = {
    ...(pipeJob.raw_scalars || {}),
    "0": "Carryover Ltd",
    "1": "Pipeline Won Carryover",
    "2": "HS-PROMO-IGN",
    "4": "Referral",
    "9": "100%",
    "32": 7500,
    "33": 1950,
    "36": "Advisory",
  };
  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(9773),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "HS-PROMO-IGN",
      company_name: "Carryover Ltd",
      deal_name: "Pipeline Won Carryover",
      revenue: 7500,
      direct_costs: 0,
      start_date: "2026-12-01",
      end_date: "2026-12-31",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "",
      date_added: "2026-11-15",
      product_line: "",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: ["Carryover Ltd", "Pipeline Won Carryover", "HS-PROMO-IGN", 7500, 0, "2026-12-01", "2026-12-31", 1, "Won", "Project", "", "2026-11-15", "", "Yes", ""],
    },
    {
      id: makeSyntheticUuid(9774),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "HS-EXP-DEL",
      company_name: "Exp Guard Co",
      deal_name: "Confirmed With Expense Only",
      revenue: 3000,
      direct_costs: 600,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      likelihood: 0.5,
      status: "Proposal",
      deal_type: "Project",
      lead_source: "Direct",
      date_added: "2026-10-15",
      product_line: "",
      sheet_row_num: 3,
      sort_order: 3,
      raw_row: ["Exp Guard Co", "Confirmed With Expense Only", "HS-EXP-DEL", 3000, 600, "2026-11-01", "2026-11-30", 0.5, "Proposal", "Project", "Direct", "2026-10-15", "", "Yes", ""],
    },
  ];

  // Configure Direct Costs as Ignore so Pipeline directCosts=1950 carries over to Confirmed, and copyWonToConfirmed = Yes
  const { harness } = makeStrictHarness(fixture, {
    mutateAlertGrid: (alert) => {
      alert[62][1] = "Ignore"; // dashPipe Direct Costs Ignore
      alert[75][1] = "Ignore"; // crmPipe Direct Costs Ignore
      alert[62][4] = "Ignore"; // dashConf Direct Costs Ignore
      alert[75][4] = "Ignore"; // crmConf Direct Costs Ignore
    },
  });

  const tkiRow = harness.supabase.__getRows("tenant_key_info")[0];
  await harness.supabase
    .from("tenant_key_info")
    .update({
      automation_config: {
        ...(tkiRow.automation_config || {}),
        crm: { ...(tkiRow.automation_config?.crm || {}), copyWonToConfirmed: "Yes" },
      },
    })
    .eq("client_id", fixture.clientId);
  invalidateTenantKeyInfoCache(fixture.clientId);

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const crmRes = await runPureCrmSequenceDirect(ctx, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-12-07T08:00:00.000Z"),
  });
  assert.equal(crmRes.success, true);

  // 1) Confirmed DELETE guard must keep HS-EXP-DEL and record delete_blocked_actuals
  const jobsAfter = harness.supabase.__getRows("pulse_jobs");
  const keptExpJob = jobsAfter.find((j) => j.id === expJobId);
  assert.ok(keptExpJob, "Confirmed CRM job with real linked expense must NOT be deleted");
  const ovRows = harness.supabase.__getRows("pulse_crm_overrides");
  const delBlockedRow = ovRows.find((r) => normalizeOverrideProjectCode(r.project_code_norm || r.project_code) === "HS-EXP-DEL");
  assert.equal(delBlockedRow?.conflict_state?.kind, "delete_blocked_actuals", "Blocked delete must record delete_blocked_actuals conflict");

  // 2) Pipeline -> Confirmed promotion must preserve ignored/blank Pipeline values (Direct Costs = 1950, Product Line = Advisory, Lead Source = Referral)
  const promotedConf = jobsAfter.find((j) => j.project_code === "HS-PROMO-IGN" && j.tab_type === "confirmed");
  assert.ok(promotedConf, "Promoted Confirmed job HS-PROMO-IGN should exist");
  assert.equal(Number(promotedConf.direct_costs), 1950, "Ignored/manually-edited Pipeline direct costs preserved on Confirmed");
  assert.equal(promotedConf.product_line, "Advisory", "Blank CRM product line preserves Pipeline product line");
  assert.equal(promotedConf.lead_source, "Referral", "Blank CRM lead source preserves Pipeline lead source");
});

test("Cat15.5 pureCrmAutomatorService: brand-new 100% CRM deal populates initial Confirmed revenue even when Confirmed Revenue mismatch is Ignore (JobCosting + Standard)", async () => {
  // 1) JobCosting tenant with dashConf/crmConf Missing job? = Include, Revenue mismatch? = Ignore, Direct costs mismatch? = Ignore
  {
    const fixture = buildPureRelationalPhase9TenantFixture();
    fixture.tables.pulse_jobs = [];
    fixture.tables.pulse_job_invoices = [];
    fixture.tables.pulse_job_expenses = [];
    fixture.tables.crm_deals_raw = [
      {
        id: makeSyntheticUuid(9881),
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        project_code: "NEXT15-NEW",
        company_name: "Next 15",
        deal_name: "Breakfast Club + Sport Coaching",
        revenue: 15000,
        direct_costs: 0,
        start_date: "2027-01-15",
        end_date: "2027-12-20",
        likelihood: 1,
        status: "Won",
        deal_type: "Project",
        lead_source: "Direct",
        date_added: "2026-12-15",
        product_line: "",
        sheet_row_num: 2,
        sort_order: 2,
        raw_row: ["Next 15", "Breakfast Club + Sport Coaching", "NEXT15-NEW", 15000, 0, "2027-01-15", "2027-12-20", 1, "Won", "Project", "Direct", "2026-12-15", "", "Yes", ""],
      },
    ];

    const { harness } = makeStrictHarness(fixture, {
      mutateAlertGrid: (alert) => {
        alert[61][4] = "Ignore"; // dashConf Revenue mismatch?
        alert[62][4] = "Ignore"; // dashConf Direct costs mismatch?
        alert[74][4] = "Ignore"; // crmConf Revenue mismatch?
        alert[75][4] = "Ignore"; // crmConf Direct costs mismatch?
      },
      mutateSeeds: (seeds) => {
        seeds.keyInfo[10][3] = "JobCosting";
        seeds.keyInfo[11][3] = 2750;
        seeds.keyInfo[12][3] = 2000;
        seeds.crmComp[4][66] = "Date job will start";
        seeds.crmComp[4][67] = "Date job will end";
        seeds.crmComp[4][69] = "Job revenue";
        seeds.crmComp[4][175] = "Date job will start";
        seeds.crmComp[4][176] = "Date job will end";
        seeds.crmComp[4][178] = "Job revenue";
      },
    });

    const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
    const repo0 = await loadPureAutomatorRepo(ctx, {
      includeConfirmed: true,
      includePipeline: true,
      includeMasterTables: ["crmDeals"],
    });
    const seed0 = buildMasterComparisonSeedGridsFromBundle(repo0.masterBundle);
    const evalCreate = evaluateRelationalCrmDomain({
      clientId: repo0.clientId,
      clientName: repo0.clientName,
      masterBundle: repo0.masterBundle,
      confCalcsGrid: [],
      pipeCalcsGrid: [],
      dataChgAlertGrid: repo0.masterBundle.config.data_chg_alert_grid,
      keyInfoGrid: repo0.masterBundle.config.master_key_info_grid,
      crmListSeed: seed0.CRMList,
      crmCompSeed: seed0.CRMComp,
      crmMode: "Confirmed",
      entityInputs: repo0.buildComparisonEntityInputs(),
    });
    const newFlagged = evalCreate.flaggedRows.find((r) => r.side === "app_vs_pulse" && r.entity_key === "NEXT15-NEW");
    assert.ok(newFlagged, "Brand-new 100% deal should emit app_vs_pulse missingInDash row");
    assert.equal(newFlagged.discrepancy_flags.missingInDash, true);
    assert.equal(newFlagged.action_payload.CP, 15000, "New missing job must emit CRM Revenue in unified col CP (15000), not <IGNORE>");
    assert.equal(newFlagged.action_payload.BR, "", "Phase 1 clears retired legacy actionJC col BR");

    const crmRes1 = await runPureCrmSequenceDirect(ctx, {
      dryRun: false,
      skipPull: true,
      nowDate: new Date("2026-12-15T16:40:00.000Z"),
    });
    assert.equal(crmRes1.success, true);

    const createdJob = harness.supabase
      .__getRows("pulse_jobs")
      .find((j) => j.project_code === "NEXT15-NEW" && j.tab_type === "confirmed");
    assert.ok(createdJob, "New Confirmed JobCosting job NEXT15-NEW must be created");
    assert.equal(createdJob.jc_job_revenue, null, "New Confirmed JobCosting job keeps retired jc_job_revenue null");
    assert.equal(Number(createdJob.revenue), 15000, "New Confirmed JobCosting job receives unified revenue = 15000");
    assert.ok(Number(createdJob.direct_costs) > 0, "New Confirmed JobCosting job must evaluate direct_costs > 0");
    assert.equal(Boolean(createdJob.semantic_formulas?.direct_costs), true, "JobCosting semantic_formulas.direct_costs must be preserved");

    // Subsequent CRM revenue change (15000 -> 22000) must still be suppressed by Revenue mismatch = Ignore
    await harness.supabase
      .from("crm_deals_raw")
      .update({
        revenue: 22000,
        raw_row: ["Next 15", "Breakfast Club + Sport Coaching", "NEXT15-NEW", 22000, 0, "2027-01-15", "2027-12-20", 1, "Won", "Project", "Direct", "2026-12-15", "", "Yes", ""],
      })
      .eq("id", makeSyntheticUuid(9881));
    invalidateClientRelationalMasterCache(fixture.clientName);

    const repo1 = await loadPureAutomatorRepo(ctx, {
      includeConfirmed: true,
      includePipeline: true,
      includeMasterTables: ["crmDeals"],
    });
    const seed1 = buildMasterComparisonSeedGridsFromBundle(repo1.masterBundle);
    const evalUpdate = evaluateRelationalCrmDomain({
      clientId: repo1.clientId,
      clientName: repo1.clientName,
      masterBundle: repo1.masterBundle,
      confCalcsGrid: [],
      pipeCalcsGrid: [],
      dataChgAlertGrid: repo1.masterBundle.config.data_chg_alert_grid,
      keyInfoGrid: repo1.masterBundle.config.master_key_info_grid,
      crmListSeed: seed1.CRMList,
      crmCompSeed: seed1.CRMComp,
      crmMode: "Confirmed",
      entityInputs: repo1.buildComparisonEntityInputs(),
    });
    const existingFlagged = evalUpdate.flaggedRows.find((r) => r.side === "app_vs_pulse" && r.entity_key === "NEXT15-NEW");
    assert.ok(existingFlagged, "Existing Confirmed job revenue difference should still flag for PMA awareness");
    assert.equal(existingFlagged.discrepancy_flags.missingInDash, false);
    assert.equal(existingFlagged.discrepancy_flags.revenueMismatch, true);
    assert.equal(existingFlagged.action_payload.CP, "<IGNORE>", "Existing Confirmed job CP must honor Revenue mismatch = Ignore");

    const crmRes2 = await runPureCrmSequenceDirect(ctx, {
      dryRun: false,
      skipPull: true,
      nowDate: new Date("2026-12-15T17:00:00.000Z"),
    });
    assert.equal(crmRes2.success, true);

    const jobAfterUpdate = harness.supabase
      .__getRows("pulse_jobs")
      .find((j) => j.project_code === "NEXT15-NEW" && j.tab_type === "confirmed");
    assert.equal(jobAfterUpdate.jc_job_revenue, null, "Retired jc_job_revenue remains null");
    assert.equal(Number(jobAfterUpdate.revenue), 15000, "Automation must NOT overwrite existing Confirmed revenue when Revenue mismatch = Ignore");
  }

  // 2) Standard (non-JobCosting) tenant with dashConf Missing job? = Include, Revenue mismatch? = Ignore
  {
    const fixture = buildPureRelationalPhase9TenantFixture();
    fixture.tables.pulse_jobs = [];
    fixture.tables.pulse_job_invoices = [];
    fixture.tables.pulse_job_expenses = [];
    fixture.tables.crm_deals_raw = [
      {
        id: makeSyntheticUuid(9882),
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        project_code: "STD-NEW-15K",
        company_name: "Next 15",
        deal_name: "Standard Confirmed Deal",
        revenue: 15000,
        direct_costs: 0,
        start_date: "2027-01-15",
        end_date: "2027-12-20",
        likelihood: 1,
        status: "Won",
        deal_type: "Project",
        lead_source: "Direct",
        date_added: "2026-12-15",
        product_line: "",
        sheet_row_num: 2,
        sort_order: 2,
        raw_row: ["Next 15", "Standard Confirmed Deal", "STD-NEW-15K", 15000, 0, "2027-01-15", "2027-12-20", 1, "Won", "Project", "Direct", "2026-12-15", "", "Yes", ""],
      },
    ];

    const { harness } = makeStrictHarness(fixture, {
      mutateAlertGrid: (alert) => {
        alert[61][4] = "Ignore"; // dashConf Revenue mismatch?
        alert[74][4] = "Ignore"; // crmConf Revenue mismatch?
      },
    });

    const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
    const repo0 = await loadPureAutomatorRepo(ctx, {
      includeConfirmed: true,
      includePipeline: true,
      includeMasterTables: ["crmDeals"],
    });
    const seed0 = buildMasterComparisonSeedGridsFromBundle(repo0.masterBundle);
    const evalCreate = evaluateRelationalCrmDomain({
      clientId: repo0.clientId,
      clientName: repo0.clientName,
      masterBundle: repo0.masterBundle,
      confCalcsGrid: [],
      pipeCalcsGrid: [],
      dataChgAlertGrid: repo0.masterBundle.config.data_chg_alert_grid,
      keyInfoGrid: repo0.masterBundle.config.master_key_info_grid,
      crmListSeed: seed0.CRMList,
      crmCompSeed: seed0.CRMComp,
      crmMode: "Confirmed",
      entityInputs: repo0.buildComparisonEntityInputs(),
    });
    const newFlagged = evalCreate.flaggedRows.find((r) => r.side === "app_vs_pulse" && r.entity_key === "STD-NEW-15K");
    assert.ok(newFlagged);
    assert.equal(newFlagged.action_payload.CP, 15000, "New missing Standard job must emit CRM Revenue (15000), not <IGNORE>");

    const crmRes = await runPureCrmSequenceDirect(ctx, {
      dryRun: false,
      skipPull: true,
      nowDate: new Date("2026-12-15T16:40:00.000Z"),
    });
    assert.equal(crmRes.success, true);

    const createdStdJob = harness.supabase
      .__getRows("pulse_jobs")
      .find((j) => j.project_code === "STD-NEW-15K" && j.tab_type === "confirmed");
    assert.ok(createdStdJob, "New Confirmed Standard job STD-NEW-15K must be created");
    assert.equal(Number(createdStdJob.revenue), 15000, "New Confirmed Standard job must receive revenue = 15000");
  }
});

test("Cat15.6 pure_entity loadDomainContextData_ loads pulse_crm_overrides so persisted discrepancies and CRMComp parity match reference evaluator", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  fixture.tables.pulse_discrepancies = [];
  fixture.tables.pulse_jobs = [
    ...(fixture.tables.pulse_jobs || []).filter((j) => j.tab_type === "confirmed"),
    {
      id: makeSyntheticUuid(9951),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "pipeline",
      sort_order: 2,
      sheet_row_num: 2,
      sheet_child_row_count: 0,
      customer_name: "SpecterOps",
      job_name: "Planning for 2027 events",
      project_code: "20985599",
      lead_owner: "",
      date_confirmed: "2026-11-18",
      lead_source: "",
      uneven_split: "",
      revenue: 60000,
      direct_costs: 18000,
      recharged_expenses: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      product_line: "",
      start_date: "2027-01-11",
      end_date: "2027-03-11",
      no_end_date: false,
      likelihood_pct: 0.3,
      copied_to_confirmed: "No",
      raw_scalars: { 3: "2026-11-18" },
      extra_fields: {},
    },
  ];
  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(9952),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "20985599",
      company_name: "SpecterOps",
      deal_name: "Planning for 2027 events",
      revenue: 60000,
      direct_costs: 0,
      start_date: "2027-01-11",
      end_date: "2027-03-11",
      likelihood: 0.3,
      status: "Meeting",
      deal_type: "Project",
      lead_source: "",
      date_added: "2026-11-18",
      product_line: "",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: ["SpecterOps", "Planning for 2027 events", "20985599", 60000, 0, "2027-01-11", "2027-03-11", 0.3, "Meeting", "Project", "", "2026-11-18", "", "Yes", ""],
    },
  ];
  fixture.tables.pulse_crm_overrides = [
    {
      id: makeSyntheticUuid(9953),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "20985599",
      project_code_norm: "20985599",
      job_id: makeSyntheticUuid(9951),
      end_client_name: "SpecterOps",
      job_name: "Planning for 2027 events",
      crm_tool: "Capsule",
      field_overrides: {
        directCosts: {
          note: "Direct costs not coming from Capsule",
          tabName: "Pipeline",
          forcedAt: "2026-12-16T11:20:49.251Z",
          forcedBy: "paul@gothrive.uk",
          forcedValue: 18000,
          graceEndsAt: "2026-12-30T11:20:49.251Z",
          forcedByRole: "Admin",
          crmBaselineValue: 0,
        },
      },
      stage_override: null,
      conflict_state: null,
      superseded_events: [],
    },
  ];

  const { harness } = makeStrictHarness(fixture, {
    mutateSeeds: (seeds) => {
      ["Project code", "Client", "Job name", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Project / retainer", "VAT?"].forEach(
        (h, i) => {
          seeds.crmComp[4][40 + i] = h;
        }
      );
    },
  });
  invalidateClientRelationalDiscrepanciesCache();
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  // 1) With active directCosts CRM override in pure_entity mode, 20985599 must NOT be flagged and parity must be 100% matched
  await computeAndPersistRelationalDiscrepancies(ctx, { domains: ["inv", "dir", "crm"], source: "db" });
  const rowsWithOverride = harness.supabase
    .__getRows("pulse_discrepancies")
    .filter((r) => r.side !== "meta" && String(r.entity_key) === "20985599");
  assert.equal(
    rowsWithOverride.length,
    0,
    `Active CRM override must suppress directCostsMismatch in persisted pulse_discrepancies, got: ${JSON.stringify(rowsWithOverride)}`
  );

  const parityWithOverride = await verifyRelationalDiscrepanciesParity({ clientName: fixture.clientName });
  assert.equal(parityWithOverride.results?.[0]?.matched, true, `Expected 0 parity diffs with override, got: ${JSON.stringify(parityWithOverride.results?.[0]?.sampleMismatches)}`);
  assert.equal(parityWithOverride.results?.[0]?.totalMismatchCount, 0);

  // 2) Removing the override must expose directCostsMismatch in pulse_discrepancies (proving the override was active)
  await harness.supabase.from("pulse_crm_overrides").delete().eq("client_id", fixture.clientId);
  invalidateClientRelationalDiscrepanciesCache();
  await computeAndPersistRelationalDiscrepancies(ctx, { domains: ["crm"], crmModes: ["Pipeline"], source: "db" });
  const rowsWithoutOverride = harness.supabase
    .__getRows("pulse_discrepancies")
    .filter((r) => r.side !== "meta" && String(r.entity_key) === "20985599");
  assert.ok(rowsWithoutOverride.length > 0, "Without override, directCostsMismatch must be persisted");
  assert.equal(rowsWithoutOverride.every((r) => r.discrepancy_flags?.directCostsMismatch === true), true);
});

test("Cat15.8 extractCrmFieldMappingsFromTki & resolveCrmSyncLockStateDirect_ read top-level crm_field_mappings and fail closed on empty", async () => {
  const populatedMappings = {
    leadSource: { crmField: "", formatRule: "Actual" },
    productLine: { crmField: "", formatRule: "Actual" },
    dateAddedToPipeline: { crmField: "Created At", formatRule: "" },
    projectRetainer: { crmField: "", formatRule: "All project" },
    directCosts: { crmField: "", formatRule: "" },
  };
  const legacyMappings = {
    leadSource: { crmField: "Legacy Source", formatRule: "Actual" },
  };

  assert.equal(
    extractCrmFieldMappingsFromTki({
      crm_field_mappings: populatedMappings,
      automation_config: { crm: { fieldMappings: legacyMappings } },
    }),
    populatedMappings
  );
  assert.equal(
    extractCrmFieldMappingsFromTki({
      crm_field_mappings: {},
      automation_config: { crm: { fieldMappings: legacyMappings } },
    }),
    legacyMappings
  );
  assert.equal(extractCrmFieldMappingsFromTki({ crm_field_mappings: {}, automation_config: { crm: { fieldMappings: {} } } }), null);
  assert.equal(extractCrmFieldMappingsFromTki({ crm_field_mappings: [] }), null);
  assert.equal(extractCrmFieldMappingsFromTki(null), null);

  for (const emptyMappings of [{}, [], null]) {
    const failClosed = resolveCrmFieldLocksForClient({
      crmTool: "Capsule",
      crmDrives: "Pipeline",
      crmFieldMappings: emptyMappings,
      crmRules: null,
      isJobCosting: false,
    });
    assert.equal(failClosed.Pipeline.lockedFields.leadSrc, true);
    assert.equal(failClosed.Pipeline.lockedFields.prodLine, true);
    assert.equal(failClosed.Pipeline.lockedFields.projectRetainer, true);
    assert.equal(failClosed.Pipeline.lockedFields.dateConf, true);
  }

  const fixture = buildPureRelationalPhase9TenantFixture();
  const pipeJob = fixture.tables.pulse_jobs.find((j) => j.id === fixture.jobPipeId);
  pipeJob.project_code = "CAP-101";

  const oneSidedRules = {
    dashPipe: [
      { label: "Client mismatch?", gasAction: "Include" },
      { label: "Job name mismatch?", gasAction: "Include" },
      { label: "Revenue mismatch?", gasAction: "Include" },
      { label: "Direct costs mismatch?", gasAction: "Ignore" },
      { label: "Start date mismatch?", gasAction: "Include" },
      { label: "End date mismatch?", gasAction: "Include" },
      { label: "% likel. mismatch", gasAction: "Include" },
      { label: "Product line mismatch?", gasAction: "Include" },
      { label: "Lead source mismatch?", gasAction: "Include" },
      { label: "Project / retainer mismatch?", gasAction: "Include" },
      { label: "Date added mismatch?", gasAction: "Include" },
    ],
    crmPipe: [
      { label: "Client mismatch?", gasAction: "Include" },
      { label: "Job name mismatch?", gasAction: "Include" },
      { label: "Revenue mismatch?", gasAction: "Include" },
      { label: "Direct costs mismatch?", gasAction: "Include" },
      { label: "Start date mismatch?", gasAction: "Include" },
      { label: "End date mismatch?", gasAction: "Include" },
      { label: "% likel. mismatch", gasAction: "Include" },
      { label: "Product line mismatch?", gasAction: "Include" },
      { label: "Lead source mismatch?", gasAction: "Include" },
      { label: "Project / retainer mismatch?", gasAction: "Include" },
      { label: "Date added mismatch?", gasAction: "Include" },
    ],
  };

  const { harness } = makeStrictHarness(fixture, {
    mutateSeeds: (seeds) => {
      seeds.keyInfo[7][16] = "Capsule";
      seeds.keyInfo[8][16] = "Pipeline";
    },
    crmConfRules: oneSidedRules,
  });
  const tkiRow = harness.supabase.__getRows("tenant_key_info")[0];
  tkiRow.crm_tool = "Capsule";
  tkiRow.crm_drives = "Pipeline";
  tkiRow.crm_field_mappings = populatedMappings;
  if (tkiRow.automation_config?.crm) {
    delete tkiRow.automation_config.crm.fieldMappings;
  }
  harness.supabase.__setRows("tenant_key_info", [tkiRow]);
  invalidateTenantKeyInfoCache();

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const lock1 = await resolveCrmSyncLockStateDirect_(ctx, "Pipeline", pipeJob);
  assert.equal(lock1.isCrmSynced, true);
  assert.equal(lock1.lockedFields.leadSrc, false, "Unmapped leadSource must unlock via tki.crm_field_mappings");
  assert.equal(lock1.lockedFields.prodLine, false, "Unmapped productLine must unlock via tki.crm_field_mappings");
  assert.equal(lock1.lockedFields.projectRetainer, true, "Fixed formatRule 'All project' must keep Type locked");
  assert.equal(lock1.lockedFields.dateConf, true, "Mapped dateAddedToPipeline must keep Date added locked");
  assert.equal(lock1.lockedFields.directCosts, true, "Single-sided Ignore on Direct costs must stay locked");

  tkiRow.automation_config.crm.rules.crmPipe = oneSidedRules.crmPipe.map((r) =>
    /direct\s*cost/i.test(r.label) ? { ...r, gasAction: "Ignore" } : r
  );
  harness.supabase.__setRows("tenant_key_info", [tkiRow]);
  invalidateTenantKeyInfoCache();
  const lock2 = await resolveCrmSyncLockStateDirect_(ctx, "Pipeline", pipeJob);
  assert.equal(lock2.lockedFields.directCosts, false, "Both-sided Ignore on Direct costs must unlock");
});
