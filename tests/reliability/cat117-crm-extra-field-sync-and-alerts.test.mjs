import { createHash } from "crypto";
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
const { normalizeDateToYmd_ } = await import("../../services/nativeConnectorUtils.js");
const { valuesAreDifferent_, formatDateDdMmYyOrPass_ } = await import("../../services/nativeCrmAutomatorService.js");
const { readCRMCompAlerts } = await import("../../services/triageSweepService.js");
const { handleAnalyzeAlert } = await import("../../services/triageAnalyzerService.js");
const { handleMapUnmappedCrmValue } = await import("../../services/triageActionsService.js");
const { buildAlertFingerprint, buildAlertFingerprintLegacy, normaliseArrayForFingerprint } = await import("../../services/alertMemory.js");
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
  const pulseCrmListOutHeaders = [
    "Client", "Job name", "Project code", "Revenue", "Direct costs",
    "Start date", "End date", "% likel.", "Status", "Project / retainer",
    "Lead src", "Date originally added to pipeline", "Prod. line", "VAT?", "Extra",
  ];
  crmRawHeaders.forEach((h, i) => {
    crmList[1][27 + i] = h;
    crmList[2][i] = h;
    const outHdr = pulseCrmListOutHeaders[i] || h;
    crmList[2][78 + i] = outHdr;
    crmList[2][103 + i] = outHdr;
    crmList[2][124 + i] = outHdr;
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

function makeStrictHarness(fixture, { crmDrives = "PipeAndConf", fieldMappings = null, crmRules = null, mutateAlertGrid = null, mutateKeyInfoGrid = null, mutateCrmListGrid = null } = {}) {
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
  if (typeof mutateKeyInfoGrid === "function") mutateKeyInfoGrid(seeds.keyInfo);
  if (typeof mutateCrmListGrid === "function") mutateCrmListGrid(seeds.crmList);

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
      productLine: { crmField: "Prod. line", formatRule: "Actual" },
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

test("Cat117.7 buildAlertFingerprint preserves pre-change hashes for not_found and traditional CRM alerts", () => {
  const hashOf = (parts) => createHash("sha256").update(parts.join("|")).digest("hex").substring(0, 16);

  // 1. crmPipeAppDiscr:not_found (expanded sheetData[13] + flags[8..11]="")
  const pipeNotFound = {
    clientName: "APPTEST",
    type: "crm",
    flagType: "crmPipeAppDiscr",
    subType: "not_found",
    data: {
      crmData: ["", "", "", "", "", "", "", "", "", "", "", "", ""],
      sheetData: ["Client A", "Job A", "CODE-1", "1000", "200", "1-Nov-26", "30-Nov-26", "50%", "No", "1-Oct-26", "WEB", "PL1", "Yes", "Project"],
      flags: ["1", "", "", "", "", "", "", "", "", "", "", ""],
    },
  };
  const oldPipeNotFoundHash = hashOf([
    "APPTEST",
    "crm",
    "crmPipeAppDiscr",
    JSON.stringify(normaliseArrayForFingerprint(pipeNotFound.data.crmData.slice(0, 10))),
    JSON.stringify(normaliseArrayForFingerprint(pipeNotFound.data.sheetData.slice(0, 13))),
    JSON.stringify(normaliseArrayForFingerprint(pipeNotFound.data.flags.slice(0, 8))),
  ]);
  assert.equal(buildAlertFingerprint(pipeNotFound), oldPipeNotFoundHash);

  // 2. crmConfAppDiscr:not_found (old Confirmed efObjs blanked sheetData[7..11])
  const confNotFound = {
    clientName: "Beyond the Blueprint",
    type: "crm",
    flagType: "crmConfAppDiscr",
    subType: "not_found",
    data: {
      crmData: ["", "", "", "", "", "", "", "", "", "", "", "", ""],
      sheetData: ["Client B", "Job B", "CODE-2", "5000", "1000", "1-Nov-26", "30-Nov-26", "100%", "Yes", "1-Oct-26", "Partner", "PL2", "Yes", "Project"],
      flags: ["1", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0"],
    },
  };
  const oldConfSd = confNotFound.data.sheetData.slice(0, 13);
  for (let i = 7; i <= 11; i++) oldConfSd[i] = "";
  const oldConfHash = hashOf([
    "Beyond the Blueprint",
    "crm",
    "crmConfAppDiscr",
    JSON.stringify(normaliseArrayForFingerprint(confNotFound.data.crmData.slice(0, 10))),
    JSON.stringify(normaliseArrayForFingerprint(oldConfSd)),
    JSON.stringify(normaliseArrayForFingerprint(confNotFound.data.flags.slice(0, 8))),
  ]);
  const oldConfLegacyHash = hashOf([
    "crm",
    "crmConfAppDiscr",
    JSON.stringify(normaliseArrayForFingerprint(confNotFound.data.crmData.slice(0, 10))),
    JSON.stringify(normaliseArrayForFingerprint(oldConfSd)),
    JSON.stringify(normaliseArrayForFingerprint(confNotFound.data.flags.slice(0, 8))),
  ]);
  assert.equal(buildAlertFingerprint(confNotFound), oldConfHash);
  assert.equal(buildAlertFingerprintLegacy(confNotFound), oldConfLegacyHash);

  // 3. When an extra flag IS active, fingerprint differentiates extra flags & unmappedCrmFields
  const extraMismatch = {
    clientName: "Beyond the Blueprint",
    type: "crm",
    flagType: "crmConfDashDiscr",
    subType: "field_mismatch",
    data: {
      crmData: ["Client B", "Job B", "CODE-2", "5000", "0", "1-Nov-26", "30-Nov-26", "100%", "Won", "Project", "", "", ""],
      sheetData: ["CODE-2", "Client B", "Job B", "5000", "0", "1-Nov-26", "30-Nov-26", "", "Project", "", "", "PL2", "Project"],
      flags: ["", "0", "0", "0", "0", "0", "0", "0", "1", "0", "0", "0"],
      unmappedCrmFields: { "Product line": "Facilitation" },
    },
  };
  const extraMismatchChanged = {
    ...extraMismatch,
    data: {
      ...extraMismatch.data,
      unmappedCrmFields: { "Product line": "Workshop" },
    },
  };
  assert.notEqual(buildAlertFingerprint(extraMismatch), buildAlertFingerprint(extraMismatchChanged));
});

test("Cat117.8 Empty Mapped lookup table or missing CRM header keeps extra fields disabled", async () => {
  const mappings = {
    productLine: { crmField: "Account type", formatRule: "Mapped" },
    leadSource: { crmField: "Lead source", formatRule: "Mapped" },
  };
  assert.equal(
    isCrmExtraFieldMapped(mappings, "productLine", {
      productLineMappings: [{ crmProductLine: "", mappedTo: "PL1 - Big" }],
      crmRawHeaders: ["Client", "Job name"],
    }),
    false,
    "Missing header in crm_raw_headers must return false"
  );
  assert.equal(
    isCrmExtraFieldMapped(mappings, "productLine", {
      productLineMappings: [{ crmProductLine: "", mappedTo: "PL1 - Big" }],
      crmRawHeaders: ["Client", "Account type"],
    }),
    false,
    "Mapped field with zero non-blank crmProductLine entries must return false"
  );
  assert.equal(
    isCrmExtraFieldMapped(mappings, "productLine", {
      productLineMappings: [{ crmProductLine: "Enterprise", mappedTo: "PL1 - Big" }],
      crmRawHeaders: ["Client", "Account type"],
    }),
    true
  );

  const fixture = buildPureRelationalPhase9TenantFixture();
  const confJob = fixture.tables.pulse_jobs.find((j) => j.id === fixture.jobConfId);
  confJob.project_code = "EMPTY-MAP-1";
  confJob.product_line = "PL1 - Big & Corporate";
  confJob.lead_source = "Inbound";
  confJob.start_date = "1-Nov-26";
  confJob.end_date = "30-Nov-26";
  confJob.raw_scalars = {
    ...(confJob.raw_scalars || {}),
    2: "EMPTY-MAP-1",
    4: "Inbound",
    36: "PL1 - Big & Corporate",
    37: "1-Nov-26",
    38: "30-Nov-26",
  };
  fixture.tables.pulse_jobs = [confJob];

  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(11708),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "EMPTY-MAP-1",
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
      raw_row: [confJob.customer_name, confJob.job_name, "EMPTY-MAP-1", Number(confJob.revenue) || 5000, Number(confJob.direct_costs) || 1000, "2026-11-01", "2026-11-30", 1, "Won", "Project", "", "2026-10-10", "", "Yes", ""],
    },
  ];

  makeStrictHarness(fixture, {
    crmDrives: "PipeAndConf",
    fieldMappings: {
      productLine: { crmField: "Prod. line", formatRule: "Mapped" },
      leadSource: { crmField: "Lead src", formatRule: "Mapped" },
      projectRetainer: { crmField: "", formatRule: "From CRM" },
      dateAddedToPipeline: { crmField: "", formatRule: "" },
    },
  });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const repo = await loadPureAutomatorRepo(ctx, { includeConfirmed: true, includePipeline: true, includeMasterTables: ["crmDeals"] });
  repo.masterBundle.config.product_line_mappings = [{ crmProductLine: "", mappedTo: "PL1 - Big & Corporate" }];
  repo.masterBundle.config.lead_source_mappings = [];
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
    entityInputs: {
      ...repo.buildComparisonEntityInputs(),
      tenantKeyInfo: {
        ...repo.buildComparisonEntityInputs().tenantKeyInfo,
        product_line_mappings: [{ crmProductLine: "", mappedTo: "PL1 - Big & Corporate" }],
        lead_source_mappings: [],
      },
    },
  });
  assert.equal(res.flaggedRows.length, 0, "Empty Mapped lookup tables must never emit Product line or Lead source discrepancies");
});

test("Cat117.9 Date added ignores same-day timestamps and truncates afternoon serials without +1 day rounding", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const pipeJobSameDay = fixture.tables.pulse_jobs.find((j) => j.id === fixture.jobPipeId);
  pipeJobSameDay.project_code = "DATE-SAMEDAY";
  pipeJobSameDay.date_confirmed = "11-Dec-26";
  pipeJobSameDay.start_date = "1-Nov-26";
  pipeJobSameDay.end_date = "31-Dec-26";
  pipeJobSameDay.revenue = 2000;
  pipeJobSameDay.direct_costs = 500;
  pipeJobSameDay.likelihood_pct = 0.5;
  pipeJobSameDay.raw_scalars = {
    ...(pipeJobSameDay.raw_scalars || {}),
    2: "DATE-SAMEDAY",
    3: 46367,
    32: 2000,
    33: 500,
    37: "1-Nov-26",
    38: "31-Dec-26",
    39: 0.5,
  };

  const pipeJobAfternoon = {
    ...JSON.parse(JSON.stringify(pipeJobSameDay)),
    id: makeSyntheticUuid(11791),
    project_code: "DATE-AFTERNOON",
    job_name: "Afternoon Deal",
    date_confirmed: "10-Sep-25",
    sheet_row_num: 3,
    sort_order: 3,
    raw_scalars: { ...(pipeJobSameDay.raw_scalars || {}), 1: "Afternoon Deal", 2: "DATE-AFTERNOON", 3: 45910 },
  };
  fixture.tables.pulse_jobs = [pipeJobSameDay, pipeJobAfternoon];

  // 46367.42291666667 = 11-Dec-26 10:09, 46363.57638888889 = 07-Dec-26 13:50 (>12:00!)
  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(11709),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "DATE-SAMEDAY",
      company_name: pipeJobSameDay.customer_name,
      deal_name: pipeJobSameDay.job_name,
      revenue: Number(pipeJobSameDay.revenue) || 2000,
      direct_costs: Number(pipeJobSameDay.direct_costs) || 500,
      start_date: "2026-11-01",
      end_date: "2026-12-31",
      likelihood: 0.5,
      status: "Open",
      deal_type: "Project",
      lead_source: "",
      date_added: 46367.42291666667,
      product_line: "",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: [pipeJobSameDay.customer_name, pipeJobSameDay.job_name, "DATE-SAMEDAY", Number(pipeJobSameDay.revenue) || 2000, Number(pipeJobSameDay.direct_costs) || 500, "2026-11-01", "2026-12-31", 0.5, "Open", "Project", "", 46367.42291666667, "", "Yes", ""],
    },
    {
      id: makeSyntheticUuid(11710),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "DATE-AFTERNOON",
      company_name: pipeJobAfternoon.customer_name,
      deal_name: "Afternoon Deal",
      revenue: Number(pipeJobAfternoon.revenue) || 2000,
      direct_costs: Number(pipeJobAfternoon.direct_costs) || 500,
      start_date: "2026-11-01",
      end_date: "2026-12-31",
      likelihood: 0.5,
      status: "Open",
      deal_type: "Project",
      lead_source: "",
      date_added: 46363.57638888889,
      product_line: "",
      sheet_row_num: 3,
      sort_order: 3,
      raw_row: [pipeJobAfternoon.customer_name, "Afternoon Deal", "DATE-AFTERNOON", Number(pipeJobAfternoon.revenue) || 2000, Number(pipeJobAfternoon.direct_costs) || 500, "2026-11-01", "2026-12-31", 0.5, "Open", "Project", "", 46363.57638888889, "", "Yes", ""],
    },
  ];

  const { harness } = makeStrictHarness(fixture, {
    crmDrives: "Pipeline",
    fieldMappings: {
      productLine: { crmField: "", formatRule: "Actual" },
      leadSource: { crmField: "", formatRule: "Actual" },
      projectRetainer: { crmField: "", formatRule: "From CRM" },
      dateAddedToPipeline: { crmField: "Date added", formatRule: "" },
    },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const crmRes = await runPureCrmSequenceDirect(ctx, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-12-16T06:00:00.000Z"),
  });
  assert.equal(crmRes.success, true);

  const jobsAfter = harness.supabase.__getRows("pulse_jobs");
  const afternoonAfter = jobsAfter.find((j) => j.id === pipeJobAfternoon.id);
  assert.equal(afternoonAfter.date_confirmed, "7-Dec-26", "Afternoon serial 46363.576 must floor to 7-Dec-26, never round to 8-Dec-26");

  await computeAndPersistNativeMasterComparisons(ctx, { domains: ["crm"], source: "db" });
  const pipeAlerts = await readCRMCompAlerts(null, fixture.masterSheetId, "Pipeline", ["crmPipeDashDiscr", "crmPipeAppDiscr"], fixture.masterSheetId);
  const dateAlerts = pipeAlerts.filter((a) => (a.mismatchFields || []).includes("Date added"));
  assert.equal(dateAlerts.length, 0, "Neither same-day fractional timestamp nor floored afternoon timestamp should raise Date added alerts");
});

test("Cat117.10 Unmapped Mapped CRM value surfaces interactive map_crm_value option instead of Clear (CRM is blank)", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const confJob = fixture.tables.pulse_jobs.find((j) => j.id === fixture.jobConfId);
  confJob.project_code = "UNMAPPED-PL-VAL";
  confJob.product_line = "PL2 - Business Advisory";
  confJob.start_date = "1-Nov-26";
  confJob.end_date = "30-Nov-26";
  confJob.raw_scalars = {
    ...(confJob.raw_scalars || {}),
    2: "UNMAPPED-PL-VAL",
    36: "PL2 - Business Advisory",
    37: "1-Nov-26",
    38: "30-Nov-26",
  };
  fixture.tables.pulse_jobs = [confJob];

  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(11711),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "UNMAPPED-PL-VAL",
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
      product_line: "Facilitation",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: [confJob.customer_name, confJob.job_name, "UNMAPPED-PL-VAL", Number(confJob.revenue) || 5000, Number(confJob.direct_costs) || 1000, "2026-11-01", "2026-11-30", 1, "Won", "Project", "", "", "Facilitation", "Yes", ""],
    },
  ];

  makeStrictHarness(fixture, {
    crmDrives: "PipeAndConf",
    fieldMappings: {
      productLine: { crmField: "Prod. line", formatRule: "Mapped" },
      leadSource: { crmField: "", formatRule: "Actual" },
      projectRetainer: { crmField: "", formatRule: "From CRM" },
      dateAddedToPipeline: { crmField: "", formatRule: "" },
    },
    mutateKeyInfoGrid: (ki) => {
      ki[1][0] = "Other";
      ki[22][1] = "Advisory";
      ki[22][4] = "Advisory";
      ki[22][5] = "PL1 - Advisory";
    },
    mutateCrmListGrid: (cl) => {
      cl[1][12] = "Mapped";
    },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  await computeAndPersistNativeMasterComparisons(ctx, { domains: ["crm"], source: "db" });
  const alerts = await readCRMCompAlerts(null, fixture.masterSheetId, "Confirmed", ["crmConfDashDiscr"], fixture.masterSheetId);
  const plAlert = alerts.find((a) => a.mismatchFields?.includes("Product line"));
  assert.ok(plAlert, "Unmapped 'Facilitation' value should raise a Product line mismatch alert");
  assert.equal(plAlert.data?.unmappedCrmFields?.["Product line"], "Facilitation");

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
  assert.equal(res.body.options[0].matchType, "map_crm_value");
  assert.match(res.body.options[0].title, /Map or create product line for "Facilitation"/i);
  assert.doesNotMatch(res.body.options[0].title, /Clear product line in Pulse/i);
  const cfg = res.body.options[0].unmappedMappingConfig;
  assert.ok(cfg && Array.isArray(cfg.items) && cfg.items.length === 1);
  assert.equal(cfg.items[0].fieldType, "productLine");
  assert.equal(cfg.items[0].rawCrmValue, "Facilitation");
  assert.ok(cfg.items[0].existingOptions.some((o) => o.value === "PL1 - Advisory"));
  assert.equal(cfg.items[0].canCreateNew, true);
  assert.equal(cfg.items[0].nextPlIndex, 2);
  assert.equal(cfg.targetCol, undefined, "unmappedMappingConfig must never expose spreadsheet coordinates");
  assert.equal(cfg.jobRow, undefined, "unmappedMappingConfig must never expose spreadsheet coordinates");
  assert.equal(res.body.options[1].matchType, "ignore");
});

test("Cat117.11 handleMapUnmappedCrmValue creates Product Line, maps existing Lead Source, updates job, and enforces security & limits", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const confJob1 = fixture.tables.pulse_jobs.find((j) => j.id === fixture.jobConfId);
  confJob1.project_code = "MAP-CREATE-1";
  confJob1.product_line = "PL1 - Advisory";
  confJob1.lead_source = "";
  confJob1.start_date = "1-Nov-26";
  confJob1.end_date = "30-Nov-26";
  confJob1.raw_scalars = {
    ...(confJob1.raw_scalars || {}),
    2: "MAP-CREATE-1",
    4: "",
    36: "PL1 - Advisory",
    37: "1-Nov-26",
    38: "30-Nov-26",
  };
  const confJob2 = {
    ...JSON.parse(JSON.stringify(confJob1)),
    id: makeSyntheticUuid(11792),
    project_code: "MAP-CREATE-2",
    job_name: "Second Facilitation Session",
    sheet_row_num: 3,
    sort_order: 3,
    raw_scalars: {
      ...(confJob1.raw_scalars || {}),
      1: "Second Facilitation Session",
      2: "MAP-CREATE-2",
    },
  };
  const pipeJob = fixture.tables.pulse_jobs.find((j) => j.id === fixture.jobPipeId);
  pipeJob.project_code = "MAP-LS-EXIST";
  pipeJob.lead_source = "REO - Referral (other)";
  pipeJob.product_line = "";
  pipeJob.start_date = "1-Nov-26";
  pipeJob.end_date = "31-Dec-26";
  pipeJob.revenue = 2000;
  pipeJob.direct_costs = 500;
  pipeJob.likelihood_pct = 0.5;
  pipeJob.raw_scalars = {
    ...(pipeJob.raw_scalars || {}),
    2: "MAP-LS-EXIST",
    4: "REO - Referral (other)",
    32: 2000,
    33: 500,
    36: "",
    37: "1-Nov-26",
    38: "31-Dec-26",
    39: 0.5,
  };
  fixture.tables.pulse_jobs = [confJob1, confJob2, pipeJob];

  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(11721),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "MAP-CREATE-1",
      company_name: confJob1.customer_name,
      deal_name: confJob1.job_name,
      revenue: Number(confJob1.revenue) || 5000,
      direct_costs: Number(confJob1.direct_costs) || 1000,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "",
      date_added: "",
      product_line: "Facilitation",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: [confJob1.customer_name, confJob1.job_name, "MAP-CREATE-1", Number(confJob1.revenue) || 5000, Number(confJob1.direct_costs) || 1000, "2026-11-01", "2026-11-30", 1, "Won", "Project", "", "", "Facilitation", "Yes", ""],
    },
    {
      id: makeSyntheticUuid(11722),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "MAP-CREATE-2",
      company_name: confJob2.customer_name,
      deal_name: "Second Facilitation Session",
      revenue: Number(confJob2.revenue) || 5000,
      direct_costs: Number(confJob2.direct_costs) || 1000,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "",
      date_added: "",
      product_line: "Facilitation",
      sheet_row_num: 3,
      sort_order: 3,
      raw_row: [confJob2.customer_name, "Second Facilitation Session", "MAP-CREATE-2", Number(confJob2.revenue) || 5000, Number(confJob2.direct_costs) || 1000, "2026-11-01", "2026-11-30", 1, "Won", "Project", "", "", "Facilitation", "Yes", ""],
    },
    {
      id: makeSyntheticUuid(11723),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "MAP-LS-EXIST",
      company_name: pipeJob.customer_name,
      deal_name: pipeJob.job_name,
      revenue: 2000,
      direct_costs: 500,
      start_date: "2026-11-01",
      end_date: "2026-12-31",
      likelihood: 0.5,
      status: "Open",
      deal_type: "Project",
      lead_source: "Website Benchmark Form",
      date_added: "2026-10-10",
      product_line: "",
      sheet_row_num: 4,
      sort_order: 4,
      raw_row: [pipeJob.customer_name, pipeJob.job_name, "MAP-LS-EXIST", 2000, 500, "2026-11-01", "2026-12-31", 0.5, "Open", "Project", "Website Benchmark Form", "2026-10-10", "", "Yes", ""],
    },
  ];

  const { harness } = makeStrictHarness(fixture, {
    crmDrives: "PipeAndConf",
    fieldMappings: {
      productLine: { crmField: "Prod. line", formatRule: "Mapped" },
      leadSource: { crmField: "Lead src", formatRule: "Mapped" },
      projectRetainer: { crmField: "", formatRule: "From CRM" },
      dateAddedToPipeline: { crmField: "", formatRule: "" },
    },
    mutateKeyInfoGrid: (ki) => {
      while (ki.length < 75) ki.push(new Array(26).fill(""));
      ki[1][0] = "Other";
      ki[22][1] = "Advisory";
      ki[22][4] = "Advisory";
      ki[22][5] = "PL1 - Advisory";
      ki[31][6] = "STN - Stretch (non-proactive)";
      ki[32][6] = "WEF - Website form";
      ki[31][8] = "Existing Client";
      ki[31][9] = "STN - Stretch (non-proactive)";
    },
    mutateCrmListGrid: (cl) => {
      cl[1][10] = "Mapped";
      cl[1][12] = "Mapped";
    },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  await computeAndPersistNativeMasterComparisons(ctx, { domains: ["crm"], source: "db" });
  const confAlerts = await readCRMCompAlerts(null, fixture.masterSheetId, "Confirmed", ["crmConfDashDiscr"], fixture.masterSheetId);
  const plAlert1 = confAlerts.find((a) => a.data?.crmData?.[2] === "MAP-CREATE-1");
  const plAlert2 = confAlerts.find((a) => a.data?.crmData?.[2] === "MAP-CREATE-2");
  assert.ok(plAlert1 && plAlert2, "Both Facilitation deals should raise alerts initially");

  // 0. Read-only user rejected (403)
  const roCall = createMockReqRes({
    method: "POST",
    body: {
      action: "map_unmapped_crm_value",
      alert: { ...plAlert1, clientName: fixture.clientName, clientId: fixture.clientSheetId, masterSheetId: fixture.masterSheetId },
      mappings: [{ fieldType: "productLine", mode: "create", rawCrmValue: "Facilitation", newName: "Facilitation", updateJob: true }],
      automationCommanderSheetId: "ac-sheet",
    },
    sessionUser: { ...ADMIN_USER, isReadOnly: true },
  });
  await handleMapUnmappedCrmValue(roCall.req, roCall.res, null, { ...ADMIN_USER, isReadOnly: true });
  assert.equal(roCall.res.statusCode, 403);

  // 1. Create new Product Line "Facilitation" -> PL2 - Facilitation & update Job 1
  const createCall = createMockReqRes({
    method: "POST",
    body: {
      action: "map_unmapped_crm_value",
      alert: { ...plAlert1, clientName: fixture.clientName, clientId: fixture.clientSheetId, masterSheetId: fixture.masterSheetId },
      mappings: [{ fieldType: "productLine", mode: "create", rawCrmValue: "Facilitation", newName: "Facilitation", updateJob: true }],
      automationCommanderSheetId: "ac-sheet",
    },
    sessionUser: ADMIN_USER,
  });
  await handleMapUnmappedCrmValue(createCall.req, createCall.res, null, ADMIN_USER);
  assert.equal(createCall.res.statusCode, 200);
  assert.equal(createCall.res.body?.success, true);
  assert.equal(createCall.res.body?.jobUpdated, true);
  assert.deepEqual(createCall.res.body?.createdItems, [{ fieldType: "productLine", label: "PL2 - Facilitation" }]);

  const tkiAfter1 = harness.supabase.__getRows("tenant_key_info")[0];
  assert.deepEqual(tkiAfter1.product_lines, ["Advisory", "Facilitation"]);
  assert.ok(
    tkiAfter1.product_line_mappings.some((m) => m.crmProductLine === "Facilitation" && m.mappedTo === "PL2 - Facilitation")
  );

  const job1After = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === confJob1.id);
  assert.equal(job1After.product_line, "PL2 - Facilitation", "Affected job must update to new Product Line");

  // Sibling alert re-analysis should now resolve "Facilitation" -> "PL2 - Facilitation"
  const sibAnalyze = createMockReqRes({
    method: "POST",
    body: {
      action: "analyze_alert",
      alert: { ...plAlert2, clientName: fixture.clientName, clientId: fixture.clientSheetId, masterSheetId: fixture.masterSheetId },
      automationCommanderSheetId: "ac-sheet",
    },
    sessionUser: ADMIN_USER,
  });
  await handleAnalyzeAlert(sibAnalyze.req, sibAnalyze.res, null);
  assert.equal(sibAnalyze.res.statusCode, 200);
  assert.equal(sibAnalyze.res.body.options[0].matchType, "existing_job");
  assert.match(sibAnalyze.res.body.options[0].title, /Update product line in Pulse to "PL2 - Facilitation"/i);

  // Re-reading Confirmed alerts: MAP-CREATE-1 is clean!
  const confAlertsAfter = await readCRMCompAlerts(null, fixture.masterSheetId, "Confirmed", ["crmConfDashDiscr"], fixture.masterSheetId);
  assert.equal(confAlertsAfter.some((a) => a.data?.crmData?.[2] === "MAP-CREATE-1"), false);

  // 2. Map unmapped Lead Source "Website Benchmark Form" -> existing "WEF - Website form" (updates existing mapping, no duplicate)
  const pipeAlerts = await readCRMCompAlerts(null, fixture.masterSheetId, "Pipeline", ["crmPipeDashDiscr"], fixture.masterSheetId);
  const lsAlert = pipeAlerts.find((a) => a.data?.crmData?.[2] === "MAP-LS-EXIST");
  assert.ok(lsAlert, "Unmapped Lead Source deal should raise Pipeline alert");

  const mapLsCall = createMockReqRes({
    method: "POST",
    body: {
      action: "map_unmapped_crm_value",
      alert: { ...lsAlert, clientName: fixture.clientName, clientId: fixture.clientSheetId, masterSheetId: fixture.masterSheetId },
      mappings: [{ fieldType: "leadSource", mode: "existing", rawCrmValue: "Website Benchmark Form", mappedTo: "WEF - Website form", updateJob: true }],
      automationCommanderSheetId: "ac-sheet",
    },
    sessionUser: ADMIN_USER,
  });
  await handleMapUnmappedCrmValue(mapLsCall.req, mapLsCall.res, null, ADMIN_USER);
  assert.equal(mapLsCall.res.statusCode, 200);
  const pipeJobAfter = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === pipeJob.id);
  assert.equal(pipeJobAfter.lead_source, "WEF - Website form");
  const pipeAlertsAfter = await readCRMCompAlerts(null, fixture.masterSheetId, "Pipeline", ["crmPipeDashDiscr"], fixture.masterSheetId);
  assert.equal(pipeAlertsAfter.some((a) => a.data?.crmData?.[2] === "MAP-LS-EXIST"), false);

  // 3. Formula injection sanitization & 15-item limit check
  const formulaCall = createMockReqRes({
    method: "POST",
    body: {
      action: "map_unmapped_crm_value",
      alert: { ...plAlert2, clientName: fixture.clientName, clientId: fixture.clientSheetId, masterSheetId: fixture.masterSheetId },
      mappings: [{ fieldType: "productLine", mode: "create", rawCrmValue: "Dangerous", newName: "=cmd()", updateJob: false }],
      automationCommanderSheetId: "ac-sheet",
    },
    sessionUser: ADMIN_USER,
  });
  await handleMapUnmappedCrmValue(formulaCall.req, formulaCall.res, null, ADMIN_USER);
  assert.equal(formulaCall.res.statusCode, 200);
  const tkiAfterFormula = harness.supabase.__getRows("tenant_key_info")[0];
  assert.equal(tkiAfterFormula.product_lines[2].startsWith("'="), true, "Formula payload must be safely escaped");

  await harness.supabase
    .from("tenant_key_info")
    .update({ product_lines: Array.from({ length: 15 }, (_, i) => `Line ${i + 1}`) })
    .eq("client_id", fixture.clientId);
  invalidateTenantKeyInfoCache();
  const limitCall = createMockReqRes({
    method: "POST",
    body: {
      action: "map_unmapped_crm_value",
      alert: { ...plAlert2, clientName: fixture.clientName, clientId: fixture.clientSheetId, masterSheetId: fixture.masterSheetId },
      mappings: [{ fieldType: "productLine", mode: "create", rawCrmValue: "Overflow", newName: "Brand New 16th", updateJob: false }],
      automationCommanderSheetId: "ac-sheet",
    },
    sessionUser: ADMIN_USER,
  });
  await handleMapUnmappedCrmValue(limitCall.req, limitCall.res, null, ADMIN_USER);
  assert.equal(limitCall.res.statusCode, 400);
  assert.match(limitCall.res.body?.error || "", /Maximum of 15 product lines/i);
});

test("Cat117.12 Numeric serial date helpers truncate fractional times in whole-day UTC without BST +1 day rollover", () => {
  assert.equal(normalizeDateToYmd_(46322), "2026-10-27");
  assert.equal(normalizeDateToYmd_(46322.5), "2026-10-27");

  assert.equal(normalizeDateToYmd_(46190, "Europe/London"), "2026-06-17");
  assert.equal(normalizeDateToYmd_(46190.98, "Europe/London"), "2026-06-17");
  assert.equal(normalizeDateToYmd_(46190.9999884, "Europe/London"), "2026-06-17");
  assert.equal(normalizeDateToYmd_(46189.99999999, "Europe/London"), "2026-06-17");

  assert.equal(valuesAreDifferent_(46322, 46322.5), false);
  assert.equal(valuesAreDifferent_(46323, 46322.5), true);
  assert.equal(valuesAreDifferent_(46190, 46190.98, "Europe/London"), false);
  assert.equal(valuesAreDifferent_(46191, 46190.98, "Europe/London"), true);
  assert.equal(valuesAreDifferent_("17-Jun-26", 46190.98, "Europe/London"), false);

  assert.equal(
    formatDateDdMmYyOrPass_(46190.98, new Date(Date.UTC(2026, 5, 17)), "Europe/London"),
    "17/06/26"
  );
});
