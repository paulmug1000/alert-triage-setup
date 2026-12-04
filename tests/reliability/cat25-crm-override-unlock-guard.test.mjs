import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache, invalidateMasterEngineCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { memoryCache } = await import("../../services/cacheService.js");

const {
  updateJobFieldDirect,
  updateJobFieldsDirect,
  markPipelineAlreadyConfirmedDirect,
} = await import("../../services/relationalWorkspaceService.js");
const {
  confirmPortalJobDirect,
  unconfirmPortalJobDirect,
} = await import("../../services/relationalPortalJobsService.js");

function makeStrictHarness(fixture) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalMasterCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();

  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
}

function buildCrmFixture({ crmTool = "HubSpot", crmDrives = "PipeAndConf" } = {}) {
  const f = buildPureRelationalPhase9TenantFixture();
  const grid = f.tables.pulse_financial_configs[0].client_key_info_grid;
  while (grid.length <= 8) grid.push([]);
  while (grid[7].length <= 16) grid[7].push("");
  while (grid[8].length <= 16) grid[8].push("");
  grid[7][16] = crmTool;
  grid[8][16] = crmDrives;

  // Also set metadata so tenant metadata matches KeyInfo!Q8:Q9
  f.tables.clients[0].metadata.crmTool = crmTool;
  f.tables.clients[0].metadata.crmDrives = crmDrives;
  f.tables.tenant_key_info[0].crm_tool = crmTool;
  f.tables.tenant_key_info[0].crm_drives = crmDrives;

  // Add a Confirmed CRM job with NO real invoices (so unconfirmPortalJobDirect can test CRM unlock/override)
  const crmConfNoInvId = makeSyntheticUuid(9891);
  f.tables.pulse_jobs.push({
    ...f.tables.pulse_jobs[0],
    id: crmConfNoInvId,
    tab_type: "confirmed",
    sort_order: 4,
    sheet_row_num: 4,
    sheet_child_row_count: 0,
    customer_name: "Gamma CRM Co",
    job_name: "CRM Confirmed Without Invoices",
    project_code: "HS-404",
    revenue: 2500,
    direct_costs: 500,
    recharged_expenses: 0,
    raw_scalars: {
      "0": "Gamma CRM Co",
      "1": "CRM Confirmed Without Invoices",
      "2": "HS-404",
      "32": 2500,
      "33": 500,
      "34": "Yes",
      "35": "Project",
      "36": "1-Nov-2026",
      "37": "30-Nov-2026",
    },
    custom_formulas: {},
    extra_fields: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

  // Add a non-CRM Confirmed job (blank project_code) so non-CRM edits stay unrestricted
  const nonCrmConfId = makeSyntheticUuid(9892);
  f.tables.pulse_jobs.push({
    ...f.tables.pulse_jobs[0],
    id: nonCrmConfId,
    tab_type: "confirmed",
    sort_order: 5,
    sheet_row_num: 5,
    sheet_child_row_count: 0,
    customer_name: "Delta Manual Ltd",
    job_name: "Manual Non-CRM Job",
    project_code: "",
    revenue: 4000,
    direct_costs: 800,
    recharged_expenses: 0,
    raw_scalars: {
      "0": "Delta Manual Ltd",
      "1": "Manual Non-CRM Job",
      "32": 4000,
      "33": 800,
      "34": "Yes",
      "35": "Project",
      "36": "1-Nov-2026",
      "37": "30-Nov-2026",
    },
    custom_formulas: {},
    extra_fields: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

  return { f, crmConfNoInvId, nonCrmConfId };
}

test("Cat25 CRM Override Unlock Guard: updateJobFieldDirect blocks locked fields for non-admins/unconfirmed admins, exempts Confirmed Col R, allows admin crmOverride, and leaves non-CRM jobs unrestricted", async () => {
  const { f, nonCrmConfId } = buildCrmFixture({ crmTool: "HubSpot", crmDrives: "PipeAndConf" });
  const h = makeStrictHarness(f);

  // 1. Non-admin passing crmOverride: true fails closed with 403 (Zero Sheets calls)
  const nonAdminRes = await updateJobFieldDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    targetCol: "AG",
    targetRow: 3,
    jobUuid: f.jobConfId,
    rowOffset: 0,
    safeValue: "9999",
    isSysAdmin: false,
    crmOverride: true,
  });
  assert.equal(nonAdminRes.handled, true);
  assert.equal(nonAdminRes.success, false);
  assert.equal(nonAdminRes.statusCode, 403);
  assert.equal(nonAdminRes.requiresCrmOverride, undefined);

  // 2. Admin without crmOverride receives 400 + requiresCrmOverride: true
  const unconfirmedAdminRes = await updateJobFieldDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    targetCol: "AG",
    targetRow: 3,
    jobUuid: f.jobConfId,
    rowOffset: 0,
    safeValue: "9999",
    isSysAdmin: true,
    crmOverride: false,
  });
  assert.equal(unconfirmedAdminRes.handled, true);
  assert.equal(unconfirmedAdminRes.success, false);
  assert.equal(unconfirmedAdminRes.statusCode, 400);
  assert.equal(unconfirmedAdminRes.requiresCrmOverride, true);

  let confJobRow = h.supabase.__getRows("pulse_jobs").find((j) => j.id === f.jobConfId);
  assert.equal(confJobRow.revenue, 5000, "Rejected CRM edits must not mutate revenue");

  // 3. Confirmed Col R (Recharged expenses) stays editable even for non-admin without crmOverride
  const rechRes = await updateJobFieldDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    targetCol: "R",
    targetRow: 3,
    jobUuid: f.jobConfId,
    rowOffset: 0,
    safeValue: "250",
    isSysAdmin: false,
    crmOverride: false,
  });
  assert.equal(rechRes.handled, true);
  assert.equal(rechRes.success, true);
  assert.equal(rechRes.crmOverrideUsed, undefined);
  confJobRow = h.supabase.__getRows("pulse_jobs").find((j) => j.id === f.jobConfId);
  assert.equal(confJobRow.recharged_expenses, 250);

  // 4. SysAdmin with crmOverride: true succeeds and can edit core fields AND project_code (Col C)
  const adminOverrideRes = await updateJobFieldDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    targetCol: "C",
    targetRow: 3,
    jobUuid: f.jobConfId,
    rowOffset: 0,
    safeValue: "P9-001-OVERRIDDEN",
    isSysAdmin: true,
    crmOverride: true,
  });
  assert.equal(adminOverrideRes.handled, true);
  assert.equal(adminOverrideRes.success, true);
  assert.equal(adminOverrideRes.crmOverrideUsed, true);
  confJobRow = h.supabase.__getRows("pulse_jobs").find((j) => j.id === f.jobConfId);
  assert.equal(confJobRow.project_code, "P9-001-OVERRIDDEN");

  // 5. Non-CRM job (blank project_code) stays unrestricted even for non-admin without crmOverride
  const nonCrmRes = await updateJobFieldDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    targetCol: "B",
    targetRow: 5,
    jobUuid: nonCrmConfId,
    rowOffset: 0,
    safeValue: "Manual Job Renamed",
    isSysAdmin: false,
    crmOverride: false,
  });
  assert.equal(nonCrmRes.handled, true);
  assert.equal(nonCrmRes.success, true);
  assert.equal(nonCrmRes.crmOverrideUsed, undefined);

  assert.equal(h.rawSheets.__calls.length, 0, "Expected pure relational path with zero Sheets API calls");
});

test("Cat25 CRM Override Unlock Guard: updateJobFieldsDirect exempts Confirmed Col R + ofWhichRechgd/costMonth, blocks locked invoice/field mutations without admin override, and succeeds with admin crmOverride", async () => {
  const { f } = buildCrmFixture({ crmTool: "HubSpot", crmDrives: "PipeAndConf" });
  const h = makeStrictHarness(f);

  const existingInvPayload = {
    rowNum: 3,
    slotNum: 1,
    ref: "INV-9001",
    amount: "5000",
    sentDate: "15-Nov-2026",
    daysToPay: 30,
    status: "Sent",
    ofWhichRechgd: "300",
    costMonth: "Nov-26",
  };

  // 1. Editing Confirmed Col R + invoice ofWhichRechgd/costMonth ONLY succeeds without crmOverride (even non-admin)
  const rechOnlyRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    rowNum: 3,
    jobUuid: f.jobConfId,
    normalizedUpdates: [{ _coord: { colLetters: "R", rowNum: 3 }, value: "300" }],
    hasInvoices: true,
    invoices: [existingInvPayload],
    isSysAdmin: false,
    crmOverride: false,
  });
  assert.equal(rechOnlyRes.handled, true);
  assert.equal(rechOnlyRes.success, true);
  assert.equal(rechOnlyRes.crmOverrideUsed, undefined);

  // 2. Changing an invoice amount without crmOverride -> 403 for non-admin, 400 + requiresCrmOverride for admin
  const changedAmtInvoice = { ...existingInvPayload, amount: "5200" };
  const invNonAdminRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    rowNum: 3,
    jobUuid: f.jobConfId,
    normalizedUpdates: [],
    hasInvoices: true,
    invoices: [changedAmtInvoice],
    isSysAdmin: false,
    crmOverride: true,
  });
  assert.equal(invNonAdminRes.handled, true);
  assert.equal(invNonAdminRes.success, false);
  assert.equal(invNonAdminRes.statusCode, 403);

  const invAdminUnconfirmedRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    rowNum: 3,
    jobUuid: f.jobConfId,
    normalizedUpdates: [],
    hasInvoices: true,
    invoices: [changedAmtInvoice],
    isSysAdmin: true,
    crmOverride: false,
  });
  assert.equal(invAdminUnconfirmedRes.handled, true);
  assert.equal(invAdminUnconfirmedRes.success, false);
  assert.equal(invAdminUnconfirmedRes.statusCode, 400);
  assert.equal(invAdminUnconfirmedRes.requiresCrmOverride, true);

  // 3. Changing core fields + invoice amount WITH isSysAdmin: true + crmOverride: true succeeds
  const invAdminOverrideRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    rowNum: 3,
    jobUuid: f.jobConfId,
    normalizedUpdates: [
      { _coord: { colLetters: "AG", rowNum: 3 }, value: "5200" },
      { _coord: { colLetters: "C", rowNum: 3 }, value: "P9-001-EDITED" },
    ],
    hasInvoices: true,
    invoices: [changedAmtInvoice],
    isSysAdmin: true,
    crmOverride: true,
  });
  assert.equal(invAdminOverrideRes.handled, true);
  assert.equal(invAdminOverrideRes.success, true);
  assert.equal(invAdminOverrideRes.crmOverrideUsed, true);

  const updatedJob = h.supabase.__getRows("pulse_jobs").find((j) => j.id === f.jobConfId);
  assert.equal(updatedJob.revenue, 5200);
  assert.equal(updatedJob.project_code, "P9-001-EDITED");
  assert.equal(h.rawSheets.__calls.length, 0);
});

test("Cat25 CRM Override Unlock Guard: confirm, markAlreadyConfirmed, and unconfirm block CRM deals unless admin crmOverride is true", async () => {
  // Part A: markPipelineAlreadyConfirmedDirect & unconfirmPortalJobDirect
  {
    const { f, crmConfNoInvId } = buildCrmFixture({ crmTool: "HubSpot", crmDrives: "PipeAndConf" });
    const h = makeStrictHarness(f);

    // Non-admin trying markPipelineAlreadyConfirmedDirect with crmOverride: true -> throws 403/400 Error
    await assert.rejects(
      () =>
        markPipelineAlreadyConfirmedDirect({
          clientSheetId: f.clientSheetId,
          clientName: f.clientName,
          rowNum: 3,
          jobUuid: f.jobPipeId,
          isSysAdmin: false,
          crmOverride: true,
        }),
      (err) => Number(err?.statusCode) === 400 && /HubSpot/i.test(err?.message || "")
    );

    // Admin with crmOverride: true succeeds
    const markOk = await markPipelineAlreadyConfirmedDirect({
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      rowNum: 3,
      jobUuid: f.jobPipeId,
      updates: [{ colLetter: "B", rowNum: 3, cellRef: "B3", value: "Pipeline Opportunity (Won Override)" }],
      isSysAdmin: true,
      crmOverride: true,
    });
    assert.equal(markOk.handled, true);
    assert.equal(markOk.success, true);
    assert.equal(markOk.crmOverrideUsed, true);

    // Non-admin trying unconfirmPortalJobDirect with crmOverride: true -> blocked 400
    const unconfNonAdmin = await unconfirmPortalJobDirect({
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      confirmedRow: 4,
      jobUuid: crmConfNoInvId,
      likelihood: "60%",
      isAdmin: false,
      crmOverride: true,
    });
    assert.equal(unconfNonAdmin.handled, true);
    assert.equal(unconfNonAdmin.success, false);
    assert.equal(unconfNonAdmin.statusCode, 400);

    // Admin without crmOverride -> blocked 400
    const unconfAdminNoOverride = await unconfirmPortalJobDirect({
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      confirmedRow: 4,
      jobUuid: crmConfNoInvId,
      likelihood: "60%",
      isAdmin: true,
      crmOverride: false,
    });
    assert.equal(unconfAdminNoOverride.handled, true);
    assert.equal(unconfAdminNoOverride.success, false);
    assert.equal(unconfAdminNoOverride.statusCode, 400);

    // Admin with crmOverride: true succeeds
    const unconfOk = await unconfirmPortalJobDirect({
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      confirmedRow: 4,
      jobUuid: crmConfNoInvId,
      likelihood: "60%",
      isAdmin: true,
      crmOverride: true,
    });
    assert.equal(unconfOk.handled, true);
    assert.equal(unconfOk.success, true);
    assert.equal(unconfOk.crmOverrideUsed, true);
    assert.equal(h.rawSheets.__calls.length, 0);
  }

  // Part B: confirmPortalJobDirect
  {
    const { f } = buildCrmFixture({ crmTool: "Pipedrive", crmDrives: "Pipeline" });
    const h = makeStrictHarness(f);

    // Non-admin with crmOverride: true -> blocked 400
    const confNonAdmin = await confirmPortalJobDirect({
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      pipelineRow: 3,
      jobUuid: f.jobPipeId,
      isAdmin: false,
      crmOverride: true,
    });
    assert.equal(confNonAdmin.handled, true);
    assert.equal(confNonAdmin.success, false);
    assert.equal(confNonAdmin.statusCode, 400);

    // Admin without crmOverride -> blocked 400
    const confAdminNoOverride = await confirmPortalJobDirect({
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      pipelineRow: 3,
      jobUuid: f.jobPipeId,
      isAdmin: true,
      crmOverride: false,
    });
    assert.equal(confAdminNoOverride.handled, true);
    assert.equal(confAdminNoOverride.success, false);
    assert.equal(confAdminNoOverride.statusCode, 400);

    // Admin with crmOverride: true succeeds
    const confOk = await confirmPortalJobDirect({
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      pipelineRow: 3,
      jobUuid: f.jobPipeId,
      isAdmin: true,
      crmOverride: true,
    });
    assert.equal(confOk.handled, true);
    assert.equal(confOk.success, true);
    assert.equal(confOk.crmOverrideUsed, true);
    assert.equal(h.rawSheets.__calls.length, 0);
  }
});
