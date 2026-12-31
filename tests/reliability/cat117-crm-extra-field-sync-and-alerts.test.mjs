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
const { readCRMCompAlerts, readInvCompAlerts, readDirCompAlerts } = await import("../../services/triageSweepService.js");
const { readRecentAutoLogEntries_, AUTOLOG_TYPE_PATTERNS } = await import("../../services/triageShared.js");
const { parseInfoAlertDetail } = await import("../../utils/helpers.js");
const { handleAnalyzeNoActionFlag } = await import("../../services/triageNoActionService.js");
const { runPureInvoiceSequenceDirect } = await import("../../services/automators/pureInvoiceAutomatorService.js");
const { runPureExpenseSequenceDirect } = await import("../../services/automators/pureExpenseAutomatorService.js");
const { handleAnalyzeAlert } = await import("../../services/triageAnalyzerService.js");
const { handleMapUnmappedCrmValue } = await import("../../services/triageActionsService.js");
const { buildAlertFingerprint, buildAlertFingerprintLegacy, normaliseArrayForFingerprint } = await import("../../services/alertMemory.js");
const { memoryCache } = await import("../../services/cacheService.js");
const {
  getDefaultExtraCrmRulesForBucket,
  resolveEffectiveCrmRuleList,
  resolveCrmFieldLocksForClient,
  isCrmExtraFieldMapped,
  encodeCrmRulePair,
  decodeCrmRulePair,
  getCrmRuleModeOptions,
  getAccountingRuleModeOptions,
  INVOICE_SYNC_RULE_CATALOG,
  EXPENSE_SYNC_RULE_CATALOG,
  getActiveCrmRuleStages,
  buildUnifiedCrmStageRuleViewModel,
  applyUnifiedCrmStageRuleEdit,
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

test("Cat117.13 (Phase 2): Unmapped Direct costs suppresses directCostsMismatch & protects direct_costs without blocking Product line", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const basePipe = fixture.tables.pulse_jobs.find((j) => j.tab_type === "pipeline");
  assert.ok(basePipe);

  // Scenario A: Direct costs unmapped in CRM (`directCosts: { crmField: "" }`, `crmList[1][31] = ""`)
  fixture.tables.pulse_jobs = [
    {
      ...basePipe,
      id: makeSyntheticUuid(9701),
      sheet_row_num: 6,
      project_code: "DC-UNMAP-EXIST",
      customer_name: "Alpha Co",
      job_name: "Strategy retainer",
      revenue: 10000,
      direct_costs: 4500,
      start_date: "2026-11-01",
      end_date: "2026-12-31",
      likelihood_pct: 0.5,
      product_line: "PL1 - Advisory",
      raw_scalars: { 3: "2026-10-01" },
    },
  ];
  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(9702),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "DC-UNMAP-EXIST",
      company_name: "Alpha Co",
      deal_name: "Strategy retainer",
      revenue: 10000,
      direct_costs: "",
      start_date: "2026-11-01",
      end_date: "2026-12-31",
      likelihood: 0.5,
      status: "Qualified",
      deal_type: "Project",
      lead_source: "",
      date_added: "2026-10-01",
      product_line: "PL1 - Advisory",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: ["Alpha Co", "Strategy retainer", "DC-UNMAP-EXIST", 10000, "", "2026-11-01", "2026-12-31", 0.5, "Qualified", "Project", "", "2026-10-01", "PL1 - Advisory", "Yes", ""],
    },
    {
      id: makeSyntheticUuid(9703),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "DC-UNMAP-NEW",
      company_name: "Beta Co",
      deal_name: "New Diagnostic",
      revenue: 12000,
      direct_costs: "",
      start_date: "2026-11-01",
      end_date: "2026-12-31",
      likelihood: 0.6,
      status: "Qualified",
      deal_type: "Project",
      lead_source: "",
      date_added: "2026-10-05",
      product_line: "PL1 - Advisory",
      sheet_row_num: 3,
      sort_order: 3,
      raw_row: ["Beta Co", "New Diagnostic", "DC-UNMAP-NEW", 12000, "", "2026-11-01", "2026-12-31", 0.6, "Qualified", "Project", "", "2026-10-05", "PL1 - Advisory", "Yes", ""],
    },
  ];

  const { harness: unmapHarness } = makeStrictHarness(fixture, {
    crmDrives: "Pipeline",
    fieldMappings: {
      client: { crmField: "Client", formatRule: "Other" },
      job: { crmField: "Job name", formatRule: "" },
      projectCode: { crmField: "Project code", formatRule: "" },
      revenue: { crmField: "Revenue", formatRule: "Actual" },
      directCosts: { crmField: "", formatRule: "" },
      startDate: { crmField: "Start date", formatRule: "Actual" },
      endDate: { crmField: "End date", formatRule: "Actual" },
      likelihood: { crmField: "% likel.", formatRule: "Actual" },
      status: { crmField: "Status", formatRule: "" },
      projectRetainer: { crmField: "Project / retainer", formatRule: "From CRM" },
      productLine: { crmField: "Prod. line", formatRule: "Actual" },
    },
    mutateCrmListGrid: (crmList) => {
      crmList[1][31] = "";
    },
  });

  const ctxA = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const repoA = await loadPureAutomatorRepo(ctxA, {
    includeConfirmed: true,
    includePipeline: true,
    includeOutgoings: false,
    includeMasterTables: ["crmDeals"],
  });
  const seedsA = buildMasterComparisonSeedGridsFromBundle(repoA.masterBundle);
  const evalA = evaluateRelationalCrmDomain({
    clientId: ctxA.clientId,
    clientName: ctxA.clientName,
    masterBundle: repoA.masterBundle,
    confCalcsGrid: [],
    pipeCalcsGrid: [],
    dataChgAlertGrid: seedsA.DataChgAlert,
    keyInfoGrid: seedsA.KeyInfo,
    crmListSeed: seedsA.CRMList,
    crmCompSeed: seedsA.CRMComp,
    crmMode: "Pipeline",
    entityInputs: repoA.buildComparisonEntityInputs(),
  });

  const existFlags = evalA.flaggedRows.filter((r) => r.entity_key === "DC-UNMAP-EXIST");
  assert.equal(existFlags.length, 0, "Unmapped Direct costs must suppress directCostsMismatch on both Left & Right");

  const newLeftFlag = evalA.flaggedRows.find((r) => r.side === "app_vs_pulse" && r.entity_key === "DC-UNMAP-NEW");
  assert.ok(newLeftFlag, "Missing job must still be flagged for creation");
  assert.equal(newLeftFlag.action_payload.CQ, "<IGNORE>", "Unmapped directCosts must emit <IGNORE>");
  assert.equal(newLeftFlag.action_payload.CT, "PL1 - Advisory", "Product line must still populate when directCosts is <IGNORE>");

  const crmRunA = await runPureCrmSequenceDirect(ctxA, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-11-15T12:00:00.000Z"),
  });
  assert.equal(crmRunA.success, true);
  const existJobAfterA = unmapHarness.supabase.__getRows("pulse_jobs").find((j) => j.project_code === "DC-UNMAP-EXIST");
  assert.equal(Number(existJobAfterA.direct_costs), 4500, "Existing direct_costs must NEVER be overwritten to 0");
  const createdJobAfterA = unmapHarness.supabase.__getRows("pulse_jobs").find((j) => j.project_code === "DC-UNMAP-NEW");
  assert.ok(createdJobAfterA);
  assert.equal(createdJobAfterA.product_line, "PL1 - Advisory", "Newly created job must receive Product line");

  // Scenario B: Mapped Direct costs continues flagging & syncing directCostsMismatch
  fixture.tables.crm_deals_raw = [fixture.tables.crm_deals_raw[0]];
  const { harness: mapHarness } = makeStrictHarness(fixture, {
    crmDrives: "Pipeline",
    fieldMappings: {
      client: { crmField: "Client", formatRule: "Other" },
      job: { crmField: "Job name", formatRule: "" },
      projectCode: { crmField: "Project code", formatRule: "" },
      revenue: { crmField: "Revenue", formatRule: "Actual" },
      directCosts: { crmField: "Direct costs", formatRule: "" },
      startDate: { crmField: "Start date", formatRule: "Actual" },
      endDate: { crmField: "End date", formatRule: "Actual" },
      likelihood: { crmField: "% likel.", formatRule: "Actual" },
      status: { crmField: "Status", formatRule: "" },
      productLine: { crmField: "Prod. line", formatRule: "Actual" },
    },
  });
  const ctxB = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const crmRunB = await runPureCrmSequenceDirect(ctxB, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-11-15T12:00:00.000Z"),
  });
  assert.equal(crmRunB.success, true);
  const existJobAfterB = mapHarness.supabase.__getRows("pulse_jobs").find((j) => j.project_code === "DC-UNMAP-EXIST");
  assert.equal(Number(existJobAfterB.direct_costs), 0, "Mapped Direct costs must still sync CRM direct cost (0) when changed");
});

test("Cat117.14 (Phase 2): 1-to-many shared project_code guard protects split rows while single-row jobs still sync", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const baseConf = fixture.tables.pulse_jobs.find((j) => j.tab_type === "confirmed");
  assert.ok(baseConf);

  fixture.tables.pulse_jobs = [
    {
      ...baseConf,
      id: makeSyntheticUuid(9711),
      sheet_row_num: 3,
      project_code: "SPLIT-296",
      customer_name: "Gong cha Ltd",
      job_name: "Support & maintenance (Nov)",
      revenue: 2500,
      direct_costs: 0,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
    },
    {
      ...baseConf,
      id: makeSyntheticUuid(9712),
      sheet_row_num: 4,
      project_code: "SPLIT-296",
      customer_name: "Gong cha Ltd",
      job_name: "Support & maintenance (Dec)",
      revenue: 2500,
      direct_costs: 0,
      start_date: "2026-12-01",
      end_date: "2026-12-31",
    },
    {
      ...baseConf,
      id: makeSyntheticUuid(9713),
      sheet_row_num: 5,
      project_code: "SOLO-100",
      customer_name: "Solo Client",
      job_name: "Old Name",
      revenue: 5000,
      direct_costs: 0,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
    },
  ];
  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(9714),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "SPLIT-296",
      company_name: "Gong cha Ltd",
      deal_name: "Annual Support 2026",
      revenue: 28500,
      direct_costs: 0,
      start_date: "2026-10-01",
      end_date: "2026-12-31",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "",
      date_added: "2026-10-01",
      product_line: "",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: ["Gong cha Ltd", "Annual Support 2026", "SPLIT-296", 28500, 0, "2026-10-01", "2026-12-31", 1, "Won", "Project", "", "2026-10-01", "", "Yes", ""],
    },
    {
      id: makeSyntheticUuid(9715),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "SOLO-100",
      company_name: "Solo Client",
      deal_name: "Updated Name",
      revenue: 7500,
      direct_costs: 0,
      start_date: "2026-11-01",
      end_date: "2026-12-15",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "",
      date_added: "2026-10-01",
      product_line: "",
      sheet_row_num: 3,
      sort_order: 3,
      raw_row: ["Solo Client", "Updated Name", "SOLO-100", 7500, 0, "2026-11-01", "2026-12-15", 1, "Won", "Project", "", "2026-10-01", "", "Yes", ""],
    },
  ];

  const { harness } = makeStrictHarness(fixture, { crmDrives: "PipeAndConf" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const crmRes = await runPureCrmSequenceDirect(ctx, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-11-15T12:00:00.000Z"),
  });
  assert.equal(crmRes.success, true);
  assert.ok(
    (crmRes.logs || []).some((l) => l.includes("[CRM Multi-Row Split Guard]") && l.includes("SPLIT-296")),
    `Expected [CRM Multi-Row Split Guard] log, got: ${JSON.stringify(crmRes.logs)}`
  );

  const novSplit = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === makeSyntheticUuid(9711));
  const decSplit = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === makeSyntheticUuid(9712));
  assert.equal(novSplit.job_name, "Support & maintenance (Nov)");
  assert.equal(Number(novSplit.revenue), 2500);
  assert.equal(decSplit.job_name, "Support & maintenance (Dec)");
  assert.equal(Number(decSplit.revenue), 2500);

  const soloAfter = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === makeSyntheticUuid(9713));
  assert.equal(soloAfter.job_name, "Updated Name", "Single-row job must still sync normally");
  assert.equal(Number(soloAfter.revenue), 7500);
});

test("Cat117.15 (Phase 2): Unified JobCosting Pipeline blank-code auto-link & Won copy reads canonical columns 32/37/38", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const basePipe = fixture.tables.pulse_jobs.find((j) => j.tab_type === "pipeline");
  assert.ok(basePipe);

  // Unified JobCosting pipeline row: blank code, canonical columns ONLY (`jc_*` inputs cleared)
  fixture.tables.pulse_jobs = [
    {
      ...basePipe,
      id: makeSyntheticUuid(9721),
      sheet_row_num: 6,
      project_code: "",
      customer_name: "Blueprint Client",
      job_name: "Advisory Phase 1",
      revenue: 18000,
      direct_costs: 0,
      start_date: "2026-11-01",
      end_date: "2026-12-31",
      likelihood_pct: 1,
      is_job_costing: true,
      jc_start_date: "",
      jc_end_date: "",
      jc_job_revenue: null,
      jc_likelihood_input: null,
      raw_scalars: { 3: "2026-10-01" },
    },
  ];
  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(9722),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "BTB-WON-18K",
      company_name: "Blueprint Client",
      deal_name: "Advisory Phase 1",
      revenue: 18000,
      direct_costs: 0,
      start_date: "2026-11-01",
      end_date: "2026-12-31",
      likelihood: 1,
      status: "Won",
      deal_type: "Project",
      lead_source: "",
      date_added: "2026-10-01",
      product_line: "",
      sheet_row_num: 2,
      sort_order: 2,
      raw_row: ["Blueprint Client", "Advisory Phase 1", "BTB-WON-18K", 18000, 0, "2026-11-01", "2026-12-31", 1, "Won", "Project", "", "2026-10-01", "", "Yes", ""],
    },
  ];

  const { harness } = makeStrictHarness(fixture, {
    crmDrives: "PipeAndConf",
    mutateKeyInfoGrid: (ki) => {
      ki[10][3] = "JobCosting";
    },
  });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const crmRes = await runPureCrmSequenceDirect(ctx, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-11-15T12:00:00.000Z"),
  });
  assert.equal(crmRes.success, true);

  const confJobs = harness.supabase.__getRows("pulse_jobs").filter((j) => j.tab_type === "confirmed");
  const copiedConf = confJobs.find((j) => j.project_code === "BTB-WON-18K");
  assert.ok(copiedConf, "Won Pipeline JobCosting deal must link & copy to Confirmed");
  assert.equal(Number(copiedConf.revenue), 18000);
  assert.equal(copiedConf.jc_job_revenue, null, "Unified Confirmed JC job must keep jc_job_revenue null");
});

test("Cat117.16 (Phase 2): Unified CRM stage rule view-model helpers preserve all 6 (gasAction, pmaAction) pairs losslessly", () => {
  assert.deepEqual(getActiveCrmRuleStages("Pipeline"), ["Pipeline"]);
  assert.deepEqual(getActiveCrmRuleStages("Confirmed"), ["Confirmed"]);
  assert.deepEqual(getActiveCrmRuleStages("PipeAndConf"), ["Pipeline", "Confirmed"]);
  assert.deepEqual(getActiveCrmRuleStages(""), ["Pipeline", "Confirmed"]);

  assert.equal(encodeCrmRulePair("exclude", "include"), "Exclude|Include");
  assert.deepEqual(decodeCrmRulePair("Ignore|Include"), { gasAction: "Ignore", pmaAction: "Include" });

  // Verify Eleven asymmetric Pipeline pattern + symmetric edit + directional match
  const elevenRules = {
    dashPipe: [
      { label: "Missing job?", gasAction: "Include", pmaAction: "Include" },
      { label: "Client mismatch?", gasAction: "Include", pmaAction: "Include" },
      { label: "Job name mismatch?", gasAction: "Include", pmaAction: "Include" },
      { label: "Revenue mismatch?", gasAction: "Include", pmaAction: "Include" },
      { label: "Direct costs mismatch?", gasAction: "Include", pmaAction: "Include" },
      { label: "Start date mismatch?", gasAction: "Include", pmaAction: "Include" },
      { label: "End date mismatch?", gasAction: "Include", pmaAction: "Include" },
      { label: "% likel. mismatch", gasAction: "Include", pmaAction: "Include" },
    ],
    crmPipe: [
      { label: "Missing job?", gasAction: "Exclude", pmaAction: "Include" },
      { label: "Client mismatch?", gasAction: "Exclude", pmaAction: "Include" },
      { label: "Job name mismatch?", gasAction: "Exclude", pmaAction: "Include" },
      { label: "Revenue mismatch?", gasAction: "Include", pmaAction: "Include" },
      { label: "Direct costs mismatch?", gasAction: "Include", pmaAction: "Include" },
      { label: "Start date mismatch?", gasAction: "Include", pmaAction: "Include" },
      { label: "End date mismatch?", gasAction: "Include", pmaAction: "Include" },
      { label: "% likel. mismatch", gasAction: "Include", pmaAction: "Include" },
    ],
    dashConf: [],
    crmConf: [],
  };

  const vmEleven = buildUnifiedCrmStageRuleViewModel("Pipeline", elevenRules, {
    crmDrives: "Pipeline",
    crmFieldMappings: {
      directCosts: { crmField: "", formatRule: "" },
      productLine: { crmField: "Prod line", formatRule: "Actual" },
    },
    isJobCosting: false,
  });
  assert.equal(vmEleven.hasAnyDirectionalOverride, true);
  assert.equal(vmEleven.missingInPulseRow.pair, "Include|Include");
  assert.equal(vmEleven.missingInCrmRow.pair, "Exclude|Include");
  const clientRow = vmEleven.fieldRows.find((r) => r.fieldKey === "client");
  assert.equal(clientRow.isSymmetric, false);
  assert.equal(clientRow.dashPair, "Include|Include");
  assert.equal(clientRow.crmPair, "Exclude|Include");
  const dcRow = vmEleven.fieldRows.find((r) => r.fieldKey === "directCosts");
  assert.equal(dcRow.isUnmappedInCrm, true, "Unmapped Direct costs must carry isUnmappedInCrm=true badge flag");

  // Matching client on both directions makes it symmetric while leaving Job name untouched
  const afterMatch = applyUnifiedCrmStageRuleEdit(elevenRules, {
    stageName: "Pipeline",
    crmDrives: "Pipeline",
    target: "field",
    fieldKey: "client",
    nextPair: clientRow.dashPair,
    side: "both",
  });
  const vmAfterMatch = buildUnifiedCrmStageRuleViewModel("Pipeline", afterMatch, { crmDrives: "Pipeline" });
  assert.equal(vmAfterMatch.fieldRows.find((r) => r.fieldKey === "client").isSymmetric, true);
  assert.equal(vmAfterMatch.fieldRows.find((r) => r.fieldKey === "jobName").isSymmetric, false);

  // Confirm Project / retainer Confirmed clamping + all 6 (gasAction, pmaAction) pairs round-trip
  const sixPairs = [
    ["Include", "Include"],
    ["Exclude", "Include"],
    ["Ignore", "Include"],
    ["Ignore", "Ignore"],
    ["Include", "Ignore"],
    ["Exclude", "Ignore"],
  ];
  for (const [gasAction, pmaAction] of sixPairs) {
    const pairStr = encodeCrmRulePair(gasAction, pmaAction);
    const opts = getCrmRuleModeOptions({ kind: "field", currentPair: pairStr, isAlertOnlyConfirmed: false });
    assert.ok(opts.some((o) => o.value === pairStr), `Option list must include ${pairStr}`);
  }
  const confAfterClamp = applyUnifiedCrmStageRuleEdit(elevenRules, {
    stageName: "Confirmed",
    crmDrives: "PipeAndConf",
    target: "field",
    fieldKey: "projectRetainer",
    nextPair: "Include|Include",
    side: "both",
  });
  const prConfLeft = confAfterClamp.dashConf.find((r) => /project\s*\/?\s*retainer/i.test(r.label));
  assert.equal(prConfLeft.gasAction, "Exclude", "Project / retainer Confirmed must clamp Include -> Exclude");
  const vmConf = buildUnifiedCrmStageRuleViewModel("Confirmed", confAfterClamp, {
    crmDrives: "PipeAndConf",
    isJobCosting: true,
  });
  const dcRowJc = vmConf.fieldRows.find((r) => r.fieldKey === "directCosts");
  assert.equal(dcRowJc.displayLabel, "External costs");
  assert.equal(dcRowJc.isManagedByJobCosting, false);
  assert.equal(dcRowJc.isUnmappedInCrm, true);
  assert.equal(
    vmConf.fieldRows.find((r) => r.fieldKey === "likelihood").displayLabel,
    "Stage transition (deal no longer won in CRM)"
  );
});

test("Cat117.17 (Phase 2 follow-up): CRM missingInCrm Auto-remove from Pulse & alert vs (no alert) and 6 safety guards", async () => {
  const missingOpts = getCrmRuleModeOptions({ kind: "missingInCrm", currentPair: "Include|Include" });
  assert.deepEqual(
    missingOpts.map((o) => [o.value, o.label]),
    [
      ["Exclude|Include", "Keep in Pulse & alert"],
      ["Include|Include", "Auto-remove from Pulse & alert"],
      ["Include|Ignore", "Auto-remove from Pulse (no alert)"],
      ["Ignore|Ignore", "Keep in Pulse (no alert)"],
    ]
  );

  const buildMissingFixture = (missingPipeRule, { includeConfJobs = false } = {}) => {
    const fixture = buildPureRelationalPhase9TenantFixture();
    const basePipe = fixture.tables.pulse_jobs.find((j) => j.tab_type === "pipeline");
    const baseConf = fixture.tables.pulse_jobs.find((j) => j.tab_type === "confirmed");
    assert.ok(basePipe && baseConf);

    fixture.tables.crm_deals_raw = [
      {
        id: makeSyntheticUuid(9740),
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        project_code: "ACTIVE-CRM",
        company_name: "Client Active",
        deal_name: "Stays in CRM",
        revenue: 5000,
        direct_costs: 0,
        start_date: "2026-11-01",
        end_date: "2026-11-30",
        likelihood: 0.5,
        status: "Open",
        deal_type: "Project",
        lead_source: "",
        date_added: "2026-10-01",
        product_line: "",
        sheet_row_num: 2,
        sort_order: 2,
        raw_row: ["Client Active", "Stays in CRM", "ACTIVE-CRM", 5000, 0, "2026-11-01", "2026-11-30", 0.5, "Open", "Project", "", "2026-10-01", "", "Yes", ""],
      },
    ];

    const pipeJobs = [
      {
        ...basePipe,
        id: makeSyntheticUuid(9741),
        sheet_row_num: 6,
        sort_order: 0,
        customer_name: "Client Active",
        job_name: "Stays in CRM",
        project_code: "ACTIVE-CRM",
        revenue: 5000,
        direct_costs: 0,
        start_date: "2026-11-01",
        end_date: "2026-11-30",
        likelihood_pct: 0.5,
        copied_to_confirmed: "No",
        raw_scalars: { 0: "Client Active", 1: "Stays in CRM", 2: "ACTIVE-CRM", 32: 5000, 37: "2026-11-01", 38: "2026-11-30", 39: 0.5 },
      },
      {
        ...basePipe,
        id: makeSyntheticUuid(9742),
        sheet_row_num: 7,
        sort_order: 1,
        customer_name: "Gone Corp",
        job_name: "Remove Active Pipe",
        project_code: "GONE-PIPE-1",
        revenue: 8000,
        direct_costs: 0,
        start_date: "2026-11-01",
        end_date: "2026-11-30",
        likelihood_pct: 0.5,
        copied_to_confirmed: "No",
        raw_scalars: { 0: "Gone Corp", 1: "Remove Active Pipe", 2: "GONE-PIPE-1", 32: 8000, 37: "2026-11-01", 38: "2026-11-30", 39: 0.5 },
      },
      {
        ...basePipe,
        id: makeSyntheticUuid(9743),
        sheet_row_num: 8,
        sort_order: 2,
        customer_name: "Manual Blank",
        job_name: "Manual No Code",
        project_code: "",
        revenue: 2000,
        direct_costs: 0,
        start_date: "2026-11-01",
        end_date: "2026-11-30",
        likelihood_pct: 0.5,
        copied_to_confirmed: "No",
        raw_scalars: { 0: "Manual Blank", 1: "Manual No Code", 2: "", 32: 2000, 37: "2026-11-01", 38: "2026-11-30", 39: 0.5 },
      },
      {
        ...basePipe,
        id: makeSyntheticUuid(9744),
        sheet_row_num: 9,
        sort_order: 3,
        customer_name: "Lost Deal",
        job_name: "Historical 0pct",
        project_code: "LOST-PIPE-0",
        revenue: 4000,
        direct_costs: 0,
        start_date: "2026-11-01",
        end_date: "2026-11-30",
        likelihood_pct: 0,
        copied_to_confirmed: "No",
        raw_scalars: { 0: "Lost Deal", 1: "Historical 0pct", 2: "LOST-PIPE-0", 32: 4000, 37: "2026-11-01", 38: "2026-11-30", 39: 0 },
      },
      {
        ...basePipe,
        id: makeSyntheticUuid(9745),
        sheet_row_num: 10,
        sort_order: 4,
        customer_name: "Split Corp",
        job_name: "Split Month 1",
        project_code: "SPLIT-PIPE",
        revenue: 3000,
        direct_costs: 0,
        start_date: "2026-11-01",
        end_date: "2026-11-30",
        likelihood_pct: 0.5,
        copied_to_confirmed: "No",
        raw_scalars: { 0: "Split Corp", 1: "Split Month 1", 2: "SPLIT-PIPE", 32: 3000, 37: "2026-11-01", 38: "2026-11-30", 39: 0.5 },
      },
      {
        ...basePipe,
        id: makeSyntheticUuid(9746),
        sheet_row_num: 11,
        sort_order: 5,
        customer_name: "Split Corp",
        job_name: "Split Month 2",
        project_code: "SPLIT-PIPE",
        revenue: 3000,
        direct_costs: 0,
        start_date: "2026-12-01",
        end_date: "2026-12-31",
        likelihood_pct: 0.5,
        copied_to_confirmed: "No",
        raw_scalars: { 0: "Split Corp", 1: "Split Month 2", 2: "SPLIT-PIPE", 32: 3000, 37: "2026-12-01", 38: "2026-12-31", 39: 0.5 },
      },
    ];

    const confProtectJobId = makeSyntheticUuid(9747);
    const confJobs = includeConfJobs
      ? [
          {
            ...baseConf,
            id: confProtectJobId,
            sheet_row_num: 2,
            sort_order: 0,
            customer_name: "Invoiced Client",
            job_name: "Protected By Invoice",
            project_code: "CONF-INV-PROT",
            revenue: 10000,
            direct_costs: 0,
            start_date: "2026-11-01",
            end_date: "2026-11-30",
            raw_scalars: { 0: "Invoiced Client", 1: "Protected By Invoice", 2: "CONF-INV-PROT", 32: 10000, 37: "2026-11-01", 38: "2026-11-30" },
          },
          {
            ...baseConf,
            id: makeSyntheticUuid(9748),
            sheet_row_num: 3,
            sort_order: 1,
            customer_name: "Gone Conf",
            job_name: "Uninvoiced Conf Missing",
            project_code: "GONE-CONF-1",
            revenue: 4500,
            direct_costs: 0,
            start_date: "2026-11-01",
            end_date: "2026-11-30",
            raw_scalars: { 0: "Gone Conf", 1: "Uninvoiced Conf Missing", 2: "GONE-CONF-1", 32: 4500, 37: "2026-11-01", 38: "2026-11-30" },
          },
        ]
      : [];

    fixture.tables.pulse_jobs = [...pipeJobs, ...confJobs];
    fixture.tables.pulse_job_invoices = includeConfJobs
      ? [
          {
            id: makeSyntheticUuid(9749),
            client_id: fixture.clientId,
            client_name: fixture.clientName,
            job_id: confProtectJobId,
            row_offset: 0,
            slot_index: 0,
            slot_order: 0,
            is_placeholder: false,
            amount: 5000,
            invoice_ref: "INV-91702",
            send_date: "10-Nov-26",
            days_to_pay: 30,
            status: "Sent",
            raw_cells: [5000, "INV-91702", "10-Nov-26", 30, "Sent", 0, ""],
            custom_formulas: {},
            field_formulas: {},
            cell_notes: {},
            field_notes: {},
          },
        ]
      : [];
    fixture.tables.pulse_job_expenses = [];
    fixture.tables.pulse_automation_logs = [];

    const crmRules = {
      dashPipe: [{ label: "Missing job?", gasAction: "Include", pmaAction: "Include" }],
      crmPipe: [{ label: "Missing job?", ...missingPipeRule }],
      dashConf: [{ label: "Missing job?", gasAction: "Include", pmaAction: "Include" }],
      crmConf: [{ label: "Missing job?", gasAction: "Include", pmaAction: "Include" }],
    };

    const { harness } = makeStrictHarness(fixture, {
      crmDrives: "PipeAndConf",
      crmRules,
      mutateAlertGrid: (ag) => {
        ag[58][1] = "Include";
        ag[58][2] = "Include";
        ag[71][1] = missingPipeRule.gasAction;
        ag[71][2] = missingPipeRule.pmaAction;
        ag[58][4] = "Include";
        ag[58][5] = "Include";
        ag[71][4] = "Include";
        ag[71][5] = "Include";
      },
    });
    return { harness, fixture };
  };

  // 1) Include|Include ("Auto-remove from Pulse & alert")
  const { harness: h1, fixture: f1 } = buildMissingFixture(
    { gasAction: "Include", pmaAction: "Include" },
    { includeConfJobs: true }
  );

  const ctx1 = await resolveSupabaseSheetContext({ clientName: f1.clientName });
  const res1 = await runPureCrmSequenceDirect(ctx1, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-11-15T12:00:00.000Z"),
  });
  assert.equal(res1.success, true);

  const afterJobs1 = h1.supabase.__getRows("pulse_jobs");
  assert.equal(afterJobs1.some((j) => j.project_code === "GONE-PIPE-1"), false, "Active missing Pipeline job removed");
  assert.equal(afterJobs1.some((j) => j.project_code === "GONE-CONF-1"), false, "Uninvoiced missing Confirmed job removed");
  assert.equal(afterJobs1.some((j) => j.job_name === "Manual No Code"), true, "Blank-code manual Pipeline job preserved");
  assert.equal(afterJobs1.some((j) => j.project_code === "LOST-PIPE-0"), true, "0% Lost Pipeline job preserved");
  assert.equal(afterJobs1.filter((j) => j.project_code === "SPLIT-PIPE").length, 2, "Shared split code preserved");
  assert.equal(afterJobs1.some((j) => j.project_code === "CONF-INV-PROT"), true, "Invoiced Confirmed job protected");

  const logEntries1 = await readRecentAutoLogEntries_(null, f1.masterSheetId, 20);
  const delLines1 = logEntries1
    .flatMap((e) => String(e.details || "").split(/\n+/))
    .filter((l) => AUTOLOG_TYPE_PATTERNS.crmCopiedConfDelete.some((p) => l.includes(p)));
  assert.ok(delLines1.some((l) => l.includes("[Pipeline] Deleted Job (Missing from CRM):") && l.includes("GONE-PIPE-1")));
  assert.ok(delLines1.some((l) => l.includes("[Confirmed] Deleted Job (Missing from CRM):") && l.includes("GONE-CONF-1")));

  const pipeDelLine = delLines1.find((l) => l.includes("GONE-PIPE-1"));
  const parsedPipeDel = parseInfoAlertDetail("crmCopiedConfDelete", pipeDelLine);
  assert.equal(parsedPipeDel.tab, "Pipeline");
  assert.equal(parsedPipeDel.projectCode, "GONE-PIPE-1");
  assert.match(parsedPipeDel.highlight, /Pipeline job automatically removed via CRM sync/i);

  const { req: reqAn, res: resAn } = createMockReqRes({
    method: "POST",
    sessionUser: ADMIN_USER,
    body: {
      clientName: f1.clientName,
      clientSheetId: f1.clientSheetId,
      masterSheetId: f1.masterSheetId,
      flagType: "crmCopiedConfDelete",
      targetLine: pipeDelLine,
    },
  });
  await handleAnalyzeNoActionFlag(reqAn, resAn, null);
  assert.equal(resAn.statusCode, 200);
  assert.equal(resAn.body.overallOk, true);
  assert.equal(resAn.body.results[0].projectCode, "GONE-PIPE-1");
  assert.equal(resAn.body.results[0].status, "ok");

  // 2) Include|Ignore ("Auto-remove from Pulse (no alert)") deletes without matching AUTOLOG_TYPE_PATTERNS
  const { harness: h2, fixture: f2 } = buildMissingFixture(
    { gasAction: "Include", pmaAction: "Ignore" },
    { includeConfJobs: false }
  );
  const ctx2 = await resolveSupabaseSheetContext({ clientName: f2.clientName });
  const res2 = await runPureCrmSequenceDirect(ctx2, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-11-15T12:00:00.000Z"),
  });
  assert.equal(res2.success, true);
  assert.equal(h2.supabase.__getRows("pulse_jobs").some((j) => j.project_code === "GONE-PIPE-1"), false);
  const logEntries2 = await readRecentAutoLogEntries_(null, f2.masterSheetId, 20);
  const matchedDel2 = logEntries2
    .flatMap((e) => String(e.details || "").split(/\n+/))
    .filter((l) => AUTOLOG_TYPE_PATTERNS.crmCopiedConfDelete.some((p) => l.includes(p)));
  assert.equal(matchedDel2.length, 0, "Include|Ignore silent auto-remove must not trigger crmCopiedConfDelete info alert");
});

test("Cat117.18 (Phase 2 follow-up): Option A Invoice & Expense rules enforce Managed in Pulse (no alert) across sync & Triage", async () => {
  // Option A dropdown restrictions
  assert.deepEqual(
    getAccountingRuleModeOptions({ kind: "accountingField", currentVal: "Include" }).map((o) => o.value),
    ["Include", "Exclude"]
  );
  assert.deepEqual(
    getAccountingRuleModeOptions({ kind: "labelField", currentVal: "Ignore" }).map((o) => o.value),
    ["Include", "Exclude", "Ignore"]
  );
  assert.equal(INVOICE_SYNC_RULE_CATALOG.find((r) => r.key === "clientMismatch")?.kind, "labelField");
  assert.equal(INVOICE_SYNC_RULE_CATALOG.find((r) => r.key === "invAmtMismatch")?.kind, "accountingField");
  assert.equal(EXPENSE_SYNC_RULE_CATALOG.find((r) => r.key === "descrMismatch")?.kind, "labelField");
  assert.equal(EXPENSE_SYNC_RULE_CATALOG.find((r) => r.key === "amountMismatch")?.kind, "accountingField");

  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientYmLookupsCache();
  memoryCache.clear();

  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.clients[0] = {
    ...f.tables.clients[0],
    metadata: {
      ...(f.tables.clients[0]?.metadata || {}),
      stage1_read_mode: "pure_entity",
      stage2_write_mode: "pure_entity",
      stage3_automator_mode: "pure_entity",
      sheet_bridge_mode: "off",
    },
  };
  f.tables.pulse_client_tab_blueprints = [];
  const job = f.tables.pulse_jobs.find((j) => j.tab_type === "confirmed");
  assert.ok(job);
  job.customer_name = "Pulse Brand Name";
  job.revenue = 1000;
  job.raw_scalars = { ...(job.raw_scalars || {}), "0": "Pulse Brand Name", "32": 1000 };
  f.tables.pulse_jobs = [job];

  const invHeadersOptA = [
    "Contact", "Reference", "Total (Incl Tax)", "Total (Excl Tax)", "TotalTax",
    "InvoiceNumber", "InvoiceDate", "DueDate", "Fully Paid On",
    "Status", "InvoiceID", "SentToContact", "CurrencyCode", "CurrencyRate",
    "Amount Paid", "Amount Due", "Payments",
  ];
  const invAppRowsOptA = Array.from({ length: 3 }, () => new Array(93).fill(""));
  invAppRowsOptA[0][5] = "Full";
  invAppRowsOptA[1][3] = "Xero conv";
  invAppRowsOptA[1][4] = "Date";
  invAppRowsOptA[1][0] = "Contact";
  invAppRowsOptA[1][1] = "Reference";
  invAppRowsOptA[1][5] = "InvoiceNumber";
  invAppRowsOptA[1][6] = "InvoiceDate";
  invAppRowsOptA[1][7] = "DueDate";
  invAppRowsOptA[1][10] = "InvoiceID";
  invAppRowsOptA[1][12] = "CurrencyRate";
  invAppRowsOptA[1][14] = "Fully Paid On";
  invAppRowsOptA[1][15] = "Status";
  invAppRowsOptA[1][16] = "SentToContact";
  invAppRowsOptA[1][17] = "Total (Incl Tax)";
  invAppRowsOptA[1][18] = "Total (Excl Tax)";
  invAppRowsOptA[1][19] = "TotalTax";
  const invOutHOptA = [
    "Client", "Job", "Invoice amount", "Total excl VAT", "VAT included",
    "Invoice no", "Sent date", "Due date", "Fully paid on", "Status", "Invoice ID", "Currency",
  ];
  invOutHOptA.forEach((h, i) => {
    invAppRowsOptA[2][i] = h;
    invAppRowsOptA[2][72 + i] = h;
  });
  const invDashHOptA = ["Client", "Job", "Invoice amount", "Total excl VAT", "VAT included", "Invoice no", "Sent date", "Pay date", "Status", "InvSeq", "CellRef"];
  const invDashRowOptA = new Array(90).fill("");
  for (const off of [0, 15, 30, 76]) invDashHOptA.forEach((h, i) => { invDashRowOptA[off + i] = h; });
  const invDashRowsOptA = [new Array(90).fill(""), invDashRowOptA];
  const invCompOptA = Array.from({ length: 6 }, () => new Array(80).fill(""));
  invCompOptA[1][0] = "All";
  invCompOptA[1][4] = true;
  invCompOptA[3][27] = "Dashboard compare";
  ["Client", "Job", "Invoice amount", "Total excl VAT", "VAT included", "Invoice no", "Sent date", "Due date", "Fully paid on", "Status", "Currency"].forEach((h, i) => { invCompOptA[4][i] = h; });
  invCompOptA[4][12] = "Invoice no"; invCompOptA[4][13] = "Client"; invCompOptA[4][14] = "Invoice amt"; invCompOptA[4][15] = "Sent date"; invCompOptA[4][16] = "Pay date"; invCompOptA[4][17] = "Status";
  invCompOptA[4][18] = "Missing invoice?"; invCompOptA[4][19] = "Client mismatch"; invCompOptA[4][20] = "Inv amt mismatch?"; invCompOptA[4][21] = "Sent date mismatch?"; invCompOptA[4][22] = "Duplicate inv no ?"; invCompOptA[4][23] = "Fully paid on mismatch?"; invCompOptA[4][24] = "Status mismatch?"; invCompOptA[4][27] = "Push?";
  invDashHOptA.forEach((h, i) => { invCompOptA[4][45 + i] = h; });

  const jnlHeadersOptA = ["Date", "Description", "Amount", "Reference", "Account Name", "Status", "Transaction ID", "Date paid", "VAT", "Gross amount", "CurrencyCode", "CurrencyRate"];
  const jnlAppRowsOptA = Array.from({ length: 3 }, () => new Array(93).fill(""));
  jnlAppRowsOptA[1][5] = "Xero conv";
  jnlAppRowsOptA[1][79] = "Date";
  jnlHeadersOptA.forEach((h, i) => {
    jnlAppRowsOptA[1][27 + i] = h;
    jnlAppRowsOptA[2][i] = h;
    jnlAppRowsOptA[2][78 + i] = h;
  });
  const dirDashHOptA = ["Client", "Job", "Dir cost. description", "Gross Amount", "Total excl VAT", "VAT included", "Rec date", "Pay date", "Status", "App ID", "Source", "Project code"];
  const dirDashRowOptA = new Array(220).fill("");
  for (const off of [0, 24, 48, 149, 204]) dirDashHOptA.forEach((h, i) => { dirDashRowOptA[off + i] = h; });
  const dirDashRowsOptA = [new Array(220).fill(""), dirDashRowOptA];
  const dirCompOptA = Array.from({ length: 6 }, () => new Array(180).fill(""));
  dirCompOptA[1][0] = "All";
  dirCompOptA[1][1] = "Date";
  dirCompOptA[1][2] = "Costs";
  dirCompOptA[1][3] = 0;
  dirCompOptA[1][4] = true;
  ["Date", "Description", "Amount", "Reference", "Account Name", "Status", "Transaction ID", "Date paid", "VAT", "Gross amount"].forEach((h, i) => { dirCompOptA[4][i] = h; });
  ["App ID", "Client", "Job", "Dir cost. description", "Gross amount", "Total excl VAT", "VAT included", "Rec date", "Pay date", "Status", "Source"].forEach((h, i) => {
    dirCompOptA[4][23 + i] = h;
  });
  ["Client", "Job", "Dir cost. description", "Gross amount", "Total excl VAT", "VAT included", "Rec date", "Pay date", "Status", "App ID", "Source"].forEach((h, i) => {
    dirCompOptA[4][110 + i] = h;
  });
  dirCompOptA[4][40] = "Missing cost?"; dirCompOptA[4][41] = "Duplicate app ID?"; dirCompOptA[4][42] = "Descr. mismatch?"; dirCompOptA[4][43] = "Amount mismatch?"; dirCompOptA[4][44] = "VAT mismatch?"; dirCompOptA[4][45] = "Rec date mismatch?"; dirCompOptA[4][46] = "Pay date mismatch?"; dirCompOptA[4][47] = "Status mismatch?"; dirCompOptA[4][55] = "Push?";

  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      inv_headers: invHeadersOptA,
      inv_app_list_meta: { headerRows: invAppRowsOptA, dashHeaderRows: invDashRowsOptA },
      inv_comp_controls: { headerRows: invCompOptA.slice(0, 5) },
      jnl_headers: jnlHeadersOptA,
      jnl_app_list_meta: { headerRows: jnlAppRowsOptA, dashHeaderRows: dirDashRowsOptA },
      dir_comp_controls: { headerRows: dirCompOptA },
      crm_raw_headers: [],
      crm_list_config: { headerRows: [] },
      crm_comp_controls: { headerRows: [] },
      script_properties: {},
    },
  ];
  f.tables.sync_schedules = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      inv_freq: "Daily",
      crm_freq: "Daily",
      exp_freq: "Daily",
      flags: {},
    },
  ];

  f.tables.tenant_key_info[0].primary_currency = "GBP";
  f.tables.tenant_key_info[0].automation_config = {
    ...(f.tables.tenant_key_info[0].automation_config || {}),
    invoices: {
      monthsToCompare: "6",
      monthsForOthers: "6",
      handlingMethod: "None",
      discrepancies: {
        missingInvoice: "Exclude",
        clientMismatch: "Ignore",
        invAmtMismatch: "Include",
        sentDateMismatch: "Include",
        duplicateInvNo: "Ignore",
        fullyPaidMismatch: "Include",
        statusMismatch: "Include",
        selectDuplicateOverride: "Yes",
      },
    },
    expenses: {
      monthsToCompare: "6",
      monthsForOthers: "6",
      handlingMethod: "None",
      discrepancies: {
        missingCost: "Exclude",
        duplicateAppId: "Ignore",
        descrMismatch: "Ignore",
        amountMismatch: "Include",
        vatMismatch: "Include",
        recDateMismatch: "Include",
        payDateMismatch: "Include",
        statusMismatch: "Include",
      },
    },
  };

  // Matched invoice whose billing name in Xero differs AND whose status moves Sent -> Paid
  f.tables.pulse_job_invoices = [
    {
      id: makeSyntheticUuid(91801),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: job.id,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      is_placeholder: false,
      amount: 1000,
      invoice_ref: "INV-OPT-A",
      send_date: "15-Nov-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      raw_cells: [1000, "INV-OPT-A", "15-Nov-26", 30, "Sent", 0, ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
  ];
  f.tables.accounting_invoices = [
    {
      id: makeSyntheticUuid(91802),
      client_id: f.clientId,
      client_name: f.clientName,
      external_id: "xinv-opt-a",
      record_kind: "invoice",
      invoice_number: "INV-OPT-A",
      contact_name: "Accounting Legal Entity Ltd",
      sub_total: 1000,
      tax_total: 200,
      status: "PAID",
      sheet_row_num: 2,
      sort_order: 1,
      raw_row: ["Accounting Legal Entity Ltd", job.job_name, 1200, 1000, 200, "INV-OPT-A", "15-Nov-26", "15-Dec-26", "25-Nov-26", "PAID", "xinv-opt-a", true, "GBP", 1, 1200, "PAID", true, 1200, 1000, 200],
    },
  ];

  // Matched expense whose description in Xero differs AND whose status moves Received -> Paid
  f.tables.pulse_job_expenses = [
    {
      id: makeSyntheticUuid(91803),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: job.id,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      is_placeholder: false,
      description: "Custom Pulse Cost Label",
      amount: 400,
      received_date: "10-Nov-26",
      days_to_pay: 30,
      status: "Received",
      vat_applicable: "Yes",
      external_app_id: "EXP-OPT-A",
      raw_cells: ["Custom Pulse Cost Label", 400, "Yes", "10-Nov-26", 30, "Received", "EXP-OPT-A"],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
  ];
  f.tables.accounting_direct_costs = [
    {
      id: makeSyntheticUuid(91804),
      client_id: f.clientId,
      client_name: f.clientName,
      external_id: "EXP-OPT-A",
      record_kind: "bill",
      contact_name: "Supplier Ltd",
      description: "Supplier Accounting Narrative 999",
      sub_total: 400,
      tax_total: 80,
      status: "PAID",
      sheet_row_num: 2,
      sort_order: 1,
      raw_row: ["10-Nov-26", "Supplier Accounting Narrative 999", 400, "EXP-OPT-A", "400 - Contractors", "Paid", "EXP-OPT-A", "25-Nov-26", 80, 480],
    },
  ];

  const h = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
  });
  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  await computeAndPersistNativeMasterComparisons(ctx, { nowDate: new Date("2026-11-26T12:00:00.000Z") });

  const invAlertsBefore = await readInvCompAlerts(null, f.masterSheetId, null, null, "", "");
  assert.equal(invAlertsBefore.length, 1);
  assert.equal(invAlertsBefore[0].data.flags[1], "", "clientMismatch=Ignore suppressed from Inv Triage alert flags");
  assert.equal(invAlertsBefore[0].data.flags[6], "1", "statusMismatch remains active");

  const dirAlertsBefore = await readDirCompAlerts(null, f.masterSheetId);
  assert.equal(dirAlertsBefore.length, 1);
  assert.equal(dirAlertsBefore[0].data.flags[2], "", "descrMismatch=Ignore suppressed from Dir Triage alert flags");
  assert.equal(dirAlertsBefore[0].data.flags[7], "1", "statusMismatch remains active");

  await runPureInvoiceSequenceDirect(ctx, { sheets: null, skipPull: true, nowDate: new Date("2026-11-26T12:00:00.000Z") });
  await runPureExpenseSequenceDirect(ctx, { sheets: null, skipPull: true, nowDate: new Date("2026-11-26T12:00:00.000Z") });

  const updatedJob = h.supabase.__getRows("pulse_jobs").find((j) => j.id === job.id);
  const updatedInv = h.supabase.__getRows("pulse_job_invoices").find((i) => i.id === makeSyntheticUuid(91801));
  const updatedExp = h.supabase.__getRows("pulse_job_expenses").find((e) => e.id === makeSyntheticUuid(91803));

  assert.equal(updatedInv.status, "Paid", "Invoice Status still auto-synced");
  assert.equal(updatedJob.customer_name, "Pulse Brand Name", "Invoice clientMismatch=Ignore preserved Pulse client name despite Status update");
  assert.equal(updatedExp.status, "Paid", "Expense Status still auto-synced");
  assert.equal(updatedExp.description, "Custom Pulse Cost Label", "Expense descrMismatch=Ignore preserved Pulse cost description despite Status update");

  await computeAndPersistNativeMasterComparisons(ctx, { nowDate: new Date("2026-11-26T12:00:00.000Z") });
  const invAlertsAfter = await readInvCompAlerts(null, f.masterSheetId, null, null, "", "");
  const dirAlertsAfter = await readDirCompAlerts(null, f.masterSheetId);
  assert.equal(invAlertsAfter.length, 0, "Only clientMismatch=Ignore diff remains -> 0 Inv alerts");
  assert.equal(dirAlertsAfter.length, 0, "Only descrMismatch=Ignore diff remains -> 0 Dir alerts");
});

test("Cat117.19: Pipeline directCostsMismatch treats 0 and blank as equal via pipelineNumEq on both BC and FI", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const basePipe = fixture.tables.pulse_jobs.find((j) => j.tab_type === "pipeline");
  assert.ok(basePipe);

  const makePipeJob = (uuidNum, rowNum, code, name, directCosts) => ({
    ...basePipe,
    id: makeSyntheticUuid(uuidNum),
    sheet_row_num: rowNum,
    project_code: code,
    customer_name: "Alpha Co",
    job_name: name,
    revenue: 10000,
    direct_costs: directCosts,
    start_date: "2026-11-01",
    end_date: "2026-12-31",
    likelihood_pct: 0.5,
    product_line: "PL1 - Advisory",
    is_job_costing: false,
    raw_scalars: { 3: "2026-10-01" },
  });

  const makeCrmDeal = (uuidNum, rowNum, code, name, directCosts) => ({
    id: makeSyntheticUuid(uuidNum),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    project_code: code,
    company_name: "Alpha Co",
    deal_name: name,
    revenue: 10000,
    direct_costs: directCosts,
    start_date: "2026-11-01",
    end_date: "2026-12-31",
    likelihood: 0.5,
    status: "Qualified",
    deal_type: "Project",
    lead_source: "",
    date_added: "2026-10-01",
    product_line: "PL1 - Advisory",
    sheet_row_num: rowNum,
    sort_order: rowNum,
    raw_row: [
      "Alpha Co",
      name,
      code,
      10000,
      directCosts,
      "2026-11-01",
      "2026-12-31",
      0.5,
      "Qualified",
      "Project",
      "",
      "2026-10-01",
      "PL1 - Advisory",
      "Yes",
      "",
    ],
  });

  fixture.tables.pulse_jobs = [
    makePipeJob(91901, 6, "DC-PIPE-BLANK-BLANK", "Blank vs Blank", 0),
    makePipeJob(91902, 7, "DC-PIPE-ZERO-BLANK", "Zero vs Blank", 0),
    makePipeJob(91903, 8, "DC-PIPE-500-BLANK", "500 vs Blank", 0),
    makePipeJob(91904, 9, "DC-PIPE-BLANK-250", "Blank vs 250", 250),
  ];

  fixture.tables.crm_deals_raw = [
    makeCrmDeal(91905, 2, "DC-PIPE-BLANK-BLANK", "Blank vs Blank", ""),
    makeCrmDeal(91906, 3, "DC-PIPE-ZERO-BLANK", "Zero vs Blank", 0),
    makeCrmDeal(91907, 4, "DC-PIPE-500-BLANK", "500 vs Blank", 500),
    makeCrmDeal(91908, 5, "DC-PIPE-BLANK-250", "Blank vs 250", ""),
  ];

  makeStrictHarness(fixture, {
    crmDrives: "Pipeline",
    fieldMappings: {
      client: { crmField: "Client", formatRule: "Other" },
      job: { crmField: "Job name", formatRule: "" },
      projectCode: { crmField: "Project code", formatRule: "" },
      revenue: { crmField: "Revenue", formatRule: "Actual" },
      directCosts: { crmField: "Direct costs", formatRule: "" },
      startDate: { crmField: "Start date", formatRule: "Actual" },
      endDate: { crmField: "End date", formatRule: "Actual" },
      likelihood: { crmField: "% likel.", formatRule: "Actual" },
      status: { crmField: "Status", formatRule: "" },
      projectRetainer: { crmField: "Project / retainer", formatRule: "From CRM" },
      productLine: { crmField: "Prod. line", formatRule: "Actual" },
    },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const repo = await loadPureAutomatorRepo(ctx, {
    includeConfirmed: true,
    includePipeline: true,
    includeOutgoings: false,
    includeMasterTables: ["crmDeals"],
  });
  const seeds = buildMasterComparisonSeedGridsFromBundle(repo.masterBundle);
  const evalRes = evaluateRelationalCrmDomain({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    masterBundle: repo.masterBundle,
    confCalcsGrid: [],
    pipeCalcsGrid: [],
    dataChgAlertGrid: seeds.DataChgAlert,
    keyInfoGrid: seeds.KeyInfo,
    crmListSeed: seeds.CRMList,
    crmCompSeed: seeds.CRMComp,
    crmMode: "Pipeline",
    entityInputs: repo.buildComparisonEntityInputs(),
  });

  // Confirm Pulse emits "" for direct_costs === 0 rows so the test actually exercises 0 vs "".
  for (const code of ["DC-PIPE-BLANK-BLANK", "DC-PIPE-ZERO-BLANK", "DC-PIPE-500-BLANK"]) {
    const leftRow = evalRes.leftEvalRows.find((r) => r.aoRow?.[0] === code);
    assert.ok(leftRow, `Missing leftEvalRow for ${code}`);
    assert.equal(leftRow.aoRow[4], "", `Expected Pulse direct_costs cell to be blank for ${code}`);
  }

  for (const code of ["DC-PIPE-BLANK-BLANK", "DC-PIPE-ZERO-BLANK"]) {
    const rows = evalRes.flaggedRows.filter((r) => r.entity_key === code);
    assert.equal(rows.length, 0, `${code} must produce 0 flagged rows on both Left (BC) and Right (FI)`);
  }

  for (const code of ["DC-PIPE-500-BLANK", "DC-PIPE-BLANK-250"]) {
    const rows = evalRes.flaggedRows.filter((r) => r.entity_key === code);
    assert.equal(rows.length, 2, `${code} must flag both app_vs_pulse and pulse_vs_app`);
    assert.deepEqual(
      rows.map((r) => r.side).sort(),
      ["app_vs_pulse", "pulse_vs_app"],
      `${code} must flag both sides`
    );
    for (const r of rows) {
      assert.equal(r.discrepancy_flags?.directCostsMismatch, true, `${code} (${r.side}) must set directCostsMismatch`);
    }
  }
});
