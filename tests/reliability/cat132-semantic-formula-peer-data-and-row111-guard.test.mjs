import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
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
const { resolveSupabaseSheetContext, invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { extractTypedKeyInfoFromGrids, invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const {
  buildJobSemanticPeerData,
  evaluateJobSemanticFormulasInMemory,
} = await import("../../services/sheetBridge/sheetBridgeFormulaCompiler.js");
const { loadPureAutomatorRepo } = await import("../../services/automators/relationalAutomatorRepo.js");
const {
  loadPureRelationalInputs,
  runPureRelationalCalculation,
} = await import("../../services/calcEngine/pureRelationalCalcEngine.js");

test("Cat132.1: chained @{job_ref.<id>.start_date} formulas evaluate cleanly when buildJobSemanticPeerData is supplied", () => {
  const decJob = {
    id: makeSyntheticUuid(13201),
    tab_type: "confirmed",
    sheet_row_num: 128,
    customer_name: "Shopify",
    job_name: "Dec 26 sales commission",
    revenue: 500,
    start_date: "1-Dec-26",
    end_date: "31-Dec-26",
    raw_scalars: {},
    semantic_formulas: {},
  };
  const janJob = {
    id: makeSyntheticUuid(13202),
    tab_type: "confirmed",
    sheet_row_num: 129,
    customer_name: "Shopify",
    job_name: "Jan 27 sales commission",
    revenue: 500,
    start_date: "1-Jan-27",
    end_date: "31-Jan-27",
    raw_scalars: {},
    semantic_formulas: {
      start_date: `=eomonth(@{job_ref.${decJob.id}.start_date},0)+1`,
      end_date: "=eomonth(@{job.start_date},0)",
    },
  };
  const febJob = {
    id: makeSyntheticUuid(13203),
    tab_type: "confirmed",
    sheet_row_num: 130,
    customer_name: "Shopify",
    job_name: "Feb 27 sales commission",
    revenue: 500,
    start_date: "",
    end_date: "",
    raw_scalars: {},
    semantic_formulas: {
      start_date: `=eomonth(@{job_ref.${janJob.id}.start_date},0)+1`,
      end_date: "=eomonth(@{job.start_date},0)",
    },
  };

  const peerData = buildJobSemanticPeerData({ jobs: [decJob, janJob, febJob] });

  const resJan = evaluateJobSemanticFormulasInMemory({ job: janJob, peerData });
  assert.equal(resJan.errors.length, 0);
  assert.equal(resJan.job.start_date, "1-Jan-27");
  assert.equal(resJan.job.end_date, "31-Jan-27");
  peerData.jobsById.set(janJob.id, resJan.job);

  const resFeb = evaluateJobSemanticFormulasInMemory({ job: febJob, peerData });
  assert.equal(resFeb.errors.length, 0);
  assert.equal(resFeb.job.start_date, "1-Feb-27");
  assert.equal(resFeb.job.end_date, "28-Feb-27");
});

test("Cat132.2: missing peerData throws MISSING_PEER_DATA and preserves stored scalars instead of substituting 0", () => {
  const peerJobId = makeSyntheticUuid(13211);
  const peerPeriodId = makeSyntheticUuid(13212);
  const peerInvId = makeSyntheticUuid(13213);
  const peerExpId = makeSyntheticUuid(13214);

  const jobWithRef = {
    id: makeSyntheticUuid(13215),
    tab_type: "confirmed",
    customer_name: "Shopify",
    job_name: "Jan 27 sales commission",
    revenue: 500,
    start_date: "1-Jan-27",
    end_date: "31-Jan-27",
    raw_scalars: {},
    semantic_formulas: {
      start_date: `=eomonth(@{job_ref.${peerJobId}.start_date},0)+1`,
      end_date: "=eomonth(@{job.start_date},0)",
    },
  };
  const resJob = evaluateJobSemanticFormulasInMemory({ job: jobWithRef });
  assert.equal(resJob.job.start_date, "1-Jan-27");
  assert.equal(resJob.job.end_date, "31-Jan-27");
  assert.equal(resJob.changedCount, 0);
  assert.ok(resJob.errors.some((e) => e.fieldName === "start_date" && e.error === "MISSING_PEER_DATA"));

  for (const [refType, refId] of [
    ["period_ref", peerPeriodId],
    ["inv_ref", peerInvId],
    ["exp_ref", peerExpId],
  ]) {
    const revJob = {
      id: makeSyntheticUuid(13216),
      tab_type: "confirmed",
      revenue: 1250,
      raw_scalars: {},
      semantic_formulas: {
        revenue: `=@{${refType}.${refId}.amount}+100`,
      },
    };
    const res = evaluateJobSemanticFormulasInMemory({ job: revJob });
    assert.equal(res.job.revenue, 1250, `${refType} without peerData must preserve stored revenue`);
    assert.equal(res.changedCount, 0);
    assert.ok(res.errors.some((e) => e.fieldName === "revenue" && e.error === "MISSING_PEER_DATA"));
  }
});

test("Cat132.3: loadPureAutomatorRepo + refreshOutgoingsRow111InMemory matches pure-relational calculation with zero Row 111 drop", async () => {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientYmLookupsCache();

  const fixture = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(13230),
    clientName: "Cat132 Row111 Tenant",
    clientSheetId: "sb-client-cat132",
    masterSheetId: "sb-master-cat132",
    reconSheetId: "sb-recon-cat132",
  });
  const tables = JSON.parse(JSON.stringify(fixture.tables));
  tables.clients = tables.clients.map((c) => ({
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

  // Populate full alertGrid/keyInfoGrid in tenant_key_info
  const alertGrid = Array.from({ length: 120 }, () => new Array(68).fill(""));
  alertGrid[1][2] = "Confirmed";
  const kiGrid = Array.from({ length: 30 }, () => new Array(26).fill(""));
  kiGrid[1][1] = "2025-04-01";
  const prevTki = tables.tenant_key_info[0];
  tables.tenant_key_info[0] = {
    ...extractTypedKeyInfoFromGrids({
      clientId: fixture.clientId,
      clientName: fixture.clientName,
      normalizedKey: prevTki.normalized_key,
      masterKeyInfoGrid: kiGrid,
      dataChgAlertGrid: alertGrid,
      existingTenantKeyInfo: prevTki,
    }),
  };

  // Add Making up CoS (Row 111 + Row 112 target = 0.5 / 50%)
  tables.pulse_outgoing_items.push(
    {
      id: makeSyntheticUuid(13231),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "making_up_cos",
      sort_order: 111,
      sheet_row_num: 111,
      name: "Making up CoS to 50%",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Next",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: true,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { "0": "Making up CoS to 50%", "1": "Yes", "2": "Curr", "3": "Next", "4": 1 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(13232),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "making_up_cos",
      sort_order: 112,
      sheet_row_num: 112,
      name: "0.5",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      is_hidden: false,
      is_system_row: true,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { "0": 0.5 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );

  // Add a base Jan-27 revenue job (so R111 > 0 after delivery salaries) plus a chained Dec-26 -> Jan-27 Confirmed job pair
  const baseJanJobId = makeSyntheticUuid(13235);
  const decJobId = makeSyntheticUuid(13233);
  const janJobId = makeSyntheticUuid(13234);
  tables.pulse_jobs.push(
    {
      id: baseJanJobId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      retainer_series_id: null,
      sort_order: 9,
      sheet_row_num: 9,
      sheet_child_row_count: 0,
      customer_name: "Base Client",
      job_name: "Jan 27 Base Work",
      project_code: "",
      date_confirmed: "",
      lead_source: "",
      uneven_split: "",
      revenue: 10000,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      product_line: "",
      start_date: "1-Jan-27",
      end_date: "31-Jan-27",
      likelihood_pct: null,
      copied_to_confirmed: "",
      is_job_costing: false,
      raw_scalars: { "0": "Base Client", "1": "Jan 27 Base Work", "32": 10000, "33": 0, "34": "Yes", "35": "Project", "37": 46388, "38": 46418 },
      custom_formulas: {},
      semantic_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: decJobId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      retainer_series_id: null,
      sort_order: 10,
      sheet_row_num: 10,
      sheet_child_row_count: 0,
      customer_name: "Shopify",
      job_name: "Dec 26 sales commission",
      project_code: "",
      date_confirmed: "",
      lead_source: "",
      uneven_split: "",
      revenue: 500,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: "No",
      job_type: "Project",
      product_line: "",
      start_date: "1-Dec-26",
      end_date: "31-Dec-26",
      likelihood_pct: null,
      copied_to_confirmed: "",
      is_job_costing: false,
      raw_scalars: { "0": "Shopify", "1": "Dec 26 sales commission", "32": 500, "33": 0, "34": "No", "35": "Project", "37": 46357, "38": 46387 },
      custom_formulas: {},
      semantic_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: janJobId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      retainer_series_id: null,
      sort_order: 11,
      sheet_row_num: 11,
      sheet_child_row_count: 0,
      customer_name: "Shopify",
      job_name: "Jan 27 sales commission",
      project_code: "",
      date_confirmed: "",
      lead_source: "",
      uneven_split: "",
      revenue: 500,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: "No",
      job_type: "Project",
      product_line: "",
      start_date: "1-Jan-27",
      end_date: "31-Jan-27",
      likelihood_pct: null,
      copied_to_confirmed: "",
      is_job_costing: false,
      raw_scalars: { "0": "Shopify", "1": "Jan 27 sales commission", "32": 500, "33": 0, "34": "No", "35": "Project", "37": 46388, "38": 46418 },
      custom_formulas: { "0:37": "=eomonth(AL10,0)+1", "0:38": "=eomonth(AL11,0)" },
      semantic_formulas: {
        start_date: `=eomonth(@{job_ref.${decJobId}.start_date},0)+1`,
        end_date: "=eomonth(@{job.start_date},0)",
      },
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );

  const harness = resetOfflineHarness({
    supabaseSeed: tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const inputs = await loadPureRelationalInputs(harness.supabase, fixture.clientId);
  const fullCalc = runPureRelationalCalculation(inputs, {});

  const repo = await loadPureAutomatorRepo(ctx, {
    includeConfirmed: true,
    includePipeline: true,
    includeOutgoings: true,
  });

  const loadedJanJob = repo.confirmedJobs.find((j) => j.id === janJobId);
  assert.equal(loadedJanJob?.start_date, "1-Jan-27");
  assert.equal(loadedJanJob?.end_date, "31-Jan-27");

  const refreshRes = await repo.refreshOutgoingsRow111InMemory();
  const months = fullCalc.fyCalendar.months;
  const janIdx = months.findIndex((m) => m.ym === "2027-01");
  assert.ok(janIdx >= 0);
  assert.equal(Number(fullCalc.outgoingsResult.R111[janIdx]) > 0, true, "Expected positive R111 for Jan 2027");

  for (let m = 0; m < months.length; m++) {
    const a = Number(fullCalc.outgoingsResult.R111[m]) || 0;
    const b = Number(refreshRes.calcRes.outgoingsResult.R111[m]) || 0;
    assert.ok(
      Math.abs(a - b) < 1e-6,
      `R111 mismatch at ${months[m].ym}: fullCalc=${a}, repoRefresh=${b}`
    );
  }
});

test("Cat132.4: PMA alert views recognize proactiveChecks conflictType 'intra_run' for Within-run oscillation badge", () => {
  const appRoot = process.cwd().endsWith("pulse-management-system")
    ? process.cwd()
    : path.join(process.cwd(), "pulse-management-system");

  for (const relPath of [
    "components/AlertSelectionView.jsx",
    "components/NonAdminAlertListView.jsx",
  ]) {
    const src = readModuleFamilySource(appRoot, relPath);
    assert.ok(
      src.includes('md.conflictType === "intra_run"'),
      `${relPath} must check md.conflictType === "intra_run" before rendering Within-run oscillation`
    );
  }
});
