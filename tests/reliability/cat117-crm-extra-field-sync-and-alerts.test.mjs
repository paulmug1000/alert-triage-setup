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

const { resetOfflineHarness, createMockReqRes } = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");

const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
  invalidateMasterEngineCache,
} = await import("../../services/masterEngineService.js");
const {
  extractTypedKeyInfoFromGrids,
  invalidateTenantKeyInfoCache,
  patchMasterGridsFromTenantKeyInfo,
} = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache, buildMasterComparisonSeedGridsFromBundle } = await import("../../services/relationalMasterService.js");
const { computeAndPersistNativeMasterComparisons, invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const { loadPureAutomatorRepo } = await import("../../services/automators/relationalAutomatorRepo.js");
const { evaluateRelationalCrmDomain } = await import("../../services/relationalComparisonEngine.js");
const { runPureCrmSequenceDirect } = await import("../../services/automators/pureCrmAutomatorService.js");
const { readCRMCompAlerts } = await import("../../services/triageSweepService.js");
const { handleAnalyzeAlert } = await import("../../services/triageAnalyzerService.js");
const { memoryCache } = await import("../../services/cacheService.js");
const {
  getDefaultExtraCrmRulesForBucket,
  resolveEffectiveCrmRuleList,
  resolveCrmFieldLocksForClient,
  isCrmExtraFieldMapped,
} = await import("../../utils/crmSyncPermissions.js");

const ADMIN_USER = {
  email: "admin@pulse.test",
  name: "Admin",
  role: "Admin",
  isAdmin: true,
  isReadOnly: false,
};

function makeMasterSeedGrids({ crmDrives = "PipeAndConf" } = {}) {
  const keyInfo = Array.from({ length: 30 }, () => new Array(26).fill(""));
  keyInfo[1][1] = "2026-04-01";
  keyInfo[7][1] = "Cash";
  keyInfo[8][1] = 0.2;
  keyInfo[10][3] = "Standard";
  keyInfo[11][3] = 800;
  keyInfo[12][3] = 400;
  keyInfo[14][3] = "Dates";
  keyInfo[17][5] = "Raw date rounding";
  keyInfo[8][16] = crmDrives;
  keyInfo[7][16] = "HubSpot";
  keyInfo[27][23] = "sheet-phase9-client";

  const alert = Array.from({ length: 120 }, () => new Array(68).fill(""));
  alert[1][2] = "Confirmed";
  alert[2][2] = "Pipeline";
  alert[3][1] = 28;
  alert[54][1] = "All";
  alert[55][1] = "All";
  alert[81][1] = "Yes";

  const baseLabels = [
    "Missing job?",
    "Client mismatch?",
    "Job name mismatch?",
    "Revenue mismatch?",
    "Direct costs mismatch?",
    "Start date mismatch?",
    "End date mismatch?",
    "% likel. mismatch",
  ];
  baseLabels.forEach((lbl, idx) => {
    alert[58 + idx][0] = lbl; alert[58 + idx][1] = "Include"; alert[58 + idx][2] = "Include";
    alert[58 + idx][3] = lbl; alert[58 + idx][4] = "Include"; alert[58 + idx][5] = "Include";
    alert[71 + idx][0] = lbl; alert[71 + idx][1] = "Include"; alert[71 + idx][2] = "Include";
    alert[71 + idx][3] = lbl; alert[71 + idx][4] = "Include"; alert[71 + idx][5] = "Include";
  });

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
  });
  const aoHdrs = ["Project code", "Client", "Job name", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Project / retainer", "VAT?"];
  aoHdrs.forEach((h, i) => {
    crmComp[4][40 + i] = h;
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

function makeStrictHarness(fixture, { crmDrives = "PipeAndConf", fieldMappings = null, crmRules = null, mutateAlertGrid = null } = {}) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalMasterCache();
  invalidateClientYmLookupsCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();

  const tables = JSON.parse(JSON.stringify(fixture.tables));
  const seeds = makeMasterSeedGrids({ crmDrives });
  if (typeof mutateAlertGrid === "function") mutateAlertGrid(seeds.alert);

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
  tables.alert_memory = tables.alert_memory || [];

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
    if (fieldMappings) {
      extracted.crm_field_mappings = { ...(extracted.crm_field_mappings || {}), ...fieldMappings };
    }
    if (crmRules) {
      extracted.automation_config = {
        ...(extracted.automation_config || {}),
        crm: {
          ...(extracted.automation_config?.crm || {}),
          rules: {
            ...(extracted.automation_config?.crm?.rules || {}),
            ...crmRules,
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

test("Cat117.1 Extra CRM rules default by crm_drives and unlock mapped fields when both sides Ignore", () => {
  const pipeOnlyConf = getDefaultExtraCrmRulesForBucket("dashConf", "Pipeline");
  assert.equal(pipeOnlyConf.find((r) => /product line/i.test(r.label))?.gasAction, "Ignore");
  assert.equal(pipeOnlyConf.find((r) => /product line/i.test(r.label))?.pmaAction, "Ignore");
  assert.equal(pipeOnlyConf.some((r) => /date added/i.test(r.label)), false, "Date added is Pipeline-only");

  const pipeAndConfConf = getDefaultExtraCrmRulesForBucket("dashConf", "PipeAndConf");
  assert.equal(pipeAndConfConf.find((r) => /product line/i.test(r.label))?.gasAction, "Include");
  assert.equal(pipeAndConfConf.find((r) => /lead source/i.test(r.label))?.gasAction, "Include");
  assert.equal(pipeAndConfConf.find((r) => /project \/ retainer/i.test(r.label))?.gasAction, "Exclude");
  assert.equal(pipeAndConfConf.find((r) => /project \/ retainer/i.test(r.label))?.pmaAction, "Include");

  const pipeDefault = getDefaultExtraCrmRulesForBucket("dashPipe", "Pipeline");
  assert.equal(pipeDefault.find((r) => /date added/i.test(r.label))?.gasAction, "Include");
  assert.equal(pipeDefault.find((r) => /project \/ retainer/i.test(r.label))?.gasAction, "Include");

  const mappings = {
    productLine: { crmField: "Project type" },
    leadSource: { crmField: "Lead source" },
    projectRetainer: { crmField: "Type", formatRule: "From CRM" },
    dateAddedToPipeline: { crmField: "Created At" },
  };
  assert.equal(isCrmExtraFieldMapped(mappings, "productLine"), true);
  assert.equal(isCrmExtraFieldMapped({ projectRetainer: { crmField: "Type", formatRule: "From CRM" } }, "projectRetainer"), true);
  assert.equal(isCrmExtraFieldMapped({ projectRetainer: { crmField: "Project type", formatRule: "FromCRMConvertOrAllProject" } }, "projectRetainer"), true);
  assert.equal(isCrmExtraFieldMapped({ projectRetainer: { crmField: "", formatRule: "All project" } }, "projectRetainer"), false);
  assert.equal(isCrmExtraFieldMapped({ projectRetainer: { crmField: "", formatRule: "From CRM" } }, "projectRetainer"), false);

  const ignoredRules = {
    dashConf: resolveEffectiveCrmRuleList("dashConf", [
      { label: "Product line mismatch?", gasAction: "Ignore", pmaAction: "Include" },
    ], { crmDrives: "PipeAndConf" }),
    crmConf: resolveEffectiveCrmRuleList("crmConf", [
      { label: "Product line mismatch?", gasAction: "Ignore", pmaAction: "Include" },
    ], { crmDrives: "PipeAndConf" }),
    dashPipe: resolveEffectiveCrmRuleList("dashPipe", [
      { label: "Date added mismatch?", gasAction: "Ignore", pmaAction: "Include" },
    ], { crmDrives: "PipeAndConf" }),
    crmPipe: resolveEffectiveCrmRuleList("crmPipe", [
      { label: "Date added mismatch?", gasAction: "Ignore", pmaAction: "Include" },
    ], { crmDrives: "PipeAndConf" }),
  };

  const locks = resolveCrmFieldLocksForClient({
    crmTool: "HubSpot",
    crmDrives: "PipeAndConf",
    crmFieldMappings: mappings,
    crmRules: ignoredRules,
  });
  assert.equal(locks.Confirmed.lockedFields.prodLine, false, "Mapped Product line unlocks when both sides Ignore");
  assert.equal(locks.Confirmed.lockedFields.leadSrc, true, "Mapped Lead source stays locked when defaulted to Include");
  assert.equal(locks.Pipeline.lockedFields.dateConf, false, "Mapped Date added unlocks on Pipeline when both sides Ignore");
});

test("Cat117.2 Product line & Lead source auto-sync on Confirmed and carry through Pipeline->Confirmed promotion", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const pipeJob = fixture.tables.pulse_jobs.find((j) => j.id === fixture.jobPipeId);
  pipeJob.project_code = "PROMO-PL6";
  pipeJob.customer_name = "Next 15";
  pipeJob.job_name = "Breakfast Club";
  pipeJob.revenue = 68000;
  pipeJob.product_line = "PL3 - Team Coaching";
  pipeJob.lead_source = "Referral";
  pipeJob.raw_scalars = {
    ...(pipeJob.raw_scalars || {}),
    0: "Next 15",
    1: "Breakfast Club",
    2: "PROMO-PL6",
    4: "Referral",
    32: 68000,
    36: "PL3 - Team Coaching",
  };

  const confJob = fixture.tables.pulse_jobs.find((j) => j.id === fixture.jobConfId);
  confJob.project_code = "CONF-PL-LS";
  confJob.customer_name = "Acme Co";
  confJob.job_name = "Advisory Work";
  confJob.product_line = "PL1 - Diagnostic";
  confJob.lead_source = "Inbound";
  confJob.raw_scalars = {
    ...(confJob.raw_scalars || {}),
    0: "Acme Co",
    1: "Advisory Work",
    2: "CONF-PL-LS",
    4: "Inbound",
    36: "PL1 - Diagnostic",
  };

  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(11701),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "PROMO-PL6",
      company_name: "Next 15",
      deal_name: "Breakfast Club",
      revenue: 68000,
      direct_costs: 0,
      start_date: "2026-11-01",
      end_date: "2026-12-31",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "Partner",
      date_added: "2026-10-15",
      product_line: "PL6 - 121 Coaching",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: ["Next 15", "Breakfast Club", "PROMO-PL6", 68000, 0, "2026-11-01", "2026-12-31", 1, "Won", "Project", "Partner", "2026-10-15", "PL6 - 121 Coaching", "Yes", ""],
    },
    {
      id: makeSyntheticUuid(11702),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "CONF-PL-LS",
      company_name: "Acme Co",
      deal_name: "Advisory Work",
      revenue: Number(confJob.revenue) || 5000,
      direct_costs: Number(confJob.direct_costs) || 1000,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "Outbound",
      date_added: "2026-10-10",
      product_line: "PL2 - Business Advisory",
      sheet_row_num: 3,
      sort_order: 3,
      raw_row: ["Acme Co", "Advisory Work", "CONF-PL-LS", Number(confJob.revenue) || 5000, Number(confJob.direct_costs) || 1000, "2026-11-01", "2026-11-30", 1, "Won", "Project", "Outbound", "2026-10-10", "PL2 - Business Advisory", "Yes", ""],
    },
  ];

  const { harness } = makeStrictHarness(fixture, {
    crmDrives: "PipeAndConf",
    fieldMappings: {
      productLine: { crmField: "Prod. line", formatRule: "Actual" },
      leadSource: { crmField: "Lead src", formatRule: "Actual" },
      projectRetainer: { crmField: "Project / retainer", formatRule: "From CRM" },
      dateAddedToPipeline: { crmField: "Date added", formatRule: "" },
    },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const crmRes = await runPureCrmSequenceDirect(ctx, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-12-15T16:40:00.000Z"),
  });
  assert.equal(crmRes.success, true);

  const jobsAfter = harness.supabase.__getRows("pulse_jobs");
  const promotedConf = jobsAfter.find((j) => j.project_code === "PROMO-PL6" && j.tab_type === "confirmed");
  assert.ok(promotedConf, "Promoted Confirmed job PROMO-PL6 must exist");
  assert.equal(promotedConf.product_line, "PL6 - 121 Coaching", "Right-compare promotion must carry updated CRM product_line");
  assert.equal(promotedConf.lead_source, "Partner", "Right-compare promotion must carry updated CRM lead_source");

  const updatedConf = jobsAfter.find((j) => j.id === confJob.id);
  assert.equal(updatedConf.product_line, "PL2 - Business Advisory", "Confirmed product_line must auto-sync from CRM");
  assert.equal(updatedConf.lead_source, "Outbound", "Confirmed lead_source must auto-sync from CRM");
});

test("Cat117.3 Unmapped extra CRM fields stay completely silent", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const confJob = fixture.tables.pulse_jobs.find((j) => j.id === fixture.jobConfId);
  confJob.project_code = "UNMAP-1";
  confJob.product_line = "Manual PL";
  confJob.lead_source = "Manual Referral";
  confJob.start_date = "1-Nov-26";
  confJob.end_date = "30-Nov-26";
  confJob.raw_scalars = {
    ...(confJob.raw_scalars || {}),
    2: "UNMAP-1",
    4: "Manual Referral",
    36: "Manual PL",
    37: "1-Nov-26",
    38: "30-Nov-26",
  };
  fixture.tables.pulse_jobs = [confJob];

  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(11703),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "UNMAP-1",
      company_name: confJob.customer_name,
      deal_name: confJob.job_name,
      revenue: Number(confJob.revenue) || 5000,
      direct_costs: Number(confJob.direct_costs) || 1000,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "",
      date_added: "2026-10-10",
      product_line: "",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: [confJob.customer_name, confJob.job_name, "UNMAP-1", Number(confJob.revenue) || 5000, Number(confJob.direct_costs) || 1000, "2026-11-01", "2026-11-30", 1, "Won", "Project", "", "2026-10-10", "", "Yes", ""],
    },
  ];

  makeStrictHarness(fixture, {
    crmDrives: "PipeAndConf",
    fieldMappings: {
      productLine: { crmField: "", formatRule: "Actual" },
      leadSource: { crmField: "", formatRule: "Actual" },
      projectRetainer: { crmField: "", formatRule: "From CRM" },
      dateAddedToPipeline: { crmField: "", formatRule: "" },
    },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const repo = await loadPureAutomatorRepo(ctx, { includeConfirmed: true, includePipeline: true, includeMasterTables: ["crmDeals"] });
  const seeds = buildMasterComparisonSeedGridsFromBundle(repo.masterBundle);
  const res = evaluateRelationalCrmDomain({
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
  assert.equal(res.flaggedRows.length, 0, "Unmapped Product line / Lead source must never raise discrepancies");
});

test("Cat117.4 Blank CRM value raises PMA alert without auto-wiping Pulse and offers Clear/Ignore options", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const confJob = fixture.tables.pulse_jobs.find((j) => j.id === fixture.jobConfId);
  confJob.project_code = "BLANK-PL";
  confJob.product_line = "PL2 - Business Advisory";
  confJob.raw_scalars = { ...(confJob.raw_scalars || {}), 2: "BLANK-PL", 36: "PL2 - Business Advisory" };

  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(11704),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "BLANK-PL",
      company_name: confJob.customer_name,
      deal_name: confJob.job_name,
      revenue: Number(confJob.revenue) || 5000,
      direct_costs: Number(confJob.direct_costs) || 1000,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "",
      date_added: "",
      product_line: "",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: [confJob.customer_name, confJob.job_name, "BLANK-PL", Number(confJob.revenue) || 5000, Number(confJob.direct_costs) || 1000, "2026-11-01", "2026-11-30", 1, "Won", "Project", "", "", "", "Yes", ""],
    },
  ];

  const { harness } = makeStrictHarness(fixture, {
    crmDrives: "PipeAndConf",
    fieldMappings: {
      productLine: { crmField: "Project type", formatRule: "Actual" },
      leadSource: { crmField: "", formatRule: "Actual" },
      projectRetainer: { crmField: "", formatRule: "From CRM" },
      dateAddedToPipeline: { crmField: "", formatRule: "" },
    },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const crmRes = await runPureCrmSequenceDirect(ctx, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-12-15T16:40:00.000Z"),
  });
  assert.equal(crmRes.success, true);

  const jobAfter = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === confJob.id);
  assert.equal(jobAfter.product_line, "PL2 - Business Advisory", "Automation must NOT wipe Pulse product_line when CRM is blank");

  await computeAndPersistNativeMasterComparisons(ctx, { domains: ["crm"], source: "db" });
  const alerts = await readCRMCompAlerts(null, fixture.masterSheetId, "Confirmed", ["crmConfDashDiscr", "crmConfAppDiscr"], fixture.masterSheetId);
  const plAlert = alerts.find((a) => a.alertType === "crmConfDashDiscr" && a.mismatchFields?.includes("Product line"));
  assert.ok(plAlert, "Blank CRM product_line must raise crmConfDashDiscr alert with 'Product line' mismatch");

  const { req, res } = createMockReqRes({
    method: "POST",
    body: {
      alert: {
        ...plAlert,
        clientName: fixture.clientName,
        clientId: fixture.clientSheetId,
        masterSheetId: fixture.masterSheetId,
      },
      automationCommanderSheetId: "ac-sheet",
    },
    sessionUser: ADMIN_USER,
  });
  await handleAnalyzeAlert(req, res, null);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body?.success, true);
  assert.ok(Array.isArray(res.body?.options) && res.body.options.length >= 2);
  assert.match(res.body.options[0].title, /Clear product line in Pulse \(CRM is blank\)/i);
  assert.deepEqual(res.body.options[0].cellUpdates, [{ cell: `AK${confJob.sheet_row_num}`, value: "" }]);
  assert.equal(res.body.options[1].matchType, "ignore");
});

test("Cat117.5 Confirmed Project/retainer guard blocks auto-conversion while Pipeline syncs Project/retainer & Date added", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const pipeJob = fixture.tables.pulse_jobs.find((j) => j.id === fixture.jobPipeId);
  pipeJob.project_code = "PIPE-TYPE-DATE";
  pipeJob.job_type = "Project";
  pipeJob.date_confirmed = "01-Oct-26";
  pipeJob.raw_scalars = { ...(pipeJob.raw_scalars || {}), 2: "PIPE-TYPE-DATE", 3: "01-Oct-26", 35: "Project" };

  const confJob = fixture.tables.pulse_jobs.find((j) => j.id === fixture.jobConfId);
  confJob.project_code = "CONF-TYPE-GUARD";
  confJob.job_type = "Project";
  confJob.raw_scalars = { ...(confJob.raw_scalars || {}), 2: "CONF-TYPE-GUARD", 35: "Project" };

  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(11705),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "PIPE-TYPE-DATE",
      company_name: pipeJob.customer_name,
      deal_name: pipeJob.job_name,
      revenue: Number(pipeJob.revenue) || 2000,
      direct_costs: Number(pipeJob.direct_costs) || 500,
      start_date: "2026-11-01",
      end_date: "2026-12-31",
      likelihood: 0.5,
      status: "Open",
      deal_type: "Retainer",
      lead_source: "",
      date_added: "2026-10-20",
      product_line: "",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: [pipeJob.customer_name, pipeJob.job_name, "PIPE-TYPE-DATE", Number(pipeJob.revenue) || 2000, Number(pipeJob.direct_costs) || 500, "2026-11-01", "2026-12-31", 0.5, "Open", "Retainer", "", "2026-10-20", "", "Yes", ""],
    },
    {
      id: makeSyntheticUuid(11706),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "CONF-TYPE-GUARD",
      company_name: confJob.customer_name,
      deal_name: confJob.job_name,
      revenue: Number(confJob.revenue) || 5000,
      direct_costs: Number(confJob.direct_costs) || 1000,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      likelihood: 1,
      status: "Won",
      deal_type: "Retainer",
      lead_source: "",
      date_added: "2026-10-10",
      product_line: "",
      sheet_row_num: 3,
      sort_order: 3,
      raw_row: [confJob.customer_name, confJob.job_name, "CONF-TYPE-GUARD", Number(confJob.revenue) || 5000, Number(confJob.direct_costs) || 1000, "2026-11-01", "2026-11-30", 1, "Won", "Retainer", "", "2026-10-10", "", "Yes", ""],
    },
  ];

  // Even if someone manually attempted to put Project / retainer = Include on Confirmed, Confirmed structural guard blocks in-place mutation
  const { harness } = makeStrictHarness(fixture, {
    crmDrives: "PipeAndConf",
    fieldMappings: {
      productLine: { crmField: "", formatRule: "Actual" },
      leadSource: { crmField: "", formatRule: "Actual" },
      projectRetainer: { crmField: "Project / retainer", formatRule: "From CRM" },
      dateAddedToPipeline: { crmField: "Date added", formatRule: "" },
    },
    crmRules: {
      dashConf: resolveEffectiveCrmRuleList("dashConf", [
        { label: "Project / retainer mismatch?", gasAction: "Include", pmaAction: "Include" },
      ], { crmDrives: "PipeAndConf" }),
      crmConf: resolveEffectiveCrmRuleList("crmConf", [
        { label: "Project / retainer mismatch?", gasAction: "Include", pmaAction: "Include" },
      ], { crmDrives: "PipeAndConf" }),
    },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const crmRes = await runPureCrmSequenceDirect(ctx, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-12-15T16:40:00.000Z"),
  });
  assert.equal(crmRes.success, true);

  const jobsAfter = harness.supabase.__getRows("pulse_jobs");
  const pipeAfter = jobsAfter.find((j) => j.id === pipeJob.id);
  assert.equal(pipeAfter.job_type, "Retainer", "Pipeline job_type must auto-update from CRM");
  assert.equal(pipeAfter.date_confirmed, "20-Oct-26", "Pipeline date_added must auto-update from CRM");

  const confAfter = jobsAfter.find((j) => j.id === confJob.id);
  assert.equal(confAfter.job_type, "Project", "Confirmed job_type must NEVER auto-convert in-place");

  await computeAndPersistNativeMasterComparisons(ctx, { domains: ["crm"], source: "db" });
  const confAlerts = await readCRMCompAlerts(null, fixture.masterSheetId, "Confirmed", ["crmConfDashDiscr"], fixture.masterSheetId);
  const typeAlert = confAlerts.find((a) => a.mismatchFields?.includes("Project / retainer"));
  assert.ok(typeAlert, "Confirmed Project / retainer mismatch must raise PMA alert");

  const { req, res } = createMockReqRes({
    method: "POST",
    body: {
      alert: {
        ...typeAlert,
        clientName: fixture.clientName,
        clientId: fixture.clientSheetId,
        masterSheetId: fixture.masterSheetId,
      },
      automationCommanderSheetId: "ac-sheet",
    },
    sessionUser: ADMIN_USER,
  });
  await handleAnalyzeAlert(req, res, null);
  assert.equal(res.statusCode, 200);
  assert.match(res.body?.options?.[0]?.explanation || "", /cannot be updated automatically/i);
});

test("Cat117.6 patchMasterGridsFromTenantKeyInfo caps legacy DataChgAlert rule rows at 8 and preserves B82", () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const { seeds } = makeStrictHarness(fixture, { crmDrives: "PipeAndConf" });
  const dca = seeds.alert;
  dca[81][1] = "No";

  const twelveRules = resolveEffectiveCrmRuleList("dashPipe", [
    { label: "Missing job?", gasAction: "Include", pmaAction: "Include" },
    { label: "Client mismatch?", gasAction: "Include", pmaAction: "Include" },
    { label: "Job name mismatch?", gasAction: "Include", pmaAction: "Include" },
    { label: "Revenue mismatch?", gasAction: "Include", pmaAction: "Include" },
    { label: "Direct costs mismatch?", gasAction: "Ignore", pmaAction: "Ignore" },
    { label: "Start date mismatch?", gasAction: "Include", pmaAction: "Include" },
    { label: "End date mismatch?", gasAction: "Include", pmaAction: "Include" },
    { label: "% likel. mismatch", gasAction: "Include", pmaAction: "Include" },
  ], { crmDrives: "PipeAndConf" });
  assert.equal(twelveRules.length, 12);

  const tki = {
    ...fixture.tables.tenant_key_info[0],
    crm_drives: "PipeAndConf",
    automation_config: {
      crm: {
        pipelineAddJobsToConf: "No",
        rules: {
          dashPipe: twelveRules,
          dashConf: twelveRules,
          crmPipe: twelveRules,
          crmConf: twelveRules,
        },
      },
    },
  };

  const patched = patchMasterGridsFromTenantKeyInfo(tki, {
    masterKeyInfoGrid: seeds.keyInfo,
    dataChgAlertGrid: dca,
  });
  assert.equal(patched.dataChgAlertGrid[81][1], "No", "DataChgAlert!B82 must NEVER be overwritten by >8 CRM rules");
});
