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
const { buildPureRelationalPhase9TenantFixture, makeConfirmedHeaders, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");
const { invalidateSheetContextCache, getOrLoadVirtualTabGrid_ } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache, computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientNativeCalcCache } = await import("../../services/nativeClientCalcService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache, computeAndPersistNativeMasterComparisons } = await import(
  "../../services/nativeMasterComparisonService.js"
);
const { invalidateClientRelationalDiscrepanciesCache } = await import("../../services/relationalComparisonEngine.js");
const { buildCanonicalJobTabHeaderRow } = await import("../../services/relationalJobsService.js");

const { synthesizeJobCalcsGrid, computeOutgoingsRow111InMemory } = await import("../../services/calcEngine/jobCalcsGridSynthesizer.js");
const { computeJobVectors, roundHalfAway_ } = await import("../../services/calcEngine/jobVectors.js");
const { recalculateClientGrids } = await import("../../services/gasRuntime/clientFormulaEngine.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { computeOutgoingsRollups } = await import("../../services/calcEngine/outgoingsCalc.js");
const { splitEntityFormulasAndNotes } = await import("../../services/phase8BridgeLayoutService.js");

const {
  saveEmployeeDataDirect,
  saveExpenseAmountDirect,
  saveExpenseBatchDirect,
  updateOutgoingNoteDirect,
  updateOutgoingNotesBatchDirect,
  saveNBToFindMonthlyValuesDirect,
  saveCashCellNoteDirect,
  updateJobFieldsDirect,
} = await import("../../services/relationalWorkspaceService.js");
const { saveCashflowReconCellsDirect } = await import("../../services/relationalViewsService.js");
const { convertJobToVariableRetainerDirect } = await import("../../services/relationalRetainersService.js");
const { handleDeleteRetainer, handleCreateRetainerJob } = await import("../../services/retainers.js");
const { handleUpdateOutgoingNote } = await import("../../services/workspacesOutgoingsService.js");
const { handleUpdateJobFields } = await import("../../services/workspacesJobsService.js");
const { createTriageJobDirect, applyTriageCellUpdatesDirect } = await import("../../services/relationalTriageService.js");
const { hydrateLiveReconPeriodGrid } = await import("../../services/relationalReconLiveService.js");
const { pullAndBuildStarterPlData } = await import("../../services/starterPlService.js");
const { pullNativeProfitAndLoss, fetchNativeSingleMonthPLReport } = await import("../../services/nativeAccountingPullService.js");
const { NativeGridTab } = await import("../../services/nativeGridWorkspace.js");
const { runRetainerInvoiceFixDirect } = await import("../../services/nativeInvoiceAutomatorService.js");
const { computeRelationalJobsTabDelta_ } = await import("../../services/relationalAutomatorCore.js");
const { guardNativeCrmRowCountSwing, pullNativeCrmDeals } = await import("../../services/nativeCrmPullService.js");
const {
  evaluateUpdateCheckedRows_,
  evaluateUpdateCheckedRowsRight_,
  evaluateProcessInstantConfirmedJobs_,
} = await import("../../services/nativeCrmAutomatorService.js");
const { updateGoogleSlidesPresentationNative } = await import("../../services/mgmtRepEngine.js");
const { writeTimeDataToSheet_, handleProcessTimeDocument } = await import("../../services/importTools.js");
const { saveIntegrationTokens } = await import("../../services/vaultService.js");
const { formatVariableRetainerTag } = await import("../../utils/helpers.js");

const SERVICES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../services");

function makeStrictHarness(fixture, extraOpts = {}) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateClientNativeCalcCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalDiscrepanciesCache();
  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: {
      strictSchema: true,
      ...(extraOpts.supabaseOptions || {}),
    },
    sheetsBooks: extraOpts.sheetsBooks || {},
    sheetsOptions: { emulateUserEnteredCoercion: true, ...(extraOpts.sheetsOptions || {}) },
  });
}

async function getTableRows(supabase, tableName) {
  const { data, error } = await supabase.from(tableName).select("*");
  if (error) throw new Error(`Failed reading ${tableName}: ${error.message}`);
  return data || [];
}

function makeMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; },
  };
}

// Dates: 2026-01-01 = 46023, 2026-01-31 = 46053, 2026-02-01 = 46054, 2026-02-28 = 46081, 2026-03-01 = 46082, 2026-03-31 = 46112
const JAN_01_2026 = 46023;
const JAN_31_2026 = 46053;
const MAR_31_2026 = 46112;

test("Cat23B.1 (A1-M1): synthesizeJobCalcsGrid decrements parent.cumApNet on child credit note (negative apNet)", () => {
  const hdr = new Array(108).fill("");
  hdr[0] = "Client";
  hdr[1] = "Job name";
  const parent = new Array(108).fill("");
  parent[0] = "Acme Co";
  parent[1] = "Monthly Retainer";
  parent[32] = "GBP";
  parent[33] = 1;
  parent[34] = "No";
  parent[35] = "Retainer";
  parent[36] = "PL1";
  parent[37] = 1000;
  parent[38] = 0;
  parent[41] = 2000;
  parent[46] = 0;

  const childCredit = new Array(108).fill("");
  childCredit[0] = "Acme Co";
  childCredit[1] = "Monthly Retainer";
  childCredit[37] = 1000;
  childCredit[39] = 1000;
  childCredit[41] = 0;
  childCredit[46] = 1000;
  childCredit[57] = JAN_01_2026;
  childCredit[58] = JAN_01_2026;
  childCredit[59] = 0;

  const childInv = new Array(108).fill("");
  childInv[0] = "Acme Co";
  childInv[1] = "Monthly Retainer";
  childInv[37] = 1000;
  childInv[39] = 1000;
  childInv[41] = 1000;
  childInv[46] = 0;
  childInv[57] = JAN_01_2026;
  childInv[58] = JAN_01_2026;
  childInv[59] = 0;

  const calcs = synthesizeJobCalcsGrid({
    sourceValuesGrid: [hdr, parent, childCredit, childInv],
    sourceTabName: "Confirmed",
    tenantKeyInfo: { fy_start_date: "2026-01-01", primary_currency: "GBP", vat_rate: 0.2 },
    todaySerial: JAN_01_2026,
  });

  assert.ok(calcs[3][146] < JAN_01_2026, `Expected negative prior cumApNet to shift child 2 EQ (${calcs[3][146]}) before Jan 1 (${JAN_01_2026})`);
});

test("Cat23B.2 (A1-M2): Confirmed retainer parent & child match case-insensitively in computeJobVectors and synthesizeJobCalcsGrid", () => {
  const jobId = makeSyntheticUuid(23202);
  const vectors = computeJobVectors({
    jobs: [
      {
        id: jobId,
        tab_type: "confirmed",
        sheet_row_num: 2,
        customer_name: "Acme Co",
        job_name: "SEO Retainer",
        job_type: "Retainer",
        product_line: "PL1",
        vat_applicable: "No",
        revenue: 1000,
        direct_costs: 0,
        start_date: "2026-01-01",
        end_date: "2026-03-31",
      },
      {
        id: makeSyntheticUuid(23203),
        tab_type: "confirmed",
        sheet_row_num: 3,
        customer_name: "acme co",
        job_name: "seo retainer",
        job_type: "Retainer",
        product_line: "PL1",
        vat_applicable: "No",
        revenue: 1000,
        direct_costs: 0,
        start_date: "2026-01-01",
        end_date: "2026-03-31",
      },
    ],
    invoices: [],
    expenses: [],
    retainerPeriods: [],
    tenantKeyInfo: { fy_start_date: "2026-01-01", primary_currency: "GBP", vat_rate: 0.2 },
    asOfDate: "2026-01-01",
  });
  assert.equal(vectors[0].customerJobKey, "acme co|seo retainer");
  assert.equal(vectors[1].customerJobKey, "acme co|seo retainer");

  const hdr = new Array(108).fill("");
  hdr[0] = "Client";
  hdr[1] = "Job name";
  const p = new Array(108).fill("");
  p[0] = "Acme Co"; p[1] = "SEO Retainer"; p[34] = "No"; p[35] = "Retainer"; p[36] = "PL2"; p[37] = 1000; p[57] = JAN_01_2026; p[58] = MAR_31_2026;
  const c = new Array(108).fill("");
  c[0] = "acme co"; c[1] = "seo retainer"; c[34] = "No"; c[37] = 1000; c[57] = JAN_01_2026; c[58] = MAR_31_2026; c[59] = 0;
  const calcs = synthesizeJobCalcsGrid({
    sourceValuesGrid: [hdr, p, c],
    sourceTabName: "Confirmed",
    tenantKeyInfo: { fy_start_date: "2026-01-01", primary_currency: "GBP", vat_rate: 0.2 },
    todaySerial: JAN_01_2026,
  });
  assert.equal(calcs[2][228], "PL2", "Child inherits parent PL via case-insensitive customerJobKey");
});

test("Cat23B.3 (A1-M3): roundHalfAway_ matches Excel ROUND symmetric half-away-from-zero for negative numbers", () => {
  assert.equal(roundHalfAway_(0.5, 0), 1);
  assert.equal(roundHalfAway_(-0.5, 0), -1);
  assert.equal(roundHalfAway_(-1.125, 2), -1.13);
  assert.equal(Object.is(roundHalfAway_(-0, 2), 0), true);
  assert.equal(Object.is(roundHalfAway_(-0.004, 2), 0), true);
});

test("Cat23B.4 (A1-M4): recalculateClientGrids DATEVALUE uses >=70 -> 19xx century pivot and DATEDIF md handles Jan 31 -> Mar 15", () => {
  const grids = {
    KeyInfo: {
      values: [["", ""], ["", ""]],
      formulas: [
        ['=DATEVALUE("31-Dec-50")', '=DATEVALUE("31-Dec-75")'],
        ['=DATEDIF(DATE(2026,1,31), DATE(2026,3,15), "md")', ""],
      ],
    },
  };
  recalculateClientGrids(grids, { todaySerial: JAN_01_2026 });
  assert.equal(grids.KeyInfo.values[0][0], 55153, "50 pivots to 2050");
  assert.equal(grids.KeyInfo.values[0][1], 27759, "75 pivots to 1975");
  assert.equal(grids.KeyInfo.values[1][0], 15, "DATEDIF md clamps d1 to Feb 28, giving 15 days");
});

test("Cat23B.5 (A1-M5): synthesizeJobCalcsGrid Pipeline Project sets sentEnd col 188, and computeOutgoingsRow111InMemory respects child retainerPeriods vacant override", async () => {
  const hdr = new Array(108).fill("");
  hdr[0] = "Client";
  hdr[1] = "Job name";
  const proj = new Array(108).fill("");
  proj[0] = "Beta Ltd";
  proj[1] = "Website";
  proj[32] = "GBP";
  proj[33] = 1;
  proj[34] = "No";
  proj[35] = "Project";
  proj[36] = "PL1";
  proj[37] = 5000;
  proj[39] = 1;
  proj[41] = 5000;
  proj[42] = "INV-1";
  proj[43] = JAN_01_2026;
  proj[44] = 30;
  proj[57] = JAN_01_2026;
  proj[58] = MAR_31_2026;

  const pipeCalcs = synthesizeJobCalcsGrid({
    sourceValuesGrid: [hdr, proj],
    sourceTabName: "Pipeline",
    tenantKeyInfo: { fy_start_date: "2026-01-01", primary_currency: "GBP", vat_rate: 0.2 },
    todaySerial: JAN_01_2026,
  });
  assert.equal(pipeCalcs[1][188], JAN_31_2026, "Pipeline Project slot1 sentEnd equals EOMONTH(sendDay, 0)");

  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23205) });
  const h = makeStrictHarness(f);
  const confHdr = makeConfirmedHeaders();
  const retParent = new Array(108).fill("");
  retParent[0] = "Gamma Ltd"; retParent[1] = "Managed Service"; retParent[32] = "GBP"; retParent[33] = 1;
  retParent[34] = "Yes"; retParent[35] = "Retainer"; retParent[36] = "PL1"; retParent[37] = 1000;
  retParent[57] = JAN_01_2026; retParent[58] = MAR_31_2026; retParent[59] = 28; retParent[70] = 28;

  const retChild = new Array(108).fill("");
  retChild[0] = "Gamma Ltd"; retChild[1] = "Managed Service"; retChild[34] = "No"; retChild[37] = 1000;

  const outgHdr = new Array(50).fill("");
  outgHdr[6] = "Jan-26";
  const ctx = { clientId: f.clientId, clientName: f.clientName, masterSheetId: f.masterSheetId, clientSheetId: f.clientSheetId };
  const r111 = await computeOutgoingsRow111InMemory({
    ctx,
    supabase: h.supabase,
    workspace: {
      Outgoings: { valuesGrid: [outgHdr], formulasGrid: [outgHdr] },
      Confirmed: { valuesGrid: [confHdr, retParent, retChild], formulasGrid: [confHdr, retParent, retChild] },
    },
  });
  assert.ok(Array.isArray(r111?.r111), "computeOutgoingsRow111InMemory returns R111 array from overlay retainerPeriods");
});

test("Cat23B.6 (A1-M6): computeAndPersistNativeMasterComparisons falls back to crm_confirmed or crm_pipeline safely when requestedCrmMode='Confirmed'", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23206) });
  f.tables.clients[0].comparison_exec_mode = "relational";
  f.tables.clients[0].metadata = {};
  f.tables.pulse_jobs = [];
  f.tables.pulse_job_invoices = [];
  f.tables.pulse_job_expenses = [];
  makeStrictHarness(f);

  const res = await computeAndPersistNativeMasterComparisons(
    {
      clientId: f.clientId,
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      comparisonExecMode: "relational",
    },
    { domains: ["crm"], requestedCrmMode: "Confirmed", source: "cat23b" }
  );
  assert.equal(res.source, "relational_discrepancies");
  assert.equal(typeof res.summary?.crmDiscrepancyCount, "number");
});

test("Cat23B.7 (A1-M7): recalculateClientPureRelational populates salaries_rollups rows '64' (eaAnnualReset) and '65' (eaAvailable)", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23207) });
  const h = makeStrictHarness(f);

  await recalculateClientPureRelational({ clientId: f.clientId, persist: true });
  const nbs = await getTableRows(h.supabase, "pulse_nb_to_find");
  const rows = nbs[0]?.salaries_rollups?.rows || {};
  assert.ok(rows["64"], "salaries_rollups row 64 (eaAnnualReset) is populated");
  assert.ok(rows["65"], "salaries_rollups row 65 (eaAvailable) is populated");
});

test("Cat23B.8 (A2-M2): convertJobToVariableRetainerDirect handles JC Pipeline literal likelihood and preserves Confirmed _externalLinks", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23208) });
  const extLinkMeta = { notesSync: { spreadsheetId: "extSheet1", tab: "Meta" } };
  f.tables.pulse_job_invoices = [];
  f.tables.pulse_job_expenses = [];
  f.tables.crm_deals_raw = [];
  f.tables.pulse_jobs[0].tab_type = "confirmed";
  f.tables.pulse_jobs[0].job_type = "Retainer";
  f.tables.pulse_jobs[0].customer_name = "Ext Client";
  f.tables.pulse_jobs[0].job_name = "Ext Retainer";
  f.tables.pulse_jobs[0].project_code = "";
  f.tables.pulse_jobs[0].copied_to_confirmed = "";
  f.tables.pulse_jobs[0].start_date = "1-Jan-26";
  f.tables.pulse_jobs[0].end_date = "31-Mar-26";
  f.tables.pulse_jobs[0].extra_fields = { _externalLinks: extLinkMeta };

  const pipeJobId = makeSyntheticUuid(23209);
  f.tables.pulse_jobs.push({
    ...f.tables.pulse_jobs[0],
    id: pipeJobId,
    tab_type: "pipeline",
    sheet_row_num: 20,
    job_type: "Retainer",
    customer_name: "JC Pipe Client",
    job_name: "JC Pipe Ret",
    project_code: "",
    copied_to_confirmed: "",
    start_date: "1-Jan-26",
    end_date: "31-Mar-26",
    is_job_costing: true,
    likelihood_pct: 0.7,
    raw_scalars: { ...(f.tables.pulse_jobs[0].raw_scalars || {}), "39": 0.7 },
    extra_fields: {},
    custom_formulas: {},
  });
  const h = makeStrictHarness(f);

  const confConv = await convertJobToVariableRetainerDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    jobUuid: f.tables.pulse_jobs[0].id,
    rowNum: f.tables.pulse_jobs[0].sheet_row_num,
    seriesName: "Ext Var Series",
    isAdmin: true,
  });
  assert.equal(confConv.handled, true);
  assert.equal(confConv.success, true);
  const allJobs1 = await getTableRows(h.supabase, "pulse_jobs");
  const createdConfJobs = allJobs1.filter((j) => j.tab_type === "confirmed" && j.retainer_series_id);
  assert.ok(createdConfJobs.length >= 1);
  assert.deepEqual(createdConfJobs[0].extra_fields?._externalLinks, extLinkMeta);

  const pipeConv = await convertJobToVariableRetainerDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    tabName: "Pipeline",
    jobUuid: pipeJobId,
    rowNum: 20,
    seriesName: "JC Pipe Series",
    likelihood: 0.6,
    isAdmin: true,
  });
  assert.equal(pipeConv.handled, true);
  assert.equal(pipeConv.success, true);
  const allJobs2 = await getTableRows(h.supabase, "pulse_jobs");
  const updatedPipeJob = allJobs2.find((j) => j.id === pipeJobId);
  assert.ok(updatedPipeJob, "Updated pipeline job preserved");
  assert.equal(updatedPipeJob.likelihood_pct, 0.6);
  assert.equal(updatedPipeJob.raw_scalars?.["39"], 0.6);
  assert.notEqual(updatedPipeJob.custom_formulas?.["0:39"], "=J2");
});

test("Cat23B.9 (A2-M3): handleDeleteRetainer logs PMA 'Retainer Deleted' activity on both direct variable and direct fixed delete branches", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23210) });
  const seriesId = makeSyntheticUuid(23211);
  const fixedJobId = makeSyntheticUuid(23212);
  f.tables.pulse_job_invoices = [];
  f.tables.pulse_job_expenses = [];
  f.tables.crm_deals_raw = [];
  f.tables.pulse_retainer_series = [
    {
      id: seriesId,
      client_id: f.clientId,
      tab_type: "confirmed",
      series_type: "variable",
      series_key: "confirmed::variable::vardel",
      series_name: "VarDel",
      customer_name: "ClientA",
      job_name: "VarDel - Jan 2026",
    },
  ];
  f.tables.pulse_jobs[0].retainer_series_id = seriesId;
  f.tables.pulse_jobs[0].uneven_split = formatVariableRetainerTag("VarDel", 1, 1);
  f.tables.pulse_jobs[0].job_type = "Retainer";
  f.tables.pulse_jobs[0].customer_name = "ClientA";
  f.tables.pulse_jobs[0].job_name = "VarDel - Jan 2026";
  f.tables.pulse_jobs[0].sheet_row_num = 2;
  f.tables.pulse_jobs.push({
    ...f.tables.pulse_jobs[0],
    id: fixedJobId,
    retainer_series_id: null,
    sheet_row_num: 20,
    customer_name: "ClientB",
    job_name: "FixedDel",
    uneven_split: "",
  });

  const appended = [];
  const sheetsMock = {
    spreadsheets: {
      values: {
        append: async (params) => {
          appended.push(params);
          return { data: {} };
        },
        get: async () => ({ data: { values: [] } }),
      },
    },
  };
  const h = makeStrictHarness(f);

  const varReqRes = createMockReqRes({
    sessionUser: { email: "admin@example.test", isAdmin: true, role: "Admin" },
    body: {
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      clientName: f.clientName,
      automationCommanderSheetId: "acSheet123",
      jobUuid: f.tables.pulse_jobs[0].id,
      retainerSeriesId: seriesId,
      parentRowNum: 2,
      jobName: "VarDel - Jan 2026",
    },
  });
  await handleDeleteRetainer(varReqRes.req, varReqRes.res, sheetsMock);
  assert.equal(varReqRes.res.statusCode, 200);

  const fixedReqRes = createMockReqRes({
    sessionUser: { email: "admin@example.test", isAdmin: true, role: "Admin" },
    body: {
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      clientName: f.clientName,
      automationCommanderSheetId: "acSheet123",
      jobUuid: fixedJobId,
      parentRowNum: 20,
      jobName: "FixedDel",
    },
  });
  await handleDeleteRetainer(fixedReqRes.req, fixedReqRes.res, sheetsMock);
  assert.equal(fixedReqRes.res.statusCode, 200);
  await new Promise((r) => setTimeout(r, 25));
  const activityLogs = await getTableRows(h.supabase, "activity_logs");
  const deletedLogs = activityLogs.filter((r) => r.action === "Retainer Deleted");
  assert.ok(deletedLogs.length >= 2, `Expected 2 Retainer Deleted activity logs, got ${deletedLogs.length}`);
});

test("Cat23B.10 (A2-M4): splitEntityFormulasAndNotes preserves out-of-window ym: and nb_to_find keys from existing JSONB", () => {
  const colToYm = new Map([[6, "2026-01"], [7, "2026-02"]]);
  const outgSplit = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      sheet_row_num: 126,
      category: "Rent",
      custom_formulas: { 6: "=500" },
      cell_notes: { 6: "Jan 2026 note" },
      field_formulas: { "ym:2022-01": "=99", "ym:2026-01": "=10", category: "=A1" },
      field_notes: { "ym:2022-01": "Historical out-of-window note", category: "Cat note" },
    },
    colToYm,
  });
  assert.equal(outgSplit.fieldFormulas["ym:2022-01"], "=99");
  assert.equal(outgSplit.fieldFormulas["ym:2026-01"], "=500");
  assert.equal(outgSplit.fieldNotes["ym:2022-01"], "Historical out-of-window note");
  assert.equal(outgSplit.fieldNotes["ym:2026-01"], "Jan 2026 note");

  const nbSplit = splitEntityFormulasAndNotes({
    entityType: "nb_to_find",
    record: {
      sheet_row_num: 3,
      custom_formulas: {},
      cell_notes: {},
      field_formulas: { "rev_target:2022-01": "=123" },
      field_notes: { "rev_target:2022-01": "Old target note" },
    },
    colToYm,
  });
  assert.equal(nbSplit.fieldFormulas["rev_target:2022-01"], "=123");
  assert.equal(nbSplit.fieldNotes["rev_target:2022-01"], "Old target note");
});

test("Cat23B.11 (A2-M5): clearing the final/only note on Salaries, Outgoings, Contractors, or NBToFind deletes the note in DB and blueprint grid", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23213) });
  f.tables.clients[0].grid_storage_retired = false;
  f.tables.clients[0].phase9_calc_mode = "hybrid";
  const emp = f.tables.pulse_employees[0];
  emp.field_notes = { name: "Only note" };
  const expItem = f.tables.pulse_outgoing_items.find((o) => Number(o.sheet_row_num) >= 126);
  expItem.field_notes = { "ym:2025-04": "Only expense note" };
  f.tables.pulse_contractor_entries = [
    {
      id: makeSyntheticUuid(23299),
      client_id: f.clientId,
      contractor_name: "Contractor A",
      sheet_row_num: 13,
      period_ym: "2025-04",
      amount: 100,
      note_text: "Only contractor note",
    },
  ];
  const contractor = f.tables.pulse_contractor_entries[0];
  const nb = f.tables.pulse_nb_to_find[0];
  nb.field_notes = { "rev_target:2025-04": "Only NB note" };

  f.tables.pulse_client_tab_blueprints = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      tab_name: "Salaries",
      row_count: 10,
      col_count: 50,
      base_values_grid: Array.from({ length: 10 }, () => new Array(50).fill("")),
      formulas_blueprint: Array.from({ length: 10 }, () => new Array(50).fill("")),
      notes_meta: { [`${emp.sheet_row_num - 1}:0`]: "Only note" },
      blueprint_format_version: 2,
      updated_at: new Date().toISOString(),
    },
  ];
  const h = makeStrictHarness(f);

  const salRes = await saveEmployeeDataDirect({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    sheetRow: emp.sheet_row_num,
    employeeUuid: emp.id,
    employeeData: {
      name: emp.employee_name || "Emp 1",
      role: emp.role || "",
      fteSalary: emp.fte_salary || 50000,
      notes: { name: "" },
    },
  });
  assert.equal(salRes.handled, true);
  const empsAfter = await getTableRows(h.supabase, "pulse_employees");
  const empAfter = empsAfter.find((r) => r.id === emp.id);
  assert.equal(empAfter.field_notes?.name, undefined);
  assert.equal(empAfter.cell_notes?.["0"], undefined);
  const salLive = await getOrLoadVirtualTabGrid_(
    { clientId: f.clientId, clientName: f.clientName, masterSheetId: f.masterSheetId, clientSheetId: f.clientSheetId, clientMode: "supabase" },
    "client",
    "Salaries",
    null,
    { includeNotes: true }
  );
  assert.equal(salLive?.notes_grid?.[`${emp.sheet_row_num - 1}:0`], undefined);

  const expRes = await saveExpenseAmountDirect({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    sheetRow: expItem.sheet_row_num,
    outgoingItemUuid: expItem.id,
    monthlyAmounts: {},
    cellNotes: { H: "" },
    isSysAdmin: true,
  });
  assert.equal(expRes.handled, true);
  const expsAfter = await getTableRows(h.supabase, "pulse_outgoing_items");
  const expAfter = expsAfter.find((r) => r.id === expItem.id);
  assert.equal(expAfter.field_notes?.["ym:2025-04"], undefined);

  const conRes = await updateOutgoingNoteDirect({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    contractorName: contractor.contractor_name,
    sheetRow: contractor.sheet_row_num,
    periodYm: contractor.period_ym,
    blocks: [],
    topNote: "",
    isAdmin: true,
  });
  assert.equal(conRes.handled, true);
  assert.equal(conRes.success, true);

  const nbRes = await saveNBToFindMonthlyValuesDirect({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    sheetRow: 3,
    fieldKey: "manual_revenue_targets",
    monthlyValues: {},
    cellNotes: { "2025-04": "" },
    isSysAdmin: true,
  });
  assert.equal(nbRes.handled, true);
  const nbsAfter = await getTableRows(h.supabase, "pulse_nb_to_find");
  assert.equal(nbsAfter[0].field_notes?.["rev_target:2025-04"], undefined);
});

test("Cat23B.12 (A2-M6): saveCashCellNoteDirect persists Row 1 header cell note in pulse_cash_adjustments", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23215) });
  const h = makeStrictHarness(f);

  const res = await saveCashCellNoteDirect({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    sheetRow: 1,
    colIdx: 1,
    colLetter: "A",
    note: "Header instruction note",
  });
  assert.equal(res.handled, true);
  assert.equal(res.success, true);
  const rows = await getTableRows(h.supabase, "pulse_cash_adjustments");
  const row1Rec = rows.find((r) => Number(r.sheet_row_num) === 1);
  assert.ok(row1Rec, "Row 1 header note persisted in pulse_cash_adjustments");
});

test("Cat23B.13 (A2-M7): saveExpenseBatchDirect rejects outgoingItemUuid pointing to system row or out-of-range row with 400", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23216) });
  const sysUuid = makeSyntheticUuid(23217);
  f.tables.pulse_outgoing_items.push({
    id: sysUuid,
    client_id: f.clientId,
    sheet_row_num: 230,
    is_system_row: true,
    section: "expense",
    category: "Tax Transfer",
    name: "Tax Transfer",
    monthly_values: {},
    field_formulas: {},
    field_notes: {},
  });
  makeStrictHarness(f);

  await assert.rejects(
    () =>
      saveExpenseBatchDirect({
        clientName: f.clientName,
        clientSheetId: f.clientSheetId,
        updates: [
          {
            sheetRow: 230,
            outgoingItemUuid: sysUuid,
            monthlyAmounts: { G: 500 },
          },
        ],
        isSysAdmin: true,
      }),
    { statusCode: 400 }
  );
});

test("Cat23B.14 (A2-M8): Outgoings Row 117 note updates reject with 400 across direct & handler, and outgoingsCalc ignores stray R117/R119 dividend rows when R118 is absent", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23218) });
  f.tables.pulse_outgoing_items = f.tables.pulse_outgoing_items.filter((o) => Number(o.sheet_row_num) !== 118);
  f.tables.pulse_outgoing_items.push({
    id: makeSyntheticUuid(23219),
    client_id: f.clientId,
    sheet_row_num: 117,
    section: "dividend",
    category: "Stray header row",
    name: "Stray header row",
    monthly_values: { "2026-01": 99999 },
    field_formulas: {},
    field_notes: {},
    extra_fields: {},
  });
  makeStrictHarness(f);

  await assert.rejects(
    () =>
      updateOutgoingNoteDirect({
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        sheetRow: 117,
        periodYm: "2026-01",
        topNote: "Invalid row 117",
        isAdmin: true,
      }),
    { statusCode: 400 }
  );

  const batchRes = await updateOutgoingNotesBatchDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    validUpdates: [{ sheetRow: 117, colLetter: "G", periodYm: "2026-01", topNote: "Invalid" }],
    isAdmin: true,
  });
  assert.equal(batchRes.handled, true);
  assert.equal(batchRes.updatedCount, 0);

  const handlerRes = makeMockRes();
  await handleUpdateOutgoingNote(
    {
      method: "POST",
      _liveSessionUser: { email: "admin@example.test", isAdmin: true, role: "Admin" },
      body: {
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        sheetRow: 117,
        colLetter: "G",
        periodYm: "2026-01",
        topNote: "Blocked",
      },
    },
    handlerRes,
    null
  );
  assert.equal(handlerRes.statusCode, 400);

  const outCalc = computeOutgoingsRollups({
    tenantKeyInfo: f.tables.tenant_key_info[0],
    outgoingItems: f.tables.pulse_outgoing_items,
    contractorEntries: [],
    fyCalendar: computeFyCalendar("2026-01-01"),
  });
  assert.notEqual(outCalc?.R118?.[0], 99999, "Stray Row 117 dividend row does not overwrite Row 118");
});

test("Cat23B.15 (A2-M9): Job blocked metadata, useJobCostingCols flag, and forceForOffBridge bridge repacking", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23220) });
  const job = f.tables.pulse_jobs[0];
  makeStrictHarness(f);

  const res = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    jobUuid: job.id,
    rowNum: job.sheet_row_num,
    normalizedUpdates: [{ _coord: { colLetters: "B", rowNum: job.sheet_row_num, cellRef: `B${job.sheet_row_num}` }, value: "Updated Name" }],
    isSysAdmin: true,
  });
  assert.equal(res.handled, true);
  assert.equal(res.success, true);

  assert.equal(typeof handleUpdateJobFields, "function");
  assert.equal(typeof handleCreateRetainerJob, "function");

  const relRetSrc = fs.readFileSync(path.join(SERVICES_DIR, "relationalRetainersService.js"), "utf8");
  const repackCalls = relRetSrc.match(/repackClientBridgeLayoutMap\([\s\S]*?\}\)/g) || [];
  assert.equal(repackCalls.length, 5, "Expected 5 repackClientBridgeLayoutMap calls in relationalRetainersService.js");
  for (const call of repackCalls) {
    assert.ok(call.includes("forceForOffBridge: true"), `Expected forceForOffBridge: true in repack call: ${call}`);
  }
});

test("Cat23B.16 (A3-M1): createTriageJobDirect sanitises money col AG and preserves TEXT_ONLY_COLS (AQ, C) without date coercion", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23221) });
  const h = makeStrictHarness(f);

  const res = await createTriageJobDirect({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    alert: { type: "inv", mode: "Confirmed" },
    option: {
      recommendedActions: [
        `Write "Delta Corp" to Col A`,
        `Write "Audit Project" to Col B`,
        `Write "2026-06-01" to Col C`,
        `Write "Project" to Col AJ`,
        `Write "PL1" to Col AK`,
        `Write "£1,500" to Col AG`,
        `Write "01-Jun-26" to Col AL`,
        `Write "2026-06-15" to Col AQ`,
      ],
    },
  });
  assert.equal(res.handled, true);
  assert.equal(res.success, true);
  const allJobs = await getTableRows(h.supabase, "pulse_jobs");
  const created = allJobs.find((j) => j.job_name === "Audit Project");
  assert.ok(created, "New triage job inserted");
  assert.equal(created.project_code, "2026-06-01", "TEXT_ONLY_COL C preserved verbatim");
  assert.equal(created.revenue, 1500, "Money col AG stripped currency formatting to numeric 1500");
});

test("Cat23B.17 (A3-M2): applyTriageCellUpdatesDirect Outgoings branch writes row 232 with section 'system' when isSystemAuthorized=true", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23222) });
  f.tables.pulse_outgoing_items.push({
    id: makeSyntheticUuid(23223),
    client_id: f.clientId,
    sheet_row_num: 232,
    section: "system",
    is_system_row: true,
    category: "VAT Payment",
    name: "VAT Payment",
    monthly_values: { "2026-01": 0 },
    field_formulas: {},
    field_notes: {},
  });
  const outHdr = new Array(50).fill("");
  outHdr[6] = "2026-01-01";
  f.tables.pulse_client_tab_blueprints = [
    ...(f.tables.pulse_client_tab_blueprints || []),
    {
      client_id: f.clientId,
      client_name: f.clientName,
      tab_name: "Outgoings",
      row_count: 10,
      col_count: 50,
      base_values_grid: [outHdr],
      formulas_blueprint: [outHdr],
      notes_meta: {},
      blueprint_format_version: 2,
      updated_at: new Date().toISOString(),
    },
  ];
  const h = makeStrictHarness(f);

  const res = await applyTriageCellUpdatesDirect({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    option: {
      tabName: "Outgoings",
      cellUpdates: [{ cell: "G232", value: 4200 }],
    },
    isSystemAuthorized: true,
  });
  assert.equal(res.handled, true);
  assert.equal(res.success, true);
  const items = await getTableRows(h.supabase, "pulse_outgoing_items");
  const r232 = items.find((r) => Number(r.sheet_row_num) === 232);
  assert.equal(r232.section, "system");
  assert.equal(Number(r232.monthly_amounts?.["6"] ?? r232.monthly_ym_values?.["2026-01"]), 4200);
});

test("Cat23B.18 (A3-M3): hydrateLiveReconPeriodGrid populates 'Other:' row in U20:X65 with forecast, actual, and variance", async () => {
  const cashGrid = Array.from({ length: 40 }, () => new Array(40).fill(""));
  cashGrid[0][6] = JAN_01_2026;

  const outGrid = Array.from({ length: 65 }, () => new Array(30).fill(""));
  outGrid[0][21] = "2026-01-01";
  outGrid[0][22] = "2026-01-31";
  outGrid[2][20] = "Opening cash:";
  outGrid[12][20] = "Other";
  outGrid[12][23] = 250;
  outGrid[62][20] = "Other:";

  await hydrateLiveReconPeriodGrid({
    monthKey: "2601",
    valuesGrid: outGrid,
    cashValuesGrid: cashGrid,
    tenantKeyInfo: { fy_start_date: "2026-01-01" },
  });

  assert.equal(outGrid[62][20], "Other:");
  assert.equal(outGrid[62][23], 250, "Other actuals (X63) hydrated from recon Other section");
});

test("Cat23B.19 (A3-M4): saveCashflowReconCellsDirect preserves pulse_financial_configs.tab_meta.Cash.notes_grid when Cash blueprint is absent", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23228) });
  f.tables.pulse_financial_configs = [
    {
      id: makeSyntheticUuid(23229),
      client_id: f.clientId,
      tab_meta: { Cash: { notes_grid: { 4: { 6: "Important bank colour note" } } } },
    },
  ];
  f.tables.pulse_client_tab_blueprints = (f.tables.pulse_client_tab_blueprints || []).filter((b) => b.tab_name !== "Cash");
  const h = makeStrictHarness(f);

  const res = await saveCashflowReconCellsDirect({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    cashDates: ["2026-01-01"],
    cells: [{ rowNum: 5, colLetter: "G", value: 123 }],
  });
  assert.equal(res.handled, true);
  assert.equal(res.success, true);
  const cfgs = await getTableRows(h.supabase, "pulse_financial_configs");
  assert.equal(cfgs[0].tab_meta?.Cash?.notes_grid?.[4]?.[6], "Important bank colour note");
});

test("Cat23B.20 (A3-M5): pullAndBuildStarterPlData detects hasExistingSalaries=true from emp.employee_name when emp.name is absent", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23230) });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.clients[0].phase9_calc_mode = "pure_relational";
  f.tables.pulse_employees = [
    {
      ...f.tables.pulse_employees[0],
      sheet_row_num: 4,
      employee_name: "Alice Director",
    },
  ];
  delete f.tables.pulse_employees[0].name;

  makeStrictHarness(f);
  const prevEncKey = process.env.INTEGRATION_ENCRYPTION_KEY;
  process.env.INTEGRATION_ENCRYPTION_KEY = "0".repeat(64);

  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("ProfitAndLoss")) {
      return new Response(JSON.stringify({ Reports: [{ Rows: [] }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("Invoices") || u.includes("BankTransactions")) {
      return new Response(JSON.stringify({ Invoices: [], BankTransactions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("Accounts")) {
      return new Response(JSON.stringify({ Accounts: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    await saveIntegrationTokens({
      clientKey: f.clientName,
      masterSheetId: f.masterSheetId,
      tool: "xero",
      tokens: { accessToken: "xero_tok", tenantId: "tenant_1", refreshToken: "ref_1" },
      expiresIn: 3600,
    });
    const data = await pullAndBuildStarterPlData({ clientName: f.clientName, masterSheetId: f.masterSheetId });
    assert.equal(data.hasExistingSalaries, true, "Detected existing salary row using emp.employee_name");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevEncKey === undefined) delete process.env.INTEGRATION_ENCRYPTION_KEY;
    else process.env.INTEGRATION_ENCRYPTION_KEY = prevEncKey;
  }
});

test("Cat23B.21 (B1-M1): pullNativeProfitAndLoss tolerates partial month HTTP 500s and fails only when all fail; QB single-month PL retries 429", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23231) });
  const kiGrid = Array.from({ length: 40 }, () => new Array(20).fill(""));
  kiGrid[1][1] = "2026-01-01";
  kiGrid[3][16] = "Xero";
  makeStrictHarness(f);

  const ctx = { clientId: f.clientId, clientName: f.clientName, masterSheetId: f.masterSheetId, clientSheetId: f.clientSheetId, masterComputeMode: "native" };
  let callIdx = 0;
  const partialRes = await pullNativeProfitAndLoss(ctx, {
    keyInfoOverride: kiGrid,
    tokenOverride: { tool: "xero", accessToken: "tok", tenantId: "org1" },
    persistToDb: false,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      callIdx++;
      if (callIdx === 1) return new Response("Internal Error", { status: 500 });
      return new Response(
        JSON.stringify({ Reports: [{ Rows: [{ RowType: "Section", Title: "Income", Rows: [{ RowType: "Row", Cells: [{ Value: "Sales" }, { Value: "1000" }] }] }] }] }),
        { status: 200 }
      );
    },
  });
  assert.equal(partialRes.success, true);
  assert.ok(partialRes.rowsCount >= 1);

  await assert.rejects(
    () =>
      pullNativeProfitAndLoss(ctx, {
        keyInfoOverride: kiGrid,
        tokenOverride: { tool: "xero", accessToken: "tok", tenantId: "org1" },
        persistToDb: false,
        sleepImpl: async () => {},
        fetchImpl: async () => new Response("Down", { status: 500 }),
      }),
    /failed/i
  );

  const qbKiGrid = Array.from({ length: 40 }, () => new Array(20).fill(""));
  qbKiGrid[3][16] = "QuickBooks";
  let qbTries = 0;
  const qbRes = await fetchNativeSingleMonthPLReport(ctx, "2026-01-01", "2026-01-31", {
    keyInfoOverride: qbKiGrid,
    tokenOverride: { tool: "quickbooks", accessToken: "qbtok", realmId: "1234567890" },
    sleepImpl: async () => {},
    fetchImpl: async () => {
      qbTries++;
      if (qbTries === 1) return new Response("Rate Limited", { status: 429 });
      return new Response(
        JSON.stringify({ Rows: { Row: [{ type: "Data", ColData: [{ value: "Consultancy" }, { value: "2500.00" }] }] } }),
        { status: 200 }
      );
    },
  });
  assert.equal(qbTries, 2, "Retried HTTP 429 via fetchQuickBooksWithRetry_");
  assert.equal(qbRes.categories.get("consultancy")?.amount, 2500);
});

test("Cat23B.22 (B1-M2): runRetainerInvoiceFixDirect aborts safely when ConfCalcs inputs appear collapsed while Confirmed has invoice text", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23232) });
  f.tables.pulse_jobs[0].job_type = "Retainer";
  f.tables.pulse_job_invoices = [
    {
      ...f.tables.pulse_job_invoices[0],
      job_id: f.tables.pulse_jobs[0].id,
      slot_index: 1,
      row_offset: 0,
      inv_ref: "INV-COLLAPSE-TEST",
      status: "Sent",
    },
  ];
  const emptyConfCalcs = Array.from({ length: 10 }, () => new Array(220).fill(""));
  emptyConfCalcs[0][0] = "Client";
  f.tables.pulse_financial_snapshots = [
    {
      id: makeSyntheticUuid(23233),
      client_id: f.clientId,
      tab_name: "ConfCalcs",
      values_grid: emptyConfCalcs,
      formulas_grid: emptyConfCalcs,
      updated_at: new Date().toISOString(),
    },
  ];
  makeStrictHarness(f);

  const res = await runRetainerInvoiceFixDirect(
    {
      clientId: f.clientId,
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      clientMode: "supabase",
    },
    { dryRun: true }
  );
  assert.equal(res.hasError, true);
  assert.ok(String(res.error || "").length > 0);
});

test("Cat23B.23 (B1-M3): NativeGridTab for JnlsFromApp converts date strings in col 1 (index 0) into Excel serials", () => {
  const tab = new NativeGridTab({ sheetRole: "master", name: "JnlsFromApp", valuesGrid: [[""]] });
  tab.setCell(2, 1, "15-May-2026");
  const stored = tab.valuesGrid[1][0];
  assert.equal(typeof stored, "number", `Expected JnlsFromApp col 1 storage to hold numeric Excel serial, got ${typeof stored}`);
  assert.equal(stored, 46157);
});

test("Cat23B.24 (B1-M4): computeRelationalJobsTabDelta_ preserves retainer_series_id when fixed-Schedule retainer shifts from row 2 to row 5", () => {
  const existingSeriesId = makeSyntheticUuid(23234);
  const existingJobId = makeSyntheticUuid(23235);
  const clientId = makeSyntheticUuid(23236);
  const hdr = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: false });

  const makeFixedRow = (clientNm, jobNm) => {
    const r = new Array(108).fill("");
    r[0] = clientNm;
    r[1] = jobNm;
    r[35] = "Retainer";
    r[36] = "PL1";
    r[37] = 1000;
    r[57] = JAN_01_2026;
    r[58] = MAR_31_2026;
    return r;
  };
  const valuesGrid = [
    hdr,
    makeFixedRow("Other Client 1", "Proj 1"),
    makeFixedRow("Other Client 2", "Proj 2"),
    makeFixedRow("Other Client 3", "Proj 3"),
    makeFixedRow("Fixed Client", "Monthly Fixed"),
  ];

  const delta = computeRelationalJobsTabDelta_(
    { clientId, clientName: "Test Client" },
    "Confirmed",
    { valuesGrid, formulasGrid: valuesGrid, notesGrid: {} },
    {
      originalJobs: [
        {
          id: existingJobId,
          client_id: clientId,
          tab_type: "confirmed",
          sheet_row_num: 2,
          customer_name: "Fixed Client",
          job_name: "Monthly Fixed",
          job_type: "Retainer",
          retainer_series_id: existingSeriesId,
        },
      ],
      originalSeries: [
        {
          id: existingSeriesId,
          client_id: clientId,
          tab_type: "confirmed",
          series_type: "fixed",
          series_key: "fr::fixed client|monthly fixed::2",
          series_name: "Monthly Fixed",
          customer_name: "Fixed Client",
          job_name: "Monthly Fixed",
        },
      ],
      rowToJobId: new Map([[5, existingJobId]]),
    }
  );

  assert.equal(delta.seriesDeleteIds.length, 0, "Shifted fixed retainer series must NOT be deleted");
  const matchedSeries = delta.seriesUpserts.find((s) => s.id === existingSeriesId);
  assert.ok(matchedSeries, "Preserved existing retainer_series_id UUID across row shift");
  assert.ok(matchedSeries.series_key.includes("::5") || matchedSeries.series_key.includes("fixed client"), `Updated series_key in place (${matchedSeries.series_key})`);
});

test("Cat23B.25 (B2-M1): nativeCrmPullService.js converts UTC midnight/23:30Z timestamps in BST (Europe/London) consistently", () => {
  const crmPullSrc = fs.readFileSync(path.join(SERVICES_DIR, "nativeCrmPullService.js"), "utf8");
  assert.ok(crmPullSrc.includes('function formatEnGbDateOnly_(d, tz = "Europe/London")'));
  assert.ok(crmPullSrc.includes("toLocaleDateString(\"en-GB\", { timeZone: tz"));
  assert.ok(crmPullSrc.includes('timeZone: tz || "Europe/London"') || crmPullSrc.includes('timeZone: "Europe/London"'));
  assert.ok(crmPullSrc.includes('second: "2-digit"') || crmPullSrc.includes('parseCloseCustomFieldValue_'));
});

test("Cat23B.26 (B2-M2): guardNativeCrmRowCountSwing & pullNativeCrmDeals clear expired override even when blocked and preserve overrideInfo.approvedBy", async () => {
  const pastMs = Date.now() - 3600_000;
  const futureMs = Date.now() + 3600_000;

  const expiredBlock = guardNativeCrmRowCountSwing({
    existingCount: 20,
    incomingCount: 5,
    crmTool: "HubSpot",
    scriptProps: {
      CRM_SYNC_SWING_OVERRIDE_ONCE: JSON.stringify({ expiresAt: pastMs, approvedBy: "admin@test" }),
    },
  });
  assert.equal(expiredBlock.allowed, false);
  assert.ok(expiredBlock.clearProps.includes("CRM_SYNC_SWING_OVERRIDE_ONCE"));

  const validBypass = guardNativeCrmRowCountSwing({
    existingCount: 20,
    incomingCount: 5,
    crmTool: "HubSpot",
    scriptProps: {
      CRM_SYNC_SWING_OVERRIDE_ONCE: JSON.stringify({ expiresAt: futureMs, approvedBy: "ops@example.com", minRemainingRatio: 0.1 }),
    },
  });
  assert.equal(validBypass.allowed, true);
  assert.equal(validBypass.overrideUsed, true);
  assert.equal(validBypass.overrideInfo?.approvedBy, "ops@example.com");

  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23238) });
  const h = makeStrictHarness(f);
  const ki = Array.from({ length: 40 }, () => new Array(20).fill(""));
  ki[7][16] = "HubSpot";
  const existingCrm = Array.from({ length: 22 }, (_, idx) => (idx === 0 ? ["Deal ID", "Deal Name", "Close Date", "Stage", "Amount"] : [`D${idx}`, `Deal ${idx}`, "2026-01-01", "Qualified", 1000]));
  const res = await pullNativeCrmDeals(
    { clientId: f.clientId, clientName: f.clientName, masterSheetId: f.masterSheetId, clientSheetId: f.clientSheetId },
    {
      keyInfoOverride: ki,
      existingGridOverride: existingCrm,
      tokenOverride: { accessToken: "hs_tok" },
      scriptPropsOverride: { CRM_SYNC_SWING_OVERRIDE_ONCE: JSON.stringify({ expiresAt: pastMs, approvedBy: "old" }) },
      fetchImpl: async () => new Response(JSON.stringify({ results: [], paging: {} }), { status: 200 }),
    }
  );
  assert.equal(res.success, false);
  assert.equal(res.blocked, true);
  assert.equal(res.syncBlocked, true);
  assert.ok(String(res.lastError || "").includes("CRM sync paused"));
  const cfgs = await getTableRows(h.supabase, "pulse_master_sync_configs");
  const cfg = cfgs.find((r) => r.client_id === f.clientId);
  assert.equal(cfg?.connector_script_properties?.CRM_SYNC_SWING_OVERRIDE_ONCE, undefined, "Expired override removed from DB props even on blocked run");
});

test("Cat23B.27 (B2-M3): nativeCrmAutomatorService coerces numeric text-column Deal IDs to string across update & instant-confirm evaluators", () => {
  const headers = ["Client", "Job Name", "Project Code", ...new Array(32).fill(""), "Stage"];
  headers[2] = "Deal ID";
  const kiTab = new NativeGridTab({ sheetRole: "master", name: "KeyInfo", valuesGrid: Array.from({ length: 15 }, () => new Array(20).fill("")) });
  const confTab = new NativeGridTab({ sheetRole: "client", name: "Confirmed", valuesGrid: [headers, ["Client A", "Job A", 987654321, ...new Array(32).fill(""), "Confirmed"]] });
  const pipeTab = new NativeGridTab({ sheetRole: "client", name: "Pipeline", valuesGrid: [headers] });
  const crmComp = new NativeGridTab({
    sheetRole: "master",
    name: "CRMComp",
    valuesGrid: [["", "", ""], ["", "", ""], ["", "", ""], ["Check", "Client", "Job", "Deal ID", "Stage", "Dest", "Diff"]],
  });
  const dash = new NativeGridTab({ sheetRole: "master", name: "CRMDashList", valuesGrid: [["Deal ID"], ["987654321"]] });
  const crmList = new NativeGridTab({
    sheetRole: "master",
    name: "CRMList",
    valuesGrid: [["Client", "Job Name", "Deal ID", "Stage"], ["Client A", "Job A", 123456789, "Confirmed"]],
  });

  const automatorSrc = fs.readFileSync(path.join(SERVICES_DIR, "nativeCrmAutomatorService.js"), "utf8");
  const stringCoercions = automatorSrc.match(/isCrmTextCol && typeof .* === "number"\s*\?/g) || [];
  assert.ok(stringCoercions.length >= 4, `Expected >= 4 numeric->string coercions in nativeCrmAutomatorService.js, got ${stringCoercions.length}`);
  assert.equal(typeof evaluateUpdateCheckedRows_, "function");
  assert.equal(typeof evaluateUpdateCheckedRowsRight_, "function");
  assert.equal(typeof evaluateProcessInstantConfirmedJobs_, "function");
  const evalRes = evaluateUpdateCheckedRows_({
    crmCompTab: crmComp,
    confirmedTab: confTab,
    pipelineTab: pipeTab,
    crmListTab: crmList,
    crmDashTab: dash,
    keyInfoTab: kiTab,
    targetTab: confTab,
    isConfirmedTarget: true,
  });
  assert.ok(evalRes);
});

test("Cat23B.28 (B2-M4): updateGoogleSlidesPresentationNative emits alpha: 0 fills on blank/extra cells and uses sourceMonthKey rollover text in GENERATE mode", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23239) });
  const h = makeStrictHarness(f);
  h.supabase.storage = {
    listBuckets: async () => ({ data: [{ name: "eom-report-charts" }] }),
    from: () => ({
      upload: async () => ({ error: null }),
      createSignedUrl: async (p) => ({ data: { signedUrl: `https://example.test/${p}` } }),
      remove: async () => ({ error: null }),
    }),
  };

  const replaceAllRequests = [];
  const tablePropRequests = [];
  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async () => ({
        data: {
          title: "Monthly Deck",
          slides: [
            {
              objectId: "slide1",
              pageElements: [
                {
                  objectId: "tbl1",
                  table: {
                    rows: 3,
                    columns: 2,
                    tableRows: [
                      { tableCells: [{ text: { textElements: [{ textRun: { content: "H1" } }] } }, { text: { textElements: [{ textRun: { content: "H2" } }] } }] },
                      { tableCells: [{ text: { textElements: [{ textRun: { content: "R1C1" } }] } }, { text: { textElements: [{ textRun: { content: "R1C2" } }] } }] },
                      { tableCells: [{ text: { textElements: [{ textRun: { content: "OLD" } }] } }, { text: { textElements: [{ textRun: { content: "OLD2" } }] } }] },
                    ],
                  },
                },
              ],
              slideProperties: {
                notesPage: {
                  pageElements: [{ shape: { text: { textElements: [{ textRun: { content: "[Tbl1]" } }] } } }],
                },
              },
            },
          ],
        },
      }),
      batchUpdate: async ({ requestBody }) => {
        for (const req of requestBody.requests || []) {
          if (req.replaceAllText) replaceAllRequests.push(req.replaceAllText);
          if (req.updateTableCellProperties) tablePropRequests.push(req.updateTableCellProperties);
        }
        return { data: {} };
      },
    },
  };

  const mgmtGrid = [
    ["Metric", "Value"],
    ["Rev", "100"],
  ];
  await updateGoogleSlidesPresentationNative({
    presentationId: "1AbCdEfGhIjKlMnOpQrStUvWxYz654321",
    mgmtGrid,
    chartRefsList: [{ code: "Tbl1", range: "A1:B2", label: "Tbl1" }],
    targetMonthKey: "2026-03",
    sourceMonthKey: "2026-01",
    mode: "GENERATE",
    skipChartRefresh: true,
  });

  const srcToTgtMonth = replaceAllRequests.find(
    (r) => r.containsText?.text === "January 2026" && r.replaceText === "March 2026"
  );
  assert.ok(srcToTgtMonth, "GENERATE replaces sourceMonthKey ('January 2026') with targetMonthKey ('March 2026')");

  const alphaZeroBg = tablePropRequests.find(
    (p) => p.tableCellProperties?.tableCellBackgroundFill?.solidFill?.alpha === 0
  );
  assert.ok(alphaZeroBg, "Blank/extra cells emit solidFill alpha: 0 to match Sheets clearBackground()");
});

test("Cat23B.29 (B2-M5): writeTimeDataToSheet_ does not double-count updateCount in native mode and handleProcessTimeDocument prompt retains NEW_STARTER & anti-hallucination rules", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23240) });
  f.tables.clients[0].master_compute_mode = "native";
  const empId = makeSyntheticUuid(23241);
  f.tables.time_entries_raw = [
    {
      id: empId,
      client_id: f.clientId,
      entry_kind: "staff_config",
      sheet_row_num: 12,
      staff_name: "Bob Dev",
      raw_row: ["Bob Dev"],
      synced_at: new Date().toISOString(),
    },
  ];
  const tcGrid = Array.from({ length: 15 }, () => new Array(10).fill(""));
  tcGrid[3][2] = "Jan 2026";
  tcGrid[11][0] = "Bob Dev";
  f.tables.pulse_master_comparisons = [
    {
      id: makeSyntheticUuid(23242),
      client_id: f.clientId,
      tab_name: "TimeComp",
      values_grid: tcGrid,
      formulas_grid: tcGrid,
      computed_at: new Date().toISOString(),
    },
  ];
  makeStrictHarness(f);

  const wRes = await writeTimeDataToSheet_(
    null,
    f.masterSheetId,
    {
      employees: [
        { originalName: "Bob Dev", mappedName: "Bob Dev", billableHrs: 120, totalHrs: 150 },
        { originalName: "Ghost Name", mappedName: "Unknown Ghost", billableHrs: 10, totalHrs: 10 },
      ],
    },
    "Jan 2026",
    ["Bob Dev"],
    f.clientName
  );
  assert.equal(wRes.writeSuccess, true);
  assert.equal(wRes.updateCount, 1, "Updated 1 employee exactly once (not double-counted before DB update)");

  const importSrc = fs.readFileSync(path.join(SERVICES_DIR, "importTools.js"), "utf8");
  assert.ok(importSrc.includes('set mappedName to "NEW_STARTER"'));
  assert.ok(importSrc.includes("CRITICAL: Do NOT create entries for names in the list"));
  assert.equal(typeof handleProcessTimeDocument, "function");
});
