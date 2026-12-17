import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const {
  extractTypedKeyInfoFromGrids,
  invalidateTenantKeyInfoCache,
} = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateSystemHealthCache, getSystemHealthSummary, detectClientDuplicateJobsAndCrmBurst, extractExecLogSubsystems_, isExecFailureRecoveredBySubsequentRuns_ } = await import(
  "../../services/systemHealthWatchdog.js"
);
const { pullNativeCrmDeals, guardNativeCrmIdChurn } = await import("../../services/nativeCrmPullService.js");
const {
  buildJobContentSignature,
  snapshotEntityJobsForCrmBreaker,
  snapshotGridJobsForCrmBreaker,
  evaluateCrmPreCommitDuplicateAndSpikeGuard,
} = await import("../../services/crmWriteCircuitBreaker.js");
const { runPureCrmSequenceDirect } = await import("../../services/automators/pureCrmAutomatorService.js");
const { loadPureAutomatorRepo } = await import("../../services/automators/relationalAutomatorRepo.js");
const {
  applySequenceErrorTrackingToScheduleFlags,
  resolvePostRunCrmPreflightState,
  runNativeMasterSync,
} = await import("../../services/masterSyncEngine.js");
const {
  scanConnectorContextCfgRowViolations,
  runStaticStageGuards,
} = await import("../../scripts/check-stage-static-guards.mjs");

function makeStrictHarness(fixture) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateSystemHealthCache();
  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
}

test("Cat36.1: static cfgRow column guard passes real repo and rejects unselected loadConnectorContextState columns", async () => {
  const realGuard = runStaticStageGuards();
  const cfgViolations = realGuard.violations.filter((v) => v.rule === "CONNECTOR_CFGROW_UNSELECTED_COLUMN");
  assert.equal(cfgViolations.length, 0, `Expected 0 real cfgRow violations, got: ${JSON.stringify(cfgViolations)}`);

  const utilsPath = path.resolve(
    process.cwd(),
    fs.existsSync(path.join(process.cwd(), "services", "nativeConnectorUtils.js"))
      ? "services/nativeConnectorUtils.js"
      : "pulse-management-system/services/nativeConnectorUtils.js"
  );
  const utilsSource = fs.readFileSync(utilsPath, "utf8");

  const syntheticBad = scanConnectorContextCfgRowViolations({
    utilsSource,
    consumerFiles: [
      {
        relPath: "services/nativeSyntheticPull.js",
        source: `
          import { loadConnectorContextState } from "./nativeConnectorUtils.js";
          export async function run(ctx) {
            const state = await loadConnectorContextState(ctx);
            const ok = state.cfgRow?.crm_google_bridge_grid;
            const bad1 = state.cfgRow?.missing_bridge_col;
            const { cfgRow: aliasedCfg } = await loadConnectorContextState(ctx);
            const bad2 = aliasedCfg?.unselected_jsonb_col;
            return { ok, bad1, bad2 };
          }
        `,
      },
    ],
  });

  assert.equal(syntheticBad.length, 2);
  assert.ok(syntheticBad.every((v) => v.rule === "CONNECTOR_CFGROW_UNSELECTED_COLUMN"));
  assert.match(syntheticBad[0].message, /missing_bridge_col/);
  assert.match(syntheticBad[1].message, /unselected_jsonb_col/);
});

test("Cat36.2: guardNativeCrmIdChurn and pullNativeCrmDeals block same-row-count UUID replacement before DB overwrite", async () => {
  const existingHeaders = ["System ID (Do Not Edit)", "Client", "Job", "Value", "Start", "End", "Status"];
  const existingGrid = [existingHeaders];
  const incomingSameCountChurn = [];
  for (let i = 1; i <= 12; i++) {
    existingGrid.push([`old-uuid-${i}`, `Client ${i}`, `Project ${i}`, 5000, "2026-12-01", "2027-03-31", "80%"]);
    incomingSameCountChurn.push([`new-uuid-${i}`, `Client ${i}`, `Project ${i}`, 5000, "2026-12-01", "2027-03-31", "80%"]);
  }

  // Direct unit check: 12 -> 12 with 100% ID churn must block
  const churnBlocked = guardNativeCrmIdChurn({
    existingGrid,
    headers: existingHeaders,
    incomingRows: incomingSameCountChurn,
    idColIdx: 0,
    crmTool: "HubSpot",
  });
  assert.equal(churnBlocked.allowed, false);
  assert.equal(churnBlocked.churnDetected, true);
  assert.match(churnBlocked.reason, /ID-Churn Circuit Breaker/i);

  // Normal partial turnover (2 of 12 replaced = 16.7% churn) must pass
  const partialRows = existingGrid.slice(1).map((r) => [...r]);
  partialRows[0][0] = "new-uuid-a";
  partialRows[1][0] = "new-uuid-b";
  const churnAllowed = guardNativeCrmIdChurn({
    existingGrid,
    headers: existingHeaders,
    incomingRows: partialRows,
    idColIdx: 0,
    crmTool: "HubSpot",
  });
  assert.equal(churnAllowed.allowed, true);
  assert.equal(churnAllowed.churnDetected, false);

  // Explicit one-time admin override must allow migration
  const churnOverridden = guardNativeCrmIdChurn({
    existingGrid,
    headers: existingHeaders,
    incomingRows: incomingSameCountChurn,
    idColIdx: 0,
    crmTool: "HubSpot",
    overrideAllowed: true,
  });
  assert.equal(churnOverridden.allowed, true);
  assert.equal(churnOverridden.overrideUsed, true);

  // End-to-end pullNativeCrmDeals against strict offline harness (HubSpot 6 -> 6 UUID swap)
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.tenant_key_info[0].crm_tool = "HubSpot";
  const kiGrid = Array.from({ length: 45 }, () => Array(25).fill(""));
  kiGrid[7][16] = "HubSpot"; // Q8
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      master_key_info_grid: kiGrid,
      data_chg_alert_grid: [],
      crm_google_bridge_grid: [],
      crm_excel_bridge_grid: [],
    },
  ];
  const hsHeaders = ["Opportunity ID", "Client", "Job", "Value", "Expected close", "Pipeline", "Stage"];
  const preGrid = [
    hsHeaders,
    ...Array.from({ length: 6 }, (_, idx) => [
      `hs-orig-${idx + 1}`,
      `Acme ${idx + 1}`,
      `Scope ${idx + 1}`,
      10000,
      "2027-01-15",
      "Default",
      "Proposal (80%)",
    ]),
  ];
  f.tables.crm_deals_raw = preGrid.slice(1).map((r, idx) => ({
    id: makeSyntheticUuid(9601 + idx),
    client_id: f.clientId,
    client_name: f.clientName,
    external_id: r[0],
    deal_name: r[2],
    company_name: r[1],
    project_code: r[0],
    revenue: 10000,
    sheet_row_num: idx + 2,
    sort_order: idx + 2,
    raw_row: r,
  }));

  const harness = makeStrictHarness(f);
  const ctx = {
    clientId: f.clientId,
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    clientMode: "supabase",
    phase9CalcMode: "pure_relational",
    connectorPullMode: "native",
    stage1ReadMode: "pure_entity",
    gridStorageRetired: true,
  };

  const mockHubSpotFetch = async () => {
    const bodyStr = JSON.stringify({
      results: Array.from({ length: 6 }, (_, idx) => ({
        id: `hs-brand-new-${idx + 1}`,
        properties: {
          dealname: `Scope ${idx + 1}`,
          amount: "10000",
          closedate: "2027-01-15",
          dealstage: "Proposal (80%)",
          pipeline: "Default",
        },
      })),
    });
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      text: async () => bodyStr,
      json: async () => JSON.parse(bodyStr),
    };
  };

  const res = await pullNativeCrmDeals(ctx, {
    tokenOverride: { accessToken: "fake-hs-token" },
    fetchImpl: mockHubSpotFetch,
    persistToDb: true,
    skipComparisonRecompute: true,
    existingGridOverride: preGrid,
  });

  assert.equal(res.success, false);
  assert.equal(res.blocked, true);
  assert.equal(res.idChurnBlocked, true);
  assert.match(String(res.lastError || ""), /ID-Churn Circuit Breaker/i);

  const { data: savedDeals } = await harness.supabase
    .from("crm_deals_raw")
    .select("external_id")
    .eq("client_id", f.clientId);
  assert.deepEqual(
    (savedDeals || []).map((d) => d.external_id).sort(),
    ["hs-orig-1", "hs-orig-2", "hs-orig-3", "hs-orig-4", "hs-orig-5", "hs-orig-6"]
  );
});

test("Cat36.3: pre-commit content-duplicate and automated spike circuit breakers protect Pure CRM & Grid CRM writes", async () => {
  const preDeals = Array.from({ length: 6 }, (_, i) => ({
    id: makeSyntheticUuid(9620 + i),
    tab_type: "pipeline",
    customer_name: `Client ${i + 1}`,
    job_name: `Project ${i + 1}`,
    project_code: `ORIG-UUID-${i + 1}`,
    revenue: 4000 + i * 100,
    start_date: "2027-01-01",
    end_date: "2027-03-31",
    is_job_costing: false,
  }));
  const preSnap = snapshotEntityJobsForCrmBreaker(preDeals, "pipeline");

  // 1) >= 3 content duplicates carrying new UUIDs -> trip
  const postDupSnap = snapshotEntityJobsForCrmBreaker(
    [
      ...preDeals,
      ...preDeals.slice(0, 3).map((d, idx) => ({
        ...d,
        id: makeSyntheticUuid(9640 + idx),
        project_code: `FRESH-UUID-${idx + 1}`,
      })),
    ],
    "pipeline"
  );
  const dupTrip = evaluateCrmPreCommitDuplicateAndSpikeGuard({
    prePipeline: preSnap,
    postPipeline: postDupSnap,
    isAutomated: true,
    allowOverride: false,
    clientName: "ANRPR",
  });
  assert.equal(dupTrip.tripped, true);
  assert.equal(dupTrip.kind, "content_duplicate");
  assert.equal(dupTrip.conflictingCount, 3);

  // 2) Legitimate single repeat booking (1 conflicting deal out of 2 new deals) must NOT false-trip
  const postSingleRepeat = snapshotEntityJobsForCrmBreaker(
    [
      ...preDeals,
      { ...preDeals[0], id: makeSyntheticUuid(9651), project_code: "REPEAT-UUID-1" },
      {
        id: makeSyntheticUuid(9652),
        tab_type: "pipeline",
        customer_name: "Brand New Co",
        job_name: "Distinct Work",
        project_code: "NEW-UUID-2",
        revenue: 9900,
        start_date: "2027-02-01",
        end_date: "2027-05-31",
        is_job_costing: false,
      },
    ],
    "pipeline"
  );
  assert.equal(
    evaluateCrmPreCommitDuplicateAndSpikeGuard({
      prePipeline: preSnap,
      postPipeline: postSingleRepeat,
      isAutomated: true,
    }).tripped,
    false
  );

  // 3) Same-code Pipeline -> Confirmed promotion must NOT trip Confirmed spike breaker
  const baseConfirmed = Array.from({ length: 4 }, (_, i) => ({
    id: makeSyntheticUuid(9660 + i),
    tab_type: "confirmed",
    customer_name: `Conf Client ${i + 1}`,
    job_name: `Conf Job ${i + 1}`,
    project_code: `CONF-${i + 1}`,
    revenue: 3000,
    start_date: "2026-11-01",
    end_date: "2026-12-31",
  }));
  const largePipeBaseline = Array.from({ length: 18 }, (_, i) => ({
    id: makeSyntheticUuid(9670 + i),
    tab_type: "pipeline",
    customer_name: `Pipe Client ${i + 1}`,
    job_name: `Pipe Job ${i + 1}`,
    project_code: `PROMOTE-${i + 1}`,
    revenue: 2500,
    start_date: "2027-01-01",
    end_date: "2027-02-28",
  }));
  const promotedToConf = largePipeBaseline.map((d, i) => ({
    ...d,
    id: makeSyntheticUuid(9690 + i),
    tab_type: "confirmed",
  }));
  assert.equal(
    evaluateCrmPreCommitDuplicateAndSpikeGuard({
      preConfirmed: snapshotEntityJobsForCrmBreaker(baseConfirmed, "confirmed"),
      postConfirmed: snapshotEntityJobsForCrmBreaker([...baseConfirmed, ...promotedToConf], "confirmed"),
      prePipeline: snapshotEntityJobsForCrmBreaker(largePipeBaseline, "pipeline"),
      postPipeline: [],
      isAutomated: true,
    }).tripped,
    false
  );

  // 4) Automated creation spike (> max(15, 25% of baseline)) trips automated runs, allowed on manual or override
  const spikeNewDeals = Array.from({ length: 16 }, (_, i) => ({
    id: makeSyntheticUuid(9710 + i),
    tab_type: "pipeline",
    customer_name: `Spike Client ${i + 1}`,
    job_name: `Spike Job ${i + 1}`,
    project_code: `SPIKE-${i + 1}`,
    revenue: 1500 + i * 50,
    start_date: "2027-03-01",
    end_date: "2027-04-30",
  }));
  const spikeGuard = evaluateCrmPreCommitDuplicateAndSpikeGuard({
    prePipeline: preSnap,
    postPipeline: snapshotEntityJobsForCrmBreaker([...preDeals, ...spikeNewDeals], "pipeline"),
    isAutomated: true,
    allowOverride: false,
    clientName: "ANRPR",
  });
  assert.equal(spikeGuard.tripped, true);
  assert.equal(spikeGuard.kind, "creation_spike");

  // Grid snapshot parity check
  const gridSnap = snapshotGridJobsForCrmBreaker(
    [
      ["Client", "Job name", "Project code", "Revenue (Proj total / Ongoing pm) - excl VAT", "Date job will start", "Date job will end"],
      ["Client 1", "Project 1", "ORIG-UUID-1", "£4,000.00", "01/01/2027", "31/03/2027"],
    ],
    "pipeline"
  );
  assert.equal(gridSnap.length, 1);
  assert.equal(
    buildJobContentSignature(gridSnap[0]),
    buildJobContentSignature(preSnap[0]),
    "Grid and entity content signatures must canonicalize currency and date formats identically"
  );

  // 5) End-to-end Stage 3 runPureCrmSequenceDirect aborts pre-commit (repo.commit never called!) on 3 duplicate UUID inserts
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.clients[0].stage3_automator_mode = "pure_entity";
  f.tables.tenant_key_info[0].crm_tool = "HubSpot";
  const kiGrid = Array.from({ length: 45 }, () => Array(26).fill(""));
  kiGrid[1][1] = "2026-04-01";
  kiGrid[7][1] = "Cash";
  kiGrid[8][1] = 0.2;
  kiGrid[10][3] = "Standard";
  kiGrid[11][3] = 800;
  kiGrid[12][3] = 400;
  kiGrid[14][3] = "Dates";
  kiGrid[17][5] = "Raw date rounding";
  kiGrid[7][16] = "HubSpot";
  kiGrid[8][16] = "PipeAndConf";
  kiGrid[27][23] = f.clientSheetId;

  const dcaGrid = Array.from({ length: 120 }, () => Array(70).fill(""));
  dcaGrid[1][2] = "Pipeline";
  dcaGrid[49][1] = "50-50";
  dcaGrid[50][1] = 28;
  dcaGrid[51][1] = 30;
  dcaGrid[54][1] = "All";
  dcaGrid[55][1] = "All";
  dcaGrid[58][0] = "Missing job?"; dcaGrid[58][1] = "Include";
  dcaGrid[59][0] = "Client mismatch?"; dcaGrid[59][1] = "Include";
  dcaGrid[60][0] = "Job name mismatch?"; dcaGrid[60][1] = "Include";
  dcaGrid[61][0] = "Revenue mismatch?"; dcaGrid[61][1] = "Include";
  dcaGrid[62][0] = "Start date mismatch?"; dcaGrid[62][1] = "Include";
  dcaGrid[63][0] = "End date mismatch?"; dcaGrid[63][1] = "Include";
  dcaGrid[64][0] = "% likel. mismatch"; dcaGrid[64][1] = "Include";
  dcaGrid[71][0] = "Missing job?"; dcaGrid[71][1] = "Include";
  dcaGrid[72][0] = "Client mismatch?"; dcaGrid[72][1] = "Include";
  dcaGrid[73][0] = "Job name mismatch?"; dcaGrid[73][1] = "Include";
  dcaGrid[74][0] = "Revenue mismatch?"; dcaGrid[74][1] = "Include";
  dcaGrid[75][0] = "Start date mismatch?"; dcaGrid[75][1] = "Include";
  dcaGrid[76][0] = "End date mismatch?"; dcaGrid[76][1] = "Include";
  dcaGrid[77][0] = "% likel. mismatch"; dcaGrid[77][1] = "Include";
  dcaGrid[81][1] = "No";

  const crmRawHeaders = [
    "Client", "Job name", "Project code", "Revenue", "Direct costs",
    "Start date", "End date", "% likel.", "Status", "Project / retainer",
    "Lead src", "Date added", "Prod. line", "VAT?", "Extra",
  ];
  const crmList = Array.from({ length: 5 }, () => new Array(145).fill(""));
  crmList[1][0] = "Other";
  crmList[1][3] = "Actual";
  crmList[1][5] = "Actual";
  crmList[1][6] = "Actual";
  crmList[1][7] = "Actual";
  crmList[1][9] = "From CRM";
  crmList[1][10] = "Actual";
  crmList[1][12] = "Actual";
  crmList[1][79] = "Start date";
  crmList[1][107] = "Likelihood 100%";
  crmList[1][109] = "Won";
  crmList[1][111] = "Or";
  crmList[1][132] = "And";
  crmRawHeaders.forEach((h, i) => {
    crmList[1][27 + i] = h;
    crmList[2][i] = h;
    crmList[2][78 + i] = h;
    crmList[2][103 + i] = h;
    crmList[2][124 + i] = h;
  });

  const crmComp = Array.from({ length: 6 }, () => new Array(215).fill(""));
  crmComp[1][0] = "All";
  crmComp[1][1] = "Pipeline";
  crmComp[1][4] = true;
  crmComp[3][0] = "Dashboard compare";
  crmComp[3][59] = "Dashboard compare";
  crmComp[3][61] = "Actions required";
  crmComp[3][149] = "CRM compare";
  crmComp[3][168] = "CRM compare";
  crmComp[3][170] = "Actions required 2";
  crmRawHeaders.forEach((h, i) => {
    if (i < 13) crmComp[4][i] = h;
    crmComp[4][23 + i] = h;
  });
  ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Copied to confirmed tab?", "Date originally added to pipeline", "Lead src", "Project / retainer", "VAT?"].forEach((h, i) => {
    crmComp[4][116 + i] = h;
    crmComp[4][135 + i] = h;
  });
  ["Project code", "Client", "Job name", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Project / retainer", "VAT?"].forEach((h, i) => {
    crmComp[4][40 + i] = h;
  });
  ["Project code", "Client", "Job name", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Status", "Project / retainer"].forEach((h, i) => {
    crmComp[4][150 + i] = h;
  });
  ["Missing job?", "Client mismatch?", "Job name mismatch?", "Revenue mismatch?", "Direct costs mismatch?", "Start date mismatch?", "End date mismatch?", "% likel. mismatch"].forEach((h, i) => {
    crmComp[4][50 + i] = h;
    crmComp[4][160 + i] = h;
  });
  crmComp[4][59] = "Update?";
  ["Client", "Job name", "Project code", "Date originally added to pipeline", "Lead src", "Revenue", "Direct costs", "VAT?", "Project / retainer", "Prod. line", "Start date", "End date", "% likel.", "Copied to confirmed tab?"].forEach((h, idx) => {
    const colMap = [61, 62, 63, 64, 65, 93, 94, 95, 96, 97, 98, 99, 100, 101];
    crmComp[4][colMap[idx]] = h;
  });
  crmComp[4][168] = "Push?";
  ["Client", "Job name", "Project code", "Date originally added to pipeline", "Lead src", "Revenue", "Direct costs", "VAT?", "Project / retainer", "Prod. line", "Start date", "End date", "% likel.", "Copied to confirmed tab?"].forEach((h, idx) => {
    const colMap = [170, 171, 172, 173, 174, 202, 203, 204, 205, 206, 207, 208, 209, 210];
    crmComp[4][colMap[idx]] = h;
  });

  f.tables.crm_deals_raw = [0, 1, 2].map((i) => ({
    id: makeSyntheticUuid(9750 + i),
    client_id: f.clientId,
    client_name: f.clientName,
    external_id: `DUP-UUID-${i + 1}`,
    deal_name: `Retainer ${i + 1}`,
    company_name: `Dup Client ${i + 1}`,
    project_code: `DUP-UUID-${i + 1}`,
    revenue: 6000 + i * 100,
    direct_costs: 0,
    start_date: "2026-12-01",
    end_date: "2027-03-31",
    likelihood: 0.75,
    status: "Open",
    deal_type: "Project",
    lead_source: "Inbound",
    date_added: "2026-11-15",
    product_line: "",
    sheet_row_num: i + 2,
    sort_order: i + 2,
    raw_row: [`Dup Client ${i + 1}`, `Retainer ${i + 1}`, `DUP-UUID-${i + 1}`, 6000 + i * 100, 0, "2026-12-01", "2027-03-31", 0.75, "Open", "Project", "Inbound", "2026-11-15", "", "No", ""],
  }));
  f.tables.pulse_jobs = [0, 1, 2].map((i) => ({
    id: makeSyntheticUuid(9760 + i),
    client_id: f.clientId,
    client_name: f.clientName,
    tab_type: "pipeline",
    sort_order: i + 3,
    sheet_row_num: i + 3,
    sheet_child_row_count: 0,
    customer_name: `Dup Client ${i + 1}`,
    job_name: `Retainer ${i + 1}`,
    project_code: `EXISTING-UUID-${i + 1}`,
    revenue: 6000 + i * 100,
    job_type: "Project",
    start_date: "2026-12-01",
    end_date: "2027-03-31",
    likelihood_pct: 0.75,
  }));
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.clients[0].metadata = {
    ...(f.tables.clients[0].metadata || {}),
    stage1_read_mode: "pure_entity",
    stage2_write_mode: "pure_entity",
    stage3_automator_mode: "pure_entity",
    sheet_bridge_mode: "off",
  };
  f.tables.tenant_key_info[0] = extractTypedKeyInfoFromGrids({
    clientId: f.clientId,
    clientName: f.clientName,
    normalizedKey: f.tables.tenant_key_info[0].normalized_key,
    masterKeyInfoGrid: kiGrid,
    dataChgAlertGrid: dcaGrid,
    existingTenantKeyInfo: f.tables.tenant_key_info[0],
  });
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      crm_raw_headers: crmRawHeaders,
      crm_list_config: { headerRows: crmList.slice(0, 3) },
      crm_comp_controls: { headerRows: crmComp.slice(0, 5) },
      script_properties: {},
    },
  ];
  const harness = makeStrictHarness(f);
  const ctx = {
    clientId: f.clientId,
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    clientMode: "supabase",
    phase9CalcMode: "pure_relational",
    stage3AutomatorMode: "pure_entity",
  };
  const realRepo = await loadPureAutomatorRepo(ctx, {
    includeConfirmed: true,
    includePipeline: true,
    includeOutgoings: false,
    includeMasterTables: ["crmDeals"],
  });
  let commitCalled = false;
  const wrappedRepo = {
    ...realRepo,
    commit: async (...args) => {
      commitCalled = true;
      return realRepo.commit(...args);
    },
  };
  const crmRes = await runPureCrmSequenceDirect(ctx, {
    dryRun: false,
    skipPull: true,
    userEmail: "System (Scheduled Sweep)",
    repoOverride: wrappedRepo,
  });
  assert.equal(crmRes.success, false);
  assert.equal(crmRes.hadError, true);
  assert.equal(crmRes.circuitBreakerTripped, true);
  assert.equal(commitCalled, false, "repo.commit must NOT execute after content-duplicate breaker trips");

  const { data: breakerCfg } = await harness.supabase
    .from("system_config")
    .select("value")
    .eq("key", "system_circuit_breaker_telemetry")
    .maybeSingle();
  assert.ok(
    Array.isArray(breakerCfg?.value?.recentTrips) &&
      breakerCfg.value.recentTrips.some((t) => t.clientName === f.clientName && /Content-Duplicate/i.test(t.reason))
  );
});

test("Cat36.4: masterSyncEngine preserves preflight on recomputeOnlyError, logs Failed status, and 3-strike auto-pauses cron only", async () => {
  const prevPf = { fingerprint: "drive:v42", lastCheckedAt: "2026-12-06T20:00:00Z" };

  // 1) Recompute-only error keeps fingerprint + pendingRecomputeRetry
  const recomputePf = resolvePostRunCrmPreflightState({
    crmSeqRes: {
      hadError: true,
      success: false,
      recomputeOnlyError: true,
      summary: "null value in column fy_months_by_index",
    },
    prevPreflight: prevPf,
    capturedState: { fingerprint: "drive:v43", lastCheckedAt: "2026-12-06T20:10:00Z" },
    nowIso: "2026-12-06T20:10:00Z",
  });
  assert.equal(recomputePf.fingerprint, "drive:v43");
  assert.equal(recomputePf.pendingRecomputeRetry, true);
  assert.equal(recomputePf.lastOutcome, "recompute_failed_pending_retry");

  // 2) Genuine pull/write error wipes fingerprint
  const pullErrPf = resolvePostRunCrmPreflightState({
    crmSeqRes: {
      hadError: true,
      success: false,
      recomputeOnlyError: false,
      summary: "Error: CRM Download",
    },
    prevPreflight: prevPf,
    capturedState: null,
    nowIso: "2026-12-06T20:10:00Z",
  });
  assert.equal(pullErrPf.fingerprint, null);
  assert.equal(pullErrPf.pendingRecomputeRetry, false);

  // 3) 3-strike auto-pause and manual-run clear
  let flags = {};
  for (let strike = 1; strike <= 2; strike++) {
    const t = applySequenceErrorTrackingToScheduleFlags({
      prevFlags: flags,
      isAutomated: true,
      outcomesBySeq: { crm: { hadError: true, errorSummary: `Err ${strike}` } },
      nowIso: `2026-12-06T20:${strike}0:00Z`,
    });
    flags = { ...flags, ...t };
    assert.equal(flags.consecutive_sync_errors.crm, strike);
    assert.equal(Boolean(flags.auto_paused_seqs.crm), false);
  }
  const strike3 = applySequenceErrorTrackingToScheduleFlags({
    prevFlags: flags,
    isAutomated: true,
    outcomesBySeq: { crm: { hadError: true, errorSummary: "Err 3" } },
    nowIso: "2026-12-06T20:30:00Z",
  });
  flags = { ...flags, ...strike3 };
  assert.equal(strike3.newlyPausedSeqs.includes("crm"), true);
  assert.equal(flags.auto_paused_seqs.crm.consecutiveErrors, 3);

  // Clean manual run resets counter & lifts auto-pause
  const manualReset = applySequenceErrorTrackingToScheduleFlags({
    prevFlags: flags,
    isAutomated: false,
    outcomesBySeq: { crm: { hadError: false } },
    nowIso: "2026-12-06T21:00:00Z",
  });
  assert.equal(manualReset.consecutive_sync_errors.crm, 0);
  assert.equal(Boolean(manualReset.auto_paused_seqs.crm), false);

  // 4) runNativeMasterSync records status = "Failed" in pulse_execution_logs when CRM errors
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.clients[0].sync_orchestrator_mode = "native";
  f.tables.tenant_key_info[0].crm_tool = "HubSpot"; // No token -> CRM download errors
  const kiGrid = Array.from({ length: 45 }, () => Array(25).fill(""));
  kiGrid[7][16] = "HubSpot";
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      master_key_info_grid: kiGrid,
      data_chg_alert_grid: Array.from({ length: 20 }, () => Array(70).fill("")),
    },
  ];
  f.tables.sync_schedules = [
    {
      id: makeSyntheticUuid(9790),
      client_name: f.clientName,
      automation_enabled: true,
      crm_freq: "10 mins",
      flags: { crm_preflight: { fingerprint: "hs:123" } },
    },
  ];
  const harness = makeStrictHarness(f);
  await runNativeMasterSync({
    clientName: f.clientName,
    syncType: "crm",
    types: ["crm"],
    userEmail: "System (Scheduled Sweep)",
  });

  const { data: logs } = await harness.supabase
    .from("pulse_execution_logs")
    .select("status, summary")
    .eq("client_id", f.clientId);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].status, "Failed");
  const { data: updatedSched } = await harness.supabase
    .from("sync_schedules")
    .select("flags")
    .eq("client_name", f.clientName)
    .maybeSingle();
  assert.equal(updatedSched?.flags?.consecutive_sync_errors?.crm, 1);
});

test("Cat36.5: Watchdog detects multi-UUID duplicates, 24h CRM bursts, auto-paused schedules, and 'with errors' summaries", async () => {
  // 1) 'CRM Updates with errors' phrasing attribution
  assert.deepEqual(
    extractExecLogSubsystems_("runAgencyAutomator (Invoice, CRM)", "INVOICES: No changes required. | CRM: CRM Updates with errors"),
    ["crm_pull"]
  );
  assert.equal(
    isExecFailureRecoveredBySubsequentRuns_(
      {
        client_name: "ANRPR",
        function_name: "runAgencyAutomator (CRM)",
        status: "Completed",
        summary: "CRM: CRM Updates with errors",
        executed_at: "2026-12-07T02:00:00Z",
      },
      [
        {
          client_name: "ANRPR",
          function_name: "runAgencyAutomator (CRM)",
          status: "Completed",
          summary: "CRM: CRM Updates with errors",
          executed_at: "2026-12-07T02:00:00Z",
        },
      ]
    ),
    false
  );

  // 2) Duplicate jobs + 24h burst detector
  const nowMs = Date.parse("2026-12-07T08:00:00Z");
  const jobs = [
    ...Array.from({ length: 4 }, (_, i) => ({
      id: makeSyntheticUuid(9800 + i),
      tab_type: "confirmed",
      customer_name: "Client Old",
      job_name: `Old Job ${i}`,
      project_code: `OLD-${i}`,
      revenue: 5000 + i * 200,
      start_date: "2026-09-01",
      end_date: "2026-10-31",
      created_at: "2026-10-01T10:00:00Z",
    })),
    // 3x duplicate copies of the exact same job with 3 distinct UUIDs
    ...Array.from({ length: 3 }, (_, i) => ({
      id: makeSyntheticUuid(9810 + i),
      tab_type: "pipeline",
      customer_name: "Twin Brand",
      job_name: "Campaign Q1",
      project_code: `TWIN-UUID-${i + 1}`,
      revenue: 12000,
      start_date: "2027-01-01",
      end_date: "2027-03-31",
      created_at: "2026-12-07T01:00:00Z",
      extra_fields: { _addedMeta: { source: "crm" } },
    })),
    // Plus 13 more recent CRM jobs (total 16 recent CRM deals vs 4 pre-existing)
    ...Array.from({ length: 13 }, (_, i) => ({
      id: makeSyntheticUuid(9820 + i),
      tab_type: "pipeline",
      customer_name: `Burst Client ${i}`,
      job_name: `Burst Work ${i}`,
      project_code: `BURST-${i}`,
      revenue: 2000 + i * 50,
      start_date: "2027-02-01",
      end_date: "2027-04-30",
      created_at: "2026-12-07T02:00:00Z",
      extra_fields: { _addedMeta: { source: "crm" } },
    })),
  ];

  const anomaly = detectClientDuplicateJobsAndCrmBurst({ clientName: "ANRPR", jobs, nowMs });
  assert.equal(anomaly.hasDuplicates, true);
  assert.equal(anomaly.duplicateGroupsCount, 1);
  assert.equal(anomaly.maxDuplicateCopies, 3);
  assert.equal(anomaly.hasCrmBurst, true);
  assert.equal(anomaly.recentCrmDealCount, 16);

  // 3) getSystemHealthSummary emits critical alerts for auto_paused_seqs & duplicateJobClients
  const f = buildPureRelationalPhase9TenantFixture();
  f.clients = undefined;
  f.tables.clients[0].client_name = "Live Agency";
  f.tables.clients[0].status = "live";
  f.tables.clients[0].metadata = { pulseLive: true, sheet_bridge_mode: "off" };
  f.tables.sync_schedules = [
    {
      id: makeSyntheticUuid(9850),
      client_name: "Live Agency",
      automation_enabled: true,
      crm_freq: "10 mins",
      flags: {
        auto_paused_seqs: {
          crm: { consecutiveErrors: 3, lastError: "fy_months_by_index NOT NULL" },
        },
      },
    },
  ];
  f.tables.system_config = [
    ...(f.tables.system_config || []),
    {
      key: "system_integrity_telemetry",
      value: {
        checkedAt: new Date().toISOString(),
        duplicateJobClients: [{ clientName: "Live Agency", duplicateGroupsCount: 2, maxDuplicateCopies: 4, samples: ["Acme — Build [pipeline] (4 UUID codes)"] }],
        crmBurstClients: [],
      },
    },
  ];
  makeStrictHarness(f);
  const summary = await getSystemHealthSummary({ bypassCache: true });
  const syncIss = summary.issues.find((i) => i.id === "master_sync_failures");
  assert.ok(syncIss && syncIss.severity === "critical" && syncIss.immediateEmail === true);
  assert.match(syncIss.detail, /Auto-paused after repeated failures/i);
  const dupIss = summary.issues.find((i) => i.id === "crm_duplicate_or_burst_anomaly");
  assert.ok(dupIss && dupIss.severity === "critical" && dupIss.immediateEmail === true);
  assert.match(dupIss.detail, /Live Agency/);
});
