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

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalReconCache } = await import("../../services/relationalReconService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceService.js");
const { invalidateClientNativeCalcCache } = await import("../../services/nativeClientCalcService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientRelationalDiscrepanciesCache } = await import("../../services/relationalComparisonEngine.js");
const { invalidatePrecomputedMemoryCache } = await import("../../services/triageShared.js");
const { memoryCache } = await import("../../services/cacheService.js");

const {
  preloadClientRelationalJobsBundle,
  buildRelationalFormattedTabRowsFromBundle,
} = await import("../../services/relationalJobsService.js");
const { buildAlertFingerprint } = await import("../../services/alertMemory.js");
const { handleAnalyzeAlert } = await import("../../services/triageAnalyzerService.js");
const { applyTriageCellUpdatesDirect } = await import("../../services/relationalTriageService.js");

const ADMIN_USER = {
  email: "cat25-admin@pulsedashboard.co.uk",
  name: "Cat25 Admin",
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

function makePureRelFixture({ clientPatch = {} } = {}) {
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
  f.tables.pulse_jobs = [];
  f.tables.pulse_job_invoices = [];
  f.tables.pulse_job_expenses = [];
  f.tables.pulse_retainer_series = [];
  f.tables.pulse_retainer_periods = [];
  f.tables.alert_memory = [];
  f.tables.system_config = [
    ...(f.tables.system_config || []),
    { key: "control_plane_source", value: { mode: "supabase" } },
  ];
  return f;
}

function makeStrictHarness(fixture) {
  clearAllCaches();
  const h = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  h.rawSheets.__failNext({
    method: "*",
    error: new Error("Cat25 zero-Sheets guard: rawSheets must never be called in pure_relational mode"),
  });
  return h;
}

function makePhaseOneFiveJob(f, { id, rowNum, revenue = 0, startDate = "1-May-25", rawStart = 45778 } = {}) {
  return {
    id,
    client_id: f.clientId,
    client_name: f.clientName,
    tab_type: "confirmed",
    retainer_series_id: null,
    retainer_period_ym: "",
    sort_order: rowNum,
    sheet_row_num: rowNum,
    sheet_child_row_count: 0,
    customer_name: "Wee Toast Limited",
    job_name: "Phase one.five",
    project_code: "",
    lead_owner: "",
    date_confirmed: "",
    lead_source: "",
    uneven_split: "",
    revenue,
    direct_costs: 0,
    recharged_expenses: 0,
    vat_applicable: "Yes",
    job_type: "Project",
    product_line: "",
    start_date: startDate,
    end_date: "31-May-25",
    no_end_date: false,
    likelihood_pct: null,
    copied_to_confirmed: "",
    is_job_costing: false,
    jc_start_date: "",
    jc_end_date: "",
    jc_fixed_variable: "",
    jc_job_revenue: null,
    jc_likelihood_input: null,
    jc_contractor_costs: null,
    jc_external_costs: null,
    jc_prop_succ_fee_pct: null,
    jc_prop_succ_fee_rec: "",
    jc_inv_no: "",
    raw_scalars: {
      0: "Wee Toast Limited",
      1: "Phase one.five",
      32: revenue,
      33: 0,
      34: "Yes",
      35: "Project",
      37: rawStart,
      38: 45808,
    },
    custom_formulas: {},
    field_formulas: {},
    extra_fields: {},
    cell_notes: {},
    field_notes: {},
  };
}

function makeInvoice1006(f, { id, jobId, amount = 2400, status = "Sent", daysToPay = 556 } = {}) {
  return {
    id,
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: jobId,
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    is_placeholder: false,
    amount,
    invoice_ref: "1006",
    send_date: "28-May-25",
    days_to_pay: daysToPay,
    status,
    of_which_recharged: 0,
    cost_month: "",
    description: "",
    raw_cells: [amount, "1006", 45805, daysToPay, status, "", ""],
    custom_formulas: {},
    field_formulas: {},
    cell_notes: {},
    field_notes: {},
  };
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
          if (typeof origWaitUntil === "function") return origWaitUntil.call(base, promise);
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
      if (prevVercelRequestContext === undefined) delete globalThis[VERCEL_REQUEST_CONTEXT_SYMBOL];
      else globalThis[VERCEL_REQUEST_CONTEXT_SYMBOL] = prevVercelRequestContext;
      vercelContextInstalled = false;
    }
  }
});

test("Cat25.1: applyTriageCellUpdatesDirect accepts Get Better Invoice 1006 cached option (serial startDate + edited revenue 2400 -> 0)", async () => {
  const f = makePureRelFixture();
  const jobId = makeSyntheticUuid(25001);
  const invId = makeSyntheticUuid(25002);
  f.tables.pulse_jobs.push(makePhaseOneFiveJob(f, { id: jobId, rowNum: 97, revenue: 0 }));
  f.tables.pulse_job_invoices.push(makeInvoice1006(f, { id: invId, jobId, amount: 2400, status: "Sent", daysToPay: 556 }));

  const h = makeStrictHarness(f);

  const res = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    option: {
      optionId: 1,
      title: 'Update amount, sent date, status, days to pay in Pulse for invoice #1006 on "Phase one.five"',
      actionButtonText: "Update Pulse",
      matchType: "existing_job",
      jobRow: 97,
      jobName: "Phase one.five",
      matchingDetails: {
        unmatchedJobSummary: {
          clientName: "Wee Toast Limited",
          jobName: "Phase one.five",
          revenue: "2400",
          startDate: "45778",
        },
      },
      recommendedActions: [
        'Update amount, sent date, status, days to pay for invoice #1006 on "Phase one.five"',
        "write 0.00 to AP97",
        "write 28-May-25 to AR97",
        "write Paid to AT97",
        "write 172 to AS97",
      ],
    },
    alert: {
      type: "invoice",
      sheetName: "InvComp",
      clientName: f.clientName,
      summary: { invoiceNo: "1006", amount: 0, status: "Paid", client: "Wee Toast Limited" },
    },
  });

  assert.equal(res.handled, true);
  assert.equal(res.success, true);
  assert.equal(res.cellsWritten, 4);

  const updatedInv = h.supabase.__getRows("pulse_job_invoices").find((i) => i.id === invId);
  assert.equal(Number(updatedInv?.amount), 0);
  assert.equal(updatedInv?.status, "Paid");
  assert.equal(Number(updatedInv?.days_to_pay), 172);
});

test("Cat25.2: applyTriageCellUpdatesDirect matches zero-revenue job when expectedRevenue is '£0.00' and j.revenue is 0", async () => {
  const f = makePureRelFixture();
  const jobId = makeSyntheticUuid(25011);
  const invId = makeSyntheticUuid(25012);
  f.tables.pulse_jobs.push(makePhaseOneFiveJob(f, { id: jobId, rowNum: 97, revenue: 0 }));
  f.tables.pulse_job_invoices.push(makeInvoice1006(f, { id: invId, jobId, amount: 2400, status: "Sent", daysToPay: 556 }));

  const h = makeStrictHarness(f);

  const res = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    option: {
      optionId: 1,
      matchType: "existing_job",
      jobRow: 97,
      jobName: "Phase one.five",
      matchingDetails: {
        unmatchedJobSummary: {
          clientName: "Wee Toast Limited",
          jobName: "Phase one.five",
          revenue: "£0.00",
          startDate: "1-May-25",
        },
      },
      recommendedActions: ["write 0.00 to AP97", "write Paid to AT97", "write 172 to AS97"],
    },
    alert: {
      type: "invoice",
      sheetName: "InvComp",
      clientName: f.clientName,
      summary: { invoiceNo: "1006", amount: 0, status: "Paid", client: "Wee Toast Limited" },
    },
  });

  assert.equal(res.handled, true);
  assert.equal(res.success, true);
  const updatedInv = h.supabase.__getRows("pulse_job_invoices").find((i) => i.id === invId);
  assert.equal(Number(updatedInv?.amount), 0);
  assert.equal(updatedInv?.status, "Paid");
});

test("Cat25.3: applyTriageCellUpdatesDirect returns 409 when moved job with revenue drift is ambiguous across two jobs", async () => {
  const f = makePureRelFixture();
  const jobId1 = makeSyntheticUuid(25021);
  const jobId2 = makeSyntheticUuid(25022);
  f.tables.pulse_jobs.push(
    makePhaseOneFiveJob(f, { id: jobId1, rowNum: 105, revenue: 0 }),
    makePhaseOneFiveJob(f, { id: jobId2, rowNum: 112, revenue: 0 })
  );

  makeStrictHarness(f);

  const res = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    option: {
      optionId: 1,
      matchType: "existing_job",
      jobRow: 97, // no job at row 97 anymore
      jobName: "Phase one.five",
      matchingDetails: {
        unmatchedJobSummary: {
          clientName: "Wee Toast Limited",
          jobName: "Phase one.five",
          revenue: "2400",
          startDate: "1-May-25",
        },
      },
      recommendedActions: ["write 0.00 to AP97", "write Paid to AT97"],
    },
    alert: {
      type: "invoice",
      sheetName: "InvComp",
      clientName: f.clientName,
      summary: { invoiceNo: "1006", amount: 0, status: "Paid", client: "Wee Toast Limited" },
    },
  });

  assert.equal(res.handled, true);
  assert.equal(res.statusCode, 409);
  assert.ok(res.error.includes("could not be found"), `Expected 409 not-found error, got: ${res.error}`);
});

test("Cat25.4: applyTriageCellUpdatesDirect remaps row shift when single matching job moved with revenue drift", async () => {
  const f = makePureRelFixture();
  const jobId = makeSyntheticUuid(25031);
  const invId = makeSyntheticUuid(25032);
  f.tables.pulse_jobs.push(makePhaseOneFiveJob(f, { id: jobId, rowNum: 105, revenue: 0 }));
  f.tables.pulse_job_invoices.push(makeInvoice1006(f, { id: invId, jobId, amount: 2400, status: "Sent", daysToPay: 556 }));

  const h = makeStrictHarness(f);

  const res = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    option: {
      optionId: 1,
      matchType: "existing_job",
      jobRow: 97,
      jobName: "Phase one.five",
      matchingDetails: {
        unmatchedJobSummary: {
          clientName: "Wee Toast Limited",
          jobName: "Phase one.five",
          revenue: "2400",
          startDate: "45778",
        },
      },
      recommendedActions: ["write 0.00 to AP97", "write Paid to AT97", "write 172 to AS97"],
    },
    alert: {
      type: "invoice",
      sheetName: "InvComp",
      clientName: f.clientName,
      summary: { invoiceNo: "1006", amount: 0, status: "Paid", client: "Wee Toast Limited" },
    },
  });

  assert.equal(res.handled, true);
  assert.equal(res.success, true);
  assert.ok(
    res.safeCellUpdates.some((u) => u.cell === "AP105"),
    `Expected remapped cell AP105, got: ${JSON.stringify(res.safeCellUpdates)}`
  );
  const updatedInv = h.supabase.__getRows("pulse_job_invoices").find((i) => i.id === invId);
  assert.equal(Number(updatedInv?.amount), 0);
  assert.equal(updatedInv?.status, "Paid");
});

test("Cat25.5: handleAnalyzeAlert treats cached serial startDate as stale, emits formatted startDate + jobUuid, and avoids false sent-date mismatch", async () => {
  const f = makePureRelFixture();
  const jobId = makeSyntheticUuid(25041);
  const invId = makeSyntheticUuid(25042);
  f.tables.pulse_jobs.push(makePhaseOneFiveJob(f, { id: jobId, rowNum: 97, revenue: 0 }));
  f.tables.pulse_job_invoices.push(makeInvoice1006(f, { id: invId, jobId, amount: 2400, status: "Sent", daysToPay: 556 }));

  const invAlert = {
    type: "invoice",
    sheetName: "InvComp",
    rowNumber: 6,
    clientId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    flagType: "invoiceDashboardDiscr",
    alertType: "invoiceDashboardDiscr",
    data: {
      accounting: ["Wee Toast Limited", "Phase one.five", "0", "0", "0", "1006", "28-May-25", "25-Jun-25", "16-Nov-25", "Paid", "GBP"],
      confirmed: ["1006", "Wee Toast Limited", "2880", "28-May-25", "5-Dec-26", "Sent"],
      flags: ["", "", "1", "", "", "1", "1"],
    },
    summary: {
      invoiceNo: "1006",
      amount: 0,
      vatIncluded: 0,
      client: "Wee Toast Limited",
      job: "Phase one.five",
      sentDate: "28-May-25",
      datePaid: "16-Nov-25",
      status: "Paid",
      rechargedAmount: 0,
      lineItems: [],
    },
    spreadsheetItems: [{ cellRef: "AQ97", jobName: "Phase one.five" }],
  };
  const fp = buildAlertFingerprint(invAlert);
  f.tables.alert_memory = [
    {
      id: makeSyntheticUuid(25043),
      fingerprint_hash: fp,
      alert_type: "invoiceDashboardDiscr",
      client_name: f.clientName,
      alert_summary: "Invoice 1006",
      cached_options_json: JSON.stringify([
        {
          optionId: 1,
          title: 'Update amount, sent date, status, days to pay in Pulse for invoice #1006 on "Phase one.five"',
          actionButtonText: "Update Pulse",
          matchType: "existing_job",
          jobRow: 97,
          jobName: "Phase one.five",
          matchingDetails: {
            unmatchedJobSummary: {
              clientName: "Wee Toast Limited",
              jobName: "Phase one.five",
              revenue: "2400",
              startDate: "45778",
            },
          },
          recommendedActions: ["write 0.00 to AP97", "write 28-May-25 to AR97", "write Paid to AT97", "write 172 to AS97"],
        },
        {
          optionId: 2,
          title: "Ignore discrepancy (keep Pulse value)",
          actionButtonText: "Ignore discrepancy",
          matchType: "ignore",
        },
      ]),
      status: "cached",
      data_snapshot: "{}",
    },
  ];

  const h = makeStrictHarness(f);

  const { req, res } = createMockReqRes({
    method: "POST",
    body: { alert: invAlert, automationCommanderSheetId: "ac-sheet" },
    sessionUser: ADMIN_USER,
  });
  await handleAnalyzeAlert(req, res, null);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body?.success, true);
  assert.notEqual(res.body?.fromCache, true, "Cached option with serial startDate must be treated as stale");
  const opt1 = res.body?.options?.[0];
  assert.equal(opt1?.matchingDetails?.unmatchedJobSummary?.startDate, "1-May-25");
  assert.equal(opt1?.jobUuid, jobId);

  // Also verify sameSheetDate_ suppresses false sent-date write when sharedData has serial sentDate 45805
  const { req: reqRawSent, res: resRawSent } = createMockReqRes({
    method: "POST",
    body: {
      alert: invAlert,
      automationCommanderSheetId: "ac-sheet",
      forceFresh: true,
      sharedData: {
        confirmedDataWide: [
          ["Client", "Job name"],
          ...Array.from({ length: 95 }, () => []),
          Object.assign(new Array(62).fill(""), {
            0: "Wee Toast Limited",
            1: "Phase one.five",
            32: "£0.00",
            34: "Yes",
            37: "1-May-25",
            41: "£2,400.00",
            42: "1006",
            43: 45805,
            44: 556,
            45: "Sent",
          }),
        ],
      },
    },
    sessionUser: ADMIN_USER,
  });
  await handleAnalyzeAlert(reqRawSent, resRawSent, null);
  assert.equal(resRawSent.statusCode, 200);
  const actionsRawSent = resRawSent.body?.options?.[0]?.recommendedActions || [];
  assert.equal(
    actionsRawSent.some((a) => /\bAR97\b/.test(String(a))),
    false,
    `Expected no spurious AR97 sent-date write for 45805 vs 28-May-25, got: ${JSON.stringify(actionsRawSent)}`
  );
  assert.equal(h.rawSheets.__calls.length, 0, "Cat25.5 must make 0 Google Sheets API calls");
});

test("Cat25.6: buildRelationalFormattedTabRowsFromBundle formats dates & currency and triageSweepService uses it for cached options", async () => {
  const f = makePureRelFixture();
  const jobId = makeSyntheticUuid(25051);
  const invId = makeSyntheticUuid(25052);
  f.tables.pulse_jobs.push(makePhaseOneFiveJob(f, { id: jobId, rowNum: 97, revenue: 0 }));
  f.tables.pulse_job_invoices.push(makeInvoice1006(f, { id: invId, jobId, amount: 2400, status: "Sent", daysToPay: 556 }));

  makeStrictHarness(f);

  const bundle = await preloadClientRelationalJobsBundle(f.clientName, { includeConfirmed: true, includePipeline: false });
  const rows = buildRelationalFormattedTabRowsFromBundle(bundle, "Confirmed")?.rows || [];
  const row97 = rows[96] || [];

  assert.equal(row97[0], "Wee Toast Limited");
  assert.equal(row97[1], "Phase one.five");
  assert.equal(row97[32], "£0.00");
  assert.equal(row97[37], "1-May-25");
  assert.equal(row97[42], "1006");
  assert.equal(row97[43], "28-May-25");

  const sweepSrc = fs.readFileSync(path.resolve("services/triageSweepService.js"), "utf8");
  const buildFnStart = sweepSrc.indexOf("export async function handleBuildCachedAlertOptions");
  assert.ok(buildFnStart !== -1, "handleBuildCachedAlertOptions found in triageSweepService.js");
  const nextExportIdx = sweepSrc.indexOf("\nexport ", buildFnStart + 1);
  const buildFnSlice = sweepSrc.slice(buildFnStart, nextExportIdx !== -1 ? nextExportIdx : undefined);
  assert.ok(
    buildFnSlice.includes("buildRelationalFormattedTabRowsFromBundle"),
    "handleBuildCachedAlertOptions must use buildRelationalFormattedTabRowsFromBundle for sharedData"
  );
  assert.equal(
    buildFnSlice.includes("preloadClientRelationalProactiveBundle"),
    false,
    "handleBuildCachedAlertOptions must not populate sharedData.confirmedDataWide from raw preloadClientRelationalProactiveBundle"
  );
});
