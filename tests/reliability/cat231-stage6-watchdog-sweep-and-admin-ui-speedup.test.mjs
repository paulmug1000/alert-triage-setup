import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import { registerHooks } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

const { SYSTEM_VERSION } = await import("../../config/version.js");
const { redisClient } = await import("../../services/redisClient.js");
const {
  PRECOMPUTED_KEY,
  PRECOMPUTED_META_KEY,
  writePrecomputedCache,
} = await import("../../services/triageShared.js");
const {
  getSystemHealthSummary,
  invalidateSystemHealthCache,
  collectAndPersistSystemIntegrityTelemetry,
} = await import("../../services/systemHealthWatchdog.js");
const { waitForQuietWindowBeforeParity_ } = await import("../../pages/api/cron.js");
const { getStage2Status } = await import("../../services/masterEngineAdminService.js");
const triageHandler = (await import("../../pages/api/triage.js")).default;

const ROOT = process.cwd();
const CLIENT_ID_1 = "11111111-1111-4111-8111-111111111111";
const CLIENT_ID_2 = "22222222-2222-4222-8222-222222222222";

test("cat231: SYSTEM_VERSION >= 3.126 and Stage 6 source contracts hold", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.126, `Expected SYSTEM_VERSION >= 3.126, got ${SYSTEM_VERSION}`);

  // Retired client_calc_part shards removed from runFullActiveClientsParityCheck_
  const danSrc = fs.readFileSync(path.join(ROOT, "services/dailyAlertsNotifier.js"), "utf8");
  assert.doesNotMatch(danSrc, /invokeParityWorker_\(\{\s*suiteGroup:\s*"client_calc_part"/);
  assert.match(danSrc, /skipPhase12StageAudits/);
  assert.match(danSrc, /precomputedIntegrityPromise/);

  // Unused system_run_log keys dropped from getSystemHealthSummary
  const wdSrc = fs.readFileSync(path.join(ROOT, "services/systemHealthWatchdog.js"), "utf8");
  assert.doesNotMatch(wdSrc, /"system_run_log:flag_sweep"/);
  assert.doesNotMatch(wdSrc, /"system_run_log:proactive_check"/);

  // rerun_health_checks shares integrityPromise with checkAndNotifyClientParity
  const triageSrc = fs.readFileSync(path.join(ROOT, "pages/api/triage.js"), "utf8");
  assert.match(triageSrc, /includePhase12Reports:\s*true/);
  assert.match(triageSrc, /precomputedIntegrityPromise:\s*integrityPromise/);

  // get_admin_settings_bundle registered in READ_ONLY_ACTIONS, ADMIN_ONLY_TRIAGE_ACTIONS, and SettingsView
  const roMatch = triageSrc.match(/const READ_ONLY_ACTIONS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(roMatch && roMatch[1].includes('"get_admin_settings_bundle"'));
  const adminMatch = triageSrc.match(/const ADMIN_ONLY_TRIAGE_ACTIONS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(adminMatch && adminMatch[1].includes('"get_admin_settings_bundle"'));
  assert.match(triageSrc, /else if \(action === "get_admin_settings_bundle"\)/);

  const settingsSrc = fs.readFileSync(path.join(ROOT, "components/SettingsView.jsx"), "utf8");
  assert.match(settingsSrc, /action:\s*"get_admin_settings_bundle"/);

  // Sweep runner reuses clientTki, _sbCtx, _relProactiveBundle, and batches new alert appends
  const sweepSrc = fs.readFileSync(path.join(ROOT, "services/triageFlagSweepRunnerService.js"), "utf8");
  assert.match(sweepSrc, /appendAlertMemoryRowsBatch/);
  assert.match(sweepSrc, /preloadedBundle:\s*cl\._relProactiveBundle/);
  assert.match(sweepSrc, /clientTki \|\| await loadTenantKeyInfo/);
});

test("cat231: writePrecomputedCache writes :meta, getSystemHealthSummary prefers :meta, falls back to full blob, and caches in Redis", async () => {
  const nowIso = new Date().toISOString();
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: CLIENT_ID_1,
          client_name: "Alpha Co",
          status: "live",
          client_sheet_id: "virtual-alpha",
          metadata: {},
        },
      ],
      client_setup_state: [],
      system_config: [
        {
          key: "supabase_cron_clock",
          value: { lastWebhookReceivedAt: nowIso },
        },
      ],
      sync_schedules: [],
      tenant_key_info: [],
      pulse_execution_logs: [],
      pulse_automation_logs: [],
    },
  });
  invalidateSystemHealthCache();

  const preObj = {
    computedAt: Date.now() - 5 * 60 * 1000,
    alerts: [{ id: "a1" }, { id: "a2" }],
    noActionAlerts: [{ id: "n1" }],
  };
  await writePrecomputedCache(preObj);

  const metaRaw = await redisClient.get(PRECOMPUTED_META_KEY);
  assert.ok(metaRaw, "writePrecomputedCache must write triage_precomputed:meta");
  const meta = JSON.parse(metaRaw);
  assert.equal(meta.computedAt, preObj.computedAt);
  assert.equal(meta.alertsCount, 2);
  assert.equal(meta.noActionCount, 1);

  // Track redis.get calls to prove :meta avoids reading full triage_precomputed blob
  const origGet = redisClient.get.bind(redisClient);
  const getCalls = [];
  redisClient.get = async (k) => {
    getCalls.push(k);
    return origGet(k);
  };
  try {
    const s1 = await getSystemHealthSummary({ bypassCache: true });
    assert.equal(s1.precomputedMinutesAgo, 5);
    assert.ok(getCalls.includes(PRECOMPUTED_META_KEY), "must read triage_precomputed:meta");
    assert.ok(!getCalls.includes(PRECOMPUTED_KEY), "must NOT read full triage_precomputed when :meta exists");

    // Verify 25s Redis cache works even after L1 cache is cleared manually
    const cachedRaw = await origGet("pulse:watchdog:health_summary_cache");
    assert.ok(cachedRaw, "getSystemHealthSummary must populate Redis health cache");
    getCalls.length = 0;
    const s2 = await getSystemHealthSummary();
    assert.equal(s2.precomputedMinutesAgo, 5);
    assert.equal(getCalls.length, 0, "L1 cache should serve repeat call immediately");

    // Delete :meta and confirm fallback to full triage_precomputed blob still works
    await redisClient.del(PRECOMPUTED_META_KEY);
    getCalls.length = 0;
    const s3 = await getSystemHealthSummary({ bypassCache: true });
    assert.equal(s3.precomputedMinutesAgo, 5);
    assert.ok(getCalls.includes(PRECOMPUTED_KEY), "must fall back to triage_precomputed when :meta is absent");
  } finally {
    redisClient.get = origGet;
  }

  // invalidateSystemHealthCache clears Redis health cache too
  invalidateSystemHealthCache();
  await new Promise((r) => setTimeout(r, 10));
  const afterDel = await redisClient.get("pulse:watchdog:health_summary_cache");
  assert.equal(afterDel, null, "invalidateSystemHealthCache must delete Redis health summary cache");
});

test("cat231: collectAndPersistSystemIntegrityTelemetry performs single-pass queries and returns _phase12Reports when requested", async () => {
  const nowIso = new Date().toISOString();
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: CLIENT_ID_1,
          client_name: "Alpha Co",
          status: "live",
          client_sheet_id: "real-sheet-alpha-123456",
          metadata: { sheet_bridge_mode: "live", alerts_exec_mode: "relational_only" },
        },
        {
          id: CLIENT_ID_2,
          client_name: "Beta Co",
          status: "live",
          client_sheet_id: "virtual-beta",
          metadata: { sheet_bridge_mode: "off", alerts_exec_mode: "relational_only" },
        },
      ],
      client_setup_state: [],
      system_config: [],
      pulse_jobs: [],
      pulse_job_invoices: [],
      pulse_job_expenses: [],
      pulse_retainer_series: [],
      pulse_retainer_periods: [],
      pulse_sheet_bridge_layout_map: [],
      pulse_sheet_bridge_baselines: [],
      pulse_employees: [
        { id: "e1", client_id: CLIENT_ID_1, employee_name: "Alice", sheet_row_num: null, metadata: "bad-string" },
      ],
      pulse_outgoing_items: [
        { id: "o1", client_id: CLIENT_ID_1, name: "Hosting", section: "expense", sheet_row_num: 230, is_system_row: false, metadata: {} },
      ],
      pulse_budget_items: [],
      accounting_invoices: [],
      accounting_direct_costs: [],
      pulse_alerts: [],
      pulse_financial_statements: [
        { id: "fs1", client_id: CLIENT_ID_1, statement_type: "dashboard", row_index: 1, fy1_months: ["#DIV/0!"], fy2_months: [], fy3_months: [], raw_row: [], updated_at: nowIso },
        { id: "fs2", client_id: CLIENT_ID_1, statement_type: "performance", row_index: 1, fy1_months: [], fy2_months: [], fy3_months: [], raw_row: [], updated_at: nowIso },
      ],
      pulse_cashflow_lines: [
        { id: "cf1", client_id: CLIENT_ID_1, row_index: 1, monthly_values: [0], raw_row: [] },
      ],
      pulse_vat_schedules: [
        { id: "v1", client_id: CLIENT_ID_1, row_index: 1, fy1_months: [0], fy2_months: [0], fy3_months: [0], raw_row: [] },
      ],
      pulse_year0_lines: [],
      pulse_nb_to_find: [],
      tenant_key_info: [],
      pulse_discrepancies: [],
      pulse_cash_bank_balances: [],
    },
  });

  const sb = globalThis.__pulseOfflineSupabase;
  const origFrom = sb.from.bind(sb);
  const perClientTableCounts = new Map();
  sb.from = (table) => {
    const q = origFrom(table);
    const origEq = q.eq.bind(q);
    q.eq = (col, val) => {
      if (col === "client_id" && val === CLIENT_ID_1 && ["pulse_employees", "pulse_outgoing_items", "pulse_vat_schedules"].includes(table)) {
        const stack = String(new Error().stack || "");
        const immediateCaller = stack.split("\n")[2] || "";
        if (immediateCaller.includes("systemHealthWatchdog.js")) {
          perClientTableCounts.set(table, (perClientTableCounts.get(table) || 0) + 1);
        }
      }
      return origEq(col, val);
    };
    return q;
  };

  const result = await collectAndPersistSystemIntegrityTelemetry({ sb, includePhase12Reports: true });
  assert.ok(result, "Expected telemetry result");
  assert.ok(result._phase12Reports, "Expected non-persisted _phase12Reports when includePhase12Reports=true");
  assert.ok(result.criticalErrorClients.some((e) => e.clientName === "Alpha Co"), "Should detect #DIV/0! formula error");
  assert.ok(result.bridgeCapacityOverflowClients.some((b) => b.clientName === "Alpha Co"), "Should detect bridge overflow");
  assert.ok(result.phase12Stage2IntegrityIssues.some((p) => p.clientName === "Alpha Co" && p.corruptMetaCount >= 1), "Should detect corrupt metadata");

  for (const tbl of ["pulse_employees", "pulse_outgoing_items", "pulse_vat_schedules"]) {
    const cnt = perClientTableCounts.get(tbl) || 0;
    assert.ok(cnt <= 1, `Expected at most 1 per-client query on ${tbl} for Alpha Co, got ${cnt}`);
  }

  // Ensure _phase12Reports is NOT persisted to system_config
  const storedCfg = sb.__getRows("system_config").find((r) => r.key === "system_integrity_telemetry");
  assert.ok(storedCfg && !("_phase12Reports" in (storedCfg.value || {})), "_phase12Reports must not be persisted in system_config");
});

test("cat231: waitForQuietWindowBeforeParity_ exits quickly when idle and waits when lock is active", async () => {
  resetOfflineHarness({
    supabaseSeed: {
      sync_schedules: [],
    },
  });

  const t0 = Date.now();
  await waitForQuietWindowBeforeParity_({
    startMs: t0,
    initialSettleMs: 10,
    postLockSettleMs: 20,
    pollIntervalMs: 50,
  });
  const idleElapsed = Date.now() - t0;
  assert.ok(idleElapsed < 500, `Expected idle quiet window to exit promptly (<500ms), took ${idleElapsed}ms`);

  // When a lock is active briefly, it should wait until cleared
  await redisClient.set("pulse:cron:master_sync_inflight", "test-lock", { EX: 10 });
  const t1 = Date.now();
  const clearTimer = setTimeout(() => {
    redisClient.del("pulse:cron:master_sync_inflight").catch(() => {});
  }, 120);
  await waitForQuietWindowBeforeParity_({
    startMs: t1,
    initialSettleMs: 0,
    postLockSettleMs: 10,
    pollIntervalMs: 50,
  });
  clearTimeout(clearTimer);
  const lockedElapsed = Date.now() - t1;
  assert.ok(lockedElapsed >= 100, `Expected quiet window to wait while master sync lock is active, took ${lockedElapsed}ms`);
});

test("cat231: getStage2Status skips legacy phase2..8 count queries by default while preserving keys", async () => {
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: CLIENT_ID_1,
          client_name: "Alpha Co",
          normalized_key: "alpha_co",
          status: "live",
          client_sheet_id: "virtual-alpha",
          master_sheet_id: "virtual-m-alpha",
          recon_sheet_id: "virtual-r-alpha",
          metadata: {},
        },
      ],
      tenant_key_info: [],
      sync_schedules: [],
      tenant_integrations: [],
      pulse_execution_logs: [],
      system_config: [],
    },
  });

  const sb = globalThis.__pulseOfflineSupabase;
  const origFrom = sb.from.bind(sb);
  const queriedTables = new Set();
  sb.from = (table) => {
    queriedTables.add(table);
    return origFrom(table);
  };

  const resDefault = await getStage2Status("Alpha Co");
  assert.ok(resDefault.phase2Jobs && typeof resDefault.phase2Jobs === "object");
  assert.ok(resDefault.phase3Inputs && typeof resDefault.phase3Inputs === "object");
  assert.ok(resDefault.phase4Master && typeof resDefault.phase4Master === "object");
  assert.ok(resDefault.phase5Financials && typeof resDefault.phase5Financials === "object");
  assert.ok(resDefault.phase8Foundation && typeof resDefault.phase8Foundation === "object");
  assert.ok(!queriedTables.has("pulse_jobs"), "default getStage2Status must NOT scan pulse_jobs for legacy phase2 counts");
  assert.ok(!queriedTables.has("pulse_budget_items"), "default getStage2Status must NOT scan pulse_budget_items for legacy phase3 counts");

  queriedTables.clear();
  const resFull = await getStage2Status("Alpha Co", { includeLegacyPhaseStats: true });
  assert.ok(resFull.phase2Jobs && typeof resFull.phase2Jobs === "object");
  assert.ok(queriedTables.has("pulse_jobs"), "includeLegacyPhaseStats=true should run phase2 overview stats");
});

test("cat231: POST /api/triage get_admin_settings_bundle enforces Admin-only auth and returns all 7 sections", async () => {
  resetOfflineHarness({
    supabaseSeed: {
      users: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          email: "admin@pulse.test",
          name: "Admin User",
          role: "Admin",
          is_admin: true,
          assigned_clients: ["*"],
          daily_alerts_email: "No",
          is_active: true,
        },
        {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          email: "cm@pulse.test",
          name: "Client Manager",
          role: "ClientManager",
          is_admin: false,
          assigned_clients: ["Alpha Co"],
          daily_alerts_email: "Yes",
          is_active: true,
        },
      ],
      system_config: [
        {
          key: "sweep_schedule",
          value: { actionable: { frequencyMinutes: 30, lastCheckedAt: "" } },
        },
        {
          key: "claude_usage_state",
          value: {
            config: { hourlyLimit: 12, dailyLimit: 40, anomalyThreshold: 18 },
            usageRows: [],
          },
        },
        {
          key: "system_run_log:flag_sweep",
          value: [{ timestamp: new Date().toISOString(), status: "ok", summary: "sweep ok" }],
        },
        {
          key: "system_run_log:build_options",
          value: [],
        },
        {
          key: "system_run_log:precompute",
          value: [],
        },
      ],
      security_audit_logs: [],
      pma_activity_logs: [],
      activity_logs: [],
      pulse_activity_logs: [],
    },
  });

  // Non-admin -> 403
  const { req: cmReq, res: cmRes } = createMockReqRes({
    method: "POST",
    body: { action: "get_admin_settings_bundle", limit: 50 },
    sessionUser: { email: "cm@pulse.test", role: "ClientManager", isAdmin: false, assignedClients: ["Alpha Co"] },
  });
  await triageHandler(cmReq, cmRes);
  assert.equal(cmRes.statusCode, 403);

  // Read-only admin -> 403
  const { req: roReq, res: roRes } = createMockReqRes({
    method: "POST",
    body: { action: "get_admin_settings_bundle", limit: 50 },
    sessionUser: { email: "admin@pulse.test", role: "Admin", isAdmin: true, isReadOnly: true, assignedClients: ["*"] },
  });
  await triageHandler(roReq, roRes);
  assert.equal(roRes.statusCode, 403);

  // Full admin -> 200 with all 7 consolidated sections
  const { req: okReq, res: okRes } = createMockReqRes({
    method: "POST",
    body: { action: "get_admin_settings_bundle", limit: 50 },
    sessionUser: { email: "admin@pulse.test", role: "Admin", isAdmin: true, assignedClients: ["*"] },
  });
  await triageHandler(okReq, okRes);
  assert.equal(okRes.statusCode, 200);
  const body = okRes._getJson ? okRes._getJson() : okRes.body;
  assert.equal(body.success, true);
  assert.equal(body.dailyAlertsEmail, "No");
  assert.ok(body.schedule && typeof body.schedule === "object");
  assert.ok(Array.isArray(body.flagSweepRuns));
  assert.ok(Array.isArray(body.buildOptionsRuns));
  assert.ok(Array.isArray(body.precomputeRuns));
  assert.ok(Array.isArray(body.securityLogs));
  assert.ok(body.claudeSettings && body.claudeSettings.config);
  assert.equal(body.claudeSettings.config.hourlyLimit, 12);
});
