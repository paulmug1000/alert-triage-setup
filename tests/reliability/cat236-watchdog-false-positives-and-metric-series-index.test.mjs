import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeSyntheticUuid, makeClientRowRecord, buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";

const { SYSTEM_VERSION } = await import("../../config/version.js");
const {
  resolvePendingAutomationEpisodeStartMs_,
  collectAndPersistSystemIntegrityTelemetry,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");
const {
  countPersistedStatementsVsCalcDrift,
  verifyClientCashflowInvariants,
} = await import("../../services/cashflowInvariantsService.js");
const {
  loadPureRelationalInputs,
  runPureRelationalCalculation,
} = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { resetStage7SchemaStatusCache } = await import("../../services/stage7SchemaStatus.js");
const { resetPulseAlertsSchemaStatusCache } = await import("../../services/pulseAlertsSchemaStatus.js");
const { resetApPhase1SchemaStatusCache } = await import("../../services/apTimingAndAllocationsSchemaStatus.js");
const { reconcileClientOperatingInputsFromGrids } = await import("../../services/relationalInputsService.js");
const { invalidateSheetContextCache, resolveSupabaseSheetContext } = await import("../../services/masterEngineService.js");

function wrapSupabaseWithOrderSpy(rawSb) {
  const orderCalls = [];
  const proxy = new Proxy(rawSb, {
    get(target, prop, receiver) {
      if (prop === "from") {
        return (tableName) => {
          const qb = target.from(tableName);
          const wrapBuilder = (builder) =>
            new Proxy(builder, {
              get(bTarget, bProp) {
                if (bProp === "order") {
                  return (col, opts) => {
                    orderCalls.push({ table: tableName, col, ascending: opts?.ascending !== false });
                    return wrapBuilder(bTarget.order(col, opts));
                  };
                }
                const val = Reflect.get(bTarget, bProp, bTarget);
                if (typeof val === "function") {
                  return (...args) => {
                    const out = val.apply(bTarget, args);
                    return out === bTarget ? wrapBuilder(out) : out;
                  };
                }
                return val;
              },
            });
          return wrapBuilder(qb);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { sb: proxy, orderCalls };
}

function buildStatementsFromCalc(clientId, calcResult, updatedAtIso) {
  const rows = [];
  let seq = 1;
  const dashRows = calcResult?.dashboardResult?.rows || {};
  for (let r = 2; r <= 54; r++) {
    const arr = dashRows[`R${r}`];
    if (!Array.isArray(arr)) continue;
    rows.push({
      id: makeSyntheticUuid(236100 + seq++),
      client_id: clientId,
      statement_type: "dashboard",
      row_index: r,
      fy1_months: arr.slice(0, 12),
      fy2_months: arr.slice(12, 24),
      fy3_months: arr.slice(24, 36),
      updated_at: updatedAtIso,
    });
  }
  const perfRows = calcResult?.performanceResult?.rows || {};
  for (const [k, arr] of Object.entries(perfRows)) {
    const m = /^R(\d+)$/.exec(k);
    if (!m || !Array.isArray(arr)) continue;
    const r = Number(m[1]);
    if (r <= 1) continue;
    rows.push({
      id: makeSyntheticUuid(236100 + seq++),
      client_id: clientId,
      statement_type: "performance",
      row_index: r,
      fy1_months: arr.slice(0, 12),
      fy2_months: arr.slice(12, 24),
      fy3_months: arr.slice(24, 36),
      updated_at: updatedAtIso,
    });
  }
  return rows;
}

function buildCashRowsFromCalc(clientId, calcResult) {
  const rows = [];
  const cashMap = calcResult?.cashResult?.rows || {};
  for (let r = 4; r <= 76; r++) {
    const arr = cashMap[`R${r}`];
    if (!Array.isArray(arr)) continue;
    rows.push({
      id: makeSyntheticUuid(236500 + r),
      client_id: clientId,
      row_index: r,
      monthly_values: arr.slice(0, 36),
    });
  }
  return rows;
}

test("cat236.1: SYSTEM_VERSION >= 3.136 and static contract removes .order('id') on pulse_metric_series, aligns error-token probes with 0085 partial indexes, and hardens restore inserts", () => {
  assert.ok(Number(SYSTEM_VERSION) >= 3.136, `Expected SYSTEM_VERSION >= 3.136, got ${SYSTEM_VERSION}`);
  const appRoot = process.cwd();
  for (const rel of [
    "services/systemHealthWatchdog.js",
    "services/cashflowInvariantsService.js",
    "scripts/verify-stage-live-fleet.mjs",
    "pages/api/pma/master-engine.js",
    "services/weeklyCashflowEngine.js",
    "services/pipelineSnapshotsService.js",
    "services/proactiveAdvisoryAndActionChecks.js",
    "services/taxSetupService.js",
  ]) {
    const src = fs.readFileSync(path.join(appRoot, rel), "utf8");
    assert.match(src, /fetchPaginatedMetricSeriesByScopes/, `${rel} must use fetchPaginatedMetricSeriesByScopes`);
    assert.doesNotMatch(
      src,
      /\.from\(\s*["']pulse_metric_series["']\s*\)[\s\S]{0,400}\.order\(\s*["']id["']/,
      `${rel} must not paginate pulse_metric_series with .order("id")`
    );
  }
  const mig0085Path = path.join(appRoot, "supabase/migrations/0085_watchdog_error_text_partial_indexes.sql");
  assert.ok(fs.existsSync(mig0085Path), "0085_watchdog_error_text_partial_indexes.sql must exist");
  const mig0085 = fs.readFileSync(mig0085Path, "utf8");
  for (const idxName of [
    "idx_pulse_metric_series_client_text_pattern",
    "idx_pulse_pl_adjustments_client_acct_pattern",
    "idx_pulse_outg_period_txns_client_cat_pattern",
    "idx_pulse_outg_period_txns_client_sup_pattern",
  ]) {
    assert.ok(mig0085.includes(idxName), `0085 migration must declare ${idxName}`);
  }
  const mig0085SqlBody = mig0085.replace(/^\s*--.*$/gm, "");
  assert.equal((mig0085SqlBody.match(/text_pattern_ops/g) || []).length, 4, "0085 migration must use text_pattern_ops on all 4 partial indexes");

  const watchdogSrc = fs.readFileSync(path.join(appRoot, "services/systemHealthWatchdog.js"), "utf8");
  assert.match(watchdogSrc, /probeMetricSeriesErrorsForClient_\(/, "watchdog must call probeMetricSeriesErrorsForClient_");
  assert.match(watchdogSrc, /\.like\(\s*["']text_value["']\s*,\s*["']#%["']\s*\)/, "watchdog must use .like('text_value', '#%')");
  assert.match(watchdogSrc, /\.or\(\s*["']category\.like\.#%,supplier_desc\.like\.#%["']\s*\)/, "watchdog must use .or('category.like.#%,supplier_desc.like.#%')");
  assert.match(watchdogSrc, /\.like\(\s*["']account_name["']\s*,\s*["']#%["']\s*\)/, "watchdog must use .like('account_name', '#%')");
  assert.doesNotMatch(watchdogSrc, /\.ilike\(\s*["']text_value["']\s*,\s*["']#%["']\s*\)/, "watchdog must not use .ilike('text_value', '#%')");

  const backupSrc = fs.readFileSync(path.join(appRoot, "services/supabaseBackupService.js"), "utf8");
  assert.match(
    backupSrc,
    /\.from\(\s*["']pulse_note_replies["']\s*\)\.insert\(stampedReplies\.slice\(i,\s*i\s*\+\s*200\),\s*\{\s*defaultToNull:\s*false\s*\}\)/,
    "supabaseBackupService.js must pass { defaultToNull: false } on pulse_note_replies restore insert"
  );
  assert.match(
    backupSrc,
    /\.from\(tbl\)\.insert\(stampedExtra\.slice\(i,\s*i\s*\+\s*200\),\s*\{\s*defaultToNull:\s*false\s*\}\)/,
    "supabaseBackupService.js must pass { defaultToNull: false } on CLIENT_NAME_BACKUP_TABLES restore insert"
  );

  const reconSrc = fs.readFileSync(path.join(appRoot, "services/relationalInputsReconcileAndParityService.js"), "utf8");
  const preserveIdx = reconSrc.indexOf("preserveContractorEntriesPhase1Meta({");
  const deleteObsIdx = reconSrc.indexOf('supabase.from("pulse_contractor_entries").delete()');
  const insertIdx = reconSrc.indexOf('supabase.from("pulse_contractor_entries").insert(toInsert');
  assert.ok(preserveIdx > 0, "relationalInputsReconcileAndParityService.js must call preserveContractorEntriesPhase1Meta");
  assert.ok(preserveIdx < deleteObsIdx && preserveIdx < insertIdx, "preserveContractorEntriesPhase1Meta must run before deleting obsIds and inserting toInsert");
});

test("cat236.2: watchdog & cashflowInvariantsService paginate pulse_metric_series via composite index order across >1000 rows and still detect real drift", async () => {
  const clientId = makeSyntheticUuid(236001);
  const nowIso = new Date().toISOString();
  const metricSeriesSeed = [];
  // Seed >1,000 rows under dashboard so pagination is exercised, plus a real drifted cell on R12@2025-07
  for (let i = 0; i < 1050; i++) {
    const isDriftCell = i === 0;
    const rn = isDriftCell ? 12 : 100 + (i % 50);
    const periodYm = `2025-${String((i % 12) + 1).padStart(2, "0")}`;
    const mk = isDriftCell ? "R12" : `EXTRA_${String(i).padStart(4, "0")}`;
    metricSeriesSeed.push({
      id: makeSyntheticUuid(237000 + i),
      client_id: clientId,
      scenario_id: "base",
      statement_scope: "dashboard",
      metric_key: mk,
      product_line_key: "",
      row_index: rn,
      period_ym: isDriftCell ? "2025-07" : periodYm,
      numeric_value: isDriftCell ? 500 : 1,
      text_value: null,
    });
  }
  // Core scopes required by Stage 5
  metricSeriesSeed.push(
    {
      id: makeSyntheticUuid(238501),
      client_id: clientId,
      scenario_id: "base",
      statement_scope: "performance",
      metric_key: "R5",
      product_line_key: "",
      row_index: 5,
      period_ym: "2025-07",
      numeric_value: 100,
      text_value: null,
    },
    {
      id: makeSyntheticUuid(238502),
      client_id: clientId,
      scenario_id: "base",
      statement_scope: "cashflow",
      metric_key: "R76",
      product_line_key: "",
      row_index: 76,
      period_ym: "2025-07",
      numeric_value: 999,
      text_value: null,
    },
    {
      id: makeSyntheticUuid(238503),
      client_id: clientId,
      scenario_id: "base",
      statement_scope: "vat",
      metric_key: "R4",
      product_line_key: "",
      row_index: 4,
      period_ym: "2025-07",
      numeric_value: 0,
      text_value: null,
    }
  );

  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName: "IndexOrder Co",
          clientSheetId: "sb-idx-order",
          masterSheetId: "sb-master-idx",
          modes: { sheet_bridge_mode: "off", alerts_exec_mode: "legacy" },
        }),
      ],
      client_setup_state: [{ client_name: "IndexOrder Co", setup_status: "live" }],
      tenant_key_info: [
        {
          id: makeSyntheticUuid(236002),
          client_id: clientId,
          client_name: "IndexOrder Co",
          fy_start_date: "2025-07-01",
          fy_count: 3,
          sheet_fy_start_date: "2025-07-01",
        },
      ],
      pulse_jobs: [],
      pulse_financial_statements: [
        {
          id: makeSyntheticUuid(236003),
          client_id: clientId,
          statement_type: "dashboard",
          row_index: 12,
          fy1_months: [1000],
          fy2_months: [],
          fy3_months: [],
          updated_at: nowIso,
        },
        {
          id: makeSyntheticUuid(236004),
          client_id: clientId,
          statement_type: "performance",
          row_index: 5,
          fy1_months: [100],
          fy2_months: [],
          fy3_months: [],
          updated_at: nowIso,
        },
      ],
      pulse_cashflow_lines: [{ id: makeSyntheticUuid(236005), client_id: clientId, row_index: 76, monthly_values: [999] }],
      pulse_vat_schedules: [{ id: makeSyntheticUuid(236006), client_id: clientId, row_index: 4, fy1_months: [0], fy2_months: [], fy3_months: [] }],
      pulse_calc_dag_states: [
        {
          id: makeSyntheticUuid(236007),
          client_id: clientId,
          scenario_id: "base",
          fy_start_date: "2025-07-01",
          fy_count: 3,
          computed_at: nowIso,
          updated_at: nowIso,
          inputs_dirty_seq: 0,
          calc_clean_seq: 0,
          dirty_marked_at: null,
        },
      ],
      pulse_metric_series: metricSeriesSeed,
    },
  });
  resetStage7SchemaStatusCache();
  resetPulseAlertsSchemaStatusCache();
  invalidateSystemHealthCache();

  const { sb, orderCalls } = wrapSupabaseWithOrderSpy(globalThis.__pulseOfflineSupabase);
  const telemetry = await collectAndPersistSystemIntegrityTelemetry({ sb });
  await verifyClientCashflowInvariants({ supabase: sb, clientId, clientName: "IndexOrder Co" });

  const msOrderById = orderCalls.filter((c) => c.table === "pulse_metric_series" && c.col === "id");
  assert.equal(msOrderById.length, 0, `Expected zero .order("id") calls on pulse_metric_series, got ${JSON.stringify(msOrderById)}`);
  assert.ok(
    orderCalls.some((c) => c.table === "pulse_metric_series" && c.col === "metric_key"),
    "Expected composite-key ordering starting with metric_key on pulse_metric_series"
  );
  assert.ok(
    telemetry.stage5HealthIssues.some(
      (i) => i.clientName === "IndexOrder Co" && i.kind === "metric_series_statement_drift"
    ),
    "Expected real metric_series_statement_drift to be detected across >1,000 paginated rows"
  );
});

test("cat236.3: Check #16 ignores non-financial pulse_jobs.updated_at lag when Stage 7 sequences are clean and persisted outputs match, but flags genuine stale outputs", async () => {
  const clientId = makeSyntheticUuid(236011);
  const dagMs = Date.now() - 10 * 3600 * 1000;
  const dagIso = new Date(dagMs).toISOString();
  const jobTouchIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();

  const baseSeed = {
    clients: [
      makeClientRowRecord({
        clientId,
        clientName: "DagLag Co",
        clientSheetId: "sb-dag-lag",
        masterSheetId: "sb-master-dag",
        modes: { sheet_bridge_mode: "off", alerts_exec_mode: "legacy" },
      }),
    ],
    client_setup_state: [{ client_name: "DagLag Co", setup_status: "live" }],
    tenant_key_info: [
      {
        id: makeSyntheticUuid(236012),
        client_id: clientId,
        client_name: "DagLag Co",
        fy_start_date: "2025-07-01",
        fy_count: 3,
        sheet_fy_start_date: "2025-07-01",
      },
    ],
    pulse_jobs: [
      {
        id: makeSyntheticUuid(236013),
        client_id: clientId,
        client_name: "DagLag Co",
        tab_type: "confirmed",
        sheet_row_num: 2,
        customer_name: "Acme",
        job_name: "Build",
        revenue: 12000,
        direct_costs: 0,
        vat_applicable: "No",
        job_type: "Project",
        start_date: "2025-07-01",
        end_date: "2025-07-31",
        extra_fields: { _calcs: { tab: { 0: { 74: 12000 } } } },
        created_at: dagIso,
        updated_at: jobTouchIso, // 10h newer than dag.computed_at (e.g. _calcs metadata sync)
      },
    ],
    pulse_calc_dag_states: [
      {
        id: makeSyntheticUuid(236014),
        client_id: clientId,
        scenario_id: "base",
        fy_start_date: "2025-07-01",
        fy_count: 3,
        computed_at: dagIso,
        updated_at: dagIso,
        inputs_dirty_seq: 5,
        calc_clean_seq: 5,
        dirty_marked_at: null,
      },
    ],
    pulse_job_period_recognitions: [
      {
        id: makeSyntheticUuid(236015),
        client_id: clientId,
        job_id: makeSyntheticUuid(236013),
        scenario_id: "base",
        period_ym: "2025-07",
      },
    ],
    pulse_metric_series: [
      { id: makeSyntheticUuid(236016), client_id: clientId, scenario_id: "base", statement_scope: "dashboard", metric_key: "R2", row_index: 2, period_ym: "2025-07", numeric_value: 0 },
      { id: makeSyntheticUuid(236017), client_id: clientId, scenario_id: "base", statement_scope: "performance", metric_key: "R2", row_index: 2, period_ym: "2025-07", numeric_value: 0 },
      { id: makeSyntheticUuid(236018), client_id: clientId, scenario_id: "base", statement_scope: "cashflow", metric_key: "R4", row_index: 4, period_ym: "2025-07", numeric_value: 0 },
      { id: makeSyntheticUuid(236019), client_id: clientId, scenario_id: "base", statement_scope: "vat", metric_key: "R4", row_index: 4, period_ym: "2025-07", numeric_value: 0 },
    ],
    pulse_vat_schedules: [
      { id: makeSyntheticUuid(236020), client_id: clientId, row_index: 4, fy1_months: [0], fy2_months: [], fy3_months: [] },
    ],
  };

  resetOfflineHarness({ supabaseSeed: baseSeed });
  resetStage7SchemaStatusCache();
  resetPulseAlertsSchemaStatusCache();
  invalidateSystemHealthCache();

  const sb = globalThis.__pulseOfflineSupabase;
  const loadedInputs = await loadPureRelationalInputs(sb, clientId, { clientName: "DagLag Co" });
  const calc = runPureRelationalCalculation(loadedInputs, {
    useStoredRollupDate: true,
    fyCount: 3,
    allowRunRateContinuation: false,
  });

  const stmtRows = buildStatementsFromCalc(clientId, calc, dagIso);
  const cashRows = buildCashRowsFromCalc(clientId, calc);
  sb.__setRows("pulse_financial_statements", stmtRows);
  sb.__setRows("pulse_cashflow_lines", cashRows);

  // Align metric_series to avoid unrelated metric_series_statement_drift noise
  const alignedMs = [];
  let msSeq = 0;
  for (const sr of stmtRows) {
    const pers = [...(sr.fy1_months || []), ...(sr.fy2_months || []), ...(sr.fy3_months || [])];
    for (let i = 0; i < Math.min(36, pers.length); i++) {
      const m = calc.fyCalendar.months[i];
      if (!m?.ym) continue;
      alignedMs.push({
        id: makeSyntheticUuid(239000 + msSeq++),
        client_id: clientId,
        scenario_id: "base",
        statement_scope: sr.statement_type,
        metric_key: `R${sr.row_index}`,
        product_line_key: "",
        row_index: sr.row_index,
        period_ym: m.ym,
        numeric_value: pers[i] === "" || pers[i] == null ? null : Number(pers[i]),
      });
    }
  }
  for (const cr of cashRows) {
    for (let i = 0; i < Math.min(36, cr.monthly_values.length); i++) {
      const m = calc.fyCalendar.months[i];
      if (!m?.ym) continue;
      alignedMs.push({
        id: makeSyntheticUuid(239000 + msSeq++),
        client_id: clientId,
        scenario_id: "base",
        statement_scope: "cashflow",
        metric_key: `R${cr.row_index}`,
        product_line_key: "",
        row_index: cr.row_index,
        period_ym: m.ym,
        numeric_value: cr.monthly_values[i] === "" || cr.monthly_values[i] == null ? null : Number(cr.monthly_values[i]),
      });
    }
  }
  alignedMs.push({
    id: makeSyntheticUuid(239000 + msSeq++),
    client_id: clientId,
    scenario_id: "base",
    statement_scope: "vat",
    metric_key: "R4",
    product_line_key: "",
    row_index: 4,
    period_ym: "2025-07",
    numeric_value: 0,
  });
  sb.__setRows("pulse_metric_series", alignedMs);

  // Case A: Non-financial _calcs metadata touch -> persisted statements match cold calc -> NO stale_calc_dag_state
  const cleanTel = await collectAndPersistSystemIntegrityTelemetry({ sb });
  assert.equal(
    cleanTel.stage5HealthIssues.some((i) => i.clientName === "DagLag Co" && i.kind === "stale_calc_dag_state"),
    false,
    `Non-financial pulse_jobs.updated_at touch must not raise stale_calc_dag_state: ${JSON.stringify(cleanTel.stage5HealthIssues)}`
  );

  // Direct unit check on countPersistedStatementsVsCalcDrift
  assert.equal(
    countPersistedStatementsVsCalcDrift({
      statementsRows: stmtRows,
      cashflowLineRows: cashRows,
      calcResult: calc,
      windowOffsetMonths: 0,
    }).driftCount,
    0
  );

  // Case B: Revenue edited 10h after DAG computed_at without recalc -> MUST raise stale_calc_dag_state
  await sb
    .from("pulse_jobs")
    .update({ revenue: 18000, updated_at: jobTouchIso })
    .eq("id", makeSyntheticUuid(236013));
  resetPulseAlertsSchemaStatusCache();
  invalidateSystemHealthCache();
  const staleTel = await collectAndPersistSystemIntegrityTelemetry({ sb });
  const staleIssue = staleTel.stage5HealthIssues.find(
    (i) => i.clientName === "DagLag Co" && i.kind === "stale_calc_dag_state"
  );
  assert.ok(staleIssue, "Expected stale_calc_dag_state when pulse_jobs.revenue diverged from persisted statements");
  assert.match(staleIssue.detail, /stale cell\(s\)/);
});

test("cat236.4: Check #2d uses current pending_automation episode start (payload.detectedAt / revived history) instead of stale first_seen_at", async () => {
  const nowMs = Date.now();
  const oldIso = new Date(nowMs - 26 * 3600 * 1000).toISOString();
  const recentIso = new Date(nowMs - 30 * 60 * 1000).toISOString();

  // Pure helper assertions
  assert.equal(
    resolvePendingAutomationEpisodeStartMs_({
      first_seen_at: oldIso,
      last_rechecked_at: recentIso,
      payload: { detectedAt: recentIso },
      history: [{ at: recentIso, event: "revived", status: "pending_automation" }],
    }),
    Date.parse(recentIso)
  );
  assert.equal(
    resolvePendingAutomationEpisodeStartMs_({
      first_seen_at: oldIso,
      last_rechecked_at: oldIso,
      payload: {},
      history: [],
    }),
    Date.parse(oldIso)
  );

  // Integration check through collectAndPersistSystemIntegrityTelemetry
  const revivedClientId = makeSyntheticUuid(236031);
  const stuckClientId = makeSyntheticUuid(236032);
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          ...makeClientRowRecord({
            clientId: revivedClientId,
            clientName: "RevivedAlert Co",
            clientSheetId: "sb-revived",
            masterSheetId: "sb-master-rev",
            modes: { sheet_bridge_mode: "off" },
          }),
          alerts_exec_mode: "shadow",
        },
        {
          ...makeClientRowRecord({
            clientId: stuckClientId,
            clientName: "StuckAlert Co",
            clientSheetId: "sb-stuck",
            masterSheetId: "sb-master-stk",
            modes: { sheet_bridge_mode: "off" },
          }),
          alerts_exec_mode: "shadow",
        },
      ],
      client_setup_state: [
        { client_name: "RevivedAlert Co", setup_status: "live" },
        { client_name: "StuckAlert Co", setup_status: "live" },
      ],
      pulse_alerts: [
        {
          id: makeSyntheticUuid(236041),
          client_id: revivedClientId,
          client_name: "RevivedAlert Co",
          status: "pending_automation",
          first_seen_at: oldIso,
          last_rechecked_at: recentIso,
          payload: { detectedAt: recentIso },
          history: [
            { at: oldIso, event: "created", status: "pending_automation" },
            { at: recentIso, event: "revived", status: "pending_automation" },
          ],
        },
        {
          id: makeSyntheticUuid(236042),
          client_id: stuckClientId,
          client_name: "StuckAlert Co",
          status: "pending_automation",
          first_seen_at: oldIso,
          last_rechecked_at: oldIso,
          payload: { detectedAt: oldIso },
          history: [{ at: oldIso, event: "created", status: "pending_automation" }],
        },
      ],
    },
  });
  resetPulseAlertsSchemaStatusCache();
  invalidateSystemHealthCache();

  const tel = await collectAndPersistSystemIntegrityTelemetry({ sb: globalThis.__pulseOfflineSupabase });
  assert.equal(
    tel.pulseAlertsIntegrityIssues.some((i) => i.clientName === "RevivedAlert Co"),
    false,
    "Revived alert 30m into new pending_automation episode must not be flagged overdue"
  );
  const stuckIssue = tel.pulseAlertsIntegrityIssues.find((i) => i.clientName === "StuckAlert Co");
  assert.ok(stuckIssue && stuckIssue.overduePendingCount === 1, "Alert stuck >20h in pending_automation must be flagged overdue");
});

test("cat236.5: reconcileClientOperatingInputsFromGrids normalizes NOT NULL AP columns and preserves override metadata on mixed pulse_contractor_entries inserts", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const row19Id = makeSyntheticUuid(236519);
  const existingEntryId = makeSyntheticUuid(236521);
  const billAppId = "bill-alloc-1";
  const phAppId = "PLACE-EXP-May-26-0001";
  const billNote1 = `{App ID: ${billAppId}}{Amt: 600}{Status: Authorised}{Rec date: 10-May-26}{Pay date: 28-Jul-26}{Description: Contractor A}`;
  const billNote2 = `{App ID: ${billAppId}}{Amt: 400}{Status: Authorised}{Rec date: 10-May-26}{Pay date: 28-Jul-26}{Description: Contractor A}`;
  const phNote = `{App ID: ${phAppId}}{Amt: 250}{Status: Planned}{Rec date: 15-May-26}{Pay date: 28-Jul-26}{Description: Placeholder}`;
  const combinedNote = `${billNote1}\n\n${billNote2}\n\n${phNote}`;

  fixture.tables.pulse_outgoing_items = [
    {
      id: row19Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "contractor",
      sort_order: 19,
      sheet_row_num: 19,
      name: "Contractor A",
      vat_applicable: "No",
      invoice_timing: "Next",
      payment_timing: "Next",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: { "7": 1250 },
      monthly_ym_amounts: { "2026-05": 1250 },
      fy_totals: {},
      raw_scalars: { "0": "Contractor A", "1": "No", "2": "Next", "3": "Next", "4": 1 },
      custom_formulas: {},
      cell_notes: { "7": combinedNote },
      field_formulas: {},
      field_notes: { "ym:2026-05": combinedNote },
    },
  ];
  fixture.tables.pulse_contractor_entries = [
    {
      id: existingEntryId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      outgoing_item_id: row19Id,
      accounting_direct_cost_id: null,
      entry_type: "bill",
      sheet_row_num: 19,
      sheet_col_idx: 7,
      fy_index: 1,
      month_index: 1,
      period_ym: "2026-05",
      block_order: 0,
      external_app_id: billAppId,
      amount: 600,
      status: "Authorised",
      received_date: "10-May-26",
      payment_date: "28-Jul-26",
      description: "Contractor A",
      is_placeholder: false,
      raw_block: billNote1,
      custom_formula: "",
      accounting_line_ids: ["L1"],
      override_payment_date: "2026-06-15",
      override_note: "Early run",
      override_status: "active",
      override_set_by: "admin@pulse.test",
      override_set_at: "2026-12-01T00:00:00.000Z",
      payment_date_source: "override",
      terms_due_date: "2026-07-28",
      commitment_id: null,
    },
  ];

  resetOfflineHarness({ supabaseSeed: fixture.tables });
  resetApPhase1SchemaStatusCache();
  invalidateSheetContextCache();

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const headerRow = new Array(48).fill("");
  headerRow[6] = "Apr 26";
  headerRow[7] = "May 26";
  const outgValues = Array.from({ length: 112 }, () => new Array(48).fill(""));
  outgValues[0] = headerRow;
  outgValues[18][0] = "Contractor A";
  outgValues[18][1] = "No";
  outgValues[18][2] = "Next";
  outgValues[18][3] = "Next";
  outgValues[18][4] = 1;
  outgValues[18][7] = 1250;
  const outgNotesValues = Array.from({ length: 112 }, () => new Array(48).fill(""));
  outgNotesValues[0] = headerRow;
  outgNotesValues[18][7] = combinedNote;

  await reconcileClientOperatingInputsFromGrids(ctx, ["Outgoings", "OutgNotes"], {
    deferClientMetadataUpdate: true,
    skipNotesFkSync: true,
    preloadedGrids: {
      Outgoings: { values_grid: outgValues, formulas_grid: outgValues, notes_grid: { "18:7": combinedNote } },
      OutgNotes: { values_grid: outgNotesValues, formulas_grid: outgNotesValues, notes_grid: {} },
    },
  });

  const sb = globalThis.__pulseOfflineSupabase;
  const rowsAfter = sb.__getRows("pulse_contractor_entries");
  assert.equal(rowsAfter.length, 3, "Expected existing row + 2 inserted rows (second bill split + placeholder)");

  const insertedBill = rowsAfter.find((r) => r.external_app_id === billAppId && r.id !== existingEntryId);
  const insertedPh = rowsAfter.find((r) => r.external_app_id === phAppId);
  assert.ok(insertedBill && insertedPh, "Expected both inserted bill split and placeholder rows");

  assert.deepEqual(insertedBill.accounting_line_ids, ["L1"], "Inserted bill split must preserve accounting_line_ids");
  assert.equal(insertedBill.override_payment_date, "2026-06-15", "Inserted bill split must preserve override_payment_date");
  assert.deepEqual(insertedPh.accounting_line_ids, [], "Inserted placeholder must emit uniform empty array accounting_line_ids");
  assert.equal(insertedPh.override_payment_date, "", "Inserted placeholder must emit uniform empty string override_payment_date");
});

test("cat236.6: pulse_metric_series_errors falls back across all 12 scopes on statement timeout (57014) without suppressing non-timeout errors", async () => {
  const clientId = makeSyntheticUuid(236061);
  const nowIso = new Date().toISOString();
  const baseSeed = {
    clients: [
      makeClientRowRecord({
        clientId,
        clientName: "TimeoutFallback Co",
        clientSheetId: "sb-timeout-fb",
        masterSheetId: "sb-master-tfb",
        modes: { sheet_bridge_mode: "off", alerts_exec_mode: "legacy" },
      }),
    ],
    client_setup_state: [{ client_name: "TimeoutFallback Co", setup_status: "live" }],
    tenant_key_info: [
      {
        id: makeSyntheticUuid(236062),
        client_id: clientId,
        client_name: "TimeoutFallback Co",
        fy_start_date: "2025-07-01",
        fy_count: 3,
        sheet_fy_start_date: "2025-07-01",
      },
    ],
    pulse_jobs: [],
    pulse_financial_statements: [
      { id: makeSyntheticUuid(236063), client_id: clientId, statement_type: "dashboard", row_index: 12, fy1_months: [0], fy2_months: [], fy3_months: [], updated_at: nowIso },
      { id: makeSyntheticUuid(236064), client_id: clientId, statement_type: "performance", row_index: 5, fy1_months: [0], fy2_months: [], fy3_months: [], updated_at: nowIso },
    ],
    pulse_cashflow_lines: [{ id: makeSyntheticUuid(236065), client_id: clientId, row_index: 76, monthly_values: [0] }],
    pulse_vat_schedules: [{ id: makeSyntheticUuid(236066), client_id: clientId, row_index: 4, fy1_months: [0], fy2_months: [], fy3_months: [] }],
    pulse_calc_dag_states: [
      {
        id: makeSyntheticUuid(236067),
        client_id: clientId,
        scenario_id: "base",
        fy_start_date: "2025-07-01",
        fy_count: 3,
        computed_at: nowIso,
        updated_at: nowIso,
        inputs_dirty_seq: 0,
        calc_clean_seq: 0,
        dirty_marked_at: null,
      },
    ],
    pulse_metric_series: [
      { id: makeSyntheticUuid(236071), client_id: clientId, scenario_id: "base", statement_scope: "dashboard", metric_key: "R12", product_line_key: "", row_index: 12, period_ym: "2025-07", numeric_value: 0, text_value: null },
      { id: makeSyntheticUuid(236072), client_id: clientId, scenario_id: "base", statement_scope: "performance", metric_key: "R5", product_line_key: "", row_index: 5, period_ym: "2025-07", numeric_value: 0, text_value: null },
      { id: makeSyntheticUuid(236073), client_id: clientId, scenario_id: "base", statement_scope: "cashflow", metric_key: "R76", product_line_key: "", row_index: 76, period_ym: "2025-07", numeric_value: 0, text_value: null },
      { id: makeSyntheticUuid(236074), client_id: clientId, scenario_id: "base", statement_scope: "vat", metric_key: "R4", product_line_key: "", row_index: 4, period_ym: "2025-07", numeric_value: 0, text_value: null },
      { id: makeSyntheticUuid(236075), client_id: clientId, scenario_id: "base", statement_scope: "outgoings", metric_key: "R19", product_line_key: "", row_index: 19, period_ym: "2025-07", numeric_value: null, text_value: "#REF!" },
    ],
  };

  function wrapPrimaryErrorProxy(rawSb, injectedError) {
    const probedScopes = [];
    const proxy = new Proxy(rawSb, {
      get(target, prop, receiver) {
        if (prop === "from") {
          return (tableName) => {
            const qb = target.from(tableName);
            let sawLikeHash = false;
            let scopeValue = null;
            const wrapBuilder = (builder) =>
              new Proxy(builder, {
                get(bTarget, bProp) {
                  if (bProp === "like") {
                    return (col, val) => {
                      if (tableName === "pulse_metric_series" && col === "text_value" && val === "#%") {
                        sawLikeHash = true;
                      }
                      return wrapBuilder(bTarget.like(col, val));
                    };
                  }
                  if (bProp === "eq") {
                    return (col, val) => {
                      if (tableName === "pulse_metric_series" && col === "statement_scope") {
                        scopeValue = val;
                      }
                      return wrapBuilder(bTarget.eq(col, val));
                    };
                  }
                  if (bProp === "then") {
                    return (resolve, reject) => {
                      if (tableName === "pulse_metric_series" && sawLikeHash) {
                        if (!scopeValue) {
                          return Promise.resolve({ data: null, error: injectedError }).then(resolve, reject);
                        }
                        probedScopes.push(scopeValue);
                      }
                      return bTarget.then(resolve, reject);
                    };
                  }
                  const val = Reflect.get(bTarget, bProp, bTarget);
                  if (typeof val === "function") {
                    return (...args) => {
                      const out = val.apply(bTarget, args);
                      return out === bTarget ? wrapBuilder(out) : out;
                    };
                  }
                  return val;
                },
              });
            return wrapBuilder(qb);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    return { sb: proxy, probedScopes };
  }

  // Case A: Statement timeout (57014) -> falls back across all 12 scopes, 0 telemetryErrors, still catches #REF!
  resetOfflineHarness({ supabaseSeed: baseSeed });
  resetStage7SchemaStatusCache();
  resetPulseAlertsSchemaStatusCache();
  invalidateSystemHealthCache();

  const timeoutWrap = wrapPrimaryErrorProxy(globalThis.__pulseOfflineSupabase, {
    code: "57014",
    message: "canceling statement due to statement timeout",
  });
  const timeoutTel = await collectAndPersistSystemIntegrityTelemetry({ sb: timeoutWrap.sb });
  assert.equal(
    timeoutTel.telemetryErrors.filter((e) => e.check === "pulse_metric_series_errors").length,
    0,
    `Expected 0 pulse_metric_series_errors after 12-scope timeout fallback, got ${JSON.stringify(timeoutTel.telemetryErrors)}`
  );
  const expectedScopes = [
    "performance",
    "pnl",
    "dashboard",
    "cashflow",
    "vat",
    "gp_by_pl",
    "budget",
    "nb_to_find",
    "year0",
    "calcs",
    "outgoings",
    "salaries",
  ];
  assert.deepEqual(
    [...new Set(timeoutWrap.probedScopes)].sort(),
    [...expectedScopes].sort(),
    "Timeout fallback must probe all 12 DB-permitted statement_scope values"
  );
  const errClient = timeoutTel.criticalErrorClients.find((c) => c.clientName === "TimeoutFallback Co");
  assert.ok(
    errClient && errClient.samples.includes("outgoings!R19@2025-07"),
    `Expected #REF! sample outgoings!R19@2025-07 to be detected via fallback, got ${JSON.stringify(timeoutTel.criticalErrorClients)}`
  );

  // Case B: Non-timeout error (42501) -> NOT swallowed, recorded in telemetryErrors without scope fallback
  resetOfflineHarness({ supabaseSeed: baseSeed });
  resetStage7SchemaStatusCache();
  resetPulseAlertsSchemaStatusCache();
  invalidateSystemHealthCache();

  const authErrWrap = wrapPrimaryErrorProxy(globalThis.__pulseOfflineSupabase, {
    code: "42501",
    message: "permission denied for table pulse_metric_series",
  });
  const authErrTel = await collectAndPersistSystemIntegrityTelemetry({ sb: authErrWrap.sb });
  assert.equal(authErrWrap.probedScopes.length, 0, "Non-timeout error must not trigger scope fallback");
  const authTelemErr = authErrTel.telemetryErrors.find((e) => e.check === "pulse_metric_series_errors");
  assert.ok(
    authTelemErr && /permission denied/i.test(authTelemErr.error),
    `Expected non-timeout error to be recorded in telemetryErrors, got ${JSON.stringify(authErrTel.telemetryErrors)}`
  );
});
