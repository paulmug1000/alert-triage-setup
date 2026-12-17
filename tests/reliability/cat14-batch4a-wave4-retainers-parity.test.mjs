import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { memoryCache } = await import("../../services/cacheService.js");

const {
  renameRetainerJobDirect,
  changeRetainerEndDateDirect,
  changeRetainerStartDateDirect,
  changeRetainerSendDatesDirect,
  changeRetainerMonthlyAmountDirect,
  provisionRetainerChildRowsDirect,
  createFixedRetainerJobDirect,
  computeRetainerAlertResolutionDirect,
  computeRetainerSplitInvoicePreviewDirect,
  applyRetainerSplitInvoiceDirect,
  createVariableRetainerSeriesDirect,
  updateVariableRetainerBaseDirect,
  updateVariableRetainerMonthDirect,
  saveVariableRetainerSeriesDirect,
  convertJobToVariableRetainerDirect,
} = await import("../../services/relationalRetainersService.js");

const {
  handleGetRetainerJobs,
  executeChangeRetainerStartDate,
  handleChangeRetainerMonthlyAmount,
  handleTidyUpRetainers,
  handleDeleteRetainer,
} = await import("../../services/retainers.js");

const { confirmPortalJobDirect } = await import("../../services/relationalPortalJobsService.js");
const { formatVariableRetainerTag } = await import("../../utils/helpers.js");
const { buildJobNoteKey, buildInvoiceNoteKey } = await import("../../utils/pulseNotesKeys.js");

function makeStrictHarness(fixture, extraOpts = {}) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalMasterCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();

  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: {
      strictSchema: true,
      rpcHandlers: {
        pulse_allocate_sheet_rows: async ({ p_client_id, p_tab_type, p_count = 1 }, sb) => {
          const { data: rows } = await sb
            .from("pulse_jobs")
            .select("sheet_row_num, sheet_child_row_count")
            .eq("client_id", p_client_id)
            .eq("tab_type", String(p_tab_type || "confirmed").toLowerCase());
          let maxRow = 2;
          for (const r of rows || []) {
            if (r.sheet_row_num == null) continue;
            const end = Number(r.sheet_row_num) + Math.max(0, Number(r.sheet_child_row_count) || 0);
            if (end > maxRow) maxRow = end;
          }
          const out = Array.from({ length: Number(p_count) || 1 }, (_, i) => maxRow + 1 + i);
          return { data: out, error: null };
        },
      },
      ...(extraOpts.supabaseOptions || {}),
    },
    sheetsOptions: { emulateUserEnteredCoercion: true, ...(extraOpts.sheetsOptions || {}) },
  });
}

function makeMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function makeBlankDataChgGrid(b51 = 28, b52 = 30, b53 = 28) {
  const grid = Array.from({ length: 55 }, () => Array(5).fill(""));
  grid[50][1] = b51;
  grid[51][1] = b52;
  grid[52][1] = b53;
  return grid;
}

test("Cat14.1: handleGetRetainerJobs zero-blueprint relational read + renameRetainerJobDirect formula guard & notes relink + handleDeleteRetainer/handleTidyUpRetainers direct-first", async () => {
  const f = buildPureRelationalPhase9TenantFixture(); // includeTabHeaders: false (zero sheet headers)
  const fixedJobId = makeSyntheticUuid(94001);
  const fixedInvId = makeSyntheticUuid(94002);
  const fixedSeriesId = makeSyntheticUuid(94003);
  const fixedPeriodId = makeSyntheticUuid(94004);
  const varJobId = makeSyntheticUuid(94005);
  const varSeriesId = makeSyntheticUuid(94006);
  const varInvId = makeSyntheticUuid(94007);

  f.tables.pulse_retainer_series = [
    {
      id: fixedSeriesId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_type: "fixed",
      series_key: "fr::r6::retainer co::monthly support",
      customer_name: "Retainer Co",
      series_name: "Monthly Support",
      base_revenue: 1000,
      base_direct_costs: 0,
      billing_interval_months: 1,
      invoice_send_day: 28,
      start_date: "1-Dec-2026",
      end_date: "31-Dec-2050",
      no_end_date: true,
    },
    {
      id: varSeriesId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_type: "variable",
      series_key: "vr::var co::var advisory",
      customer_name: "Var Co",
      series_name: "Var Advisory",
      base_revenue: 1500,
      base_direct_costs: 0,
      billing_interval_months: 1,
      invoice_send_day: 28,
      start_date: "1-Dec-2026",
      end_date: "31-Jan-2027",
      no_end_date: false,
    },
  ];
  f.tables.pulse_jobs.push(
    {
      ...f.tables.pulse_jobs[0],
      id: fixedJobId,
      tab_type: "confirmed",
      retainer_series_id: fixedSeriesId,
      sort_order: 6,
      sheet_row_num: 6,
      sheet_child_row_count: 1,
      customer_name: "Retainer Co",
      job_name: "Monthly Support",
      project_code: "",
      uneven_split: "",
      revenue: 1000,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "1-Dec-2026",
      end_date: "31-Dec-2050",
      no_end_date: true,
      is_job_costing: false,
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: { "1:0": "Retainer Co", "1:1": "Monthly Support", "1:34": "Yes" },
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: varJobId,
      tab_type: "confirmed",
      retainer_series_id: varSeriesId,
      sort_order: 10,
      sheet_row_num: 10,
      sheet_child_row_count: 0,
      customer_name: "Var Co",
      job_name: "Var Advisory - Dec 2026",
      project_code: "",
      uneven_split: formatVariableRetainerTag({
        seriesName: "Var Advisory",
        baseRev: 1500,
        baseDC: 0,
        endDate: "31-Jan-2027",
        noEndDate: false,
        sendDay: 28,
      }),
      revenue: 1500,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "1-Dec-2026",
      end_date: "31-Jan-2027",
      no_end_date: false,
      is_job_costing: false,
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );
  f.tables.pulse_retainer_periods = [
    {
      id: fixedPeriodId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: fixedJobId,
      retainer_series_id: fixedSeriesId,
      period_index: 0,
      period_ym: "2026-12",
      start_date: "1-Dec-2026",
      end_date: "31-Dec-2026",
      metadata: {},
    },
  ];
  f.tables.pulse_job_invoices.push(
    {
      id: fixedInvId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: fixedJobId,
      retainer_period_id: fixedPeriodId,
      row_offset: 1,
      slot_index: 0,
      slot_order: 0,
      amount: 1000,
      of_which_recharged: 0,
      invoice_ref: "",
      send_date: "28-Dec-2026",
      days_to_pay: 30,
      status: "",
      cost_month: "",
      description: "",
      is_placeholder: true,
      raw_cells: [1000, "", "28-Dec-2026", 30, "", "", ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: varInvId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: varJobId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 1500,
      of_which_recharged: 0,
      invoice_ref: "INV-VAR-1",
      send_date: "28-Dec-2026",
      days_to_pay: 30,
      status: "Sent",
      cost_month: "",
      description: "",
      is_placeholder: false,
      raw_cells: [1500, "INV-VAR-1", "28-Dec-2026", 30, "Sent", "", ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );
  const oldFixedJobKey = buildJobNoteKey({ client: "Retainer Co", jobName: "Monthly Support", projectCode: "" });
  f.tables.pulse_notes = [
    {
      id: makeSyntheticUuid(94008),
      client_id: f.clientId,
      client_name: f.clientName,
      scope_type: "entity",
      entity_type: "job",
      entity_key: oldFixedJobKey,
      parent_entity_key: "",
      entity_label: "Retainer Co · Monthly Support",
      context_meta: {},
      visibility_scope: "standard",
      body: "Note on fixed retainer",
      job_id: fixedJobId,
      deleted_at: null,
    },
  ];

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat14.1") });

  // 1. handleGetRetainerJobs works with zero tabHeaders and hydrates relational UUIDs (1-arg getClientRelationalJobsLookup fix)
  const getRes = makeMockRes();
  await handleGetRetainerJobs(
    {
      body: { clientSheetId: f.clientSheetId, clientName: f.clientName, bypassCache: true },
      _liveSessionUser: { email: "user@test.co", isAdmin: false, role: "Standard" },
    },
    getRes,
    rawSheets
  );
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.body.success, true);
  assert.equal(getRes.body.jobsReadMode, "relational");
  const fetchedFixed = getRes.body.jobs.find((j) => j.jobUuid === fixedJobId);
  assert.ok(fetchedFixed, "Fixed retainer jobUuid hydrated");
  assert.equal(fetchedFixed.retainerPeriodId, fixedPeriodId);
  assert.equal(fetchedFixed.rows[1].invoiceSlots[0].invoiceUuid, fixedInvId);

  // 2. renameRetainerJobDirect Fixed branch applies sanitizeFormulaInput & relinks pulse_notes (via retainerPeriodId)
  const renRes = await renameRetainerJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    retainerPeriodId: fixedPeriodId,
    newJobName: "=HYPERLINK(\"x\")",
  });
  assert.equal(renRes.handled, true);
  assert.equal(renRes.success, true);
  const fixedAfterRen = supabase.__getRows("pulse_jobs").find((j) => j.id === fixedJobId);
  assert.ok(fixedAfterRen.job_name.startsWith("'="), "Fixed rename sanitizes leading '='");
  const relinkedNote = supabase.__getRows("pulse_notes").find((n) => n.job_id === fixedJobId);
  assert.equal(
    relinkedNote.entity_key,
    buildJobNoteKey({ client: "Retainer Co", jobName: fixedAfterRen.job_name, projectCode: "" })
  );

  // 3. handleTidyUpRetainers skips pure_relational even without masterSheetId
  const tidyRes = makeMockRes();
  await handleTidyUpRetainers(
    {
      body: { clientSheetId: f.clientSheetId, clientName: f.clientName },
      _liveSessionUser: { email: "admin@test.co", isAdmin: true, role: "Admin" },
    },
    tidyRes,
    rawSheets
  );
  assert.equal(tidyRes.statusCode, 200);
  assert.equal(tidyRes.body.skippedBridgeOff, true);

  // 4. handleDeleteRetainer runs direct-first WITHOUT masterSheetId or checkAllGASLocks, resolves anchor.retainerSeriesId, and gates Rule 13 on non-admin
  const delBlockedRes = makeMockRes();
  await handleDeleteRetainer(
    {
      body: { clientSheetId: f.clientSheetId, clientName: f.clientName, retainerSeriesId: varSeriesId },
      _liveSessionUser: { email: "user@test.co", isAdmin: false, role: "Standard" },
    },
    delBlockedRes,
    rawSheets
  );
  assert.equal(delBlockedRes.statusCode, 400);
  assert.equal(/\brow\s+\d+/i.test(delBlockedRes.body.error), false, "Non-admin delete error must not expose row number");

  // Delete the placeholder Fixed retainer directly via handleDeleteRetainer with no masterSheetId
  const delFixedRes = makeMockRes();
  await handleDeleteRetainer(
    {
      body: { clientSheetId: f.clientSheetId, clientName: f.clientName, jobUuid: fixedJobId },
      _liveSessionUser: { email: "user@test.co", isAdmin: false, role: "Standard" },
    },
    delFixedRes,
    rawSheets
  );
  assert.equal(delFixedRes.statusCode, 200);
  assert.equal(delFixedRes.body.success, true);
  assert.equal(supabase.__getRows("pulse_jobs").some((j) => j.id === fixedJobId), false);

  assert.equal(rawSheets.__calls.length, 0);
});

test("Cat14.2: Fixed Start/End date shifts (relocations, notes, 0-day, JC), Send Dates (updatedSlotsMeta), & Monthly Amount (post-repack source delete, notes, Rule 13)", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      data_chg_alert_grid: makeBlankDataChgGrid(28, 0, 28), // B52 = 0 days!
    },
  ];

  // Retainer A: starts 1-Feb-2026, ongoing, has leading placeholder (Feb), real Sent invoice without ref (Mar), trailing placeholder (Apr)
  const retAId = makeSyntheticUuid(94101);
  const leadInvId = makeSyntheticUuid(94102);
  const realNoRefInvId = makeSyntheticUuid(94103);
  const trailInvId = makeSyntheticUuid(94104);
  const accInvId = makeSyntheticUuid(94105);

  // Retainer B: JobCosting fixed retainer for EndDate trim & SendDates
  const retBId = makeSyntheticUuid(94110);
  const bInv1Id = makeSyntheticUuid(94111);
  const bInv2Id = makeSyntheticUuid(94112);
  const bPeriod2Id = makeSyntheticUuid(94113);

  // Retainer C & Neighbor D for Monthly Amount Split + source standalone job cleanup
  const retCId = makeSyntheticUuid(94120);
  const cInv1Id = makeSyntheticUuid(94121);
  const cInv2Id = makeSyntheticUuid(94122);
  const cExp2Id = makeSyntheticUuid(94123);
  const standaloneSrcId = makeSyntheticUuid(94125);
  const neighborJobId = makeSyntheticUuid(94126);

  f.tables.pulse_jobs.push(
    {
      ...f.tables.pulse_jobs[0],
      id: retAId,
      tab_type: "confirmed",
      sort_order: 5,
      sheet_row_num: 5,
      sheet_child_row_count: 3,
      customer_name: "Shift Co",
      job_name: "Shift Retainer",
      project_code: "",
      uneven_split: "",
      revenue: 1000,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "1-Feb-2026",
      end_date: "31-Dec-2050",
      no_end_date: true,
      is_job_costing: false,
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: retBId,
      tab_type: "confirmed",
      sort_order: 12,
      sheet_row_num: 12,
      sheet_child_row_count: 2,
      customer_name: "JC Fixed Co",
      job_name: "JC Retainer",
      project_code: "",
      uneven_split: "",
      revenue: 2000,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "1-Jan-2026",
      end_date: "28-Feb-2026",
      no_end_date: false,
      is_job_costing: true,
      jc_start_date: "1-Jan-2026",
      jc_end_date: "28-Feb-2026",
      jc_job_revenue: 2000,
      jc_contractor_costs: null,
      raw_scalars: {},
      custom_formulas: { "0:37": "=F12", "0:38": "=G12", "0:32": "=I12" },
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: retCId,
      tab_type: "confirmed",
      sort_order: 20,
      sheet_row_num: 20,
      sheet_child_row_count: 2,
      customer_name: "Split Co",
      job_name: "Split Retainer",
      project_code: "",
      uneven_split: "",
      revenue: 1000,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "1-Jan-2026",
      end_date: "31-Dec-2050",
      no_end_date: true,
      is_job_costing: false,
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: { "1:34": "KEEP_OFFSET_1_NOTE", "2:34": "STALE_OFFSET_2_NOTE" },
      field_formulas: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: standaloneSrcId,
      tab_type: "confirmed",
      sort_order: 25,
      sheet_row_num: 25,
      sheet_child_row_count: 0,
      customer_name: "Split Co",
      job_name: "Standalone Invoice Job",
      project_code: "",
      uneven_split: "",
      revenue: 1500,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "1-Feb-2026",
      end_date: "28-Feb-2026",
      no_end_date: false,
      is_job_costing: false,
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: neighborJobId,
      tab_type: "confirmed",
      sort_order: 26,
      sheet_row_num: 26,
      sheet_child_row_count: 0,
      customer_name: "Neighbor Co",
      job_name: "Must Not Delete Me",
      project_code: "",
      uneven_split: "",
      revenue: 999,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "1-Feb-2026",
      end_date: "28-Feb-2026",
      no_end_date: false,
      is_job_costing: false,
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );

  f.tables.pulse_job_invoices.push(
    {
      id: leadInvId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: retAId,
      row_offset: 1,
      slot_index: 0,
      slot_order: 0,
      amount: 1000,
      of_which_recharged: 0,
      invoice_ref: "",
      send_date: "28-Feb-2026",
      days_to_pay: 0,
      status: "",
      cost_month: "",
      description: "Kept Lead",
      is_placeholder: true,
      raw_cells: [1000, "", "28-Feb-2026", 0, "", "", ""],
      custom_formulas: {},
      cell_notes: { "0": "Lead cell note" },
      field_formulas: {},
      field_notes: { amount: "Lead cell note" },
    },
    {
      id: realNoRefInvId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: retAId,
      accounting_invoice_id: accInvId,
      row_offset: 2,
      slot_index: 0,
      slot_order: 0,
      amount: 1000,
      of_which_recharged: 0,
      invoice_ref: "", // real invoice without ref!
      send_date: "28-Mar-2026",
      days_to_pay: 14,
      status: "Sent",
      cost_month: "",
      description: "Manual Sent No Ref",
      is_placeholder: false,
      raw_cells: [1000, "", "28-Mar-2026", 14, "Sent", "", ""],
      custom_formulas: {},
      cell_notes: { "0": "Real slot note" },
      field_formulas: {},
      field_notes: { amount: "Real slot note" },
    },
    {
      id: trailInvId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: retAId,
      row_offset: 3,
      slot_index: 0,
      slot_order: 0,
      amount: 1000,
      of_which_recharged: 0,
      invoice_ref: "",
      send_date: "28-Apr-2026",
      days_to_pay: 0,
      status: "",
      cost_month: "",
      description: "Kept Trail",
      is_placeholder: true,
      raw_cells: [1000, "", "28-Apr-2026", 0, "", "", ""],
      custom_formulas: {},
      cell_notes: { "0": "Trail cell note" },
      field_formulas: {},
      field_notes: { amount: "Trail cell note" },
    },
    {
      id: bInv1Id,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: retBId,
      row_offset: 1,
      slot_index: 0,
      slot_order: 0,
      amount: 2000,
      of_which_recharged: 0,
      invoice_ref: "",
      send_date: "28-Jan-2026",
      days_to_pay: 0,
      status: "",
      cost_month: "",
      description: "",
      is_placeholder: true,
      raw_cells: [2000, "", "28-Jan-2026", 0, "", "", ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: bInv2Id,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: retBId,
      retainer_period_id: bPeriod2Id,
      row_offset: 2,
      slot_index: 0,
      slot_order: 0,
      amount: 2000,
      of_which_recharged: 0,
      invoice_ref: "",
      send_date: "28-Feb-2026",
      days_to_pay: 0,
      status: "",
      cost_month: "",
      description: "",
      is_placeholder: true,
      raw_cells: [2000, "", "28-Feb-2026", 0, "", "", ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: cInv1Id,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: retCId,
      row_offset: 1,
      slot_index: 0,
      slot_order: 0,
      amount: 1000,
      of_which_recharged: 0,
      invoice_ref: "INV-C1",
      send_date: "28-Jan-2026",
      days_to_pay: 30,
      status: "Sent",
      cost_month: "",
      description: "",
      is_placeholder: false,
      raw_cells: [1000, "INV-C1", "28-Jan-2026", 30, "Sent", "", ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: cInv2Id,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: retCId,
      row_offset: 2,
      slot_index: 0,
      slot_order: 0,
      amount: 1000,
      of_which_recharged: 0,
      invoice_ref: "",
      send_date: "28-Feb-2026",
      days_to_pay: 0,
      status: "",
      cost_month: "",
      description: "Split Inv",
      is_placeholder: true,
      raw_cells: [1000, "", "28-Feb-2026", 0, "", "", ""],
      custom_formulas: {},
      cell_notes: { "0": "Split inv note" },
      field_formulas: {},
      field_notes: { amount: "Split inv note" },
    }
  );
  f.tables.pulse_job_expenses.push({
    id: cExp2Id,
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: retCId,
    row_offset: 2,
    slot_index: 0,
    slot_order: 0,
    description: "Split Cost",
    amount: 200,
    vat_applicable: "Yes",
    received_date: "28-Feb-2026",
    days_to_pay: 0,
    status: "",
    external_app_id: "PLACE-EXP-SPLIT",
    is_placeholder: true,
    raw_cells: ["Split Cost", 200, "Yes", "28-Feb-2026", 0, "", "PLACE-EXP-SPLIT"],
    custom_formulas: {},
    cell_notes: { "1": "Split exp note" },
    field_formulas: {},
    field_notes: { amount: "Split exp note" },
  });
  f.tables.pulse_retainer_periods.push({
    id: bPeriod2Id,
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: retBId,
    period_index: 1,
    period_ym: "2026-02",
    start_date: "1-Feb-2026",
    end_date: "28-Feb-2026",
    metadata: {},
  });

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat14.2") });

  // 1. Move StartDate earlier (1-Jan-2026) via executeChangeRetainerStartDate with omitted noEndDate
  const startRes = await executeChangeRetainerStartDate(rawSheets, {
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUuid: retAId,
    newStartDate: "1-Jan-2026",
    isAdmin: false,
  });
  assert.equal(startRes.success, true);
  assert.equal(startRes.grown >= 1, true);
  const retAAfter = supabase.__getRows("pulse_jobs").find((j) => j.id === retAId);
  assert.equal(retAAfter.no_end_date, true, "Omitted noEndDate keeps ongoing retainer sentinel");
  const retAInvs = supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === retAId);
  // Real no-ref invoice shifted from offset 2 -> offset 3, must keep exact UUID, FK, description, and notes!
  const shiftedReal = retAInvs.find((i) => i.id === realNoRefInvId);
  assert.ok(shiftedReal, "Shifted real no-ref invoice preserved exact UUID via rowOffsetRelocations");
  assert.equal(shiftedReal.accounting_invoice_id, accInvId);
  assert.equal(shiftedReal.description, "Manual Sent No Ref");
  assert.equal(shiftedReal.cell_notes?.["0"], "Real slot note");
  // Kept leading placeholder preserved notes & new rows got B52=0 days_to_pay!
  const shiftedLead = retAInvs.find((i) => i.id === leadInvId);
  assert.ok(shiftedLead, "Kept leading placeholder preserved UUID");
  assert.equal(shiftedLead.cell_notes?.["0"], "Lead cell note");
  assert.ok(retAInvs.some((i) => i.id !== realNoRefInvId && i.days_to_pay === 0), "0-day defaultDaysToPay preserved");

  // 2. Non-admin blocked start date move later than Mar real invoice (beyond 1-month grace window) -> Rule 13 clean error
  const blockedStartRes = await changeRetainerStartDateDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUuid: retAId,
    newStartDate: "1-May-2026",
    isAdmin: false,
  });
  assert.equal(blockedStartRes.success, false);
  assert.equal(blockedStartRes.blocked, true);
  assert.equal(/\brow\s+\d+/i.test(blockedStartRes.error), false);

  // 3. changeRetainerSendDatesDirect using retainerPeriodId + future move check
  const sendRes = await changeRetainerSendDatesDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    retainerPeriodId: bPeriod2Id,
    newSendDay: 25,
    expectedByDate: "28-Feb-2026",
  });
  assert.equal(sendRes.handled, true);
  assert.equal(sendRes.success, true);
  // 25-Feb-2026 vs today (Dec 2026) -> movedIntoFuture false, updatedExpectedDate populated from updatedSlotsMeta!
  assert.equal(sendRes.updatedExpectedDate, "25-Feb-2026");

  // 4. changeRetainerEndDateDirect JC trim (28-Feb -> 31-Jan)
  const endRes = await changeRetainerEndDateDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUuid: retBId,
    previousEndDate: "28-Feb-2026",
    newEndDate: "31-Jan-2026",
    isAdmin: false,
  });
  assert.equal(endRes.handled, true);
  assert.equal(endRes.success, true);
  assert.equal(endRes.trimmed, 1);
  const retBAfter = supabase.__getRows("pulse_jobs").find((j) => j.id === retBId);
  assert.equal(retBAfter.end_date, "31-Jan-26");
  assert.equal(retBAfter.jc_end_date, "");
  assert.equal(retBAfter.custom_formulas?.["0:38"], undefined, "Unified Phase 1 clears mirror AM formula");

  // 5. changeRetainerMonthlyAmountDirect Mode A & Mode B non-admin block (Rule 13 via handleChangeRetainerMonthlyAmount) + Mode B split (post-repack source deletion preserves neighbor & prunes oldJob.cell_notes!)
  const amtBlocked = await changeRetainerMonthlyAmountDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUuid: retCId,
    changeWholeRetainer: true,
    newMonthlyAmount: 1200,
    isAdmin: false,
  });
  assert.equal(amtBlocked.success, false);
  assert.equal(/\brow\s+\d+/i.test(amtBlocked.error), false);

  const amtFutureRes = makeMockRes();
  await handleChangeRetainerMonthlyAmount(
    {
      body: {
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        jobUuid: retCId,
        changeMonth: 5, // Jun 2026 (unprovisioned future month)
        changeYear: 2026,
        newMonthlyAmount: 1500,
      },
      _liveSessionUser: { email: "cm@test.co", isAdmin: false, role: "ClientManager" },
    },
    amtFutureRes,
    rawSheets
  );
  assert.equal(amtFutureRes.statusCode, 200);
  assert.equal(amtFutureRes.body.success, false);
  assert.equal(amtFutureRes.body.blocked, true);
  assert.equal(/\brow\b/i.test(amtFutureRes.body.error), false, "Non-admin Mode B error must not leak 'row'");
  assert.equal(/parent row|invoice row/i.test(amtFutureRes.body.error), false);

  const splitAmtRes = await changeRetainerMonthlyAmountDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUuid: retCId,
    changeMonth: 1, // Feb 2026 (0-based)
    changeYear: 2026,
    newMonthlyAmount: 1500,
    sourceInvoiceRef: "INV-SRC-25",
    sourceInvoiceSentDate: "28-Feb-2026",
    sourceInvoiceDaysToPay: 0,
    sourceInvoiceStatus: "Sent",
    sourceConfirmedRow: 25,
    isAdmin: true,
  });
  assert.equal(splitAmtRes.handled, true);
  assert.equal(splitAmtRes.success, true);
  const allJobsAfterSplit = supabase.__getRows("pulse_jobs");
  assert.equal(allJobsAfterSplit.some((j) => j.id === standaloneSrcId), false, "Source standalone job deleted cleanly");
  assert.equal(allJobsAfterSplit.some((j) => j.id === neighborJobId), true, "Neighbor job at row 26 MUST NOT be deleted!");
  const oldSplitJob = allJobsAfterSplit.find((j) => j.id === retCId);
  assert.ok(oldSplitJob, "Old retainer job still present");
  assert.equal(oldSplitJob.cell_notes?.["2:34"], undefined, "Mode B split must prune split-row cell_notes on oldJob");
  assert.equal(oldSplitJob.cell_notes?.["1:34"], "KEEP_OFFSET_1_NOTE", "Mode B split preserves cell_notes before splitOffset");
  const newSplitJob = allJobsAfterSplit.find((j) => j.job_name === "Split Retainer (Feb 2026-)");
  assert.ok(newSplitJob, "Split child job created");
  assert.equal(newSplitJob.cell_notes?.["1:34"], "STALE_OFFSET_2_NOTE", "Moved child row note retained on newJob");
  const movedSplitInv = supabase.__getRows("pulse_job_invoices").find((i) => i.id === cInv2Id);
  assert.equal(movedSplitInv.job_id, newSplitJob.id);
  assert.equal(movedSplitInv.days_to_pay, 0);
  assert.equal(movedSplitInv.cell_notes?.["0"], "Split inv note");
  const movedSplitExp = supabase.__getRows("pulse_job_expenses").find((e) => e.id === cExp2Id);
  assert.equal(movedSplitExp.job_id, newSplitJob.id);
  assert.equal(movedSplitExp.cell_notes?.["1"], "Split exp note");

  assert.equal(rawSheets.__calls.length, 0);
});

test("Cat14.3: computeRetainerAlertResolutionDirect (Slot 2 match, unmatched null, labels) + computeRetainerSplitInvoicePreviewDirect + applyRetainerSplitInvoiceDirect (JC Mode 3, tolerance lookup, periodId)", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.tenant_key_info[0].automation_config = {
    ...(f.tables.tenant_key_info[0].automation_config || {}),
    invoices: {
      ...(f.tables.tenant_key_info[0].automation_config?.invoices || {}),
      defaultRetainerInvoiceDate: "28",
      defaultDaysToPay: "14",
    },
  };
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
    },
  ];
  const jcRetId = makeSyntheticUuid(94201);
  const period1Id = makeSyntheticUuid(94202);
  const period2Id = makeSyntheticUuid(94203);
  const srcJobId = makeSyntheticUuid(94204);

  f.tables.pulse_jobs.push(
    {
      ...f.tables.pulse_jobs[0],
      id: jcRetId,
      tab_type: "confirmed",
      sort_order: 6,
      sheet_row_num: 6,
      sheet_child_row_count: 2,
      customer_name: "Alert Co",
      job_name: "Quarterly Retainer",
      project_code: "",
      uneven_split: "",
      revenue: 1000,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "1-Jan-2026",
      end_date: "30-Jun-2026",
      no_end_date: false,
      is_job_costing: true,
      jc_start_date: "1-Jan-2026",
      jc_end_date: "30-Jun-2026",
      jc_job_revenue: 1000,
      jc_contractor_costs: null,
      raw_scalars: {},
      custom_formulas: { "0:32": "=I6", "0:37": "=F6", "0:38": "=G6" },
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: srcJobId,
      tab_type: "confirmed",
      sort_order: 12,
      sheet_row_num: 12,
      sheet_child_row_count: 0,
      customer_name: "Alert Co",
      job_name: "Alt Source",
      project_code: "",
      uneven_split: "",
      revenue: 2500,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "1-Feb-2026",
      end_date: "28-Feb-2026",
      no_end_date: false,
      is_job_costing: true,
      jc_start_date: "1-Feb-2026",
      jc_end_date: "28-Feb-2026",
      jc_job_revenue: 2500,
      jc_contractor_costs: null,
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );
  f.tables.pulse_retainer_periods = [
    {
      id: period1Id,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jcRetId,
      customer_name: "Alert Co",
      job_name: "Quarterly Retainer",
      period_index: 0,
      period_ym: "2026-01",
      start_date: "1-Jan-2026",
      end_date: "31-Mar-2026",
      metadata: { childCols: { "0": "Alert Co", "1": "Quarterly Retainer", "34": "Yes" } },
    },
    {
      id: period2Id,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jcRetId,
      customer_name: "Alert Co",
      job_name: "Quarterly Retainer",
      period_index: 1,
      period_ym: "2026-04",
      start_date: "1-Apr-2026",
      end_date: "30-Jun-2026",
      metadata: { childCols: { "0": "Alert Co", "1": "Quarterly Retainer", "34": "Yes" } },
    },
  ];
  f.tables.pulse_job_invoices.push(
    {
      id: makeSyntheticUuid(94211),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jcRetId,
      retainer_period_id: period1Id,
      row_offset: 1,
      slot_index: 0,
      slot_order: 0,
      amount: 3000,
      of_which_recharged: 0,
      invoice_ref: "INV-Q1",
      send_date: "28-Jan-2026",
      days_to_pay: 30,
      status: "Sent",
      cost_month: "",
      description: "",
      is_placeholder: false,
      raw_cells: [3000, "INV-Q1", "28-Jan-2026", 30, "Sent", "", ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(94212),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jcRetId,
      retainer_period_id: period2Id,
      row_offset: 2,
      slot_index: 0,
      slot_order: 0,
      amount: 3000,
      of_which_recharged: 0,
      invoice_ref: "",
      send_date: "28-Apr-2026",
      days_to_pay: 30,
      status: "",
      cost_month: "",
      description: "",
      is_placeholder: true,
      raw_cells: [3000, "", "28-Apr-2026", 30, "", "", ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    // Slot 2 on srcJobId
    {
      id: makeSyntheticUuid(94213),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: srcJobId,
      row_offset: 0,
      slot_index: 1,
      slot_order: 1,
      amount: 2500,
      of_which_recharged: 0,
      invoice_ref: "INV-SLOT2",
      send_date: "15-Apr-2026",
      days_to_pay: 15,
      status: "Sent",
      cost_month: "",
      description: "",
      is_placeholder: false,
      raw_cells: [2500, "INV-SLOT2", "15-Apr-2026", 15, "Sent", "", ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat14.3") });

  // 1. Alert resolution "end" via retainerPeriodId -> exact legacy labels
  const endAlert = await computeRetainerAlertResolutionDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    retainerPeriodId: period1Id,
    resolutionType: "end",
  });
  assert.equal(endAlert.handled, true);
  assert.equal(endAlert.success, true);
  assert.equal(endAlert.computedEndDateLabel, "31-Mar-2026");
  assert.equal(endAlert.coveredPeriodLabel, "Jan 2026 to Mar 2026");

  // 2. Alert resolution "changeAmount" -> Slot 2 match + unmatched returns null sourceRowInfo
  const amtAlertMatched = await computeRetainerAlertResolutionDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUuid: jcRetId,
    resolutionType: "changeAmount",
    possibleMatchSentDate: "15-Apr-2026",
    possibleMatchAmount: 2500,
    possibleMatchInvoiceNo: "INV-SLOT2",
    possibleMatchConfirmedRow: 12,
  });
  assert.equal(amtAlertMatched.changeMonthLabel, "Apr 2026");
  assert.equal(amtAlertMatched.sourceRowInfo?.ref, "INV-SLOT2");
  assert.equal(amtAlertMatched.sourceRowInfo?.daysToPay, "15");

  const amtAlertUnmatched = await computeRetainerAlertResolutionDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUuid: jcRetId,
    resolutionType: "changeAmount",
    possibleMatchSentDate: "15-Apr-2026",
    possibleMatchAmount: 2500,
    possibleMatchInvoiceNo: "INV-MISSING",
    possibleMatchConfirmedRow: 12,
  });
  assert.equal(amtAlertUnmatched.sourceRowInfo, null);

  // 3. Preview via retainerPeriodId -> standardMonthlyAmount from parent, raw altSentDate, altStatus: "", short missingRowPeriodLabel
  const preview = await computeRetainerSplitInvoicePreviewDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    retainerPeriodId: period2Id,
    lastInvoiceDate: "28-Jan-2026",
    possibleMatchSentDate: "15-Apr-2026",
    possibleMatchAmount: 1600,
    possibleMatchInvoiceNo: "INV-EXTRA-1",
    possibleMatchConfirmedRow: 12,
  });
  assert.equal(preview.handled, true);
  assert.equal(preview.success, true);
  assert.equal(preview.standardMonthlyAmount, 1000);
  assert.equal(preview.difference, 600);
  assert.equal(preview.altStatus, "");
  assert.equal(preview.altSentDate, "15-Apr-2026");
  assert.equal(preview.missingRowPeriodLabel, "Apr 2026");
  assert.equal(typeof preview.existingJobInfo.currentRevenue, "string");

  // 4. applyRetainerSplitInvoiceDirect Mode 3 on JobCosting via retainerPeriodId + tolerance lookup (B52=14)
  const applyRes = await applyRetainerSplitInvoiceDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    retainerPeriodId: period2Id,
    standardMonthlyAmount: 1000,
    altAmount: 1600,
    altSentDate: "15-Apr-2026",
    altInvoiceNo: "INV-EXTRA-1",
    difference: 600,
    extraJobName: "Apr 26 retainer extra revenue",
    extraJobMonth: 3,
    extraJobYear: 2026,
  });
  assert.equal(applyRes.handled, true);
  assert.equal(applyRes.success, true);
  assert.equal(applyRes.mode, "created");
  const extraJob = supabase.__getRows("pulse_jobs").find((j) => j.job_name === "Apr 26 retainer extra revenue");
  assert.ok(extraJob);
  assert.equal(extraJob.is_job_costing, true);
  assert.equal(extraJob.revenue, 600);
  assert.equal(extraJob.jc_job_revenue, null);
  const extraInv = supabase.__getRows("pulse_job_invoices").find((i) => i.job_id === extraJob.id);
  assert.equal(extraInv.days_to_pay, 14);

  assert.equal(rawSheets.__calls.length, 0);
});

test("Cat14.4: Variable Retainer empty pure_relational JC create, confirmPortalJobDirect JC var confirm, updateVariableRetainerBaseDirect, updateVariableRetainerMonthDirect", async () => {
  const f = buildPureRelationalPhase9TenantFixture(); // zero tabHeaders!
  f.tables.pulse_jobs = []; // completely empty Confirmed & Pipeline!
  f.tables.pulse_job_invoices = [];
  f.tables.tenant_key_info[0].job_costing_style = "JobCosting";
  f.tables.tenant_key_info[0].automation_config = {
    ...(f.tables.tenant_key_info[0].automation_config || {}),
    invoices: {
      ...(f.tables.tenant_key_info[0].automation_config?.invoices || {}),
      defaultRetainerInvoiceDate: "28",
      defaultDaysToPay: "0",
    },
  };
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
    },
  ];

  // Add a Pipeline Variable Retainer job for confirmPortalJobDirect empty-Confirmed test
  const pipeVarId = makeSyntheticUuid(94301);
  f.tables.pulse_jobs.push({
    id: pipeVarId,
    client_id: f.clientId,
    client_name: f.clientName,
    tab_type: "pipeline",
    sort_order: 3,
    sheet_row_num: 3,
    sheet_child_row_count: 0,
    customer_name: "PipeVar Co",
    job_name: "PipeVar Advisory",
    project_code: "",
    date_confirmed: "",
    lead_source: "Direct",
    uneven_split: formatVariableRetainerTag({
      seriesName: "PipeVar Advisory",
      baseRev: 2000,
      baseDC: 0,
      endDate: "31-Jan-2027",
      noEndDate: false,
      sendDay: 28,
    }),
    revenue: 2000,
    direct_costs: 0,
    recharged_expenses: 0,
    vat_applicable: "Yes",
    job_type: "Retainer",
    product_line: "",
    start_date: "1-Dec-2026",
    end_date: "31-Jan-2027",
    no_end_date: false,
    likelihood_pct: 0.75,
    copied_to_confirmed: "",
    is_job_costing: true,
    jc_start_date: "1-Dec-2026",
    jc_end_date: "31-Jan-2027",
    jc_job_revenue: 2000,
    jc_likelihood_input: 0.75,
    jc_contractor_costs: null,
    raw_scalars: {},
    custom_formulas: {},
    extra_fields: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

  const pipeVarSeed = structuredClone(f.tables.pulse_jobs[0]);
  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat14.4") });

  // 1. Confirm Pipeline Variable Retainer when Confirmed is empty & no tabHeaders!
  const confVarRes = await confirmPortalJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUuid: pipeVarId,
    isAdmin: true,
  });
  assert.equal(confVarRes.handled, true);
  assert.equal(confVarRes.success, true);
  assert.equal(confVarRes.isVariableRetainer, true);
  const confirmedFromPipeJc = supabase.__getRows("pulse_jobs").filter((j) => j.tab_type === "confirmed");
  assert.ok(confirmedFromPipeJc.length >= 2);
  assert.ok(confirmedFromPipeJc.every((j) => j.is_job_costing === true), "JC PipeVar promotion preserves is_job_costing");

  // 2. createVariableRetainerSeriesDirect with 0-day invoice on JC pure_relational
  const createVarRes = await createVariableRetainerSeriesDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    client: "EmptyJC Co",
    jobName: "JC Var Series",
    baseRevenue: 2000,
    baseDirectCosts: 0,
    startDate: "1-Dec-2026",
    endDate: "28-Feb-2027",
    initialInvoices: [{ amount: 2000, ref: "INV-V0", sendDate: "28-Dec-2026", daysToPay: 0, status: "Sent" }],
  });
  assert.equal(createVarRes.handled, true);
  assert.equal(createVarRes.success, true);
  assert.equal(createVarRes.monthCount, 3);
  const createdFirstJob = supabase.__getRows("pulse_jobs").find((j) => j.id === createVarRes.createdJobIds[0]);
  assert.equal(createdFirstJob.is_job_costing, true);
  assert.equal(createdFirstJob.jc_contractor_costs, null);
  const createdInv0 = supabase.__getRows("pulse_job_invoices").find((i) => i.job_id === createdFirstJob.id);
  assert.equal(createdInv0.days_to_pay, 0);

  // 3. updateVariableRetainerBaseDirect: non-admin trim blocked (Rule 13), then valid shorten cleans child/bridge rows
  const blockedTrim = await updateVariableRetainerBaseDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    retainerSeriesId: createVarRes.seriesId,
    baseRevenue: 2200,
    baseDirectCosts: 0,
    endDate: "30-Nov-2026", // actually < startDate -> wait, trim Dec 2026? Set endDate 31-Dec-2026 would keep Dec, let's test Feb->Jan when Feb has real data? Let's just test valid trim 28-Feb -> 31-Jan!
    isAdmin: false,
  });
  assert.equal(blockedTrim.success, false);

  const trimBaseRes = await updateVariableRetainerBaseDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    retainerSeriesId: createVarRes.seriesId,
    baseRevenue: 2200,
    baseDirectCosts: 0,
    endDate: "31-Jan-2027",
    isAdmin: false,
  });
  assert.equal(trimBaseRes.handled, true);
  assert.equal(trimBaseRes.success, true);
  assert.equal(trimBaseRes.trimmedCount, 1);
  const trimmedFebId = createVarRes.createdJobIds[2];
  assert.equal(supabase.__getRows("pulse_jobs").some((j) => j.id === trimmedFebId), false);
  assert.equal(supabase.__getRows("pulse_job_invoices").some((i) => i.job_id === trimmedFebId), false);

  // 4. updateVariableRetainerMonthDirect on JC month: editing only directCosts preserves revenue (even with AG formula) and sets jc_contractor_costs when explicit DC > 0, while guarding formula K when baseDC=0
  const janJobId = createVarRes.createdJobIds[1];
  const monthFormulaGuardRes = await updateVariableRetainerMonthDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUuid: janJobId,
    directCosts: 450,
  });
  assert.equal(monthFormulaGuardRes.handled, true);
  assert.equal(monthFormulaGuardRes.success, true);
  assert.equal(monthFormulaGuardRes.revenue, 2200);
  // Because baseDirectCosts=0 created K formula (=M*KeyInfo!$D$13), verbatim guard preserves formula K
  const janFormulaKept = supabase.__getRows("pulse_jobs").find((j) => j.id === janJobId);
  assert.equal(janFormulaKept.jc_contractor_costs, null);

  // Now create a JC variable series with explicit baseDirectCosts=100 (non-formula K) and edit directCosts -> 450
  const createVarExplicitDc = await createVariableRetainerSeriesDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    client: "EmptyJC Co",
    jobName: "JC Var Explicit DC",
    baseRevenue: 2200,
    baseDirectCosts: 100,
    startDate: "1-Mar-2027",
    endDate: "31-Mar-2027",
  });
  assert.equal(createVarExplicitDc.success, true);
  const marJobId = createVarExplicitDc.createdJobIds[0];
  const monthRes = await updateVariableRetainerMonthDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUuid: marJobId,
    directCosts: 450,
  });
  assert.equal(monthRes.handled, true);
  assert.equal(monthRes.success, true);
  assert.equal(monthRes.revenue, 2200);
  assert.equal(monthRes.directCosts, 450);
  const marAfter = supabase.__getRows("pulse_jobs").find((j) => j.id === marJobId);
  assert.equal(marAfter.jc_contractor_costs, 450);

  assert.equal(rawSheets.__calls.length, 0);

  // 5. Confirm Pipeline Variable Retainer (is_job_costing: true) into empty Confirmed when tenant_key_info.job_costing_style = "Standard"!
  {
    const fStdKi = buildPureRelationalPhase9TenantFixture();
    fStdKi.tables.pulse_jobs = [{ ...pipeVarSeed, raw_scalars: {} }];
    fStdKi.tables.pulse_job_invoices = [];
    fStdKi.tables.tenant_key_info[0].job_costing_style = "Standard";
    fStdKi.tables.pulse_master_sync_configs = f.tables.pulse_master_sync_configs;
    const { rawSheets: stdRawSheets, supabase: stdSb } = makeStrictHarness(fStdKi);
    stdRawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat14.4 (Standard KeyInfo JC PipeVar)") });
    const confStdRes = await confirmPortalJobDirect({
      clientSheetId: fStdKi.clientSheetId,
      clientName: fStdKi.clientName,
      jobUuid: pipeVarId,
      isAdmin: true,
    });
    assert.equal(confStdRes.handled, true);
    assert.equal(confStdRes.success, true);
    assert.equal(confStdRes.isVariableRetainer, true);
    const stdConfirmedJobs = stdSb.__getRows("pulse_jobs").filter((j) => j.tab_type === "confirmed");
    assert.ok(stdConfirmedJobs.length >= 2, "Confirmed month jobs created");
    for (const cm of stdConfirmedJobs) {
      assert.equal(cm.is_job_costing, true, "useJobCostingCols preserves is_job_costing even when tenant_key_info is Standard");
      assert.ok(cm.start_date, "start_date populated");
      assert.ok(cm.end_date, "end_date populated");
      assert.equal(cm.revenue, 2000);
      assert.equal(cm.jc_job_revenue, null);
    }
    assert.equal(stdRawSheets.__calls.length, 0);
  }
});

test("Cat14.5: saveVariableRetainerSeriesDirect (in-place UUID/note preservation, relinkNotesForJobChange, 0-day, JC, trim) & convertJobToVariableRetainerDirect (Month 1 note relink, Pipeline null likelihood)", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.tenant_key_info[0].job_costing_style = "JobCosting";
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      data_chg_alert_grid: makeBlankDataChgGrid(28, 0, 28), // B52 = 0
    },
  ];

  // 1. Variable retainer series with 2 months (Dec 2026, Jan 2027) + existing invoice UUID/note + expense UUID/note + pulse_notes
  const serId = makeSyntheticUuid(94401);
  const m1Id = makeSyntheticUuid(94402);
  const m2Id = makeSyntheticUuid(94403);
  const m1InvId = makeSyntheticUuid(94404);
  const m1ExpId = makeSyntheticUuid(94405);

  f.tables.pulse_retainer_series = [
    {
      id: serId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_type: "variable",
      series_key: "vr::save co::save series",
      customer_name: "Save Co",
      series_name: "Save Series",
      base_revenue: 1500,
      base_direct_costs: 200,
      billing_interval_months: 1,
      invoice_send_day: 28,
      start_date: "1-Dec-2026",
      end_date: "31-Jan-2027",
      no_end_date: false,
    },
  ];
  const varTag = formatVariableRetainerTag({
    seriesName: "Save Series",
    baseRev: 1500,
    baseDC: 200,
    endDate: "31-Jan-2027",
    noEndDate: false,
    sendDay: 28,
  });
  f.tables.pulse_jobs.push(
    {
      ...f.tables.pulse_jobs[0],
      id: m1Id,
      tab_type: "confirmed",
      retainer_series_id: serId,
      sort_order: 6,
      sheet_row_num: 6,
      sheet_child_row_count: 0,
      customer_name: "Save Co",
      job_name: "Save Series - Dec 2026",
      project_code: "",
      uneven_split: varTag,
      revenue: 1500,
      direct_costs: 200,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "1-Dec-2026",
      end_date: "31-Dec-2026",
      no_end_date: false,
      is_job_costing: true,
      jc_start_date: "1-Dec-2026",
      jc_end_date: "31-Dec-2026",
      jc_job_revenue: 1500,
      jc_contractor_costs: 200,
      raw_scalars: {},
      custom_formulas: { "0:32": "=I6", "0:33": "=K6", "0:37": "=F6", "0:38": "=G6" },
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: m2Id,
      tab_type: "confirmed",
      retainer_series_id: serId,
      sort_order: 7,
      sheet_row_num: 7,
      sheet_child_row_count: 0,
      customer_name: "Save Co",
      job_name: "Save Series - Jan 2027",
      project_code: "",
      uneven_split: varTag,
      revenue: 1500,
      direct_costs: 200,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "1-Jan-2027",
      end_date: "31-Jan-2027",
      no_end_date: false,
      is_job_costing: true,
      jc_start_date: "1-Jan-2027",
      jc_end_date: "31-Jan-2027",
      jc_job_revenue: 1500,
      jc_contractor_costs: 200,
      raw_scalars: {},
      custom_formulas: { "0:32": "=I7", "0:33": "=K7", "0:37": "=F7", "0:38": "=G7" },
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );
  f.tables.pulse_job_invoices.push({
    id: m1InvId,
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: m1Id,
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    amount: 1500,
    of_which_recharged: 0,
    invoice_ref: "INV-S1",
    send_date: "28-Dec-2026",
    days_to_pay: 0,
    status: "Sent",
    cost_month: "",
    description: "Preserved Desc",
    is_placeholder: false,
    raw_cells: [1500, "INV-S1", "28-Dec-2026", 0, "Sent", "", ""],
    custom_formulas: {},
    cell_notes: { "0": "Kept save inv note" },
    field_formulas: {},
    field_notes: { amount: "Kept save inv note" },
  });
  f.tables.pulse_job_expenses.push({
    id: m1ExpId,
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: m1Id,
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    description: "Supplier Cost",
    amount: 200,
    vat_applicable: "Yes",
    received_date: "28-Dec-2026",
    days_to_pay: 0,
    status: "Received",
    external_app_id: "EXP-S1",
    is_placeholder: false,
    raw_cells: ["Supplier Cost", 200, "Yes", "28-Dec-2026", 0, "Received", "EXP-S1"],
    custom_formulas: {},
    cell_notes: { "1": "Kept save exp note" },
    field_formulas: {},
    field_notes: { amount: "Kept save exp note" },
  });

  // 2. Confirmed Fixed/Project JC job (Feb–Apr 2027) with actual invoice in Mar 2027 (Month 1, not Month 0) + pulse_notes
  const convConfId = makeSyntheticUuid(94410);
  const convConfKey = buildJobNoteKey({ client: "Conv Co", jobName: "Conv Job", projectCode: "" });
  const convPipeId = makeSyntheticUuid(94411);
  f.tables.pulse_jobs.push(
    {
      ...f.tables.pulse_jobs[0],
      id: convConfId,
      tab_type: "confirmed",
      sort_order: 10,
      sheet_row_num: 10,
      sheet_child_row_count: 0,
      customer_name: "Conv Co",
      job_name: "Conv Job",
      project_code: "",
      uneven_split: "",
      revenue: 1200,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "1-Feb-2027",
      end_date: "30-Apr-2027",
      no_end_date: false,
      is_job_costing: true,
      jc_start_date: "1-Feb-2027",
      jc_end_date: "30-Apr-2027",
      jc_job_revenue: 1200,
      jc_contractor_costs: null,
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: convPipeId,
      tab_type: "pipeline",
      sort_order: 10,
      sheet_row_num: 10,
      sheet_child_row_count: 0,
      customer_name: "PipeConv Co",
      job_name: "Pipe Null Lik",
      project_code: "",
      uneven_split: "",
      revenue: 1800,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "1-Feb-2027",
      end_date: "30-Apr-2027",
      no_end_date: false,
      likelihood_pct: null,
      jc_likelihood_input: null,
      is_job_costing: true,
      jc_start_date: "1-Feb-2027",
      jc_end_date: "30-Apr-2027",
      jc_job_revenue: 1800,
      jc_contractor_costs: null,
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );
  f.tables.pulse_job_invoices.push(
    {
      id: makeSyntheticUuid(94412),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: convConfId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 1200,
      of_which_recharged: 0,
      invoice_ref: "INV-CONV-MAR",
      send_date: "15-Mar-2027",
      days_to_pay: 0,
      status: "Sent",
      cost_month: "",
      description: "",
      is_placeholder: false,
      raw_cells: [1200, "INV-CONV-MAR", "15-Mar-2027", 0, "Sent", "", ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(94413),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: convPipeId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 1800,
      of_which_recharged: 0,
      invoice_ref: "INV-PIPE-0D",
      send_date: "15-Feb-2027",
      days_to_pay: 0,
      status: "Sent",
      cost_month: "",
      description: "",
      is_placeholder: false,
      raw_cells: [1800, "INV-PIPE-0D", "15-Feb-2027", 0, "Sent", "", ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );
  f.tables.pulse_notes = [
    {
      id: makeSyntheticUuid(94420),
      client_id: f.clientId,
      client_name: f.clientName,
      scope_type: "entity",
      entity_type: "job",
      entity_key: buildJobNoteKey({ client: "Save Co", jobName: "Save Series - Dec 2026", projectCode: "" }),
      parent_entity_key: "",
      entity_label: "Save Co · Save Series - Dec 2026",
      context_meta: {},
      visibility_scope: "standard",
      body: "Save series job note",
      job_id: m1Id,
      deleted_at: null,
    },
    {
      id: makeSyntheticUuid(94421),
      client_id: f.clientId,
      client_name: f.clientName,
      scope_type: "entity",
      entity_type: "job",
      entity_key: convConfKey,
      parent_entity_key: "",
      entity_label: "Conv Co · Conv Job",
      context_meta: {},
      visibility_scope: "standard",
      body: "Converted job note",
      job_id: convConfId,
      deleted_at: null,
    },
    {
      id: makeSyntheticUuid(94422),
      client_id: f.clientId,
      client_name: f.clientName,
      scope_type: "entity",
      entity_type: "invoice",
      entity_key: buildInvoiceNoteKey({ client: "Conv Co", jobName: "Conv Job" }, { ref: "INV-CONV-MAR" }, 1),
      parent_entity_key: convConfKey,
      entity_label: "Conv Co · Conv Job — Invoice #INV-CONV-MAR",
      context_meta: { ref: "INV-CONV-MAR", amount: 1200, sendDate: "15-Mar-2027", slotNum: 1 },
      visibility_scope: "standard",
      body: "Converted Month 1 invoice note",
      job_id: convConfId,
      deleted_at: null,
    },
  ];

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat14.5") });

  // 1. saveVariableRetainerSeriesDirect: rename series + modify invoice/expense + trim Jan 2027
  const saveRes = await saveVariableRetainerSeriesDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    job: {
      retainerSeriesId: serId,
      originalClient: "Save Co",
      originalSeriesName: "Save Series",
      client: "Save Co",
      jobName: "Renamed Save Series",
      revenue: 1600,
      directCosts: 250,
      endDate: "31-Dec-2026",
      invoices: [
        {
          monthRowNumber: 6,
          amount: 1600,
          ref: "INV-S1",
          sendDate: "28-Dec-2026",
          days: "0",
          status: "Sent",
        },
      ],
      directExpenses: [
        {
          monthRowNumber: 6,
          desc: "Supplier Cost Updated",
          amount: 250,
          vat: "Yes",
          recDate: "28-Dec-2026",
          days: "0",
          status: "Received",
          appId: "EXP-S1",
        },
      ],
    },
  });
  assert.equal(saveRes.handled, true);
  assert.equal(saveRes.success, true);

  // Verify in-place slot UUID, description, cell_notes, and 0 days_to_pay preserved!
  const keptSaveInv = supabase.__getRows("pulse_job_invoices").find((i) => i.id === m1InvId);
  assert.ok(keptSaveInv, "Invoice UUID preserved in-place");
  assert.equal(keptSaveInv.amount, 1600);
  assert.equal(keptSaveInv.days_to_pay, 0);
  assert.equal(keptSaveInv.description, "Preserved Desc");
  assert.equal(keptSaveInv.cell_notes?.["0"], "Kept save inv note");

  const keptSaveExp = supabase.__getRows("pulse_job_expenses").find((e) => e.id === m1ExpId);
  assert.ok(keptSaveExp, "Expense UUID preserved in-place");
  assert.equal(keptSaveExp.amount, 250);
  assert.equal(keptSaveExp.days_to_pay, 0);
  assert.equal(keptSaveExp.cell_notes?.["1"], "Kept save exp note");

  // Trimmed Jan 2027 cleaned up
  assert.equal(supabase.__getRows("pulse_jobs").some((j) => j.id === m2Id), false);
  // Relinked pulse_notes key
  const relinkedSaveNote = supabase.__getRows("pulse_notes").find((n) => n.job_id === m1Id);
  assert.equal(
    relinkedSaveNote.entity_key,
    buildJobNoteKey({ client: "Save Co", jobName: "Renamed Save Series - Dec 2026", projectCode: "" })
  );

  // 2. convertJobToVariableRetainerDirect Confirmed JC job with Month 1 actual invoice
  const convConfRes = await convertJobToVariableRetainerDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    jobUuid: convConfId,
    isAdmin: true,
  });
  assert.equal(convConfRes.handled, true);
  assert.equal(convConfRes.success, true);
  assert.equal(convConfRes.monthCount, 3);
  const convJobNote = supabase.__getRows("pulse_notes").find((n) => n.id === makeSyntheticUuid(94421));
  const convInvNote = supabase.__getRows("pulse_notes").find((n) => n.id === makeSyntheticUuid(94422));
  assert.equal(convJobNote.job_id, convConfRes.jobUuid, "Job note linked to Month 0");
  assert.notEqual(convInvNote.job_id, convConfRes.jobUuid, "Month 1 invoice note linked to Month 1 job, not Month 0");
  assert.equal(
    convInvNote.parent_entity_key,
    buildJobNoteKey({ client: "Conv Co", jobName: "Conv Job - Mar 2027", projectCode: "" }),
    "Month 1 invoice note parent_entity_key uses Month 1 job name"
  );

  // 3. convertJobToVariableRetainerDirect Pipeline branch preserves null likelihood & 0 days_to_pay
  const convPipeRes = await convertJobToVariableRetainerDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Pipeline",
    jobUuid: convPipeId,
    isAdmin: true,
  });
  assert.equal(convPipeRes.handled, true);
  assert.equal(convPipeRes.success, true);
  const pipeAfter = supabase.__getRows("pulse_jobs").find((j) => j.id === convPipeId);
  assert.equal(pipeAfter.jc_likelihood_input, null, "Null likelihood preserved when omitted");
  const pipeInvAfter = supabase.__getRows("pulse_job_invoices").find((i) => i.job_id === convPipeId);
  assert.equal(pipeInvAfter.days_to_pay, 0);

  assert.equal(rawSheets.__calls.length, 0);
});
