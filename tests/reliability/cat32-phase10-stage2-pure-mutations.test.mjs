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

const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
  setClientStage2WriteMode,
  VALID_STAGE2_WRITE_MODES,
} = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache, loadTenantKeyInfo, computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");

const {
  normalizeJobItemsOrder,
  rebalanceJobInvoicePlaceholders,
  rebalanceJobExpensePlaceholders,
  runRebalanceAndNormalizeJobItems,
  isAutoInvoicePlaceholderRef,
  isAutoExpensePlaceholderId,
} = await import("../../services/domain/jobItemsDomainService.js");
const {
  compileJobEntityA1FormulaToSemantic,
  evaluateJobSemanticFormulasInMemory,
} = await import("../../services/sheetBridge/sheetBridgeFormulaCompiler.js");
const { applyPureEntityFormulaAwareValue_, syncAndEvaluatePureJobFormulas_ } = await import(
  "../../services/relationalJobWriteEngine.js"
);
const { computeJobVectors, computeCalcsRollups } = await import("../../services/calcEngine/jobVectors.js");
const { syncRelationalJobCustomFormulasDirect_ } = await import("../../services/relationalJobFormulaSyncService.js");
const {
  addNewJobDirect,
  updateJobFieldDirect,
  updateInvoiceSlotDirect,
  createJobFromInvoiceDirect,
  saveTableDataDirect,
  saveDividendsDataDirect,
  getOutgoingsCellDirect,
  updateOutgoingNoteDirect,
  saveNBToFindMonthlyValuesDirect,
  saveCashBatchDirect,
  saveCashCellNoteDirect,
  markPipelineCopiedDirect,
  updatePerformanceInputCellDirect,
} = await import("../../services/relationalWorkspaceService.js");
const { savePortalJobDirect, confirmPortalJobDirect } = await import("../../services/relationalPortalJobsService.js");
const {
  createFixedRetainerJobDirect,
  createVariableRetainerSeriesDirect,
  updateVariableRetainerMonthDirect,
} = await import("../../services/relationalRetainersService.js");
const { createTriageJobDirect, applyTriageCellUpdatesDirect, applyTriageSplitInvoiceDirect } = await import(
  "../../services/relationalTriageService.js"
);
const {
  updateViewCellDirect,
  spreadViewRowDirect,
  updateCellNoteDirect,
  saveCashflowReconCellsDirect,
} = await import("../../services/relationalViewsService.js");

function makeStrictHarness(fixture, { withPureEntity = false, clearBlueprints = false } = {}) {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientYmLookupsCache();

  const clonedTables = JSON.parse(JSON.stringify(fixture.tables));
  if (withPureEntity) {
    clonedTables.clients = (clonedTables.clients || []).map((c) => ({
      ...c,
      stage2_write_mode: "pure_entity",
      metadata: {
        ...(c.metadata || {}),
        stage1_read_mode: "pure_entity",
        stage2_write_mode: "pure_entity",
      },
    }));
  }
  if (clearBlueprints) {
    clonedTables.pulse_client_tab_blueprints = [];
  }

  return resetOfflineHarness({
    supabaseSeed: clonedTables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
}

function stripTransientFields(obj) {
  if (Array.isArray(obj)) return obj.map(stripTransientFields);
  if (!obj || typeof obj !== "object") return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "updated_at" || k === "created_at") continue;
    if (k === "invoice_ref" && typeof v === "string" && isAutoInvoicePlaceholderRef(v)) {
      out[k] = "PLACE-INV-*";
      continue;
    }
    if (k === "external_app_id" && typeof v === "string" && isAutoExpensePlaceholderId(v)) {
      out[k] = "PLACE-EXP-*";
      continue;
    }
    out[k] = stripTransientFields(v);
  }
  return out;
}

// ============================================================================
// S2.1: PURE-ENTITY DOMAIN ENGINE INVARIANTS
// ============================================================================

test("S2.1 jobItemsDomainService: 3-tier order, delete 2-of-4 compaction, 50-50/33-33-33/even splits, Fixed & Var Retainers, Expenses", () => {
  assert.ok(VALID_STAGE2_WRITE_MODES.has("pure_entity"));
  assert.ok(VALID_STAGE2_WRITE_MODES.has("shadow_entity"));
  assert.ok(VALID_STAGE2_WRITE_MODES.has("legacy_grid"));

  // 1. Deleting invoice 2 of 4 compacts slots cleanly into slot_index 0..2 then overflow 1:0
  const fourInvs = [
    { id: "i1", row_offset: 0, slot_index: 0, slot_order: 0, amount: 1000, invoice_ref: "INV-1", send_date: "01-Oct-2026", days_to_pay: 30, status: "Sent", is_placeholder: false },
    { id: "i2", row_offset: 0, slot_index: 1, slot_order: 1, amount: 0, invoice_ref: "", send_date: "", days_to_pay: 30, status: "", is_placeholder: true }, // deleted slot 2
    { id: "i3", row_offset: 0, slot_index: 2, slot_order: 2, amount: 1500, invoice_ref: "INV-3", send_date: "01-Nov-2026", days_to_pay: 30, status: "Paid", is_placeholder: false },
    { id: "i4", row_offset: 1, slot_index: 0, slot_order: 3, amount: 2500, invoice_ref: "INV-4", send_date: "01-Dec-2026", days_to_pay: 30, status: "Sent", is_placeholder: false },
  ];
  const compRes = normalizeJobItemsOrder({
    tabName: "Confirmed",
    job: { job_type: "Project", revenue: 5000, vat_applicable: "Yes" },
    invoices: fourInvs,
    kinds: ["invoice"],
  });
  assert.equal(compRes.invoices.length, 3);
  assert.deepEqual(
    compRes.invoices.map((i) => [i.id, i.row_offset, i.slot_index, i.slot_order]),
    [
      ["i1", 0, 0, 0],
      ["i3", 0, 1, 1],
      ["i4", 0, 2, 2],
    ]
  );

  // 2. 3-tier order: real/manual placeholder -> auto placeholder -> empty pruned
  const mixedInvs = [
    { id: "auto1", row_offset: 0, slot_index: 0, slot_order: 0, amount: 500, invoice_ref: "PLACE-INV-1026-1234", send_date: "28-Oct-2026", is_placeholder: true },
    { id: "manual1", row_offset: 0, slot_index: 1, slot_order: 1, amount: 1000, invoice_ref: "CUSTOM-PH", send_date: "01-Nov-2026", is_placeholder: false },
    { id: "real1", row_offset: 0, slot_index: 2, slot_order: 2, amount: 1500, invoice_ref: "INV-200", send_date: "15-Nov-2026", status: "Sent", is_placeholder: false },
  ];
  const tiered = normalizeJobItemsOrder({
    tabName: "Confirmed",
    job: { job_type: "Project", revenue: 3000 },
    invoices: mixedInvs,
    kinds: ["invoice"],
  });
  assert.deepEqual(tiered.invoices.map((i) => i.id), ["manual1", "real1", "auto1"]);

  // 3. Revenue splits: 50-50, 33-33-33, even-split
  const projJob = { job_type: "Project", revenue: 6000, direct_costs: 1500, vat_applicable: "Yes", start_date: "01-Oct-2026", end_date: "31-Dec-2026" };
  const s50 = rebalanceJobInvoicePlaceholders({
    tabName: "Confirmed",
    job: projJob,
    invoices: [],
    tolerances: { invoiceLogicMode: "50-50", defaultDaysToPay: 30, retainerInvoiceDay: 28 },
  });
  assert.deepEqual(s50.invoices.map((i) => i.amount), [3000, 3000]);

  const s33 = rebalanceJobInvoicePlaceholders({
    tabName: "Confirmed",
    job: projJob,
    invoices: [],
    tolerances: { invoiceLogicMode: "33-33-33", defaultDaysToPay: 30, retainerInvoiceDay: 28 },
  });
  assert.deepEqual(s33.invoices.map((i) => i.amount), [2000, 2000, 2000]);

  const sEven = rebalanceJobInvoicePlaceholders({
    tabName: "Confirmed",
    job: projJob,
    invoices: [],
    tolerances: { invoiceLogicMode: "even-split", defaultDaysToPay: 30, retainerInvoiceDay: 28 },
  });
  assert.deepEqual(sEven.invoices.map((i) => i.amount), [2000, 2000, 2000]);

  // 4. Confirmed Fixed-Schedule Retainer placeholder scaling across billing interval
  const retJob = { id: "rj1", job_type: "Retainer", revenue: 2000, uneven_split: "" };
  const periods = [
    { id: "p0", period_index: 0, start_date: "01-Oct-2026", end_date: "31-Dec-2026" },
    { id: "p1", period_index: 1, start_date: "01-Jan-2027", end_date: "31-Mar-2027" },
  ];
  const retInvs = [
    { id: "ri0", retainer_period_id: "p0", row_offset: 1, slot_index: 0, slot_order: 0, amount: 5000, invoice_ref: "PLACE-INV-QTR-Oct-26-1001", send_date: "01-Oct-2026", status: "", is_placeholder: true },
    { id: "ri1", retainer_period_id: "p1", row_offset: 2, slot_index: 0, slot_order: 1, amount: 5000, invoice_ref: "PLACE-INV-QTR-Jan-27-1002", send_date: "01-Jan-2027", status: "", is_placeholder: true },
  ];
  const fixedRes = runRebalanceAndNormalizeJobItems({
    tabName: "Confirmed",
    job: retJob,
    retainerPeriods: periods,
    invoices: retInvs,
    expenses: [],
    normalizeKind: "invoice",
    tolerances: { defaultDaysToPay: 30 },
    explicitJobBudgetOrRevenue: 2000,
  });
  assert.deepEqual(fixedRes.invoices.map((i) => i.amount), [6000, 6000]);

  // 5. Pipeline Retainer produces single Slot-1 placeholder (future start uses retainerInvoiceDay)
  const pipeRet = rebalanceJobInvoicePlaceholders({
    tabName: "Pipeline",
    job: { job_type: "Retainer", revenue: 2500, start_date: "01-Oct-2027", end_date: "31-Dec-2027" },
    invoices: [],
    tolerances: { retainerInvoiceDay: 25, defaultDaysToPay: 30 },
  });
  assert.equal(pipeRet.invoices.length, 1);
  assert.equal(pipeRet.invoices[0].amount, 2500);
  assert.equal(pipeRet.invoices[0].send_date, "25-Oct-27");

  // 6. Direct expense placeholder rebalancing
  const expReb = rebalanceJobExpensePlaceholders({
    tabName: "Confirmed",
    job: { job_type: "Project", direct_costs: 900, vat_applicable: "Yes", start_date: "01-Oct-2026", end_date: "31-Dec-2026" },
    expenses: [{ id: "e-real", row_offset: 0, slot_index: 0, slot_order: 0, description: "Subcontractor", amount: 300, vat_applicable: "Yes", received_date: "10-Oct-2026", days_to_pay: 30, status: "Sent", external_app_id: "BILL-1", is_placeholder: false }],
    tolerances: { defaultDaysToPay: 30, retainerExpenseDay: 28 },
  });
  assert.equal(expReb.expenses.length, 2);
  assert.equal(expReb.expenses[1].amount, 600);
  assert.ok(isAutoExpensePlaceholderId(expReb.expenses[1].external_app_id));
});

// ============================================================================
// S2.2: SEMANTIC FORMULAS, EXACT PRECISION, NON-RESURRECTION & JOB VECTORS
// ============================================================================

test("S2.2 Semantic formulas: JC =I44 non-cycle, KeyInfo D12/D13, EOMONTH/EDATE/CONCAT, _exact floats, non-resurrection & coordinate-free jobVectors", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  makeStrictHarness(fixture, { withPureEntity: true, clearBlueprints: true });

  // 1. JobCosting =I44 compiles to job.jc_job_revenue (NOT self-referencing job.revenue)
  const compI = compileJobEntityA1FormulaToSemantic("=I44", {
    tabName: "Confirmed",
    isJobCosting: true,
    entityType: "job",
    parentRow1: 44,
  });
  assert.equal(compI.ok, true);
  assert.equal(compI.semanticFormula, "=@{job.jc_job_revenue}");

  // 2. KeyInfo!D12 / D13, EOMONTH, EDATE, CONCAT, and 1000/3 fractional precision
  const tki = {
    standard_charge_out_rate: 100,
    contractor_day_rate: 0.25,
    primary_currency: "GBP",
  };
  const job = {
    id: makeSyntheticUuid(910),
    client_id: fixture.clientId,
    tab_type: "confirmed",
    is_job_costing: true,
    jc_job_revenue: 1000,
    revenue: 1000,
    jc_contractor_costs: 0,
    direct_costs: 0,
    start_date: "01-Oct-2026",
    end_date: "31-Dec-2026",
    job_type: "Project",
    vat_applicable: "Yes",
    raw_scalars: {},
    custom_formulas: {
      "0:32": "=I2",
      "0:33": "=I2*KeyInfo!$D$13",
      "0:36": '=CONCAT("Rate-", KeyInfo!$D$12)',
    },
    field_formulas: {
      revenue: "=I2",
      direct_costs: "=I2*KeyInfo!$D$13",
      product_line: '=CONCAT("Rate-", KeyInfo!$D$12)',
    },
    semantic_formulas: {},
  };
  const inv = {
    id: makeSyntheticUuid(911),
    job_id: job.id,
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    amount: 333.33,
    invoice_ref: "PLACE-INV-1026-1111",
    send_date: "01-Oct-2026",
    days_to_pay: 30,
    status: "",
    custom_formulas: {
      "0": "=AG2/3",
      "2": "=EDATE(EOMONTH(AL2,0),1)",
    },
    field_formulas: {
      amount: "=AG2/3",
      send_date: "=EDATE(EOMONTH(AL2,0),1)",
    },
    semantic_formulas: {},
  };
  const synced = syncAndEvaluatePureJobFormulas_({
    tabName: "Confirmed",
    job,
    invoices: [inv],
    expenses: [],
    retainerPeriods: [],
    tenantKeyInfo: tki,
    realParentRow1: 2,
  });
  assert.equal(synced.job.revenue, 1000);
  assert.equal(synced.job.direct_costs, 250);
  assert.equal(synced.job.product_line, "Rate-100");
  assert.equal(synced.invoices[0].amount, 333.33);
  assert.ok(Math.abs(synced.invoices[0].semantic_formulas._exact.amount - 1000 / 3) < 1e-6);
  assert.equal(synced.invoices[0].send_date, "30-Nov-26");

  // 3. Static literal overwrite deletes stale semantic_formulas (non-resurrection!)
  const overwritten = applyPureEntityFormulaAwareValue_({
    entityKind: "job",
    entity: synced.job,
    tabName: "Confirmed",
    isJobCosting: true,
    fieldName: "direct_costs",
    coordKey: "0:33",
    rawInput: "420",
    parsedValue: 420,
    parentRow1: 2,
  });
  assert.equal(overwritten.semantic_formulas.direct_costs, undefined);
  assert.equal(overwritten.field_formulas.direct_costs, undefined);
  assert.equal(overwritten.custom_formulas["0:33"], undefined);

  const reEval = evaluateJobSemanticFormulasInMemory({
    job: overwritten,
    invoices: synced.invoices,
    expenses: [],
    tenantKeyInfo: tki,
  });
  assert.equal(reEval.job.direct_costs, 420);

  // 4. Coordinate-free computeAllJobVectors with sheet_row_num: null & multi-invoice child period
  const tkiLoaded = await loadTenantKeyInfo(fixture.clientId);
  const retJob = {
    id: makeSyntheticUuid(920),
    tab_type: "confirmed",
    sheet_row_num: null,
    sheet_child_row_count: 1,
    customer_name: "CoordFree Ltd",
    job_name: "Retainer Null Coord",
    job_type: "Retainer",
    vat_applicable: "Yes",
    revenue: 1500,
    direct_costs: 0,
    start_date: "01-Oct-2026",
    end_date: "31-Oct-2026",
    raw_scalars: {},
    extra_fields: {},
    semantic_formulas: {},
  };
  const per0 = { id: makeSyntheticUuid(921), job_id: retJob.id, period_index: 0, start_date: "01-Oct-2026", end_date: "31-Oct-2026" };
  const retInvs = [
    { id: makeSyntheticUuid(922), job_id: retJob.id, retainer_period_id: per0.id, row_offset: null, slot_index: null, slot_order: 2, amount: 1500, invoice_ref: "INV-CF-1", send_date: "15-Oct-2026", days_to_pay: 30, status: "Sent", of_which_recharged: 0 },
    { id: makeSyntheticUuid(923), job_id: retJob.id, retainer_period_id: per0.id, row_offset: null, slot_index: null, slot_order: 3, amount: 300, invoice_ref: "INV-CF-2", send_date: "20-Oct-2026", days_to_pay: 30, status: "Paid", of_which_recharged: 0 },
  ];
  const vecRes = computeJobVectors({
    jobs: [retJob],
    invoices: retInvs,
    expenses: [],
    retainerPeriods: [per0],
    tenantKeyInfo: tkiLoaded,
    tabType: "confirmed",
  });
  const childVec = vecRes.find((v) => v.isChildRow);
  assert.ok(childVec);
  assert.equal(childVec.slot1InvAmount, 1500);
  assert.equal(childVec.invoiceStreams.length, 2);
});

// ============================================================================
// S2.3: PURE_ENTITY JOB MUTATIONS + ZERO BLUEPRINT READS
// ============================================================================

test("S2.3 pure_entity job writes work across Jobs Core, Catalog, Portal, Retainers & Triage with 0 blueprint reads", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });

  async function runScenario(mode) {
    const isPure = mode === "pure_entity";
    const h = makeStrictHarness(fixture, { withPureEntity: isPure, clearBlueprints: isPure });
    await setClientStage2WriteMode(fixture.clientName, mode);

    const logStart = h.supabase.__opLog.length;

    // 1. Update job scalar field
    await updateJobFieldDirect({
      clientSheetId: fixture.clientSheetId,
      clientName: fixture.clientName,
      tabName: "Confirmed",
      jobUuid: fixture.jobConfId,
      rowNum: 3,
      fieldName: "revenue",
      value: 4500,
    });

    // 2. Delete invoice 2 of 2 on Conf job via updateInvoiceSlotDirect
    const preInvs = h.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === fixture.jobConfId);
    if (preInvs[1]) {
      await updateInvoiceSlotDirect({
        clientSheetId: fixture.clientSheetId,
        clientName: fixture.clientName,
        tabName: "Confirmed",
        jobUuid: fixture.jobConfId,
        rowNum: 3,
        slotNum: 2,
        invoice: { amount: "", ref: "", sendDate: "", daysToPay: "", status: "" },
      });
    }

    // 3. Add a new Confirmed project job
    const added = await addNewJobDirect({
      clientSheetId: fixture.clientSheetId,
      clientName: fixture.clientName,
      tabName: "Confirmed",
      jobData: {
        client: "Stage2 Test Client",
        jobName: "Zero Grid Build",
        revenue: 3000,
        directCosts: 600,
        startDate: "01-Oct-2026",
        endDate: "31-Dec-2026",
        vat: "Yes",
        projectRetainer: "Project",
      },
    });
    assert.equal(added.handled, true);

    // 4. Edit via savePortalJobDirect + confirm Pipeline job
    const portalSaveRes = await savePortalJobDirect({
      clientSheetId: fixture.clientSheetId,
      masterSheetId: fixture.masterSheetId,
      clientName: fixture.clientName,
      job: {
        id: "confirmed-3",
        type: "Confirmed",
        jobUuid: fixture.jobConfId,
        rowNumber: 3,
        client: "Alpha Ltd",
        jobName: "Phase 9 Core Build V2",
        revenue: "4800",
        directCosts: "1200",
        startDate: "01-Oct-2026",
        endDate: "31-Dec-2026",
        vat: "Yes",
        projectRetainer: "Project",
        invoices: [
          { amount: "2400", ref: "INV-201", sendDate: "15-Oct-2026", days: "30", status: "Sent" },
          { amount: "2400", ref: "", sendDate: "28-Nov-2026", days: "30", status: "" },
        ],
        directExpenses: [],
      },
      isAdmin: true,
      canEnterFormulas: true,
      closedMonthSpreadMode: "even_all",
    });
    assert.equal(portalSaveRes.handled, true);
    assert.equal(portalSaveRes.success, true);

    await markPipelineCopiedDirect({
      clientSheetId: fixture.clientSheetId,
      clientName: fixture.clientName,
      jobUuid: fixture.jobPipeId,
      pipelineRow: 5,
    });

    // 5. Fixed Retainer + Variable Retainer create
    const retCreate = await createFixedRetainerJobDirect({
      clientSheetId: fixture.clientSheetId,
      clientName: fixture.clientName,
      client: "Retainer Co",
      jobName: "Monthly Support",
      monthlyRevenue: 1200,
      monthlyDirectCosts: 200,
      vat: "Yes",
      startDate: "01-Oct-2026",
      endDate: "31-Dec-2026",
      invoiceFrequency: "Monthly",
    });
    assert.equal(retCreate.handled, true);

    const varCreate = await createVariableRetainerSeriesDirect({
      clientSheetId: fixture.clientSheetId,
      clientName: fixture.clientName,
      client: "Var Co",
      jobName: "Dynamic Advisory",
      baseRevenue: 1000,
      baseDirectCosts: 100,
      vat: "Yes",
      startDate: "01-Oct-2026",
      endDate: "30-Nov-2026",
    });
    assert.equal(varCreate.handled, true);

    // 6. Triage create job
    const triCreate = await createTriageJobDirect({
      clientSheetId: fixture.clientSheetId,
      clientName: fixture.clientName,
      option: {
        type: "create_new",
        targetTab: "Confirmed",
        newJobData: {
          client: "Triage Co",
          jobName: "Triage Fixed",
          projectType: "Project",
          revenue: 900,
          directCosts: 0,
          vat: "Yes",
          startDate: "01-Oct-2026",
          endDate: "31-Oct-2026",
          inv1Amount: 900,
          inv1Ref: "TRI-900",
          inv1SentDate: "05-Oct-2026",
        },
      },
      alert: { invoiceNo: "TRI-900", client: "Triage Co", amount: 900 },
    });
    assert.equal(triCreate.handled, true);

    const bpSelects = h.supabase.__opLog
      .slice(logStart)
      .filter((e) => e.table === "pulse_client_tab_blueprints" && e.op === "select");

    return {
      bpSelects,
      jobs: stripTransientFields(
        h.supabase.__getRows("pulse_jobs").map(({ semantic_formulas: _sf, ...rest }) => rest)
      ),
      invs: stripTransientFields(
        h.supabase.__getRows("pulse_job_invoices").map(({ semantic_formulas: _sf, id: _id, job_id: _jid, ...rest }) => rest)
      ),
      exps: stripTransientFields(
        h.supabase.__getRows("pulse_job_expenses").map(({ semantic_formulas: _sf, id: _id, job_id: _jid, ...rest }) => rest)
      ),
      rawJobs: h.supabase.__getRows("pulse_jobs"),
    };
  }

  const pureRes = await runScenario("pure_entity");

  assert.equal(pureRes.bpSelects.length, 0, `pure_entity must execute 0 pulse_sheet_blueprints reads, got ${pureRes.bpSelects.length}`);

  const pureAlpha = pureRes.rawJobs.find((j) => j.id === fixture.jobConfId);
  assert.equal(pureAlpha.job_name, "Phase 9 Core Build V2");
  assert.equal(pureAlpha.revenue, 4800);
  assert.equal(pureAlpha.direct_costs, 1200);

  // Confirm copied_to_confirmed formula cleared from semantic_formulas
  const purePipe = pureRes.rawJobs.find((j) => j.id === fixture.jobPipeId);
  assert.equal(purePipe.copied_to_confirmed, "Yes");
  assert.equal(purePipe.semantic_formulas?.copied_to_confirmed, undefined);

  assert.equal(pureRes.jobs.length, 7);
});

// ============================================================================
// S2.4: SEMANTIC-FIRST INPUTS, CASH & VIEWS + NULL SHEET_ROW_NUM ENTITIES
// ============================================================================

test("S2.4 Semantic-first Inputs, Cash, and Views mutations (including sheet_row_num: null) with 0 blueprint reads", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const nullOutgId = makeSyntheticUuid(955);
  const nullBudId = makeSyntheticUuid(956);
  const baseTables = JSON.parse(JSON.stringify(fixture.tables));
  baseTables.pulse_outgoing_items = [
    ...(baseTables.pulse_outgoing_items || []),
    {
      id: nullOutgId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "contractor",
      sort_order: 20,
      sheet_row_num: null,
      name: "NullRow Freelancer",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: {},
      monthly_ym_amounts: { "2026-10": 500 },
      fy_totals: {},
      raw_scalars: { "0": "NullRow Freelancer" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  baseTables.pulse_budget_items = [
    ...(baseTables.pulse_budget_items || []),
    {
      id: nullBudId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "revenue",
      sort_order: 5,
      sheet_row_num: 5,
      name: "Confirmed Income Budget",
      equiv_salary: 0,
      start_date: "",
      end_date: "",
      delivery_pct: 1,
      making_up_cos_pct: 0,
      monthly_values: {},
      monthly_ym_values: { "2026-10": 10000 },
      fy_totals: {},
      raw_scalars: { "0": "Confirmed Income Budget" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];

  const h = makeStrictHarness({ ...fixture, tables: baseTables }, { withPureEntity: true, clearBlueprints: true });
  const logStart = h.supabase.__opLog.length;

  // 1. Dividends via semantic dividendSlot + updates[] + returnGrid: false
  const divRes = await saveDividendsDataDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    dividendSlot: 2,
    updates: [{ periodYm: "2026-10", value: 1500 }],
    returnGrid: false,
  });
  assert.equal(divRes.success, true);

  // 2. Outgoings note + cell read on sheet_row_num: null entity via outgoingItemUuid + periodYm
  const outNoteRes = await updateOutgoingNoteDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    outgoingItemUuid: nullOutgId,
    periodYm: "2026-10",
    topNote: "Null-row outgoing note",
    blocks: [{ description: "Work", amount: 750, vat: "Yes", recDate: "10-Oct-2026", daysToPay: 30, status: "Sent", appId: "BILL-NR-1" }],
  });
  assert.equal(outNoteRes.success, true);
  assert.equal(outNoteRes.sheetRow, null);

  const outCellRes = await getOutgoingsCellDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    outgoingItemUuid: nullOutgId,
    periodYm: "2026-10",
  });
  assert.equal(outCellRes.handled, true);
  assert.equal(outCellRes.existingValue, 750);

  // 3. NBtoFind semantic fieldKey first
  const nbRes = await saveNBToFindMonthlyValuesDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    fieldKey: "confirmed_pct_target",
    monthlyValues: { "2026-10": 12000 },
  });
  assert.equal(nbRes.success, true);

  // 4. Cash batch & note via rowKey + periodYm
  const cashRes = await saveCashBatchDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    updates: [{ rowKey: "t1_item_9", periodYm: "2026-10", value: -450 }],
  });
  assert.equal(cashRes.success, true);

  const cashNoteRes = await saveCashCellNoteDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    rowKey: "t1_item_9",
    periodYm: "2026-10",
    note: "Semantic cash note",
  });
  assert.equal(cashNoteRes.success, true);

  // 5. Performance input cell via semantic fieldKey + periodYm
  const perfRes = await updatePerformanceInputCellDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    fieldKey: "tax_rate_cashflow",
    periodYm: "2026-10",
    value: "25%",
  });
  assert.equal(perfRes.success, true);

  // 6. Views cell, spread, cell note, and cashflow recon via semantic keys
  const viewRes = await updateViewCellDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    screenTab: "budget",
    budgetItemUuid: nullBudId,
    periodYm: "2026-10",
    value: 14000,
  });
  assert.equal(viewRes.success, true);

  const spreadRes = await spreadViewRowDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    budgetItemUuid: nullBudId,
    rowNum: 5,
    periodYms: ["2026-11", "2026-12"],
    values: [14500, 15000],
  });
  assert.equal(spreadRes.success, true);

  const noteRes = await updateCellNoteDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    targetTab: "Budget",
    budgetItemUuid: nullBudId,
    periodYm: "2026-10",
    note: "Semantic budget note",
  });
  assert.equal(noteRes.success, true);

  const reconRes = await saveCashflowReconCellsDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    updates: [{ rowKey: "t1_item_9", periodYm: "2026-11", value: -300 }],
    notes: [{ rowKey: "t1_item_9", periodYm: "2026-11", note: "Recon sem note" }],
  });
  assert.equal(reconRes.success, true);

  const bpSelects = h.supabase.__opLog
    .slice(logStart)
    .filter((e) => e.table === "pulse_sheet_blueprints" && e.op === "select");
  assert.equal(bpSelects.length, 0, `pure_entity Inputs/Cash/Views must make 0 pulse_sheet_blueprints reads, got ${bpSelects.length}`);

  const savedOutg = h.supabase.__getRows("pulse_outgoing_items").find((r) => r.id === nullOutgId);
  assert.equal(savedOutg.monthly_ym_amounts["2026-10"], 750);
  const savedBud = h.supabase.__getRows("pulse_budget_items").find((r) => r.id === nullBudId);
  assert.equal(savedBud.monthly_ym_values["2026-10"], 14000);
  assert.equal(savedBud.monthly_ym_values["2026-11"], 14500);
  assert.equal(savedBud.monthly_ym_values["2026-12"], 15000);
});

// ============================================================================
// S2.5 & S2.6: PIPELINE OVERFLOW STREAM PARITY & CROSS-JOB PEER SCOPE ISOLATION
// ============================================================================

test("S2.5 Pipeline >3 overflow invoices exclude overflow streams from calc rollups while Confirmed projects include all slots", () => {
  const fyCalendar = computeFyCalendar("2026-04-01");
  const tenantKeyInfo = {
    fy_start_date: "2026-04-01",
    vat_rate: 0.2,
    uneven_split: "Yes",
    date_adjustment_rules: {
      projectStartDate: "Raw dates",
      projectEndDate: "Raw dates",
      retainerDates: "Raw dates",
      retainerDur: "Raw date rounding",
      moveCrmDatesIfPast: "No",
    },
  };

  // Both coordinate-free (row_offset: null) and coordinate-bearing (row_offset: 1) overflow cases
  const pipeCoordFreeJobId = makeSyntheticUuid(960);
  const pipeCoordJobId = makeSyntheticUuid(961);
  const confJobId = makeSyntheticUuid(962);

  const jobs = [
    {
      id: pipeCoordFreeJobId,
      tab_type: "pipeline",
      customer_name: "Pipe CF",
      job_name: "Four Slots CoordFree",
      job_type: "Project",
      start_date: "2026-10-01",
      end_date: "2026-12-31",
      revenue: 4000,
      direct_costs: 0,
      vat_applicable: "Yes",
      likelihood_pct: 1,
      copied_to_confirmed: "No",
    },
    {
      id: pipeCoordJobId,
      tab_type: "pipeline",
      customer_name: "Pipe Coord",
      job_name: "Four Slots Offset",
      job_type: "Project",
      start_date: "2026-10-01",
      end_date: "2026-12-31",
      revenue: 4000,
      direct_costs: 0,
      vat_applicable: "Yes",
      likelihood_pct: 1,
      copied_to_confirmed: "No",
    },
    {
      id: confJobId,
      tab_type: "confirmed",
      customer_name: "Conf Four",
      job_name: "Four Slots Confirmed",
      job_type: "Project",
      start_date: "2026-10-01",
      end_date: "2026-12-31",
      revenue: 4000,
      direct_costs: 0,
      vat_applicable: "Yes",
    },
  ];

  const invoices = [
    // Pipe coord-free: 3 parent slots in Oct 2026 + 4th overflow in Nov 2026 (must be excluded)
    { id: makeSyntheticUuid(963), job_id: pipeCoordFreeJobId, row_offset: null, slot_index: null, slot_order: 0, amount: 1000, send_date: "2026-10-01", days_to_pay: 0, of_which_recharged: 0 },
    { id: makeSyntheticUuid(964), job_id: pipeCoordFreeJobId, row_offset: null, slot_index: null, slot_order: 1, amount: 1000, send_date: "2026-10-01", days_to_pay: 0, of_which_recharged: 0 },
    { id: makeSyntheticUuid(965), job_id: pipeCoordFreeJobId, row_offset: null, slot_index: null, slot_order: 2, amount: 1000, send_date: "2026-10-01", days_to_pay: 0, of_which_recharged: 0 },
    { id: makeSyntheticUuid(966), job_id: pipeCoordFreeJobId, row_offset: null, slot_index: null, slot_order: 3, amount: 9000, send_date: "2026-11-01", days_to_pay: 0, of_which_recharged: 0 },

    // Pipe coordinate-bearing: row_offset=1 slot even with null slot_order (must be excluded)
    { id: makeSyntheticUuid(967), job_id: pipeCoordJobId, row_offset: 0, slot_index: 0, slot_order: null, amount: 500, send_date: "2026-10-01", days_to_pay: 0, of_which_recharged: 0 },
    { id: makeSyntheticUuid(968), job_id: pipeCoordJobId, row_offset: 1, slot_index: 0, slot_order: null, amount: 7000, send_date: "2026-11-01", days_to_pay: 0, of_which_recharged: 0 },

    // Confirmed Project: all 4 slots must be included regardless of coordinate-free null row_offset
    { id: makeSyntheticUuid(969), job_id: confJobId, row_offset: null, slot_index: null, slot_order: 0, amount: 1000, send_date: "2026-10-01", days_to_pay: 0, of_which_recharged: 0 },
    { id: makeSyntheticUuid(970), job_id: confJobId, row_offset: null, slot_index: null, slot_order: 1, amount: 1000, send_date: "2026-10-01", days_to_pay: 0, of_which_recharged: 0 },
    { id: makeSyntheticUuid(971), job_id: confJobId, row_offset: null, slot_index: null, slot_order: 2, amount: 1000, send_date: "2026-10-01", days_to_pay: 0, of_which_recharged: 0 },
    { id: makeSyntheticUuid(972), job_id: confJobId, row_offset: null, slot_index: null, slot_order: 3, amount: 1000, send_date: "2026-11-01", days_to_pay: 0, of_which_recharged: 0 },
  ];

  const confVectors = computeJobVectors({ jobs, invoices, expenses: [], retainerPeriods: [], tenantKeyInfo, tabType: "confirmed" });
  const pipeVectors = computeJobVectors({ jobs, invoices, expenses: [], retainerPeriods: [], tenantKeyInfo, tabType: "pipeline", asOfDate: "2026-10-01" });
  const rollups = computeCalcsRollups({ confirmedVectors: confVectors, pipelineVectors: pipeVectors, tenantKeyInfo, fyCalendar });

  // m=6 is 2026-10, m=7 is 2026-11
  // Decision #1 (Phase 12 Stage 3): all 1:N Pipeline >3 items are included by default across all modes
  assert.equal(rollups[6].pipeline_cash_in, 3500 * 1.2);
  assert.equal(rollups[6].pipeline_output_vat_on_inv_sent, 3500 * 0.2);
  assert.equal(rollups[7].pipeline_cash_in, 16000 * 1.2);
  assert.equal(rollups[7].pipeline_output_vat_on_inv_sent, 16000 * 0.2);
  assert.equal(rollups[6].confirmed_cash_in, 3000 * 1.2);
  assert.equal(rollups[7].confirmed_cash_in, 1000 * 1.2);

  // Explicit opt-out (`allowPipelineOverflow: false`) preserves legacy 3-slot Sheet emulation when requested
  const legacyPipeVectors = computeJobVectors({ jobs, invoices, expenses: [], retainerPeriods: [], tenantKeyInfo, tabType: "pipeline", asOfDate: "2026-10-01", allowPipelineOverflow: false });
  const legacyRollups = computeCalcsRollups({ confirmedVectors: confVectors, pipelineVectors: legacyPipeVectors, tenantKeyInfo, fyCalendar });
  assert.equal(legacyRollups[7].pipeline_cash_in, 0);
  assert.equal(legacyRollups[7].pipeline_output_vat_on_inv_sent, 0);
});

test("S2.6 cross-job peer inv_ref resolves intra-job semantic formulas in the target peer job scope", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });

  // Job A (row 20) references Job B (row 25) inv 1, whose own send_date is `=EOMONTH(@{inv.0.send_date},0)+1`.
  // Job A sits above Job B (forward reference) AND has a completely different inv.0.send_date so scope leakage is unmistakable.
  const jobAId = makeSyntheticUuid(980);
  const jobBId = makeSyntheticUuid(981);
  const invA0Id = makeSyntheticUuid(982);
  const invA1Id = makeSyntheticUuid(983);
  const invB0Id = makeSyntheticUuid(984);
  const invB1Id = makeSyntheticUuid(985);

  const tables = JSON.parse(JSON.stringify(fixture.tables));
  tables.pulse_jobs.push(
    {
      id: jobAId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      sheet_row_num: 20,
      sort_order: 20,
      customer_name: "Peer Scope A",
      job_name: "Forward Referencer",
      job_type: "Project",
      vat_applicable: "Yes",
      revenue: 2000,
      direct_costs: 0,
      custom_formulas: {},
      field_formulas: {},
      semantic_formulas: {},
      raw_scalars: {},
      extra_fields: {},
    },
    {
      id: jobBId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      sheet_row_num: 25,
      sort_order: 25,
      customer_name: "Peer Scope B",
      job_name: "Target Job",
      job_type: "Project",
      vat_applicable: "Yes",
      revenue: 2000,
      direct_costs: 0,
      custom_formulas: {},
      field_formulas: {},
      semantic_formulas: {},
      raw_scalars: {},
      extra_fields: {},
    }
  );

  tables.pulse_job_invoices.push(
    {
      id: invA0Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: jobAId,
      slot_order: 0,
      row_offset: 0,
      slot_index: 0,
      amount: 1000,
      send_date: "1-Feb-27",
      days_to_pay: 30,
      of_which_recharged: 0,
      raw_cells: [1000, "", 46419, 30, "", "", ""],
      custom_formulas: {},
      field_formulas: {},
      semantic_formulas: {},
    },
    {
      id: invA1Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: jobAId,
      slot_order: 1,
      row_offset: 0,
      slot_index: 1,
      amount: 1000,
      send_date: "1-Apr-27", // stale value matching old Job A inv.0 bug -> must re-evaluate to 1-Dec-26!
      days_to_pay: 30,
      of_which_recharged: 0,
      raw_cells: [1000, "", 46478, 30, "", "", ""],
      custom_formulas: {},
      field_formulas: { send_date: "=eomonth(AR25,0)+1" },
      semantic_formulas: { send_date: `=EOMONTH(@{inv_ref.${invB1Id}.send_date},0)+1` },
    },
    {
      id: invB0Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: jobBId,
      slot_order: 0,
      row_offset: 0,
      slot_index: 0,
      amount: 1000,
      send_date: "1-Oct-26",
      days_to_pay: 30,
      of_which_recharged: 0,
      raw_cells: [1000, "", 46296, 30, "", "", ""],
      custom_formulas: {},
      field_formulas: {},
      semantic_formulas: {},
    },
    {
      id: invB1Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: jobBId,
      slot_order: 1,
      row_offset: 0,
      slot_index: 1,
      amount: 1000,
      send_date: "",
      days_to_pay: 30,
      of_which_recharged: 0,
      raw_cells: [1000, "", "", 30, "", "", ""],
      custom_formulas: {},
      field_formulas: {},
      semantic_formulas: { send_date: "=EOMONTH(@{inv.0.send_date},0)+1" },
    }
  );

  const h = makeStrictHarness({ ...fixture, tables }, { withPureEntity: true, clearBlueprints: true });
  await setClientStage2WriteMode(fixture.clientName, "pure_entity");

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  await syncRelationalJobCustomFormulasDirect_(h.supabase, ctx, ["Confirmed"]);

  const updB1 = h.supabase.__getRows("pulse_job_invoices").find((i) => i.id === invB1Id);
  const updA1 = h.supabase.__getRows("pulse_job_invoices").find((i) => i.id === invA1Id);
  assert.equal(updB1.send_date, "1-Nov-26");
  assert.equal(updA1.send_date, "1-Dec-26");
});

test("Cat32: applyTriageSplitInvoiceDirect resolves jobsBundle.jobsByTab, places existing job allocation, promotes pipeline job, and creates new job in pure_entity mode", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const h = makeStrictHarness(fixture, { withPureEntity: true, clearBlueprints: true });
  await setClientStage2WriteMode(fixture.clientName, "pure_entity");

  const confJob = fixture.tables.pulse_jobs.find((j) => j.tab_type === "confirmed");
  const pipeJob = fixture.tables.pulse_jobs.find((j) => j.tab_type === "pipeline");
  assert.ok(confJob?.id && pipeJob?.id);

  const res = await applyTriageSplitInvoiceDirect({
    clientSheetId: fixture.clientSheetId,
    masterSheetId: fixture.masterSheetId,
    clientName: fixture.clientName,
    isSystemAuthorized: true,
    alert: {
      type: "invoice",
      clientName: fixture.clientName,
      summary: {
        invoiceNo: "1234",
        amount: 10437.5,
        sentDate: "15-Dec-26",
        status: "Sent",
        client: "Alpha Ltd",
      },
    },
    option: {
      actionType: "split_invoice",
      splitAllocations: [
        {
          jobUuid: confJob.id,
          jobRow: confJob.sheet_row_num,
          jobName: confJob.job_name,
          amount: 3187.5,
          slotNum: 1,
        },
      ],
      pipelinePromotions: [
        {
          jobUuid: pipeJob.id,
          pipelineRow: pipeJob.sheet_row_num,
          jobName: pipeJob.job_name,
          amount: 5000,
          crmOverride: true,
        },
      ],
      newJobAllocations: [
        {
          jobName: "Storyblok Preview Workflow",
          client: "Alpha Ltd",
          projectCode: "RSC-2698",
          projectType: "Project",
          revenue: 2250,
          directCosts: 0,
          vatYesNo: "Yes",
          startDate: "15-Dec-26",
          endDate: "31-Dec-26",
          amount: 2250,
        },
      ],
    },
  });

  assert.equal(res.handled, true);
  assert.equal(res.success, true, res.error || "Expected split invoice direct write to succeed");
  assert.equal(res.isFullSplit, true);
  assert.equal(res.totalAllocated, 10437.5);
  assert.equal(res.allocationsWritten, 3);
  assert.equal(res.existingJobsPlaced, 1);
  assert.equal(res.pipelineJobsPromoted, 1);
  assert.equal(res.newJobsCreated, 1);
  assert.equal(h.rawSheets.__calls.length, 0);

  const allJobs = h.supabase.__getRows("pulse_jobs");
  const updatedPipeJob = allJobs.find((j) => j.id === pipeJob.id);
  assert.equal(updatedPipeJob?.copied_to_confirmed, "Yes");

  const promotedConfJob = allJobs.find(
    (j) => j.tab_type === "confirmed" && j.id !== confJob.id && j.job_name === pipeJob.job_name
  );
  const createdNewJob = allJobs.find(
    (j) => j.tab_type === "confirmed" && j.job_name === "Storyblok Preview Workflow"
  );
  assert.ok(promotedConfJob?.id, "Promoted pipeline job should exist in confirmed pulse_jobs");
  assert.ok(createdNewJob?.id, "Newly created split job should exist in confirmed pulse_jobs");

  const splitInvs = h.supabase
    .__getRows("pulse_job_invoices")
    .filter((inv) => !inv.is_placeholder && inv.invoice_ref === "1234");
  assert.equal(splitInvs.length, 3);
  assert.equal(splitInvs.find((i) => i.job_id === confJob.id)?.amount, 3187.5);
  assert.equal(splitInvs.find((i) => i.job_id === promotedConfJob.id)?.amount, 5000);
  assert.equal(splitInvs.find((i) => i.job_id === createdNewJob.id)?.amount, 2250);
});
