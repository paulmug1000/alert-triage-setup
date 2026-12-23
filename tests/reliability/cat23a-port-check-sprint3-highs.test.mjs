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

const { resetOfflineHarness, createMockReqRes } = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture, makeConfirmedHeaders, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache, computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientRelationalDiscrepanciesCache } = await import("../../services/relationalComparisonEngine.js");
const { buildCanonicalJobTabHeaderRow } = await import("../../services/relationalJobsService.js");
const {
  updateJobFieldDirect,
  updatePartPaidDateDirect,
  saveDividendsDataDirect,
  createOutgoingExpenseCategoryDirect,
  saveCashBankBreakdownDirect,
  verifyExpenseInPulseDirect,
  updateOutgoingNoteDirect,
  addNewJobDirect,
} = await import("../../services/relationalWorkspaceService.js");
const { updateCellNoteDirect, applyBlankCodePipelineMatchesDirect } = await import("../../services/relationalViewsService.js");
const { checkPartPaidBalances_ } = await import("../../services/proactiveChecks.js");
const { handleUpdateJobField } = await import("../../services/workspacesJobsService.js");
const { savePortalJobDirect, unconfirmPortalJobDirect } = await import("../../services/relationalPortalJobsService.js");
const { changeRetainerMonthlyAmountDirect } = await import("../../services/relationalRetainersService.js");
const { readDirCompAlerts, readCRMCompAlerts } = await import("../../services/triageSweepService.js");
const { hydrateLiveReconPeriodGrid } = await import("../../services/relationalReconLiveService.js");
const { loadInitialTaxSetupData } = await import("../../services/taxSetupService.js");
const { syncAllExternalSheetLinks } = await import("../../services/externalSheetLinksService.js");
const { pullBudgetSetupData } = await import("../../services/budgetSetupService.js");
const { handleEomApplyNarrativeToDeck } = await import("../../services/eomNarrativeService.js");
const { createTriageJobDirect } = await import("../../services/relationalTriageService.js");

const SERVICES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../services");

function makeStrictHarness(fixture, extraOpts = {}) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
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

function makeMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; },
  };
}

test("Cat23A.1 (A2-H1): pure_relational null sheet_row_num job edits, part-paid resolution, and handleUpdateJobField work cleanly", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23101) });
  const jobId = f.tables.pulse_jobs[0].id;
  f.tables.pulse_jobs[0].job_type = "Retainer";
  f.tables.pulse_jobs[0].sheet_row_num = null;
  f.tables.pulse_jobs[0].sheet_child_row_count = 2;
  f.tables.pulse_jobs[0].extra_fields = {
    ...(f.tables.pulse_jobs[0].extra_fields || {}),
    "1:0": f.tables.pulse_jobs[0].customer_name,
    "1:1": f.tables.pulse_jobs[0].job_name,
    "2:0": f.tables.pulse_jobs[0].customer_name,
    "2:1": f.tables.pulse_jobs[0].job_name,
  };
  f.tables.pulse_retainer_periods = [
    {
      id: makeSyntheticUuid(23103),
      client_id: f.clientId,
      job_id: jobId,
      tab_type: "confirmed",
      period_index: 0,
      customer_name: f.tables.pulse_jobs[0].customer_name,
      job_name: f.tables.pulse_jobs[0].job_name,
      start_date: "01-May-26",
      end_date: "31-May-26",
      metadata: { childCols: { 32: 1000 } },
    },
    {
      id: makeSyntheticUuid(23104),
      client_id: f.clientId,
      job_id: jobId,
      tab_type: "confirmed",
      period_index: 1,
      customer_name: f.tables.pulse_jobs[0].customer_name,
      job_name: f.tables.pulse_jobs[0].job_name,
      start_date: "01-Jun-26",
      end_date: "30-Jun-26",
      metadata: { childCols: { 32: 1000 } },
    },
  ];
  f.tables.pulse_job_invoices = [
    {
      id: makeSyntheticUuid(23102),
      client_id: f.clientId,
      job_id: jobId,
      tab_type: "confirmed",
      row_offset: 1,
      slot_index: 0,
      slot_order: 1,
      amount: 1000,
      invoice_ref: "INV-PP-1",
      send_date: "15-May-26",
      days_to_pay: 30,
      status: "Part Paid - Balance Projected",
      raw_cells: [1000, "INV-PP-1", "15-May-26", 30, "Part Paid - Balance Projected", 0, ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      is_placeholder: false,
    },
  ];
  const h = makeStrictHarness(f);

  // 1a. updateJobFieldDirect explicit rowOffset=1 even when parent has sheet_child_row_count=2
  const directRes = await updateJobFieldDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    targetCol: "C",
    targetRow: null,
    jobUuid: jobId,
    rowOffset: 1,
    safeValue: "PRJ-REL",
  });
  assert.equal(directRes.handled, true);
  assert.equal(directRes.success, true);

  // 1b. updatePartPaidDateDirect resolves null-row job invoice cleanly without row 0 bug
  const ppRes = await updatePartPaidDateDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    itemType: "invoice",
    jobUuid: jobId,
    rowNumber: 3,
    slot: 1,
    sendDate: "15-May-26",
    parsedNewDate: new Date(2026, 5, 25),
    formattedNewDate: "25-Jun-26",
    timestamp: "2026-12-03",
    userEmail: "admin@test.com",
  });
  assert.equal(ppRes.handled, true);
  assert.equal(ppRes.rowNumber, 3);

  // 1c. handleUpdateJobField with colLetter + jobUuid + rowOffset (no rowNum) on child row
  const req = {
    body: {
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      clientName: f.clientName,
      tabName: "Confirmed",
      colLetter: "AG",
      rowOffset: 1,
      jobUuid: jobId,
      value: 1500,
    },
    _liveSessionUser: { isAdmin: true, email: "admin@test.com" },
  };
  const res = makeMockRes();
  await handleUpdateJobField(req, res, h.rawSheets);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);

  // 1d. checkPartPaidBalances_ finds jobUuid + invoiceUuid on pure_relational null-row projected row
  const dummyRow = new Array(110).fill("");
  dummyRow[0] = f.tables.pulse_jobs[0].customer_name;
  dummyRow[1] = f.tables.pulse_jobs[0].job_name;
  dummyRow[37] = "01-May-26";
  dummyRow[41] = 1000;
  dummyRow[42] = "INV-PP-1";
  dummyRow[43] = "15-May-26";
  dummyRow[44] = 30;
  dummyRow[45] = "Part Paid - Balance Projected (600 paid; 400 remaining)";
  const alerts = await checkPartPaidBalances_(
    f.clientName,
    f.clientSheetId,
    f.masterSheetId,
    {
      confirmedData: [makeConfirmedHeaders(110), new Array(110).fill(""), dummyRow],
      confirmedJobsByRow: new Map([[2, f.tables.pulse_jobs[0]], [3, f.tables.pulse_jobs[0]]]),
      invoicesByJobId: new Map([[jobId, f.tables.pulse_job_invoices]]),
    },
    h.rawSheets
  );
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].jobUuid, jobId);
  assert.equal(alerts[0].invoiceUuid, makeSyntheticUuid(23102));
});

test("Cat23A.2 (A2-H2): Empty Confirmed/Pipeline blueprints on JobCosting pure_relational use JobCosting headers", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23201) });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.tenant_key_info[0].job_costing_style = "JobCosting";
  const h = makeStrictHarness(f);

  // Add new job via addNewJobDirect should set is_job_costing = true from KeyInfo!B25
  const addRes = await addNewJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    jobData: {
      client: "JC Client",
      jobName: "JC Project",
      jobRevenue: 5000,
      startDate: "2026-06-01",
      endDate: "2026-06-30",
    },
  });
  assert.equal(addRes.handled, true);
  assert.equal(addRes.success, true);

  const inserted = h.supabase.__getRows("pulse_jobs").find((j) => j.job_name === "JC Project");
  assert.equal(inserted?.is_job_costing, true, "addNewJobDirect must detect JobCosting on empty pure_relational tab");

  // Portal savePortalJobDirect + unconfirmPortalJobDirect
  const portalSave = await savePortalJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    isAdmin: true,
    job: {
      id: "new",
      type: "Confirmed",
      client: "Portal JC",
      jobName: "Portal JC Job",
      revenue: 3000,
      startDate: "2026-07-01",
      endDate: "2026-07-31",
    },
  });
  assert.equal(portalSave.handled, true);
  assert.equal(portalSave.success, true);

  const unconf = await unconfirmPortalJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    jobUuid: portalSave.jobUuid,
    likelihood: "50%",
    isAdmin: true,
  });
  assert.equal(unconf.handled, true);
  assert.equal(unconf.success, true);
});

test("Cat23A.3 (A2-H3): verifyExpenseInPulseDirect & scanOutgoingsContractorsMapDirect_ match 'ym:YYYY-MM' field_notes", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23301) });
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {};
  const fyStart = f.tables.tenant_key_info[0].fy_start_date;
  const ym0 = computeFyCalendar(fyStart).months[0].ym;
  f.tables.pulse_outgoing_items = [
    {
      id: makeSyntheticUuid(23302),
      client_id: f.clientId,
      section: "contractor",
      sheet_row_num: 13,
      name: "Bob Dev",
      monthly_amounts: { 6: 400 },
      monthly_ym_amounts: { [ym0]: 400 },
      cell_notes: {},
      field_notes: { [`ym:${ym0}`]: `{App ID: BILL-YM-1}{Amt: 400.00}` },
      custom_formulas: {},
      field_formulas: {},
      raw_scalars: {},
    },
  ];
  makeStrictHarness(f);

  const vRes = await verifyExpenseInPulseDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    expRef: "BILL-YM-1",
  });
  assert.equal(vRes.handled, true);
  assert.equal(vRes.payload?.found, true);
  assert.equal(vRes.payload?.periodYm, ym0);

  const src = readModuleFamilySource(path.resolve(SERVICES_DIR, ".."), "services/relationalWorkspaceInputsService.js");
  assert.ok(src.includes("fieldNotes[`ym:${ym}`] || fieldNotes[ym]"), "Outgoings scans must check ym:YYYY-MM key");
});

test("Cat23A.4 (A2-H4): changeRetainerMonthlyAmountDirect & retainers.js return updatedInPlace & statusCode 200 when blocked", () => {
  const retRelSrc = fs.readFileSync(path.join(SERVICES_DIR, "relationalRetainersService.js"), "utf8");
  const retSrc = fs.readFileSync(path.join(SERVICES_DIR, "retainersFixedService.js"), "utf8");
  assert.ok(retRelSrc.includes("statusCode: 200,\n      blocked: true,") || /statusCode:\s*200,\s*\r?\n\s*blocked:\s*true/.test(retRelSrc));
  assert.ok(retSrc.includes("updatedInPlace: true, rowsUpdated: directAmt.rowsUpdated"));
});

test("Cat23A.5 (A2-H5): changeRetainerMonthlyAmountDirect Mode B split prunes oldFormulas['0:38'] and >= splitOffset keys", () => {
  const retRelSrc = fs.readFileSync(path.join(SERVICES_DIR, "relationalRetainersService.js"), "utf8");
  assert.ok(retRelSrc.includes('delete oldFormulas["0:38"];') && retRelSrc.includes('delete oldFormulas["fg:0:38"];'));
  assert.ok(retRelSrc.includes("/^(?:fg:)?(\\d+):/.exec(k)"));
});

test("Cat23A.6 (A2-H6): saveDividendsDataDirect returns fallback outgoingsGrid on pure_relational", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23601) });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.pulse_client_tab_blueprints = [];
  makeStrictHarness(f);

  const res = await saveDividendsDataDirect({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    updates: [{ colLetter: "G", value: 1200 }],
    isDirectorA: true,
    confirmFormulaOverride: true,
    isSysAdmin: true,
  });
  assert.equal(res.handled, true);
  assert.equal(res.success, true);
  assert.ok(Array.isArray(res.outgoingsGrid) && res.outgoingsGrid.length > 0, "Must return hydrated outgoingsGrid in pure_relational");
});

test("Cat23A.7 (A2-H7): createOutgoingExpenseCategoryDirect blocks reconciled months before inserting & forces projection", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23701) });
  const h = makeStrictHarness(f);

  await assert.rejects(
    () =>
      createOutgoingExpenseCategoryDirect({
        clientName: f.clientName,
        clientSheetId: f.clientSheetId,
        category: "Blocked Software",
        monthlyAmounts: { G: 500 },
        reconciledColLetters: new Set(["G"]),
      }),
    /reconciled month/i
  );
  const orphan = h.supabase.__getRows("pulse_outgoing_items").find((r) => r.name === "Blocked Software");
  assert.equal(orphan, undefined, "Must reject reconciled month before inserting expense metadata row");
});

test("Cat23A.8 (A2-H8): saveCashBankBreakdownDirect passes confirmFormulaOverride & propagates failures before saving breakdown", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23801) });
  const ym0 = computeFyCalendar(f.tables.tenant_key_info[0].fy_start_date).months[0].ym;
  f.tables.pulse_cash_adjustments = [
    {
      id: makeSyntheticUuid(23802),
      client_id: f.clientId,
      client_name: f.clientName,
      sheet_row_num: 36,
      sheet_col_idx: 1,
      period_ym: ym0,
      line_key: "actual_closing",
      raw_value: "=IMPORTRANGE(\"ext\",\"A1\")",
      formula: "=IMPORTRANGE(\"ext\",\"A1\")",
      numeric_value: 999,
      cell_note: "",
    },
  ];
  const h = makeStrictHarness(f);
  const res = await saveCashBankBreakdownDirect({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    monthKey: ym0,
    accounts: [{ name: "Main", amount: 2500 }],
    userEmail: "admin@test.com",
  });
  assert.equal(res.handled, true);
  assert.equal(res.success, true);
  assert.equal(res.total, 2500);
  const saved = h.supabase.__getRows("pulse_cash_bank_balances");
  assert.equal(saved.length, 1);
});

test("Cat23A.9 (A2-H9): updateCellNoteDirect preserves other months' field_notes & syncs contractor entries on Outgoings", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(23901) });
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {};
  const months = computeFyCalendar(f.tables.tenant_key_info[0].fy_start_date).months;
  f.tables.pulse_outgoing_items = [
    {
      id: makeSyntheticUuid(23902),
      client_id: f.clientId,
      section: "contractor",
      sheet_row_num: 13,
      name: "Alice Contractor",
      monthly_amounts: { 6: 500, 7: 600 },
      monthly_ym_amounts: { [months[0].ym]: 500, [months[1].ym]: 600 },
      cell_notes: {},
      field_notes: { [`ym:${months[1].ym}`]: "Keep month 2 note" },
      custom_formulas: {},
      field_formulas: {},
      raw_scalars: {},
    },
  ];
  const h = makeStrictHarness(f);
  const res = await updateCellNoteDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    targetTab: "Outgoings",
    rowNum: 13,
    colIdx: 6,
    note: "User contractor note {ignore}",
  });
  assert.equal(res.handled, true);
  assert.equal(res.success, true);
  const row = h.supabase.__getRows("pulse_outgoing_items").find((r) => r.sheet_row_num === 13);
  assert.equal(row.field_notes[`ym:${months[1].ym}`], "Keep month 2 note", "Other month's field_notes must be preserved");
  assert.equal(row.field_notes[`ym:${months[0].ym}`], "User contractor note ignore");
  const entries = h.supabase.__getRows("pulse_contractor_entries");
  assert.ok(entries.length >= 1, "Contractor entries must sync on Outgoings note edit");
});

test("Cat23A.10 (A2-H10): updateOutgoingNoteDirect preserves out-of-window historical monthly_ym_amounts", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(231001) });
  const ym0 = computeFyCalendar(f.tables.tenant_key_info[0].fy_start_date).months[0].ym;
  f.tables.pulse_outgoing_items = [
    {
      id: makeSyntheticUuid(231002),
      client_id: f.clientId,
      section: "expense",
      sheet_row_num: 126,
      name: "Travel",
      monthly_amounts: { 6: 300 },
      monthly_ym_amounts: { "2023-01": 999, [ym0]: 300 },
      cell_notes: {},
      field_notes: {},
      custom_formulas: {},
      field_formulas: {},
      raw_scalars: {},
    },
  ];
  const h = makeStrictHarness(f);
  await updateOutgoingNoteDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    cellRef: "G126",
    blocks: [{ appId: "MANUAL-EXP-1", amount: 350, recDate: "05-May-26", payDate: "05-May-26", description: "Flight" }],
    canViewSalaries: true,
  });
  const row = h.supabase.__getRows("pulse_outgoing_items").find((r) => r.sheet_row_num === 126);
  assert.equal(row.monthly_ym_amounts["2023-01"], 999, "Prior-FY out-of-window monthly_ym_amounts must be preserved");
});

test("Cat23A.11 (A2-H11): updateJobFieldDirect & updateJobFieldsDirect forward formulaOverridesToAdd in retainer paths", () => {
  const src = fs.readFileSync(path.join(SERVICES_DIR, "relationalWorkspaceJobsCoreService.js"), "utf8");
  const matches = src.match(/formulaOverridesToAdd:\s*overridesToRecord/g) || [];
  assert.ok(matches.length >= 6, "All mutateProjectedGridFn paths including retainer provisioning/split must forward formulaOverridesToAdd");
});

test("Cat23A.12 (A3-H1): createTriageJobDirect passes useJobCostingCols: isJobCosting to createFixedRetainerJobDirect", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(231201) });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.tenant_key_info[0].job_costing_style = "JobCosting";
  const h = makeStrictHarness(f);

  const res = await createTriageJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    alert: { type: "crm", sheetName: "CRMComp", mode: "Confirmed" },
    option: {
      newJobData: {
        clientName: "Triage JC",
        jobName: "Triage Retainer",
        projectType: "Retainer",
        revenue: 2000,
        startDate: "01-May-26",
        endDate: "31-Jul-26",
      },
    },
  });
  assert.equal(res.handled, true);
  assert.equal(res.success, true);
  const created = h.supabase.__getRows("pulse_jobs").find((j) => j.job_name === "Triage Retainer");
  assert.equal(created?.is_job_costing, true, "Fixed retainer created from triage must honor JobCosting style");
});

test("Cat23A.13 (A3-H2): readDirCompAlerts & readCRMCompAlerts overlay tenant_key_info onto stale master_key_info_grid", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(231301), clientName: "CRM Triage Overlay Co" });
  f.tables.clients[0].master_mode = "supabase";
  f.tables.clients[0].comparison_exec_mode = "relational";
  // Intentionally leave master_key_info_grid stale with NO CRM tool and wrong directCostsMode
  const futureIso = new Date(Date.now() + 60_000).toISOString();
  const crmListSeed = Array.from({ length: 4 }, () => new Array(145).fill(""));
  crmListSeed[1][0] = "Other";
  crmListSeed[1][27] = "Client";
  crmListSeed[1][28] = "Job name";
  crmListSeed[1][29] = "Project code";
  crmListSeed[1][30] = "Revenue";
  crmListSeed[1][31] = "Direct costs";
  crmListSeed[1][32] = "Start date";
  crmListSeed[1][33] = "End date";
  crmListSeed[1][34] = "Likelihood";
  crmListSeed[1][35] = "Status";
  crmListSeed[1][36] = "Project / retainer";
  crmListSeed[1][107] = "Likelihood 100%";
  const pipeListHdrs = [
    "Client", "Job name", "Project code",
    "Revenue (Proj total / Ongoing pm) - excl VAT",
    "Direct costs (Proj total / Ongoing pm) - excl VAT",
    "Start date", "End date", "% likel.", "Status", "Project / retainer",
  ];
  for (let hi = 0; hi < pipeListHdrs.length; hi++) crmListSeed[2][124 + hi] = pipeListHdrs[hi];

  const crmCompSeed = Array.from({ length: 6 }, () => new Array(215).fill(""));
  crmCompSeed[1][0] = 60;
  crmCompSeed[1][1] = "Pipeline";
  crmCompSeed[1][2] = 44000;
  crmCompSeed[1][4] = true;
  crmCompSeed[4][0] = "Project code";
  crmCompSeed[4][1] = "Client";
  crmCompSeed[4][2] = "Job name";
  crmCompSeed[4][3] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  crmCompSeed[4][4] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
  crmCompSeed[4][5] = "Start date";
  crmCompSeed[4][6] = "End date";
  crmCompSeed[4][7] = "% likel.";
  crmCompSeed[4][8] = "Project / retainer";
  crmCompSeed[4][9] = "VAT?";
  crmCompSeed[4][23] = "Client";
  crmCompSeed[4][24] = "Job name";
  crmCompSeed[4][25] = "Project code";
  crmCompSeed[4][26] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  crmCompSeed[4][27] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
  crmCompSeed[4][28] = "Start date";
  crmCompSeed[4][29] = "End date";
  crmCompSeed[4][30] = "% likel.";
  crmCompSeed[4][31] = "Status";
  crmCompSeed[4][32] = "Project / retainer";
  for (let c = 0; c < 10; c++) {
    crmCompSeed[4][40 + c] = crmCompSeed[4][c];
    crmCompSeed[4][150 + c] = crmCompSeed[4][c];
  }

  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      master_key_info_grid: [[""]],
      data_chg_alert_grid: [],
      crm_raw_headers: [
        "Client", "Job name", "Project code", "Revenue", "Direct costs",
        "Start date", "End date", "Likelihood", "Status", "Project / retainer",
      ],
      crm_list_config: { headerRows: crmListSeed },
      crm_comp_controls: { headerRows: crmCompSeed },
      updated_at: "2020-01-01T00:00:00.000Z",
    },
  ];
  f.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(231310),
      client_id: f.clientId,
      client_name: f.clientName,
      external_id: "HS-1",
      sheet_row_num: 2,
      deal_name: "Website",
      company_name: "Acme",
      project_code: "HS-1",
      revenue: 1000,
      direct_costs: 0,
      sort_order: 1,
      raw_row: ["Acme", "Website", "HS-1", 1000, 0, 46341, 46356, 0.5, "Open", "Project"],
    },
  ];
  f.tables.tenant_key_info[0].crm_tool = "HubSpot";
  f.tables.tenant_key_info[0].crm_drives = "PipeAndConf";
  f.tables.tenant_key_info[0].updated_at = "2020-01-01T00:00:00.000Z";
  f.tables.pulse_jobs[0].updated_at = "2020-01-01T00:00:00.000Z";
  f.tables.pulse_master_comparisons = [
    {
      id: makeSyntheticUuid(231302),
      client_id: f.clientId,
      client_name: f.clientName,
      comparison_type: "crm_comp",
      discrepancy_count: 1,
      rows_grid: [],
      computed_at: futureIso,
      updated_at: futureIso,
    },
    {
      id: makeSyntheticUuid(231303),
      client_id: f.clientId,
      client_name: f.clientName,
      comparison_type: "dir_comp",
      discrepancy_count: 0,
      rows_grid: [],
      computed_at: futureIso,
      updated_at: futureIso,
    },
    {
      id: makeSyntheticUuid(231306),
      client_id: f.clientId,
      client_name: f.clientName,
      comparison_type: "inv_comp",
      discrepancy_count: 0,
      rows_grid: [],
      computed_at: futureIso,
      updated_at: futureIso,
    },
  ];
  f.tables.pulse_discrepancies = [
    {
      id: makeSyntheticUuid(231307),
      client_id: f.clientId,
      client_name: f.clientName,
      domain: "dir",
      side: "meta",
      crm_mode: "",
      row_index: -1,
      is_flagged: false,
      app_snapshot: { dirDiscrepancyCount: 0 },
      pulse_snapshot: {},
      discrepancy_flags: {},
      computed_at: futureIso,
    },
    {
      id: makeSyntheticUuid(231305),
      client_id: f.clientId,
      client_name: f.clientName,
      domain: "crm",
      side: "meta",
      crm_mode: "Pipeline",
      row_index: -1,
      is_flagged: false,
      app_snapshot: { crmDiscrepancyCount: 1 },
      pulse_snapshot: {},
      discrepancy_flags: {},
      computed_at: futureIso,
    },
    {
      id: makeSyntheticUuid(231304),
      client_id: f.clientId,
      client_name: f.clientName,
      domain: "crm",
      side: "app_vs_pulse",
      crm_mode: "Pipeline",
      row_index: 0,
      is_flagged: true,
      app_snapshot: { dealId: "HS-1", client: "Acme", job: "Website", startDate: "01-May-26", endDate: "31-May-26", revenue: 1000, likelihood: 0.5 },
      pulse_snapshot: { code: "" },
      discrepancy_flags: { missingInDash: true },
      computed_at: futureIso,
    },
  ];
  const h = makeStrictHarness(f);
  const dirAlerts = await readDirCompAlerts(h.rawSheets, f.masterSheetId);
  assert.ok(Array.isArray(dirAlerts));
  const crmAlerts = await readCRMCompAlerts(h.rawSheets, f.masterSheetId, "Pipeline", ["crmPipeDashDiscr"], f.masterSheetId);
  assert.ok(Array.isArray(crmAlerts) && crmAlerts.length === 1, "CRM alerts must read HubSpot from tenant_key_info overlay even when master_key_info_grid is empty");
});

test("Cat23A.14 (A3-H3): hydrateLiveReconPeriodGrid preserves slot_index=null & slotIndex>=3 without collisions", () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(231401) });
  const jobId = f.tables.pulse_jobs[0].id;
  const blankGrid = Array.from({ length: 110 }, () => new Array(70).fill(""));
  const res = hydrateLiveReconPeriodGrid({
    monthKey: "2605",
    valuesGrid: blankGrid,
    jobsBundle: {
      confirmedJobs: [{ ...f.tables.pulse_jobs[0], start_date: "01-May-26", end_date: "31-May-26", sheet_row_num: null }],
      invoices: [
        { id: makeSyntheticUuid(231410), job_id: jobId, row_offset: 0, slot_index: null, amount: 111, invoice_ref: "INV-NULL-1", send_date: "05-May-26", days_to_pay: 0, status: "Sent" },
        { id: makeSyntheticUuid(231411), job_id: jobId, row_offset: 0, slot_index: null, amount: 222, invoice_ref: "INV-NULL-2", send_date: "10-May-26", days_to_pay: 0, status: "Sent" },
        { id: makeSyntheticUuid(231412), job_id: jobId, row_offset: 0, slot_index: 3, amount: 333, invoice_ref: "INV-SLOT-3", send_date: "15-May-26", days_to_pay: 0, status: "Sent" },
      ],
      expenses: [],
      retainerPeriods: [],
      tenantKeyInfo: f.tables.tenant_key_info[0],
    },
    tenantKeyInfo: f.tables.tenant_key_info[0],
  });
  const revSectionRows = (res || []).slice(4, 15).filter((r) => r?.[37]);
  const refs = revSectionRows.map((r) => r[37]);
  assert.deepEqual(refs, ["INV-NULL-1", "INV-NULL-2", "INV-SLOT-3"]);
});

test("Cat23A.15 (A3-H4): loadInitialTaxSetupData ignores default Cash template values (50000/0) when pulse_cash_adjustments has no rows", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(231501) });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.pulse_cash_adjustments = [];
  f.tables.pulse_nb_to_find[0].cash_rollups = {
    rowCount: 40,
    rows: { 18: { 9: 50000 }, 20: { 1: 0, 2: 0, 3: 0, 4: 0 } },
  };
  makeStrictHarness(f);
  const res = await loadInitialTaxSetupData({ clientName: f.clientName, masterSheetId: f.masterSheetId });
  assert.equal(res.vatSlots?.[0]?.existingAmount, null, "Must not treat default 0 on Cash!B21 as explicit saved tax");
});

test("Cat23A.16 (A3-H5): syncAllExternalSheetLinks works on pure_relational clients with client_sheet_id = null", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(231601) });
  f.tables.clients[0].client_sheet_id = null;
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.tenant_key_info[0].external_sheet_linking = "Yes";
  f.tables.pulse_jobs[0].extra_fields = {
    _externalLinks: {
      revenue: { spreadsheetId: "1ExtSheetId1234567890123456", sheetName: "Forecast", cellRef: "B4", lastValue: 1000 },
    },
  };
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
    },
  ];
  const h = makeStrictHarness(f, {
    sheetsBooks: {
      "1ExtSheetId1234567890123456": {
        tabs: {
          Forecast: { sheetId: 1, values: [["", ""], ["", ""], ["", ""], ["", 9000]] },
        },
      },
    },
  });
  globalThis._pulseSheetsCredPool[0].rawSheets = h.rawSheets;
  const res = await syncAllExternalSheetLinks({ sheets: h.rawSheets });
  assert.equal(res.checked, 1);
  assert.equal(res.updated, 1);
  assert.equal(h.supabase.__getRows("pulse_jobs")[0].revenue, 9000);
});

test("Cat23A.17 (A3-H6): applyBlankCodePipelineMatchesDirect pre-validates atomically and supports rows > 200", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(231701) });
  f.tables.pulse_jobs = [
    { ...f.tables.pulse_jobs[0], id: makeSyntheticUuid(231710), tab_type: "pipeline", sheet_row_num: 250, project_code: "" },
  ];
  const h = makeStrictHarness(f);

  // If second item fails to resolve, ZERO rows may be mutated
  const failRes = await applyBlankCodePipelineMatchesDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    matches: [
      { pipelineRow: 250, projectCode: "CODE-250" },
      { pipelineRow: 260, projectCode: "MISSING" },
    ],
  });
  assert.equal(failRes.handled, false);
  assert.equal(h.supabase.__getRows("pulse_jobs")[0].project_code, "", "No partial write before invalid match check");

  // Valid row 250 > 200 succeeds
  const okRes = await applyBlankCodePipelineMatchesDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    matches: [{ pipelineRow: 250, projectCode: "CODE-250" }],
  });
  assert.equal(okRes.handled, true);
  assert.equal(okRes.appliedCount, 1);
  assert.equal(h.supabase.__getRows("pulse_jobs")[0].project_code, "CODE-250");
});

test("Cat23A.18 (A3-H7): pullBudgetSetupData falls back to master_starter_pl_grid[81][16..27] when key_info_extra lacks flags", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(231801) });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.tenant_key_info[0].fy_start_date = "2026-11-01";
  f.tables.tenant_key_info[0].key_info_extra = {};
  const grid = Array.from({ length: 82 }, () => []);
  grid[81] = new Array(28).fill("");
  grid[81][16] = true;
  grid[81][17] = true;
  grid[81][18] = false;
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      master_starter_pl_grid: grid,
    },
  ];
  makeStrictHarness(f);

  const res = await pullBudgetSetupData({ clientName: f.clientName, masterSheetId: f.masterSheetId });
  assert.equal(res.fy1Months?.[0]?.isHistorical, true);
  assert.equal(res.fy1Months?.[1]?.isHistorical, true);
  assert.equal(res.fy1Months?.[2]?.isHistorical, false);
});

test("Cat23A.19 (B2-H4): applyNarrativeToSlidesNative_ preserves native square bullets & existing box geometry in-place, repairs #161b2e & uses donor only when box missing", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(231901) });
  f.tables.clients[0].metadata = { mgmtReportsFolderUrl: "https://drive.google.com/drive/folders/folderB2H4" };
  f.tables.users = [
    { email: "admin@test.com", full_name: "Admin", role: "Admin", assigned_clients: ["*"], status: "Active", sheet_row_index: 2 },
  ];
  const ownedPresId = "1OwnedPresB2H4_1234567890";
  const donorPresId = "1DonorPresB2H4_1234567890";
  f.tables.system_config = [
    {
      key: "eom_reporting_control_state",
      value: {
        configsByClient: { [f.clientName]: { folderUrl: "https://drive.google.com/drive/folders/folderB2H4" } },
        reportsLogByClient: {
          [f.clientName]: [
            { month: "2026-10", reportUrl: `https://docs.google.com/presentation/d/${ownedPresId}/edit` },
            { month: "2026-09", reportUrl: `https://docs.google.com/presentation/d/${donorPresId}/edit` },
          ],
        },
        narrativeDrafts: {},
      },
    },
  ];
  makeStrictHarness(f);
  globalThis._pulseSheetsCredPool[0].rawDrive = {
    files: {
      list: async () => ({ data: { files: [] } }),
      get: async ({ fileId }) => ({ data: { id: fileId, trashed: false, parents: ["folderB2H4"] } }),
    },
  };
  const batchReqs = [];
  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async ({ presentationId }) => {
        if (presentationId === donorPresId) {
          return {
            data: {
              slides: [
                {
                  objectId: "donorS1",
                  pageElements: [
                    {
                      objectId: "donorBox1",
                      size: { width: { magnitude: 1900000, unit: "EMU" }, height: { magnitude: 2000000, unit: "EMU" } },
                      transform: { scaleX: 1, scaleY: 1, translateX: 6500000, translateY: 1900000, unit: "EMU" },
                      shape: { text: { textElements: [{ textRun: { content: "Donor clean text", style: { fontFamily: "Kumbh Sans", fontSize: { magnitude: 10, unit: "PT" } } } }] } },
                    },
                  ],
                },
              ],
            },
          };
        }
        return {
          data: {
            slides: [
              // Slide 1: Existing box with legacy #161b2e color + corrupted slide number box -> repaired IN-PLACE without moving!
              {
                objectId: "curS1",
                pageElements: [
                  {
                    objectId: "corruptBox1",
                    size: { width: { magnitude: 1800000, unit: "EMU" }, height: { magnitude: 1800000, unit: "EMU" } },
                    transform: { scaleX: 1, scaleY: 1, translateX: 5000000, translateY: 1200000, unit: "EMU" },
                    shape: {
                      text: {
                        textElements: [
                          {
                            textRun: {
                              content: "Old legacy text\n",
                              style: { foregroundColor: { opaqueColor: { rgbColor: { red: 0x16 / 255, green: 0x1b / 255, blue: 0x2e / 255 } } } },
                            },
                          },
                        ],
                      },
                    },
                  },
                  {
                    objectId: "curSlideNum1",
                    size: { width: { magnitude: 40 * 12700, unit: "EMU" }, height: { magnitude: 20 * 12700, unit: "EMU" } },
                    transform: { scaleX: 1, scaleY: 1, translateX: 620 * 12700, translateY: 370 * 12700, unit: "EMU" },
                    shape: {
                      text: {
                        textElements: [
                          {
                            textRun: {
                              content: "16",
                              style: { foregroundColor: { opaqueColor: { rgbColor: { red: 0x16 / 255, green: 0x1b / 255, blue: 0x2e / 255 } } } },
                            },
                          },
                        ],
                      },
                    },
                  },
                ],
              },
              // Slide 2: Clean detail slide with existing native square bullet -> preserve in-place + inherit 10pt Kumbh Sans!
              {
                objectId: "curS2",
                pageElements: [
                  {
                    objectId: "intactDetailBox2",
                    size: { width: { magnitude: 1800000, unit: "EMU" }, height: { magnitude: 1800000, unit: "EMU" } },
                    transform: { scaleX: 1, scaleY: 1, translateX: 5000000, translateY: 1200000, unit: "EMU" },
                    shape: {
                      text: {
                        textElements: [
                          { startIndex: 0, endIndex: 13, paragraphMarker: { bullet: { listId: "L1", nestingLevel: 0 } }, textRun: { content: "Prior bullet\n", style: { fontFamily: "Kumbh Sans", fontSize: { magnitude: 10, unit: "PT" } } } },
                        ],
                      },
                    },
                  },
                ],
              },
              // Slide 3: No existing narrative box -> uses donor geometry when creating a fresh box
              {
                objectId: "curS3",
                pageElements: [],
              },
            ],
          },
        };
      },
      pages: { getThumbnail: async () => ({ data: { contentUrl: "" } }) },
      batchUpdate: async ({ requestBody }) => {
        batchReqs.push(...(requestBody.requests || []));
        return { data: {} };
      },
    },
  };

  const prevSecret = process.env.REPORTING_WEBAPP_SECRET;
  delete process.env.REPORTING_WEBAPP_SECRET;
  try {
    const { req, res } = createMockReqRes({
      sessionUser: { email: "admin@test.com", isAdmin: true, role: "Admin" },
      body: {
        clientName: f.clientName,
        reportMonthKey: "2026-10",
        presentationId: ownedPresId,
        donorPresentationId: donorPresId,
        slideUpdates: [
          { slideNumber: 1, newText: "• Repaired narrative line.", isTakeawaysSlide: false },
          { slideNumber: 2, newText: "• Preserved native square bullet.\n• The flag: Watch margin.", isTakeawaysSlide: false },
          { slideNumber: 3, newText: "• Fresh box on empty slide.", isTakeawaysSlide: false },
        ],
      },
    });
    await handleEomApplyNarrativeToDeck(req, res, null);
    assert.equal(res.statusCode, 200);
    // Slide 1: corruptBox1 repaired IN-PLACE (never deleted or moved to donor translateX: 6500000) & slide number color repaired
    assert.equal(batchReqs.some((r) => r.deleteObject?.objectId === "corruptBox1"), false);
    assert.ok(batchReqs.some((r) => r.updateTextStyle?.objectId === "corruptBox1" && r.updateTextStyle?.style?.foregroundColor?.opaqueColor?.themeColor === "DARK1"));
    assert.ok(batchReqs.some((r) => r.updateShapeProperties?.objectId === "corruptBox1" && r.updateShapeProperties?.shapeProperties?.autofit?.autofitType === "NONE"));
    assert.ok(batchReqs.some((r) => r.updatePageElementTransform?.objectId === "corruptBox1" && r.updatePageElementTransform?.applyMode === "ABSOLUTE" && r.updatePageElementTransform?.transform?.translateX === 5000000 && r.updatePageElementTransform?.transform?.translateY === 1200000));
    assert.ok(batchReqs.some((r) => r.updateTextStyle?.objectId === "curSlideNum1"));
    // Slide 2: preserved native bullets in-place (NO deleteParagraphBullets / createParagraphBullets on intactDetailBox2) & inherited Kumbh Sans 10pt
    assert.equal(batchReqs.some((r) => r.deleteParagraphBullets?.objectId === "intactDetailBox2"), false);
    assert.equal(batchReqs.some((r) => r.createParagraphBullets?.objectId === "intactDetailBox2"), false);
    assert.ok(batchReqs.some((r) => r.updateTextStyle?.objectId === "intactDetailBox2" && r.updateTextStyle?.style?.fontFamily === "Kumbh Sans" && r.updateTextStyle?.style?.fontSize?.magnitude === 10));
    // Slide 3: no existing box -> donor geometry used for createShape
    assert.ok(batchReqs.some((r) => r.createShape?.elementProperties?.pageObjectId === "curS3" && r.createShape?.elementProperties?.transform?.translateX === 6500000));
  } finally {
    if (prevSecret === undefined) delete process.env.REPORTING_WEBAPP_SECRET;
    else process.env.REPORTING_WEBAPP_SECRET = prevSecret;
  }
});
