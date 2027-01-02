import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createInMemorySupabase } from "./helpers/in-memory-supabase.mjs";
import { resetPulseAlertsSchemaStatusCache, checkPulseAlertsSchemaStatus } from "../../services/pulseAlertsSchemaStatus.js";
import { deriveAlertSubjectAndCondition } from "../../services/relationalAlertsIdentityService.js";
import {
  invalidateClientsAlertsExecModeCache,
  loadClientsAlertsExecModeMap,
  reconcileClientPulseAlerts,
  syncAlertMemoryRowsToPulseAlerts,
  mirrorDeleteAlertToPulseAlerts,
  mirrorArchiveClientsToPulseAlerts,
  mapPulseAlertRowToCompatMemoryRow,
  queryPulseAlertsAsCompatMemoryRows,
  readHandledPulseAlertHashes,
  compactPulseAlerts,
} from "../../services/relationalAlertsService.js";
import { verifyRelationalAlertsParity } from "../../services/alertsParityWatchdogService.js";
import { SYSTEM_VERSION } from "../../config/version.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

const CLIENT_SHADOW = "11111111-1111-4111-8111-111111111111";
const CLIENT_LEGACY = "22222222-2222-4222-8222-222222222222";
const CLIENT_REL_READ = "33333333-3333-4333-8333-333333333333";
const CLIENT_REL_ONLY = "44444444-4444-4444-8444-444444444444";
const DELETED_JOB_ID = "99999999-9999-4999-8999-999999999999";
const LIVE_INV_ID = "55555555-5555-4555-8555-555555555555";

function readSource(relPath) { return readModuleFamilySource(ROOT, relPath); }

function makeBaseTables(extra = {}) {
  return {
    clients: [
      { id: CLIENT_SHADOW, client_name: "Shadow Co", normalized_key: "shadow_co", status: "live", alerts_exec_mode: "shadow", metadata: { alerts_exec_mode: "shadow" } },
      { id: CLIENT_LEGACY, client_name: "Legacy Co", normalized_key: "legacy_co", status: "live", alerts_exec_mode: "legacy", metadata: { alerts_exec_mode: "legacy" } },
      { id: CLIENT_REL_READ, client_name: "RelRead Co", normalized_key: "relread_co", status: "live", alerts_exec_mode: "relational_read", metadata: { alerts_exec_mode: "relational_read" } },
      { id: CLIENT_REL_ONLY, client_name: "RelOnly Co", normalized_key: "relonly_co", status: "live", alerts_exec_mode: "relational_only", metadata: { alerts_exec_mode: "relational_only" } },
    ],
    pulse_jobs: [],
    pulse_job_invoices: [],
    pulse_job_expenses: [],
    pulse_retainer_series: [],
    pulse_retainer_periods: [],
    pulse_outgoing_items: [],
    pulse_contractor_entries: [],
    pulse_employees: [],
    accounting_invoices: [
      { id: LIVE_INV_ID, client_id: CLIENT_SHADOW, invoice_number: "INV-200", external_id: "xero-inv-200", record_kind: "invoice" },
    ],
    accounting_direct_costs: [],
    crm_deals_raw: [],
    pulse_alerts: [],
    pma_tasks: [],
    alert_memory: [],
    system_config: [],
    ...extra,
  };
}

test("Cat168.1: Migration 0062 probe exposes cachedOptionsReady without gating 0061 schemaReady", async () => {
  resetPulseAlertsSchemaStatusCache();
  const sb = createInMemorySupabase(makeBaseTables(), { strictSchema: true });
  const status = await checkPulseAlertsSchemaStatus(sb, { forceRefresh: true });
  assert.equal(status.schemaReady, true);
  assert.equal(status.alertsTableReady, true);
  assert.equal(status.clientsModeColReady, true);
  assert.equal(status.tasksFkReady, true);
  assert.equal(status.cachedOptionsReady, true);

  const migSql = readSource("supabase/migrations/0062_pulse_alerts_cached_options.sql");
  assert.match(migSql, /ADD COLUMN IF NOT EXISTS cached_options_json TEXT NOT NULL DEFAULT ''/);
  assert.ok(parseFloat(SYSTEM_VERSION) >= 2.984, `Expected SYSTEM_VERSION >= 2.984, got ${SYSTEM_VERSION}`);
});

test("Cat168.2: Actionable-only sweep preserves salary alerts, preserves/clears cached_options_json, and auto-resolves skipped crmCopiedConfChecked", async () => {
  resetPulseAlertsSchemaStatusCache();
  const invAlert = {
    type: "invoice",
    flagType: "invoiceDashboardDiscr",
    clientName: "Shadow Co",
    entityMeta: { accountingId: LIVE_INV_ID, domain: "inv", entityType: "accounting_invoice" },
    data: { accounting: ["Client A", "Job 1", "1000", "833.33", "166.67", "INV-200"], confirmed: [], flags: ["1"] },
  };
  const dInv = deriveAlertSubjectAndCondition(invAlert, { clientId: CLIENT_SHADOW });

  const sb = createInMemorySupabase(
    makeBaseTables({
      pulse_alerts: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          client_id: CLIENT_SHADOW,
          client_name: "Shadow Co",
          category: "proactive",
          alert_type: "salary_forecast_in_actual_month",
          subject_key: "emp_ym:11111111-1111-4111-8111-222222222222:2026-09",
          condition_hash: "sal-cond-1",
          handled_condition_hash: "",
          legacy_fingerprint_hash: "salfp1",
          status: "active",
          alert_summary: "Bob still on salary forecast",
          cached_options_json: "",
          ignore_reason: "",
          payload: {},
          history: [],
        },
        {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          client_id: CLIENT_SHADOW,
          client_name: "Shadow Co",
          category: "discrepancy",
          alert_type: "invoiceDashboardDiscr",
          subject_key: dInv.subjectKey,
          condition_hash: dInv.conditionHash,
          handled_condition_hash: "",
          legacy_fingerprint_hash: dInv.legacyFingerprintHash,
          status: "active",
          alert_summary: "Invoice INV-200 mismatch",
          cached_options_json: JSON.stringify([{ title: "Cached option 1" }]),
          ignore_reason: "",
          payload: invAlert,
          history: [],
        },
        {
          id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          client_id: CLIENT_SHADOW,
          client_name: "Shadow Co",
          category: "info",
          alert_type: "crmCopiedConfChecked",
          subject_key: "crm_skip:1",
          condition_hash: "skip-1",
          handled_condition_hash: "",
          legacy_fingerprint_hash: "skipfp1",
          status: "active",
          alert_summary: "Skipped Copy: Job with Project Code P-100 already exists in Confirmed",
          cached_options_json: "",
          ignore_reason: "",
          payload: {},
          history: [],
        },
      ],
    }),
    { strictSchema: true }
  );

  // Re-sweep actionable ONLY with identical invoice condition (salary omitted)
  await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_SHADOW,
    clientName: "Shadow Co",
    includeUncappedAdditions: false,
    sweepItems: [
      {
        clientName: "Shadow Co",
        alertType: "invoiceDashboardDiscr",
        category: "discrepancy",
        alerts: [{ ...invAlert, summary: "Invoice INV-200 mismatch updated" }],
      },
    ],
  });

  const { data: after1 } = await sb.from("pulse_alerts").select("id, alert_type, status, cached_options_json").eq("client_id", CLIENT_SHADOW);
  const sal1 = after1.find((r) => r.alert_type === "salary_forecast_in_actual_month");
  const inv1 = after1.find((r) => r.alert_type === "invoiceDashboardDiscr");
  const crm1 = after1.find((r) => r.alert_type === "crmCopiedConfChecked");

  assert.equal(sal1.status, "active", "Actionable-only sweep must NOT auto-resolve salary alert");
  assert.equal(crm1.status, "auto_resolved", "Skipped-duplicate crmCopiedConfChecked must auto-resolve");
  assert.equal(inv1.cached_options_json, JSON.stringify([{ title: "Cached option 1" }]), "Unchanged condition_hash must preserve cached_options_json");

  // Re-sweep with changed invoice value -> condition_hash changes -> cached_options_json clears
  const invEdited = {
    ...invAlert,
    data: { accounting: ["Client A", "Job 1", "2500", "2083.33", "416.67", "INV-200"], confirmed: [], flags: ["1"] },
    summary: "Invoice INV-200 value changed",
  };
  await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_SHADOW,
    clientName: "Shadow Co",
    includeUncappedAdditions: false,
    sweepItems: [
      {
        clientName: "Shadow Co",
        alertType: "invoiceDashboardDiscr",
        category: "discrepancy",
        alerts: [invEdited],
      },
    ],
  });
  const { data: inv2 } = await sb.from("pulse_alerts").select("cached_options_json").eq("id", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb").single();
  assert.equal(inv2.cached_options_json, "", "Changed condition_hash must clear stale cached_options_json");
});

test("Cat168.3: Central dual-write mirrors keep shadow parity green, sanitize deleted FKs, skip legacy, and handle delete/archive", async () => {
  resetPulseAlertsSchemaStatusCache();
  invalidateClientsAlertsExecModeCache();
  const sb = createInMemorySupabase(makeBaseTables(), { strictSchema: true });

  const baseInv = {
    type: "invoice",
    flagType: "invoiceDashboardDiscr",
    clientName: "Shadow Co",
    entityMeta: { accountingId: LIVE_INV_ID, jobId: DELETED_JOB_ID, domain: "inv", entityType: "accounting_invoice" },
    data: { accounting: ["Client A", "Job 1", "1000", "833.33", "166.67", "INV-200"], confirmed: [], flags: ["1"] },
  };
  const dInv = deriveAlertSubjectAndCondition(baseInv, { clientId: CLIENT_SHADOW });
  const fp = dInv.legacyFingerprintHash;

  const legacyRow = {
    fingerprint_hash: fp,
    alert_type: "invoiceDashboardDiscr",
    client_name: "Shadow Co",
    alert_summary: "INV-200 missing",
    cached_options_json: JSON.stringify([{ title: "Assign to job" }]),
    status: "cached",
    ignore_reason: "",
    first_seen: "2026-12-20T10:00:00.000Z",
    last_seen: "2026-12-20T10:00:00.000Z",
    last_rechecked: "2026-12-20T10:00:00.000Z",
    data_snapshot: JSON.stringify(baseInv),
    category: "discrepancy",
  };
  const legacyClientRow = {
    ...legacyRow,
    fingerprint_hash: "legfp12345678901",
    client_name: "Legacy Co",
  };

  // 1. Create active alert with cached options (legacy client must be skipped)
  await sb.from("alert_memory").upsert(legacyRow, { onConflict: "fingerprint_hash" });
  await syncAlertMemoryRowsToPulseAlerts({ sb, rows: [legacyRow, legacyClientRow] });

  const { data: paAfterCreate } = await sb.from("pulse_alerts").select("client_id, status, cached_options_json, job_id, accounting_invoice_id");
  assert.equal(paAfterCreate.length, 1, "Legacy client must NOT be written to pulse_alerts");
  assert.equal(paAfterCreate[0].client_id, CLIENT_SHADOW);
  assert.equal(paAfterCreate[0].job_id, null, "Deleted job FK must be sanitized to null");
  assert.equal(paAfterCreate[0].accounting_invoice_id, LIVE_INV_ID);
  assert.equal(paAfterCreate[0].cached_options_json, legacyRow.cached_options_json);

  // 2. Ignore with reviewAfterDate + permanentlyIgnoredInInbox
  const ignoredRow = {
    ...legacyRow,
    status: "ignored",
    ignore_reason: "Handled outside Pulse",
    cached_options_json: "",
    data_snapshot: JSON.stringify({
      ...baseInv,
      reviewAfterDate: "2027-01-31",
      permanentlyIgnoredInInbox: true,
      ignoredByEmail: "paul@gothrive.uk",
    }),
  };
  await sb.from("alert_memory").upsert(ignoredRow, { onConflict: "fingerprint_hash" });
  await syncAlertMemoryRowsToPulseAlerts({ sb, rows: [ignoredRow] });

  let parity = await verifyRelationalAlertsParity({ clientName: "Shadow Co", onlyActive: false, supabase: sb });
  assert.equal(parity.parityReport.results[0].matched, true, `Expected parity after ignore: ${JSON.stringify(parity.parityReport.results[0])}`);

  // 3. Snooze as task + add furtherNotes + verify pma_tasks FK link
  const snoozeTs = "2027-02-15T09:00:00.000Z";
  await sb.from("pma_tasks").upsert({
    fingerprint_hash: fp,
    task_key: `Shadow Co||invoiceDashboardDiscr||${fp}`,
    client_name: "Shadow Co",
    alert_type: "invoiceDashboardDiscr",
    alert_summary: "INV-200 missing",
    status: "task",
  }, { onConflict: "fingerprint_hash" });
  const taskRow = {
    ...legacyRow,
    status: "task",
    ignore_reason: "",
    data_snapshot: JSON.stringify({
      alertData: JSON.stringify(baseInv),
      snoozedUntil: snoozeTs,
      taskNote: "Check with client",
      furtherNotes: [{ timestamp: "2026-12-20T12:00:00.000Z", text: "Emailed finance" }],
    }),
  };
  await sb.from("alert_memory").upsert(taskRow, { onConflict: "fingerprint_hash" });
  await syncAlertMemoryRowsToPulseAlerts({ sb, rows: [taskRow] });

  parity = await verifyRelationalAlertsParity({ clientName: "Shadow Co", onlyActive: false, supabase: sb });
  assert.equal(parity.parityReport.results[0].matched, true, `Expected parity after snooze: ${JSON.stringify(parity.parityReport.results[0])}`);

  const { data: linkedTask } = await sb.from("pma_tasks").select("client_id, alert_id, subject_key, snoozed_until_ts").eq("fingerprint_hash", fp).single();
  assert.equal(linkedTask.client_id, CLIENT_SHADOW);
  assert.ok(linkedTask.alert_id);
  assert.equal(linkedTask.snoozed_until_ts, snoozeTs);

  // 4. Delete alert -> both tables clean
  await sb.from("alert_memory").delete().eq("fingerprint_hash", fp);
  await mirrorDeleteAlertToPulseAlerts({ sb, fingerprintHash: fp, clientName: "Shadow Co" });
  parity = await verifyRelationalAlertsParity({ clientName: "Shadow Co", onlyActive: false, supabase: sb });
  assert.equal(parity.parityReport.results[0].matched, true);
  assert.equal(parity.parityReport.results[0].relationalAlertCount, 0);

  // 5. Archive active rows while preserving ignored rows
  const activeArch = { ...legacyRow, fingerprint_hash: "archactive1", status: "cached" };
  const ignArch = { ...legacyRow, fingerprint_hash: "archign1", alert_type: "uninvoiced_revenue", status: "ignored", ignore_reason: "Keep me" };
  await syncAlertMemoryRowsToPulseAlerts({ sb, rows: [activeArch, ignArch] });
  const archRes = await mirrorArchiveClientsToPulseAlerts({ sb, clientNames: ["Shadow Co"] });
  assert.equal(archRes.archivedHashes.length, 1);
  const { data: postArch } = await sb.from("pulse_alerts").select("legacy_fingerprint_hash, status").eq("client_id", CLIENT_SHADOW);
  assert.equal(postArch.find((r) => r.legacy_fingerprint_hash === "archactive1").status, "auto_resolved");
  assert.equal(postArch.find((r) => r.legacy_fingerprint_hash === "archign1").status, "ignored");
});

test("Cat168.4: Mixed-fleet mode map, compat read mapper (uncapped & superseded), and relational reads", async () => {
  resetPulseAlertsSchemaStatusCache();
  invalidateClientsAlertsExecModeCache();
  const sb = createInMemorySupabase(
    makeBaseTables({
      pulse_alerts: [
        {
          id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          client_id: CLIENT_REL_READ,
          client_name: "RelRead Co",
          category: "proactive",
          alert_type: "salary_forecast_in_actual_month",
          subject_key: "emp_ym:overflow:2026-09",
          condition_hash: "ovf-1",
          legacy_fingerprint_hash: "",
          status: "active",
          alert_summary: "Overflow employee still on forecast",
          cached_options_json: JSON.stringify([{ title: "Resolve" }]),
          beyond_legacy_grid_cap: true,
          ignore_reason: "",
          payload: { monthKey: "2026-09" },
          history: [],
        },
        {
          id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
          client_id: CLIENT_REL_ONLY,
          client_name: "RelOnly Co",
          category: "discrepancy",
          alert_type: "invoiceDashboardDiscr",
          subject_key: "acc_inv:x1",
          condition_hash: "ro-1",
          legacy_fingerprint_hash: "relonlyfp1",
          status: "auto_resolved",
          alert_summary: "Historical ignored",
          cached_options_json: "",
          ignore_reason: "Old ignore",
          payload: { reviewAfterDate: "2026-12-01" },
          history: [],
        },
      ],
    }),
    { strictSchema: true }
  );

  const modeMap = await loadClientsAlertsExecModeMap(sb, { forceRefresh: true });
  assert.equal(modeMap.relationalReadClients.length, 2);
  assert.equal(modeMap.relationalOnlyClientNamesLower.has("relonly co"), true);
  assert.equal(modeMap.allActiveRelationalRead, false);

  const relRows = await queryPulseAlertsAsCompatMemoryRows(sb, {
    clientIds: [CLIENT_REL_READ, CLIENT_REL_ONLY],
    includeJson: true,
  });
  assert.equal(relRows.length, 2);
  const ovf = relRows.find((r) => r.clientName === "RelRead Co");
  assert.ok(ovf.fingerprintHash.length === 16, "Uncapped row with empty legacy_fingerprint_hash gets deterministic synthetic hash");
  assert.equal(ovf.beyondLegacyGridCap, true);
  assert.equal(ovf.status, "cached");
  assert.equal(ovf.cachedOptionsJSON, JSON.stringify([{ title: "Resolve" }]));

  const hist = relRows.find((r) => r.clientName === "RelOnly Co");
  assert.equal(hist.status, "superseded", "auto_resolved with ignore_reason must map to superseded for ignored history view");

  const handled = await readHandledPulseAlertHashes(sb, { clientIds: [CLIENT_REL_ONLY] });
  assert.equal(handled.relonlyfp1, "superseded");

  // Direct unit check on pre-0062 payload._cachedOptionsJson fallback
  const fallbackCompat = mapPulseAlertRowToCompatMemoryRow({
    id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
    client_id: CLIENT_REL_READ,
    client_name: "RelRead Co",
    alert_type: "invoiceDashboardDiscr",
    subject_key: "acc_inv:f1",
    status: "active",
    cached_options_json: "",
    payload: { _cachedOptionsJson: JSON.stringify([{ title: "Pre-0062 opt" }]) },
  });
  assert.equal(fallbackCompat.cachedOptionsJSON, JSON.stringify([{ title: "Pre-0062 opt" }]));
});

test("Cat168.5: compactPulseAlerts retains protected rows, honors shadow active rows, prunes stale rows, and strips inactive options", async () => {
  resetPulseAlertsSchemaStatusCache();
  invalidateClientsAlertsExecModeCache();
  const daysAgo = (d) => new Date(Date.now() - d * 86_400_000).toISOString();

  const sb = createInMemorySupabase(
    makeBaseTables({
      alert_memory: [
        { fingerprint_hash: "shadowkeep95d", client_name: "Shadow Co", status: "cached", alert_type: "uninvoiced_revenue" },
      ],
      pulse_alerts: [
        { id: "10000000-0000-4000-8000-000000000001", client_id: CLIENT_REL_ONLY, client_name: "RelOnly Co", alert_type: "t1", subject_key: "s1", status: "ignored", ignore_reason: "keep", cached_options_json: "stale", last_rechecked_at: daysAgo(500), payload: {} },
        { id: "10000000-0000-4000-8000-000000000002", client_id: CLIENT_REL_ONLY, client_name: "RelOnly Co", alert_type: "t1", subject_key: "s2", status: "accepted", ignore_reason: "", cached_options_json: "stale2", last_rechecked_at: daysAgo(500), payload: {} },
        { id: "10000000-0000-4000-8000-000000000003", client_id: CLIENT_REL_ONLY, client_name: "RelOnly Co", alert_type: "t1", subject_key: "s3", status: "snoozed", ignore_reason: "", cached_options_json: "keep-task-opt", last_rechecked_at: daysAgo(500), payload: {} },
        { id: "10000000-0000-4000-8000-000000000004", client_id: CLIENT_REL_ONLY, client_name: "RelOnly Co", alert_type: "t1", subject_key: "s4", status: "auto_resolved", ignore_reason: "hist", cached_options_json: "", last_rechecked_at: daysAgo(500), payload: {} },
        { id: "10000000-0000-4000-8000-000000000005", client_id: CLIENT_REL_ONLY, client_name: "RelOnly Co", alert_type: "t1", subject_key: "s5", status: "auto_resolved", ignore_reason: "", was_accepted: true, cached_options_json: "", last_rechecked_at: daysAgo(60), payload: {} },
        { id: "10000000-0000-4000-8000-000000000006", client_id: CLIENT_REL_ONLY, client_name: "RelOnly Co", alert_type: "t1", subject_key: "s6", status: "auto_resolved", ignore_reason: "", was_accepted: false, cached_options_json: "", last_rechecked_at: daysAgo(45), payload: {} },
        { id: "10000000-0000-4000-8000-000000000007", client_id: CLIENT_REL_ONLY, client_name: "RelOnly Co", alert_type: "t1", subject_key: "s7", status: "snoozed_resolved", ignore_reason: "", cached_options_json: "", last_rechecked_at: daysAgo(75), payload: {} },
        { id: "10000000-0000-4000-8000-000000000008", client_id: CLIENT_REL_ONLY, client_name: "RelOnly Co", alert_type: "t1", subject_key: "s8", status: "active", ignore_reason: "", cached_options_json: "", last_rechecked_at: daysAgo(120), payload: {} },
        { id: "10000000-0000-4000-8000-000000000009", client_id: CLIENT_SHADOW, client_name: "Shadow Co", alert_type: "t1", subject_key: "s9", status: "active", legacy_fingerprint_hash: "shadowkeep95d", ignore_reason: "", cached_options_json: "", last_rechecked_at: daysAgo(120), payload: {} },
      ],
    }),
    { strictSchema: true }
  );

  const res = await compactPulseAlerts({ supabase: sb });
  assert.equal(res.prunedRows, 3, "Should prune plain auto_resolved >30d, snoozed_resolved >60d, and non-shadow active >90d");
  assert.equal(res.keptRows, 6);
  assert.equal(res.optionsClearedCount, 2, "Should clear cached_options_json on ignored & accepted rows");

  const { data: remaining } = await sb.from("pulse_alerts").select("subject_key, cached_options_json").order("subject_key", { ascending: true });
  assert.deepEqual(remaining.map((r) => r.subject_key), ["s1", "s2", "s3", "s4", "s5", "s9"]);
  assert.equal(remaining.find((r) => r.subject_key === "s1").cached_options_json, "");
  assert.equal(remaining.find((r) => r.subject_key === "s2").cached_options_json, "");
  assert.equal(remaining.find((r) => r.subject_key === "s3").cached_options_json, "keep-task-opt");
});

test("Cat168.6: Wiring contract assertions across alertMemory, alertState, triageSweep, yeJournalTreatments, and cron", () => {
  const memSrc = readSource("services/alertMemory.js");
  assert.match(memSrc, /syncAlertMemoryRowsToPulseAlerts/);
  assert.match(memSrc, /mirrorDeleteAlertToPulseAlerts/);
  assert.match(memSrc, /mirrorArchiveClientsToPulseAlerts/);
  assert.match(memSrc, /compactPulseAlerts/);
  assert.match(memSrc, /readHandledPulseAlertHashes/);
  assert.match(memSrc, /queryPulseAlertsAsCompatMemoryRows/);

  const stateSrc = readSource("services/alertState.js");
  assert.match(stateSrc, /scheduleWaitUntil_\(async \(\) => \{\s*const \{ mirrorUnignoreAlertToPulseAlerts \}/);

  const sweepSrc = readSource("services/triageSweepService.js");
  assert.match(sweepSrc, /includeUncappedAdditions:\s*clItems\.some/);
  assert.match(sweepSrc, /skipPulseAlertsMirror:\s*true/);
  assert.match(sweepSrc, /rawLegacyOnly:\s*true/);

  const yeSrc = readSource("services/yeJournalTreatmentsService.js");
  assert.match(yeSrc, /loadActiveClientProactiveRowsForYe_/);

  const cronSrc = readSource("pages/api/cron.js");
  assert.match(cronSrc, /pulseAlertsPrunedRows/);
  assert.match(cronSrc, /pulseAlertsOptionsCleared/);
});

test("Cat168.7: relational_read preserves independent raw alert_memory reads, protects >90d active rows in compaction, keeps beyond_legacy_grid_cap out of alert_memory, and updates watchdog copy", async () => {
  resetPulseAlertsSchemaStatusCache();
  invalidateClientsAlertsExecModeCache();
  const { readAlertMemory, queryAlertMemoryTargeted, updateAlertMemoryRow } = await import("../../services/alertMemory.js");
  const { collectAndPersistAlertsBurnInTelemetry } = await import("../../services/alertsParityWatchdogService.js");
  const daysAgo = (d) => new Date(Date.now() - d * 86_400_000).toISOString();

  const h = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        { id: CLIENT_REL_READ, client_name: "RelRead Co", normalized_key: "relread_co", status: "live", alerts_exec_mode: "relational_read", metadata: { alerts_exec_mode: "relational_read", pulseLive: true } },
        { id: CLIENT_REL_ONLY, client_name: "RelOnly Co", normalized_key: "relonly_co", status: "live", alerts_exec_mode: "relational_only", metadata: { alerts_exec_mode: "relational_only", pulseLive: true } },
      ],
      client_setup_state: [],
      pulse_jobs: [],
      pulse_job_invoices: [],
      pulse_job_expenses: [],
      pulse_retainer_series: [],
      pulse_retainer_periods: [],
      pulse_outgoing_items: [],
      pulse_contractor_entries: [],
      pulse_employees: [],
      accounting_invoices: [],
      accounting_direct_costs: [],
      crm_deals_raw: [],
      pma_tasks: [],
      system_config: [
        { key: "control_plane_mode", value: "supabase" },
        { key: "pulse_alerts_burnin_telemetry", value: { lastRunStatus: "mismatch", activeIncidentFingerprint: "prevfp", lastAlertEmailSentAt: daysAgo(1), cleanDaysHistory: [] } },
      ],
      alert_memory: [
        { fingerprint_hash: "leg_only_fp_1", client_name: "RelRead Co", alert_type: "uninvoiced_revenue", status: "cached", category: "proactive", alert_summary: "Legacy row", data_snapshot: JSON.stringify({ stableJobKey: "job-1" }), first_seen: daysAgo(120), last_seen: daysAgo(120), last_rechecked: daysAgo(120), ignore_reason: "", cached_options_json: "" },
        { fingerprint_hash: "relonly_leg_1", client_name: "RelOnly Co", alert_type: "uninvoiced_revenue", status: "cached", category: "proactive", alert_summary: "Should be filtered", data_snapshot: "{}", first_seen: daysAgo(1), last_seen: daysAgo(1), last_rechecked: daysAgo(1), ignore_reason: "", cached_options_json: "" },
      ],
      pulse_alerts: [
        {
          id: "20000000-0000-4000-8000-000000000001",
          client_id: CLIENT_REL_READ,
          client_name: "RelRead Co",
          category: "proactive",
          alert_type: "uninvoiced_revenue",
          subject_key: "job:job-1",
          condition_hash: "cond-1",
          legacy_fingerprint_hash: "leg_only_fp_1",
          status: "active",
          alert_summary: "Relational row (old >90d)",
          cached_options_json: "",
          beyond_legacy_grid_cap: false,
          ignore_reason: "",
          payload: { stableJobKey: "job-1" },
          history: [],
          first_seen_at: daysAgo(120),
          last_seen_at: daysAgo(120),
          last_rechecked_at: daysAgo(120),
        },
        {
          id: "20000000-0000-4000-8000-000000000002",
          client_id: CLIENT_REL_READ,
          client_name: "RelRead Co",
          category: "proactive",
          alert_type: "salary_forecast_in_actual_month",
          subject_key: "emp_ym:overflow-55:2026-12",
          condition_hash: "ovf-cond-2",
          legacy_fingerprint_hash: "",
          status: "active",
          alert_summary: "Overflow employee 55",
          cached_options_json: "",
          beyond_legacy_grid_cap: true,
          ignore_reason: "",
          payload: { monthKey: "2026-12" },
          history: [],
          first_seen_at: daysAgo(2),
          last_seen_at: daysAgo(2),
          last_rechecked_at: daysAgo(2),
        },
      ],
    },
    redisOpen: true,
    controlPlaneSource: "supabase",
  });
  const sb = h.supabase;

  try {
    // 1. Default live read serves pulse_alerts (including beyond_legacy_grid_cap row)
    const liveRows = await readAlertMemory(null, "ac-test", { bypassCache: true });
    assert.equal(liveRows.length, 2);
    const ovfLive = liveRows.find((r) => r.beyondLegacyGridCap);
    assert.ok(ovfLive, "Live read under relational_read must surface beyond_legacy_grid_cap row");

    // 2. rawLegacyOnly read returns raw alert_memory for relational_read, excluding relational_only
    const rawRows = await readAlertMemory(null, "ac-test", { bypassCache: true, rawLegacyOnly: true });
    assert.equal(rawRows.length, 1);
    assert.equal(rawRows[0].fingerprintHash, "leg_only_fp_1");

    const rawTargeted = await queryAlertMemoryTargeted(null, "ac-test", { clientName: "RelRead Co", rawLegacyOnly: true });
    assert.equal(rawTargeted.length, 1);
    assert.equal(rawTargeted[0].fingerprintHash, "leg_only_fp_1");

    // 3. Updating a beyond_legacy_grid_cap row updates pulse_alerts and skips alert_memory
    await updateAlertMemoryRow(null, "ac-test", null, {
      ...ovfLive,
      status: "ignored",
      ignoreReason: "Overflow acknowledged",
    });
    const { data: legAfter } = await sb.from("alert_memory").select("fingerprint_hash").eq("client_name", "RelRead Co");
    assert.equal(legAfter.length, 1, "beyond_legacy_grid_cap row must NOT be written into alert_memory");
    const { data: paOvfAfter } = await sb
      .from("pulse_alerts")
      .select("status, ignore_reason, legacy_fingerprint_hash, beyond_legacy_grid_cap")
      .eq("id", "20000000-0000-4000-8000-000000000002")
      .single();
    assert.equal(paOvfAfter.status, "ignored");
    assert.equal(paOvfAfter.ignore_reason, "Overflow acknowledged");
    assert.equal(paOvfAfter.legacy_fingerprint_hash, "");
    assert.equal(paOvfAfter.beyond_legacy_grid_cap, true);

    // 4. compactPulseAlerts preserves >90d active rows for relational_read clients when still in alert_memory
    const compactRes = await compactPulseAlerts({ supabase: sb });
    assert.equal(compactRes.prunedRows, 0, "compactPulseAlerts must keep >90d active row tracked in alert_memory under relational_read");

    // 5. Parity check remains green (beyond_legacy_grid_cap ignored row does not cause false drift)
    const parity = await verifyRelationalAlertsParity({ clientName: "RelRead Co", onlyActive: false, supabase: sb });
    assert.equal(parity.parityReport.results[0].matched, true);

    // 6. Parity recovery/alert email copy reflects relational_read live reads
    const sent = [];
    await collectAndPersistAlertsBurnInTelemetry({
      triggerSource: "test_rel_read",
      supabase: sb,
      sendMailFn: async (msg) => { sent.push(msg); },
    });
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /relational pulse_alerts/);
  } finally {
    invalidateClientsAlertsExecModeCache();
  }
});

test("Cat168.8 — consolidateSingletonAlertCandidates consolidates legacy sub_zero_cash_dip keys onto cash_dip:client", async () => {
  const { consolidateSingletonAlertCandidates } = await import("../../services/relationalAlertsIdentityService.js");
  const nowIso = "2026-12-31T19:15:00.000Z";

  // Scenario A (Incredibbles): legacy hashed row is accepted (higher priority) while canonical cash_dip:client is active
  const legacyAccepted = {
    id: "4e94ff84",
    subject_key: "cash_dip:23c1caee3ff7c0fc",
    status: "accepted",
    condition_hash: "cond-win",
    handled_condition_hash: "hcond-win",
    legacy_fingerprint_hash: "a45c112588eb295f",
    legacy_alert_key: "sub_zero_cash_dip|Incredibble|2026-12|incl_pipe",
    alert_summary: "Dip -£5,174",
    actioned_at: "2026-12-24T09:35:29Z",
    actioned_by_email: "paul@gothrive.uk",
    actioned_by_name: "Paul",
    payload: { worstBalance: -5173.65 },
    first_seen_at: "2026-12-19T19:00:47Z",
    last_seen_at: "2026-12-24T09:35:29Z",
    history: [{ at: "2026-12-24T09:35:29Z", event: "accepted", status: "accepted" }],
  };
  const canonicalActive = {
    id: "973ac1b6",
    subject_key: "cash_dip:client",
    status: "active",
    condition_hash: "cond-old",
    legacy_fingerprint_hash: "a45c112588eb295f",
    actioned_by_email: "",
    payload: { worstBalance: -13123.14 },
    first_seen_at: "2026-12-22T13:30:59Z",
    last_seen_at: "2026-12-31T13:42:45Z",
    history: [{ at: "2026-12-31T13:42:45Z", event: "revived", status: "active" }],
  };

  const resA = consolidateSingletonAlertCandidates({
    alertType: "sub_zero_cash_dip",
    canonicalSubjectKey: "cash_dip:client",
    candidates: [legacyAccepted, canonicalActive],
    nowIso,
  });
  assert.equal(resA.winner, canonicalActive, "Canonical cash_dip:client row must become the winning row");
  assert.equal(canonicalActive.status, "accepted");
  assert.equal(canonicalActive.actioned_by_email, "paul@gothrive.uk");
  assert.equal(canonicalActive.payload.worstBalance, -5173.65);
  assert.equal(canonicalActive.first_seen_at, "2026-12-19T19:00:47Z");
  assert.ok(canonicalActive.history.some((h) => h.event === "consolidated_legacy_subject_key" && h.from === "cash_dip:23c1caee3ff7c0fc"));
  assert.equal(resA.extraSuperseded.length, 1);
  assert.equal(legacyAccepted.status, "auto_resolved");
  assert.match(legacyAccepted.auto_resolved_reason, /cash_dip:client/);

  // Scenario B (Orinoco): canonical cash_dip:client is accepted AND legacy hashed row is also accepted
  const oriCanonical = {
    id: "a9934738",
    subject_key: "cash_dip:client",
    status: "accepted",
    history: [],
  };
  const oriLegacy = {
    id: "2480e236",
    subject_key: "cash_dip:23c1caee3ff7c0fc",
    status: "accepted",
    history: [],
  };
  const resB = consolidateSingletonAlertCandidates({
    alertType: "sub_zero_cash_dip",
    canonicalSubjectKey: "cash_dip:client",
    candidates: [oriCanonical, oriLegacy],
    nowIso,
  });
  assert.equal(resB.winner, oriCanonical);
  assert.equal(oriCanonical.status, "accepted");
  assert.equal(resB.extraSuperseded.length, 1);
  assert.equal(oriLegacy.status, "auto_resolved");

  // Scenario C: reversed order [canonicalActive, legacyAccepted] must produce identical result
  const revLegacyAccepted = {
    id: "rev-leg",
    subject_key: "cash_dip:23c1caee3ff7c0fc",
    status: "accepted",
    condition_hash: "cond-win",
    handled_condition_hash: "hcond-win",
    legacy_fingerprint_hash: "a45c112588eb295f",
    actioned_by_email: "paul@gothrive.uk",
    payload: { worstBalance: -5173.65 },
    first_seen_at: "2026-12-19T19:00:47Z",
    last_seen_at: "2026-12-24T09:35:29Z",
    history: [{ at: "2026-12-24T09:35:29Z", event: "accepted", status: "accepted" }],
  };
  const revCanonicalActive = {
    id: "rev-can",
    subject_key: "cash_dip:client",
    status: "active",
    condition_hash: "cond-old",
    legacy_fingerprint_hash: "a45c112588eb295f",
    actioned_by_email: "",
    payload: { worstBalance: -13123.14 },
    first_seen_at: "2026-12-22T13:30:59Z",
    last_seen_at: "2026-12-31T13:42:45Z",
    history: [{ at: "2026-12-31T13:42:45Z", event: "revived", status: "active" }],
  };
  const resC = consolidateSingletonAlertCandidates({
    alertType: "sub_zero_cash_dip",
    canonicalSubjectKey: "cash_dip:client",
    candidates: [revCanonicalActive, revLegacyAccepted],
    nowIso,
  });
  assert.equal(resC.winner, revCanonicalActive);
  assert.equal(revCanonicalActive.status, "accepted");
  assert.equal(revCanonicalActive.actioned_by_email, "paul@gothrive.uk");
  assert.equal(revCanonicalActive.payload.worstBalance, -5173.65);
  assert.equal(revCanonicalActive.first_seen_at, "2026-12-19T19:00:47Z");
  assert.equal(resC.extraSuperseded.length, 1);
  assert.equal(revLegacyAccepted.status, "auto_resolved");
});
