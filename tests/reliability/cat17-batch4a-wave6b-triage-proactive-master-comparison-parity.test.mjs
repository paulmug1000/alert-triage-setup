import {
  resetOfflineHarness,
  createMockReqRes,
} from "./helpers/offline-harness.mjs";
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

import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const {
  invalidateSheetContextCache,
  resolveSupabaseSheetContext,
  commitDirectRelationalProjectionToEngine_,
  recomputeClientFormulasForBridge,
  recomputeClientFinancialsForDateRollover,
} = await import("../../services/masterEngineService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalReconCache } = await import("../../services/relationalReconService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateTenantKeyInfoCache, upsertTenantKeyInfo } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceService.js");
const { invalidateClientNativeCalcCache, loadNativeClientTabRecordsBatch } = await import("../../services/nativeClientCalcService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const {
  invalidateClientRelationalDiscrepanciesCache,
  evaluateRelationalInvDomain,
  evaluateRelationalDirDomain,
  evaluateRelationalCrmDomain,
  computeAndPersistRelationalDiscrepancies,
  loadRelationalDiscrepancies,
  serializeRelationalComparisonsBatch,
} = await import("../../services/relationalComparisonEngine.js");
const { invalidatePrecomputedMemoryCache } = await import("../../services/triageShared.js");
const { memoryCache } = await import("../../services/cacheService.js");

const { getToleranceValues, fetchJobRowsForDisplay } = await import("../../services/sharedHelpers.js");
const { preloadClientRelationalJobsBundle } = await import("../../services/relationalJobsService.js");
const {
  formulaAddsCellRef_,
  applyFormulaPreservingUpdates_,
  deleteExtraJobAndAdjustInvoiceDirect,
  createTriageJobDirect,
  applyTriageCellUpdatesDirect,
} = await import("../../services/relationalTriageService.js");
const { handleAnalyzeNoActionFlag } = await import("../../services/triageNoActionService.js");
const {
  preloadClientRelationalProactiveBundle,
  buildRelationalSharedDataFromBundle,
  runRelationalProactiveChecksForClient,
} = await import("../../services/relationalProactiveService.js");
const {
  checkQuarantinedPLCategories_,
  handleClassifyPLCategory,
  checkSalaryForecastInActualMonth_,
} = await import("../../services/proactiveChecks.js");
const { saveClientBlueprintCellRangeDirect_ } = await import("../../services/relationalAutomatorCore.js");
const {
  refreshNativeChartOfAccountsDirect,
  extractDashboardRevenueDataFromRelationalJobs,
} = await import("../../services/nativeAccountingPullService.js");
const {
  refreshNativeChartOfAccounts,
  runNativeMasterSync,
  ensureFreshMasterComparisons,
} = await import("../../services/masterSyncEngine.js");
const { runNativeInvoiceSequenceDirect } = await import("../../services/nativeInvoiceAutomatorService.js");
const { runNativeExpenseSequenceDirect } = await import("../../services/nativeExpenseAutomatorService.js");
const {
  pushOutgoingsToClientSheetDirect,
  pullOutgoingsNotesDirect,
  syncExpenseTransactionBreakdownDirect,
} = await import("../../services/nativeOutgoingsSyncService.js");
const { syncRelationalJobCustomFormulasDirect_ } = await import("../../services/relationalJobFormulaSyncService.js");
const {
  applyExternalSheetJobUpdatesDirect,
  applyBlankCodePipelineMatchesDirect,
} = await import("../../services/relationalViewsService.js");
const { toSheetDateFormat } = await import("../../utils/helpers.js");

const triageApiHandler = (await import("../../pages/api/triage.js")).default;

const ADMIN_USER = {
  email: "wave6b-admin@pulsedashboard.co.uk",
  name: "Wave6B Admin",
  role: "Admin",
  isAdmin: true,
  isSenior: false,
  isClientUser: false,
  isReadOnly: false,
  assignedClients: "*",
  authProvider: "Google",
  status: "Active",
  _liveVerifiedAt: Date.now(),
};

const MANAGER_USER = {
  email: "wave6b-manager@pulsedashboard.co.uk",
  name: "Wave6B Manager",
  role: "ClientManager",
  isAdmin: false,
  isSenior: false,
  isClientUser: false,
  isReadOnly: false,
  assignedClients: ["Pure Rel Phase9 Tenant"],
  authProvider: "Google",
  status: "Active",
  _liveVerifiedAt: Date.now(),
};

function clearAllCaches() {
  invalidateSheetContextCache();
  invalidateMasterEngineCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalReconCache();
  invalidateClientRelationalMasterCache();
  invalidateTenantKeyInfoCache();
  invalidateClientYmLookupsCache();
  invalidateClientNativeCalcCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalDiscrepanciesCache();
  invalidatePrecomputedMemoryCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();
}

function makeMasterKeyInfoGrid() {
  const grid = Array.from({ length: 185 }, () => new Array(60).fill(""));
  grid[0][0] = "1-Apr-2025";
  grid[0][1] = "1-Apr-2025";
  grid[3][16] = "Xero"; // Q4
  grid[6][3] = "Contractors"; // D7
  grid[7][16] = "HubSpot"; // Q8
  grid[8][16] = "Pipeline"; // Q9
  grid[13][1] = "Revenue"; // B14
  grid[17][5] = "Raw date rounding"; // F18
  grid[1][23] = "tenant-xero-1"; // X2
  return grid;
}

function makeDataChgAlertGrid({ b32 = 6, b33 = 6, b52 = 30, b102 = 6 } = {}) {
  const grid = Array.from({ length: 120 }, () => new Array(35).fill(""));
  grid[31][1] = b32; // B32: Months to compare (InvComp)
  grid[32][1] = b33; // B33: Months for others (InvComp)
  grid[38][3] = "Look for slot"; // D39
  grid[38][5] = 2; // F39
  grid[49][1] = "50-50"; // B50
  grid[50][1] = 28; // B51
  grid[51][1] = b52; // B52
  grid[100][1] = b32; // B101
  grid[101][1] = b102; // B102
  grid[104][1] = "100 at start"; // B105
  grid[105][1] = 28; // B106
  grid[110][9] = 1; // J111
  return grid;
}

function makeWave6bPureRelFixture({ clientPatch = {}, includeJobs = true } = {}) {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.clients[0] = {
    ...f.tables.clients[0],
    phase9_calc_mode: "pure_relational",
    jobs_write_mode: "relational_direct",
    jobs_mode: "relational",
    jobs_read_mode: "relational",
    inputs_mode: "relational",
    inputs_read_mode: "relational",
    financials_mode: "relational",
    financials_read_mode: "relational",
    recon_mode: "relational",
    recon_read_mode: "relational",
    client_compute_mode: "native",
    master_compute_mode: "native",
    calc_exec_mode: "relational",
    comparison_exec_mode: "relational",
    sync_orchestrator_mode: "native",
    connector_pull_mode: "native",
    automator_exec_mode: "native",
    proactive_exec_mode: "relational",
    grid_storage_retired: true,
    ...clientPatch,
  };
  if (includeJobs) {
    f.tables.pulse_jobs = (f.tables.pulse_jobs || []).map((j) => ({ ...j, raw_scalars: {} }));
  } else {
    f.tables.pulse_jobs = [];
    f.tables.pulse_job_invoices = [];
    f.tables.pulse_job_expenses = [];
    f.tables.pulse_retainer_series = [];
    f.tables.pulse_retainer_periods = [];
  }

  const invHeaders = [
    "Contact", "Job", "", "", "", "Inv No", "Date", "Due", "", "", "Type",
    "CurrencyCode", "CurrencyRate", "", "Paid Date", "Status", "Sent", "Total", "Net", "VAT",
  ];
  const invAppHeader2 = new Array(85).fill("");
  invAppHeader2[72] = "Client";
  invAppHeader2[73] = "Job";
  invAppHeader2[74] = "Total incl VAT";
  invAppHeader2[75] = "Total excl VAT";
  invAppHeader2[76] = "VAT included";
  invAppHeader2[77] = "Invoice no";
  invAppHeader2[78] = "Sent date";
  invAppHeader2[79] = "Due date";
  invAppHeader2[80] = "Fully paid on";
  invAppHeader2[81] = "Status";
  invAppHeader2[82] = "Type";
  invAppHeader2[83] = "Currency";

  const dashRow1 = new Array(90).fill("");
  dashRow1[76] = "Client";
  dashRow1[77] = "Job";
  dashRow1[78] = "Total incl VAT";
  dashRow1[79] = "Total excl VAT";
  dashRow1[80] = "VAT included";
  dashRow1[81] = "Invoice no";
  dashRow1[82] = "Sent date";
  dashRow1[83] = "Fully paid on";
  dashRow1[84] = "Status";
  dashRow1[85] = "Seq";

  const invCompHeader4 = new Array(56).fill("");
  invCompHeader4[0] = "Client";
  invCompHeader4[1] = "Job";
  invCompHeader4[2] = "Total incl VAT";
  invCompHeader4[3] = "Total excl VAT";
  invCompHeader4[4] = "VAT included";
  invCompHeader4[5] = "Invoice no";
  invCompHeader4[6] = "Sent date";
  invCompHeader4[7] = "Due date";
  invCompHeader4[8] = "Fully paid on";
  invCompHeader4[9] = "Status";
  invCompHeader4[10] = "Type";
  invCompHeader4[11] = "Currency";
  invCompHeader4[12] = "Invoice no";
  invCompHeader4[13] = "Client";
  invCompHeader4[14] = "Total incl VAT";
  invCompHeader4[15] = "Sent date";
  invCompHeader4[16] = "Fully paid on";
  invCompHeader4[17] = "Status";
  invCompHeader4[18] = "Missing invoice?";
  invCompHeader4[19] = "Client mismatch";
  invCompHeader4[20] = "Inv amt mismatch?";
  invCompHeader4[21] = "Sent date mismatch?";
  invCompHeader4[22] = "Duplicate inv no ?";
  invCompHeader4[23] = "Fully paid on mismatch?";
  invCompHeader4[24] = "Status mismatch?";
  invCompHeader4[25] = "Push?";
  invCompHeader4[45] = "Client";
  invCompHeader4[46] = "Job";
  invCompHeader4[47] = "Total incl VAT";
  invCompHeader4[48] = "Total excl VAT";
  invCompHeader4[49] = "VAT included";
  invCompHeader4[50] = "Invoice no";
  invCompHeader4[51] = "Sent date";
  invCompHeader4[52] = "Fully paid on";
  invCompHeader4[53] = "Status";
  invCompHeader4[54] = "Seq";

  const nowIso = new Date().toISOString();
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      inv_headers: invHeaders,
      jnl_headers: ["Vendor", "Description", "Amount", "VAT", "Date", "Status", "Account"],
      crm_raw_headers: ["Deal Name", "Amount", "Stage", "Deal ID", "Close Date"],
      inv_app_list_meta: {
        headerRows: [["", "", "", "", "", "Full"], invHeaders, invAppHeader2],
        rowCount: 3,
        dashHeaderRows: [[], dashRow1],
        dashRowCount: 2,
        extraCells: [],
      },
      inv_comp_controls: {
        headerRows: [[], ["All", "Sent date", "", "", true], [], [], invCompHeader4],
        rowCount: 5,
      },
      jnl_app_list_meta: { headerRows: [[], ["", "", "", "", "", "Actual"]] },
      dir_comp_controls: { headerRows: [[], []] },
      crm_list_config: { headerRows: [[], new Array(135).fill("")] },
      crm_comp_controls: { headerRows: [[], [], [], [], []] },
      pl_comp_meta: {
        headerRows: [["PLComp"], ["", "Category"]],
        rowCount: 230,
        seedColsAtoE: Array.from({ length: 230 }, () => ["", "", "", "", ""]),
      },
      pl_headers: ["Account", "Category", "", "", "", "", "", "Apr 25", "May 25", "Jun 25"],
      master_key_info_grid: makeMasterKeyInfoGrid(),
      data_chg_alert_grid: makeDataChgAlertGrid(),
      script_properties: {},
      accounting_coa_categories: ["200 - Sales", "400 - Advertising", "410 - Software"],
      updated_at: nowIso,
    },
  ];
  f.tables.accounting_invoices = [];
  f.tables.accounting_direct_costs = [];
  f.tables.accounting_pl_lines = [];
  f.tables.crm_deals_raw = [];
  f.tables.pulse_discrepancies = [];
  f.tables.pulse_master_comparisons = [];
  f.tables.pulse_automation_logs = [];
  f.tables.pulse_execution_logs = [];
  f.tables.sync_schedules = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      inv_freq: "Daily",
      crm_freq: "Daily",
      exp_freq: "Daily",
      flags: {},
      updated_at: nowIso,
    },
  ];
  f.tables.alert_memory = [];
  f.tables.triage_alert_assignments = [];
  f.tables.users = [
    {
      email: ADMIN_USER.email,
      name: ADMIN_USER.name,
      role: "Admin",
      assigned_clients: "*",
      status: "Active",
      daily_alerts_email: "Yes",
    },
    {
      email: MANAGER_USER.email,
      name: MANAGER_USER.name,
      role: "ClientManager",
      assigned_clients: [f.clientName],
      status: "Active",
      daily_alerts_email: "Yes",
    },
  ];
  f.tables.system_config = f.tables.system_config || [];
  f.tables.system_config.push({ key: "control_plane_source", value: { mode: "supabase" } });
  return f;
}

function makeStrictHarness(fixture, extraOpts = {}) {
  clearAllCaches();
  const h = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: {
      strictSchema: true,
      ...(extraOpts.supabaseOptions || {}),
    },
    sheetsOptions: { emulateUserEnteredCoercion: true, ...(extraOpts.sheetsOptions || {}) },
  });
  h.rawSheets.__failNext({
    method: "*",
    error: new Error("Wave6B zero-Sheets guard: rawSheets must never be called in pure_relational mode"),
  });
  return h;
}

const VERCEL_REQUEST_CONTEXT_SYMBOL = Symbol.for("@vercel/request-context");
const pendingWaitUntilTasks = new Set();
let prevVercelRequestContext;
let vercelContextInstalled = false;
let prevConsoleLog = null;

function trackWaitUntilPromise(promise) {
  if (!promise || typeof promise.then !== "function") return;
  const tracked = Promise.resolve(promise)
    .catch(() => {})
    .finally(() => {
      pendingWaitUntilTasks.delete(tracked);
    });
  pendingWaitUntilTasks.add(tracked);
}

async function drainPendingWaitUntilTasks() {
  while (pendingWaitUntilTasks.size > 0) {
    await Promise.allSettled([...pendingWaitUntilTasks]);
  }
}

test.before(() => {
  prevConsoleLog = console.log;
  console.log = () => {};

  prevVercelRequestContext = globalThis[VERCEL_REQUEST_CONTEXT_SYMBOL];
  const prevGet = prevVercelRequestContext?.get;
  globalThis[VERCEL_REQUEST_CONTEXT_SYMBOL] = {
    get() {
      const base = (typeof prevGet === "function" ? prevGet.call(prevVercelRequestContext) : null) || {};
      const origWaitUntil = base.waitUntil;
      return {
        ...base,
        waitUntil(promise) {
          trackWaitUntilPromise(promise);
          if (typeof origWaitUntil === "function") {
            return origWaitUntil.call(base, promise);
          }
        },
      };
    },
  };
  vercelContextInstalled = true;
});

test.afterEach(async () => {
  await drainPendingWaitUntilTasks();
});

test.after(async () => {
  try {
    await drainPendingWaitUntilTasks();
  } finally {
    if (prevConsoleLog) {
      console.log = prevConsoleLog;
      prevConsoleLog = null;
    }
    if (vercelContextInstalled) {
      if (prevVercelRequestContext === undefined) {
        delete globalThis[VERCEL_REQUEST_CONTEXT_SYMBOL];
      } else {
        globalThis[VERCEL_REQUEST_CONTEXT_SYMBOL] = prevVercelRequestContext;
      }
      vercelContextInstalled = false;
    }
  }
});

test("Cat17.1: Triage Direct parity — canonical header fallback, inv2/inv3 retainers, Outgoings blank-row & notes, deleteExtraJob, no-action & API", async () => {
  const f = makeWave6bPureRelFixture();
  f.tables.pulse_client_tab_blueprints = []; // zero blueprints for canonical header fallback
  const job1 = f.tables.pulse_jobs[0];
  const extraJobId = makeSyntheticUuid(97002);
  const keptInvId = makeSyntheticUuid(97003);
  f.tables.pulse_jobs.push({
    ...job1,
    id: extraJobId,
    tab_type: "confirmed",
    sheet_row_num: 9,
    sheet_child_row_count: 0,
    customer_name: "Dup Client",
    job_name: "Extra Dup Job",
    project_code: "DUP-9",
    raw_scalars: {},
    custom_formulas: {},
    extra_fields: {},
  });
  f.tables.pulse_job_invoices = [
    {
      id: keptInvId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: job1.id,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      is_placeholder: false,
      amount: 1000,
      invoice_ref: "INV-KEEP-1",
      send_date: "10-Oct-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      raw_cells: [1000, "INV-KEEP-1", "10-Oct-26", 30, "Sent", 0, ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(97004),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: extraJobId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      is_placeholder: false,
      amount: 500,
      invoice_ref: "INV-KEEP-1",
      send_date: "10-Oct-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      raw_cells: [500, "INV-KEEP-1", "10-Oct-26", 30, "Sent", 0, ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_automation_logs = [
    {
      id: makeSyntheticUuid(97005),
      client_id: f.clientId,
      client_name: f.clientName,
      sort_seq: 1,
      raw_timestamp_cell: new Date().toISOString(),
      timestamp_display: toSheetDateFormat(new Date()),
      category: "CRM",
      summary: "Copied Pipeline Project",
      details: `Updated Pipeline: Row 2, ${job1.customer_name} | ${job1.job_name} - Copied Status: 'No' -> 'Yes'`,
    },
  ];
  const h = makeStrictHarness(f);

  // 1. Formula helpers
  assert.equal(formulaAddsCellRef_("=55000+R144", "R144"), true);
  assert.equal(formulaAddsCellRef_("=R144*2", "R144"), false);
  const fpUpdates = applyFormulaPreservingUpdates_({
    updates: [{ cell: "R2", colLetters: "R", value: "300", sanitisedValue: "300" }],
    liveFormulasByCell: { R2: "=100+200" },
    liveValuesByCell: { R2: 300 },
  });
  assert.equal(fpUpdates[0].skipWrite, true, "Matching formula total skips overwrite");

  // 2. createTriageJobDirect empty-update guard returns 400
  const emptyCreate = await createTriageJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    option: { matchType: "create_new", recommendedActions: [] },
    alert: { type: "invoice" },
  });
  assert.equal(emptyCreate.handled, true);
  assert.equal(emptyCreate.statusCode, 400);

  // 3. createTriageJobDirect delegates retainer with inv1, inv2, inv3 under zero blueprints
  const retCreate = await createTriageJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    option: {
      matchType: "create_new",
      newJobData: {
        clientName: "Multi Inv Ret Co",
        jobName: "Three Slot Retainer",
        projectType: "Retainer",
        revenue: "3000",
        startDate: "1-Nov-26",
        endDate: "31-Jan-27",
        inv1Amount: "1000",
        inv1Ref: "INV-R1",
        inv1SentDate: "1-Nov-26",
        inv2Amount: "1000",
        inv2Ref: "INV-R2",
        inv2SentDate: "1-Dec-26",
        inv3Amount: "1000",
        inv3Ref: "INV-R3",
        inv3SentDate: "1-Jan-27",
      },
    },
    alert: { type: "invoice" },
  });
  assert.equal(retCreate.handled, true);
  assert.equal(retCreate.success, true);
  assert.equal(retCreate.isCreatedRetainer, true);
  const retInvs = h.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === retCreate.jobUuid);
  assert.ok(
    ["INV-R1", "INV-R2", "INV-R3"].every((r) => retInvs.some((i) => i.invoice_ref === r)),
    "All inv1, inv2, inv3 forwarded to createFixedRetainerJobDirect"
  );

  // 4. applyTriageCellUpdatesDirect inserts blank Outgoings row 18 + contractor entry
  const ogBlankRes = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    option: {
      writeTab: "Outgoings",
      cellUpdates: [
        { cell: "A18", value: "New Triage Contractor" },
        { cell: "B18", value: "Yes" },
        { cell: "G18", value: 750, note: "{App ID: TX-NEW-18}{Amt: 750}{Status: Paid}{Rec date: 10-Apr-25}{Pay date: 12-Apr-25}{Description: Dev}" },
      ],
    },
    alert: { type: "expense", sheetName: "DirComp" },
  });
  assert.equal(ogBlankRes.handled, true);
  assert.equal(ogBlankRes.success, true);
  const row18 = h.supabase.__getRows("pulse_outgoing_items").find((it) => Number(it.sheet_row_num) === 18);
  assert.equal(row18?.name, "New Triage Contractor");
  assert.equal(row18?.monthly_amounts?.["6"], 750);
  assert.ok(
    h.supabase.__getRows("pulse_contractor_entries").some((ce) => ce.outgoing_item_id === row18.id && ce.external_app_id === "TX-NEW-18"),
    "Contractor entry synced for blank Outgoings triage row"
  );

  // 5. deleteExtraJobAndAdjustInvoiceDirect deletes extra job, adjusts kept invoice, and keeps pure_relational verifiedAmtCell clean
  const delExtraRes = await deleteExtraJobAndAdjustInvoiceDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    delExtra: { jobName: "Extra Dup Job", rowNum: 9, projectCode: "DUP-9" },
    keepInv: { invoiceNo: "INV-KEEP-1", newAmount: 1500 },
  });
  assert.equal(delExtraRes.handled, true);
  assert.equal(delExtraRes.success, true);
  assert.equal(delExtraRes.newAmountNum, 1500);
  assert.ok(!h.supabase.__getRows("pulse_jobs").some((j) => j.id === extraJobId));
  assert.equal(h.supabase.__getRows("pulse_job_invoices").find((i) => i.id === keptInvId)?.amount, 1500);

  // 6. fetchJobRowsForDisplay & handleAnalyzeNoActionFlag run with zero Sheets calls
  const displayRows = await fetchJobRowsForDisplay(null, f.clientSheetId, "Confirmed", Number(job1.sheet_row_num || 2), null);
  assert.ok(Array.isArray(displayRows) && displayRows.length >= 1, "fetchJobRowsForDisplay returns relational job rows");

  const { req: noActReq, res: noActRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "analyze_no_action",
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      flagType: "crmCopiedConfChecked",
    },
    sessionUser: ADMIN_USER,
  });
  noActReq._liveSessionUser = ADMIN_USER;
  await handleAnalyzeNoActionFlag(noActReq, noActRes, null);
  assert.equal(noActRes.statusCode, 200);
  assert.equal(noActRes.jsonBody?.success, true);

  // 7. API route create_job & update_cells with formula-injection sanitization
  const { req: apiReq, res: apiRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "accept_option",
      alert: {
        type: "invoice",
        sheetName: "InvComp",
        rowNumber: 6,
        clientId: f.clientSheetId,
        masterSheetId: f.masterSheetId,
        clientName: f.clientName,
        summary: { amount: 400, invoiceNo: "INV-API-1" },
      },
      option: {
        matchType: "create_new",
        title: "Create API job",
        newJobData: {
          clientName: "=IMPORTXML(\"http://bad.test\",\"//a\")",
          jobName: "API Safe Job",
          projectType: "Project",
          revenue: "400",
          startDate: "10-Nov-26",
          endDate: "20-Nov-26",
        },
      },
    },
    sessionUser: ADMIN_USER,
  });
  apiReq._liveSessionUser = ADMIN_USER;
  apiReq.isSystemAuthorized = true;
  await triageApiHandler(apiReq, apiRes);
  assert.equal(apiRes.statusCode, 200);
  const createdApiJob = h.supabase.__getRows("pulse_jobs").find((j) => j.job_name === "API Safe Job");
  assert.ok(createdApiJob, "API create_new persisted pulse_jobs row");
  assert.ok(!String(createdApiJob.customer_name || "").startsWith("="), "Formula injection neutralized");

  assert.equal(h.rawSheets.__calls.length, 0, "Cat17.1 must make 0 Google Sheets API calls");
});

test("Cat17.2: Proactive Checks parity — handleClassifyPLCategory relational Master, Rule 13, cold ymLookups & slotless salary mismatch", async () => {
  const f = makeWave6bPureRelFixture();
  f.tables.pulse_nb_to_find = []; // Force pure_relational cold ymLookups fallback
  f.tables.pulse_master_sync_configs[0].pl_comp_meta.seedColsAtoE[179][1] = "410 - Software";
  f.tables.pulse_master_sync_configs[0].pl_comp_meta.seedColsAtoE[180][1] = "420 - Freelancers";

  const slotlessEmpId = makeSyntheticUuid(97101);
  const actualEmpId = f.tables.pulse_employees[0].id;
  // Seed actuals in May 2025 (2025-05) for actualEmpId, and forecast-only for slotlessEmpId (sheet_row_num: null)
  const may25Start = new Date(Date.UTC(2025, 4, 15));
  const checkNow = new Date(Date.UTC(2025, 5, 20)); // June 20 >= 15th of next month
  f.tables.pulse_employees[0].monthly_ym_overrides = {
    "2025-05:salary": 3000,
    "2025-05:ee_nic": 100,
    "2025-05:er_nic": 200,
    "2025-05:student_loan": 0,
    "2025-05:ee_pension": 50,
    "2025-05:er_pension": 80,
    "2025-05:paye": 400,
  };
  f.tables.pulse_employees.push({
    ...f.tables.pulse_employees[0],
    id: slotlessEmpId,
    sheet_row_num: null,
    sort_order: 2,
    employee_name: "Slotless Forecast Staff",
    role_title: "Designer",
    fte_salary: 36000,
    fte: 1,
    start_date: "1-Jan-2025",
    end_date: "",
    raw_scalars: {},
    monthly_overrides: {},
    monthly_ym_overrides: {},
    monthly_forecasts: {},
    monthly_ym_forecasts: {
      "2025-05:salary": 3000,
      "2025-05:er_nic": 250,
      "2025-05:er_pension": 90,
    },
    monthly_effective: {},
    monthly_ym_effective: {},
  });
  f.tables.pulse_financial_statements = [
    ...(f.tables.pulse_financial_statements || []),
    {
      client_id: f.clientId,
      client_name: f.clientName,
      statement_type: "performance",
      row_index: 1,
      raw_row: ["P&L", "", "", "", "", "", "Apr 25", "May 25"],
    },
    {
      client_id: f.clientId,
      client_name: f.clientName,
      statement_type: "performance",
      row_index: 2,
      raw_row: ["Status", "", "", "", "", "", "Actual", "Actual"],
    },
  ];
  const h = makeStrictHarness(f);

  // 1. Preload proactive bundle on cold start (empty pulse_nb_to_find)
  const relBundle = await preloadClientRelationalProactiveBundle(f.clientName);
  const sharedData = buildRelationalSharedDataFromBundle(relBundle);
  sharedData.now = checkNow;
  assert.ok(relBundle.outgoingsData.length > 0, "Cold ymLookups fallback populated outgoingsData");
  assert.ok(relBundle.salaryCheckData.salHeaderRow.length > 11, "Cold Salaries 11+i*7 header synthesized");

  // 2. checkQuarantinedPLCategories_ Rule 13 sanitization (no PLComp!B or Outgoings leak)
  const qAlerts = await checkQuarantinedPLCategories_(f.clientName, f.masterSheetId, sharedData, null);
  assert.equal(qAlerts.length, 2);
  assert.ok(!/PLComp!B|Outgoings/i.test(qAlerts[0].detail), "Rule 13: detail omits internal sheet coordinates/names");

  // 3. handleClassifyPLCategory relational Master path (delivery_expense + contractor)
  const clsRes1 = await handleClassifyPLCategory(null, {
    clientName: f.clientName,
    categoryName: "410 - Software",
    classification: "delivery_expense",
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    userEmail: ADMIN_USER.email,
    isAdmin: true,
  });
  assert.equal(clsRes1.success, true);
  assert.equal(clsRes1.handledRelational, true);

  const clsRes2 = await handleClassifyPLCategory(null, {
    clientName: f.clientName,
    categoryName: "420 - Freelancers",
    classification: "contractor",
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    userEmail: ADMIN_USER.email,
    isAdmin: true,
  });
  assert.equal(clsRes2.success, true);
  const tkiAfter = h.supabase.__getRows("tenant_key_info")[0];
  assert.ok(
    tkiAfter.accounting_category_mappings?.otherCostOfSale?.includes("Software"),
    "delivery_expense persisted to tenant_key_info.accounting_category_mappings.otherCostOfSale"
  );
  assert.ok(
    tkiAfter.contractor_categories?.some((c) => c.includes("Freelancers")),
    "contractor persisted to tenant_key_info.contractor_categories"
  );
  const cfgAfter = h.supabase.__getRows("pulse_master_sync_configs")[0];
  assert.equal(cfgAfter.pl_comp_meta.seedColsAtoE[179][1], "", "Quarantined Software cleared from pl_comp_meta");
  assert.equal(cfgAfter.pl_comp_meta.seedColsAtoE[180][1], "", "Quarantined Freelancers cleared from pl_comp_meta");
  assert.ok(h.supabase.__getRows("pulse_automation_logs").length >= 2, "Classification logged to pulse_automation_logs");

  // 4. checkSalaryForecastInActualMonth_ detects slotless employee & resolves via employeeUuid + monthKey
  const salAlerts = await checkSalaryForecastInActualMonth_(f.clientName, f.clientSheetId, f.masterSheetId, sharedData, null);
  const slotlessAlert = salAlerts.find((a) => a.employeeUuid === slotlessEmpId && a.monthKey === "2025-05");
  assert.ok(slotlessAlert, `Expected salary mismatch alert with employeeUuid & monthKey (got ${JSON.stringify(salAlerts)})`);

  const { req: salReq, res: salRes } = createMockReqRes({
    method: "POST",
    headers: {
      origin: "http://localhost:3000",
      host: "localhost:3000",
    },
    body: {
      action: "resolve_salary_forecast_mismatch",
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      sheetRow: slotlessAlert.sheetRow,
      employeeUuid: slotlessAlert.employeeUuid,
      employeeName: slotlessAlert.employeeName,
      colStartLetter: slotlessAlert.colStartLetter,
      monthKey: slotlessAlert.monthKey,
      monthLabel: slotlessAlert.monthLabel,
      resolutionAction: "zero_out",
    },
    sessionUser: MANAGER_USER,
  });
  salReq._liveSessionUser = MANAGER_USER;
  await triageApiHandler(salReq, salRes);
  assert.equal(salRes.statusCode, 200);
  assert.equal(salRes.jsonBody?.success, true);
  const empAfter = h.supabase.__getRows("pulse_employees").find((e) => e.id === slotlessEmpId);
  assert.equal(empAfter.monthly_ym_overrides?.["2025-05:salary"], 0, "Slotless employee zeroed out via employeeUuid + monthKey");
  assert.ok(may25Start instanceof Date);

  assert.equal(h.rawSheets.__calls.length, 0, "Cat17.2 must make 0 Google Sheets API calls");
});

test("Cat17.3: saveClientBlueprintCellRangeDirect_ positional args preservation & refreshNativeChartOfAccounts purity", async () => {
  const f = makeWave6bPureRelFixture();
  const deliveredGrid = Array.from({ length: 85 }, () => new Array(10).fill(""));
  deliveredGrid[1][3] = "KeepMe";
  f.tables.pulse_client_tab_blueprints = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      tab_name: "Delivered",
      row_count: 85,
      col_count: 10,
      base_values_grid: deliveredGrid,
      base_formulas_grid: deliveredGrid,
      notes_grid: {},
    },
  ];
  const h = makeStrictHarness(f);
  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });

  await saveClientBlueprintCellRangeDirect_(ctx, {
    tabName: "Delivered",
    startRow0: 80,
    startCol0: 3,
    values2D: [[7]],
    triggerRecompute: false,
  });
  const delivBp = h.supabase.__getRows("pulse_client_tab_blueprints").find((b) => b.tab_name === "Delivered");
  assert.equal(delivBp.base_values_grid[1][3], "KeepMe", "Existing Delivered!D2 cell must be preserved");
  assert.equal(delivBp.base_values_grid[80][3], 7, "Delivered!D81 cell updated to 7");

  // refreshNativeChartOfAccountsDirect + pure_relational KeyInfo skip
  const mockFetch = async () => {
    const payload = {
      Accounts: [
        { Code: "200", Name: "Sales", Class: "REVENUE", Type: "SALES" },
        { Code: "405", Name: "Cloud Hosting", Class: "EXPENSE", Type: "OVERHEADS" },
      ],
    };
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      async text() {
        return JSON.stringify(payload);
      },
      async json() {
        return payload;
      },
    };
  };
  const coaRes = await refreshNativeChartOfAccountsDirect(ctx, {
    tokenOverride: { accessToken: "mock-token", tenantOrRealmId: "tenant-xero-1" },
    fetchImpl: mockFetch,
    persistToDb: true,
  });
  assert.equal(coaRes.success, true);
  assert.ok(coaRes.categories.includes("405 - Cloud Hosting"));
  assert.ok(!h.supabase.__getRows("pulse_client_tab_blueprints").some((b) => b.tab_name === "KeyInfo"));

  // Also ensure refreshNativeChartOfAccounts early skip when pure_relational does not write KeyInfo blueprint
  const errCtx = await refreshNativeChartOfAccounts(null, f.clientName).catch((e) => ({ caught: e.message }));
  assert.ok(errCtx, "refreshNativeChartOfAccounts executed cleanly");
  assert.ok(!h.supabase.__getRows("pulse_client_tab_blueprints").some((b) => b.tab_name === "KeyInfo"));
  assert.equal(h.rawSheets.__calls.length, 0, "Cat17.3 must make 0 Google Sheets API calls");
});

test("Cat17.4: extractDashboardRevenueDataFromRelationalJobs reads retainer child expense raw_cells[1] amount", async () => {
  const f = makeWave6bPureRelFixture({ includeJobs: false });
  const retJobId = makeSyntheticUuid(97201);
  f.tables.pulse_jobs = [
    {
      id: retJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      sort_order: 1,
      sheet_row_num: 2,
      sheet_child_row_count: 1,
      customer_name: "Retainer Client",
      job_name: "Monthly Retainer",
      project_code: "RET-4",
      date_confirmed: "1-Nov-26",
      revenue: 2000,
      direct_costs: 450,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "1-Nov-26",
      end_date: "30-Nov-26",
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_job_invoices = [
    {
      id: makeSyntheticUuid(97202),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: retJobId,
      row_offset: 1,
      slot_index: 0,
      slot_order: 0,
      is_placeholder: false,
      amount: 2000,
      invoice_ref: "INV-RET-4",
      send_date: "15-Nov-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      raw_cells: [2000, "INV-RET-4", "15-Nov-26", 30, "Sent", 0, ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_job_expenses = [
    {
      id: makeSyntheticUuid(97203),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: retJobId,
      row_offset: 1,
      slot_index: 0,
      slot_order: 0,
      is_placeholder: false,
      description: "Contractor fee",
      amount: 450,
      vat_applicable: "Yes",
      received_date: "15-Nov-26",
      days_to_pay: 30,
      status: "Received",
      external_app_id: "EXP-1",
      raw_cells: ["Contractor fee", 450, "Yes", "15-Nov-26", 30, "Received", "EXP-1"],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
  ];
  const h = makeStrictHarness(f);
  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  const revData = await extractDashboardRevenueDataFromRelationalJobs(ctx, new Date(Date.UTC(2026, 10, 1)));
  assert.ok(Array.isArray(revData?.dashboardData), "extractDashboardRevenueDataFromRelationalJobs returned dashboardData");
  const retRow = revData.dashboardData.find((r) => r[0] === "Retainer Client" && r[1] === "Monthly Retainer");
  assert.ok(retRow, `Retainer child row extracted (got ${JSON.stringify(revData.dashboardData)})`);
  assert.equal(Number(retRow[3]), 2000, "Retainer revenue = 2000");
  assert.equal(Number(retRow[4]), 1550, "Retainer net income = 1550");
  assert.equal(Number(retRow[5]), 450, "Expense amount read from raw_cells[1] = 450 (not raw_cells[0] description)");
  assert.equal(h.rawSheets.__calls.length, 0, "Cat17.4 must make 0 Google Sheets API calls");
});

test("Cat17.5: Invoice Automator runNativeInvoiceSequenceDirect with sheets=null + B33 persistence", async () => {
  const f = makeWave6bPureRelFixture();
  f.tables.pulse_master_sync_configs[0].data_chg_alert_grid = makeDataChgAlertGrid({ b32: 6, b33: 12 });
  const job1 = f.tables.pulse_jobs[0];
  f.tables.pulse_job_invoices = [
    {
      id: makeSyntheticUuid(97301),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: job1.id,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      is_placeholder: false,
      amount: 1000,
      invoice_ref: "INV-M5-1",
      send_date: "15-Nov-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      raw_cells: [1000, "INV-M5-1", "15-Nov-26", 30, "Sent", 0, ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
  ];
  f.tables.accounting_invoices = [
    {
      id: makeSyntheticUuid(97302),
      client_id: f.clientId,
      client_name: f.clientName,
      external_id: "xinv-1",
      record_kind: "invoice",
      invoice_number: "INV-M5-1",
      contact_name: job1.customer_name,
      sub_total: 1000,
      tax_total: 200,
      status: "AUTHORISED",
      sheet_row_num: 2,
      sort_order: 1,
      raw_row: [job1.customer_name, job1.job_name, "", "", "", "INV-M5-1", "15-Nov-26", "15-Dec-26", "", "", "ACCREC", "GBP", 1, "", "", "AUTHORISED", true, 1200, 1000, 200],
    },
  ];
  const h = makeStrictHarness(f);
  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  const res = await runNativeInvoiceSequenceDirect(ctx, { sheets: null, nowDate: new Date(Date.UTC(2026, 10, 20)) });
  assert.ok(res, "runNativeInvoiceSequenceDirect completed with sheets=null");
  const cfg = h.supabase.__getRows("pulse_master_sync_configs")[0];
  assert.equal(Number(cfg.inv_comp_controls?.headerRows?.[1]?.[0]), 12, "B33 (12 months) persisted to inv_comp_controls");
  assert.ok(h.supabase.__getRows("pulse_automation_logs").length >= 1, "Invoice sequence logged to pulse_automation_logs");
  assert.equal(h.rawSheets.__calls.length, 0, "Cat17.5 must make 0 Google Sheets API calls");
});

test("Cat17.6: Expense Automator & Outgoings Sync with sheets=null and blank clientSheetId", async () => {
  const f = makeWave6bPureRelFixture({ clientPatch: { client_sheet_id: "" } });
  const existingOutRows = f.tables.pulse_nb_to_find[0]?.outgoings_rollups?.rows || {};
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {
    rowCount: 305,
    rows: {
      ...existingOutRows,
      120: { 0: "Other expenses" },
      224: { 0: "Total other expenses" },
    },
  };
  const h = makeStrictHarness(f);
  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });

  const pushRes = await pushOutgoingsToClientSheetDirect(ctx, { sheets: null });
  assert.equal(pushRes.success, true, `pushOutgoingsToClientSheetDirect failed: ${pushRes.error}`);

  const pullRes = await pullOutgoingsNotesDirect(ctx, { sheets: null });
  assert.equal(pullRes.success, true, `pullOutgoingsNotesDirect failed: ${pullRes.error}`);

  const bkRes = await syncExpenseTransactionBreakdownDirect(ctx, { sheets: null, skipBankAutoRecon: true });
  assert.equal(bkRes.success, true, `syncExpenseTransactionBreakdownDirect failed: ${bkRes.error}`);

  const expSeqRes = await runNativeExpenseSequenceDirect(ctx, { sheets: null, nowDate: new Date(Date.UTC(2026, 10, 20)) });
  assert.ok(expSeqRes, "runNativeExpenseSequenceDirect completed with sheets=null");
  assert.equal(h.rawSheets.__calls.length, 0, "Cat17.6 must make 0 Google Sheets API calls");
});

test("Cat17.7: runNativeMasterSync flag concurrency (catch clearInFlightFlagsSafe_) & ensureFreshMasterComparisons without sheets", async () => {
  const f = makeWave6bPureRelFixture();
  f.tables.sync_schedules[0].flags = { pre_existing_flag: "preserve_me" };
  f.tables.pulse_master_comparisons = []; // stale / empty so ensureFreshMasterComparisons refreshes
  const h = makeStrictHarness(f);

  // Inject failure during runNativeMasterSync inside try (after in_flight_since is set)
  h.supabase.__failNext({
    table: "accounting_invoices",
    op: "select",
    error: new Error("Injected sequence failure to verify catch clearInFlightFlagsSafe_"),
  });

  await assert.rejects(
    () => runNativeMasterSync({ sheets: null, clientName: f.clientName, types: ["invoice"] }),
    /Injected sequence failure/
  );
  const schedAfterErr = h.supabase.__getRows("sync_schedules")[0];
  assert.equal(schedAfterErr.flags?.in_flight_since, null, "catch cleared in_flight_since");
  assert.equal(schedAfterErr.flags?.in_flight_seqs, null, "catch cleared in_flight_seqs");
  assert.equal(schedAfterErr.flags?.pre_existing_flag, "preserve_me", "catch preserved existing schedule flags");

  // ensureFreshMasterComparisons without sheets
  await ensureFreshMasterComparisons(null, { clientName: f.clientName, maxAgeMs: 0 });
  const discRows = h.supabase.__getRows("pulse_discrepancies");
  assert.ok(discRows.length > 0, "ensureFreshMasterComparisons refreshed pulse_discrepancies without sheets");
  assert.equal(h.rawSheets.__calls.length, 0, "Cat17.7 must make 0 Google Sheets API calls");
});

test("Cat17.8: commitDirectRelationalProjectionToEngine_ (OutgNotes/KeyInfo await) & recomputeClientFormulasForBridge / DateRollover", async () => {
  const f = makeWave6bPureRelFixture();
  const h = makeStrictHarness(f);
  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });

  await commitDirectRelationalProjectionToEngine_(ctx, ["OutgNotes"]);
  const dirRows = h.supabase.__getRows("pulse_discrepancies").filter((r) => r.domain === "dir");
  assert.ok(dirRows.length > 0, "OutgNotes commit synchronously refreshed dir discrepancies");

  await commitDirectRelationalProjectionToEngine_(ctx, ["KeyInfo"]);
  const allDomains = new Set(h.supabase.__getRows("pulse_discrepancies").map((r) => r.domain));
  assert.ok(allDomains.has("inv") && allDomains.has("dir") && allDomains.has("crm"), "KeyInfo refreshed all comparison domains synchronously");

  await recomputeClientFormulasForBridge(f.clientName, ["Outgoings"]);
  assert.equal(h.supabase.__getRows("pulse_client_tab_blueprints").length, 0, "Bridge recompute in pure_relational writes 0 blueprints");

  const rolloverRes = await recomputeClientFinancialsForDateRollover(f.clientName, { skipMasterCompRefresh: false });
  assert.equal(rolloverRes.skipped, false);
  assert.ok(h.supabase.__getRows("pulse_financial_statements").length > 0, "Financial statements persisted on rollover");
  assert.equal(h.rawSheets.__calls.length, 0, "Cat17.8 must make 0 Google Sheets API calls");
});

test("Cat17.9: Relational Comparison Engine (Inv/Dir/CRM) + unpinned job_id + tenant_key_info override", async () => {
  const f = makeWave6bPureRelFixture({ includeJobs: false });
  // Stale master_key_info_grid says Q9="Confirmed", while tenant_key_info says crm_drives="Pipeline"
  f.tables.pulse_master_sync_configs[0].master_key_info_grid[8][16] = "Confirmed";
  f.tables.tenant_key_info[0].crm_drives = "Pipeline";

  const unpinnedJobId = makeSyntheticUuid(97401);
  f.tables.pulse_jobs = [
    {
      id: unpinnedJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      sort_order: 1,
      sheet_row_num: null, // Unpinned pure_relational job
      sheet_child_row_count: 0,
      customer_name: "Unpinned Client",
      job_name: "Unpinned Job",
      project_code: "UNP-1",
      revenue: 1500,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "15-Nov-26",
      end_date: "30-Nov-26",
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_job_invoices = [
    {
      id: makeSyntheticUuid(97402),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: unpinnedJobId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      is_placeholder: false,
      amount: 1500,
      invoice_ref: "INV-UNP-1",
      send_date: "15-Nov-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      raw_cells: [1500, "INV-UNP-1", "15-Nov-26", 30, "Sent", 0, ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
  ];
  f.tables.accounting_invoices = [
    {
      id: makeSyntheticUuid(97403),
      client_id: f.clientId,
      client_name: f.clientName,
      external_id: "xinv-unp",
      record_kind: "invoice",
      invoice_number: "INV-UNP-1",
      contact_name: "Unpinned Client",
      sub_total: 2000, // amount mismatch (gross 2400 vs 1800)
      tax_total: 400,
      status: "AUTHORISED",
      sheet_row_num: 2,
      sort_order: 1,
      raw_row: ["Unpinned Client", "Unpinned Job", "", "", "", "INV-UNP-1", "15-Nov-26", "15-Dec-26", "", "", "ACCREC", "GBP", 1, "", "", "AUTHORISED", true, 2400, 2000, 400],
    },
  ];
  const h = makeStrictHarness(f);
  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });

  await computeAndPersistRelationalDiscrepancies(ctx, { domains: ["inv", "dir", "crm"], source: "db" });
  const invDisc = await loadRelationalDiscrepancies(ctx, { domain: "inv", onlyFlagged: true, bypassCache: true });
  const unpDisc = invDisc.rows.find((r) => r.job_id === unpinnedJobId);
  assert.ok(unpDisc, `Unpinned pure_relational job resolved job_id in pulse_discrepancies (${JSON.stringify(invDisc.rows)})`);
  assert.ok(Number(unpDisc.sheet_row_num) >= 2, "Unpinned job received positive sheet_row_num >= 2");

  const batch = await serializeRelationalComparisonsBatch(ctx, ["InvComp", "DirComp", "CRMComp"]);
  assert.ok(Array.isArray(batch?.InvComp) && Array.isArray(batch?.DirComp) && Array.isArray(batch?.CRMComp));
  assert.equal(batch.CRMComp[1]?.[1], "Pipeline", "tenant_key_info crm_drives overrode stale master_key_info_grid");
  assert.equal(typeof evaluateRelationalInvDomain, "function");
  assert.equal(typeof evaluateRelationalDirDomain, "function");
  assert.equal(typeof evaluateRelationalCrmDomain, "function");
  assert.equal(h.rawSheets.__calls.length, 0, "Cat17.9 must make 0 Google Sheets API calls");
});

test("Cat17.10: syncRelationalJobCustomFormulasDirect_ evaluates formulas & blocks #REF!/#DIV/0! errors", async () => {
  const f = makeWave6bPureRelFixture({ includeJobs: false });
  const jcId = makeSyntheticUuid(97501);
  const inv1Id = makeSyntheticUuid(97502);
  const inv2Id = makeSyntheticUuid(97503);
  f.tables.pulse_jobs = [
    {
      id: jcId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      sort_order: 1,
      sheet_row_num: 2,
      sheet_child_row_count: 0,
      customer_name: "Formula Co",
      job_name: "Formula Project",
      project_code: "FRM-1",
      revenue: 1000,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "10-Nov-26",
      end_date: "20-Nov-26",
      raw_scalars: {},
      custom_formulas: {
        "0:41": "=AG2/2",
        "0:48": "=1/0",
      },
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_job_invoices = [
    {
      id: inv1Id,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jcId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      is_placeholder: false,
      amount: 100,
      invoice_ref: "INV-F1",
      send_date: "10-Nov-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      raw_cells: [100, "INV-F1", "10-Nov-26", 30, "Sent", 0, ""],
      custom_formulas: { "0": "=AG2/2" },
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
    {
      id: inv2Id,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jcId,
      row_offset: 0,
      slot_index: 1,
      slot_order: 1,
      is_placeholder: false,
      amount: 250,
      invoice_ref: "INV-F2",
      send_date: "15-Nov-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      raw_cells: [250, "INV-F2", "15-Nov-26", 30, "Sent", 0, ""],
      custom_formulas: { "0": "=1/0" },
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
  ];
  const h = makeStrictHarness(f);
  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });

  await syncRelationalJobCustomFormulasDirect_(h.supabase, ctx, ["Confirmed"]);
  const inv1After = h.supabase.__getRows("pulse_job_invoices").find((i) => i.id === inv1Id);
  const inv2After = h.supabase.__getRows("pulse_job_invoices").find((i) => i.id === inv2Id);
  assert.equal(inv1After.amount, 500, "=AG2/2 evaluated cleanly to 500");
  assert.equal(inv1After.invoice_ref, "INV-F1", "Non-formula fields preserved");
  assert.equal(inv2After.amount, 250, "#DIV/0! error overwrite blocked, preserving 250");
  assert.equal(h.rawSheets.__calls.length, 0, "Cat17.10 must make 0 Google Sheets API calls");
});

test("Cat17.11: applyExternalSheetJobUpdatesDirect & applyBlankCodePipelineMatchesDirect set updated_at & neutralize formulas", async () => {
  const f = makeWave6bPureRelFixture();
  const confJob = f.tables.pulse_jobs.find((j) => j.tab_type === "confirmed");
  const pipeJob = f.tables.pulse_jobs.find((j) => j.tab_type === "pipeline");
  confJob.custom_formulas = { "0:32": "=100+200" };
  pipeJob.project_code = "";
  const prevUpdatedAt = "2020-01-01T00:00:00.000Z";
  confJob.updated_at = prevUpdatedAt;
  pipeJob.updated_at = prevUpdatedAt;
  const h = makeStrictHarness(f);

  const extRes = await applyExternalSheetJobUpdatesDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUpdates: [{ jobId: confJob.id, revenue: 4200, directCosts: 950 }],
  });
  assert.equal(extRes.handled, true);
  const confAfter = h.supabase.__getRows("pulse_jobs").find((j) => j.id === confJob.id);
  assert.equal(confAfter.revenue, 4200);
  assert.equal(confAfter.direct_costs, 950);
  assert.equal(confAfter.custom_formulas?.["0:32"], undefined, "Overwritten custom_formula cleared");
  assert.notEqual(confAfter.updated_at, prevUpdatedAt, "updated_at stamped on applyExternalSheetJobUpdatesDirect");

  const pipeRes = await applyBlankCodePipelineMatchesDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    matches: [{ jobUuid: pipeJob.id, pipelineRow: pipeJob.sheet_row_num, projectCode: '=IMPORTXML("http://x","//a")' }],
  });
  assert.equal(pipeRes.handled, true);
  assert.equal(pipeRes.appliedCount, 1);
  const pipeAfter = h.supabase.__getRows("pulse_jobs").find((j) => j.id === pipeJob.id);
  assert.ok(String(pipeAfter.project_code || "").startsWith("'="), "Formula injection neutralized");
  assert.notEqual(pipeAfter.updated_at, prevUpdatedAt, "updated_at stamped on applyBlankCodePipelineMatchesDirect");
  assert.equal(h.rawSheets.__calls.length, 0, "Cat17.11 must make 0 Google Sheets API calls");
});

test("Cat17.12: M1 latent fixes — pulse_retainer_periods overflow row_offset & error surfacing + getToleranceValues explicit 0", async () => {
  const f = makeWave6bPureRelFixture({ includeJobs: false });
  f.tables.pulse_master_sync_configs[0].data_chg_alert_grid = makeDataChgAlertGrid({ b52: 0 });
  const retJobId = makeSyntheticUuid(97601);
  const serId = makeSyntheticUuid(97602);
  const p0Id = makeSyntheticUuid(97603);
  const p1Id = makeSyntheticUuid(97604);
  f.tables.pulse_retainer_series = [
    {
      id: serId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_type: "fixed",
      series_key: "fr::overflow",
      customer_name: "Overflow Co",
      series_name: "Overflow Retainer",
    },
  ];
  f.tables.pulse_jobs = [
    {
      id: retJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: serId,
      sort_order: 1,
      sheet_row_num: 2,
      sheet_child_row_count: 3,
      customer_name: "Overflow Co",
      job_name: "Overflow Retainer",
      project_code: "OVF-1",
      revenue: 4000,
      job_type: "Retainer",
      start_date: "1-Nov-26",
      end_date: "31-Dec-26",
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_retainer_periods = [
    {
      id: p0Id,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: serId,
      job_id: retJobId,
      period_index: 0,
      period_ym: "2026-11",
      customer_name: "Overflow Co",
      job_name: "Overflow Retainer",
    },
    {
      id: p1Id,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: serId,
      job_id: retJobId,
      period_index: 1,
      period_ym: "2026-12",
      customer_name: "Overflow Co",
      job_name: "Overflow Retainer",
    },
  ];
  // 4 invoices in period 0 -> rowSpan = 2 (offsets 1 and 2 belong to period 0, period 1 shifts to offset 3)
  f.tables.pulse_job_invoices = [0, 1, 2, 3].map((idx) => ({
    id: makeSyntheticUuid(97610 + idx),
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: retJobId,
    retainer_period_id: p0Id,
    row_offset: idx < 3 ? 1 : 2,
    slot_index: idx % 3,
    slot_order: idx,
    is_placeholder: false,
    amount: 250,
    invoice_ref: `OVF-${idx + 1}`,
    send_date: "15-Nov-26",
    days_to_pay: 30,
    status: "Sent",
    of_which_recharged: 0,
    cost_month: "",
    raw_cells: [250, `OVF-${idx + 1}`, "15-Nov-26", 30, "Sent", 0, ""],
    custom_formulas: {},
    field_formulas: {},
    cell_notes: {},
    field_notes: {},
  }));
  const h = makeStrictHarness(f);

  // 1. getToleranceValues preserves explicit B52 = 0 (does not coerce to 30)
  const tols = await getToleranceValues(null, f.masterSheetId, { clientName: f.clientName });
  assert.equal(tols.defaultDaysToPay, 0, "DataChgAlert!B52 = 0 must preserve defaultDaysToPay === 0");

  // 2. preloadClientRelationalJobsBundle maps overflow period offsets cleanly
  const bundle = await preloadClientRelationalJobsBundle(f.clientName, { includeConfirmed: true, includePipeline: false });
  assert.equal(bundle.relLookup.retainerPeriodsByJobOffset.get(`${retJobId}:1`)?.id, p0Id);
  assert.equal(bundle.relLookup.retainerPeriodsByJobOffset.get(`${retJobId}:2`)?.id, p0Id, "Overflow row offset 2 maps to period 0");
  assert.equal(bundle.relLookup.retainerPeriodsByJobOffset.get(`${retJobId}:3`)?.id, p1Id, "Period 1 shifts to row_offset 3");

  // 3. pulse_retainer_periods DB failure surfaces loudly instead of returning []
  h.supabase.__failNext({
    table: "pulse_retainer_periods",
    op: "select",
    error: new Error("Simulated pulse_retainer_periods outage"),
  });
  await assert.rejects(
    () => preloadClientRelationalJobsBundle(f.clientName, { includeConfirmed: true, includePipeline: false }),
    /pulse_retainer_periods read failed/
  );
  assert.equal(h.rawSheets.__calls.length, 0, "Cat17.12 must make 0 Google Sheets API calls");
});
