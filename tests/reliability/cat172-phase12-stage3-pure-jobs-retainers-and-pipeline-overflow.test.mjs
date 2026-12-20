import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const { SYSTEM_VERSION } = await import("../../config/version.js");
const { computeJobVectors, computeCalcsRollups } = await import("../../services/calcEngine/jobVectors.js");
const {
  DAG_VECTORS_VERSION,
  runPureRelationalCalculation,
  loadPureRelationalInputs,
  recalculateClientPureRelational,
  computePipelineBridge3SlotAdjustedGrids,
} = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const {
  buildPortalJobsDirectFromBundle,
  buildRetainerJobsDirectFromBundle,
} = await import("../../services/relationalJobReadService.js");
const { removePlaceholderInvoicesFromJobDirect } = await import("../../services/relationalWorkspaceJobsCoreService.js");
const { markPipelineAlreadyConfirmedDirect } = await import("../../services/relationalWorkspaceCatalogService.js");
const { handleUpdateJobFields } = await import("../../services/workspacesJobsService.js");
const {
  collectAndPersistSystemIntegrityTelemetry,
  getSystemHealthSummary,
  checkAndNotifySystemHealth,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");

test("Cat172.1: SYSTEM_VERSION >= 2.990 and UnevenSplitModal sends semantic fieldKey + jobUuid without A1 colLetter", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 2.99, `Expected SYSTEM_VERSION >= 2.990, got ${SYSTEM_VERSION}`);
  const src = fs.readFileSync(path.join(process.cwd(), "components", "UnevenSplitModal.jsx"), "utf8");
  assert.ok(src.includes('fieldKey: "uneven_split"'), "UnevenSplitModal must send fieldKey uneven_split");
  assert.ok(src.includes('fieldKey: "start_date"'), "UnevenSplitModal must send fieldKey start_date");
  assert.ok(src.includes('fieldKey: "end_date"'), "UnevenSplitModal must send fieldKey end_date");
  assert.ok(src.includes('fieldKey: "revenue"'), "UnevenSplitModal must send fieldKey revenue");
  assert.ok(src.includes("jobUuid"), "UnevenSplitModal must forward jobUuid");
  assert.equal(/colLetter:\s*"(AE|AL|AM|AG)"/.test(src), false, "UnevenSplitModal must not hardcode A1 colLetter");
});

test("Cat172.2: Decision #1 includes all 1:N Pipeline >3 invoices/expenses across live & off bridge modes, flags overflow metadata, and matches retainer_series_id FK", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  const pipeJobId = makeSyntheticUuid(17201);
  const varSeriesId = makeSyntheticUuid(17202);
  const varJobId = makeSyntheticUuid(17203);
  const pipeInvs = [0, 1, 2, 3].map((i) => ({
    id: makeSyntheticUuid(17210 + i),
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: pipeJobId,
    row_offset: i >= 3 ? 1 : 0,
    slot_index: i >= 3 ? 0 : i,
    slot_order: i,
    amount: i === 3 ? 4000 : 1000,
    invoice_ref: `PIPE-INV-${i + 1}`,
    send_date: i === 3 ? "2026-11-01" : "2026-10-01",
    days_to_pay: 0,
    status: "Planned",
    of_which_recharged: 0,
    is_placeholder: i === 3,
  }));
  const pipeExps = [0, 1, 2, 3].map((i) => ({
    id: makeSyntheticUuid(17220 + i),
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: pipeJobId,
    row_offset: i >= 3 ? 1 : 0,
    slot_index: i >= 3 ? 0 : i,
    slot_order: i,
    description: `Pipe Exp ${i + 1}`,
    amount: i === 3 ? 500 : 100,
    vat_applicable: "Yes",
    received_date: i === 3 ? "2026-11-01" : "2026-10-01",
    days_to_pay: 0,
    status: "Planned",
    external_app_id: `PIPE-EXP-${i + 1}`,
    is_placeholder: i === 3,
  }));
  f.tables.clients[0].metadata = { ...(f.tables.clients[0].metadata || {}), sheet_bridge_mode: "live" };
  f.tables.pulse_jobs = [
    {
      id: pipeJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "pipeline",
      customer_name: "Overflow Pipe Co",
      job_name: "4-Item Pipeline Job",
      job_type: "Project",
      start_date: "2026-10-01",
      end_date: "2026-12-31",
      revenue: 7000,
      direct_costs: 800,
      vat_applicable: "Yes",
      likelihood_pct: 1,
      copied_to_confirmed: "No",
      uneven_split: "",
      raw_scalars: {},
    },
    {
      id: varJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: varSeriesId,
      customer_name: "Var FK Co",
      job_name: "Growth - Nov 2026",
      job_type: "Retainer",
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      revenue: 2500,
      direct_costs: 0,
      vat_applicable: "Yes",
      uneven_split: "", // No [VarRetainer] tag!
      raw_scalars: {},
    },
  ];
  f.tables.pulse_job_invoices = pipeInvs;
  f.tables.pulse_job_expenses = pipeExps;
  f.tables.pulse_retainer_series = [
    {
      id: varSeriesId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_type: "variable",
      series_key: "var-fk-co-growth",
      customer_name: "Var FK Co",
      series_name: "Growth",
      base_revenue: 2500,
      base_direct_costs: 0,
      invoice_send_day: 15,
      start_date: "2026-11-01",
      end_date: "2026-12-31",
      no_end_date: false,
    },
  ];
  f.tables.pulse_retainer_periods = [
    {
      id: makeSyntheticUuid(17229),
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: varSeriesId,
      job_id: varJobId,
      period_index: 0,
      period_ym: "2026-11",
      customer_name: "Var FK Co",
      job_name: "Growth - Nov 2026",
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      revenue: 2500,
      vat_applicable: "Yes",
      job_type: "Retainer",
    },
  ];

  const h = resetOfflineHarness({ supabaseSeed: f.tables, strictSchema: true });
  const inputs = await loadPureRelationalInputs(h.supabase, f.clientId);
  const calc = runPureRelationalCalculation(inputs, { asOfDate: "2026-10-01" });

  // Overflow metadata surfaced on live bridged client
  assert.equal(calc.meta.pipelineBridgeOverflowJobs.length, 1);
  assert.equal(calc.meta.pipelineBridgeOverflowJobs[0].jobId, pipeJobId);
  assert.equal(calc.meta.pipelineBridgeOverflowJobs[0].invoiceCount, 4);
  assert.equal(calc.meta.pipelineBridgeOverflowJobs[0].expenseCount, 4);

  // Cashflow & VAT include the 4th placeholder invoice (4000) & 4th placeholder expense (500) in Nov 2026
  const novRollup = calc.calcsRollups.find((r) => r.ym === "2026-11");
  assert.equal(novRollup.pipeline_cash_in, 4000 * 1.2);
  assert.equal(novRollup.pipeline_direct_costs_out, 500 * 1.2);
  assert.equal(novRollup.pipeline_output_vat_on_inv_sent, 4000 * 0.2);
  assert.equal(novRollup.pipeline_input_vat_on_cost_rec, 500 * 0.2);

  // FK-first retainer matching classifies variable series even without [VarRetainer] tag
  const vecs = computeJobVectors({
    jobs: f.tables.pulse_jobs,
    invoices: [],
    expenses: [],
    retainerPeriods: f.tables.pulse_retainer_periods,
    retainerSeries: f.tables.pulse_retainer_series,
    tenantKeyInfo: inputs.tenantKeyInfo,
    tabType: "confirmed",
  });
  const varVec = vecs.find((v) => v.jobId === varJobId);
  assert.ok(varVec, "Variable retainer matched via series FK");
  const rollupsCheck = computeCalcsRollups({
    confirmedVectors: vecs,
    pipelineVectors: [],
    tenantKeyInfo: inputs.tenantKeyInfo,
    fyCalendar: calc.fyCalendar,
  });
  assert.ok(rollupsCheck.some((r) => r.ym === "2026-11" && r.confirmed_revenue >= 2500));
});

test("Cat172.3: Direct read builders resolve variable retainers via pulse_retainer_series FK without tag and isolate identical unpinned jobs by job_id", () => {
  const sId = makeSyntheticUuid(17230);
  const j1 = makeSyntheticUuid(17231);
  const j2 = makeSyntheticUuid(17232);
  const vj = makeSyntheticUuid(17233);
  const bundle = {
    tabHeaders: { Confirmed: {} },
    bridgeLayoutByTab: { Confirmed: new Map() },
    invoicesByJobId: new Map(),
    expensesByJobId: new Map(),
    retainerPeriodsByJobId: new Map(),
    relLookup: {
      seriesById: new Map([
        [
          sId,
          {
            id: sId,
            series_type: "variable",
            series_name: "Advisory Pod",
            customer_name: "Series Co",
            base_revenue: 3200,
            base_direct_costs: 400,
            invoice_send_day: 21,
            start_date: "1-Nov-2026",
            end_date: "31-Dec-2050",
            no_end_date: true,
            vat_applicable: "Yes",
          },
        ],
      ]),
    },
    jobsByTab: {
      Confirmed: [
        {
          id: j1,
          tab_type: "confirmed",
          sheet_row_num: null,
          sort_order: 2,
          customer_name: "Same Client",
          job_name: "Same Job",
          job_type: "Project",
          revenue: 1000,
          start_date: "1-Nov-2026",
          end_date: "30-Nov-2026",
          vat_applicable: "Yes",
          raw_scalars: {},
        },
        {
          id: j2,
          tab_type: "confirmed",
          sheet_row_num: null,
          sort_order: 3,
          customer_name: "Same Client",
          job_name: "Same Job",
          job_type: "Project",
          revenue: 2000,
          start_date: "1-Dec-2026",
          end_date: "31-Dec-2026",
          vat_applicable: "Yes",
          raw_scalars: {},
        },
        {
          id: vj,
          tab_type: "confirmed",
          sheet_row_num: null,
          sort_order: 4,
          retainer_series_id: sId,
          customer_name: "Series Co",
          job_name: "Advisory Pod - Nov 2026",
          job_type: "Retainer",
          revenue: 3200,
          direct_costs: 400,
          start_date: "1-Nov-2026",
          end_date: "30-Nov-2026",
          vat_applicable: "Yes",
          uneven_split: "", // No tag
          raw_scalars: {},
        },
      ],
      Pipeline: [],
    },
  };

  const portalJobs = buildPortalJobsDirectFromBundle(bundle, "Confirmed");
  assert.equal(portalJobs.filter((j) => j.client === "Same Client").length, 2, "Identical unpinned jobs stay separate by job_id");
  const pVar = portalJobs.find((j) => j.jobUuid === vj);
  assert.equal(pVar?.isVariableRetainer, true);
  assert.equal(pVar?.varRetainerMeta?.seriesName, "Advisory Pod");
  assert.equal(pVar?.varRetainerMeta?.baseRev, 3200);

  const retRes = buildRetainerJobsDirectFromBundle(bundle);
  const rVar = retRes.jobs.find((j) => j.retainerSeriesId === sId);
  assert.ok(rVar, "Variable retainer returned via series FK without tag");
  assert.equal(rVar.isVariableRetainer, true);
  assert.equal(rVar.baseRevenue, 3200);
  assert.equal(rVar.sendDay, 21);
});

test("Cat172.4: Pure-entity removePlaceholderInvoicesFromJobDirect, markPipelineAlreadyConfirmedDirect, and semantic handleUpdateJobFields work unpinned & >5000 rows", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  const highRowJobId = makeSyntheticUuid(17240);
  const phInvId = makeSyntheticUuid(17241);
  const realInvId = makeSyntheticUuid(17242);
  f.tables.clients[0].metadata = {
    ...(f.tables.clients[0].metadata || {}),
    stage2_write_mode: "pure_entity",
    phase9_calc_mode: "pure_relational",
    jobs_write_mode: "relational_direct",
    sheet_bridge_mode: "off",
  };
  f.tables.pulse_jobs.push({
    id: highRowJobId,
    client_id: f.clientId,
    client_name: f.clientName,
    tab_type: "confirmed",
    sheet_row_num: 12500,
    sort_order: 12500,
    customer_name: "High Row Co",
    job_name: "Big Table Job",
    job_type: "Project",
    revenue: 3000,
    direct_costs: 0,
    vat_applicable: "Yes",
    start_date: "1-Nov-2026",
    end_date: "31-Dec-2026",
    raw_scalars: {},
    custom_formulas: {},
    extra_fields: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });
  f.tables.pulse_job_invoices = [
    {
      id: realInvId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: highRowJobId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 1000,
      invoice_ref: "INV-REAL-1",
      send_date: "1-Nov-2026",
      days_to_pay: 30,
      status: "Sent",
      is_placeholder: false,
      raw_cells: [],
    },
    {
      id: phInvId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: highRowJobId,
      row_offset: 0,
      slot_index: 1,
      slot_order: 1,
      amount: 2000,
      invoice_ref: "REV-PLACEHOLDER-1",
      send_date: "1-Dec-2026",
      days_to_pay: 30,
      status: "Placeholder",
      is_placeholder: true,
      raw_cells: [],
    },
  ];

  if (Array.isArray(f.tables.tenant_key_info) && f.tables.tenant_key_info[0]) {
    f.tables.tenant_key_info[0].uneven_split = "Yes";
  }
  const h = resetOfflineHarness({ supabaseSeed: f.tables, strictSchema: true });
  invalidateSheetContextCache();

  // 1. Pure-entity placeholder removal on row 12500
  const rmRes = await removePlaceholderInvoicesFromJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    jobUuid: highRowJobId,
  });
  assert.equal(rmRes.handled, true);
  assert.equal(rmRes.success, true);
  assert.ok(rmRes.removedTotalCount >= 1);

  // 2. Semantic fieldKey update on row 12500 (>5000 ceiling lifted)
  const { req, res } = createMockReqRes({
    method: "POST",
    body: {
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      tabName: "Confirmed",
      jobUuid: highRowJobId,
      rowNum: 12500,
      updates: [{ fieldKey: "uneven_split", fieldName: "Revenue split", value: "[Split] Nov 26: 1000, Dec 26: 2000" }],
    },
  });
  await handleUpdateJobFields(req, res, null);
  assert.equal(res.statusCode, 200, `Expected 200 for >5000 rowNum + fieldKey, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert.equal(res.body?.success, true);

  // 3. Pure-entity markPipelineAlreadyConfirmedDirect with semantic fieldKey
  const mkRes = await markPipelineAlreadyConfirmedDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUuid: f.jobPipeId,
    updates: [{ fieldKey: "job_name", value: "Promoted Pipeline Job" }],
    skipRecordStageOverride: true,
    isSysAdmin: true,
    crmOverride: true,
  });
  assert.equal(mkRes.handled, true);
  assert.equal(mkRes.success, true);
  const pipeAfter = h.supabase.__getRows("pulse_jobs").find((j) => j.id === f.jobPipeId);
  assert.equal(pipeAfter.copied_to_confirmed, "Yes");
  assert.equal(pipeAfter.job_name, "Promoted Pipeline Job");
});

test("Cat172.5: Watchdog Check #22 flags orphan job_id & broken retainer_series_id and records pipelineBridgeOverflowSummary", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  const freshIso = new Date().toISOString();
  const pipeJobId = makeSyntheticUuid(17250);
  f.tables.clients[0].metadata = { ...(f.tables.clients[0].metadata || {}), sheet_bridge_mode: "live" };
  f.tables.pulse_jobs = [
    {
      id: pipeJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "pipeline",
      retainer_series_id: makeSyntheticUuid(17299), // Broken FK!
      customer_name: "Overflow Co",
      job_name: "4-Inv Deal",
      likelihood_pct: 0.8,
      copied_to_confirmed: "No",
    },
  ];
  f.tables.pulse_retainer_series = [];
  f.tables.pulse_job_invoices = [0, 1, 2, 3].map((i) => ({
    id: makeSyntheticUuid(17260 + i),
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: i === 3 ? makeSyntheticUuid(17298) : pipeJobId, // 1 orphan FK
  }));
  f.tables.pulse_job_expenses = [0, 1, 2, 3].map((i) => ({
    id: makeSyntheticUuid(17270 + i),
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: pipeJobId,
  }));
  f.tables.pulse_retainer_periods = [];
  f.tables.system_config = [
    { key: "supabase_cron_clock", value: { lastWebhookReceivedAt: freshIso } },
    { key: "daily_log_retention_state", value: { lastRunAt: freshIso } },
    { key: "system_watchdog_sweep_telemetry", value: { lastRunAt: freshIso, lastRunClientsChecked: 1, lastRunExpectedClients: 1, lastRunErrorsCount: 0 } },
  ];

  const harness = resetOfflineHarness({ supabaseSeed: f.tables, strictSchema: true });
  invalidateSystemHealthCache();

  const integrity = await collectAndPersistSystemIntegrityTelemetry({ sb: harness.supabase });
  assert.equal(integrity.phase12Stage3JobsFkIssues.length, 1);
  assert.equal(integrity.phase12Stage3JobsFkIssues[0].orphanInvoiceJobFkCount, 1);
  assert.equal(integrity.phase12Stage3JobsFkIssues[0].brokenRetainerSeriesFkCount, 1);
  assert.equal(integrity.pipelineBridgeOverflowSummary.length, 1);
  assert.equal(integrity.pipelineBridgeOverflowSummary[0].overflowJobCount, 1);

  const summary = await getSystemHealthSummary({ bypassCache: true, sb: harness.supabase });
  const issue = summary.issues.find((i) => i.id === "phase12_stage3_jobs_fk_integrity");
  assert.ok(issue, "Should emit phase12_stage3_jobs_fk_integrity issue");
  assert.ok(issue.detail.includes("orphanInv=1"));
  assert.ok(issue.detail.includes("brokenSeries=1"));

  const emailRes = await checkAndNotifySystemHealth({ dryRunEmail: true, persistState: false });
  assert.ok(emailRes.emailHtml.includes("orphanInv=1"));
});

test("Cat172.6: computePipelineBridge3SlotAdjustedGrids aligns v3 1:N VAT/Cash grids to 3-slot Sheet parity without masking real drift", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  const pipeJobId = makeSyntheticUuid(17280);
  f.tables.clients[0].metadata = { ...(f.tables.clients[0].metadata || {}), sheet_bridge_mode: "live" };
  f.tables.pulse_jobs = [
    {
      id: pipeJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "pipeline",
      customer_name: "Overflow Bridge Co",
      job_name: "4-Inv Pipeline Deal",
      job_type: "Project",
      vat_applicable: "Yes",
      likelihood_pct: 0.5,
      copied_to_confirmed: "No",
      revenue: 16000,
      direct_costs: 0,
      start_date: "1-Nov-2026",
      end_date: "31-Dec-2026",
      raw_scalars: {},
    },
  ];
  f.tables.pulse_job_invoices = [0, 1, 2, 3].map((i) => ({
    id: makeSyntheticUuid(17281 + i),
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: pipeJobId,
    row_offset: i < 3 ? 0 : 1,
    slot_index: i < 3 ? i : 0,
    slot_order: i,
    amount: 4000,
    invoice_ref: `PIPE-OVF-${i + 1}`,
    send_date: "15-Nov-2026",
    days_to_pay: 30,
    status: "Placeholder",
    is_placeholder: true,
    raw_cells: [],
  }));
  f.tables.pulse_job_expenses = [];
  f.tables.pulse_retainer_periods = [];
  f.tables.pulse_retainer_series = [];

  const h = resetOfflineHarness({ supabaseSeed: f.tables, strictSchema: true });
  invalidateSheetContextCache();

  const recalc = await recalculateClientPureRelational({
    clientId: f.clientId,
    clientName: f.clientName,
    persist: true,
    useStoredRollupDate: true,
  });
  assert.equal(recalc.ok, true);
  assert.equal(recalc.persisted, true);

  const inputs = await loadPureRelationalInputs(h.supabase, f.clientId);
  assert.equal(Number(inputs?._dagState?.domain_vectors?.v), DAG_VECTORS_VERSION);
  const res1N = runPureRelationalCalculation(inputs, { useStoredRollupDate: true, allowPipelineOverflow: true });
  const res3Slot = runPureRelationalCalculation(inputs, { useStoredRollupDate: true, allowPipelineOverflow: false });

  // Build synthetic grids directly from res1N (matching what DB now stores under v3)
  const buildVatGrid = (res) => {
    const grid = Array.from({ length: 36 }, () => new Array(50).fill(""));
    const vatTotCols = [19, 34, 49];
    for (const [rKey, arr] of Object.entries(res.vatResult?.rows || {})) {
      const r0 = Number(rKey.slice(1)) - 1;
      if (r0 < 0 || r0 >= 36) continue;
      for (let m = 0; m < 36; m++) {
        grid[r0][6 + Math.floor(m / 12) * 15 + (m % 12)] = arr[m] ?? 0;
      }
      for (let fy = 0; fy < 3; fy++) {
        grid[r0][vatTotCols[fy]] = arr.slice(fy * 12, fy * 12 + 12).reduce((a, b) => a + (Number(b) || 0), 0);
      }
    }
    return grid;
  };
  const buildCashGrid = (res) => {
    const grid = Array.from({ length: 76 }, () => new Array(37).fill(""));
    for (const [rKey, arr] of Object.entries(res.cashResult?.rows || {})) {
      const r0 = Number(rKey.slice(1)) - 1;
      if (r0 < 0 || r0 >= 76) continue;
      for (let m = 0; m < 36; m++) grid[r0][1 + m] = arr[m] ?? 0;
    }
    return grid;
  };

  const vat1NGrid = buildVatGrid(res1N);
  const cash1NGrid = buildCashGrid(res1N);
  // Inject +500 tampering on an unrelated Cash row (R10, month 0) to prove real drift stays exposed
  cash1NGrid[9][1] = (Number(cash1NGrid[9][1]) || 0) + 500;

  const adj = await computePipelineBridge3SlotAdjustedGrids({
    clientId: f.clientId,
    supaVatGrid: vat1NGrid,
    supaCashGrid: cash1NGrid,
  });
  assert.equal(adj.applied, true);
  assert.equal(adj.overflowJobsCount, 1);
  assert.ok(adj.adjustedCellsCount > 0);

  const vat3Grid = buildVatGrid(res3Slot);
  const cash3Grid = buildCashGrid(res3Slot);
  for (const [rKey] of Object.entries(res3Slot.vatResult?.rows || {})) {
    const r0 = Number(rKey.slice(1)) - 1;
    if (r0 < 0 || r0 >= 36) continue;
    for (let m = 0; m < 36; m++) {
      const col0 = 6 + Math.floor(m / 12) * 15 + (m % 12);
      assert.ok(Math.abs((Number(adj.vatValuesGrid[r0][col0]) || 0) - (Number(vat3Grid[r0][col0]) || 0)) < 0.01);
    }
  }
  for (const [rKey] of Object.entries(res3Slot.cashResult?.rows || {})) {
    const rNum = Number(rKey.slice(1));
    if (rNum === 23 || rNum === 65) continue;
    const r0 = rNum - 1;
    if (r0 < 0 || r0 >= 76) continue;
    for (let m = 0; m < 36; m++) {
      if (rNum === 10 && m === 0) {
        assert.ok(Math.abs((Number(adj.cashValuesGrid[r0][1 + m]) || 0) - ((Number(cash3Grid[r0][1 + m]) || 0) + 500)) < 0.01);
      } else {
        assert.ok(Math.abs((Number(adj.cashValuesGrid[r0][1 + m]) || 0) - (Number(cash3Grid[r0][1 + m]) || 0)) < 0.01);
      }
    }
  }
});
