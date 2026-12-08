import "./helpers/offline-harness.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const {
  recalculateClientPureRelational,
  computeClientCalendarBucket,
} = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const {
  loadClientContinuousMetricSeries,
  buildPortalHomeAndPerformanceFromSeries,
  buildPortalCashPayloadFromSeries,
  buildPortalBudgetPayloadFromSeries,
  extendPortalKeyDataFromSeries,
  invalidateClientMetricSeriesCache,
} = await import("../../services/metricSeriesService.js");
const { checkStage5SchemaStatus } = await import("../../services/stage5SchemaStatus.js");
const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { buildDeepDiveData, buildExpenseCategoryDeepDiveData } = await import("../../services/deepDiveHelper.js");

const appRoot = path.resolve(process.cwd());

test("Cat43.1: Continuous multi-year persistence populates pulse_metric_series, pulse_job_period_recognitions (parity + prune), and pulse_calc_dag_states", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const extraConfId = makeSyntheticUuid("job", 9901);
  fixture.tables.pulse_jobs.push({
    id: extraConfId,
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    tab_type: "confirmed",
    retainer_series_id: null,
    sort_order: 12,
    sheet_row_num: 12,
    sheet_child_row_count: 0,
    customer_name: "Enterprise Client",
    job_name: "Long Horizon Job",
    project_code: "J-STAGE5-LONG",
    date_confirmed: "2028-03-15",
    lead_source: "Direct",
    uneven_split: "",
    revenue: 72000,
    direct_costs: 12000,
    recharged_expenses: 0,
    vat_applicable: "Yes",
    job_type: "Project",
    product_line: "PL1 - Strategy",
    start_date: "2028-04-01",
    end_date: "2029-09-30",
    likelihood_pct: 1,
    copied_to_confirmed: "No",
    is_job_costing: false,
    raw_scalars: {},
    custom_formulas: {},
    extra_fields: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });

  const res = await recalculateClientPureRelational({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    persist: true,
    rollingHorizon: true,
    fyCount: 6,
  });
  assert.equal(res.ok, true);
  assert.equal(res.persisted, true);
  assert.ok(res.counts.metricSeriesUpserted > 0, "pulse_metric_series rows should be persisted");
  assert.ok(res.counts.jobRecognitionsUpserted > 0, "pulse_job_period_recognitions rows should be persisted");
  assert.equal(res.counts.dagStateUpdated, true);

  const seriesRows = harness.supabase.__tables.get("pulse_metric_series") || [];
  const scopes = new Set(seriesRows.map((r) => r.statement_scope));
  for (const s of ["performance", "dashboard", "gp_by_pl", "vat", "cashflow", "budget", "nb_to_find", "year0", "calcs"]) {
    assert.ok(scopes.has(s), `Missing continuous series scope: ${s}`);
  }
  const dashPeriods = new Set(seriesRows.filter((r) => r.statement_scope === "dashboard" && !r.period_ym.startsWith("FY:")).map((r) => r.period_ym));
  assert.equal(dashPeriods.size, 72, "Dashboard should persist 6 FYs = 72 monthly periods");
  const fyTotalPeriods = new Set(seriesRows.filter((r) => r.statement_scope === "dashboard" && r.period_ym.startsWith("FY:")).map((r) => r.period_ym));
  assert.equal(fyTotalPeriods.size, 6, "Dashboard should persist 6 FY total periods");

  // Verify job_period_recognitions monthly sums match calcsRollups within 1e-6
  const recRows = harness.supabase.__tables.get("pulse_job_period_recognitions") || [];
  const byYm = new Map();
  for (const r of recRows) {
    const acc = byYm.get(r.period_ym) || { confRev: 0, confInc: 0, confDc: 0, pipeRev: 0, confCash: 0, rech: 0 };
    if (r.tab_type === "confirmed") {
      acc.confRev += Number(r.recognised_revenue || 0);
      acc.confInc += Number(r.recognised_net_income || 0);
      acc.confDc += Number(r.recognised_direct_cost || 0);
      acc.confCash += Number(r.invoiced_cash || 0);
      acc.rech += Number(r.recharged_amount || 0);
    } else if (r.tab_type === "pipeline") {
      acc.pipeRev += Number(r.recognised_revenue || 0);
    }
    byYm.set(r.period_ym, acc);
  }
  for (let m = 0; m < res.result.calcsRollups.length; m++) {
    const cr = res.result.calcsRollups[m];
    const agg = byYm.get(cr.ym) || { confRev: 0, confInc: 0, confDc: 0, pipeRev: 0, confCash: 0, rech: 0 };
    assert.ok(Math.abs(agg.confRev - cr.confirmed_revenue) < 1e-6, `Confirmed revenue mismatch at ${cr.ym}`);
    assert.ok(Math.abs(agg.confInc - cr.confirmed_net_income) < 1e-6, `Confirmed net income mismatch at ${cr.ym}`);
    assert.ok(Math.abs(agg.confDc - cr.confirmed_direct_costs) < 1e-6, `Confirmed direct costs mismatch at ${cr.ym}`);
    assert.ok(Math.abs(agg.pipeRev - cr.pipeline_revenue) < 1e-6, `Pipeline revenue mismatch at ${cr.ym}`);
    assert.ok(Math.abs(agg.confCash - cr.confirmed_cash_in) < 1e-6, `Confirmed cash-in mismatch at ${cr.ym}`);
    assert.ok(Math.abs(agg.rech - (res.result.recoveryRow226ByMonth[m] || 0)) < 1e-6, `Recharged mismatch at ${cr.ym}`);
  }

  // Delete the extra job and verify stale pulse_job_period_recognitions rows are pruned
  assert.ok(recRows.some((r) => r.job_id === extraConfId), "Extra job recognition must exist before deletion");
  harness.supabase.__tables.set(
    "pulse_jobs",
    (harness.supabase.__tables.get("pulse_jobs") || []).filter((j) => j.id !== extraConfId)
  );
  const resAfterDel = await recalculateClientPureRelational({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    persist: true,
    rollingHorizon: true,
    fyCount: 6,
  });
  assert.ok(resAfterDel.counts.jobRecognitionsDeleted > 0, "Stale job recognition rows should be deleted");
  assert.equal(
    (harness.supabase.__tables.get("pulse_job_period_recognitions") || []).some((r) => r.job_id === extraConfId),
    false,
    "Deleted job recognitions must not remain in pulse_job_period_recognitions"
  );
});

test("Cat43.2: Unlimited GP-by-Product-Line (PL1..PL10) with custom PL5 allocations while preserving PL1..PL4 Bridge rows", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  fixture.tables.tenant_key_info[0].product_lines = Array.from({ length: 10 }, (_, i) => `Practice Line ${i + 1}`);
  const pl5JobId = makeSyntheticUuid("job", 9905);
  const pl9JobId = makeSyntheticUuid("job", 9909);
  fixture.tables.pulse_jobs.push(
    {
      id: pl5JobId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      retainer_series_id: null,
      sort_order: 14,
      sheet_row_num: 14,
      sheet_child_row_count: 0,
      customer_name: "Client Five",
      job_name: "Advisory Line 5",
      project_code: "J-PL5",
      date_confirmed: "2026-05-01",
      lead_source: "Direct",
      uneven_split: "",
      revenue: 30000,
      direct_costs: 3000,
      recharged_expenses: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      product_line: "PL5 - Practice Line 5",
      start_date: "2026-06-01",
      end_date: "2026-08-31",
      likelihood_pct: 1,
      copied_to_confirmed: "No",
      is_job_costing: false,
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: pl9JobId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      retainer_series_id: null,
      sort_order: 15,
      sheet_row_num: 15,
      sheet_child_row_count: 0,
      customer_name: "Client Nine",
      job_name: "Advisory Line 9",
      project_code: "J-PL9",
      date_confirmed: "2026-06-01",
      lead_source: "Direct",
      uneven_split: "",
      revenue: 15000,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      product_line: "PL9 - Practice Line 9",
      start_date: "2026-07-01",
      end_date: "2026-07-31",
      likelihood_pct: 1,
      copied_to_confirmed: "No",
      is_job_costing: false,
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );

  // Seed full canonical gp_by_pl skeleton rows (by omitting the 1-row stub) and custom cost allocation on PL5
  fixture.tables.pulse_financial_statements = fixture.tables.pulse_financial_statements.filter(
    (r) => r.statement_type !== "gp_by_pl"
  );
  fixture.tables.pulse_calc_dag_states.push({
    id: makeSyntheticUuid("dag", 1),
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    scenario_id: "base",
    fy_start_date: "2025-04-01",
    fy_count: 6,
    reconciled_through_ym: "",
    pipeline_date_bucket: "STATIC",
    horizon_fy_idx: 0,
    statement_inputs: {
      gpAllocByPlAndYm: {
        PL5: {
          sal: { "2026-06": 0.25 },
          exp: { "2026-06": 0.1 },
        },
      },
    },
    domain_vectors: {},
    computed_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });

  const res = await recalculateClientPureRelational({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    persist: true,
    rollingHorizon: true,
    fyCount: 6,
  });

  assert.ok(res.result.gpByPlResult.byProductLine.productLines.length >= 10);
  assert.ok(res.result.gpByPlResult.byProductLine.metricsByPl.PL5);
  assert.ok(res.result.gpByPlResult.byProductLine.metricsByPl.PL9);

  // Check PL5 June 2026 revenue (10000) and custom salary alloc (0.25) persisted in pulse_metric_series
  const gpSeriesRows = harness.supabase.__tables.get("pulse_metric_series") || [];
  const pl5RevRow = gpSeriesRows.find(
    (r) => r.statement_scope === "gp_by_pl" && r.product_line_key === "PL5" && r.metric_key === "gp_pl:total_sales" && r.period_ym === "2026-06"
  );
  const pl5SalAllocRow = gpSeriesRows.find(
    (r) => r.statement_scope === "gp_by_pl" && r.product_line_key === "PL5" && r.metric_key === "gp_pl:sal_alloc" && r.period_ym === "2026-06"
  );
  const pl9RevRow = gpSeriesRows.find(
    (r) => r.statement_scope === "gp_by_pl" && r.product_line_key === "PL9" && r.metric_key === "gp_pl:total_sales" && r.period_ym === "2026-07"
  );
  assert.ok(pl5RevRow && Math.abs(Number(pl5RevRow.numeric_value) - 10000) < 0.01);
  assert.ok(pl5SalAllocRow && Math.abs(Number(pl5SalAllocRow.numeric_value) - 0.25) < 1e-6);
  assert.ok(pl9RevRow && Math.abs(Number(pl9RevRow.numeric_value) - 15000) < 0.01);

  // Check PL1..PL4 Bridge rows intact on pulse_financial_statements
  const gpStmtSalesPl1 = (harness.supabase.__tables.get("pulse_financial_statements") || []).find(
    (r) => r.statement_type === "gp_by_pl" && Number(r.row_index) === 73
  );
  assert.ok(gpStmtSalesPl1, "PL1..PL4 Bridge rows must stay intact in pulse_financial_statements");

  // Portal Performance exposes unlimited PL1..PL10+ breakdown
  const series = await loadClientContinuousMetricSeries({ clientId: fixture.clientId, clientName: fixture.clientName });
  const { performanceData } = buildPortalHomeAndPerformanceFromSeries({ series });
  assert.ok(performanceData.gpByProductLine.productLines.length >= 10);
  assert.ok(performanceData.gpByProductLine.metricsByPl.PL5);
  assert.ok(performanceData.gpByProductLine.metricsByPl.PL9);
});

test("Cat43.3: Incremental sub-DAG skips upstream queries with 0.000000 penny drift & honours fresh Performance/VAT edits", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  if (!fixture.tables.pulse_financial_statements.some((r) => r.statement_type === "performance" && Number(r.row_index) === 2)) {
    fixture.tables.pulse_financial_statements.push({
      id: makeSyntheticUuid("stmt", 2002),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      statement_type: "performance",
      row_index: 2,
      section: "header",
      line_label: "Forecast / Actual",
      fy1_months: new Array(12).fill("Forecast"),
      fy1_total: null,
      fy2_months: new Array(12).fill("Forecast"),
      fy2_total: null,
      fy3_months: new Array(12).fill("Forecast"),
      fy3_total: null,
      raw_row: ["Forecast / Actual", "", "", "", "", "", ...new Array(12).fill("Forecast")],
    });
  }
  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });

  // Initial full persisted compute (populates domain_vectors + pulse_metric_series + pulse_calc_dag_states)
  const baseline = await recalculateClientPureRelational({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    persist: true,
    rollingHorizon: true,
    fyCount: 6,
  });
  assert.equal(baseline.persisted, true);

  // Track SQL operations during narrow ['cash'] pass
  const trackedTables = [];
  const origFrom = harness.supabase.from.bind(harness.supabase);
  harness.supabase.from = (table) => {
    const builder = origFrom(table);
    const wrapMethod = (mName) => {
      if (typeof builder[mName] !== "function") return;
      const orig = builder[mName].bind(builder);
      builder[mName] = (...args) => {
        trackedTables.push({ table, op: mName });
        return orig(...args);
      };
    };
    ["select", "update", "upsert", "delete", "insert"].forEach(wrapMethod);
    return builder;
  };

  // Mutate cash adjustment in Year 2 and run narrow ['cash']
  const adjRow = (harness.supabase.__tables.get("pulse_cash_adjustments") || [])[0];
  if (adjRow) adjRow.numeric_value = (Number(adjRow.numeric_value) || 0) + 2500;
  const cashIncremental = await recalculateClientPureRelational({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    persist: true,
    dirtyDomains: ["cash"],
  });
  assert.equal(cashIncremental.result.hydratedFromDag, true);
  assert.equal(trackedTables.filter((x) => x.table === "pulse_jobs").length, 0, "['cash'] must NOT query pulse_jobs");
  assert.equal(trackedTables.filter((x) => x.table === "pulse_employees").length, 0, "['cash'] must NOT query pulse_employees");
  assert.equal(
    trackedTables.filter((x) => x.table === "pulse_nb_to_find" && (x.op === "update" || x.op === "upsert")).length,
    0,
    "['cash'] must NOT write pulse_nb_to_find"
  );

  // Compare against full dirtyDomains: null recompute -> 0.000000 drift
  const fullAfterCash = await recalculateClientPureRelational({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    persist: false,
    rollingHorizon: true,
    fyCount: 6,
    dirtyDomains: null,
  });
  for (let m = 0; m < fullAfterCash.result.cashResult.rows.R34.length; m++) {
    const a = Number(cashIncremental.result.cashResult.rows.R34[m] || 0);
    const b = Number(fullAfterCash.result.cashResult.rows.R34[m] || 0);
    assert.ok(Math.abs(a - b) < 1e-6, `Cash closing drift at month ${m}: ${a} vs ${b}`);
  }

  // Test fresh Performance edit precedence (Row 2 'Actual' overriding prior statement_inputs 'Forecast')
  const r2Perf = (harness.supabase.__tables.get("pulse_financial_statements") || []).find(
    (r) => r.statement_type === "performance" && Number(r.row_index) === 2
  );
  assert.ok(r2Perf);
  r2Perf.fy1_months[0] = "Actual";
  r2Perf.raw_row[6] = "Actual";
  if (r2Perf.fy_months_by_index?.["0"]) r2Perf.fy_months_by_index["0"][0] = "Actual";

  const perfRes = await recalculateClientPureRelational({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    persist: true,
    dirtyDomains: ["performance"],
  });
  assert.equal(
    perfRes.result.performanceResult.rows.R2[0],
    "Actual",
    "Fresh Performance Row 2 edit in pulse_financial_statements must override prior dag statement_inputs"
  );

  // Test ['year0'] skips pulse_jobs / pulse_employees / pulse_outgoing_items
  trackedTables.length = 0;
  const year0Res = await recalculateClientPureRelational({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    persist: true,
    dirtyDomains: ["year0"],
  });
  assert.equal(year0Res.result.hydratedFromDag, true);
  assert.equal(trackedTables.filter((x) => x.table === "pulse_jobs").length, 0);
  assert.equal(trackedTables.filter((x) => x.table === "pulse_outgoing_items").length, 0);
});

test("Cat43.4: computeClientCalendarBucket buckets rollover risk & portalHorizonAdapter.js is deleted", () => {
  assert.equal(
    fs.existsSync(path.join(appRoot, "services", "portalHorizonAdapter.js")),
    false,
    "services/portalHorizonAdapter.js must be deleted"
  );

  const bStatic = computeClientCalendarBucket({
    tenantKeyInfo: { fy_start_date: "2026-04-01" },
    jobs: [],
    now: new Date("2026-06-10T12:00:00Z"),
  });
  assert.equal(bStatic.hasPastEligiblePipelineJob, false);
  assert.equal(bStatic.pipelineDateBucket, "STATIC");

  const bMonthly = computeClientCalendarBucket({
    tenantKeyInfo: { fy_start_date: "2026-04-01", date_adjustment_rules: { moveCrmDatesIfPast: "Yes" } },
    jobs: [{ tab_type: "pipeline", copied_to_confirmed: "No", likelihood_pct: 0.5, start_date: "2026-05-01" }],
    now: new Date("2026-06-10T12:00:00Z"),
  });
  assert.equal(bMonthly.hasPastEligiblePipelineJob, true);
  assert.equal(bMonthly.pipelineDateBucket, "2026-06");

  const bEarly = computeClientCalendarBucket({
    tenantKeyInfo: { fy_start_date: "2026-04-01", date_adjustment_rules: { moveCrmDatesIfPast: "Yes - curr if before 20th" } },
    jobs: [{ tab_type: "pipeline", copied_to_confirmed: "No", likelihood_pct: 0.5, start_date: "2026-05-01" }],
    now: new Date("2026-06-10T12:00:00Z"),
  });
  const bLate = computeClientCalendarBucket({
    tenantKeyInfo: { fy_start_date: "2026-04-01", date_adjustment_rules: { moveCrmDatesIfPast: "Yes - curr if before 20th" } },
    jobs: [{ tab_type: "pipeline", copied_to_confirmed: "No", likelihood_pct: 0.5, start_date: "2026-05-01" }],
    now: new Date("2026-06-22T12:00:00Z"),
  });
  assert.equal(bEarly.pipelineDateBucket, "2026-06:01-19");
  assert.equal(bLate.pipelineDateBucket, "2026-06:20+");
});

test("Cat43.5: metricSeriesService serves from SQL with 0 calc recomputes and falls back cleanly pre-0042", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });

  await recalculateClientPureRelational({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    persist: true,
    rollingHorizon: true,
    fyCount: 6,
  });

  invalidateClientMetricSeriesCache(fixture.clientId);
  const queries = [];
  const origFrom = harness.supabase.from.bind(harness.supabase);
  harness.supabase.from = (table) => {
    queries.push(table);
    return origFrom(table);
  };

  const sqlSeries = await loadClientContinuousMetricSeries(
    { clientId: fixture.clientId, clientName: fixture.clientName },
    { includeInputs: false, bypassCache: true }
  );
  assert.equal(sqlSeries.source, "sql");
  assert.equal(queries.includes("pulse_jobs"), false, "SQL read must execute 0 pulse_jobs queries");
  assert.equal(queries.includes("pulse_employees"), false, "SQL read must execute 0 pulse_employees queries");

  const { payload, performanceData } = buildPortalHomeAndPerformanceFromSeries({ series: sqlSeries });
  const cashPayload = buildPortalCashPayloadFromSeries({ series: sqlSeries });
  const budPayload = buildPortalBudgetPayloadFromSeries({ series: sqlSeries });
  const kdExtended = extendPortalKeyDataFromSeries(sqlSeries, {
    currencySymbol: "£",
    thousandsSeparator: ",",
    outgoings: { headers: {}, fyLabels: {}, contractors: [], dividends: [], expenses: [] },
    outgoingsMeta: {},
    nbtofind: {},
  });

  assert.equal(payload.fyCount, 6);
  assert.equal(performanceData.years.length, 7);
  assert.equal(cashPayload.allMonths.length, 72);
  assert.equal(budPayload.years.length, 6);
  assert.equal(kdExtended.horizon.fyCount, 6);

  // Pre-0042 schema fallback test (simulate missing 0042 tables -> schema probe returns false -> fallback computes cleanly)
  const missingTblErr = (t) => ({ message: `relation "${t}" does not exist`, code: "42P01" });
  harness.supabase.__failNext({ table: "pulse_metric_series", op: "select", remaining: 2, error: missingTblErr("pulse_metric_series") });
  harness.supabase.__failNext({ table: "pulse_job_period_recognitions", op: "select", remaining: 2, error: missingTblErr("pulse_job_period_recognitions") });
  harness.supabase.__failNext({ table: "pulse_calc_dag_states", op: "select", remaining: 2, error: missingTblErr("pulse_calc_dag_states") });
  globalThis.__pulseInvalidateStage5SchemaStatus?.();
  invalidateClientMetricSeriesCache(fixture.clientId);

  const st5Pre = await checkStage5SchemaStatus({ supabase: harness.supabase });
  assert.equal(st5Pre.stage5Ready, false);
  const computedSeries = await loadClientContinuousMetricSeries(
    { clientId: fixture.clientId, clientName: fixture.clientName },
    { bypassCache: true }
  );
  harness.supabase.__clearFailures();
  assert.equal(computedSeries.source, "computed");
  assert.equal(computedSeries.fyCount, 6);
});

test("Cat43.6: extendPortalKeyDataFromSeries emits canonical compact {d,c,s,r,n,v,g,p,u} transactions consumed by deep-dive popovers", () => {
  const fyCalendar = computeFyCalendar("2025-04-01", { fyCount: 3 });
  const series = {
    fyCount: 3,
    fyStartIso: "2025-04-01",
    bridgeOffsetYears: 0,
    fyCalendar,
    outgoingsResult: {},
    salariesResult: {},
    nbToFindResult: {},
    tenantKeyInfo: { currency_symbol: "£", thousands_separator: "," },
    inputs: {
      outgoingItems: [],
      vatPeriodActuals: [{ period_ym: "2026-04", is_reconciled: true }],
      outgoingPeriodTransactions: [
        {
          period_ym: "2026-04",
          txn_index: 0,
          txn_date: "08-Apr-26",
          category: "IT Software and Information",
          supplier_desc: "Cobry LTD",
          reference: "INV-14910",
          net_amount: 56,
          vat_amount: 11.2,
          gross_amount: 67.2,
          paid_date: "17-Apr-26",
          is_unreconciled: false,
        },
        {
          period_ym: "2026-04",
          txn_index: 1,
          txn_date: "12-Apr-26",
          category: "Travel and Subsistence (on jobs only)",
          supplier_desc: "Trainline",
          reference: "TRN-881",
          net_amount: 45.5,
          vat_amount: 0,
          gross_amount: 45.5,
          paid_date: "12-Apr-26",
          is_unreconciled: true,
        },
      ],
    },
  };

  const y1Headers = fyCalendar.months.slice(0, 12).map((m) => m.ym);
  const y2Headers = fyCalendar.months.slice(12, 24).map((m) => m.ym);
  const y3Headers = fyCalendar.months.slice(24, 36).map((m) => m.ym);
  const zero12 = new Array(12).fill(0);
  const zeroStr12 = new Array(12).fill("£0");
  const makeAlloc = (m0Amt) => {
    const arr = [...zero12];
    arr[0] = m0Amt;
    return arr;
  };
  const makeAllocStr = (m0Str) => {
    const arr = [...zeroStr12];
    arr[0] = m0Str;
    return arr;
  };

  const baseKeyData = {
    currencySymbol: "£",
    thousandsSeparator: ",",
    outgoings: {
      headers: { 1: y1Headers, 2: y2Headers, 3: y3Headers },
      fyLabels: { 1: "FY26", 2: "FY27", 3: "FY28" },
      contractors: [],
      dividends: [],
      expenses: [
        {
          rowNumber: 136,
          name: "IT Software and Information",
          isDelivery: false,
          allocations: { 1: zeroStr12, 2: makeAllocStr("£56"), 3: zeroStr12 },
          rawAllocations: { 1: zero12, 2: makeAlloc(56), 3: zero12 },
        },
        {
          rowNumber: 150,
          name: "Travel and Subsistence (on jobs only)",
          isDelivery: true,
          allocations: { 1: zeroStr12, 2: makeAllocStr("£46"), 3: zeroStr12 },
          rawAllocations: { 1: zero12, 2: makeAlloc(45.5), 3: zero12 },
        },
      ],
    },
    outgoingsMeta: {},
    nbtofind: {},
  };

  const extended = extendPortalKeyDataFromSeries(series, baseKeyData);
  assert.equal(extended._horizonV, 4);

  const apr26Txns = extended.outgoings.transactionsByMonth[2][0];
  assert.equal(apr26Txns.length, 2);
  assert.deepEqual(Object.keys(apr26Txns[0]).sort(), ["c", "d", "g", "n", "p", "r", "s", "u", "v"]);
  assert.equal(apr26Txns[0].date, undefined);
  assert.equal(apr26Txns[0].category, undefined);
  assert.equal(apr26Txns[0].supplier, undefined);

  const nonDelDd = buildDeepDiveData({
    ddType: "expNonDel",
    periodLabel: "Apr 26",
    monthIndex: 0,
    cellValue: 56,
    yearIndex: 2,
    targetDate: new Date(2026, 3, 1),
    keyData: extended,
  });
  assert.equal(nonDelDd.items.length, 1);
  assert.equal(nonDelDd.items[0].name, "IT Software and Information");
  assert.equal(nonDelDd.items[0].transactions.length, 1);
  assert.deepEqual(nonDelDd.items[0].transactions[0], {
    date: "08-Apr-26",
    supplier: "Cobry LTD",
    ref: "INV-14910",
    net: 56,
    vat: 11.2,
    gross: 67.2,
    amount: 56,
    datePaid: "17-Apr-26",
    isUnreconciled: false,
  });

  const delDd = buildDeepDiveData({
    ddType: "expDel",
    periodLabel: "Apr 26",
    monthIndex: 0,
    cellValue: 45.5,
    yearIndex: 2,
    targetDate: new Date(2026, 3, 1),
    keyData: extended,
  });
  assert.equal(delDd.items.length, 1);
  assert.equal(delDd.items[0].name, "Travel and Subsistence (on jobs only)");
  assert.equal(delDd.items[0].transactions.length, 1);
  assert.equal(delDd.items[0].transactions[0].supplier, "Trainline");
  assert.equal(delDd.items[0].transactions[0].isUnreconciled, true);

  const catDd = buildExpenseCategoryDeepDiveData({
    categoryName: "IT Software and Information",
    periodLabel: "Apr 26",
    monthIndex: 0,
    yearIndex: 2,
    cellValue: 56,
    outgoingsData: extended.outgoings,
  });
  assert.equal(catDd.items.length, 1);
  assert.equal(catDd.items[0].isTransaction, true);
  assert.equal(catDd.items[0].supplier, "Cobry LTD");
  assert.equal(catDd.items[0].net, 56);
});
