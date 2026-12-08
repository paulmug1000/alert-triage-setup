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
  checkStage3SchemaStatus,
  invalidateStage3SchemaStatusCache,
  isMissingStage3SchemaError,
  normalizeOutgoingPeriodTransactionEntry,
  parseOutgoingPeriodTransactionsJson,
  serializeOutgoingPeriodTransactionsJson,
} = await import("../../services/stage3SchemaStatus.js");
const {
  recalculateClientPureRelational,
  loadPureRelationalInputs,
  runPureRelationalCalculation,
} = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const {
  parseOutgoingsTabToItems,
  projectOutgoingItemsToGrid,
} = await import("../../services/relationalInputsService.js");
const {
  buildPhase8PlacedJobsList_,
  preloadClientRelationalJobsBundle,
} = await import("../../services/relationalJobsService.js");
const { buildTypedJobReadRecordsFromBundle } = await import("../../services/relationalJobReadService.js");
const {
  isClientSheetBridgeOff,
  allocateSheetRowsAtomic,
  tryAllocateTemplateSheetRow,
} = await import("../../services/relationalWorkspaceCore.js");
const { normalizePlCode_, computeCalcsRollups, computeJobVectors } = await import("../../services/calcEngine/jobVectors.js");
const { computeBudgetModel, computeOutgoingsRollups } = await import("../../services/calcEngine/outgoingsCalc.js");
const { classifyFormulaForPhase8 } = await import("../../services/phase8BridgeLayoutService.js");
const { renderSemanticFormulaToA1 } = await import("../../services/semanticFormulaService.js");
const { planZeroBudgetCategoryWrites_ } = await import("../../services/relationalViewsService.js");
const { isCashCellEditable } = await import("../../utils/helpers.js");
const {
  computeFyCalendar,
  invalidateTenantKeyInfoCache,
} = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");

function clearAllCaches() {
  invalidateStage3SchemaStatusCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientYmLookupsCache();
}

test("Cat41.1: Stage 3 (0040) schema status probe, fallback guards & transaction serialization", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  clearAllCaches();

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      ...f.tables,
      pulse_vat_period_actuals: [
        {
          id: makeSyntheticUuid(4101),
          client_id: f.clientId,
          client_name: f.clientName,
          period_ym: "2025-04",
          cash_vat_actual: 0,
          accrual_vat_actual: 250,
          is_reconciled: true,
        },
      ],
      pulse_outgoing_period_transactions: [
        {
          id: makeSyntheticUuid(4102),
          client_id: f.clientId,
          client_name: f.clientName,
          period_ym: "2025-04",
          txn_index: 0,
          txn_date: "14-Apr-25",
          category: "Software",
          supplier_desc: "CloudCo",
          reference: "INV-01",
          net_amount: 100,
          vat_amount: 20,
          gross_amount: 120,
          paid_date: "14-Apr-25",
          is_unreconciled: false,
        },
      ],
      pulse_cashflow_lines: [
        {
          id: makeSyntheticUuid(4103),
          client_id: f.clientId,
          client_name: f.clientName,
          row_index: 1,
          section: "header",
          line_label: "Cashflow",
          monthly_values: new Array(36).fill(0),
          fy_months_by_index: { fy4: ["2028-04", "2028-05"] },
          raw_row: [],
        },
      ],
    },
    supabaseOptions: { strictSchema: true },
  });

  const okStatus = await checkStage3SchemaStatus({ supabase, bypassCache: true });
  assert.equal(okStatus.periodActualsReady, true);
  assert.equal(okStatus.cashflowHorizonReady, true);
  assert.equal(okStatus.nonOpSectionsReady, true);

  // Switch client instance -> cache invalidates automatically by client reference
  const { supabase: degradedSb } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });
  degradedSb.__failNext({
    table: "pulse_vat_period_actuals",
    op: "select",
    error: new Error('relation "pulse_vat_period_actuals" does not exist (42P01)'),
  });
  const pre0040Status = await checkStage3SchemaStatus({ supabase: degradedSb, bypassCache: false });
  assert.equal(pre0040Status.periodActualsReady, false);
  assert.equal(pre0040Status.nonOpSectionsReady, false);

  // Error classifier & Row 300 JSON compatibility serializer
  assert.equal(isMissingStage3SchemaError({ code: "42P01", message: "relation does not exist" }), true);
  assert.equal(isMissingStage3SchemaError({ code: "42703", message: "column fy_months_by_index does not exist" }), true);
  assert.equal(isMissingStage3SchemaError({ code: "23505", message: "duplicate key value" }), false);

  const parsed = parseOutgoingPeriodTransactionsJson(
    JSON.stringify([
      normalizeOutgoingPeriodTransactionEntry({
        txn_date: "14-Apr-25",
        category: "Software",
        supplier_desc: "CloudCo",
        reference: "INV-01",
        net_amount: 100,
        vat_amount: 20,
        gross_amount: 120,
        paid_date: "14-Apr-25",
        is_unreconciled: false,
      }),
    ])
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].s, "CloudCo");
  assert.equal(parsed[0].n, 100);
  const serialized = serializeOutgoingPeriodTransactionsJson(parsed);
  const roundTrip = JSON.parse(serialized);
  assert.equal(roundTrip[0].s, "CloudCo");
  assert.equal(roundTrip[0].n, 100);
  assert.equal(roundTrip[0].r, "INV-01");
});

test("Cat41.2: Unpinned (sheet_row_num = null) jobs, 1:N explicit Pipeline items & bridge_off zero-RPC creation", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  clearAllCaches();

  const pipeJobId = makeSyntheticUuid(4120);
  const unpinnedJobId = makeSyntheticUuid(4121);
  const invIds = [0, 1, 2, 3].map((i) => makeSyntheticUuid(4130 + i));

  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: {
      ...f.tables,
      pulse_jobs: [
        {
          id: pipeJobId,
          client_id: f.clientId,
          client_name: f.clientName,
          tab_type: "pipeline",
          retainer_series_id: null,
          sheet_row_num: 2,
          sheet_child_row_count: 1,
          sort_order: 1,
          customer_name: "Beta Co",
          job_name: "4-Invoice Pipeline Deal",
          project_code: "P-404",
          date_confirmed: "",
          lead_source: "Direct",
          uneven_split: "",
          job_type: "Project",
          product_line: "PL1",
          start_date: 46023,
          end_date: 46083,
          likelihood_pct: 0.5,
          copied_to_confirmed: "",
          revenue: 4000,
          direct_costs: 0,
          recharged_expenses: 0,
          vat_applicable: "Yes",
          is_job_costing: false,
          raw_scalars: {},
          custom_formulas: {},
          extra_fields: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        },
        {
          id: unpinnedJobId,
          client_id: f.clientId,
          client_name: f.clientName,
          tab_type: "confirmed",
          retainer_series_id: null,
          sheet_row_num: null,
          sheet_child_row_count: 0,
          sort_order: 99,
          customer_name: "Overflow Client",
          job_name: "Unpinned Overflow Job",
          project_code: "C-999",
          date_confirmed: "",
          lead_source: "Direct",
          uneven_split: "",
          job_type: "Project",
          product_line: "PL1",
          start_date: 46023,
          end_date: 46053,
          likelihood_pct: 1,
          copied_to_confirmed: "",
          revenue: 2500,
          direct_costs: 0,
          recharged_expenses: 0,
          vat_applicable: "Yes",
          is_job_costing: false,
          raw_scalars: {},
          custom_formulas: {},
          extra_fields: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        },
      ],
      pulse_job_invoices: [
        ...invIds.map((id, idx) => ({
          id,
          client_id: f.clientId,
          client_name: f.clientName,
          job_id: pipeJobId,
          row_offset: idx < 3 ? 0 : 1,
          slot_index: idx % 3,
          slot_order: idx,
          amount: 1000,
          invoice_ref: `INV-P-${idx + 1}`,
          send_date: 46023 + idx * 10,
          days_to_pay: 30,
          status: "",
          of_which_recharged: 0,
          cost_month: "",
          is_placeholder: false,
          raw_cells: {},
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        })),
        {
          id: makeSyntheticUuid(4140),
          client_id: f.clientId,
          client_name: f.clientName,
          job_id: unpinnedJobId,
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          amount: 2500,
          invoice_ref: "INV-C-1",
          send_date: 46030,
          days_to_pay: 30,
          status: "",
          of_which_recharged: 0,
          cost_month: "",
          is_placeholder: false,
          raw_cells: {},
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        },
      ],
      pulse_job_expenses: [],
    },
    supabaseOptions: { strictSchema: true },
  });
  rawSheets.__failNext({
    method: "*",
    error: new Error("Google Sheets must not be called for relational jobs / bridge-off"),
  });

  // Bridge-off ctx detects bridge-off cleanly for job allocation, while soft template allocator fills free slots first and returns null once range is exhausted
  const offCtx = { clientId: f.clientId, clientName: f.clientName, sheetBridgeMode: "off", supabase };
  assert.equal(isClientSheetBridgeOff(offCtx), true);

  // Bridge-live soft template allocator falls back to null when template capacity exhausted
  supabase.__registerRpc("pulse_allocate_sheet_rows", async ({ p_max_row }) => {
    if (p_max_row <= 200) {
      return { data: null, error: { message: "No free rows remaining" } };
    }
    return { data: 201, error: null };
  });
  const liveCtx = { clientId: f.clientId, clientName: f.clientName, sheetBridgeMode: "live", supabase };
  const allocatedFree = await tryAllocateTemplateSheetRow(liveCtx, "Salaries", 4, 53);
  assert.equal(allocatedFree, 5, "Soft template allocator fills free template slot before overflowing");
  const exhausted = await tryAllocateTemplateSheetRow(liveCtx, "Salaries", 4, 4);
  assert.equal(exhausted, null, "Soft template allocator returns null when capped range is full");

  // Unpinned Confirmed job + 4-invoice Pipeline job both appear cleanly in bundle & job vectors
  const bundle = await preloadClientRelationalJobsBundle({ clientId: f.clientId, clientName: f.clientName });
  const placedConf = buildPhase8PlacedJobsList_({
    jobs: bundle.jobsByTab.Confirmed,
    invoicesByJobId: bundle.invoicesByJobId,
    expensesByJobId: bundle.expensesByJobId,
    retainerPeriodsByJobId: bundle.retainerPeriodsByJobId,
    seriesById: bundle.relLookup?.seriesById,
    bridgeLayoutByEntityKey: bundle.bridgeLayoutByTab?.Confirmed,
  });
  assert.ok(
    placedConf.some((p) => p.job.id === unpinnedJobId && p.job.sheet_row_num === null && Number.isInteger(p.baseRow) && p.baseRow >= 2),
    "Unpinned job retained with sheet_row_num === null and deterministic virtual baseRow"
  );

  const readRecs = buildTypedJobReadRecordsFromBundle(bundle, "Confirmed");
  assert.ok(readRecs.rowRecords.some((r) => r.relJob?.id === unpinnedJobId), "Typed read builder attaches unpinned relJob");

  const calcVec = computeJobVectors({
    jobs: bundle.jobsByTab.Pipeline,
    invoices: bundle.invoicesByJobId.get(pipeJobId) || [],
    expenses: bundle.expensesByJobId.get(pipeJobId) || [],
    tabType: "pipeline",
    asOfDate: 45800,
    allowPipelineOverflow: true,
  });
  const pipeJobVec = calcVec.find((v) => v.jobId === pipeJobId);
  assert.ok(pipeJobVec, "Pipeline job vector produced");
  assert.equal(pipeJobVec.invoiceStreams.length, 4, "All 4 explicit non-placeholder Pipeline invoices stream 1:N");
});

test("Cat41.3: Normalized VAT actuals, Row 300 transactions, Non-Op lines & multi-year cashflow", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  clearAllCaches();

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      ...f.tables,
      pulse_outgoing_items: [
        ...f.tables.pulse_outgoing_items.filter((i) => Number(i.sheet_row_num) < 260),
        {
          id: makeSyntheticUuid(4150),
          client_id: f.clientId,
          client_name: f.clientName,
          section: "non_op_income",
          sort_order: 262,
          sheet_row_num: 262,
          name: "R&D Grant",
          vat_applicable: "No",
          invoice_timing: "Curr",
          payment_timing: "Curr",
          delivery_pct: 0,
          is_hidden: false,
          is_system_row: false,
          monthly_amounts: {},
          monthly_ym_amounts: { "2025-04": 500 },
          fy_totals: {},
          raw_scalars: {},
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        },
        {
          id: makeSyntheticUuid(4151),
          client_id: f.clientId,
          client_name: f.clientName,
          section: "non_op_expense",
          sort_order: 282,
          sheet_row_num: 282,
          name: "Loan Interest",
          vat_applicable: "No",
          invoice_timing: "Curr",
          payment_timing: "Curr",
          delivery_pct: 0,
          is_hidden: false,
          is_system_row: false,
          monthly_amounts: {},
          monthly_ym_amounts: { "2025-04": 150 },
          fy_totals: {},
          raw_scalars: {},
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        },
      ],
      pulse_vat_period_actuals: [
        {
          id: makeSyntheticUuid(4152),
          client_id: f.clientId,
          client_name: f.clientName,
          period_ym: "2025-04",
          cash_vat_actual: 0,
          accrual_vat_actual: 420,
          is_reconciled: true,
        },
      ],
      pulse_outgoing_period_transactions: [
        {
          id: makeSyntheticUuid(4153),
          client_id: f.clientId,
          client_name: f.clientName,
          period_ym: "2025-04",
          txn_index: 0,
          txn_date: "01-Apr-25",
          category: "Rent",
          supplier_desc: "Landlord",
          reference: "RENT",
          net_amount: 1000,
          vat_amount: 0,
          gross_amount: 1000,
          paid_date: "01-Apr-25",
          is_unreconciled: false,
        },
      ],
    },
    supabaseOptions: { strictSchema: true },
  });

  const fyCalendar = computeFyCalendar("2025-04-01");

  // 1) Non-Op lines survive Outgoings rollup cleanly
  const outgoingsResult = computeOutgoingsRollups({
    outgoingsExtraMeta: {
      nonOpIncomeByMonth: [500, ...new Array(35).fill(0)],
      nonOpExpenseByMonth: [150, ...new Array(35).fill(0)],
    },
    fyCalendar,
  });
  assert.equal(outgoingsResult.R273[0], 500);
  assert.equal(outgoingsResult.R293[0], 150);

  // parseOutgoingsTabToItems skips blank template defaults in Non-Op band & parses populated rows (when includeNonOp=true)
  const grid = Array.from({ length: 306 }, () => new Array(50).fill(""));
  grid[0][7] = "Apr 25";
  grid[261] = ["R&D Grant", "No", "Curr", "Curr", "-", "", "", 500];
  grid[262] = ["", "No", "Curr", "Curr", "-"]; // blank template slot -> skipped
  grid[281] = ["Loan Interest", "No", "Curr", "Curr", "-", "", "", 150];
  const parsedNonOp = parseOutgoingsTabToItems({
    clientId: f.clientId,
    clientName: f.clientName,
    valuesGrid: grid,
    includeNonOp: true,
  });
  const nonOpInc = parsedNonOp.filter((r) => r.section === "non_op_income");
  const nonOpExp = parsedNonOp.filter((r) => r.section === "non_op_expense");
  assert.equal(nonOpInc.length, 1);
  assert.equal(nonOpInc[0].name, "R&D Grant");
  assert.equal(nonOpExp.length, 1);
  assert.equal(nonOpExp[0].name, "Loan Interest");

  const baseValuesGrid = Array.from({ length: 306 }, () => new Array(50).fill(""));
  baseValuesGrid[0][7] = "Apr 25";
  const reprojected = projectOutgoingItemsToGrid({
    items: parsedNonOp,
    baseValuesGrid,
  });
  assert.equal(reprojected.valuesGrid[261][0], "R&D Grant");
  assert.equal(reprojected.valuesGrid[261][7], 500);
  assert.equal(reprojected.valuesGrid[281][0], "Loan Interest");
  assert.equal(reprojected.valuesGrid[281][7], 150);

  // 2) Full pure-relational engine loads normalized VAT actuals (preserving 0!) & Row 300 txns
  const inputs = await loadPureRelationalInputs(supabase, f.clientId);
  assert.equal(inputs.vatPeriodActuals.length, 1, "Loaded normalized pulse_vat_period_actuals");
  assert.equal(inputs.vatPeriodActuals[0].cash_vat_actual, 0, "Zero cash_vat_actual preserved rather than coerced to null");
  assert.equal(inputs.vatPeriodActuals[0].accrual_vat_actual, 420);
  assert.equal(inputs.outgoingPeriodTransactions.length, 1, "Loaded normalized outgoing period txns");

  const calcRes = await recalculateClientPureRelational({
    clientId: f.clientId,
    clientName: f.clientName,
    persist: true,
  });
  assert.equal(calcRes.ok, true);
  assert.equal(calcRes.result.outgoingsResult.R304[0], 0);
  assert.equal(calcRes.result.outgoingsResult.R305[0], 420);
  assert.equal(calcRes.result.outgoingsResult.R273[0], 500);
  assert.equal(calcRes.result.outgoingsResult.R293[0], 150);

  // Stage 3 strips redundant _outgoingsRollups / _salariesRollups / _budgetRollups duplicates from reconciled_rollups
  const nbRow = supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(nbRow.reconciled_rollups?._outgoingsRollups, undefined);
  assert.equal(nbRow.reconciled_rollups?._salariesRollups, undefined);
  assert.equal(nbRow.reconciled_rollups?._budgetRollups, undefined);

  assert.equal(isCashCellEditable(14, 60), true, "Multi-year cash editing permitted beyond 3-FY col 43 up to col 240");
  assert.equal(isCashCellEditable(14, 240), true);
  assert.equal(isCashCellEditable(14, 241), false);
});

test("Cat41.4: Uncapped Employees (>50), Expenses (>99) & Zero-Budget items (>250)", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  clearAllCaches();

  const employees = Array.from({ length: 55 }, (_, i) => ({
    id: makeSyntheticUuid(4200 + i),
    client_id: f.clientId,
    client_name: f.clientName,
    sort_order: i + 1,
    sheet_row_num: i < 50 ? i + 4 : null,
    employee_name: `Emp ${i + 1}`,
    role_title: "Engineer",
    fte_salary: 60000,
    fte: 1,
    start_date: "1-Apr-2025",
    end_date: "",
    delivery_pct: 1,
    student_loan_plan: "None",
    pension_pct: "3%",
    monthly_overrides: {},
    monthly_ym_overrides: {},
    monthly_forecasts: {},
    monthly_ym_forecasts: {},
    monthly_effective: {},
    monthly_ym_effective: {},
    raw_scalars: {},
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  }));

  const expenses = Array.from({ length: 105 }, (_, i) => ({
    id: makeSyntheticUuid(4300 + i),
    client_id: f.clientId,
    client_name: f.clientName,
    section: "expense",
    sort_order: i + 1,
    sheet_row_num: i < 99 ? i + 125 : null,
    name: `Overhead ${i + 1}`,
    vat_applicable: "Yes",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 0,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: {},
    monthly_ym_amounts: { "2025-04": 100 },
    fy_totals: {},
    raw_scalars: {},
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  }));

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      ...f.tables,
      pulse_employees: employees,
      pulse_outgoing_items: expenses,
    },
    supabaseOptions: { strictSchema: true },
  });

  const inputs = await loadPureRelationalInputs(supabase, f.clientId);
  assert.equal(inputs.employees.length, 55, "All 55 employees loaded (exceeding legacy 50-row sheet cap)");
  assert.equal(
    inputs.outgoingItems.filter((x) => x.section === "expense").length,
    105,
    "All 105 expenses loaded (exceeding legacy 99-row sheet cap)"
  );

  const calcResult = runPureRelationalCalculation(inputs);
  assert.equal(calcResult.outgoingsResult.R228[0] >= 10500, true, "All 105 expenses sum through overheads");

  // Zero-budget overflow planning assigns sort_order without exceeding sheet row bounds
  const existingBudget = Array.from({ length: 101 }, (_, idx) => ({
    id: makeSyntheticUuid(4500 + idx),
    name: `Cat ${idx + 1}`,
    section: "expense",
    sheet_row_num: 150 + idx,
    sort_order: 150 + idx,
    monthly_ym_values: { "2025-04": 100 },
  }));
  const planned = planZeroBudgetCategoryWrites_({
    existingRows: existingBudget,
    categories: ["New Overflow Overhead"],
    ymToCol: new Map([["2025-04", 6]]),
  });
  assert.equal(planned.ops.length, 1);
  assert.equal(planned.ops[0].mode, "insert");
  assert.equal(planned.ops[0].sheetRow, null);
  assert.ok(planned.ops[0].sortOrder > 250);
  assert.equal(planned.ops[0].category, "New Overflow Overhead");

  // computeBudgetModel computes total salaries & salaryItemMonthlyById cleanly for overflow employees (sheet_row_num = null)
  const fyCalendar = computeFyCalendar("2025-04-01");
  const budgetRes = computeBudgetModel({
    budgetItems: [
      {
        id: employees[54].id,
        sheet_row_num: null,
        section: "salary",
        name: employees[54].employee_name,
        equiv_salary: 60000,
        delivery_pct: 1,
        monthly_ym_values: { "2025-04": 5000 },
      },
    ],
    fyCalendar,
  });
  assert.equal(budgetRes.salaryItemMonthlyById.get(employees[54].id)?.[0], 5000);
  assert.ok(budgetRes.rows.R113[0] >= 5000, "Overflow 55th employee contributes to budget delivery CoS");
});

test("Cat41.5: Product lines PL1..PL15 & @{...} semantic formulas classify, evaluate, and render A1", () => {
  const fyCalendar = computeFyCalendar("2025-04-01");

  // 1) Product lines PL1..PL15 normalize & roll up beyond PL1..PL4
  assert.equal(normalizePlCode_(""), "PL1");
  assert.equal(normalizePlCode_("PL1"), "PL1");
  assert.equal(normalizePlCode_("PL10 - Advisory"), "PL10");
  assert.equal(normalizePlCode_("PL12"), "PL12");
  assert.equal(normalizePlCode_("PL15"), "PL15");

  const pl12Vec = computeJobVectors({
    jobs: [
      {
        id: makeSyntheticUuid(4601),
        tab_type: "confirmed",
        job_type: "Project",
        customer_name: "Client PL12",
        job_name: "Advisory PL12",
        product_line: "PL12",
        start_date: 45748,
        end_date: 45777,
        revenue: 12000,
        direct_costs: 0,
        vat_applicable: "Yes",
      },
    ],
    invoices: [
      {
        id: makeSyntheticUuid(4602),
        job_id: makeSyntheticUuid(4601),
        is_placeholder: false,
        amount: 12000,
        send_date: 45750,
        days_to_pay: 30,
      },
    ],
    expenses: [],
    tabType: "confirmed",
    asOfDate: 45750,
  });
  const rollups = computeCalcsRollups({
    confirmedVectors: pl12Vec,
    pipelineVectors: [],
    tenantKeyInfo: { uneven_split: "Yes" },
    fyCalendar,
  });
  assert.equal(rollups[0].plBreakdowns.confirmed.PL12.totalRevenue, 12000, "PL12 revenue aggregated in computeCalcsRollups");

  // 2) Semantic formula classification preserves @{...} cleanly instead of stripping it
  const itemAId = makeSyntheticUuid(4701);
  const itemBId = makeSyntheticUuid(4702);
  const semRaw = `=@{outgoings.item.${itemAId}:2025-04}*1.1`;
  const classified = classifyFormulaForPhase8(semRaw);
  assert.equal(classified, "semantic");

  // 3) Outgoings semantic evaluator resolves self:<ym> and outgoings.item.<uuid>:<ym>
  const outRes = computeOutgoingsRollups({
    outgoingItems: [
      {
        id: itemAId,
        section: "expense",
        name: "Base Fee",
        vat_applicable: "No",
        delivery_pct: 0,
        monthly_ym_amounts: { "2025-04": 1000, "2025-05": 1500 },
        field_formulas: {},
      },
      {
        id: itemBId,
        section: "expense",
        name: "Uplift Fee",
        vat_applicable: "No",
        delivery_pct: 0,
        monthly_ym_amounts: {},
        field_formulas: {
          "2025-04": `=@{outgoings.item.${itemAId}:2025-04}*0.2`,
          "2025-05": "=@{self:2025-04}+50",
        },
      },
    ],
    tenantKeyInfo: { use_gross_profit_method: "Yes" },
    fyCalendar,
  });
  assert.equal(outRes.R228[0], 1200);
  assert.equal(outRes.R228[1], 1750);

  // 4) Semantic formula renderer projects @{outgoings.item.<uuid>:<ym>} -> Outgoings A1 coord for Bridge
  const rendered = renderSemanticFormulaToA1(
    `=@{outgoings.item.${itemAId}:2025-04}*0.2`,
    {
      contextTab: "Outgoings",
      fyCalendar,
      entityRowByUuid: new Map([[itemAId, 120]]),
    }
  );
  assert.equal(rendered.ok, true);
  assert.equal(rendered.a1Formula, "=G120*0.2");
});
