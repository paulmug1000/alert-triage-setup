import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");

const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
  invalidateMasterEngineCache,
} = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const {
  computeAndPersistNativeMasterComparisons,
  invalidateClientNativeMasterCompCache,
} = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const {
  invalidateClientRelationalDiscrepanciesCache,
  loadRelationalDiscrepancies,
  serializeRelationalComparisonToGrid,
} = await import("../../services/relationalComparisonEngine.js");
const { runPureCrmSequenceDirect } = await import("../../services/automators/pureCrmAutomatorService.js");
const { readCRMCompAlerts } = await import("../../services/triageSweepService.js");
const { resolveCrmPulseFieldLabel_ } = await import("../../services/clientSettingsService.js");
const {
  normalizeCrmOverrideScalarValue,
  mappedCrmARowToSnapshot_,
} = await import("../../services/crmOverridesService.js");
const {
  CRM_OVERRIDE_FIELD_LABELS,
  buildUnifiedCrmStageRuleViewModel,
  applyUnifiedCrmStageRuleEdit,
  resolveCrmFieldLocksForClient,
  isCrmJobFieldLocked,
} = await import("../../utils/crmSyncPermissions.js");
const { applyCrmPreset, detectActiveCrmPreset } = await import("../../utils/automationPresets.js");
const { buildCanonicalJobTabHeaderRow } = await import("../../services/relationalJobsService.js");

function makeSeedCrmHeaders({ mapExternalCosts = true } = {}) {
  const crmRawHeaders = [
    "Account",
    "Deal Name",
    "Code",
    "Value",
    "External costs",
    "Start",
    "End",
    "Probability",
    "Stage",
  ];
  const crmList = Array.from({ length: 4 }, () => new Array(160).fill(""));
  crmList[0][0] = "Other";
  crmList[1][0] = "Other";
  crmList[1][3] = "Actual";
  crmList[1][5] = "Actual";
  crmList[1][6] = "Actual";
  crmList[1][7] = "Actual";
  crmList[1][9] = "All project";
  crmList[1][10] = "Actual";
  crmList[1][12] = "Actual";
  crmList[1][27] = "Account";
  crmList[1][28] = "Deal Name";
  crmList[1][29] = "Code";
  crmList[1][30] = "Value";
  crmList[1][31] = mapExternalCosts ? "External costs" : "";
  crmList[1][32] = "Start";
  crmList[1][33] = "End";
  crmList[1][34] = "Probability";
  crmList[1][35] = "Stage";
  crmList[1][79] = "Start date";
  crmList[1][106] = "Won";
  crmList[1][107] = "Likelihood 100%";
  crmList[1][109] = "";
  crmList[1][111] = "Or";
  crmList[1][131] = "Open";
  crmList[1][132] = "And";
  crmList[1][133] = "";
  crmList[1][134] = "Closed Lost";
  const outHdrs = ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Status", "Project / retainer", "Lead src", "Date added", "Prod. line", "VAT?", "Extra"];
  outHdrs.forEach((h, i) => {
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
  crmComp[3][94] = "Ignore";
  crmComp[3][149] = "CRM compare";
  crmComp[3][168] = "CRM compare";
  crmComp[3][170] = "Actions required 2";
  crmComp[3][203] = "Ignore";

  ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Status", "Project / retainer"].forEach((h, i) => {
    crmComp[4][i] = h;
  });
  ["Project code", "Client", "Job name", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Status", "Project / retainer"].forEach((h, i) => {
    crmComp[4][150 + i] = h;
  });
  ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Status", "Project / retainer", "Lead src", "Date originally added to pipeline", "Prod. line", "VAT?", "Extra"].forEach((h, i) => {
    crmComp[4][23 + i] = h;
  });
  ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Copied to confirmed tab?", "Date originally added to pipeline", "Lead src", "Prod. line", "VAT?"].forEach((h, i) => {
    crmComp[4][116 + i] = h;
    crmComp[4][135 + i] = h;
  });
  ["Project code", "Client", "Job name", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Project / retainer", "VAT?"].forEach((h, i) => {
    crmComp[4][40 + i] = h;
  });
  ["Missing job?", "Client mismatch?", "Job name mismatch?", "Revenue mismatch?", "Direct costs mismatch?", "Start date mismatch?", "End date mismatch?", "% likel. mismatch"].forEach((h, i) => {
    crmComp[4][50 + i] = h;
    crmComp[4][160 + i] = h;
  });
  crmComp[4][59] = "Update?";
  crmComp[4][168] = "Push?";
  ["Client", "Job name", "Project code", "Date originally added to pipeline", "Lead src", "Revenue", "Direct costs", "VAT?", "Project / retainer", "Prod. line", "Start date", "End date", "% likel.", "Copied to confirmed tab?"].forEach((h, idx) => {
    crmComp[4][[61, 62, 63, 64, 65, 93, 94, 95, 96, 97, 98, 99, 100, 101][idx]] = h;
    crmComp[4][[170, 171, 172, 173, 174, 202, 203, 204, 205, 206, 207, 208, 209, 210][idx]] = h;
  });
  crmComp[4][77] = "External costs";
  crmComp[4][186] = "External costs";
  return { crmRawHeaders, crmList, crmComp };
}

function makeJobCostingCrmFixture({
  mapExternalCosts = true,
  crmDrives = "PipeAndConf",
  pipeJobs = [],
  confJobs = [],
  crmDeals = [],
  crmOverrides = [],
} = {}) {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const basePipe = fixture.tables.pulse_jobs.find((j) => j.tab_type === "pipeline");
  const baseConf = fixture.tables.pulse_jobs.find((j) => j.tab_type === "confirmed");
  assert.ok(basePipe && baseConf);

  const crmFieldMappings = {
    client: { key: "client", crmField: "Account", formatRule: "Other" },
    job: { key: "job", crmField: "Deal Name", formatRule: "" },
    projectCode: { key: "projectCode", crmField: "Code", formatRule: "" },
    revenue: { key: "revenue", crmField: "Value", formatRule: "Actual" },
    directCosts: {
      key: "directCosts",
      crmField: mapExternalCosts ? "External costs" : "",
      formatRule: "",
    },
    startDate: { key: "startDate", crmField: "Start", formatRule: "Actual" },
    endDate: { key: "endDate", crmField: "End", formatRule: "Actual" },
    likelihood: { key: "likelihood", crmField: "Probability", formatRule: "Actual" },
    status: { key: "status", crmField: "Stage", formatRule: "" },
    projectRetainer: { key: "projectRetainer", crmField: "", formatRule: "All project" },
    leadSource: { key: "leadSource", crmField: "", formatRule: "Actual" },
    dateAddedToPipeline: { key: "dateAddedToPipeline", crmField: "", formatRule: "" },
    productLine: { key: "productLine", crmField: "", formatRule: "Actual" },
  };

  const tki = fixture.tables.tenant_key_info[0];
  tki.job_costing_style = "JobCosting";
  tki.standard_charge_out_rate = 1000;
  tki.contractor_day_rate = 400;
  tki.crm_tool = "HubSpot";
  tki.crm_drives = crmDrives;
  tki.crm_field_mappings = crmFieldMappings;
  tki.automation_config = {
    ...(tki.automation_config || {}),
    crmJobDefinitions: {
      confirmedLikelihood: "Likelihood 100%",
      confirmedStatus: "",
      confirmedOperator: "Or",
      pipelineExcludedStatuses: "Closed Lost",
    },
    crm: {
      ...(tki.automation_config?.crm || {}),
      pipelineAddJobsToConf: "Yes",
      rules: applyCrmPreset(
        {},
        "full_crm_mirror",
        { crmDrives, crmFieldMappings, isJobCosting: true }
      ).rules,
    },
  };

  const { crmRawHeaders, crmList, crmComp } = makeSeedCrmHeaders({ mapExternalCosts });
  fixture.tables.pulse_master_sync_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      inv_headers: [],
      inv_app_list_meta: { headerRows: [], dashHeaderRows: [] },
      inv_comp_controls: { headerRows: [] },
      jnl_headers: [],
      jnl_app_list_meta: { headerRows: [], dashHeaderRows: [] },
      dir_comp_controls: { headerRows: [] },
      crm_raw_headers: crmRawHeaders,
      crm_list_config: { headerRows: crmList.slice(0, 3) },
      crm_comp_controls: { headerRows: crmComp.slice(0, 5) },
      script_properties: {},
    },
  ];
  fixture.tables.pulse_client_tab_blueprints = [];
  fixture.tables.alert_memory = [];

  fixture.tables.pulse_jobs = [...confJobs, ...pipeJobs];
  fixture.tables.pulse_job_invoices = [];
  fixture.tables.pulse_job_expenses = [];
  fixture.tables.pulse_retainer_periods = [];
  fixture.tables.pulse_retainer_series = [];
  fixture.tables.crm_deals_raw = crmDeals;
  fixture.tables.pulse_crm_overrides = crmOverrides;
  fixture.tables.pulse_sheet_bridge_layout_map = [
    ...confJobs.map((j, idx) => ({
      id: makeSyntheticUuid(92100 + idx),
      client_id: fixture.clientId,
      tab_name: "Confirmed",
      entity_type: "job",
      entity_id: j.id,
      sheet_row_num: j.sheet_row_num || 2 + idx,
      row_kind: "parent",
    })),
    ...pipeJobs.map((j, idx) => ({
      id: makeSyntheticUuid(92200 + idx),
      client_id: fixture.clientId,
      tab_name: "Pipeline",
      entity_type: "job",
      entity_id: j.id,
      sheet_row_num: j.sheet_row_num || 6 + idx,
      row_kind: "parent",
    })),
  ];

  // Ensure canonical client tab header metadata matches JobCosting
  const clientHeaderMap = {
    Confirmed: buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: true }),
    Pipeline: buildCanonicalJobTabHeaderRow("Pipeline", { isJobCosting: true }),
  };
  fixture.tables.clients[0].metadata = {
    ...(fixture.tables.clients[0].metadata || {}),
    stage1_read_mode: "pure_entity",
    stage2_write_mode: "pure_entity",
    stage3_automator_mode: "pure_entity",
    sheet_bridge_mode: "off",
    jobCosting: true,
    relational_jobs_state: {
      ...(fixture.tables.clients[0].metadata?.relational_jobs_state || {}),
      tabHeaders: clientHeaderMap,
    },
  };

  return { fixture, basePipe, baseConf, crmFieldMappings };
}

function resetAllCaches(clientName) {
  invalidateSheetContextCache();
  invalidateMasterEngineCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache(clientName);
  invalidateClientRelationalMasterCache(clientName);
  invalidateClientNativeMasterCompCache(clientName);
  invalidateClientYmLookupsCache(clientName);
  invalidateClientRelationalDiscrepanciesCache(clientName);
}

test("Cat120.1: Job costing External costs settings label, rules view-model, presets, field locks & overrides", () => {
  assert.equal(resolveCrmPulseFieldLabel_({ key: "directCosts", label: "Direct costs" }, true), "External costs");
  assert.equal(resolveCrmPulseFieldLabel_({ key: "directCosts", label: "Direct costs" }, false), "Direct costs");
  assert.equal(CRM_OVERRIDE_FIELD_LABELS.externalCosts, "External costs");
  assert.equal(normalizeCrmOverrideScalarValue("externalCosts", "£1,250.50"), 1250.5);

  const aSnap = mappedCrmARowToSnapshot_(["Acme", "Audit", "C-1", 10000, 1250, "01-Nov-26", "30-Nov-26"]);
  assert.equal(aSnap.directCosts, 1250);
  assert.equal(aSnap.externalCosts, 1250);

  // Unmapped External costs in Job costing mode
  const unmappedMappings = [{ key: "directCosts", crmField: "", formatRule: "" }];
  const vmUnmapped = buildUnifiedCrmStageRuleViewModel("Confirmed", {}, {
    crmDrives: "PipeAndConf",
    crmFieldMappings: unmappedMappings,
    isJobCosting: true,
  });
  const unmappedRow = vmUnmapped.fieldRows.find((r) => r.fieldKey === "directCosts");
  assert.equal(unmappedRow.displayLabel, "External costs");
  assert.equal(unmappedRow.isManagedByJobCosting, false);
  assert.equal(unmappedRow.isUnmappedInCrm, true);

  const presetMuted = applyCrmPreset({}, "full_crm_mirror", {
    crmDrives: "PipeAndConf",
    crmFieldMappings: unmappedMappings,
    isJobCosting: true,
  });
  const unmappedRule = presetMuted.rules.dashConf.find((r) => /direct\s*cost/i.test(r.label));
  assert.equal(unmappedRule.gasAction, "Ignore");
  assert.equal(unmappedRule.pmaAction, "Ignore");

  const unmappedLocks = resolveCrmFieldLocksForClient({
    crmTool: "HubSpot",
    crmDrives: "PipeAndConf",
    crmFieldMappings: unmappedMappings,
    crmRules: presetMuted.rules,
    isJobCosting: true,
  });
  assert.equal(unmappedLocks.Pipeline.lockedFields.externalCosts, false);
  assert.equal(unmappedLocks.Confirmed.lockedFields.externalCosts, false);
  assert.equal(
    isCrmJobFieldLocked({ tabName: "Pipeline", projectCode: "C-1", isJobCosting: true }, "externalCosts", {
      crmTool: "HubSpot",
      crmDrives: "PipeAndConf",
      crmFieldLocks: unmappedLocks,
    }),
    false
  );

  // Mapped External costs in Job costing mode
  const mappedMappings = [{ key: "directCosts", crmField: "External costs", formatRule: "" }];
  const vmMapped = buildUnifiedCrmStageRuleViewModel("Pipeline", {}, {
    crmDrives: "PipeAndConf",
    crmFieldMappings: mappedMappings,
    isJobCosting: true,
  });
  const mappedRow = vmMapped.fieldRows.find((r) => r.fieldKey === "directCosts");
  assert.equal(mappedRow.displayLabel, "External costs");
  assert.equal(mappedRow.isManagedByJobCosting, false);
  assert.equal(mappedRow.isUnmappedInCrm, false);

  const protectedPreset = applyCrmPreset({}, "crm_led_protected_confirmed", {
    crmDrives: "PipeAndConf",
    crmFieldMappings: mappedMappings,
    isJobCosting: true,
  });
  const dcPipe = protectedPreset.rules.dashPipe.find((r) => /direct\s*cost/i.test(r.label));
  const dcConf = protectedPreset.rules.dashConf.find((r) => /direct\s*cost/i.test(r.label));
  assert.equal(`${dcPipe.gasAction}|${dcPipe.pmaAction}`, "Include|Include");
  assert.equal(`${dcConf.gasAction}|${dcConf.pmaAction}`, "Exclude|Include");
  assert.equal(
    detectActiveCrmPreset(protectedPreset, { crmDrives: "PipeAndConf", crmFieldMappings: mappedMappings, isJobCosting: true })
      .activePresetId,
    "crm_led_protected_confirmed"
  );

  const mappedLocks = resolveCrmFieldLocksForClient({
    crmTool: "HubSpot",
    crmDrives: "PipeAndConf",
    crmFieldMappings: mappedMappings,
    crmRules: protectedPreset.rules,
    isJobCosting: true,
  });
  assert.equal(mappedLocks.Pipeline.lockedFields.externalCosts, true);
  assert.equal(mappedLocks.Confirmed.lockedFields.externalCosts, true);
  assert.equal(mappedLocks.Pipeline.lockedFields.contractorCosts, false);
  assert.equal(mappedLocks.Pipeline.lockedFields.directCosts, false);
  assert.equal(
    isCrmJobFieldLocked({ tabName: "Confirmed", projectCode: "C-1", isJobCosting: true }, "externalCosts", {
      crmTool: "HubSpot",
      crmDrives: "PipeAndConf",
      crmFieldLocks: mappedLocks,
    }),
    true
  );

  // Explicit Ignore|Ignore on External costs unlocks it
  const ignoredRules = applyUnifiedCrmStageRuleEdit(protectedPreset.rules, {
    stageName: "Confirmed",
    crmDrives: "PipeAndConf",
    target: "field",
    fieldKey: "directCosts",
    nextPair: "Ignore|Ignore",
    side: "both",
  });
  const ignoredLocks = resolveCrmFieldLocksForClient({
    crmTool: "HubSpot",
    crmDrives: "PipeAndConf",
    crmFieldMappings: mappedMappings,
    crmRules: ignoredRules,
    isJobCosting: true,
  });
  assert.equal(ignoredLocks.Confirmed.lockedFields.externalCosts, false);
});

test("Cat120.2: Relational comparison & pure CRM automator keep unmapped External costs inert and sync mapped External costs to Col Q without touching Col AH formula", async () => {
  const { fixture, basePipe, baseConf } = makeJobCostingCrmFixture({ mapExternalCosts: true });

  const makeJobRow = (base, { idNum, rowNum, sortOrder, code, name, rev, extCosts, contractorCosts = 400, likelihoodPct = 0.5, copied = "No" }) => ({
    ...base,
    id: makeSyntheticUuid(idNum),
    sheet_row_num: rowNum,
    sort_order: sortOrder,
    customer_name: "Acme Ltd",
    job_name: name,
    project_code: code,
    revenue: rev,
    is_job_costing: true,
    jc_contractor_costs: contractorCosts,
    jc_external_costs: extCosts,
    direct_costs: (Number(contractorCosts) || 0) + (Number(extCosts) || 0),
    start_date: "2026-11-01",
    end_date: "2026-11-30",
    likelihood_pct: base.tab_type === "pipeline" ? likelihoodPct : null,
    copied_to_confirmed: base.tab_type === "pipeline" ? copied : "",
    raw_scalars: {
      0: "Acme Ltd",
      1: name,
      2: code,
      10: contractorCosts,
      16: extCosts ?? "",
      32: rev,
      33: (Number(contractorCosts) || 0) + (Number(extCosts) || 0),
      35: "Project",
      37: "2026-11-01",
      38: "2026-11-30",
      ...(base.tab_type === "pipeline" ? { 39: likelihoodPct, 107: copied } : {}),
    },
    semantic_formulas: {
      direct_costs: '=if(@{job.jc_contractor_costs}+@{job.jc_external_costs}=0,"",@{job.jc_contractor_costs}+@{job.jc_external_costs})',
    },
  });

  const jobZeroParity = makeJobRow(basePipe, {
    idNum: 92001,
    rowNum: 6,
    sortOrder: 0,
    code: "JC-ZERO",
    name: "Blank vs Zero Parity",
    rev: 5000,
    extCosts: null,
  });
  const jobUpdateExt = makeJobRow(basePipe, {
    idNum: 92002,
    rowNum: 7,
    sortOrder: 1,
    code: "JC-UPD",
    name: "Sync External Update",
    rev: 10000,
    extCosts: null,
    contractorCosts: 400,
  });
  const jobReduceToZero = makeJobRow(baseConf, {
    idNum: 92003,
    rowNum: 2,
    sortOrder: 0,
    code: "JC-CLR",
    name: "Reduce External To Zero",
    rev: 12000,
    extCosts: 1500,
    contractorCosts: 600,
  });
  const jobOverridden = makeJobRow(basePipe, {
    idNum: 92004,
    rowNum: 8,
    sortOrder: 2,
    code: "JC-OVR",
    name: "Overridden External",
    rev: 9000,
    extCosts: 250,
    contractorCosts: 400,
  });

  fixture.tables.pulse_jobs = [jobReduceToZero, jobZeroParity, jobUpdateExt, jobOverridden];
  fixture.tables.pulse_crm_overrides = [
    {
      id: makeSyntheticUuid(92050),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "JC-OVR",
      project_code_norm: "jc-ovr",
      field_overrides: {
        externalCosts: {
          value: 250,
          crmBaselineValue: 1000,
          overriddenAt: "2026-11-15T10:00:00.000Z",
          expiresAt: "2026-12-20T10:00:00.000Z",
        },
      },
      stage_override: {},
      conflict_state: {},
      superseded_events: [],
    },
  ];
  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(92011),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "JC-ZERO",
      company_name: "Acme Ltd",
      deal_name: "Blank vs Zero Parity",
      revenue: 5000,
      direct_costs: 0,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      likelihood: 0.5,
      status: "Open",
      raw_row: ["Acme Ltd", "Blank vs Zero Parity", "JC-ZERO", 5000, "", "2026-11-01", "2026-11-30", 0.5, "Open"],
      sort_order: 2,
      sheet_row_num: 2,
    },
    {
      id: makeSyntheticUuid(92012),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "JC-UPD",
      company_name: "Acme Ltd",
      deal_name: "Sync External Update",
      revenue: 10000,
      direct_costs: 1500,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      likelihood: 0.5,
      status: "Open",
      raw_row: ["Acme Ltd", "Sync External Update", "JC-UPD", 10000, 1500, "2026-11-01", "2026-11-30", 0.5, "Open"],
      sort_order: 3,
      sheet_row_num: 3,
    },
    {
      id: makeSyntheticUuid(92013),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "JC-CLR",
      company_name: "Acme Ltd",
      deal_name: "Reduce External To Zero",
      revenue: 12000,
      direct_costs: 0,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      likelihood: 1,
      status: "Won",
      raw_row: ["Acme Ltd", "Reduce External To Zero", "JC-CLR", 12000, 0, "2026-11-01", "2026-11-30", 1, "Won"],
      sort_order: 4,
      sheet_row_num: 4,
    },
    {
      id: makeSyntheticUuid(92014),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "JC-NEW-WIN",
      company_name: "Acme Ltd",
      deal_name: "Brand New Won Job",
      revenue: 15000,
      direct_costs: 2200,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      likelihood: 1,
      status: "Won",
      raw_row: ["Acme Ltd", "Brand New Won Job", "JC-NEW-WIN", 15000, 2200, "2026-11-01", "2026-11-30", 1, "Won"],
      sort_order: 5,
      sheet_row_num: 5,
    },
    {
      id: makeSyntheticUuid(92015),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "JC-OVR",
      company_name: "Acme Ltd",
      deal_name: "Overridden External",
      revenue: 9000,
      direct_costs: 1000,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      likelihood: 0.5,
      status: "Open",
      raw_row: ["Acme Ltd", "Overridden External", "JC-OVR", 9000, 1000, "2026-11-01", "2026-11-30", 0.5, "Open"],
      sort_order: 6,
      sheet_row_num: 6,
    },
  ];

  const h = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
  });
  resetAllCaches(fixture.clientName);
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  // Run Pipeline comparison + Triage alerts before auto-sync
  await computeAndPersistNativeMasterComparisons(ctx, {
    domains: ["crm"],
    crmMode: "Pipeline",
    nowDate: new Date("2026-11-16T12:00:00.000Z"),
  });
  const pipeDisc = await loadRelationalDiscrepancies(ctx, { domain: "crm", crmMode: "Pipeline", onlyFlagged: true });
  const rowZero = (pipeDisc.rows || []).find((r) => r.entity_key === "JC-ZERO");
  assert.equal(rowZero, undefined, "Blank jc_external_costs vs CRM blank/0 must not trigger any discrepancy");

  const rowOvr = (pipeDisc.rows || []).find((r) => r.entity_key === "JC-OVR");
  assert.equal(rowOvr, undefined, "Active 14-day externalCosts override must suppress BC discrepancy");

  const rowUpdLeft = (pipeDisc.rows || []).find((r) => r.entity_key === "JC-UPD" && r.side === "app_vs_pulse");
  const rowUpdRight = (pipeDisc.rows || []).find((r) => r.entity_key === "JC-UPD" && r.side === "pulse_vs_app");
  assert.ok(rowUpdLeft);
  assert.equal(rowUpdLeft.discrepancy_flags.directCostsMismatch, true);
  assert.equal(rowUpdLeft.action_payload.BZ, 1500, "BZ must emit 1500 for Col Q");
  assert.equal(rowUpdLeft.action_payload.CQ, "<IGNORE>", "CQ must remain <IGNORE> to protect Col AH formula");
  assert.ok(rowUpdRight);
  assert.equal(rowUpdRight.discrepancy_flags.directCostsMismatch, true);
  assert.equal(rowUpdRight.action_payload.GE, 1500, "GE must emit 1500 for Col Q");
  assert.equal(rowUpdRight.action_payload.GV, "<IGNORE>", "GV must remain <IGNORE> to protect Col AH formula");

  const pipeGrid = await serializeRelationalComparisonToGrid(ctx, "CRMComp", { crmMode: "Pipeline", source: "db" });
  assert.equal(pipeGrid[4][77], "External costs");
  assert.equal(pipeGrid[4][186], "External costs");
  assert.equal(pipeGrid[3][94], "Ignore");
  assert.equal(pipeGrid[3][203], "Ignore");

  const pipeAlerts = await readCRMCompAlerts(
    null,
    fixture.masterSheetId,
    "Pipeline",
    ["crmPipeDashDiscr", "crmPipeAppDiscr"]
  );
  const updAlert = pipeAlerts.find((a) => a.data?.crmData?.[2] === "JC-UPD");
  assert.ok(updAlert);
  assert.deepEqual(updAlert.mismatchFields, ["External costs"]);
  assert.equal(pipeAlerts.some((a) => a.data?.crmData?.[2] === "JC-OVR"), false, "Override suppresses Triage alert too");

  // Run full Pure CRM Sequence (Pipeline + Confirmed)
  const syncRes = await runPureCrmSequenceDirect(ctx, { sheets: null, skipPull: true, nowDate: new Date("2026-11-16T12:00:00.000Z") });
  assert.equal(syncRes.success, true);

  const jobs = h.supabase.__getRows("pulse_jobs");
  const updatedUpd = jobs.find((j) => j.id === jobUpdateExt.id);
  assert.equal(updatedUpd.jc_external_costs, 1500);
  assert.equal(updatedUpd.direct_costs, 1900, "direct_costs recalculated as 400 contractor + 1500 external");
  assert.match(String(updatedUpd.semantic_formulas?.direct_costs || ""), /jc_contractor_costs.*jc_external_costs/);

  const clearedConf = jobs.find((j) => j.id === jobReduceToZero.id);
  assert.equal(clearedConf.jc_external_costs, 0, "Reducing CRM external cost from 1500 -> 0 must write 0 to Col Q");
  assert.equal(clearedConf.direct_costs, 600, "direct_costs recalculated as 600 contractor + 0 external");

  const untouchedZero = jobs.find((j) => j.id === jobZeroParity.id);
  assert.equal(untouchedZero.jc_external_costs, null, "Unchanged blank vs 0 job remains null in Col Q");

  const untouchedOvr = jobs.find((j) => j.id === jobOverridden.id);
  assert.equal(untouchedOvr.jc_external_costs, 250, "Overridden externalCosts stays untouched");

  const newConf = jobs.find((j) => j.tab_type === "confirmed" && j.project_code === "JC-NEW-WIN");
  assert.ok(newConf, "Won Job costing deal in PipeAndConf must create Confirmed job");
  assert.equal(newConf.jc_contractor_costs, 6000);
  assert.equal(newConf.jc_external_costs, 2200);
  assert.equal(newConf.direct_costs, 8200, "direct_costs = 6000 contractor + 2200 external");
  assert.ok(newConf.semantic_formulas?.direct_costs, "Confirmed Col AH semantic formula preserved");
});

test("Cat120.4: Pipeline mode with instant Confirmed copy carries External costs onto both Pipeline & Confirmed in Job costing mode", async () => {
  const { fixture } = makeJobCostingCrmFixture({
    mapExternalCosts: true,
    crmDrives: "Pipeline",
    crmDeals: [
      {
        id: makeSyntheticUuid(92401),
        client_id: "00000000-0000-4000-8000-000000000001",
        project_code: "JC-INSTANT",
        company_name: "Instant Corp",
        deal_name: "Instant Won JC",
        revenue: 15000,
        direct_costs: 2200,
        start_date: "2026-11-01",
        end_date: "2026-11-30",
        likelihood: 1,
        status: "Won",
        raw_row: ["Instant Corp", "Instant Won JC", "JC-INSTANT", 15000, 2200, "2026-11-01", "2026-11-30", 1, "Won"],
        sort_order: 2,
        sheet_row_num: 2,
      },
    ],
  });
  fixture.tables.crm_deals_raw = fixture.tables.crm_deals_raw.map((d) => ({
    ...d,
    client_id: fixture.clientId,
    client_name: fixture.clientName,
  }));

  const h = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
  });
  resetAllCaches(fixture.clientName);
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  const syncRes = await runPureCrmSequenceDirect(ctx, { sheets: null, skipPull: true, nowDate: new Date("2026-11-16T12:00:00.000Z") });
  assert.equal(syncRes.success, true);

  const jobs = h.supabase.__getRows("pulse_jobs");
  const newPipe = jobs.find((j) => j.tab_type === "pipeline" && j.project_code === "JC-INSTANT");
  const newConf = jobs.find((j) => j.tab_type === "confirmed" && j.project_code === "JC-INSTANT");
  assert.ok(newPipe && newConf, "Instant 100% won Job costing deal must populate both Pipeline and Confirmed");
  assert.equal(newPipe.jc_contractor_costs, 6000);
  assert.equal(newPipe.jc_external_costs, 2200);
  assert.equal(newPipe.direct_costs, 8200);
  assert.equal(newConf.jc_contractor_costs, 6000);
  assert.equal(newConf.jc_external_costs, 2200);
  assert.equal(newConf.direct_costs, 8200);
  assert.ok(newConf.semantic_formulas?.direct_costs, "Confirmed Col AH semantic formula preserved");
});

test("Cat120.3: Unmapped External costs in Job costing mode stays completely inert even if CRM has values in raw column", async () => {
  const { fixture, basePipe } = makeJobCostingCrmFixture({ mapExternalCosts: false });
  const jobUnmapped = {
    ...basePipe,
    id: makeSyntheticUuid(92301),
    sheet_row_num: 6,
    sort_order: 0,
    customer_name: "Acme Ltd",
    job_name: "Unmapped External",
    project_code: "JC-UNM",
    revenue: 8000,
    is_job_costing: true,
    jc_contractor_costs: 400,
    jc_external_costs: 300,
    direct_costs: 700,
    start_date: "2026-11-01",
    end_date: "2026-11-30",
    likelihood_pct: 0.5,
    copied_to_confirmed: "No",
    raw_scalars: {
      0: "Acme Ltd",
      1: "Unmapped External",
      2: "JC-UNM",
      10: 400,
      16: 300,
      32: 8000,
      33: 700,
      35: "Project",
      37: "2026-11-01",
      38: "2026-11-30",
      39: 0.5,
      107: "No",
    },
    semantic_formulas: {
      direct_costs: '=if(K6+Q6=0,"",K6+Q6)',
    },
  };
  fixture.tables.pulse_jobs = [jobUnmapped];
  fixture.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(92311),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      project_code: "JC-UNM",
      company_name: "Acme Ltd",
      deal_name: "Unmapped External",
      revenue: 8000,
      direct_costs: 9999,
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      likelihood: 0.5,
      status: "Open",
      raw_row: ["Acme Ltd", "Unmapped External", "JC-UNM", 8000, 9999, "2026-11-01", "2026-11-30", 0.5, "Open"],
      sort_order: 2,
      sheet_row_num: 2,
    },
  ];

  const h = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
  });
  resetAllCaches(fixture.clientName);
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  await computeAndPersistNativeMasterComparisons(ctx, {
    domains: ["crm"],
    crmMode: "Pipeline",
    nowDate: new Date("2026-11-16T12:00:00.000Z"),
  });
  const pipeDisc = await loadRelationalDiscrepancies(ctx, { domain: "crm", crmMode: "Pipeline", onlyFlagged: true });
  assert.equal((pipeDisc.rows || []).filter((r) => r.is_flagged).length, 0, "Unmapped directCosts must raise zero discrepancies");

  await runPureCrmSequenceDirect(ctx, { sheets: null, skipPull: true, nowDate: new Date("2026-11-16T12:00:00.000Z") });
  const persisted = h.supabase.__getRows("pulse_jobs").find((j) => j.id === jobUnmapped.id);
  assert.equal(persisted.jc_external_costs, 300, "Pulse-managed jc_external_costs must remain 300 when unmapped");
  assert.equal(persisted.direct_costs, 700);
});
