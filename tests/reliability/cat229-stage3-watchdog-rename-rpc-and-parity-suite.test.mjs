import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { SYSTEM_VERSION } from "../../config/version.js";
import { redisClient } from "../../services/redisClient.js";
import {
  CRITICAL_FORMULA_ERROR_RE,
  WATCHDOG_STATE_KEY,
  safeWatchdogQuery_,
  getSystemHealthSummary,
  invalidateSystemHealthCache,
} from "../../services/systemHealthWatchdog.js";
import { checkAndNotifySystemHealth } from "../../services/systemHealthNotifierAndStageAudits.js";
import { applySequenceErrorTrackingToScheduleFlags } from "../../services/masterSyncEngine.js";
import { collectAndPersistAlertsBurnInTelemetry } from "../../services/alertsParityWatchdogService.js";
import { renameTenantClient } from "../../services/tenantRenameService.js";

const ROOT = process.cwd();
const CLIENT_ID = "11111111-1111-4111-8111-111111111111";
const SCHED_ID = "22222222-2222-4222-8222-222222222222";

test("cat229: SYSTEM_VERSION >= 3.124 and migration 0080 fixes tenant rename RPC cleanly", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.124, `Expected SYSTEM_VERSION >= 3.124, got ${SYSTEM_VERSION}`);

  const sqlPath = path.join(ROOT, "supabase/migrations/0080_fix_tenant_rename_rpc.sql");
  assert.ok(fs.existsSync(sqlPath), "Expected 0080_fix_tenant_rename_rpc.sql to exist");
  const sql = fs.readFileSync(sqlPath, "utf8");
  assert.match(sql, /SECURITY DEFINER/);
  assert.match(sql, /SET search_path = public, pg_temp/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.rename_tenant_client_core_tx[\s\S]*FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /information_schema\.tables/);
  assert.match(sql, /'rpc_version',\s*2/);
  const sqlNoComments = sql.replace(/--.*$/gm, "");
  assert.ok(!sqlNoComments.includes("'pulse_tax_pot_transfers'"), "0080 SQL body must not contain the misspelled pulse_tax_pot_transfers name");
});

test("cat229: tenantRenameService runs JS safety sweep when legacy v1 RPC (0079) responds", async () => {
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: CLIENT_ID,
          client_name: "Old Co",
          normalized_key: "old_co",
          status: "live",
          master_sheet_id: "m-old",
          client_sheet_id: "s-old",
          metadata: {},
        },
      ],
      pulse_tax_transfers: [
        {
          id: "33333333-3333-4333-8333-333333333333",
          client_id: CLIENT_ID,
          client_name: "Old Co",
          tax_type: "vat",
          amount: 100,
          transfer_date: "2026-12-01",
        },
      ],
      alert_memory: [],
      pma_tasks: [],
      eom_cycles_and_tasks: [],
      users: [],
    },
  });
  const sb = globalThis.__pulseOfflineSupabase;
  sb.rpc = async () => ({
    data: {
      ok: true,
      client_id: CLIENT_ID,
      old_name: "Old Co",
      new_name: "New Co",
      updated_tables: ["clients"],
    },
    error: null,
  });

  await renameTenantClient({
    clientId: CLIENT_ID,
    oldClientName: "Old Co",
    newClientName: "New Co",
  });

  const taxRows = sb.__getRows("pulse_tax_transfers");
  assert.equal(taxRows[0].client_name, "New Co", "Expected v1 RPC fallback sweep to update pulse_tax_transfers");
});

test("cat229: CRITICAL_FORMULA_ERROR_RE catches all spreadsheet errors incl. punctuation boundaries", () => {
  for (const token of [
    "#REF!",
    "#ERROR!",
    "#NAME?",
    "#VALUE!",
    "#NUM!",
    "#N/A",
    "#DIV/0!",
    "#NULL!",
    "#CALC!",
    "#SPILL!",
    "#GETTING_DATA",
    "#REF!)",
    "#NAME?, bad",
  ]) {
    assert.ok(CRITICAL_FORMULA_ERROR_RE.test(token), `Expected CRITICAL_FORMULA_ERROR_RE to match ${token}`);
  }
  for (const okToken of ["#NUM1", "#NA_CODE", "normal text", "#1234"]) {
    assert.ok(!CRITICAL_FORMULA_ERROR_RE.test(okToken), `Did not expect CRITICAL_FORMULA_ERROR_RE to match ${okToken}`);
  }
});

test("cat229: cron.js evaluates watchdog before updating supabase_cron_clock heartbeat", () => {
  const cronSrc = fs.readFileSync(path.join(ROOT, "pages/api/cron.js"), "utf8");
  const wdIdx = cronSrc.indexOf("const watchdogRes = await checkAndNotifySystemHealth();");
  const clockIdx = cronSrc.indexOf("previousWebhookReceivedAt:");
  assert.ok(wdIdx > 0 && clockIdx > wdIdx, "checkAndNotifySystemHealth() must run BEFORE updating lastWebhookReceivedAt");
  assert.match(cronSrc, /WATCHDOG_HEARTBEAT_PING_URL/);
});

test("cat229: last_seq_status persists daily sync failures beyond 2h log window and clears on ok", async () => {
  const failRunIso = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
  const okRunIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const errFlags = applySequenceErrorTrackingToScheduleFlags({
    prevFlags: {},
    isAutomated: true,
    outcomesBySeq: { invoice: { hadError: true, errorSummary: "Xero token expired" } },
    nowIso: failRunIso,
  });
  assert.equal(errFlags.last_seq_status.invoice.status, "error");
  assert.equal(errFlags.last_seq_status.invoice.lastError, "Xero token expired");

  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: CLIENT_ID,
          client_name: "Daily Sync Co",
          normalized_key: "daily_sync_co",
          status: "live",
          master_sheet_id: "m-1",
          client_sheet_id: "s-1",
          metadata: {},
        },
      ],
      client_setup_state: [{ client_name: "Daily Sync Co", setup_status: "live" }],
      sync_schedules: [
        {
          id: SCHED_ID,
          client_id: CLIENT_ID,
          client_name: "Daily Sync Co",
          automation_enabled: true,
          inv_freq: "24 hr",
          last_inv_run: failRunIso,
          flags: errFlags,
        },
      ],
      pulse_execution_logs: [],
      system_config: [
        { key: "system_integrity_telemetry", value: { checkedAt: new Date().toISOString() } },
      ],
    },
  });
  invalidateSystemHealthCache();
  const s1 = await getSystemHealthSummary({ bypassCache: true });
  const failIssue = s1.issues.find((i) => i.id === "master_sync_failures");
  assert.ok(failIssue && failIssue.severity === "critical", "Expected persistent failed daily sync issue");
  assert.match(failIssue.detail, /Daily Sync Co \(Invoices: Xero token expired\)/);

  const okFlags = applySequenceErrorTrackingToScheduleFlags({
    prevFlags: errFlags,
    isAutomated: true,
    outcomesBySeq: { invoice: { hadError: false } },
    nowIso: okRunIso,
  });
  assert.equal(okFlags.last_seq_status.invoice.status, "ok");

  await globalThis.__pulseOfflineSupabase
    .from("sync_schedules")
    .update({ last_inv_run: okRunIso, flags: okFlags })
    .eq("id", SCHED_ID);
  invalidateSystemHealthCache();
  const s2 = await getSystemHealthSummary({ bypassCache: true });
  assert.ok(!s2.issues.some((i) => i.id === "master_sync_failures"), "Expected failure to clear once status is ok");
});

test("cat229: safeWatchdogQuery_ records non-schema DB errors and ignores 42P01 missing optional tables", async () => {
  const telemetryErrors = [];
  await safeWatchdogQuery_(
    async () => ({ data: null, error: { code: "57014", message: "statement timeout" } }),
    { telemetryErrors, clientName: "Acme", check: "test_timeout" }
  );
  await safeWatchdogQuery_(
    async () => ({ data: null, error: { code: "42P01", message: "relation does not exist" } }),
    { telemetryErrors, clientName: "Acme", check: "test_missing_opt" }
  );
  assert.equal(telemetryErrors.length, 1);
  assert.equal(telemetryErrors[0].check, "test_timeout");
  assert.match(telemetryErrors[0].error, /statement timeout/);
});

test("cat229: checkAndNotifySystemHealth escalates immediately and sends critical recovery emails", async () => {
  const nowIso = new Date().toISOString();
  const recentNotified = new Date(Date.now() - 10 * 60 * 1000).toISOString();

  // Warning -> Critical escalation bypasses 6h cooldown
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: CLIENT_ID,
          client_name: "Escalate Co",
          normalized_key: "escalate_co",
          status: "live",
          master_sheet_id: "m-1",
          client_sheet_id: "s-1",
          metadata: {},
        },
      ],
      client_setup_state: [{ client_name: "Escalate Co", setup_status: "live" }],
      sync_schedules: [
        {
          id: SCHED_ID,
          client_id: CLIENT_ID,
          client_name: "Escalate Co",
          automation_enabled: true,
          flags: {
            last_seq_status: {
              invoice: { status: "error", failedAt: nowIso, lastError: "Hard failure" },
            },
          },
        },
      ],
      system_config: [
        { key: "system_integrity_telemetry", value: { checkedAt: nowIso } },
        {
          key: WATCHDOG_STATE_KEY,
          value: {
            activeIncidents: {
              master_sync_failures: {
                id: "master_sync_failures",
                title: "Scheduled data syncs are overdue",
                severity: "warning",
                isTestClient: false,
                scopeSig: "escalate co",
                firstDetectedAt: recentNotified,
                lastNotifiedAt: recentNotified,
              },
            },
            transientCounts: { master_sync_failures: 1 },
          },
        },
      ],
    },
  });
  invalidateSystemHealthCache();
  const escRes = await checkAndNotifySystemHealth({ dryRunEmail: true, persistState: false });
  assert.ok(escRes.notifiedIssuesCount >= 1, "Warning -> critical escalation must bypass 6h cooldown");
  assert.match(escRes.emailText, /Data sync failures detected/, "Expected escalated master_sync_failures in email");

  // Critical production issue resolved while minor test-client warning remains -> immediate recovery email
  resetOfflineHarness({
    supabaseSeed: {
      clients: [],
      client_setup_state: [],
      sync_schedules: [],
      system_config: [
        {
          key: "system_integrity_telemetry",
          value: {
            checkedAt: nowIso,
            phase12Stage8Issues: [{ clientName: "Acme", staleLiveBridgeCount: 1, staleHours: 5 }],
          },
        },
        {
          key: WATCHDOG_STATE_KEY,
          value: {
            activeIncidents: {
              master_sync_failures: {
                id: "master_sync_failures",
                title: "Data sync failures detected",
                severity: "critical",
                isTestClient: false,
                scopeSig: "acme",
                firstDetectedAt: recentNotified,
                lastNotifiedAt: recentNotified,
              },
              phase12_stage8_bridge_and_firewall_health: {
                id: "phase12_stage8_bridge_and_firewall_health",
                title: "Phase 12 relational firewall or live Sheet Bridge health warning",
                severity: "warning",
                isTestClient: false,
                scopeSig: "acme",
                firstDetectedAt: recentNotified,
                lastNotifiedAt: recentNotified,
              },
            },
            transientCounts: {},
          },
        },
      ],
    },
  });
  invalidateSystemHealthCache();
  await redisClient.set("triage_precomputed", JSON.stringify({ computedAt: nowIso }));
  const recRes = await checkAndNotifySystemHealth({ dryRunEmail: true, persistState: false });
  assert.equal(recRes.emailSubject, "Pulse system monitor: critical pipeline issues resolved");
});

test("cat229: burn-in reuses precomputedReport and AllStagesParitySuite exposes 5 valid stages", async () => {
  resetOfflineHarness({
    supabaseSeed: {
      clients: [],
      system_config: [],
    },
  });
  const sb = globalThis.__pulseOfflineSupabase;
  const fakeReport = {
    shadowClientsChecked: 1,
    parityReport: {
      clientsChecked: 1,
      matchedClientsCount: 1,
      mismatchClientsCount: 0,
      errorClientsCount: 0,
      results: [{ clientName: "Fake Co", matched: true, mismatchCount: 0, uncappedAdditionsCount: 0 }],
    },
  };
  const res = await collectAndPersistAlertsBurnInTelemetry({
    triggerSource: "test_reuse",
    supabase: sb,
    dryRunEmail: true,
    precomputedReport: fakeReport,
  });
  assert.equal(res.skipped, false);
  assert.equal(res.shadowClientsChecked, 1);

  const suiteSrc = fs.readFileSync(path.join(ROOT, "components/AllStagesParitySuite.jsx"), "utf8");
  const engineSrc = fs.readFileSync(path.join(ROOT, "pages/api/pma/master-engine.js"), "utf8");
  for (const act of [
    "verify_sheet_bridge_parity",
    "verify_relational_accounting_invariants",
    "verify_metric_series_bridge_parity",
    "verify_phase12_stage_audits",
    "verify_relational_alerts_parity",
  ]) {
    assert.ok(suiteSrc.includes(`"${act}"`), `AllStagesParitySuite must expose ${act}`);
    assert.ok(engineSrc.includes(`action === "${act}"`), `master-engine.js must implement ${act}`);
  }
  assert.match(engineSrc, /precomputedReport:\s*result/);
});
