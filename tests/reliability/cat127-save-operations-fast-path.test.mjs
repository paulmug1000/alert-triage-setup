import test from "node:test";
import assert from "node:assert/strict";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

resetOfflineHarness();

const {
  saveExpenseAmountDirect,
  commitTableDataBatchDirect,
} = await import("../../services/relationalWorkspaceService.js");
const {
  syncJobBridgeLayoutAfterDirectWrite,
  syncManyJobBridgeLayoutsAfterDirectWrite,
} = await import("../../services/phase8BridgeLayoutService.js");
const { saveClientSettings } = await import("../../services/clientSettingsService.js");
const { executeRollClientSheetWindow } = await import("../../services/sheetBridge/sheetBridgeWindowService.js");
const { saveGlobalSettings } = await import("../../services/globalSettingsService.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineCore.js");

test("Cat127.1: Batch saveExpenseAmountDirect with skipCommit + commitTableDataBatchDirect runs calc engine only once across 5 rows", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({
    clientName: "Cat127 Batch Client",
    includeTabHeaders: true,
  });

  const expUuids = [];
  fixture.tables.pulse_outgoing_items = [];
  for (let i = 0; i < 5; i++) {
    const rowNum = 126 + i;
    const id = makeSyntheticUuid(127100 + i);
    expUuids.push(id);
    fixture.tables.pulse_outgoing_items.push({
      id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "expense",
      sort_order: rowNum,
      sheet_row_num: rowNum,
      name: `Software Tool ${i + 1}`,
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      is_system_row: false,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { 0: `Software Tool ${i + 1}`, 1: "Yes", 2: "Curr", 3: "Curr", 4: 0 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    });
  }

  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  invalidateSheetContextCache();

  harness.supabase.__opLog.length = 0;
  for (let i = 0; i < expUuids.length; i++) {
    const res = await saveExpenseAmountDirect({
      clientName: fixture.clientName,
      clientSheetId: fixture.clientSheetId,
      outgoingItemUuid: expUuids[i],
      monthlyAmounts: { "2026-04": (i + 1) * 100 },
      skipCommit: true,
    });
    assert.equal(res.handled, true);
    assert.equal(res.success, true);
  }

  const preCommitDagWrites = harness.supabase.__opLog.filter(
    (op) => op.table === "pulse_calc_dag_states" && (op.op === "upsert" || op.op === "update" || op.op === "insert")
  ).length;
  assert.equal(preCommitDagWrites, 0, "skipCommit: true must defer engine persistence until batch commit");

  const commitRes = await commitTableDataBatchDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    tabs: ["Outgoings"],
    skipPrimaryRelationalInputsSync: true,
  });
  assert.equal(commitRes.handled, true);
  assert.equal(commitRes.committed, true);

  const postCommitDagWrites = harness.supabase.__opLog.filter(
    (op) => op.table === "pulse_calc_dag_states" && (op.op === "upsert" || op.op === "update" || op.op === "insert")
  ).length;
  assert.equal(postCommitDagWrites, 1, "Batch commit must run pure relational calc persistence once across all 5 rows");

  const updatedItems = harness.supabase.__getRows("pulse_outgoing_items").filter((r) => r.client_id === fixture.clientId);
  for (let i = 0; i < expUuids.length; i++) {
    const row = updatedItems.find((r) => r.id === expUuids[i]);
    assert.equal(row?.monthly_ym_amounts?.["2026-04"], (i + 1) * 100);
  }
});

test("Cat127.2: syncManyJobBridgeLayoutsAfterDirectWrite matches sequential syncJobBridgeLayoutAfterDirectWrite verbatim and cuts query count", async () => {
  const buildSeriesTables = () => {
    const f = buildPureRelationalPhase9TenantFixture({
      clientName: "Cat127 Retainer Client",
      includeTabHeaders: true,
    });
    const seriesId = makeSyntheticUuid(127200);
    f.tables.pulse_retainer_series = [
      {
        id: seriesId,
        client_id: f.clientId,
        client_name: f.clientName,
        tab_type: "confirmed",
        series_type: "variable",
        series_key: "acme::retainer",
        customer_name: "Acme Ltd",
        series_name: "Advisory Retainer",
        vat_applicable: "Yes",
        base_revenue: 2000,
        base_direct_costs: 0,
        billing_interval_months: 1,
        invoice_send_day: 28,
        start_date: "1-Apr-26",
        end_date: "30-Sep-26",
        no_end_date: false,
        metadata: {},
      },
    ];
    f.tables.pulse_jobs = [];
    f.tables.pulse_job_invoices = [];
    f.tables.pulse_job_expenses = [];
    const jobIds = [];
    for (let m = 0; m < 6; m++) {
      const jobId = makeSyntheticUuid(127210 + m);
      jobIds.push(jobId);
      const rowNum = 2 + m;
      f.tables.pulse_jobs.push({
        id: jobId,
        client_id: f.clientId,
        client_name: f.clientName,
        tab_type: "confirmed",
        sort_order: rowNum,
        sheet_row_num: rowNum,
        sheet_child_row_count: 0,
        customer_name: "Acme Ltd",
        job_name: `Advisory Retainer (M${m + 1})`,
        project_code: "",
        revenue: 2000,
        direct_costs: 0,
        vat_applicable: "Yes",
        job_type: "Retainer",
        retainer_series_id: seriesId,
        start_date: "1-Apr-26",
        end_date: "30-Apr-26",
        raw_scalars: {},
        custom_formulas: {},
        extra_fields: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
      });
      f.tables.pulse_job_invoices.push({
        id: makeSyntheticUuid(127250 + m * 2),
        client_id: f.clientId,
        client_name: f.clientName,
        job_id: jobId,
        row_offset: 0,
        slot_index: 1,
        slot_order: 0,
        amount: 2000,
        invoice_ref: `INV-${m + 1}`,
        send_date: "28-Apr-26",
        days_to_pay: 30,
        status: "Sent",
        of_which_recharged: 0,
        cost_month: "",
        is_placeholder: false,
        raw_cells: [2000, `INV-${m + 1}`, "28-Apr-26", 30, "Sent", 0, ""],
        custom_formulas: {},
        field_formulas: {},
        cell_notes: {},
        field_notes: {},
      });
      // Include a ghost formula slot on every second job to verify ghost deletion parity
      if (m % 2 === 0) {
        f.tables.pulse_job_invoices.push({
          id: makeSyntheticUuid(127250 + m * 2 + 1),
          client_id: f.clientId,
          client_name: f.clientName,
          job_id: jobId,
          row_offset: 0,
          slot_index: 0,
          slot_order: 1,
          amount: 0,
          invoice_ref: "",
          send_date: "",
          days_to_pay: 30,
          status: "",
          of_which_recharged: 0,
          cost_month: "",
          is_placeholder: true,
          raw_cells: [0, "", "", 30, "", 0, ""],
          custom_formulas: { "0": "=AG2*0" },
          field_formulas: {},
          cell_notes: {},
          field_notes: {},
        });
      }
    }
    return { f, jobIds };
  };

  // Run 1: sequential single-job syncs
  const seqSeed = buildSeriesTables();
  const hSeq = resetOfflineHarness({
    supabaseSeed: seqSeed.f.tables,
    supabaseOptions: { strictSchema: true },
  });
  invalidateSheetContextCache();
  hSeq.supabase.__opLog.length = 0;
  for (const jId of seqSeed.jobIds) {
    await syncJobBridgeLayoutAfterDirectWrite(hSeq.supabase, { clientId: seqSeed.f.clientId, clientName: seqSeed.f.clientName, sheetBridgeMode: "live" }, { tabName: "Confirmed", jobId: jId, repackSlots: false });
  }
  const seqOps = hSeq.supabase.__opLog.length;
  const seqLayout = hSeq.supabase.__getRows("pulse_sheet_bridge_layout_map")
    .filter((r) => r.client_id === seqSeed.f.clientId)
    .map((r) => ({ entity_type: r.entity_type, entity_id: r.entity_id, sheet_row_num: r.sheet_row_num, row_offset: r.row_offset, slot_index: r.slot_index }))
    .sort((a, b) => `${a.entity_type}:${a.entity_id}`.localeCompare(`${b.entity_type}:${b.entity_id}`));
  const seqInvs = hSeq.supabase.__getRows("pulse_job_invoices").filter((r) => r.client_id === seqSeed.f.clientId).map((r) => r.id).sort();

  // Run 2: batch syncManyJobBridgeLayoutsAfterDirectWrite
  const batchSeed = buildSeriesTables();
  const hBatch = resetOfflineHarness({
    supabaseSeed: batchSeed.f.tables,
    supabaseOptions: { strictSchema: true },
  });
  invalidateSheetContextCache();
  hBatch.supabase.__opLog.length = 0;
  const batchRes = await syncManyJobBridgeLayoutsAfterDirectWrite(
    hBatch.supabase,
    { clientId: batchSeed.f.clientId, clientName: batchSeed.f.clientName, sheetBridgeMode: "live" },
    { tabName: "Confirmed", jobIds: batchSeed.jobIds, repackSlots: false }
  );
  const batchOps = hBatch.supabase.__opLog.length;
  const batchLayout = hBatch.supabase.__getRows("pulse_sheet_bridge_layout_map")
    .filter((r) => r.client_id === batchSeed.f.clientId)
    .map((r) => ({ entity_type: r.entity_type, entity_id: r.entity_id, sheet_row_num: r.sheet_row_num, row_offset: r.row_offset, slot_index: r.slot_index }))
    .sort((a, b) => `${a.entity_type}:${a.entity_id}`.localeCompare(`${b.entity_type}:${b.entity_id}`));
  const batchInvs = hBatch.supabase.__getRows("pulse_job_invoices").filter((r) => r.client_id === batchSeed.f.clientId).map((r) => r.id).sort();

  assert.equal(batchRes.synced, true);
  assert.equal(batchRes.fullTabRepacked, false);
  assert.deepEqual(batchLayout, seqLayout, "Batch layout rows must match sequential layout rows verbatim");
  assert.deepEqual(batchInvs, seqInvs, "Batch layout sync must prune identical ghost formula invoices");
  assert.ok(batchOps < seqOps, `Expected fewer Supabase ops in batch sync (${batchOps}) than sequential (${seqOps})`);
});

test("Cat127.3: saveClientSettings passes supabase handle to syncRelationalJobCustomFormulasDirect_ without throwing", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientName: "Cat127 Settings Client",
    includeTabHeaders: true,
  });
  f.tables.tenant_key_info[0].standard_charge_out_rate = 600;
  f.tables.pulse_jobs[0].revenue = 600;
  f.tables.pulse_jobs[0].semantic_formulas = { revenue: "=@{keyinfo.standard_charge_out_rate}" };
  f.tables.pulse_jobs[0].field_formulas = { revenue: "=KeyInfo!$D$12" };

  const harness = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });
  invalidateSheetContextCache();

  const res = await saveClientSettings({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    deferMasterRecompute: true,
    settings: {
      jobs: {
        standardChargeOutRate: 750,
      },
    },
  });
  assert.equal(res.success, true);

  const jobs = harness.supabase.__getRows("pulse_jobs").filter((j) => j.id === f.tables.pulse_jobs[0].id);
  assert.equal(jobs[0]?.revenue, 750, "Job formula revenue should re-evaluate using updated standard_charge_out_rate");
});

test("Cat127.4: Horizon rollover deferOutboundPush & Global Settings deferFleetRecalc persist primary DB state synchronously", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientName: "Cat127 Window Client",
    includeTabHeaders: true,
  });
  f.tables.clients[0].metadata = {
    ...(f.tables.clients[0].metadata || {}),
    sheet_bridge_mode: "off",
    master_compute_mode: "native",
    comparison_exec_mode: "relational",
  };

  const harness = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });
  invalidateSheetContextCache();

  const rollRes = await executeRollClientSheetWindow({
    clientName: f.clientName,
    deltaYears: 1,
    dryRun: false,
    deferOutboundPush: true,
    actorEmail: "admin@pulse.test",
  });
  assert.equal(rollRes.ok, true);
  assert.equal(rollRes.applied, true);
  assert.equal(rollRes.sheetFyStartDate, "2026-04-01");
  assert.equal(rollRes.outboundPushScheduled, false);

  const globalRes = await saveGlobalSettings({
    payrollTaxTables: {
      "26": {
        eeNicPrimaryThreshold: 1120,
      },
    },
    propagateToClients: true,
    deferFleetRecalc: true,
    updatedBy: "admin@pulse.test",
    supabase: harness.supabase,
  });
  assert.equal(globalRes.success, true);
  assert.equal(globalRes.propagation.updatedClients, 1);
  assert.equal(globalRes.settings.payrollTaxTables["26"].eeNicPrimaryThreshold, 1120);
  const cfgRows = harness.supabase.__getRows("system_config").filter((r) => r.key === "pulse_global_settings");
  assert.equal(cfgRows.length, 1);
  assert.equal(cfgRows[0].value.payrollTaxTables["26"].eeNicPrimaryThreshold, 1120);
});
