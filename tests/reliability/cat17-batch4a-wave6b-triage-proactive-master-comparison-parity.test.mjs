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
const {
  BRIDGE_BIDIRECTIONAL_TABS,
  checkAndSyncClientSheetBridge,
} = await import("../../services/clientSheetBridgeService.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalReconCache } = await import("../../services/relationalReconService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateTenantKeyInfoCache, upsertTenantKeyInfo } = await import("../../services/tenantKeyInfoService.js");
const {
  invalidateClientYmLookupsCache,
  saveSalaryForecastOverrideDirect,
} = await import("../../services/relationalWorkspaceService.js");
const { projectRelationalTabsForBridge } = await import("../../services/sheetBridge/sheetBridgeProjector.js");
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
const {
  preloadClientRelationalJobsBundle,
  buildRelationalFormattedTabRowsFromBundle,
  projectPhase8ModelToTabGrid,
} = await import("../../services/relationalJobsService.js");
const { handleGetRetainerJobs } = await import("../../services/retainers.js");
const { saveIntegrationTokens } = await import("../../services/vaultService.js");
const { buildAlertFingerprint } = await import("../../services/alertMemory.js");
const { handleAnalyzeAlert } = await import("../../services/triageAnalyzerService.js");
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
const { wrapSheetId } = await import("../../services/userPermissions.js");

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
      tabName: "Outgoings",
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
  assert.equal(noActRes.body?.success, true);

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

  // 8. Reviewer Finding 1: Outgoings formula injection preservation + legitimate apostrophe text
  const ogInj19 = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    option: {
      tabName: "Outgoings",
      cellUpdates: [
        { cell: "A19", value: '=IMPORTXML("http://bad.test","//a")' },
        { cell: "B19", value: "Yes" },
        { cell: "G19", value: "=100+200" },
      ],
    },
    alert: { type: "expense", sheetName: "DirComp" },
  });
  assert.equal(ogInj19.success, true);
  const row19 = h.supabase.__getRows("pulse_outgoing_items").find((it) => Number(it.sheet_row_num) === 19);
  assert.equal(row19?.name, '\'=IMPORTXML("http://bad.test","//a")');
  assert.equal(row19?.raw_scalars?.["0"], '\'=IMPORTXML("http://bad.test","//a")');
  assert.equal(row19?.monthly_amounts?.["6"], "'=100+200");
  assert.equal(row19?.custom_formulas?.["0"], undefined);
  assert.equal(row19?.custom_formulas?.["6"], undefined);

  const ogInj20 = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    option: {
      tabName: "Outgoings",
      cellUpdates: [
        { cell: "A20", value: "=100+200" },
        { cell: "A21", value: "' =1+1" },
        { cell: "A22", value: "Acme's Ltd" },
      ],
    },
    alert: { type: "expense", sheetName: "DirComp" },
  });
  assert.equal(ogInj20.success, true);
  const row20 = h.supabase.__getRows("pulse_outgoing_items").find((it) => Number(it.sheet_row_num) === 20);
  const row21 = h.supabase.__getRows("pulse_outgoing_items").find((it) => Number(it.sheet_row_num) === 21);
  const row22 = h.supabase.__getRows("pulse_outgoing_items").find((it) => Number(it.sheet_row_num) === 22);
  assert.equal(row20?.name, "'=100+200");
  assert.equal(row20?.custom_formulas?.["0"], undefined);
  assert.equal(row21?.name, "'=1+1");
  assert.equal(row22?.name, "Acme's Ltd");

  // 9. Challenger Bug 5 & Bug 5 minor: Fixed Retainer formula escaping & keptInv.raw_cells remains an Array
  const keptInvAfter = h.supabase.__getRows("pulse_job_invoices").find((i) => i.id === keptInvId);
  assert.equal(Array.isArray(keptInvAfter?.raw_cells), true, "deleteExtraJobAndAdjustInvoiceDirect preserves raw_cells Array");
  assert.equal(keptInvAfter?.raw_cells?.[0], 1500);

  const retFormulaCreate = await createTriageJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    option: {
      matchType: "create_new",
      newJobData: {
        clientName: '=IMPORTXML("http://bad","//a")',
        jobName: "=1+1",
        projectCode: "=2+2",
        projectType: "Retainer",
        revenue: "1000",
        startDate: "1-Nov-26",
        endDate: "31-Dec-26",
      },
    },
    alert: { type: "invoice" },
  });
  assert.equal(retFormulaCreate.handled, true);
  assert.equal(retFormulaCreate.success, true);
  const retFormulaJob = h.supabase.__getRows("pulse_jobs").find((j) => j.id === retFormulaCreate.jobUuid);
  assert.equal(retFormulaJob?.customer_name, '\'=IMPORTXML("http://bad","//a")');
  assert.equal(retFormulaJob?.job_name, "'=1+1");
  assert.equal(retFormulaJob?.project_code, "'=2+2");
  assert.equal(retFormulaJob?.custom_formulas?.["fg:0:0"], undefined);

  // 10. Challenger Bug 4: Unpinned multi-row applyTriageCellUpdatesDirect shifts virtual AP2 to placedBaseRow
  const unpRetId = makeSyntheticUuid(97091);
  const unpInvId = makeSyntheticUuid(97092);
  await h.supabase.from("pulse_jobs").insert({
    ...job1,
    id: unpRetId,
    sort_order: 99,
    sheet_row_num: null,
    sheet_child_row_count: 2,
    customer_name: "Unpinned Ret Co",
    job_name: "Unpinned Multi Retainer",
    project_code: "UNP-RET-9",
    revenue: 3000,
    job_type: "Retainer",
    raw_scalars: {},
    custom_formulas: {},
    extra_fields: {},
  });
  await h.supabase.from("pulse_job_invoices").insert({
    id: unpInvId,
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: unpRetId,
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    is_placeholder: false,
    amount: 1000,
    invoice_ref: "INV-UNP-RET",
    send_date: "15-Nov-26",
    days_to_pay: 30,
    status: "Sent",
    of_which_recharged: 0,
    cost_month: "",
    raw_cells: [1000, "INV-UNP-RET", "15-Nov-26", 30, "Sent", 0, ""],
    custom_formulas: {},
    field_formulas: {},
    cell_notes: {},
    field_notes: {},
  });
  const unpCellRes = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    option: {
      jobUuid: unpRetId,
      jobName: "Unpinned Multi Retainer",
      tabName: "Confirmed",
      cellUpdates: [{ cell: "AP2", value: 1250 }],
    },
    alert: { type: "invoice", sheetName: "InvComp", summary: { invoiceNo: "INV-UNP-RET", amount: 1250, status: "Sent" } },
  });
  assert.equal(unpCellRes.handled, true);
  assert.equal(unpCellRes.success, true);
  assert.equal(unpCellRes.cellsWritten, 1);
  const unpJobAfter = h.supabase.__getRows("pulse_jobs").find((j) => j.id === unpRetId);
  const unpInvAfter = h.supabase.__getRows("pulse_job_invoices").find((i) => i.id === unpInvId);
  assert.equal(unpJobAfter?.sheet_row_num, null, "Unpinned job keeps sheet_row_num === null");
  assert.equal(unpInvAfter?.amount, 1250, "Unpinned job parent invoice row_offset=0 updated to 1250");

  const unpBundle = await preloadClientRelationalJobsBundle(f.clientName, { includeConfirmed: true, includePipeline: false });
  buildRelationalFormattedTabRowsFromBundle(unpBundle, "Confirmed");
  let unpPlacedRow = null;
  for (const [k, j] of (unpBundle?.relLookup?.jobsByTabAndRow || new Map()).entries()) {
    if (k.startsWith("confirmed:") && j?.id === unpRetId) {
      const rNum = parseInt(k.slice("confirmed:".length), 10);
      if (Number.isInteger(rNum) && rNum >= 2) {
        unpPlacedRow = rNum;
        break;
      }
    }
  }
  assert.ok(unpPlacedRow && unpPlacedRow > 2, `Expected unpinned job placedBaseRow > 2 (got ${unpPlacedRow})`);
  const unpPlacedRes = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    option: {
      jobUuid: unpRetId,
      jobName: "Unpinned Multi Retainer",
      tabName: "Confirmed",
      cellUpdates: [{ cell: `AP${unpPlacedRow}`, value: 1350 }],
    },
    alert: { type: "invoice", sheetName: "InvComp", summary: { invoiceNo: "INV-UNP-RET", amount: 1350, status: "Sent" } },
  });
  assert.equal(unpPlacedRes.handled, true);
  assert.equal(unpPlacedRes.success, true);
  assert.equal(unpPlacedRes.cellsWritten, 1);
  assert.equal(h.supabase.__getRows("pulse_job_invoices").find((i) => i.id === unpInvId)?.amount, 1350);

  // 11. Challenger Bug 2: Confirmed applyTriageCellUpdatesDirect preserves leading "'" formula escapes in pulse_jobs, pulse_job_invoices, pulse_job_expenses
  const formJobId = makeSyntheticUuid(97095);
  const formInvId = makeSyntheticUuid(97096);
  const formExpId = makeSyntheticUuid(97097);
  await h.supabase.from("pulse_jobs").insert({
    ...job1,
    id: formJobId,
    sort_order: 2,
    sheet_row_num: 2,
    sheet_child_row_count: 0,
    customer_name: "Safe Co",
    job_name: "Safe Job",
    project_code: "SAFE-2",
    revenue: 2000,
    raw_scalars: {},
    custom_formulas: {},
    extra_fields: {},
  });
  await h.supabase.from("pulse_job_invoices").insert({
    id: formInvId,
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: formJobId,
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    is_placeholder: false,
    amount: 2000,
    invoice_ref: "INV-SAFE-2",
    send_date: "15-Nov-26",
    days_to_pay: 30,
    status: "Sent",
    of_which_recharged: 0,
    cost_month: "",
    raw_cells: [2000, "INV-SAFE-2", "15-Nov-26", 30, "Sent", 0, ""],
    custom_formulas: {},
    field_formulas: {},
    cell_notes: {},
    field_notes: {},
  });
  await h.supabase.from("pulse_job_expenses").insert({
    id: formExpId,
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: formJobId,
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    is_placeholder: false,
    description: "Safe Exp",
    amount: 100,
    vat_applicable: "Yes",
    received_date: "15-Nov-26",
    days_to_pay: 30,
    status: "Paid",
    external_app_id: "EXP-SAFE-2",
    raw_cells: ["Safe Exp", 100, "Yes", "15-Nov-26", 30, "Paid", "EXP-SAFE-2"],
    custom_formulas: {},
    field_formulas: {},
    cell_notes: {},
    field_notes: {},
  });
  // Ensure job1 is not also pinned at row 2 so row 2 resolves unambiguously to formJobId
  await h.supabase.from("pulse_jobs").update({ sheet_row_num: 12 }).eq("id", job1.id);

  const confFormulaRes = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    option: {
      jobUuid: formJobId,
      tabName: "Confirmed",
      cellUpdates: [
        { cell: "A2", value: "Acme's Ltd" },
        { cell: "B2", value: '=IMPORTXML("http://bad","//a")' },
        { cell: "AQ2", value: "' =1+1" },
        { cell: "BX2", value: "+cmd|'/C calc'!A0" },
      ],
    },
    alert: { type: "invoice", sheetName: "InvComp", summary: { invoiceNo: "INV-SAFE-2", amount: 2000, status: "Sent" } },
  });
  assert.equal(confFormulaRes.handled, true);
  assert.equal(confFormulaRes.success, true);
  const formJobAfter = h.supabase.__getRows("pulse_jobs").find((j) => j.id === formJobId);
  const formInvAfter = h.supabase.__getRows("pulse_job_invoices").find((i) => i.id === formInvId);
  const formExpAfter = h.supabase.__getRows("pulse_job_expenses").find((e) => e.id === formExpId);
  assert.equal(formJobAfter?.customer_name, "Acme's Ltd", "Legitimate apostrophe preserved cleanly");
  assert.equal(formJobAfter?.job_name, '\'=IMPORTXML("http://bad","//a")', "Confirmed B2 formula escape preserved");
  assert.equal(formInvAfter?.invoice_ref, "'=1+1", "Confirmed AQ2 formula escape preserved");
  assert.equal(formExpAfter?.description, "'+cmd|'/C calc'!A0", "Confirmed BX2 formula escape preserved in description");
  assert.equal(formExpAfter?.raw_cells?.[0], "'+cmd|'/C calc'!A0", "Confirmed BX2 formula escape preserved in raw_cells[0]");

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
  assert.ok(
    Array.isArray(tkiAfter.pl_categories) &&
      tkiAfter.pl_categories.includes("Software") &&
      tkiAfter.pl_categories.includes("Freelancers"),
    "classified categories added to tenant_key_info.pl_categories"
  );
  const tkiAfterCls = h.supabase.__getRows("tenant_key_info")[0];
  assert.equal(tkiAfterCls?.connector_state?.pl_comp_meta?.seedColsAtoE?.[179]?.[1], "", "Quarantined Software cleared from pl_comp_meta");
  assert.equal(tkiAfterCls?.connector_state?.pl_comp_meta?.seedColsAtoE?.[180]?.[1], "", "Quarantined Freelancers cleared from pl_comp_meta");
  assert.ok(h.supabase.__getRows("pulse_automation_logs").length >= 2, "Classification logged to pulse_automation_logs");

  // 4. checkSalaryForecastInActualMonth_ detects slotless employee & resolves via employeeUuid + monthKey
  const salAlerts = await checkSalaryForecastInActualMonth_(f.clientName, f.clientSheetId, f.masterSheetId, sharedData, null);
  const slotlessAlert = salAlerts.find((a) => a.employeeUuid === slotlessEmpId && a.monthKey === "2025-05");
  assert.ok(slotlessAlert, `Expected salary mismatch alert with employeeUuid & monthKey (got ${JSON.stringify(salAlerts)})`);

  const { req: salReq, res: salRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "resolve_salary_forecast_mismatch",
      clientName: f.clientName,
      clientSheetId: wrapSheetId(f.clientSheetId),
      masterSheetId: wrapSheetId(f.masterSheetId),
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
  assert.equal(salRes.body?.success, true);
  const empAfter = h.supabase.__getRows("pulse_employees").find((e) => e.id === slotlessEmpId);
  assert.equal(empAfter.monthly_ym_overrides?.["2025-05:salary"], 0, "Slotless employee zeroed out via employeeUuid + monthKey");
  assert.ok(may25Start instanceof Date);

  // 5. Challenger Bug 3: Slotless update_start_date & saveSalaryForecastOverrideDirect
  const { req: salStartReq, res: salStartRes } = createMockReqRes({
    method: "POST",
    body: {
      action: "resolve_salary_forecast_mismatch",
      clientName: f.clientName,
      clientSheetId: wrapSheetId(f.clientSheetId),
      masterSheetId: wrapSheetId(f.masterSheetId),
      sheetRow: null,
      employeeUuid: slotlessEmpId,
      employeeName: "Slotless Forecast Staff",
      newStartDate: "2025-06-01",
      resolutionAction: "update_start_date",
    },
    sessionUser: MANAGER_USER,
  });
  salStartReq._liveSessionUser = MANAGER_USER;
  await triageApiHandler(salStartReq, salStartRes);
  assert.equal(salStartRes.statusCode, 200);
  assert.equal(salStartRes.body?.success, true);
  assert.equal(salStartRes.body?.formattedStartDate, "1-Jun-25");
  const empAfterStart = h.supabase.__getRows("pulse_employees").find((e) => e.id === slotlessEmpId);
  assert.equal(empAfterStart?.start_date, "01/06/2025");
  assert.equal(empAfterStart?.sheet_row_num, null);

  const fcSlotlessRes = await saveSalaryForecastOverrideDirect({
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    sheetRow: null,
    employeeUuid: slotlessEmpId,
    monthKeys: ["2025-07"],
    salaryAmount: 3500,
    sessionUserEmail: MANAGER_USER.email,
  });
  assert.equal(fcSlotlessRes.handled, true);
  assert.equal(fcSlotlessRes.success, true);
  assert.equal(fcSlotlessRes.sheetRow, null);
  const empAfterFc = h.supabase.__getRows("pulse_employees").find((e) => e.id === slotlessEmpId);
  assert.equal(empAfterFc?.monthly_ym_overrides?.["2025-07:salary"], 3500);

  // 6. Reviewer Finding 2: needsOutgoingsProvision succeeds with blank client_sheet_id
  await h.supabase.from("clients").update({ client_sheet_id: "" }).eq("id", f.clientId);
  clearAllCaches();
  const clsBlankSheet = await handleClassifyPLCategory(null, {
    clientName: f.clientName,
    categoryName: "430 - Blank Sheet Expense",
    classification: "delivery_expense",
    masterSheetId: f.masterSheetId,
    clientSheetId: "",
    userEmail: ADMIN_USER.email,
    isAdmin: true,
  });
  assert.equal(clsBlankSheet.success, true);
  assert.equal(clsBlankSheet.handledRelational, true);
  assert.ok(
    h.supabase.__getRows("pulse_outgoing_items").some(
      (it) => it.section === "expense" && String(it.name || "").includes("Blank Sheet Expense")
    ),
    "needsOutgoingsProvision inserts category into pulse_outgoing_items even with blank client_sheet_id"
  );

  // 7. non_delivery_expense updates tenant_key_info.pl_categories immediately, logs synchronously, and offloads sync to waitUntil
  await drainPendingWaitUntilTasks();
  await h.supabase.from("clients").update({ client_sheet_id: f.clientSheetId }).eq("id", f.clientId);
  const tkiBeforeCharity = h.supabase.__getRows("tenant_key_info")[0];
  const prevPlMeta = tkiBeforeCharity?.connector_state?.pl_comp_meta || {};
  const seedWithCharity = prevPlMeta.seedColsAtoE.map((r) => (Array.isArray(r) ? [...r] : []));
  seedWithCharity[181][1] = "Charity";
  const { patchTenantConnectorConfig } = await import("../../services/stage6SchemaStatus.js");
  await patchTenantConnectorConfig(
    f.clientId,
    { pl_comp_meta: { ...prevPlMeta, seedColsAtoE: seedWithCharity } },
    { supabase: h.supabase, clientName: f.clientName }
  );
  clearAllCaches();
  const autoLogsCountBeforeCharity = h.supabase.__getRows("pulse_automation_logs").length;
  const clsCharityRes = await handleClassifyPLCategory(null, {
    clientName: f.clientName,
    categoryName: "Charity",
    classification: "non_delivery_expense",
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    userEmail: ADMIN_USER.email,
    isAdmin: true,
  });
  assert.equal(clsCharityRes.success, true);
  assert.equal(clsCharityRes.handledRelational, true);
  assert.ok(pendingWaitUntilTasks.size > 0, "Heavy Outgoings/breakdown sync must be offloaded to waitUntil");
  const tkiCharity = h.supabase.__getRows("tenant_key_info")[0];
  assert.ok(
    Array.isArray(tkiCharity?.pl_categories) && tkiCharity.pl_categories.includes("Charity"),
    "non_delivery_expense adds newly classified category to tenant_key_info.pl_categories"
  );
  const charityOutgoing = h.supabase
    .__getRows("pulse_outgoing_items")
    .find((it) => it.section === "expense" && String(it.name || "").trim() === "Charity");
  assert.ok(charityOutgoing, "non_delivery_expense provisions category in pulse_outgoing_items");
  assert.equal(Number(charityOutgoing.delivery_pct), 0, "non_delivery_expense sets delivery_pct=0");
  const tkiAfterCharity = h.supabase.__getRows("tenant_key_info")[0];
  assert.equal(tkiAfterCharity?.connector_state?.pl_comp_meta?.seedColsAtoE?.[181]?.[1], "", "Quarantined Charity cleared from pl_comp_meta");
  assert.ok(
    h.supabase.__getRows("pulse_automation_logs").length > autoLogsCountBeforeCharity,
    "Classification automation log persisted synchronously before waitUntil drains"
  );
  await drainPendingWaitUntilTasks();

  assert.equal(h.rawSheets.__calls.length, 0, "Cat17.2 must make 0 Google Sheets API calls");
});

test("Cat17.3: refreshNativeChartOfAccounts purity", async () => {
  const f = makeWave6bPureRelFixture();
  const h = makeStrictHarness(f);
  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });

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

  // Also ensure refreshNativeChartOfAccounts runs end-to-end via vault + fetch without KeyInfo blueprint write
  const prevEncKey = process.env.INTEGRATION_ENCRYPTION_KEY;
  const prevFetch = globalThis.fetch;
  try {
    process.env.INTEGRATION_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    await saveIntegrationTokens({
      clientKey: f.clientName,
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      tool: "xero",
      tokens: { accessToken: "mock-xero-tok", refreshToken: "mock-xero-ref", expiresIn: 1800 },
      metadata: { tenantId: "tenant-xero-1", tenantName: "Mock Org" },
    });
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      async text() {
        return JSON.stringify({
          Accounts: [
            { Code: "200", Name: "Sales" },
            { Code: "405", Name: "Cloud Hosting" },
          ],
        });
      },
    });
    const coaLive = await refreshNativeChartOfAccounts(null, f.clientName);
    assert.equal(coaLive.success, true);
    assert.ok(coaLive.categories.includes("405 - Cloud Hosting"));
    const tkiCoa = h.supabase.__getRows("tenant_key_info")[0];
    assert.ok(tkiCoa?.chart_of_accounts?.includes("405 - Cloud Hosting"));
  } finally {
    if (prevEncKey === undefined) delete process.env.INTEGRATION_ENCRYPTION_KEY;
    else process.env.INTEGRATION_ENCRYPTION_KEY = prevEncKey;
    globalThis.fetch = prevFetch;
  }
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
  f.tables.tenant_key_info[0].automation_config = {
    ...(f.tables.tenant_key_info[0].automation_config || {}),
    invoices: { monthsToCompare: "6", monthsForOthers: "12" },
  };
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
  const tkiInvCfg = h.supabase.__getRows("tenant_key_info")[0];
  assert.equal(Number(tkiInvCfg?.connector_state?.inv_comp_controls?.headerRows?.[1]?.[0]), 12, "B33 (12 months) persisted to inv_comp_controls");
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
  f.tables.pulse_master_sync_configs[0].pl_headers = ["Account", "Category", "", "", "", "", "", "Nov 26"];
  f.tables.accounting_pl_lines = [
    {
      id: makeSyntheticUuid(97350),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 2,
      sort_order: 1,
      account_name: "600 - Office",
      raw_row: ["600 - Office", "Overheads", "", "", "", "", "", 500],
    },
  ];
  f.tables.pulse_master_sync_configs[0].script_properties = {
    PL_TXN_FINGERPRINTS: JSON.stringify({
      "2026-11": { count: 0, netSum: 0, catSig: "", depChecked: true, lastCheckedAt: Date.now() },
    }),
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

  // Success-path concurrent flags merge in runNativeMasterSync via onProgress({ stage: "done" })
  const syncRes = await runNativeMasterSync({
    sheets: null,
    clientName: f.clientName,
    syncType: "invoice",
    onProgress: async (evt) => {
      if (evt?.stage === "done") {
        const cur = h.supabase.__getRows("sync_schedules")[0];
        if (cur) {
          await h.supabase
            .from("sync_schedules")
            .update({ flags: { ...(cur.flags || {}), concurrent_flag: "mid_sync_ok" } })
            .eq("client_name", f.clientName);
        }
      }
    },
  });
  assert.equal(syncRes?.syncType, "invoice");
  const schedAfterOk = h.supabase.__getRows("sync_schedules")[0];
  assert.equal(schedAfterOk.flags?.in_flight_since, null, "success path cleared in_flight_since");
  assert.equal(schedAfterOk.flags?.in_flight_seqs, null, "success path cleared in_flight_seqs");
  assert.equal(schedAfterOk.flags?.pre_existing_flag, "preserve_me", "success path preserved pre_existing_flag");
  assert.equal(schedAfterOk.flags?.concurrent_flag, "mid_sync_ok", "success path preserved concurrent_flag");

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
  const invDisc = await loadRelationalDiscrepancies(ctx, { domain: "inv", side: "app_vs_pulse", onlyFlagged: true, bypassCache: true });
  const unpDisc = invDisc.rows.find((r) => r.job_id === unpinnedJobId);
  assert.ok(unpDisc, `Unpinned pure_relational job resolved job_id in pulse_discrepancies (${JSON.stringify(invDisc.rows)})`);
  assert.ok(
    Number(unpDisc.pulse_snapshot?.matchedDashRows?.[0]?.invCompRow) >= 6,
    "Unpinned job matched ConfCalcs/InvDashList into pulse_discrepancies"
  );

  const batch = await serializeRelationalComparisonsBatch(ctx, ["InvComp", "DirComp", "CRMComp"]);
  assert.ok(Array.isArray(batch?.InvComp) && Array.isArray(batch?.DirComp) && Array.isArray(batch?.CRMComp));
  assert.equal(batch.CRMComp[1]?.[1], "Pipeline", "tenant_key_info crm_drives projects into CRMComp");
  assert.equal(typeof evaluateRelationalInvDomain, "function");
  assert.equal(typeof evaluateRelationalDirDomain, "function");
  assert.equal(typeof evaluateRelationalCrmDomain, "function");

  // Unchallenged Area #1: CRMComp resolves job_id for unpinned Pipeline job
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
  crmCompSeed[4][116] = "Client";
  crmCompSeed[4][117] = "Job name";
  crmCompSeed[4][118] = "Project code";
  crmCompSeed[4][119] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  crmCompSeed[4][120] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
  crmCompSeed[4][121] = "Start date";
  crmCompSeed[4][122] = "End date";
  crmCompSeed[4][123] = "% likel.";
  crmCompSeed[4][124] = "Copied to confirmed tab?";
  crmCompSeed[4][127] = "Project / retainer";
  crmCompSeed[4][128] = "VAT?";
  for (let c = 0; c < 13; c++) crmCompSeed[4][135 + c] = crmCompSeed[4][116 + c];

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

  const { patchTenantConnectorConfig } = await import("../../services/stage6SchemaStatus.js");
  await patchTenantConnectorConfig(
    f.clientId,
    {
      crm_raw_headers: [
        "Client", "Job name", "Project code", "Revenue", "Direct costs",
        "Start date", "End date", "Likelihood", "Status", "Project / retainer",
      ],
      crm_list_config: { headerRows: crmListSeed },
      crm_comp_controls: { headerRows: crmCompSeed },
    },
    { supabase: h.supabase, clientName: f.clientName }
  );

  const unpPipeJobId = makeSyntheticUuid(97450);
  await h.supabase.from("pulse_jobs").insert({
    id: unpPipeJobId,
    client_id: f.clientId,
    client_name: f.clientName,
    tab_type: "pipeline",
    sort_order: 2,
    sheet_row_num: null,
    sheet_child_row_count: 0,
    customer_name: "Pipe Unpinned Co",
    job_name: "Pipe Unpinned Job",
    project_code: "PIPE-UNP",
    revenue: 9999,
    direct_costs: 0,
    vat_applicable: "Yes",
    job_type: "Project",
    start_date: "15-Nov-26",
    end_date: "30-Nov-26",
    likelihood_pct: 0.5,
    copied_to_confirmed: "",
    raw_scalars: {},
    custom_formulas: {},
    extra_fields: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });
  await h.supabase.from("crm_deals_raw").insert({
    id: makeSyntheticUuid(97451),
    client_id: f.clientId,
    client_name: f.clientName,
    external_id: "deal-unp-pipe",
    deal_name: "Pipe Unpinned Job",
    company_name: "Pipe Unpinned Co",
    project_code: "PIPE-UNP",
    revenue: 5000,
    direct_costs: 0,
    sort_order: 1,
    raw_row: ["Pipe Unpinned Co", "Pipe Unpinned Job", "PIPE-UNP", 5000, 0, 46341, 46356, 0.5, "Open", "Project"],
  });
  clearAllCaches();
  await computeAndPersistRelationalDiscrepancies(ctx, { domains: ["inv", "dir", "crm"], source: "db" });
  const crmFlagged = await loadRelationalDiscrepancies(ctx, {
    domain: "crm",
    crmMode: "Pipeline",
    onlyFlagged: true,
    bypassCache: true,
  });
  const appSide = (crmFlagged?.rows || []).find((r) => r.side === "app_vs_pulse" && r.job_id === unpPipeJobId);
  const pulseSide = (crmFlagged?.rows || []).find((r) => r.side === "pulse_vs_app" && r.job_id === unpPipeJobId);
  assert.ok(appSide && appSide.discrepancy_flags?.revenueMismatch === true, "CRMComp app_vs_pulse resolved unpinned Pipeline job_id");
  assert.ok(pulseSide && pulseSide.discrepancy_flags?.revenueMismatch === true, "CRMComp pulse_vs_app resolved unpinned Pipeline job_id");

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
  f.tables.tenant_key_info[0].automation_config = {
    ...(f.tables.tenant_key_info[0].automation_config || {}),
    invoices: { defaultDaysToPay: "0" },
  };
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

  // 3. Challenger Bug 1: handleGetRetainerJobs & projectPhase8ModelToTabGrid propagate col 0/1 across overflow rows
  await h.supabase.from("pulse_job_invoices").insert({
    id: makeSyntheticUuid(97620),
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: retJobId,
    retainer_period_id: p1Id,
    row_offset: 3,
    slot_index: 0,
    slot_order: 4,
    is_placeholder: false,
    amount: 500,
    invoice_ref: "OVF-P1",
    send_date: "15-Dec-26",
    days_to_pay: 30,
    status: "Sent",
    of_which_recharged: 0,
    cost_month: "",
    raw_cells: [500, "OVF-P1", "15-Dec-26", 30, "Sent", 0, ""],
    custom_formulas: {},
    field_formulas: {},
    cell_notes: {},
    field_notes: {},
  });
  await h.supabase
    .from("pulse_retainer_periods")
    .update({ metadata: { childCols: { "0": "Overflow Co", "1": "Overflow Retainer" } } })
    .eq("id", p1Id);
  const { req: retReq, res: retRes } = createMockReqRes({
    method: "POST",
    body: { clientSheetId: f.clientSheetId, clientName: f.clientName, bypassCache: true },
    sessionUser: ADMIN_USER,
  });
  retReq._liveSessionUser = ADMIN_USER;
  await handleGetRetainerJobs(retReq, retRes, null);
  assert.equal(retRes.statusCode, 200);
  const retRows = retRes.body?.jobs?.[0]?.rows || [];
  assert.equal(retRows.length, 4, "All 4 rows (parent + p0 base + p0 overflow + p1) returned without truncation");
  const ovf4Row = retRows.find((r) => r.invoiceSlots?.some((s) => s.ref === "OVF-4"));
  const p1Row = retRows.find((r) => r.invoiceSlots?.some((s) => s.ref === "OVF-P1"));
  assert.equal(ovf4Row?.rowNum, 4);
  assert.equal(ovf4Row?.retainerPeriodId, p0Id);
  assert.equal(p1Row?.rowNum, 5);
  assert.equal(p1Row?.retainerPeriodId, p1Id);

  const bundleAfterOvf = await preloadClientRelationalJobsBundle(f.clientName, { includeConfirmed: true, includePipeline: false });
  const projGrid = projectPhase8ModelToTabGrid({
    tabName: "Confirmed",
    jobs: h.supabase.__getRows("pulse_jobs"),
    invoicesByJobId: bundleAfterOvf.invoicesByJobId,
    expensesByJobId: bundleAfterOvf.expensesByJobId,
    retainerPeriodsByJobId: bundleAfterOvf.retainerPeriodsByJobId,
    seriesById: bundleAfterOvf.relLookup.seriesById,
  });
  assert.equal(projGrid.valuesGrid[3]?.[0], "Overflow Co", "Overflow row col A propagated in projectPhase8ModelToTabGrid");
  assert.equal(projGrid.valuesGrid[3]?.[1], "Overflow Retainer", "Overflow row col B propagated in projectPhase8ModelToTabGrid");

  // 4. pulse_retainer_periods DB failure surfaces loudly instead of returning []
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

  // 5. Challenger Bug 1 (Iter 2): 3-period Fixed Retainer with stale pre-overflow extra_fields ("2:*", "3:*")
  clearAllCaches();
  const fStale = makeWave6bPureRelFixture({ includeJobs: false });
  const staleJobId = makeSyntheticUuid(97650);
  const staleSerId = makeSyntheticUuid(97651);
  const sp0Id = makeSyntheticUuid(97652);
  const sp1Id = makeSyntheticUuid(97653);
  const sp2Id = makeSyntheticUuid(97654);
  fStale.tables.pulse_retainer_series = [
    {
      id: staleSerId,
      client_id: fStale.clientId,
      client_name: fStale.clientName,
      tab_type: "confirmed",
      series_type: "fixed",
      series_key: "fr::stale-ovf",
      customer_name: "Ovf NoChild Co",
      series_name: "Ovf NoChild Ret",
    },
  ];
  fStale.tables.pulse_jobs = [
    {
      id: staleJobId,
      client_id: fStale.clientId,
      client_name: fStale.clientName,
      tab_type: "confirmed",
      retainer_series_id: staleSerId,
      sort_order: 1,
      sheet_row_num: 2,
      sheet_child_row_count: 3,
      customer_name: "Ovf NoChild Co",
      job_name: "Ovf NoChild Ret",
      project_code: "OVF-STALE",
      revenue: 3000,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "1-Nov-26",
      end_date: "31-Jan-27",
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {
        "2:0": "Stale Co",
        "2:32": 9999,
        "3:0": "Stale P2 Co",
        "3:1": "Stale P2 Ret",
        "3:32": 8888,
        "3:37": "01-Feb-25",
      },
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  fStale.tables.pulse_retainer_periods = [
    {
      id: sp0Id,
      client_id: fStale.clientId,
      client_name: fStale.clientName,
      tab_type: "confirmed",
      retainer_series_id: staleSerId,
      job_id: staleJobId,
      period_index: 0,
      period_ym: "2026-11",
      customer_name: "Ovf NoChild Co",
      job_name: "Ovf NoChild Ret",
      metadata: {},
    },
    {
      id: sp1Id,
      client_id: fStale.clientId,
      client_name: fStale.clientName,
      tab_type: "confirmed",
      retainer_series_id: staleSerId,
      job_id: staleJobId,
      period_index: 1,
      period_ym: "2026-12",
      customer_name: "Ovf NoChild Co",
      job_name: "Ovf NoChild Ret",
      metadata: {},
    },
    {
      id: sp2Id,
      client_id: fStale.clientId,
      client_name: fStale.clientName,
      tab_type: "confirmed",
      retainer_series_id: staleSerId,
      job_id: staleJobId,
      period_index: 2,
      period_ym: "2027-01",
      customer_name: "Ovf NoChild Co",
      job_name: "Ovf NoChild Ret",
      metadata: {},
    },
  ];
  fStale.tables.pulse_job_invoices = [
    ...[0, 1, 2, 3].map((idx) => ({
      id: makeSyntheticUuid(97660 + idx),
      client_id: fStale.clientId,
      client_name: fStale.clientName,
      job_id: staleJobId,
      retainer_period_id: sp0Id,
      row_offset: idx < 3 ? 1 : 2,
      slot_index: idx % 3,
      slot_order: idx,
      is_placeholder: false,
      amount: 250,
      invoice_ref: `NC-0-${idx + 1}`,
      send_date: "15-Nov-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      raw_cells: [250, `NC-0-${idx + 1}`, "15-Nov-26", 30, "Sent", 0, ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    })),
    {
      id: makeSyntheticUuid(97665),
      client_id: fStale.clientId,
      client_name: fStale.clientName,
      job_id: staleJobId,
      retainer_period_id: sp1Id,
      row_offset: 3,
      slot_index: 0,
      slot_order: 4,
      is_placeholder: false,
      amount: 1000,
      invoice_ref: "NC-P1-1",
      send_date: "15-Dec-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      raw_cells: [1000, "NC-P1-1", "15-Dec-26", 30, "Sent", 0, ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(97666),
      client_id: fStale.clientId,
      client_name: fStale.clientName,
      job_id: staleJobId,
      retainer_period_id: sp2Id,
      row_offset: 4,
      slot_index: 0,
      slot_order: 5,
      is_placeholder: false,
      amount: 1000,
      invoice_ref: "NC-P2-1",
      send_date: "15-Jan-27",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      raw_cells: [1000, "NC-P2-1", "15-Jan-27", 30, "Sent", 0, ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
  ];
  const hStale = makeStrictHarness(fStale);

  // 5A. Without childCols: handleGetRetainerJobs returns all 5 rows (parent + p0 + p0 ovf + p1 + p2)
  const { req: staleReq, res: staleRes } = createMockReqRes({
    method: "POST",
    body: { clientSheetId: fStale.clientSheetId, clientName: fStale.clientName, bypassCache: true },
    sessionUser: ADMIN_USER,
  });
  staleReq._liveSessionUser = ADMIN_USER;
  await handleGetRetainerJobs(staleReq, staleRes, null);
  assert.equal(staleRes.statusCode, 200);
  const staleRows = staleRes.body?.jobs?.[0]?.rows || [];
  assert.equal(staleRows.length, 5, "All 5 rows returned despite stale extra_fields on shifted offsets");
  const sp1Row = staleRows.find((r) => r.invoiceSlots?.some((s) => s.ref === "NC-P1-1"));
  const sp2Row = staleRows.find((r) => r.invoiceSlots?.some((s) => s.ref === "NC-P2-1"));
  assert.equal(sp1Row?.rowNum, 5);
  assert.equal(sp1Row?.retainerPeriodId, sp1Id);
  assert.equal(sp2Row?.rowNum, 6);
  assert.equal(sp2Row?.retainerPeriodId, sp2Id);

  // 5B. With p1.metadata.childCols: projectPhase8ModelToTabGrid overrides stale extra_fields["3:*"]
  await hStale.supabase
    .from("pulse_retainer_periods")
    .update({ metadata: { childCols: { "0": "Ovf Co", "1": "Ovf Ret" } } })
    .eq("id", sp1Id);
  const staleBundle = await preloadClientRelationalJobsBundle(fStale.clientName, { includeConfirmed: true, includePipeline: false });
  const projStaleGrid = projectPhase8ModelToTabGrid({
    tabName: "Confirmed",
    jobs: hStale.supabase.__getRows("pulse_jobs"),
    invoicesByJobId: staleBundle.invoicesByJobId,
    expensesByJobId: staleBundle.expensesByJobId,
    retainerPeriodsByJobId: staleBundle.retainerPeriodsByJobId,
    seriesById: staleBundle.relLookup.seriesById,
  });
  assert.equal(projStaleGrid.valuesGrid[4]?.[0], "Ovf Co", "p1 childCols[0] overrides stale extra_fields['3:0']");
  assert.equal(projStaleGrid.valuesGrid[4]?.[1], "Ovf Ret", "p1 childCols[1] overrides stale extra_fields['3:1']");
  assert.equal(projStaleGrid.valuesGrid[4]?.[32] ?? "", "", "Stale extra_fields['3:32'] cleared on shifted p1 offset");
  assert.equal(projStaleGrid.valuesGrid[4]?.[37] ?? "", "", "Stale extra_fields['3:37'] cleared on shifted p1 offset");
  assert.equal(hStale.rawSheets.__calls.length, 0, "Cat17.12 stale-extra_fields probe must make 0 Google Sheets API calls");
});

test("Cat17.13: triageAnalyzerService pure_relational cache-hit (scanLiveExpenseMatchesForAppId_, unpinned jobRowsData) & fallthrough zero-Sheets parity", async () => {
  const f = makeWave6bPureRelFixture({ includeJobs: false });
  const unpJobId = makeSyntheticUuid(97701);
  const confJobId = makeSyntheticUuid(97702);
  const pipeJobId = makeSyntheticUuid(97703);

  f.tables.pulse_jobs = [
    {
      id: unpJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      sort_order: 1,
      sheet_row_num: null,
      sheet_child_row_count: 0,
      customer_name: "Unpinned Display Co",
      job_name: "Unpinned Display Job",
      project_code: "UNP-JRD",
      revenue: 2200,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "10-Nov-26",
      end_date: "30-Nov-26",
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: confJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      sort_order: 2,
      sheet_row_num: 3,
      sheet_child_row_count: 0,
      customer_name: "Expense Slot Co",
      job_name: "Expense Slot Job",
      project_code: "EXP-CONF",
      revenue: 5000,
      direct_costs: 1000,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "10-Nov-26",
      end_date: "30-Nov-26",
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: pipeJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "pipeline",
      sort_order: 1,
      sheet_row_num: null,
      sheet_child_row_count: 0,
      customer_name: "Missing Match Co",
      job_name: "Pipeline Fallback Job",
      project_code: "PIPE-FB",
      revenue: 1800,
      direct_costs: 400,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "15-Nov-26",
      end_date: "30-Nov-26",
      likelihood_pct: 0.7,
      copied_to_confirmed: "No",
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_job_expenses = [
    {
      id: makeSyntheticUuid(97704),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: confJobId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      is_placeholder: false,
      description: "Cloud Dev",
      amount: 200,
      vat_applicable: "Yes",
      received_date: "10-Nov-26",
      days_to_pay: 30,
      status: "Paid",
      external_app_id: "EXP-TX-99",
      raw_cells: ["Cloud Dev", 200, "Yes", "10-Nov-26", 30, "Paid", "EXP-TX-99"],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_outgoing_items = [
    {
      id: makeSyntheticUuid(97705),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "contractor",
      sort_order: 1,
      sheet_row_num: 13,
      name: "Duplicate Contractor",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      is_hidden: false,
      raw_scalars: { 0: "Duplicate Contractor", 1: "Yes" },
      monthly_amounts: { 6: 200 },
      monthly_ym_amounts: { "2025-04": 200 },
      custom_formulas: {},
      cell_notes: { 6: "{App ID: EXP-TX-99}{Amt: 200}{Status: Paid}{Rec date: 10-Nov-26}{Pay date: 12-Nov-26}{Description: Cloud Dev}" },
      field_formulas: {},
      field_notes: { "2025-04": "{App ID: EXP-TX-99}{Amt: 200}{Status: Paid}{Rec date: 10-Nov-26}{Pay date: 12-Nov-26}{Description: Cloud Dev}" },
    },
  ];
  f.tables.pulse_nb_to_find = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      salaries_header_row: [],
      outgoings_header_row: ["Contractor", "VAT", "Inv", "Pay", "Del%", "Total", "Apr 25"],
      nb_rows: [],
      budget_rows: [],
      outgoings_rollups: {},
    },
  ];

  // 1. Cache-hit expenseDashboardDiscr with isDuplicateExpense: true (Bug 2)
  const expDupAlert = {
    type: "expense",
    sheetName: "DirComp",
    flagType: "expenseDashboardDiscr",
    alertType: "expenseDashboardDiscr",
    rowNumber: 6,
    clientId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    isDuplicateExpense: true,
    data: {
      flags: ["0", "1", "0", "0", "0", "0", "0", "0"],
      confirmed: ["EXP-TX-99", "Expense Slot Co", "Expense Slot Job", "Duplicate Contractor"],
      accounting: ["10-Nov-26", "Cloud Dev", "200", "", "", "Paid", "EXP-TX-99", "12-Nov-26", "40"],
    },
    summary: { transactionId: "EXP-TX-99", amount: 200, vatAmount: 40 },
  };
  const expDupFp = buildAlertFingerprint(expDupAlert);

  // 2. Cache-hit unpinned existing_job with jobRow: null & jobUuid (rebuilds jobRowsData)
  const unpCachedAlert = {
    type: "crm",
    sheetName: "CRMComp",
    alertType: "crmPipeAppDiscr",
    rowNumber: 7,
    clientId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    jobUuid: unpJobId,
    data: {
      crmData: ["Unpinned Display Co", "Unpinned Display Job", "UNP-JRD"],
      sheetData: ["UNP-JRD", "Unpinned Display Co", "Unpinned Display Job"],
    },
  };
  const unpFp = buildAlertFingerprint(unpCachedAlert);

  // 3. Cache-hit fallthrough (needsPipelineFallbackCheck) for missing invoice & missing expense without sharedData
  const missInvAlert = {
    type: "invoice",
    sheetName: "InvComp",
    flagType: "invoiceDashboardDiscr",
    rowNumber: 8,
    clientId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    data: {
      flags: ["1", "0", "0", "0", "0", "0", "0"],
      accounting: ["Missing Match Co", "Pipeline Fallback Job", "2160", "1800", "360", "INV-MISS-9", "15-Nov-26", "", "", "Sent"],
      confirmed: [],
    },
    summary: {
      client: "Missing Match Co",
      job: "Pipeline Fallback Job",
      amount: 1800,
      invoiceNo: "INV-MISS-9",
      sentDate: "15-Nov-26",
      status: "Sent",
    },
  };
  const missInvFp = buildAlertFingerprint(missInvAlert);

  const missExpAlert = {
    type: "expense",
    sheetName: "DirComp",
    flagType: "expenseDashboardDiscr",
    rowNumber: 9,
    clientId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    data: {
      flags: ["1", "0", "0", "0", "0", "0", "0", "0"],
      accounting: ["15-Nov-26", "Pipeline Fallback Cost", "400", "", "400 - Advertising", "Paid", "EXP-MISS-9", "15-Nov-26", "0"],
      confirmed: [],
    },
    summary: {
      amount: 400,
      reference: "EXP-MISS-9",
      description: "Pipeline Fallback Cost",
      date: "15-Nov-26",
      accountName: "400 - Advertising",
      status: "Paid",
    },
  };
  const missExpFp = buildAlertFingerprint(missExpAlert);

  f.tables.alert_memory = [
    {
      id: makeSyntheticUuid(97710),
      fingerprint_hash: expDupFp,
      alert_type: "expense",
      client_name: f.clientName,
      alert_summary: "Dup Expense",
      cached_options_json: JSON.stringify([
        { optionId: 1, title: "Ignore duplicate", actionButtonText: "Ignore discrepancy", matchType: "ignore" },
      ]),
      status: "cached",
      data_snapshot: "{}",
    },
    {
      id: makeSyntheticUuid(97711),
      fingerprint_hash: unpFp,
      alert_type: "crm",
      client_name: f.clientName,
      alert_summary: "Unpinned Job Cache",
      cached_options_json: JSON.stringify([
        {
          optionId: 1,
          title: "Update job",
          actionButtonText: "Update Pulse",
          matchType: "existing_job",
          jobRow: null,
          jobUuid: unpJobId,
          tabName: "Confirmed",
        },
      ]),
      status: "cached",
      data_snapshot: "{}",
    },
    {
      id: makeSyntheticUuid(97712),
      fingerprint_hash: missInvFp,
      alert_type: "invoice",
      client_name: f.clientName,
      alert_summary: "Missing Inv Fallthrough",
      cached_options_json: JSON.stringify([]),
      status: "cached",
      data_snapshot: "{}", // missing pipelineChecked -> needsPipelineFallbackCheck
    },
    {
      id: makeSyntheticUuid(97713),
      fingerprint_hash: missExpFp,
      alert_type: "expense",
      client_name: f.clientName,
      alert_summary: "Missing Exp Fallthrough",
      cached_options_json: JSON.stringify([]),
      status: "cached",
      data_snapshot: "{}", // missing pipelineChecked -> needsPipelineFallbackCheck
    },
  ];
  const h = makeStrictHarness(f);

  // Assert 1: Cache-hit scanLiveExpenseMatchesForAppId_ returns 2 items cleanly
  const { req: req1, res: res1 } = createMockReqRes({
    method: "POST",
    body: { alert: expDupAlert, automationCommanderSheetId: "ac-sheet" },
    sessionUser: ADMIN_USER,
  });
  await handleAnalyzeAlert(req1, res1, null);
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body?.fromCache, true);
  assert.equal(res1.body?.updatedAlertPatch?.isDuplicateExpense, true);
  assert.equal(res1.body?.updatedAlertPatch?.expenseSpreadsheetItems?.length, 2);

  // Assert 2: Cache-hit unpinned existing_job rebuilds jobRowsData via jobUuid
  const { req: req2, res: res2 } = createMockReqRes({
    method: "POST",
    body: { alert: unpCachedAlert, automationCommanderSheetId: "ac-sheet" },
    sessionUser: ADMIN_USER,
  });
  await handleAnalyzeAlert(req2, res2, null);
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body?.fromCache, true);
  assert.ok(Array.isArray(res2.body?.options?.[0]?.jobRowsData) && res2.body.options[0].jobRowsData.length >= 1);
  assert.equal(res2.body.options[0].jobRowsData[0].jobName, "Unpinned Display Job");

  // Assert 3: Cache-hit fallthrough for missing invoice without sharedData
  const { req: req3, res: res3 } = createMockReqRes({
    method: "POST",
    body: { alert: missInvAlert, automationCommanderSheetId: "ac-sheet" },
    sessionUser: ADMIN_USER,
  });
  await handleAnalyzeAlert(req3, res3, null);
  assert.equal(res3.statusCode, 200);
  assert.equal(res3.body?.success, true);
  assert.notEqual(res3.body?.fromCache, true);
  assert.ok(res3.body?.options?.some((o) => o.matchType === "pipeline_info"), "Missing invoice fallthrough found Pipeline job");

  // Assert 4: Cache-hit fallthrough for missing expense without sharedData
  const { req: req4, res: res4 } = createMockReqRes({
    method: "POST",
    body: { alert: missExpAlert, automationCommanderSheetId: "ac-sheet" },
    sessionUser: ADMIN_USER,
  });
  await handleAnalyzeAlert(req4, res4, null);
  assert.equal(res4.statusCode, 200);
  assert.equal(res4.body?.success, true);
  assert.notEqual(res4.body?.fromCache, true);
  assert.ok(res4.body?.options?.some((o) => o.matchType === "pipeline_info"), "Missing expense fallthrough found Pipeline job");

  assert.equal(h.rawSheets.__calls.length, 0, "Cat17.13 must make 0 Google Sheets API calls");
});

test("Cat17.14: pure_relational inbound Sheet Bridge round-trips all tabs without blueprints or outbound reverts and ignores canonical Cash!AH19 recalc", async () => {
  clearAllCaches();
  const realClientSheetId = "sheet-cat17-14-client";
  const realMasterSheetId = "sheet-cat17-14-master";
  const f = makeWave6bPureRelFixture({
    clientPatch: {
      client_sheet_id: realClientSheetId,
      master_sheet_id: realMasterSheetId,
    },
  });
  f.clientSheetId = realClientSheetId;
  f.masterSheetId = realMasterSheetId;
  const SHORT_M = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const monthLabels = [];
  for (let i = 0; i < 36; i++) {
    const dt = new Date(Date.UTC(2025, 3 + i, 1));
    monthLabels.push(`${SHORT_M[dt.getUTCMonth()]} ${String(dt.getUTCFullYear()).slice(-2)}`);
  }
  const MONTH_COLS = [];
  for (const s of [6, 21, 36]) {
    for (let i = 0; i < 12; i++) MONTH_COLS.push(s + i);
  }
  const canonOutHdr0 = { "0": "Category", "19": "FY1", "34": "FY2", "49": "FY3" };
  MONTH_COLS.forEach((c, idx) => {
    canonOutHdr0[String(c)] = monthLabels[idx];
  });
  const canonBudHdr0 = { "0": "Budget", "19": "FY1", "34": "FY2", "49": "FY3" };
  MONTH_COLS.forEach((c, idx) => {
    canonBudHdr0[String(c)] = monthLabels[idx];
  });
  const canonNbHdr0 = { "0": "NB to find", "19": "FY1", "34": "FY2", "49": "FY3" };
  MONTH_COLS.forEach((c, idx) => {
    canonNbHdr0[String(c)] = monthLabels[idx];
  });

  f.tables.clients[0].metadata = {
    ...(f.tables.clients[0].metadata || {}),
    sheet_bridge_mode: "live",
  };
  f.tables.pulse_nb_to_find[0].use_targets = "Yes";
  f.tables.pulse_nb_to_find[0].use_budget_for_targets = "No";
  f.tables.pulse_nb_to_find[0].direct_costs_pct = "0%";
  f.tables.pulse_nb_to_find[0].outgoings_rollups = { rowCount: 305, rows: { "0": canonOutHdr0 } };
  f.tables.pulse_nb_to_find[0].budget_rollups = { rowCount: 260, rows: { "0": canonBudHdr0 } };
  f.tables.pulse_nb_to_find[0].reconciled_rollups = { rowCount: 30, rows: { "0": canonNbHdr0 } };

  const noteToby1 = "{App ID: PLACE-T1}{Amt: 100.00}{Status: }{Rec date: 5-Dec-26}{Pay date: 28-Dec-26}{Description: Toby init}";
  const noteClear3 = "{App ID: PLACE-C3}{Amt: 50.00}{Status: }{Rec date: 5-Dec-26}{Pay date: 28-Dec-26}{Description: To clear}";
  f.tables.pulse_outgoing_items.push(
    {
      id: makeSyntheticUuid(9881),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "contractor",
      sort_order: 15,
      sheet_row_num: 15,
      name: "Toby Contractor",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: { "28": 100 },
      monthly_ym_amounts: { "2026-11": 100 },
      fy_totals: {},
      raw_scalars: { "0": "Toby Contractor", "1": "No", "2": "Curr", "3": "Curr", "4": 1 },
      custom_formulas: {},
      cell_notes: { "28": noteToby1 },
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(9882),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "contractor",
      sort_order: 16,
      sheet_row_num: 16,
      name: "Ruby Contractor",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { "0": "Ruby Contractor", "1": "No", "2": "Curr", "3": "Curr", "4": 1 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(9883),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "contractor",
      sort_order: 17,
      sheet_row_num: 17,
      name: "Cleared Note Contractor",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: { "28": 50 },
      monthly_ym_amounts: { "2026-11": 50 },
      fy_totals: {},
      raw_scalars: { "0": "Cleared Note Contractor", "1": "No", "2": "Curr", "3": "Curr", "4": 1 },
      custom_formulas: {},
      cell_notes: { "28": noteClear3 },
      field_formulas: {},
      field_notes: {},
    }
  );
  f.tables.pulse_contractor_entries = [
    {
      id: makeSyntheticUuid(9885),
      client_id: f.clientId,
      client_name: f.clientName,
      outgoing_item_id: makeSyntheticUuid(9881),
      sheet_row_num: 15,
      sheet_col_idx: 28,
      fy_index: 2,
      month_index: 8,
      period_ym: "2026-11",
      block_order: 0,
      external_app_id: "PLACE-T1",
      amount: 100,
      status: "",
      received_date: "5-Dec-26",
      payment_date: "28-Dec-26",
      description: "Toby init",
      is_placeholder: true,
      raw_block: noteToby1,
      custom_formula: "",
    },
    {
      id: makeSyntheticUuid(9886),
      client_id: f.clientId,
      client_name: f.clientName,
      outgoing_item_id: makeSyntheticUuid(9883),
      sheet_row_num: 17,
      sheet_col_idx: 28,
      fy_index: 2,
      month_index: 8,
      period_ym: "2026-11",
      block_order: 0,
      external_app_id: "PLACE-C3",
      amount: 50,
      status: "",
      received_date: "5-Dec-26",
      payment_date: "28-Dec-26",
      description: "To clear",
      is_placeholder: true,
      raw_block: noteClear3,
      custom_formula: "",
    },
  ];
  f.tables.pulse_financial_statements.push(
    {
      client_id: f.clientId,
      client_name: f.clientName,
      statement_type: "performance",
      row_index: 2,
      section: "header",
      line_label: "Forecast / Actual",
      fy1_months: new Array(12).fill("Forecast"),
      fy2_months: new Array(12).fill("Forecast"),
      fy3_months: new Array(12).fill("Forecast"),
      raw_row: (() => {
        const r = new Array(50).fill("");
        for (const c of MONTH_COLS) r[c] = "Forecast";
        return r;
      })(),
    },
    {
      client_id: f.clientId,
      client_name: f.clientName,
      statement_type: "performance",
      row_index: 55,
      section: "tax",
      line_label: "Corporation tax rate (cashflow)",
      fy1_months: [0.2, ...new Array(11).fill("")],
      fy2_months: [0.2, ...new Array(11).fill("")],
      fy3_months: [0.2, ...new Array(11).fill("")],
      raw_row: (() => {
        const r = new Array(50).fill("");
        r[6] = 0.2;
        r[21] = 0.2;
        r[36] = 0.2;
        return r;
      })(),
    },
    {
      client_id: f.clientId,
      client_name: f.clientName,
      statement_type: "performance",
      row_index: 72,
      section: "tax",
      line_label: "Corporation tax rate (actual)",
      fy1_months: [0.19, ...new Array(11).fill("")],
      fy2_months: [0.19, ...new Array(11).fill("")],
      fy3_months: [0.19, ...new Array(11).fill("")],
      raw_row: (() => {
        const r = new Array(50).fill("");
        r[6] = 0.19;
        r[21] = 0.19;
        r[36] = 0.19;
        return r;
      })(),
    }
  );
  // Seed standard Cash Row 7 adjustment row so Cash projection includes full editable grid height
  f.tables.pulse_cashflow_lines.push({
    client_id: f.clientId,
    client_name: f.clientName,
    row_index: 7,
    section: "excluding_pipeline",
    line_label: "Other cash in adj",
    monthly_values: new Array(36).fill(0),
    raw_row: ["Other cash in adj", ...new Array(36).fill(0)],
  });

  const h = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  await recalculateClientPureRelational({
    clientId: f.clientId,
    clientName: f.clientName,
    persist: true,
  });
  clearAllCaches();

  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  const initialTabs = [...BRIDGE_BIDIRECTIONAL_TABS, "Budget", "Cash", "KeyInfo", "OutgNotes"];
  const initialRecs = await projectRelationalTabsForBridge(ctx, initialTabs, {
    includeNotes: true,
  });

  const baselineTabs = {};
  const sheetTabs = {};
  let nextGid = 1;
  for (const t of initialTabs) {
    const rec = initialRecs[t] || { values_grid: [], formulas_grid: [], notes_grid: {} };
    const vals = structuredClone(rec.values_grid || []);
    const forms = structuredClone(
      Array.isArray(rec.formulas_grid) && rec.formulas_grid.length > 0 ? rec.formulas_grid : vals
    );
    const notes = {};
    for (const [k, v] of Object.entries(rec.notes_grid || {})) {
      if (!k.startsWith("__") && v) notes[k] = String(v);
    }
    baselineTabs[t] = {
      values: structuredClone(vals),
      notes: structuredClone(notes),
      noteBoundsVersion: 3,
    };
    sheetTabs[t] = {
      sheetId: nextGid++,
      values: structuredClone(vals),
      formulas: structuredClone(forms),
      notes: structuredClone(notes),
      rowCount: Math.max(vals.length, t === "Confirmed" || t === "Pipeline" ? 50 : 310),
      colCount: Math.max(60, vals.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0)),
    };
  }

  // Canonical Cash!AH19 (r0=18, c0=33) starts matching baseline value and canonical template formula
  while (sheetTabs.Cash.values.length <= 18) sheetTabs.Cash.values.push([]);
  while (sheetTabs.Cash.formulas.length <= 18) sheetTabs.Cash.formulas.push([]);
  const initAh19Val = sheetTabs.Cash.values[18]?.[33] ?? 0;
  sheetTabs.Cash.values[18][33] = initAh19Val;
  sheetTabs.Cash.formulas[18][33] = '=IF(KeyInfo!$B$10="Transfers",-Performance!AG63,-Performance!$AI$63)';
  baselineTabs.Cash.values[18] = baselineTabs.Cash.values[18] || [];
  baselineTabs.Cash.values[18][33] = initAh19Val;

  h.supabase.__setRows("pulse_sheet_bridge_baselines", [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      drive_version: "0",
      note_bounds_version: 3,
      tabs: baselineTabs,
    },
  ]);

  // Simulate human Google Sheet edits across bidirectional tabs:
  // 1) Outgoings: Toby R15 (225 + multi-block note), Ruby R16 new entry (660 + note), R17 clear note
  const nextTobyNote =
    "{App ID: MANUAL-T2}{Amt: 125.00}{Status:}{Rec date: 5-Dec-26}{Pay date: 28-Dec-26}{Description: Toby extra}\n\n" +
    "{App ID: PLACE-T1}{Amt: 100.00}{Status: }{Rec date: 5-Dec-26}{Pay date: 28-Dec-26}{Description: Toby init}";
  const nextRubyNote =
    "{App ID: PLACE-R2}{Amt: 660.00}{Status: }{Rec date: 5-Dec-26}{Pay date: 28-Dec-26}{Description: Ruby new}";
  sheetTabs.Outgoings.values[14][28] = 225;
  sheetTabs.Outgoings.formulas[14][28] = 225;
  sheetTabs.Outgoings.notes["14:28"] = nextTobyNote;
  sheetTabs.Outgoings.values[15][28] = 660;
  sheetTabs.Outgoings.formulas[15][28] = 660;
  sheetTabs.Outgoings.notes["15:28"] = nextRubyNote;
  delete sheetTabs.Outgoings.notes["16:28"];

  // 2) Salaries: Alice R4 (r0=3, c=2) fte_salary 60000 -> 66000
  sheetTabs.Salaries.values[3][2] = 66000;
  sheetTabs.Salaries.formulas[3][2] = 66000;

  // 3) Budget: R150 (r0=149, c=6) -> 900 (new expense item on row 150)
  while (sheetTabs.Budget.values.length <= 149) sheetTabs.Budget.values.push([]);
  while (sheetTabs.Budget.formulas.length <= 149) sheetTabs.Budget.formulas.push([]);
  sheetTabs.Budget.values[149][0] = "700 - Software";
  sheetTabs.Budget.formulas[149][0] = "700 - Software";
  sheetTabs.Budget.values[149][6] = 900;
  sheetTabs.Budget.formulas[149][6] = 900;

  // 4) NBtoFind: R3 (r0=2, c=6) manual revenue target -> 12500
  while (sheetTabs.NBtoFind.values.length <= 2) sheetTabs.NBtoFind.values.push([]);
  while (sheetTabs.NBtoFind.formulas.length <= 2) sheetTabs.NBtoFind.formulas.push([]);
  sheetTabs.NBtoFind.values[2][6] = 12500;
  sheetTabs.NBtoFind.formulas[2][6] = 12500;

  // 5) Cash: R7 adjustment (r0=6, c=6) -> 750 + note; canonical Cash!AH19 formula value drifted (-1455)
  while (sheetTabs.Cash.values.length <= 6) sheetTabs.Cash.values.push([]);
  while (sheetTabs.Cash.formulas.length <= 6) sheetTabs.Cash.formulas.push([]);
  sheetTabs.Cash.values[6][6] = 750;
  sheetTabs.Cash.formulas[6][6] = 750;
  sheetTabs.Cash.notes["6:6"] = "Manual cash boost";
  sheetTabs.Cash.values[18][33] = -1455;

  // 6) Performance: R2 (r0=1, c=6) Forecast -> Actual, R55 (r0=54, c=6) 0.2 -> 0.21
  while (sheetTabs.Performance.values.length <= 54) sheetTabs.Performance.values.push([]);
  while (sheetTabs.Performance.formulas.length <= 54) sheetTabs.Performance.formulas.push([]);
  sheetTabs.Performance.values[1][6] = "Actual";
  sheetTabs.Performance.formulas[1][6] = "Actual";
  sheetTabs.Performance.values[54][6] = 0.21;
  sheetTabs.Performance.formulas[54][6] = 0.21;

  // 7) Confirmed: Alpha Ltd R3 (r0=2, c=32) revenue 5000 -> 6200
  sheetTabs.Confirmed.values[2][32] = 6200;
  sheetTabs.Confirmed.formulas[2][32] = 6200;

  h.rawSheets.__setBook(f.clientSheetId, { tabs: sheetTabs });
  clearAllCaches();

  // PASS 1: Inbound Sheet -> Supabase SQL
  const res1 = await checkAndSyncClientSheetBridge(f.clientName, {
    direction: "both",
    force: true,
    trigger: "manual",
  });
  assert.ok(res1.inboundCount > 0, "Pass 1 pulled inbound edits");
  assert.equal(
    (res1.sampleDiffs || []).some((d) => d.direction === "in" && d.tab === "Cash" && d.cell === "AH19"),
    false,
    "Canonical Cash!AH19 recalculated formula must not trigger inbound pull"
  );
  assert.equal(
    h.supabase.__getRows("pulse_client_tab_blueprints").length,
    0,
    "Pure-relational inbound bridge sync must write 0 blueprints"
  );

  // Verify every relational table received its edit
  const afterOuts = h.supabase.__getRows("pulse_outgoing_items");
  const tobyAfter = afterOuts.find((r) => Number(r.sheet_row_num) === 15);
  const rubyAfter = afterOuts.find((r) => Number(r.sheet_row_num) === 16);
  const clearedAfter = afterOuts.find((r) => Number(r.sheet_row_num) === 17);
  assert.equal(tobyAfter?.monthly_amounts?.["28"], 225);
  assert.equal(tobyAfter?.cell_notes?.["28"], nextTobyNote);
  assert.equal(rubyAfter?.monthly_amounts?.["28"], 660);
  assert.equal(rubyAfter?.cell_notes?.["28"], nextRubyNote);
  assert.equal(clearedAfter?.cell_notes?.["28"] || "", "");

  const afterEntries = h.supabase.__getRows("pulse_contractor_entries");
  const tobyEntries = afterEntries.filter((e) => Number(e.sheet_row_num) === 15 && e.period_ym === "2026-11");
  const rubyEntries = afterEntries.filter((e) => Number(e.sheet_row_num) === 16 && e.period_ym === "2026-11");
  const clearedEntries = afterEntries.filter((e) => Number(e.sheet_row_num) === 17 && e.period_ym === "2026-11");
  assert.equal(tobyEntries.length, 2, "Toby multi-block note synced 2 pulse_contractor_entries rows");
  assert.equal(rubyEntries.length, 1, "Ruby new note synced 1 pulse_contractor_entries row");
  assert.equal(clearedEntries.length, 0, "Cleared contractor note removed from pulse_contractor_entries");

  const aliceAfter = h.supabase.__getRows("pulse_employees").find((e) => Number(e.sheet_row_num) === 4);
  assert.equal(aliceAfter?.fte_salary, 66000);

  const budAfter = h.supabase.__getRows("pulse_budget_items").find((b) => Number(b.sheet_row_num) === 150);
  assert.equal(budAfter?.monthly_values?.["6"], undefined, "Outbound-only Budget ignores inbound Sheet edits");

  const nbAfter = h.supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(nbAfter?.manual_revenue_targets?.["6"], 12500);

  const cashAdjAfter = h.supabase.__getRows("pulse_cash_adjustments");
  const adj7 = cashAdjAfter.find((a) => Number(a.sheet_row_num) === 7 && Number(a.sheet_col_idx) === 6);
  assert.equal(adj7?.numeric_value, undefined, "Outbound-only Cash ignores inbound Sheet edits");
  assert.equal(adj7?.cell_note || "", "", "Outbound-only Cash ignores inbound Sheet notes");
  const ah19Adj = cashAdjAfter.find((a) => Number(a.sheet_row_num) === 19 && Number(a.sheet_col_idx) === 33);
  assert.notEqual(ah19Adj?.numeric_value, -1455, "Drifted Cash!AH19 recalculated value must not be saved as override");

  const perfStmtsAfter = h.supabase
    .__getRows("pulse_financial_statements")
    .filter((s) => s.statement_type === "performance");
  const perfRow2After = perfStmtsAfter.find((s) => Number(s.row_index) === 2);
  const perfRow55After = perfStmtsAfter.find((s) => Number(s.row_index) === 55);
  assert.equal(perfRow2After?.fy1_months?.[0], "Actual");
  assert.equal(perfRow55After?.fy1_months?.[0], 0.21);

  const jobConfAfter = h.supabase.__getRows("pulse_jobs").find((j) => j.tab_type === "confirmed");
  assert.equal(jobConfAfter?.revenue, 6200);

  // PASS 2: Re-run bridge against live Sheet state -> 0 diffs & 0 reverts!
  clearAllCaches();
  const res2 = await checkAndSyncClientSheetBridge(f.clientName, {
    direction: "both",
    force: true,
    trigger: "manual",
  });
  assert.equal(res2.inboundCount, 0, "Pass 2 must have 0 inbound diffs");
  assert.equal(res2.outboundCount, 0, "Pass 2 must have 0 outbound diffs (no reverts)");

  const finalOutgSheet = h.rawSheets.__getBook(f.clientSheetId)?.sheets?.find((s) => s.properties.title === "Outgoings");
  assert.equal(finalOutgSheet?.values?.[14]?.[28], 225, "Sheet Outgoings!AC15 preserved");
  assert.equal(finalOutgSheet?.values?.[15]?.[28], 660, "Sheet Outgoings!AC16 preserved");
  assert.equal(finalOutgSheet?.notes?.["14:28"], nextTobyNote, "Sheet Outgoings!AC15 note preserved");
  const finalBudSheet = h.rawSheets.__getBook(f.clientSheetId)?.sheets?.find((s) => s.properties.title === "Budget");
  assert.equal(
    finalBudSheet?.values?.[149]?.[6] ?? "",
    "",
    "Outbound-only Budget heals accidental Sheet edit back to Supabase"
  );
  const finalCashSheet = h.rawSheets.__getBook(f.clientSheetId)?.sheets?.find((s) => s.properties.title === "Cash");
  assert.notEqual(
    finalCashSheet?.values?.[6]?.[6],
    750,
    "Outbound-only Cash heals accidental Sheet edit back to Supabase"
  );
  assert.equal(
    finalCashSheet?.notes?.["6:6"] || "",
    "",
    "Outbound-only Cash heals accidental Sheet note back to Supabase"
  );
});

test("Cat17.15: checkAndSyncClientSheetBridge read-after-write baseline guard aborts baseline update when relational persistence fails", async () => {
  clearAllCaches();
  const realClientSheetId = "sheet-cat17-15-client";
  const realMasterSheetId = "sheet-cat17-15-master";
  const f = makeWave6bPureRelFixture({
    clientPatch: {
      client_sheet_id: realClientSheetId,
      master_sheet_id: realMasterSheetId,
    },
  });
  f.clientSheetId = realClientSheetId;
  f.masterSheetId = realMasterSheetId;
  f.tables.clients[0].metadata = {
    ...(f.tables.clients[0].metadata || {}),
    sheet_bridge_mode: "live",
  };
  f.tables.pulse_outgoing_items.push({
    id: makeSyntheticUuid(9891),
    client_id: f.clientId,
    client_name: f.clientName,
    section: "contractor",
    sort_order: 15,
    sheet_row_num: 15,
    name: "Toby Contractor",
    vat_applicable: "No",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 1,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: { "28": 100 },
    monthly_ym_amounts: { "2026-11": 100 },
    fy_totals: {},
    raw_scalars: { "0": "Toby Contractor", "1": "No", "2": "Curr", "3": "Curr", "4": 1 },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

  const h = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  await recalculateClientPureRelational({
    clientId: f.clientId,
    clientName: f.clientName,
    persist: true,
  });
  clearAllCaches();

  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  const initialTabs = [...BRIDGE_BIDIRECTIONAL_TABS, "Budget", "Cash", "KeyInfo", "OutgNotes"];
  const initialRecs = await projectRelationalTabsForBridge(ctx, initialTabs, {
    includeNotes: true,
  });

  const baselineTabs = {};
  const sheetTabs = {};
  let nextGid = 1;
  for (const t of initialTabs) {
    const rec = initialRecs[t] || { values_grid: [], formulas_grid: [], notes_grid: {} };
    const vals = structuredClone(rec.values_grid || []);
    const forms = structuredClone(
      Array.isArray(rec.formulas_grid) && rec.formulas_grid.length > 0 ? rec.formulas_grid : vals
    );
    baselineTabs[t] = { values: structuredClone(vals), notes: {}, noteBoundsVersion: 3 };
    sheetTabs[t] = {
      sheetId: nextGid++,
      values: structuredClone(vals),
      formulas: structuredClone(forms),
      notes: {},
      rowCount: Math.max(vals.length, t === "Confirmed" || t === "Pipeline" ? 50 : 310),
      colCount: Math.max(60, vals.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0)),
    };
  }

  h.supabase.__setRows("pulse_sheet_bridge_baselines", [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      drive_version: "0",
      note_bounds_version: 3,
      tabs: baselineTabs,
    },
  ]);

  // Human edits Outgoings!AC15 to 999.50 on Sheet
  sheetTabs.Outgoings.values[14][28] = 999.5;
  sheetTabs.Outgoings.formulas[14][28] = 999.5;
  h.rawSheets.__setBook(f.clientSheetId, { tabs: sheetTabs });
  clearAllCaches();

  // Simulate SQL failure on pulse_outgoing_items upsert
  h.supabase.__failNext({
    table: "pulse_outgoing_items",
    op: "upsert",
    error: new Error("Simulated pulse_outgoing_items failure"),
  });

  await assert.rejects(
    () =>
      checkAndSyncClientSheetBridge(f.clientName, {
        direction: "both",
        force: true,
        trigger: "manual",
      }),
    /Simulated pulse_outgoing_items failure|Inbound persistence verification failed/
  );

  // Baseline MUST still retain the old value (100), never 999.5, and Sheet MUST still keep 999.5
  const baseAfter = h.supabase.__getRows("pulse_sheet_bridge_baselines")[0];
  assert.equal(baseAfter?.drive_version, "0", "Baseline drive_version must not advance on failed inbound sync");
  assert.equal(baseAfter?.tabs?.Outgoings?.values?.[14]?.[28], 100, "Baseline value must stay at 100");
  const sheetAfter = h.rawSheets.__getBook(f.clientSheetId)?.sheets?.find((s) => s.properties.title === "Outgoings");
  assert.equal(sheetAfter?.values?.[14]?.[28], 999.5, "Sheet edit 999.5 must never be overwritten on failure");
});

test("Cat17.16: handleClassifyPLCategory must not clobber finalized months via stale PLComp!F87:K87 checkboxes or emit false-positive P&L outgoings updated alerts", async () => {
  const f = makeWave6bPureRelFixture();
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {
    rowCount: 310,
    rows: {
      0: { 0: "Category" },
      123: { 0: "Other expenses" },
      226: { 0: "Total other expenses" },
    },
  };
  f.tables.pulse_master_sync_configs[0].pl_headers = [
    "Description", "Jan 26", "Feb 26", "Mar 26", "Apr 26", "May 26", "Jun 26",
    "Jul 26", "Aug 26", "Sep 26", "Oct 26", "Nov 26", "Dec 26",
  ];
  f.tables.pulse_master_sync_configs[0].pl_comp_meta = {
    headerRow: ["Mapping", "Pull P&L:", "", "", "", "Jul 26", "Aug 26", "Sep 26", "Oct 26", "Nov 26", "Dec 26"],
    headerRows: [["PLComp"], ["", "Category"]],
    rowCount: 230,
    seedColsAtoE: (() => {
      const s = Array.from({ length: 230 }, () => ["", "", "", "", ""]);
      s[179][1] = "Bank Fees";
      return s;
    })(),
    // Stale checkboxes ticked for all 6 PLComp!F87:K87 months (including finalized 2026-11)
    extraCells: [
      [86, 5, true],
      [86, 6, true],
      [86, 7, true],
      [86, 8, true],
      [86, 9, true],
      [86, 10, true],
    ],
  };
  f.tables.accounting_pl_lines = [
    {
      id: makeSyntheticUuid(97910),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      row_kind: "account",
      sheet_row_num: 2,
      sort_order: 2,
      account_name: "600 - Office",
      raw_row: ["600 - Office", 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1808.98, 0],
      monthly_amounts: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1808.98, 0],
    },
    {
      id: makeSyntheticUuid(97911),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      row_kind: "account",
      sheet_row_num: 3,
      sort_order: 3,
      account_name: "Bank Fees",
      raw_row: ["Bank Fees", 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2],
      monthly_amounts: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2],
    },
  ];
  // Finalized 2026-11 already holds P&L (1808.98) + unreconciled Courier Ltd (100.00) = 1908.98
  f.tables.pulse_outgoing_items[0].monthly_ym_amounts = { "2026-11": 1908.98 };
  f.tables.pulse_outgoing_items[0].monthly_amounts = { "28": 1908.98 };
  f.tables.pulse_outgoing_period_transactions = [
    {
      id: makeSyntheticUuid(97920),
      client_id: f.clientId,
      client_name: f.clientName,
      period_ym: "2026-11",
      txn_index: 0,
      txn_date: "20-Nov-26",
      category: "600 - Office",
      supplier_desc: "Courier Ltd",
      reference: "UNRECON",
      net_amount: 100,
      vat_amount: 20,
      gross_amount: 120,
      paid_date: "20-Nov-26",
      is_unreconciled: true,
    },
    {
      id: makeSyntheticUuid(97921),
      client_id: f.clientId,
      client_name: f.clientName,
      period_ym: "2026-11",
      txn_index: 1,
      txn_date: "30-Nov-26",
      category: "600 - Office",
      supplier_desc: "Journal / adjustment (from P&L)",
      reference: "P&L",
      net_amount: 1808.98,
      vat_amount: 0,
      gross_amount: 1808.98,
      paid_date: "",
      is_unreconciled: false,
    },
  ];
  f.tables.pulse_master_sync_configs[0].script_properties = {
    PL_TXN_FINGERPRINTS: JSON.stringify({
      "2026-11": { count: 0, netSum: 0, catSig: "", depChecked: true, lastCheckedAt: Date.now() },
    }),
  };

  const h = makeStrictHarness(f);
  clearAllCaches();

  const res = await handleClassifyPLCategory(null, {
    clientName: f.clientName,
    categoryName: "Bank Fees",
    classification: "non_delivery_expense",
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    userEmail: ADMIN_USER.email,
    isAdmin: true,
  });
  assert.equal(res.success, true);
  assert.equal(res.handledRelational, true);
  await drainPendingWaitUntilTasks();

  // 1. "Bank Fees" was provisioned & cleared from quarantine
  const bankFeesOut = h.supabase
    .__getRows("pulse_outgoing_items")
    .find((it) => it.section === "expense" && String(it.name || "").trim() === "Bank Fees");
  assert.ok(bankFeesOut, "Bank Fees should be provisioned in pulse_outgoing_items");
  const tkiAfter = h.supabase.__getRows("tenant_key_info")[0];
  assert.equal(tkiAfter?.connector_state?.pl_comp_meta?.seedColsAtoE?.[179]?.[1], "", "Bank Fees cleared from quarantine");

  // 2. Finalized month 2026-11 on "600 - Office" retains 1908.98 (never stripped to 1808.98)
  const officeOut = h.supabase
    .__getRows("pulse_outgoing_items")
    .find((it) => it.section === "expense" && String(it.name || "").trim() === "600 - Office");
  assert.equal(Number(officeOut?.monthly_ym_amounts?.["2026-11"]), 1908.98, "Finalized month must retain P&L + unreconciled total");

  // 3. Zero false-positive "P&L outgoings updated:" automation logs and zero pushOutgoings execution logs
  const autoLogs = h.supabase.__getRows("pulse_automation_logs");
  const falsePositiveOutgoingsLogs = autoLogs.filter((l) =>
    String(l?.summary || "").toLowerCase().startsWith("p&l outgoings updated:")
  );
  assert.equal(
    falsePositiveOutgoingsLogs.length,
    0,
    `Expected 0 false-positive 'P&L outgoings updated:' logs, got: ${JSON.stringify(falsePositiveOutgoingsLogs)}`
  );
  const execLogs = h.supabase.__getRows("pulse_execution_logs");
  assert.equal(
    execLogs.some((e) => /pushOutgoings/i.test(String(e?.function_name || ""))),
    false,
    "handleClassifyPLCategory must not run pushOutgoingsToClientSheet"
  );
  assert.equal(
    execLogs.some((e) => String(e?.function_name || "") === "syncExpenseTransactionBreakdownToClientSheet_"),
    true,
    "handleClassifyPLCategory must run syncExpenseTransactionBreakdownToClientSheet_"
  );
  assert.equal(h.rawSheets.__calls.length, 0, "Cat17.16 must make 0 Google Sheets API calls");
});
