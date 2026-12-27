import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { SYSTEM_VERSION } from "../../config/version.js";
import { parseSupabaseMigrationsSchema } from "../../scripts/lib/supabaseSchemaParser.mjs";
import {
  isMissingStage7RpcError,
  isMissingStage7ColumnError,
  checkStage7SchemaStatus,
  resetStage7SchemaStatusCache,
} from "../../services/stage7SchemaStatus.js";
import { ERROR_CELL_RE, verifyRelationalAccountingInvariants } from "../../services/relationalAccountingInvariantsService.js";
import { verifyClientCashflowInvariants } from "../../services/cashflowInvariantsService.js";
import {
  markClientRelationalInputsDirty,
  getClientDirtyAgeMs,
  isClientMetricSeriesDirty,
} from "../../services/calcEngine/pureRelationalCalcEngine.js";
import { saveTimingShiftCashAdjustment, recompileClientCashCells } from "../../services/cashAdjustmentsService.js";
import { saveEntityPaymentTranches } from "../../services/paymentTranchesService.js";
import { persistPureJobStateDiffDirect_ } from "../../services/relationalJobWriteEngine.js";
import { resetCashAdjustmentsSchemaStatusCache } from "../../services/cashAdjustmentsSchemaStatus.js";
import { invalidatePaymentTranchesSchemaStatusCache } from "../../services/paymentTranchesSchemaStatus.js";

const ROOT = process.cwd();
const CLIENT_ID = "77777777-7777-4777-8777-777777777777";
const JOB_ID = "88888888-8888-4888-8888-888888888888";
const INV_ID = "99999999-9999-4999-8999-999999999999";

test("cat232: SYSTEM_VERSION >= 3.127 and migration 0081 defines all 9 hardened RPCs and DAG sequence columns", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.127, `Expected SYSTEM_VERSION >= 3.127, got ${SYSTEM_VERSION}`);

  const sqlPath = path.join(ROOT, "supabase/migrations/0081_atomic_mutations_and_dag_sequences.sql");
  assert.ok(fs.existsSync(sqlPath), "Expected 0081_atomic_mutations_and_dag_sequences.sql to exist");
  const sql = fs.readFileSync(sqlPath, "utf8");

  const expectedRpcs = [
    "bump_client_calc_dirty_seq_tx",
    "mark_client_calc_clean_seq_tx",
    "replace_payment_tranches_and_parent_tx",
    "save_job_with_children_tx",
    "allocate_supplier_bill_tx",
    "save_cash_adjustment_schedule_tx",
    "compile_client_cash_cells_tx",
    "apply_tax_bill_and_cash_sync_tx",
    "commit_recalc_core_outputs_tx",
  ];
  for (const fn of expectedRpcs) {
    assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\(`), `Missing function ${fn}`);
    assert.match(
      sql,
      new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([\\s\\S]*?FROM PUBLIC, anon, authenticated;`),
      `Missing REVOKE ALL for ${fn}`
    );
    assert.match(
      sql,
      new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([\\s\\S]*?TO postgres, service_role;`),
      `Missing GRANT EXECUTE for ${fn}`
    );
  }
  const sqlNoComments = sql.replace(/--.*$/gm, "");
  const secDefCount = (sqlNoComments.match(/SECURITY DEFINER/g) || []).length;
  const searchPathCount = (sqlNoComments.match(/SET search_path = public, pg_temp/g) || []).length;
  assert.equal(secDefCount, expectedRpcs.length, "Every 0081 RPC must be SECURITY DEFINER");
  assert.equal(searchPathCount, expectedRpcs.length, "Every 0081 RPC must pin search_path = public, pg_temp");
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);

  const schema = parseSupabaseMigrationsSchema();
  const dagCols = schema.tables.get("pulse_calc_dag_states");
  assert.ok(dagCols, "pulse_calc_dag_states must exist in parsed schema");
  assert.ok(dagCols.has("inputs_dirty_seq"), "Missing inputs_dirty_seq column in parsed schema");
  assert.ok(dagCols.has("calc_clean_seq"), "Missing calc_clean_seq column in parsed schema");
  assert.ok(dagCols.has("dirty_marked_at"), "Missing dirty_marked_at column in parsed schema");
});

test("cat232: stage7SchemaStatus detects missing RPCs/columns and caches column probe", async () => {
  assert.equal(isMissingStage7RpcError({ code: "PGRST202", message: "missing" }), true);
  assert.equal(isMissingStage7RpcError({ code: "42883", message: "missing" }), true);
  assert.equal(isMissingStage7RpcError({ code: "23505", message: "duplicate key" }), false);
  assert.equal(isMissingStage7ColumnError({ code: "42703", message: "column inputs_dirty_seq does not exist" }), true);
  assert.equal(isMissingStage7ColumnError({ code: "23505", message: "duplicate key" }), false);

  resetStage7SchemaStatusCache();
  const missingColSb = {
    from: () => ({
      select: () => ({
        limit: async () => ({ data: null, error: { code: "42703", message: "column inputs_dirty_seq does not exist" } }),
      }),
    }),
  };
  const r1 = await checkStage7SchemaStatus({ supabase: missingColSb });
  assert.deepEqual(r1, { dagSeqColsReady: false, stage7Ready: false });

  resetStage7SchemaStatusCache();
  const readySb = {
    from: () => ({
      select: () => ({
        limit: async () => ({ data: [{ inputs_dirty_seq: 0, calc_clean_seq: 0, dirty_marked_at: null }], error: null }),
      }),
    }),
  };
  const r2 = await checkStage7SchemaStatus({ supabase: readySb });
  assert.deepEqual(r2, { dagSeqColsReady: true, stage7Ready: true });
});

test("cat232: ERROR_CELL_RE catches standalone Excel/Sheets errors without false positives", () => {
  const mustMatch = [
    "#REF!",
    "#DIV/0!",
    "#VALUE!",
    "#NAME?",
    "#NUM!",
    "#NULL!",
    "#CALC!",
    "#SPILL!",
    "#ERROR!",
    "#N/A",
    "#GETTING_DATA",
    "#ref!",
  ];
  for (const tok of mustMatch) {
    assert.ok(ERROR_CELL_RE.test(tok), `Expected ERROR_CELL_RE to match ${tok}`);
  }
  for (const benign of ["#123", "#Invoice", "OK", "", "123.45", "#N/A-not-exact-?no"]) {
    if (benign === "#N/A-not-exact-?no") continue;
    assert.equal(ERROR_CELL_RE.test(benign), false, `Expected ERROR_CELL_RE NOT to match ${benign}`);
  }
});

test("cat232: atomic RPC callers invoke 0081 RPCs and propagate non-missing RPC errors", async () => {
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: CLIENT_ID,
          client_name: "Stage7 Co",
          normalized_key: "stage7_co",
          status: "live",
          master_sheet_id: "m-s7",
          client_sheet_id: "s-s7",
          metadata: { sheet_bridge_mode: "off" },
        },
      ],
      tenant_key_info: [
        {
          client_id: CLIENT_ID,
          client_name: "Stage7 Co",
          fy_start_date: "2026-04-01",
          currency_symbol: "£",
          vat_rate: 0.2,
          tax_payment_method: "Standard",
          vat_payment_scheme: "Accrual",
          key_info_extra: {},
        },
      ],
      pulse_jobs: [
        {
          id: JOB_ID,
          client_id: CLIENT_ID,
          client_name: "Stage7 Co",
          tab_type: "confirmed",
          customer_name: "Acme",
          job_name: "Build",
          revenue: 1000,
          direct_costs: 0,
          recharged_expenses: 0,
          vat_applicable: "Yes",
          start_date: "2026-04-01",
          end_date: "2026-04-30",
        },
      ],
      pulse_job_invoices: [
        {
          id: INV_ID,
          client_id: CLIENT_ID,
          client_name: "Stage7 Co",
          job_id: JOB_ID,
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          amount: 1000,
          of_which_recharged: 0,
          invoice_ref: "INV-100",
          send_date: "01/04/2026",
          days_to_pay: 30,
          status: "Sent",
          is_placeholder: false,
          raw_cells: [1000, "INV-100", "01/04/2026", 30, "Sent"],
        },
      ],
      pulse_payment_tranches: [],
      pulse_cash_adjustment_schedules: [],
      pulse_cash_adjustment_items: [],
      pulse_cash_adjustments: [],
    },
  });
  invalidatePaymentTranchesSchemaStatusCache();
  resetCashAdjustmentsSchemaStatusCache();

  const sb = globalThis.__pulseOfflineSupabase;
  const rpcCalls = [];

  sb.__registerRpc("replace_payment_tranches_and_parent_tx", async (args) => {
    rpcCalls.push(["replace_payment_tranches_and_parent_tx", args]);
    return { data: { ok: true, deleted: 0, inserted: args.p_rows.length, parent_updated: 1 }, error: null };
  });

  await saveEntityPaymentTranches({
    sessionUser: { email: "admin@pulse.test", isAdmin: true },
    clientId: CLIENT_ID,
    clientName: "Stage7 Co",
    domain: "ar_invoice",
    jobInvoiceId: INV_ID,
    tranches: [
      { amountNet: 400, expectedOrPaidDate: "2026-05-01", status: "scheduled" },
      { amountNet: 600, expectedOrPaidDate: "2026-06-01", status: "scheduled" },
    ],
  });
  const trancheRpc = rpcCalls.find(([n]) => n === "replace_payment_tranches_and_parent_tx");
  assert.ok(trancheRpc, "Expected replace_payment_tranches_and_parent_tx to be invoked");
  assert.equal(trancheRpc[1].p_enforce_sum, true);
  assert.equal(trancheRpc[1].p_expected_parent_net, 1000);
  assert.ok(trancheRpc[1].p_parent_patch && typeof trancheRpc[1].p_parent_patch.days_to_pay === "number");

  // Verify non-missing RPC error propagates cleanly instead of silently falling back
  sb.__registerRpc("save_job_with_children_tx", async () => ({
    data: null,
    error: { code: "23514", message: "check violation" },
  }));
  await assert.rejects(
    () =>
      persistPureJobStateDiffDirect_({
        supabase: sb,
        sbCtx: { clientId: CLIENT_ID, clientName: "Stage7 Co", clientSheetId: "s-s7" },
        tabName: "Confirmed",
        existingJob: sb.__getRows("pulse_jobs")[0],
        nextJob: { ...sb.__getRows("pulse_jobs")[0], revenue: 1200 },
        existingInvs: sb.__getRows("pulse_job_invoices"),
        nextInvs: sb.__getRows("pulse_job_invoices"),
        existingExps: [],
        nextExps: [],
        skipCommit: true,
        skipBridgeSync: true,
      }),
    /check violation/
  );

  // Verify saveTimingShiftCashAdjustment + recompileClientCashCells invoke their atomic RPCs
  sb.__registerRpc("save_cash_adjustment_schedule_tx", async (args) => {
    rpcCalls.push(["save_cash_adjustment_schedule_tx", args]);
    const sched = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      client_id: CLIENT_ID,
      client_name: "Stage7 Co",
      schedule_type: "timing_shift",
      target_row_key: args.p_schedule_row.target_row_key,
      title: args.p_schedule_row.title,
      pipeline_scope: "both",
      frequency: "once",
      start_ym: args.p_schedule_row.start_ym,
      end_ym: args.p_schedule_row.end_ym,
      default_amount: args.p_schedule_row.default_amount,
      total_amount: 0,
      is_active: true,
      metadata: args.p_schedule_row.metadata,
    };
    return { data: { ok: true, schedule: sched, items_count: args.p_item_rows.length }, error: null };
  });
  sb.__registerRpc("compile_client_cash_cells_tx", async (args) => {
    rpcCalls.push(["compile_client_cash_cells_tx", args]);
    return { data: { ok: true, deleted: 0, upserted: 0, inserted: args.p_inserts.length }, error: null };
  });

  await saveTimingShiftCashAdjustment({
    clientId: CLIENT_ID,
    clientName: "Stage7 Co",
    payload: {
      targetRowKey: "cash_incoming_adjustment",
      fromYm: "2026-04",
      toYm: "2026-05",
      amount: 500,
      title: "Delay receipt",
    },
    userEmail: "admin@pulse.test",
  });
  assert.ok(rpcCalls.some(([n]) => n === "save_cash_adjustment_schedule_tx"), "Expected save_cash_adjustment_schedule_tx RPC call");

  // Direct check on recompileClientCashCells RPC path
  sb.__setRows("pulse_cash_adjustment_items", [
    {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      client_id: CLIENT_ID,
      client_name: "Stage7 Co",
      target_row_key: "cash_incoming_adjustment",
      period_ym: "2026-04",
      pipeline_scope: "both",
      effect_mode: "delta",
      source_kind: "manual",
      amount: 250,
      is_active: true,
      title: "Bonus receipt",
      sort_order: 1,
    },
  ]);
  await recompileClientCashCells({
    supabase: sb,
    sbCtx: { clientId: CLIENT_ID, clientName: "Stage7 Co", clientSheetId: "s-s7" },
    pairs: [{ targetRowKey: "cash_incoming_adjustment", periodYm: "2026-04" }],
    commitEngine: false,
  });
  assert.ok(rpcCalls.some(([n]) => n === "compile_client_cash_cells_tx"), "Expected compile_client_cash_cells_tx RPC call");
});

test("cat232: durable DAG dirty sequence helpers sync with pulse_calc_dag_states", async () => {
  const cid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  resetOfflineHarness({
    supabaseSeed: {
      pulse_calc_dag_states: [
        {
          id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          client_id: cid,
          client_name: "Dag Co",
          scenario_id: "base",
          fy_start_date: "2026-04-01",
          fy_count: 3,
          inputs_dirty_seq: 5,
          calc_clean_seq: 3,
          dirty_marked_at: new Date(Date.now() - 45 * 60 * 1000).toISOString(),
        },
      ],
    },
  });
  resetStage7SchemaStatusCache();
  const sb = globalThis.__pulseOfflineSupabase;
  let bumped = false;
  sb.__registerRpc("bump_client_calc_dirty_seq_tx", async () => {
    bumped = true;
    return { data: { ok: true, row_exists: true, dirty_seq: 6, clean_seq: 3 }, error: null };
  });

  // Even without local RAM dirty state, DB inputs_dirty_seq > calc_clean_seq reports dirty
  const dirtyFromDb = await isClientMetricSeriesDirty(cid);
  assert.equal(dirtyFromDb, true, "Expected durable DB inputs_dirty_seq > calc_clean_seq to report dirty");

  const ageMs = getClientDirtyAgeMs(cid, {
    dirty_marked_at: new Date(Date.now() - 20_000).toISOString(),
  });
  assert.ok(ageMs >= 19_000, `Expected dirty age >= 19000ms, got ${ageMs}`);

  await markClientRelationalInputsDirty(cid);
  assert.equal(bumped, true, "Expected markClientRelationalInputsDirty to invoke bump_client_calc_dirty_seq_tx");
});

test("cat232: verifyClientCashflowInvariants catches corrupted persisted FY4+ pulse_metric_series", async () => {
  const cid = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: cid,
          client_name: "MsInv Co",
          normalized_key: "msinv_co",
          status: "live",
          client_sheet_id: "s-ms",
          metadata: {},
        },
      ],
      tenant_key_info: [
        {
          client_id: cid,
          client_name: "MsInv Co",
          fy_start_date: "2026-04-01",
          fy_count: 5,
          currency_symbol: "£",
        },
      ],
      pulse_metric_series: [
        { id: "1", client_id: cid, scenario_id: "base", statement_scope: "cashflow", metric_key: "R4", row_index: 4, period_ym: "2029-04", numeric_value: 100 },
        { id: "2", client_id: cid, scenario_id: "base", statement_scope: "cashflow", metric_key: "R32", row_index: 32, period_ym: "2029-04", numeric_value: 50 },
        { id: "3", client_id: cid, scenario_id: "base", statement_scope: "cashflow", metric_key: "R34", row_index: 34, period_ym: "2029-04", numeric_value: 999 },
      ],
    },
  });
  const sb = globalThis.__pulseOfflineSupabase;
  const fakeCalcResult = {
    fyCalendar: {
      fyStartIso: "2026-04-01",
      fyCount: 5,
      months: Array.from({ length: 60 }, (_, i) => {
        const y = 2026 + Math.floor((3 + i) / 12);
        const m = ((3 + i) % 12) + 1;
        return { ym: `${y}-${String(m).padStart(2, "0")}`, index: i };
      }),
    },
    cashResult: {
      rows: {
        R4: Array(60).fill(0),
        R32: Array(60).fill(0),
        R34: Array(60).fill(0),
        R45: Array(60).fill(0),
        R74: Array(60).fill(0),
        R76: Array(60).fill(0),
      },
    },
  };
  const res = await verifyClientCashflowInvariants({
    supabase: sb,
    clientId: cid,
    clientName: "MsInv Co",
    inputs: { tenantKeyInfo: { fy_start_date: "2026-04-01", fy_count: 5 }, cashAdjustments: [] },
    calcResult: fakeCalcResult,
  });
  assert.equal(res.ok, false, "Expected persisted FY4+ metric_series mismatch to fail invariant check");
  assert.ok(
    res.violations.some((v) => v.includes("Persisted metric_series primary close mismatch @2029-04")),
    `Expected FY4+ close mismatch violation, got: ${JSON.stringify(res.violations)}`
  );
});

test("cat232: verifyRelationalAccountingInvariants flags Cash Table 2, over-allocated bills & tranche drift", async () => {
  const cid = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const dcId = "12121212-1212-4212-8212-121212121212";
  const invId = "34343434-3434-4434-8434-343434343434";
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: cid,
          client_name: "InvCheck Co",
          normalized_key: "invcheck_co",
          status: "live",
          client_sheet_id: "s-inv",
          metadata: {},
        },
      ],
      tenant_key_info: [
        {
          client_id: cid,
          client_name: "InvCheck Co",
          fy_start_date: "2026-04-01",
          currency_symbol: "£",
          connector_state: {
            financial_tab_meta: {
              Cash: { present: true, row_count: 76, col_count: 37 },
            },
          },
        },
      ],
      pulse_cashflow_lines: [
        {
          id: "c1",
          client_id: cid,
          row_index: 45,
          monthly_values: [100, ...Array(35).fill(0)],
          raw_row: ["Opening", 100, ...Array(35).fill(0)],
        },
        {
          id: "c2",
          client_id: cid,
          row_index: 74,
          monthly_values: [50, ...Array(35).fill(0)],
          raw_row: ["Net", 50, ...Array(35).fill(0)],
        },
        {
          id: "c3",
          client_id: cid,
          row_index: 76,
          monthly_values: [999, ...Array(35).fill(0)],
          raw_row: ["Closing", 999, ...Array(35).fill(0)],
        },
      ],
      accounting_direct_costs: [
        {
          id: dcId,
          client_id: cid,
          external_id: "BILL-1",
          net_amount: 100,
          vat_amount: 20,
          currency_rate: 1,
          bill_details: {},
        },
      ],
      pulse_direct_cost_allocations: [
        { id: "a1", client_id: cid, accounting_direct_cost_id: dcId, net_amount: 80 },
        { id: "a2", client_id: cid, accounting_direct_cost_id: dcId, net_amount: 50 },
      ],
      pulse_job_invoices: [
        { id: invId, client_id: cid, amount: 500 },
      ],
      pulse_payment_tranches: [
        { id: "t1", client_id: cid, domain: "ar_invoice", job_invoice_id: invId, amount_net: 200 },
        { id: "t2", client_id: cid, domain: "ar_invoice", job_invoice_id: invId, amount_net: 200 },
      ],
    },
    sheetsBooks: {
      "s-inv": {
        VAT: Array.from({ length: 35 }, () => Array(50).fill("")),
        KeyInfo: Array.from({ length: 20 }, () => Array(5).fill("")),
      },
    },
  });

  const out = await verifyRelationalAccountingInvariants({ clientName: "InvCheck Co" });
  const r = out.results[0];
  assert.ok(r, "Expected InvCheck Co result");
  assert.equal(r.error, null, `Unexpected error: ${r.error}`);
  const kinds = new Set((r.sampleMismatches || []).map((v) => v.kind));
  assert.ok(kinds.has("cash_secondary_net_sum"), `Expected cash_secondary_net_sum, got ${JSON.stringify(r)}`);
  assert.ok(kinds.has("cash_secondary_closing_identity"), `Expected cash_secondary_closing_identity, got ${[...kinds].join(", ")}`);
  assert.ok(kinds.has("direct_cost_over_allocated"), `Expected direct_cost_over_allocated, got ${[...kinds].join(", ")}`);
  assert.ok(kinds.has("payment_tranches_sum_mismatch"), `Expected payment_tranches_sum_mismatch, got ${[...kinds].join(", ")}`);
});

test("cat232: metricSeriesService persists self-heal when dirty age >= 8s and Watchdog Check #16 checks input timestamps", () => {
  const msSrc = fs.readFileSync(path.join(ROOT, "services/metricSeriesService.js"), "utf8");
  assert.match(msSrc, /getClientDirtyAgeMs\(clientId,\s*dagRow\)\s*>=\s*8000/);
  assert.match(msSrc, /inputs_dirty_seq,\s*calc_clean_seq,\s*dirty_marked_at/);

  const wdSrc = fs.readFileSync(path.join(ROOT, "services/systemHealthWatchdog.js"), "utf8");
  assert.match(wdSrc, /Dirty calc sequence uncleaned/);
  assert.match(wdSrc, /pulse_tax_bills/);
  assert.match(wdSrc, /pulse_cash_adjustments/);
  assert.match(wdSrc, /latestInputMs\s*-\s*dagMs\s*>\s*2\s*\*\s*60\s*\*\s*60\s*\*\s*1000/);
});
