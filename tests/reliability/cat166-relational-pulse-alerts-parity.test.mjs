import test from "node:test";
import assert from "node:assert/strict";

import { createInMemorySupabase } from "./helpers/in-memory-supabase.mjs";
import {
  ALERTS_SHADOW_BURNIN_REQUIRED_DAYS,
  ALERT_TYPE_MANIFEST,
  OPERATIONAL_ALERT_VIEWS,
  validateAlertTypeManifestCompleteness,
  deriveAlertSubjectAndCondition,
  createProactiveSweepSubjectMatcher,
  resolveCanonicalAlertTypeAndCategory,
  normalizeCanonicalAlertCategory,
} from "../../services/relationalAlertsIdentityService.js";
import {
  loadProactiveSweepSubjectMatcher,
  reconcileClientPulseAlerts,
  setClientAlertsExecMode,
  syncAlertMemoryRowsToPulseAlerts,
} from "../../services/relationalAlertsService.js";
import {
  ALERTS_BURNIN_TELEMETRY_KEY,
  computeBurnInStreakSummary_,
  verifyRelationalAlertsParity,
  collectAndPersistAlertsBurnInTelemetry,
  notifyShadowAlertsRuntimeError,
} from "../../services/alertsParityWatchdogService.js";
import { resetPulseAlertsSchemaStatusCache } from "../../services/pulseAlertsSchemaStatus.js";
import { findPreviousIgnoreReason, findSupersededIgnoredMemoryRows } from "../../services/alertMemory.js";
import { extractCrmComparisonSnapshot } from "../../services/alertFingerprint.js";

const CLIENT_ID = "11111111-1111-4111-8111-111111111111";
const JOB_ID = "22222222-2222-4222-8222-222222222222";
const ACC_INV_ID = "33333333-3333-4333-8333-333333333333";
const EMP_ID = "44444444-4444-4444-8444-444444444444";

test("Cat166.1: ALERT_TYPE_MANIFEST covers all 56 canonical alert types + 2 operational views", () => {
  const check = validateAlertTypeManifestCompleteness();
  assert.equal(check.ok, true, `Manifest incomplete: ${JSON.stringify(check)}`);
  assert.equal(check.totalCount, 56);
  assert.equal(check.expectedCount, 56);
  assert.deepEqual(OPERATIONAL_ALERT_VIEWS, ["get_overdue_invoices", "get_stale_pipeline_jobs"]);
  assert.equal(ALERTS_SHADOW_BURNIN_REQUIRED_DAYS, 21);
  assert.equal(ALERT_TYPE_MANIFEST.invoiceDashboardDiscr.category, "discrepancy");
  assert.equal(ALERT_TYPE_MANIFEST.invoiceStaleUnsentChanges.category, "info");
  assert.equal(ALERT_TYPE_MANIFEST.uninvoiced_revenue.category, "proactive");
  assert.equal(ALERT_TYPE_MANIFEST.retainer_schedule_anomaly.category, "proactive");
  assert.equal(ALERT_TYPE_MANIFEST.retainer_schedule_anomaly.adminOnly, false);
  assert.equal(ALERT_TYPE_MANIFEST.retainer_credit_adjusted_invoice.category, "proactive");
  assert.equal(ALERT_TYPE_MANIFEST.retainer_credit_adjusted_invoice.adminOnly, false);
  assert.equal(ALERT_TYPE_MANIFEST.sheet_bridge_retainer_edit.category, "proactive");
  assert.equal(ALERT_TYPE_MANIFEST.sheet_bridge_retainer_edit.adminOnly, true);
  assert.equal(ALERT_TYPE_MANIFEST.duplicate_confirmed_job.category, "proactive");
  assert.equal(ALERT_TYPE_MANIFEST.duplicate_confirmed_job.adminOnly, false);
  assert.equal(ALERT_TYPE_MANIFEST.closed_month_date_change.category, "proactive");
  assert.equal(ALERT_TYPE_MANIFEST.closed_month_date_change.adminOnly, false);
});

test("Cat166.2: Dual-key identity is rename-proof, row-shift-proof, and condition-sensitive", () => {
  const invBase = {
    type: "invoice",
    flagType: "invoiceDashboardDiscr",
    clientName: "Acme Ltd",
    entityMeta: { accountingId: ACC_INV_ID, domain: "inv", entityType: "accounting_invoice" },
    data: { accounting: ["Client A", "Job 1", "1000", "833.33", "166.67", "INV-100"], confirmed: [], flags: ["1"] },
  };
  const invRenamed = {
    ...invBase,
    clientName: "Acme Holdings Ltd",
    rowNumber: 99,
  };
  const invEdited = {
    ...invBase,
    data: { accounting: ["Client A", "Job 1", "2500", "2083.33", "416.67", "INV-100"], confirmed: [], flags: ["1"] },
  };

  const d1 = deriveAlertSubjectAndCondition(invBase, { clientId: CLIENT_ID });
  const d2 = deriveAlertSubjectAndCondition(invRenamed, { clientId: CLIENT_ID });
  const d3 = deriveAlertSubjectAndCondition(invEdited, { clientId: CLIENT_ID });

  assert.equal(d1.subjectKey, `acc_inv:${ACC_INV_ID}`);
  assert.equal(d1.subjectKey, d2.subjectKey, "Client rename must not change subjectKey");
  assert.equal(d1.conditionHash, d2.conditionHash, "Client rename/row shift must not change conditionHash");
  assert.equal(d1.subjectKey, d3.subjectKey, "Value edit must keep same subjectKey");
  assert.notEqual(d1.conditionHash, d3.conditionHash, "Value edit must change conditionHash");

  // Direct cost edits keep same subjectKey by txId while changing conditionHash
  const exp1 = deriveAlertSubjectAndCondition({
    type: "expense",
    flagType: "contractorsDashboardDiscr",
    clientName: "Acme Ltd",
    data: { accounting: ["01-Jan-26", "Vendor A", "500", "REF1", "321 - Sub", "PAID", "TX-999", "", "0", "500"], confirmed: [], flags: ["1"] },
  }, { clientId: CLIENT_ID });
  const exp2 = deriveAlertSubjectAndCondition({
    type: "expense",
    flagType: "contractorsDashboardDiscr",
    clientName: "Acme Ltd",
    data: { accounting: ["02-Jan-26", "Vendor A", "750", "REF1", "321 - Sub", "PAID", "TX-999", "", "0", "750"], confirmed: [], flags: ["1"] },
  }, { clientId: CLIENT_ID });
  assert.equal(exp1.subjectKey, "dir_tx:tx-999");
  assert.equal(exp1.subjectKey, exp2.subjectKey);
  assert.notEqual(exp1.conditionHash, exp2.conditionHash);

  // CRM deal rename preserves subjectKey when real external CRM ID is present
  const crm1 = deriveAlertSubjectAndCondition({
    type: "crm",
    flagType: "crmPipeDashDiscr",
    clientName: "Acme Ltd",
    metadata: { crmDealExternalId: "hs-12345" },
    data: { crmData: ["Old Co", "Old Deal", "P-1", "1000"], sheetData: [], flags: ["1"] },
  }, { clientId: CLIENT_ID });
  const crm2 = deriveAlertSubjectAndCondition({
    type: "crm",
    flagType: "crmPipeDashDiscr",
    clientName: "Acme Ltd",
    metadata: { crmDealExternalId: "hs-12345" },
    data: { crmData: ["New Co", "New Deal", "P-1", "1000"], sheetData: [], flags: ["1"] },
  }, { clientId: CLIENT_ID });
  assert.equal(crm1.subjectKey, "crm_ext:pipe:hs-12345");
  assert.equal(crm1.subjectKey, crm2.subjectKey);

  // Employee alert survives name rename via employeeUuid
  const emp1 = deriveAlertSubjectAndCondition({
    alertType: "salary_forecast_in_actual_month",
    clientName: "Acme Ltd",
    alertKey: "salary_forecast_in_actual_month|Acme Ltd|Alice|2026-06",
    metadata: { employeeUuid: EMP_ID, employeeName: "Alice", periodYm: "2026-06" },
  }, { clientId: CLIENT_ID });
  const emp2 = deriveAlertSubjectAndCondition({
    alertType: "salary_forecast_in_actual_month",
    clientName: "Acme Holdings Ltd",
    alertKey: "salary_forecast_in_actual_month|Acme Holdings Ltd|Alice Smith|2026-06",
    metadata: { employeeUuid: EMP_ID, employeeName: "Alice Smith", periodYm: "2026-06" },
  }, { clientId: CLIENT_ID });
  assert.equal(emp1.subjectKey, `emp_ym:${EMP_ID}:2026-06`);
  assert.equal(emp1.subjectKey, emp2.subjectKey);
});

test("Cat166.3: reconcileClientPulseAlerts lifecycle + strictSchema validation (0061)", async () => {
  resetPulseAlertsSchemaStatusCache();
  const sb = createInMemorySupabase(
    {
      clients: [
        { id: CLIENT_ID, client_name: "Acme Ltd", status: "live", alerts_exec_mode: "shadow", metadata: { alerts_exec_mode: "shadow" } },
      ],
      pulse_jobs: [
        { id: JOB_ID, client_id: CLIENT_ID, tab_type: "confirmed", customer_name: "Cust", job_name: "Build", project_code: "P-1" },
      ],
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
      pulse_alerts: [],
      pma_tasks: [],
      alert_memory: [],
      system_config: [],
    },
    { strictSchema: true }
  );

  // 1. Raise uninvoiced_new_job
  const r1 = await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_ID,
    clientName: "Acme Ltd",
    nowIso: "2026-12-01T10:00:00.000Z",
    sweepItems: [
      {
        clientName: "Acme Ltd",
        alertType: "uninvoiced_new_job",
        category: "proactive",
        alerts: [
          {
            clientName: "Acme Ltd",
            alertType: "uninvoiced_new_job",
            alertKey: "uninvoiced_new_job|Acme Ltd|P-1",
            stableJobKey: "cust|build|code:p-1",
            summary: "Uninvoiced new job P-1",
            metadata: { jobUuid: JOB_ID, projectCode: "P-1", stableJobKey: "cust|build|code:p-1" },
          },
        ],
      },
    ],
  });
  assert.equal(r1.created, 1);

  // 2. uninvoiced_revenue supersedes uninvoiced_new_job for same job_id
  const r2 = await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_ID,
    clientName: "Acme Ltd",
    nowIso: "2026-12-02T10:00:00.000Z",
    sweepItems: [
      {
        clientName: "Acme Ltd",
        alertType: "uninvoiced_revenue",
        category: "proactive",
        alerts: [
          {
            clientName: "Acme Ltd",
            alertType: "uninvoiced_revenue",
            alertKey: "uninvoiced_revenue|Acme Ltd|P-1",
            stableJobKey: "cust|build|code:p-1",
            summary: "Uninvoiced revenue P-1",
            metadata: { jobUuid: JOB_ID, projectCode: "P-1", stableJobKey: "cust|build|code:p-1" },
          },
        ],
      },
    ],
  });
  assert.equal(r2.created, 1);
  assert.ok(r2.autoResolved >= 1);

  const { data: rowsAfterSupersede } = await sb
    .from("pulse_alerts")
    .select("alert_type, status, job_id")
    .eq("client_id", CLIENT_ID);
  const newJobRow = rowsAfterSupersede.find((x) => x.alert_type === "uninvoiced_new_job");
  const revRow = rowsAfterSupersede.find((x) => x.alert_type === "uninvoiced_revenue");
  assert.equal(newJobRow.status, "auto_resolved");
  assert.equal(revRow.status, "active");
  assert.equal(revRow.job_id, JOB_ID);

  // 3. Snooze expiry wakes snoozed alert back to active with system note
  await sb
    .from("pulse_alerts")
    .update({ status: "snoozed", snoozed_until: "2026-12-01T00:00:00.000Z" })
    .eq("client_id", CLIENT_ID)
    .eq("alert_type", "uninvoiced_revenue");

  const r3 = await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_ID,
    clientName: "Acme Ltd",
    nowIso: "2026-12-03T10:00:00.000Z",
    sweepItems: [
      {
        clientName: "Acme Ltd",
        alertType: "uninvoiced_revenue",
        category: "proactive",
        alerts: [
          {
            clientName: "Acme Ltd",
            alertType: "uninvoiced_revenue",
            alertKey: "uninvoiced_revenue|Acme Ltd|P-1",
            stableJobKey: "cust|build|code:p-1",
            summary: "Uninvoiced revenue P-1",
            metadata: { jobUuid: JOB_ID, projectCode: "P-1", stableJobKey: "cust|build|code:p-1" },
          },
        ],
      },
    ],
  });
  assert.equal(r3.woken, 1);

  const { data: wokeRow } = await sb
    .from("pulse_alerts")
    .select("status, further_notes")
    .eq("client_id", CLIENT_ID)
    .eq("alert_type", "uninvoiced_revenue")
    .single();
  assert.equal(wokeRow.status, "active");
  assert.equal(wokeRow.further_notes[0].text, "Snooze expired — returned to active alerts.");
});

test("Cat166.4: 21-day burn-in streak resets on mismatch and gates relational_read promotion", async () => {
  resetPulseAlertsSchemaStatusCache();
  // Build 20 consecutive clean days
  const days20 = [];
  for (let d = 1; d <= 20; d++) {
    days20.push(`2026-12-${String(d).padStart(2, "0")}`);
  }
  const s20 = computeBurnInStreakSummary_({ cleanDaysHistory: days20 }, null, "2026-12-20");
  assert.equal(s20.consecutiveCleanDays, 20);
  assert.equal(s20.daysRemaining, 1);
  assert.equal(s20.readyForReadCutover, false);

  // Day 21 clean -> ready!
  const s21 = computeBurnInStreakSummary_(
    s20,
    { shadowClientsChecked: 3, mismatchClientsCount: 0, errorClientsCount: 0 },
    "2026-12-21"
  );
  assert.equal(s21.consecutiveCleanDays, 21);
  assert.equal(s21.daysRemaining, 0);
  assert.equal(s21.readyForReadCutover, true);

  // Any mismatch resets streak to 0
  const sReset = computeBurnInStreakSummary_(
    s21,
    { shadowClientsChecked: 3, mismatchClientsCount: 1, errorClientsCount: 0 },
    "2026-12-22"
  );
  assert.equal(sReset.consecutiveCleanDays, 0);
  assert.equal(sReset.readyForReadCutover, false);

  // Verify setClientAlertsExecMode blocks promotion at 20 days, allows APPTEST canary, allows rollback
  const sb = createInMemorySupabase(
    {
      clients: [
        { id: CLIENT_ID, client_name: "Acme Ltd", status: "live", alerts_exec_mode: "shadow", metadata: { alerts_exec_mode: "shadow" } },
        { id: "99999999-9999-4999-8999-999999999999", client_name: "APPTEST", status: "live", alerts_exec_mode: "shadow", metadata: { alerts_exec_mode: "shadow" } },
      ],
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
      pulse_alerts: [],
      pma_tasks: [],
      alert_memory: [],
      system_config: [
        { key: ALERTS_BURNIN_TELEMETRY_KEY, value: s20 },
      ],
    },
    { strictSchema: true }
  );

  await assert.rejects(
    () => setClientAlertsExecMode("Acme Ltd", "relational_read", { supabase: sb }),
    /21-day shadow burn-in gate/
  );

  const canary = await setClientAlertsExecMode("APPTEST", "relational_read", { supabase: sb });
  assert.equal(canary.alertsExecMode, "relational_read");

  const rollback = await setClientAlertsExecMode("APPTEST", "legacy", { supabase: sb });
  assert.equal(rollback.alertsExecMode, "legacy");

  const parity = await verifyRelationalAlertsParity({ clientName: "Acme Ltd", onlyActive: false, supabase: sb });
  assert.equal(parity.success, true);
  assert.equal(parity.parityReport.matchedClientsCount, 1);
  assert.equal(parity.parityReport.mismatchClientsCount, 0);
});

test("Cat166.5: Deleted job preserves subject_key while nulling FK; churned CRM deal re-links by external_id", () => {
  const deletedJobId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const oldCrmDealId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const liveCrmDealId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const entityLookups = {
    crmByExtId: new Map([["hubspot-deal-99", liveCrmDealId]]),
    liveIds: {
      job_id: new Set(),
      secondary_job_id: new Set(),
      job_invoice_id: new Set(),
      job_expense_id: new Set(),
      retainer_series_id: new Set(),
      retainer_period_id: new Set(),
      outgoing_item_id: new Set(),
      contractor_entry_id: new Set(),
      employee_id: new Set(),
      accounting_invoice_id: new Set(),
      accounting_direct_cost_id: new Set(),
      crm_deal_id: new Set([liveCrmDealId]),
    },
  };

  const deletedJobDerived = deriveAlertSubjectAndCondition(
    {
      clientName: "Acme Ltd",
      alertType: "uninvoiced_revenue",
      alertKey: "uninvoiced_revenue|Acme Ltd|P-OLD",
      summary: "Deleted job alert",
      metadata: { jobUuid: deletedJobId },
    },
    { clientId: CLIENT_ID, clientName: "Acme Ltd", entityLookups }
  );
  assert.equal(deletedJobDerived.subjectKey, `job:${deletedJobId}`);
  assert.equal(deletedJobDerived.entityFks.job_id, null);
  assert.deepEqual(deletedJobDerived.staleFksCleared, ["job_id"]);

  const churnedCrmDerived = deriveAlertSubjectAndCondition(
    {
      clientName: "Acme Ltd",
      type: "crm",
      flagType: "crmPipeDashDiscr",
      mode: "Pipeline",
      entityMeta: { crmDealId: oldCrmDealId, entityKey: "hubspot-deal-99" },
      metadata: { crmDealExternalId: "hubspot-deal-99" },
      data: { crmData: ["Acme", "Retainer Deal", "RSC-99"], sheetData: [] },
    },
    { clientId: CLIENT_ID, clientName: "Acme Ltd", entityLookups }
  );
  assert.equal(churnedCrmDerived.subjectKey, "crm_ext:pipe:hubspot-deal-99");
  assert.equal(churnedCrmDerived.entityFks.crm_deal_id, liveCrmDealId);
  assert.deepEqual(churnedCrmDerived.staleFksCleared, []);
});

test("Cat166.6: Immediate deduplicated emails fire on parity mismatch, recovery, and runtime errors", async () => {
  resetPulseAlertsSchemaStatusCache();
  const sentEmails = [];
  const sendMailFn = async (msg) => {
    sentEmails.push(msg);
  };
  const fp = "fp-inv-100-parity";
  const sb = createInMemorySupabase(
    {
      clients: [
        { id: CLIENT_ID, client_name: "Acme Ltd", status: "live", alerts_exec_mode: "shadow", metadata: { alerts_exec_mode: "shadow" } },
      ],
      pulse_jobs: [],
      pulse_job_invoices: [],
      pulse_job_expenses: [],
      pulse_retainer_series: [],
      pulse_retainer_periods: [],
      pulse_outgoing_items: [],
      pulse_contractor_entries: [],
      pulse_employees: [],
      accounting_invoices: [{ id: ACC_INV_ID, client_id: CLIENT_ID, invoice_number: "INV-100", external_id: "xero-100", record_kind: "invoice" }],
      accounting_direct_costs: [],
      crm_deals_raw: [],
      pulse_alerts: [
        {
          id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          client_id: CLIENT_ID,
          client_name: "Acme Ltd",
          category: "discrepancy",
          alert_type: "invoiceDashboardDiscr",
          subject_key: `acc_inv:${ACC_INV_ID}`,
          legacy_fingerprint_hash: fp,
          status: "active",
          ignore_reason: "",
          review_after_date: "",
          snoozed_until: null,
          task_note: "",
          further_notes: [],
          beyond_legacy_grid_cap: false,
        },
      ],
      pma_tasks: [],
      alert_memory: [
        {
          id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
          fingerprint_hash: fp,
          alert_type: "invoiceDashboardDiscr",
          client_name: "Acme Ltd",
          alert_summary: "Invoice INV-100 mismatch",
          status: "cached",
          ignore_reason: "",
          last_seen: "2026-12-20T10:00:00.000Z",
          data_snapshot: JSON.stringify({
            type: "invoice",
            flagType: "invoiceDashboardDiscr",
            entityMeta: { accountingId: ACC_INV_ID, domain: "inv", entityType: "accounting_invoice" },
          }),
          category: "discrepancy",
        },
      ],
      system_config: [],
    },
    { strictSchema: true }
  );

  // 1. Clean run -> 0 emails, 1/21 clean day
  const cleanRes = await collectAndPersistAlertsBurnInTelemetry({
    triggerSource: "test",
    supabase: sb,
    sendMailFn,
  });
  assert.equal(cleanRes.emailed, false);
  assert.equal(cleanRes.consecutiveCleanDays, 1);
  assert.equal(sentEmails.length, 0);

  // 2. Introduce status mismatch -> immediate email + streak reset to 0
  await sb
    .from("pulse_alerts")
    .update({ status: "ignored", ignore_reason: "Drift" })
    .eq("client_id", CLIENT_ID);
  const mismatchRes = await collectAndPersistAlertsBurnInTelemetry({
    triggerSource: "test",
    supabase: sb,
    sendMailFn,
  });
  assert.equal(mismatchRes.emailed, true);
  assert.equal(mismatchRes.consecutiveCleanDays, 0);
  assert.equal(mismatchRes.emailSubject, "Pulse alerts shadow parity: 1 client issue detected");
  assert.equal(sentEmails.length, 1);
  assert.ok(sentEmails[0].html.includes("/pma"));
  assert.ok(sentEmails[0].text.includes("/pma"));

  // 3. Repeat identical mismatch inside cooldown -> deduplicated (no duplicate email)
  const repeatRes = await collectAndPersistAlertsBurnInTelemetry({
    triggerSource: "test",
    supabase: sb,
    sendMailFn,
  });
  assert.equal(repeatRes.emailed, false);
  assert.equal(sentEmails.length, 1);

  // 4. Resolve mismatch -> recovery email sent
  await sb
    .from("pulse_alerts")
    .update({ status: "active", ignore_reason: "" })
    .eq("client_id", CLIENT_ID);
  const recoveredRes = await collectAndPersistAlertsBurnInTelemetry({
    triggerSource: "test",
    supabase: sb,
    sendMailFn,
  });
  assert.equal(recoveredRes.emailed, true);
  assert.equal(recoveredRes.emailSubject, "Pulse alerts shadow parity: all parity issues resolved");
  assert.equal(sentEmails.length, 2);

  // 5. Runtime shadow sync error -> immediate email + streak reset to 0
  const errRes = await notifyShadowAlertsRuntimeError({
    clientName: "Acme Ltd",
    source: "triage_sweep_reconcile",
    errorMessage: "Simulated FK failure",
    supabase: sb,
    sendMailFn,
  });
  assert.equal(errRes.emailed, true);
  assert.equal(errRes.emailSubject, "Pulse alerts shadow sync error: Acme Ltd");
  assert.equal(sentEmails.length, 3);
  const { data: cfg } = await sb
    .from("system_config")
    .select("value")
    .eq("key", ALERTS_BURNIN_TELEMETRY_KEY)
    .maybeSingle();
  assert.equal(cfg.value.consecutiveCleanDays, 0);
  assert.equal(cfg.value.lastRunStatus, "mismatch");
});

test("Cat166.7: pending_automation status matches legacy evaluateAutomationStatus_ verbatim", async () => {
  resetPulseAlertsSchemaStatusCache();
  const sb = createInMemorySupabase(
    {
      clients: [
        { id: CLIENT_ID, client_name: "Acme Ltd", status: "live", alerts_exec_mode: "shadow", metadata: { alerts_exec_mode: "shadow" } },
      ],
      pulse_jobs: [],
      pulse_job_invoices: [],
      pulse_job_expenses: [],
      pulse_retainer_series: [],
      pulse_retainer_periods: [],
      pulse_outgoing_items: [],
      pulse_contractor_entries: [],
      pulse_employees: [],
      accounting_invoices: [{ id: ACC_INV_ID, client_id: CLIENT_ID, invoice_number: "INV-200", external_id: "xero-200", record_kind: "invoice" }],
      accounting_direct_costs: [],
      crm_deals_raw: [],
      pulse_alerts: [],
      pma_tasks: [],
      alert_memory: [],
      system_config: [],
    },
    { strictSchema: true }
  );

  const detectedIso = "2026-12-20T18:00:00.000Z";
  const detectedMs = Date.parse(detectedIso);
  const sweepItem = {
    clientName: "Acme Ltd",
    alertType: "invoiceDashboardDiscr",
    category: "discrepancy",
    alerts: [
      {
        type: "invoice",
        flagType: "invoiceDashboardDiscr",
        clientName: "Acme Ltd",
        summary: "Invoice INV-200 discrepancy",
        entityMeta: { accountingId: ACC_INV_ID, domain: "inv", entityType: "accounting_invoice" },
        data: { accounting: ["Client", "Job", "100", "83.33", "16.67", "INV-200"], confirmed: [], flags: ["1"] },
      },
    ],
  };

  // Automator last ran 1h BEFORE alert was detected -> hold as pending_automation
  const r1 = await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_ID,
    clientName: "Acme Ltd",
    nowIso: detectedIso,
    clientMeta: { invFreq: "1 hr", invAutoLastRunMs: detectedMs - 3600_000 },
    sweepItems: [sweepItem],
  });
  assert.equal(r1.created, 1);

  const { data: rowPending } = await sb
    .from("pulse_alerts")
    .select("status")
    .eq("client_id", CLIENT_ID)
    .single();
  assert.equal(rowPending.status, "pending_automation");

  // Automator runs AFTER alert detection -> wakes to active
  const r2 = await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_ID,
    clientName: "Acme Ltd",
    nowIso: "2026-12-20T18:20:00.000Z",
    clientMeta: { invFreq: "1 hr", invAutoLastRunMs: detectedMs + 600_000 },
    sweepItems: [sweepItem],
  });
  assert.equal(r2.woken, 1);

  const { data: rowActive } = await sb
    .from("pulse_alerts")
    .select("status")
    .eq("client_id", CLIENT_ID)
    .single();
  assert.equal(rowActive.status, "active");
});

test("Cat166.8: Prefix-stripped invoice key migration, crmEndClient/crmJobName matching, and v1 accepted->auto_resolved", async () => {
  resetPulseAlertsSchemaStatusCache();
  const fpInv = "fp-rv-1193-legacy";
  const fpCrmIgnored = "fp-crm-ignored-legacy";
  const rvInvId = "99999999-9999-4999-8999-119311931193";
  const crmAutoResolvedId = "77777777-7777-4777-8777-777777777777";
  const crmIgnoredId = "88888888-8888-4888-8888-888888888888";

  const rvSweepAlert = {
    type: "invoice",
    flagType: "invoiceDashboardDiscr",
    clientName: "Rascal Test",
    summary: "Invoice RV-1193",
    _fingerprint: fpInv,
    entityMeta: { accountingId: rvInvId, domain: "inv", entityType: "accounting_invoice" },
    data: { accounting: ["Client", "Job", "1250", "1050", "200", "RV-1193"], confirmed: [], flags: ["", "", "1"] },
  };
  const rvDerived = deriveAlertSubjectAndCondition(rvSweepAlert, { clientId: CLIENT_ID, clientName: "Rascal Test" });

  const sb = createInMemorySupabase(
    {
      clients: [
        { id: CLIENT_ID, client_name: "Rascal Test", status: "live", alerts_exec_mode: "shadow", metadata: { alerts_exec_mode: "shadow" } },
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
        { id: rvInvId, client_id: CLIENT_ID, invoice_number: "RV-1193", external_id: "xero-rv-1193", record_kind: "invoice" },
      ],
      accounting_direct_costs: [],
      crm_deals_raw: [],
      pulse_alerts: [
        {
          id: "66666666-6666-4666-8666-119311931193",
          client_id: CLIENT_ID,
          client_name: "Rascal Test",
          category: "discrepancy",
          alert_type: "invoiceDashboardDiscr",
          subject_key: "acc_inv_no:1193",
          condition_hash: rvDerived.conditionHash,
          handled_condition_hash: rvDerived.conditionHash,
          legacy_fingerprint_hash: fpInv,
          status: "accepted",
          ignore_reason: "",
          review_after_date: "",
          snoozed_until: null,
          task_note: "",
          further_notes: [],
          beyond_legacy_grid_cap: false,
          was_accepted: false,
          first_seen_at: "2026-11-08T10:00:00.000Z",
          last_seen_at: "2026-11-08T12:00:00.000Z",
          payload: {},
          history: [],
        },
        {
          id: crmAutoResolvedId,
          client_id: CLIENT_ID,
          client_name: "Rascal Test",
          category: "discrepancy",
          alert_type: "crmConfAppDiscr",
          subject_key: "crm_deal:conf:dummy",
          condition_hash: "old-c",
          handled_condition_hash: "",
          legacy_fingerprint_hash: "fp-other-crm",
          status: "auto_resolved",
          ignore_reason: "",
          review_after_date: "",
          snoozed_until: null,
          task_note: "",
          further_notes: [],
          beyond_legacy_grid_cap: false,
          was_accepted: false,
          first_seen_at: "2026-12-15T10:00:00.000Z",
          last_seen_at: "2026-12-16T10:00:00.000Z",
          payload: {},
          history: [],
        },
        {
          id: crmIgnoredId,
          client_id: CLIENT_ID,
          client_name: "Rascal Test",
          category: "discrepancy",
          alert_type: "crmConfAppDiscr",
          subject_key: "crm_app_hash:conf:legacy",
          condition_hash: "ign-c",
          handled_condition_hash: "ign-c",
          legacy_fingerprint_hash: fpCrmIgnored,
          status: "ignored",
          ignore_reason: "Correct in pulse",
          review_after_date: "",
          snoozed_until: null,
          task_note: "",
          further_notes: [],
          beyond_legacy_grid_cap: false,
          was_accepted: false,
          first_seen_at: "2026-11-08T10:00:00.000Z",
          last_seen_at: "2026-12-03T10:00:00.000Z",
          payload: {},
          history: [],
        },
        {
          id: "55555555-5555-4555-8555-555555555555",
          client_id: CLIENT_ID,
          client_name: "Rascal Test",
          category: "discrepancy",
          alert_type: "invoiceDashboardDiscr",
          subject_key: "acc_inv_no:0063",
          condition_hash: "v1-c",
          handled_condition_hash: "",
          legacy_fingerprint_hash: "fp-v1-0063",
          status: "auto_resolved",
          ignore_reason: "",
          review_after_date: "",
          snoozed_until: null,
          task_note: "",
          further_notes: [],
          beyond_legacy_grid_cap: false,
          was_accepted: true,
          first_seen_at: "2026-04-27T00:00:00.000Z",
          last_seen_at: "2026-04-27T00:00:00.000Z",
          payload: {},
          history: [],
        },
      ],
      pma_tasks: [],
      alert_memory: [
        {
          id: "12121212-1212-4121-8121-121212121212",
          fingerprint_hash: "fp-v1-0063",
          alert_type: "invoice",
          client_name: "Rascal Test",
          alert_summary: "Invoice 0063 • GBP6000.00",
          status: "accepted",
          ignore_reason: "",
          last_seen: "2026-04-27T00:00:00.000Z",
          data_snapshot: "",
          category: "discrepancy",
        },
      ],
      system_config: [],
    },
    { strictSchema: true }
  );

  // 1. Live crmEndClient/crmJobName produces the same subjectKey as data.sheetData on crmConfAppDiscr
  const crmFromUi = deriveAlertSubjectAndCondition(
    {
      clientName: "Rascal Test",
      alertType: "crmConfAppDiscr",
      crmEndClient: "KFC Youth Foundation",
      crmJobName: "KFCYF website",
    },
    { clientId: CLIENT_ID, clientName: "Rascal Test" }
  );
  const crmFromLive = deriveAlertSubjectAndCondition(
    {
      clientName: "Rascal Test",
      alertType: "crmConfAppDiscr",
      data: { crmData: ["", "KFC Youth Foundation", "KFCYF website"], sheetData: ["KFC Youth Foundation", "KFCYF website", ""] },
    },
    { clientId: CLIENT_ID, clientName: "Rascal Test" }
  );
  assert.equal(crmFromUi.subjectKey, crmFromLive.subjectKey);

  // 2. Sweep with RV-1193 UUID + legacy fingerprint migrates acc_inv_no:1193 in place without reviving
  //    and keeps crmIgnoredId ignored (not overwritten by crmAutoResolvedId).
  await sb
    .from("pulse_alerts")
    .update({ subject_key: crmFromLive.subjectKey })
    .eq("id", crmAutoResolvedId);

  const nowIso = "2026-12-20T18:55:00.000Z";
  await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_ID,
    clientName: "Rascal Test",
    nowIso,
    clientMeta: { invFreq: "1 hr", invAutoLastRunMs: Date.parse(nowIso) - 3600_000, crmFreq: "1 hr", crmAutoLastRunMs: Date.parse(nowIso) - 3600_000 },
    sweepItems: [
      {
        clientName: "Rascal Test",
        alertType: "invoiceDashboardDiscr",
        category: "discrepancy",
        alerts: [rvSweepAlert],
      },
      {
        clientName: "Rascal Test",
        alertType: "crmConfAppDiscr",
        category: "discrepancy",
        alerts: [
          {
            type: "crm",
            flagType: "crmConfAppDiscr",
            clientName: "Rascal Test",
            summary: "CRM KFCYF",
            _fingerprint: fpCrmIgnored,
            data: { crmData: ["", "KFC Youth Foundation", "KFCYF website"], sheetData: ["KFC Youth Foundation", "KFCYF website", ""] },
          },
        ],
      },
    ],
  });

  const { data: afterRows } = await sb.from("pulse_alerts").select("id, alert_type, subject_key, status");
  const invRows = afterRows.filter((r) => r.alert_type === "invoiceDashboardDiscr" && r.id === "66666666-6666-4666-8666-119311931193");
  assert.equal(invRows.length, 1);
  assert.equal(invRows[0].subject_key, `acc_inv:${rvInvId}`);
  assert.equal(invRows[0].status, "accepted");

  const ignRow = afterRows.find((r) => r.id === crmIgnoredId);
  assert.equal(ignRow.status, "ignored");

  // 3. Parity verifier matches orphaned v1 'invoice' accepted row against auto_resolved (was_accepted=true)
  const parityRes = await verifyRelationalAlertsParity({ clientName: "Rascal Test", onlyActive: false, supabase: sb });
  const r0 = parityRes.parityReport.results[0];
  const v1Diff = (r0.sampleMismatches || []).find((m) => m.key === "invoiceDashboardDiscr|acc_inv_no:0063");
  assert.equal(v1Diff, undefined);
});

test("Cat166.9: 1-to-N CRM deal (RSC-296) against 5 Confirmed jobs stays distinct and ignored", async () => {
  resetPulseAlertsSchemaStatusCache();
  const dealId = "deadbeef-0000-4000-8000-000000000001";
  const jobIds = [
    "deadbeef-0000-4000-8000-000000000101",
    "deadbeef-0000-4000-8000-000000000102",
    "deadbeef-0000-4000-8000-000000000103",
    "deadbeef-0000-4000-8000-000000000104",
    "deadbeef-0000-4000-8000-000000000105",
  ];
  const jobs = [
    { id: jobIds[0], client_id: CLIENT_ID, tab_type: "confirmed", customer_name: "Gong cha Ltd", job_name: "Support & maintenance (Jul)", project_code: "RSC-296", start_date: "2026-07-01" },
    { id: jobIds[1], client_id: CLIENT_ID, tab_type: "confirmed", customer_name: "Gong cha Ltd", job_name: "GC : S&M : Aug", project_code: "RSC-296", start_date: "2026-08-01" },
    { id: jobIds[2], client_id: CLIENT_ID, tab_type: "confirmed", customer_name: "Gong cha Ltd", job_name: "GC : S&M : Sep", project_code: "RSC-296", start_date: "2026-09-01" },
    { id: jobIds[3], client_id: CLIENT_ID, tab_type: "confirmed", customer_name: "Gong cha Ltd", job_name: "GC : S&M : Sep", project_code: "RSC-296", start_date: "2026-09-15" },
    { id: jobIds[4], client_id: CLIENT_ID, tab_type: "confirmed", customer_name: "Gong cha Ltd", job_name: "December UK website retainer 2026", project_code: "RSC-296", start_date: "2026-12-01" },
  ];
  const initialAlerts = jobs.map((j, i) => ({
    id: `cafe0000-0000-4000-8000-00000000000${i + 1}`,
    client_id: CLIENT_ID,
    client_name: "Rascal Test",
    category: "discrepancy",
    alert_type: "crmConfAppDiscr",
    subject_key: `job_crm:conf:${j.id}`,
    condition_hash: "c",
    handled_condition_hash: "c",
    legacy_fingerprint_hash: `fp-rsc296-${i + 1}`,
    status: "ignored",
    ignore_reason: "Correct in pulse",
    review_after_date: "",
    snoozed_until: null,
    task_note: "",
    further_notes: [],
    beyond_legacy_grid_cap: false,
    was_accepted: false,
    first_seen_at: "2026-11-08T10:00:00.000Z",
    last_seen_at: "2026-11-08T11:00:00.000Z",
    payload: {},
    history: [],
  }));
  const sb = createInMemorySupabase(
    {
      clients: [
        { id: CLIENT_ID, client_name: "Rascal Test", status: "live", alerts_exec_mode: "shadow", metadata: { alerts_exec_mode: "shadow" } },
      ],
      pulse_jobs: jobs,
      pulse_job_invoices: [],
      pulse_job_expenses: [],
      pulse_retainer_series: [],
      pulse_retainer_periods: [],
      pulse_outgoing_items: [],
      pulse_contractor_entries: [],
      pulse_employees: [],
      accounting_invoices: [],
      accounting_direct_costs: [],
      crm_deals_raw: [{ id: dealId, client_id: CLIENT_ID, external_id: "hub-rsc-296", project_code: "RSC-296" }],
      pulse_alerts: initialAlerts,
      pma_tasks: [],
      alert_memory: jobs.map((j, i) => ({
        id: `face0000-0000-4000-8000-00000000000${i + 1}`,
        fingerprint_hash: `fp-rsc296-${i + 1}`,
        alert_type: "crmConfAppDiscr",
        client_name: "Rascal Test",
        alert_summary: `CRM RSC-296 ${j.job_name}`,
        status: "ignored",
        ignore_reason: "Correct in pulse",
        last_seen: "2026-11-08T11:00:00.000Z",
        data_snapshot: JSON.stringify({
          type: "crm",
          alertType: "crmConfAppDiscr",
          mode: "Confirmed",
          data: {
            crmData: ["RSC-296", "Gong cha Ltd", "GC: Support & Maintenance 2026", "28500"],
            sheetData: [j.customer_name, j.job_name, j.project_code, "2500", "0", j.start_date],
            flags: ["", "", "1"],
          },
        }),
        category: "discrepancy",
      })),
      system_config: [],
    },
    { strictSchema: true }
  );

  const nowIso = "2026-12-20T19:55:00.000Z";
  await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_ID,
    clientName: "Rascal Test",
    nowIso,
    clientMeta: { crmFreq: "1 hr", crmAutoLastRunMs: Date.parse(nowIso) - 3600_000 },
    sweepItems: [
      {
        clientName: "Rascal Test",
        alertType: "crmConfAppDiscr",
        category: "discrepancy",
        alerts: jobs.map((j, i) => ({
          type: "crm",
          flagType: "crmConfAppDiscr",
          mode: "Confirmed",
          clientName: "Rascal Test",
          _fingerprint: `fp-rsc296-${i + 1}`,
          entityMeta: { jobId: j.id, crmDealId: dealId },
          data: {
            crmData: ["RSC-296", "Gong cha Ltd", "GC: Support & Maintenance 2026", "28500"],
            sheetData: [j.customer_name, j.job_name, j.project_code, "2500", "0", j.start_date],
            flags: ["", "", "1"],
          },
        })),
      },
    ],
  });

  const { data: after } = await sb.from("pulse_alerts").select("subject_key, status");
  assert.equal(after.length, 5);
  assert.equal(after.every((r) => r.status === "ignored"), true);
  assert.equal(new Set(after.map((r) => r.subject_key)).size, 5);

  const parity = await verifyRelationalAlertsParity({ clientName: "Rascal Test", onlyActive: false, supabase: sb });
  assert.equal(parity.parityReport.results[0].matched, true);
  assert.equal(parity.parityReport.results[0].mismatchCount, 0);
});

test("Cat166.10: Proactive accepted alerts ignore prose-only changes and revive only on >£1.00 numeric shift", async () => {
  resetPulseAlertsSchemaStatusCache();
  const baseAlert = {
    clientName: "Acme Ltd",
    alertType: "uninvoiced_revenue",
    alertKey: "uninvoiced_revenue|Acme Ltd|P-7",
    stableJobKey: "cust|job|code:p-7",
    summary: "Completed job has uninvoiced revenue",
    detail: "Ended 30 days ago — £1,000.00 uninvoiced",
    revenue: 1000,
    totalInvoiced: 0,
    uninvoicedAmount: 1000,
    metadata: { jobUuid: JOB_ID, projectCode: "P-7", revenue: 1000, totalInvoiced: 0, uninvoicedAmount: 1000 },
  };
  const dBase = deriveAlertSubjectAndCondition(baseAlert, { clientId: CLIENT_ID, clientName: "Acme Ltd" });

  const sb = createInMemorySupabase(
    {
      clients: [
        { id: CLIENT_ID, client_name: "Acme Ltd", status: "live", alerts_exec_mode: "shadow", metadata: { alerts_exec_mode: "shadow" } },
      ],
      pulse_jobs: [
        { id: JOB_ID, client_id: CLIENT_ID, tab_type: "confirmed", customer_name: "Cust", job_name: "Job", project_code: "P-7" },
      ],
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
      pulse_alerts: [
        {
          id: "abababab-abab-4bab-8bab-abababababab",
          client_id: CLIENT_ID,
          client_name: "Acme Ltd",
          category: "proactive",
          alert_type: "uninvoiced_revenue",
          subject_key: dBase.subjectKey,
          condition_hash: dBase.conditionHash,
          handled_condition_hash: dBase.conditionHash,
          legacy_fingerprint_hash: dBase.legacyFingerprintHash,
          status: "accepted",
          ignore_reason: "",
          review_after_date: "",
          snoozed_until: null,
          task_note: "",
          further_notes: [],
          beyond_legacy_grid_cap: false,
          was_accepted: false,
          first_seen_at: "2026-12-01T10:00:00.000Z",
          last_seen_at: "2026-12-01T10:00:00.000Z",
          actioned_at: "2026-12-01T12:00:00.000Z",
          actioned_by_name: "Paul",
          payload: baseAlert,
          history: [],
        },
      ],
      pma_tasks: [],
      alert_memory: [],
      system_config: [],
    },
    { strictSchema: true }
  );

  // 1. Prose-only change ("30 days ago" -> "45 days ago") and £0.50 rounding stays accepted
  await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_ID,
    clientName: "Acme Ltd",
    nowIso: "2026-12-16T10:00:00.000Z",
    sweepItems: [
      {
        clientName: "Acme Ltd",
        alertType: "uninvoiced_revenue",
        category: "proactive",
        alerts: [
          {
            ...baseAlert,
            detail: "Ended 45 days ago — £1,000.50 uninvoiced",
            uninvoicedAmount: 1000.5,
            metadata: { ...baseAlert.metadata, uninvoicedAmount: 1000.5 },
          },
        ],
      },
    ],
  });
  const { data: afterProse } = await sb.from("pulse_alerts").select("status").eq("client_id", CLIENT_ID).single();
  assert.equal(afterProse.status, "accepted");

  // 2. Real financial change (£1,000 -> £2,500) revives to active with exact changeReason
  await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_ID,
    clientName: "Acme Ltd",
    nowIso: "2026-12-20T10:00:00.000Z",
    sweepItems: [
      {
        clientName: "Acme Ltd",
        alertType: "uninvoiced_revenue",
        category: "proactive",
        alerts: [
          {
            ...baseAlert,
            detail: "Ended 49 days ago — £2,500.00 uninvoiced",
            revenue: 2500,
            uninvoicedAmount: 2500,
            metadata: { ...baseAlert.metadata, revenue: 2500, uninvoicedAmount: 2500 },
          },
        ],
      },
    ],
  });
  const { data: afterShift } = await sb
    .from("pulse_alerts")
    .select("status, previous_ack_info")
    .eq("client_id", CLIENT_ID)
    .single();
  assert.equal(afterShift.status, "active");
  assert.ok(afterShift.previous_ack_info?.changeReason?.includes("£1,000.00 to £2,500.00"));
});

test("Cat166.11: Identity-verified jobMetaByRow disambiguates identical monthly Forecast revenue overlap rows and rejects stale shifted rows", async () => {
  resetPulseAlertsSchemaStatusCache();
  const cJobMar = "11111111-1111-4111-8111-000000000033";
  const cJobApr = "11111111-1111-4111-8111-000000000034";
  const pJobJan28 = "22222222-2222-4222-8222-000000000019";
  const unrelatedJob = "33333333-3333-4333-8333-000000000099";

  const entityLookups = {
    jobByCode: new Map(),
    jobByName: new Map([
      ["confirmed|forecast revenue|revenue", null],
      ["pipeline|forecast revenue|revenue", null],
    ]),
    jobByNameAndStart: new Map(),
    jobByRow: new Map([
      ["confirmed|33", cJobMar],
      ["confirmed|34", cJobApr],
      ["confirmed|40", unrelatedJob],
      ["pipeline|19", pJobJan28],
    ]),
    jobMetaByRow: new Map([
      ["confirmed|33", { id: cJobMar, cust: "forecast revenue", name: "revenue", code: "" }],
      ["confirmed|34", { id: cJobApr, cust: "forecast revenue", name: "revenue", code: "" }],
      ["confirmed|40", { id: unrelatedJob, cust: "different client", name: "unrelated job", code: "OTH-1" }],
      ["pipeline|19", { id: pJobJan28, cust: "forecast revenue", name: "revenue", code: "" }],
    ]),
  };

  // Live checkPipelineConfirmedOverlap_ shape (top-level confirmedRow/pipelineRow)
  const liveMar = deriveAlertSubjectAndCondition(
    {
      alertType: "pipeline_confirmed_overlap",
      alertKey: "pipeline_confirmed_overlap|Advance Online|Forecast revenue|Revenue|cRow:33|pRow:19",
      legacyAlertKey: "pipeline_confirmed_overlap|Advance Online|Forecast revenue|Revenue",
      endClientName: "Forecast revenue",
      jobName: "Revenue",
      projectCode: "",
      confirmedRow: 33,
      pipelineRow: 19,
    },
    { clientId: CLIENT_ID, clientName: "Advance Online", entityLookups }
  );
  // Persisted alert_memory snapshot shape (nested metadata.confirmedRow/pipelineRow)
  const snapMar = deriveAlertSubjectAndCondition(
    {
      alertType: "pipeline_confirmed_overlap",
      alertKey: "pipeline_confirmed_overlap|Advance Online|Forecast revenue|Revenue|cRow:33|pRow:19",
      legacyAlertKey: "pipeline_confirmed_overlap|Advance Online|Forecast revenue|Revenue",
      metadata: {
        endClientName: "Forecast revenue",
        jobName: "Revenue",
        projectCode: "",
        confirmedRow: 33,
        pipelineRow: 19,
      },
    },
    { clientId: CLIENT_ID, clientName: "Advance Online", entityLookups }
  );
  const liveApr = deriveAlertSubjectAndCondition(
    {
      alertType: "pipeline_confirmed_overlap",
      alertKey: "pipeline_confirmed_overlap|Advance Online|Forecast revenue|Revenue|cRow:34|pRow:19",
      legacyAlertKey: "pipeline_confirmed_overlap|Advance Online|Forecast revenue|Revenue",
      endClientName: "Forecast revenue",
      jobName: "Revenue",
      projectCode: "",
      confirmedRow: 34,
      pipelineRow: 19,
    },
    { clientId: CLIENT_ID, clientName: "Advance Online", entityLookups }
  );

  assert.equal(liveMar.subjectKey, `overlap:${cJobMar}:${pJobJan28}`);
  assert.equal(snapMar.subjectKey, liveMar.subjectKey);
  assert.equal(liveApr.subjectKey, `overlap:${cJobApr}:${pJobJan28}`);
  assert.notEqual(liveMar.subjectKey, liveApr.subjectKey);

  // Stale row pointing to an unrelated job MUST be rejected (not cross-linked)
  const staleShifted = deriveAlertSubjectAndCondition(
    {
      alertType: "unreceived_expenses",
      alertKey: "unreceived_expenses|Rascal Ventures|Old Client|Old Job",
      legacyAlertKey: "unreceived_expenses|Rascal Ventures|Old Client|Old Job",
      metadata: {
        endClientName: "Old Client",
        jobName: "Old Job",
        confirmedRow: 40,
      },
    },
    { clientId: CLIENT_ID, clientName: "Rascal Ventures", entityLookups }
  );
  assert.equal(staleShifted.entityFks.job_id, null);
  assert.ok(staleShifted.subjectKey.startsWith("job_key:"));
});

test("Cat166.12: Non-unique CRM external_id ('UPDATE') never collides, active beats pending_automation, and proactive legacy_alert_key revives in place", async () => {
  resetPulseAlertsSchemaStatusCache();
  const dealA = "aaaa1111-1111-4111-8111-000000000001";
  const dealB = "aaaa1111-1111-4111-8111-000000000002";
  const jobA = "bbbb2222-2222-4222-8222-000000000001";
  const jobB = "bbbb2222-2222-4222-8222-000000000002";
  const recreatedJobId = "cccc3333-3333-4333-8333-000000000009";
  const legacyKey = "uninvoiced_new_job|The Anteroom|Bentry Infrastructure|bentry infrastructure|poleing campaign|code:20793453";

  const sb = createInMemorySupabase(
    {
      clients: [
        { id: CLIENT_ID, client_name: "BTB Test", status: "live", alerts_exec_mode: "shadow", metadata: { alerts_exec_mode: "shadow" } },
      ],
      pulse_jobs: [
        { id: jobA, client_id: CLIENT_ID, tab_type: "pipeline", customer_name: "Channel 4", job_name: "Deal A", project_code: "code-a" },
        { id: jobB, client_id: CLIENT_ID, tab_type: "pipeline", customer_name: "Channel 4", job_name: "Deal B", project_code: "code-b" },
        { id: recreatedJobId, client_id: CLIENT_ID, tab_type: "confirmed", customer_name: "Bentry Infrastructure", job_name: "Poleing campaign", project_code: "20793453" },
      ],
      pulse_job_invoices: [],
      pulse_job_expenses: [],
      pulse_retainer_series: [],
      pulse_retainer_periods: [],
      pulse_outgoing_items: [],
      pulse_contractor_entries: [],
      pulse_employees: [],
      accounting_invoices: [],
      accounting_direct_costs: [],
      crm_deals_raw: [
        { id: dealA, client_id: CLIENT_ID, external_id: "UPDATE", project_code: "code-a" },
        { id: dealB, client_id: CLIENT_ID, external_id: "UPDATE", project_code: "code-b" },
      ],
      pulse_alerts: [
        {
          id: "dddd4444-4444-4444-8444-000000000001",
          client_id: CLIENT_ID,
          client_name: "BTB Test",
          category: "proactive",
          alert_type: "uninvoiced_new_job",
          subject_key: "job_key:6cf8011634d7f11d",
          condition_hash: "old-cond",
          handled_condition_hash: "old-cond",
          legacy_fingerprint_hash: "a4bb6ace430aee36",
          legacy_alert_key: legacyKey,
          status: "accepted",
          ignore_reason: "",
          review_after_date: "",
          snoozed_until: null,
          task_note: "",
          further_notes: [],
          beyond_legacy_grid_cap: false,
          was_accepted: false,
          first_seen_at: "2026-12-01T02:55:14.160Z",
          last_seen_at: "2026-12-01T08:48:47.551Z",
          actioned_at: "2026-12-01T08:48:47.551Z",
          payload: {
            alertType: "uninvoiced_new_job",
            alertKey: `${legacyKey}|rev:2400.00`,
            legacyAlertKey: legacyKey,
            revenue: "2400",
            startDate: "31-Oct-26",
            endDate: "31-Dec-26",
          },
          history: [],
        },
      ],
      pma_tasks: [],
      alert_memory: [],
      system_config: [],
    },
    { strictSchema: true }
  );

  const nowIso = "2026-12-21T07:05:00.000Z";
  await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_ID,
    clientName: "BTB Test",
    nowIso,
    clientMeta: { crmFreq: "15 mins", crmAutoLastRunMs: Date.parse(nowIso) - 3600_000 },
    sweepItems: [
      {
        clientName: "BTB Test",
        alertType: "crmPipeDashDiscr",
        category: "discrepancy",
        alerts: [
          {
            type: "crm",
            flagType: "crmPipeDashDiscr",
            mode: "Pipeline",
            clientName: "BTB Test",
            entityMeta: { crmDealId: dealA, jobId: jobA },
            data: { crmData: ["Channel 4", "Deal A", "code-a"], sheetData: ["code-a", "Channel 4 ", "Deal A"], flags: ["", "1"] },
          },
          {
            type: "crm",
            flagType: "crmPipeDashDiscr",
            mode: "Pipeline",
            clientName: "BTB Test",
            entityMeta: { crmDealId: dealB, jobId: jobB },
            data: { crmData: ["Channel 4", "Deal B", "code-b"], sheetData: ["code-b", "Channel 4 ", "Deal B"], flags: ["", "1"] },
          },
        ],
      },
      {
        clientName: "BTB Test",
        alertType: "uninvoiced_new_job",
        category: "proactive",
        alerts: [
          {
            alertType: "uninvoiced_new_job",
            alertKey: `${legacyKey}|rev:2500.00`,
            legacyAlertKey: legacyKey,
            endClientName: "Bentry Infrastructure",
            jobName: "Poleing campaign",
            projectCode: "20793453",
            revenue: "2500",
            startDate: "31-Oct-26",
            endDate: "31-Dec-26",
            metadata: { jobUuid: recreatedJobId, projectCode: "20793453", revenue: "2500", startDate: "31-Oct-26", endDate: "31-Dec-26" },
          },
        ],
      },
    ],
  });

  const { data: rows } = await sb.from("pulse_alerts").select("alert_type, subject_key, status, job_id");
  const crmRows = rows.filter((r) => r.alert_type === "crmPipeDashDiscr");
  assert.equal(crmRows.length, 2);
  assert.deepEqual(
    crmRows.map((r) => r.subject_key).sort(),
    [`crm_deal_id:pipe:${dealA}`, `crm_deal_id:pipe:${dealB}`].sort()
  );
  assert.equal(crmRows.some((r) => r.subject_key.includes("update")), false);

  const proRows = rows.filter((r) => r.alert_type === "uninvoiced_new_job");
  assert.equal(proRows.length, 1);
  assert.equal(proRows[0].subject_key, `job:${recreatedJobId}`);
  assert.equal(proRows[0].status, "active");
});

test("Cat166.13: Ignored Draft invoice changing amount/status resurfaces to pending_automation, marks superseded alert_memory row, and maintains 0-diff shadow parity", async () => {
  resetPulseAlertsSchemaStatusCache();
  const invId = "368e520d-fa11-44b9-ba9d-36c648e42117";
  const fpOld = "43dc40fe8319acf1";
  const fpNew = "21a8c9dc3ab677fd";

  const memoryRows = [
    {
      id: "de830479-9be9-4601-8f9f-38611df4a0de",
      fingerprintHash: fpOld,
      alertType: "invoiceDashboardDiscr",
      clientName: "Rascal Test",
      alertSummary: "Invoice 1239 • £17,040.00 + VAT • Gong cha Ltd • Draft",
      status: "ignored",
      ignoreReason: "Draft",
      lastSeen: "2026-12-07T21:03:46.980Z",
      dataSnapshot: JSON.stringify({
        alertType: "invoice",
        invoiceNo: "1239",
        amount: "17040",
        vatIncluded: "3408",
        status: "Draft",
        sentDate: "7-Dec-26",
        datePaid: "",
        client: "Gong cha Ltd",
        job: "December 26 - PO GCG-2025-0017",
        flagType: "invoiceDashboardDiscr",
      }),
    },
    {
      id: "11111111-0000-4000-8000-000000000012",
      fingerprintHash: "fp-inv-12",
      alertType: "invoiceDashboardDiscr",
      clientName: "Rascal Test",
      alertSummary: "Invoice 12 • £500.00",
      status: "ignored",
      ignoreReason: "Old",
      dataSnapshot: JSON.stringify({ alertType: "invoice", invoiceNo: "12", status: "Draft" }),
    },
    {
      id: "11111111-0000-4000-8000-000000012390",
      fingerprintHash: "fp-inv-12390",
      alertType: "invoiceDashboardDiscr",
      clientName: "Rascal Test",
      alertSummary: "Invoice 12390 • £900.00",
      status: "ignored",
      ignoreReason: "Old",
      dataSnapshot: JSON.stringify({ alertType: "invoice", invoiceNo: "12390", status: "Draft" }),
    },
    {
      id: "22222222-0000-4000-8000-000000001239",
      fingerprintHash: "fp-inv-accepted",
      alertType: "invoiceDashboardDiscr",
      clientName: "Rascal Test",
      alertSummary: "Invoice 1239 • Accepted",
      status: "accepted",
      ignoreReason: "",
      dataSnapshot: JSON.stringify({ alertType: "invoice", invoiceNo: "1239", status: "Draft" }),
    },
    {
      id: "33333333-0000-4000-8000-000000001239",
      fingerprintHash: "fp-inv-excluded",
      alertType: "invoiceDashboardDiscr",
      clientName: "Rascal Test",
      alertSummary: "Invoice RV-1239 • Excluded",
      status: "ignored",
      ignoreReason: "Keep",
      dataSnapshot: JSON.stringify({ alertType: "invoice", invoiceNo: "RV-1239", status: "Draft" }),
    },
  ];

  const sentAlert = {
    type: "invoice",
    flagType: "invoiceDashboardDiscr",
    alertType: "invoiceDashboardDiscr",
    clientName: "Rascal Test",
    _fingerprint: fpNew,
    entityMeta: { accountingId: invId, domain: "inv", entityType: "accounting_invoice" },
    summary: {
      invoiceNo: "RV-1239",
      amount: 59507.5,
      vatIncluded: 11901.5,
      status: "Sent",
      sentDate: "7-Dec-26",
      datePaid: "",
      client: "Gong cha Ltd",
      job: "December 26 - PO GCG-2025-0017",
      summary: "Invoice RV-1239 • GBP59,507.50 + VAT • Gong cha Ltd • Sent",
    },
    data: {
      accounting: ["Gong cha Ltd", "December 26 - PO GCG-2025-0017", "71409", "59507.5", "11901.5", "RV-1239", "7-Dec-26", "31-Dec-26", "", "Sent", "GBP"],
      confirmed: [],
      flags: ["1"],
    },
  };

  // 1. Strict matching: matches "1239" vs "RV-1239", never matches "12", "12390", accepted, or excluded hashes
  const supMatches = findSupersededIgnoredMemoryRows(memoryRows, sentAlert, {
    excludeFingerprints: new Set(["fp-inv-excluded"]),
  });
  assert.deepEqual(supMatches.map((r) => r.fingerprintHash), [fpOld]);

  // 2. Relational reconcile resurfaces ignored Draft -> pending_automation with changeReason
  const oldDerived = deriveAlertSubjectAndCondition(
    {
      type: "invoice",
      flagType: "invoiceDashboardDiscr",
      clientName: "Rascal Test",
      fingerprintHash: fpOld,
      entityMeta: { accountingId: invId, domain: "inv", entityType: "accounting_invoice" },
      data: {
        accounting: ["Gong cha Ltd", "December 26 - PO GCG-2025-0017", "20448", "17040", "3408", "1239", "7-Dec-26", "31-Dec-26", "", "Draft", "GBP"],
        confirmed: [],
        flags: ["1"],
      },
    },
    { clientId: CLIENT_ID, clientName: "Rascal Test" }
  );

  const oldSnapJson = JSON.stringify({
    alertType: "invoice",
    invoiceNo: "1239",
    amount: "17040",
    vatIncluded: "3408",
    status: "Draft",
    sentDate: "7-Dec-26",
    datePaid: "",
    client: "Gong cha Ltd",
    job: "December 26 - PO GCG-2025-0017",
    flagType: "invoiceDashboardDiscr",
  });

  const sb = createInMemorySupabase(
    {
      clients: [
        { id: CLIENT_ID, client_name: "Rascal Test", status: "live", alerts_exec_mode: "shadow", metadata: { alerts_exec_mode: "shadow" } },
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
        { id: invId, client_id: CLIENT_ID, invoice_number: "RV-1239", external_id: "xero-1239", record_kind: "invoice" },
      ],
      accounting_direct_costs: [],
      crm_deals_raw: [],
      pulse_alerts: [
        {
          id: "d85323a5-8d27-4e64-aeeb-4389e0ba38e1",
          client_id: CLIENT_ID,
          client_name: "Rascal Test",
          category: "discrepancy",
          alert_type: "invoiceDashboardDiscr",
          subject_key: `acc_inv:${invId}`,
          condition_hash: oldDerived.conditionHash,
          handled_condition_hash: oldDerived.conditionHash,
          legacy_fingerprint_hash: fpOld,
          status: "ignored",
          ignore_reason: "Draft",
          review_after_date: "",
          snoozed_until: null,
          task_note: "",
          further_notes: [],
          beyond_legacy_grid_cap: false,
          was_accepted: false,
          permanently_ignored_in_inbox: false,
          first_seen_at: "2026-12-07T14:00:36.864Z",
          last_seen_at: "2026-12-07T21:03:46.980Z",
          payload: JSON.parse(oldSnapJson),
          history: [],
        },
      ],
      pma_tasks: [],
      alert_memory: [
        {
          id: "de830479-9be9-4601-8f9f-38611df4a0de",
          fingerprint_hash: fpOld,
          alert_type: "invoiceDashboardDiscr",
          client_name: "Rascal Test",
          alert_summary: "Invoice 1239 • £17,040.00 + VAT • Draft",
          status: "ignored",
          ignore_reason: "Draft",
          last_seen: "2026-12-07T21:03:46.980Z",
          data_snapshot: oldSnapJson,
          category: "discrepancy",
        },
      ],
      system_config: [],
    },
    { strictSchema: true }
  );

  const nowIso = "2026-12-22T12:40:43.605Z";
  await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_ID,
    clientName: "Rascal Test",
    nowIso,
    clientMeta: { invFreq: "1 hr", invAutoLastRunMs: Date.parse(nowIso) - 3600_000 },
    sweepItems: [
      {
        clientName: "Rascal Test",
        alertType: "invoiceDashboardDiscr",
        category: "discrepancy",
        alerts: [sentAlert],
      },
    ],
  });

  const { data: paAfter } = await sb
    .from("pulse_alerts")
    .select("status, ignore_reason, handled_condition_hash, legacy_fingerprint_hash, previous_ignore_reason, payload")
    .eq("client_id", CLIENT_ID)
    .single();
  assert.equal(paAfter.status, "pending_automation");
  assert.equal(paAfter.ignore_reason, "");
  assert.equal(paAfter.handled_condition_hash, "");
  assert.equal(paAfter.legacy_fingerprint_hash, fpNew);
  assert.equal(paAfter.previous_ignore_reason?.ignoreReason, "Draft");
  assert.ok(paAfter.previous_ignore_reason?.changeReason?.includes("£17040.00 to £59507.50"));
  assert.ok(paAfter.previous_ignore_reason?.changeReason?.includes('"Draft" to "Sent"'));

  // 3. Even before fpOld is flipped to "superseded", parity watchdog prefers newer revived row carrying previousIgnoreReason
  await sb.from("alert_memory").insert({
    id: "c1ab0af2-244c-4c26-a08e-8eb274478a58",
    fingerprint_hash: fpNew,
    alert_type: "invoiceDashboardDiscr",
    client_name: "Rascal Test",
    alert_summary: sentAlert.summary.summary,
    status: "pending_automation",
    ignore_reason: "",
    last_seen: "2026-12-22T12:40:53.741Z",
    data_snapshot: JSON.stringify({
      ...sentAlert,
      previousIgnoreReason: paAfter.previous_ignore_reason,
    }),
    category: "discrepancy",
  });

  const parityBeforeFlip = await verifyRelationalAlertsParity({ clientName: "Rascal Test", onlyActive: false, supabase: sb });
  assert.equal(parityBeforeFlip.parityReport.results[0].matched, true);
  assert.equal(parityBeforeFlip.parityReport.results[0].mismatchCount, 0);

  // 4. After fpOld is marked "superseded", parity remains clean (0 diffs)
  await sb.from("alert_memory").update({ status: "superseded" }).eq("fingerprint_hash", fpOld);
  const parityAfterFlip = await verifyRelationalAlertsParity({ clientName: "Rascal Test", onlyActive: false, supabase: sb });
  assert.equal(parityAfterFlip.parityReport.results[0].matched, true);
  assert.equal(parityAfterFlip.parityReport.results[0].mismatchCount, 0);
});

test("Cat166.14: normalizeCanonicalAlertCategory & syncAlertMemoryRowsToPulseAlerts map legacy 'informational' -> 'info'", async () => {
  assert.equal(normalizeCanonicalAlertCategory("informational"), "info");
  assert.equal(normalizeCanonicalAlertCategory("INFO"), "info");
  assert.equal(normalizeCanonicalAlertCategory("actionable"), "discrepancy");
  assert.equal(normalizeCanonicalAlertCategory("proactive"), "proactive");

  const resolved = resolveCanonicalAlertTypeAndCategory(
    {
      clientName: "Eleven",
      alertType: "crmCopiedConfChecked",
      category: "informational",
      timestamp: "2026-12-22T15:50:12.458Z",
      summary: "Copied Pipeline Project to Confirmed: Divertimenti [869EGF1PV]",
    },
    "crmCopiedConfChecked",
    "informational"
  );
  assert.equal(resolved.alertType, "crmCopiedConfChecked");
  assert.equal(resolved.category, "info");

  resetPulseAlertsSchemaStatusCache();
  const sb = createInMemorySupabase({
    clients: [
      {
        id: CLIENT_ID,
        client_name: "Eleven Test",
        normalized_key: "eleven_test",
        status: "Active",
        alerts_exec_mode: "shadow",
        metadata: {},
      },
    ],
    pulse_alerts: [],
    alert_memory: [],
    pma_tasks: [],
  });

  const mirrorRes = await syncAlertMemoryRowsToPulseAlerts({
    sb,
    rows: [
      {
        id: "27ef6d26-cc85-4cfe-8e62-8cddcd07396d",
        fingerprint_hash: "dabf34d3a7a452e2",
        alert_type: "crmCopiedConfChecked",
        client_name: "Eleven Test",
        alert_summary: "Copied Pipeline Project to Confirmed: Divertimenti [869EGF1PV]",
        status: "task",
        ignore_reason: "",
        category: "informational",
        data_snapshot: JSON.stringify({
          clientName: "Eleven Test",
          alertType: "info",
          summary: "Copied Pipeline Project to Confirmed: Divertimenti [869EGF1PV]",
          timestamp: "2026-12-22T15:50:12.458Z",
        }),
      },
    ],
  });
  assert.equal(mirrorRes.skipped, false);
  assert.equal(mirrorRes.mirrored, 1);

  const { data: paRows } = await sb
    .from("pulse_alerts")
    .select("category, status, alert_type")
    .eq("client_id", CLIENT_ID);
  assert.equal(paRows.length, 1);
  assert.equal(paRows[0].category, "info");
  assert.equal(paRows[0].status, "snoozed");
  assert.equal(paRows[0].alert_type, "crmCopiedConfChecked");
});

test("Cat166.sub_zero: client-scoped cash_dip:client identity and seamless legacy migration/revival", async () => {
  const d1 = deriveAlertSubjectAndCondition(
    {
      alertType: "sub_zero_cash_dip",
      clientName: "Orinoco Communications",
      alertKey: "sub_zero_cash_dip|Orinoco Communications",
      legacyAlertKey: "sub_zero_cash_dip|Orinoco Communications|2026-12|incl_pipe",
      worstBalance: -23900.32,
      dipsEvenWithPipeline: true,
      firstDipYm: "2026-12",
    },
    { clientId: CLIENT_ID }
  );
  const d2 = deriveAlertSubjectAndCondition(
    {
      alertType: "sub_zero_cash_dip",
      clientName: "Orinoco Renamed Ltd",
      alertKey: "sub_zero_cash_dip|Orinoco Renamed Ltd",
      legacyAlertKey: "sub_zero_cash_dip|Orinoco Renamed Ltd|2027-03|excl_pipe",
      worstBalance: -1500,
      dipsEvenWithPipeline: false,
      firstDipYm: "2027-03",
    },
    { clientId: CLIENT_ID }
  );
  assert.equal(d1.subjectKey, "cash_dip:client");
  assert.equal(d2.subjectKey, "cash_dip:client");

  resetPulseAlertsSchemaStatusCache();
  const sb = createInMemorySupabase(
    {
      clients: [
        { id: CLIENT_ID, client_name: "Orinoco Communications", status: "live", alerts_exec_mode: "shadow", metadata: {} },
      ],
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
      pulse_alerts: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
          client_id: CLIENT_ID,
          client_name: "Orinoco Communications",
          category: "proactive",
          alert_type: "sub_zero_cash_dip",
          subject_key: "cash_dip:oldhash1",
          condition_hash: "oldcond1",
          legacy_fingerprint_hash: "oldfp1",
          legacy_alert_key: "sub_zero_cash_dip|Orinoco Communications|2027-03|incl_pipe",
          status: "accepted",
          alert_summary: "Old accepted dip",
          payload: {
            alertType: "sub_zero_cash_dip",
            alertKey: "sub_zero_cash_dip|Orinoco Communications|2027-03|incl_pipe",
            worstBalance: -20000,
            dipsEvenWithPipeline: false,
            firstDipYm: "2027-03",
          },
          first_seen_at: "2026-12-19T19:00:00.000Z",
          last_seen_at: "2026-12-20T16:00:00.000Z",
          actioned_at: "2026-12-20T16:07:00.000Z",
          actioned_by_name: "Tester",
        },
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
          client_id: CLIENT_ID,
          client_name: "Orinoco Communications",
          category: "proactive",
          alert_type: "sub_zero_cash_dip",
          subject_key: "cash_dip:oldhash2",
          condition_hash: "oldcond2",
          legacy_fingerprint_hash: "oldfp2",
          legacy_alert_key: "sub_zero_cash_dip|Orinoco Communications|2026-12|incl_pipe",
          status: "accepted",
          alert_summary: "Newer accepted dip",
          payload: {
            alertType: "sub_zero_cash_dip",
            alertKey: "sub_zero_cash_dip|Orinoco Communications|2026-12|incl_pipe",
            worstBalance: -24000,
            dipsEvenWithPipeline: false,
            firstDipYm: "2026-12",
          },
          first_seen_at: "2026-12-24T07:00:00.000Z",
          last_seen_at: "2026-12-24T09:37:00.000Z",
          actioned_at: "2026-12-24T09:37:00.000Z",
          actioned_by_name: "Recent Ack",
        },
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
          client_id: CLIENT_ID,
          client_name: "Orinoco Communications",
          category: "proactive",
          alert_type: "sub_zero_cash_dip",
          subject_key: "cash_dip:oldhash3",
          condition_hash: "oldcond3",
          legacy_fingerprint_hash: "oldfp3",
          legacy_alert_key: "sub_zero_cash_dip|Orinoco Communications|2027-01|incl_pipe",
          status: "active",
          alert_summary: "Duplicate active dip",
          payload: {
            alertType: "sub_zero_cash_dip",
            alertKey: "sub_zero_cash_dip|Orinoco Communications|2027-01|incl_pipe",
            worstBalance: -24500,
            dipsEvenWithPipeline: false,
            firstDipYm: "2027-01",
          },
          first_seen_at: "2026-12-25T07:00:00.000Z",
          last_seen_at: "2026-12-25T07:00:00.000Z",
        },
      ],
      pma_tasks: [],
      alert_memory: [],
      system_config: [],
    },
    { strictSchema: true }
  );

  // Sweep 1: minor jitter (-£24,000 -> -£25,500) migrates winning accepted row to cash_dip:client,
  // supersedes duplicate active row, and stays accepted.
  await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_ID,
    clientName: "Orinoco Communications",
    nowIso: "2026-12-27T15:00:00.000Z",
    sweepItems: [
      {
        clientName: "Orinoco Communications",
        alertType: "sub_zero_cash_dip",
        category: "proactive",
        alerts: [
          {
            clientName: "Orinoco Communications",
            alertType: "sub_zero_cash_dip",
            alertKey: "sub_zero_cash_dip|Orinoco Communications",
            legacyAlertKey: "sub_zero_cash_dip|Orinoco Communications|2027-02|excl_pipe",
            worstBalance: -25500,
            dipsEvenWithPipeline: false,
            firstDipYm: "2027-02",
            summary: "Projected cash balance dips below zero excluding pipeline (-£25,500 on Feb-27)",
          },
        ],
      },
    ],
  });

  const { data: after1 } = await sb
    .from("pulse_alerts")
    .select("id, subject_key, status, payload")
    .eq("client_id", CLIENT_ID)
    .eq("alert_type", "sub_zero_cash_dip");
  const winner1 = after1.find((r) => r.id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2");
  const dupActive = after1.find((r) => r.id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3");
  assert.equal(winner1.subject_key, "cash_dip:client");
  assert.equal(winner1.status, "accepted");
  assert.equal(dupActive.status, "auto_resolved");

  // Sweep 2: pipeline escalates (false -> true) -> canonical row resurfaces to active with previous_ack_info
  await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_ID,
    clientName: "Orinoco Communications",
    nowIso: "2026-12-27T19:00:00.000Z",
    sweepItems: [
      {
        clientName: "Orinoco Communications",
        alertType: "sub_zero_cash_dip",
        category: "proactive",
        alerts: [
          {
            clientName: "Orinoco Communications",
            alertType: "sub_zero_cash_dip",
            alertKey: "sub_zero_cash_dip|Orinoco Communications",
            legacyAlertKey: "sub_zero_cash_dip|Orinoco Communications|2027-02|incl_pipe",
            worstBalance: -25500,
            dipsEvenWithPipeline: true,
            firstDipYm: "2027-02",
            summary: "Projected cash balance dips below zero (-£25,500 on Feb-27)",
          },
        ],
      },
    ],
  });

  const { data: after2 } = await sb
    .from("pulse_alerts")
    .select("id, subject_key, status, previous_ack_info")
    .eq("client_id", CLIENT_ID)
    .eq("subject_key", "cash_dip:client");
  assert.equal(after2.length, 1);
  assert.equal(after2[0].id, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2");
  assert.equal(after2[0].status, "active");
  assert.match(after2[0].previous_ack_info?.changeReason || "", /including weighted pipeline/i);
});

test("Cat166.16: Full-snapshot ignored CRM alerts supersede cleanly without cross-matching sibling jobs", async () => {
  resetPulseAlertsSchemaStatusCache();
  // 1. extractCrmComparisonSnapshot handles alertType="crm" with flagType="crmConfAppDiscr"
  const snapFromCrmType = extractCrmComparisonSnapshot({
    alertType: "crm",
    flagType: "crmConfAppDiscr",
    data: {
      crmData: ["RSC-296", "Gong cha Ltd", "GC: Support & Maintenance 2026", "28500", "0", "1-Jan-26", "31-Dec-26", "100%", "Won - In Progress", "Project"],
      sheetData: ["Gong cha Ltd", "GC : S&M : Sep", "RSC-296", "2500", "0", "1-Sep-26", "30-Sep-26", "", "", "", "", "", "Yes"],
    },
  });
  assert.ok(snapFromCrmType);
  assert.equal(snapFromCrmType.clientName, "Gong cha Ltd");
  assert.equal(snapFromCrmType.jobName, "GC : S&M : Sep");
  assert.equal(snapFromCrmType.fields.revenue.dashboard, "2500");

  // 2. Sibling monthly jobs share customer + jobName ("GC : S&M : Sep") with distinct start dates & UUIDs
  const dealId = "ae80608d-ea2b-43a6-8a04-90539b7553bd";
  const jobSep = {
    id: "f9774377-a6e8-4610-97bf-d435ffe4de84",
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 171,
    customer_name: "Gong cha Ltd",
    job_name: "GC : S&M : Sep",
    project_code: "RSC-296",
    start_date: "1-Sep-26",
    end_date: "30-Sep-26",
    revenue: 2500,
  };
  const jobOct = {
    id: "fba6ca5d-33b4-44a5-a42f-09eeae026c08",
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 172,
    customer_name: "Gong cha Ltd",
    job_name: "GC : S&M : Sep",
    project_code: "RSC-296",
    start_date: "1-Oct-26",
    end_date: "31-Oct-26",
    revenue: 2500,
  };

  // Full-snapshot ignored rows (no crmJobName / crmEndClient / entityMeta)
  const oldIgnoredSep = {
    rowIndex: 1,
    fingerprintHash: "old-fp-sep",
    alertType: "crmConfAppDiscr",
    clientName: "Rascal Test",
    alertSummary: "CRM crmConfAppDiscr RSC-296 - Gong cha Ltd - GC: Support & Maintenance 2026",
    status: "ignored",
    ignoreReason: "Correct in pulse (Sep)",
    lastSeen: "2026-11-08T11:30:43.941Z",
    dataSnapshot: JSON.stringify({
      type: "crm",
      alertType: "crmConfAppDiscr",
      flagType: "crmConfAppDiscr",
      mode: "Confirmed",
      data: {
        crmData: ["RSC-296", "Gong cha Ltd", "GC: Support & Maintenance 2026", "28,500.00", "0.00", "1-Jan-26", "31-Dec-26", "100%", "Won - In Progress", "Project"],
        sheetData: ["Gong cha Ltd", "GC : S&M : Sep", "RSC-296", "2,500.00", "0.00", "1-Sep-26", "30-Sep-26", "", "", "", "", "", "Yes"],
        flags: ["", "", "1", "1", "", "1", "1", "0"],
      },
    }),
  };
  const oldIgnoredOct = {
    rowIndex: 2,
    fingerprintHash: "old-fp-oct",
    alertType: "crmConfAppDiscr",
    clientName: "Rascal Test",
    alertSummary: "CRM crmConfAppDiscr RSC-296 - Gong cha Ltd - GC: Support & Maintenance 2026",
    status: "ignored",
    ignoreReason: "Correct in pulse (Oct)",
    lastSeen: "2026-11-08T11:30:44.941Z",
    dataSnapshot: JSON.stringify({
      type: "crm",
      alertType: "crmConfAppDiscr",
      flagType: "crmConfAppDiscr",
      mode: "Confirmed",
      data: {
        crmData: ["RSC-296", "Gong cha Ltd", "GC: Support & Maintenance 2026", "28,500.00", "0.00", "1-Jan-26", "31-Dec-26", "100%", "Won - In Progress", "Project"],
        sheetData: ["Gong cha Ltd", "GC : S&M : Sep", "RSC-296", "2,500.00", "0.00", "1-Oct-26", "31-Oct-26", "", "", "", "", "", "Yes"],
        flags: ["", "", "1", "1", "", "1", "1", "0"],
      },
    }),
  };

  const newAlertSep = {
    type: "crm",
    flagType: "crmConfAppDiscr",
    alertType: "crmConfAppDiscr",
    mode: "Confirmed",
    clientName: "Rascal Test",
    _fingerprint: "new-fp-sep",
    fingerprintHash: "new-fp-sep",
    entityMeta: { jobId: jobSep.id, crmDealId: dealId },
    data: {
      crmData: ["RSC-296", "Gong cha Ltd", "GC : Support & Maintenance 2026", "28500", "0", "1-Jan-26", "31-Dec-26", "100.00%", "Won - In Progress", "Project"],
      sheetData: ["Gong cha Ltd", "GC : S&M : Sep", "RSC-296", "2500", "0", "1-Sep-26", "30-Sep-26", "", "", "", "", "PL1 - Big & Corporate", "Yes", "Project"],
      flags: ["", "", "1", "1", "", "1", "1", "0", "", "", "", "0"],
    },
  };
  const newAlertOct = {
    type: "crm",
    flagType: "crmConfAppDiscr",
    alertType: "crmConfAppDiscr",
    mode: "Confirmed",
    clientName: "Rascal Test",
    _fingerprint: "new-fp-oct",
    fingerprintHash: "new-fp-oct",
    entityMeta: { jobId: jobOct.id, crmDealId: dealId },
    data: {
      crmData: ["RSC-296", "Gong cha Ltd", "GC : Support & Maintenance 2026", "28500", "0", "1-Jan-26", "31-Dec-26", "100.00%", "Won - In Progress", "Project"],
      sheetData: ["Gong cha Ltd", "GC : S&M : Sep", "RSC-296", "2500", "0", "1-Oct-26", "31-Oct-26", "", "", "", "", "PL1 - Big & Corporate", "Yes", "Project"],
      flags: ["", "", "1", "1", "", "1", "1", "0", "", "", "", "0"],
    },
  };

  const memoryRows = [
    oldIgnoredSep,
    oldIgnoredOct,
    {
      rowIndex: 3,
      fingerprintHash: "new-fp-sep",
      alertType: "crmConfAppDiscr",
      clientName: "Rascal Test",
      status: "cached",
      ignoreReason: "",
      lastSeen: "2026-12-31T11:50:46.807Z",
      dataSnapshot: JSON.stringify(newAlertSep),
    },
    {
      rowIndex: 4,
      fingerprintHash: "new-fp-oct",
      alertType: "crmConfAppDiscr",
      clientName: "Rascal Test",
      status: "cached",
      ignoreReason: "",
      lastSeen: "2026-12-31T11:50:46.840Z",
      dataSnapshot: JSON.stringify(newAlertOct),
    },
  ];

  // Each sibling only supersedes its own stale ignored row
  const supSep = findSupersededIgnoredMemoryRows(memoryRows, newAlertSep, {
    excludeFingerprints: new Set(["new-fp-sep", "new-fp-oct"]),
  });
  assert.deepEqual(supSep.map((r) => r.fingerprintHash), ["old-fp-sep"]);

  const supOct = findSupersededIgnoredMemoryRows(memoryRows, newAlertOct, {
    excludeFingerprints: new Set(["new-fp-sep", "new-fp-oct"]),
  });
  assert.deepEqual(supOct.map((r) => r.fingerprintHash), ["old-fp-oct"]);

  // Each sibling resolves its own previousIgnoreReason and captures CRM job-name change
  const prevIgnoreSep = await findPreviousIgnoreReason(memoryRows, newAlertSep);
  assert.equal(prevIgnoreSep?.ignoreReason, "Correct in pulse (Sep)");
  assert.match(prevIgnoreSep?.changeReason || "", /Job name \(CRM\) changed/i);

  const prevIgnoreOct = await findPreviousIgnoreReason(memoryRows, newAlertOct);
  assert.equal(prevIgnoreOct?.ignoreReason, "Correct in pulse (Oct)");
  assert.match(prevIgnoreOct?.changeReason || "", /Job name \(CRM\) changed/i);

  // After superseding stale ignored rows and preserving previousIgnoreReason on resurfaced rows, parity matches 100%
  const sb = createInMemorySupabase(
    {
      clients: [
        { id: CLIENT_ID, client_name: "Rascal Test", status: "live", alerts_exec_mode: "shadow", metadata: { alerts_exec_mode: "shadow" } },
      ],
      pulse_jobs: [jobSep, jobOct],
      pulse_job_invoices: [],
      pulse_job_expenses: [],
      pulse_retainer_series: [],
      pulse_retainer_periods: [],
      pulse_outgoing_items: [],
      pulse_contractor_entries: [],
      pulse_employees: [],
      accounting_invoices: [],
      accounting_direct_costs: [],
      crm_deals_raw: [{ id: dealId, client_id: CLIENT_ID, external_id: "8698ay8zk", project_code: "RSC-296" }],
      pulse_alerts: [
        {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
          client_id: CLIENT_ID,
          client_name: "Rascal Test",
          category: "discrepancy",
          alert_type: "crmConfAppDiscr",
          subject_key: `job_crm:conf:${jobSep.id}`,
          condition_hash: "old-cond-sep",
          legacy_fingerprint_hash: "old-fp-sep",
          status: "ignored",
          ignore_reason: "Correct in pulse (Sep)",
          job_id: jobSep.id,
          crm_deal_id: dealId,
          payload: JSON.parse(oldIgnoredSep.dataSnapshot),
          history: [],
        },
        {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
          client_id: CLIENT_ID,
          client_name: "Rascal Test",
          category: "discrepancy",
          alert_type: "crmConfAppDiscr",
          subject_key: `job_crm:conf:${jobOct.id}`,
          condition_hash: "old-cond-oct",
          legacy_fingerprint_hash: "old-fp-oct",
          status: "ignored",
          ignore_reason: "Correct in pulse (Oct)",
          job_id: jobOct.id,
          crm_deal_id: dealId,
          payload: JSON.parse(oldIgnoredOct.dataSnapshot),
          history: [],
        },
      ],
      pma_tasks: [],
      alert_memory: [
        {
          id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1",
          fingerprint_hash: "old-fp-sep",
          alert_type: "crmConfAppDiscr",
          client_name: "Rascal Test",
          alert_summary: oldIgnoredSep.alertSummary,
          status: "superseded",
          ignore_reason: oldIgnoredSep.ignoreReason,
          last_seen: oldIgnoredSep.lastSeen,
          data_snapshot: oldIgnoredSep.dataSnapshot,
          category: "discrepancy",
        },
        {
          id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc2",
          fingerprint_hash: "old-fp-oct",
          alert_type: "crmConfAppDiscr",
          client_name: "Rascal Test",
          alert_summary: oldIgnoredOct.alertSummary,
          status: "superseded",
          ignore_reason: oldIgnoredOct.ignoreReason,
          last_seen: oldIgnoredOct.lastSeen,
          data_snapshot: oldIgnoredOct.dataSnapshot,
          category: "discrepancy",
        },
        {
          id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc3",
          fingerprint_hash: "new-fp-sep",
          alert_type: "crmConfAppDiscr",
          client_name: "Rascal Test",
          alert_summary: "crmConfAppDiscr - Rascal Test",
          status: "cached",
          ignore_reason: "",
          last_seen: "2026-12-31T11:50:46.807Z",
          data_snapshot: JSON.stringify({ ...newAlertSep, previousIgnoreReason: prevIgnoreSep }),
          category: "discrepancy",
        },
        {
          id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc4",
          fingerprint_hash: "new-fp-oct",
          alert_type: "crmConfAppDiscr",
          client_name: "Rascal Test",
          alert_summary: "crmConfAppDiscr - Rascal Test",
          status: "cached",
          ignore_reason: "",
          last_seen: "2026-12-31T11:50:46.840Z",
          data_snapshot: JSON.stringify({ ...newAlertOct, previousIgnoreReason: prevIgnoreOct }),
          category: "discrepancy",
        },
      ],
      system_config: [],
    },
    { strictSchema: true }
  );

  const nowIso = "2026-12-31T11:50:47.000Z";
  await reconcileClientPulseAlerts(sb, {
    clientId: CLIENT_ID,
    clientName: "Rascal Test",
    nowIso,
    clientMeta: { crmFreq: "1 hr", crmAutoLastRunMs: Date.parse(nowIso) - 3600_000 },
    legacyCachedFingerprints: new Set(["new-fp-sep", "new-fp-oct"]),
    sweepItems: [
      {
        clientName: "Rascal Test",
        alertType: "crmConfAppDiscr",
        category: "discrepancy",
        alerts: [newAlertSep, newAlertOct],
      },
    ],
  });

  // Verify reconcileClientPulseAlerts resurfaced both rows in place (with previous_ignore_reason)
  const { data: afterRel } = await sb
    .from("pulse_alerts")
    .select("subject_key, status, previous_ignore_reason")
    .eq("client_id", CLIENT_ID)
    .order("subject_key", { ascending: true });
  assert.equal(afterRel.length, 2);
  assert.equal(afterRel.every((r) => Boolean(r.previous_ignore_reason)), true);

  const parity = await verifyRelationalAlertsParity({ clientName: "Rascal Test", onlyActive: false, supabase: sb });
  assert.equal(parity.parityReport.results[0].matched, true, JSON.stringify(parity.parityReport.results[0]));
  assert.equal(parity.parityReport.results[0].mismatchCount, 0);
});

test("Cat166.17: Proactive sweep subject matcher stays rename-proof across jobUuid and project-code lookups", async () => {
  const jobCfiId = "980e8ff7-e095-49ad-a89c-194b589acdb2";
  const jobOmnId = "5d8a9397-45c0-4ab4-b263-3d310bd18a7f";
  const sb = createInMemorySupabase(
    {
      clients: [
        { id: CLIENT_ID, client_name: "Rascal Test", status: "live", alerts_exec_mode: "shadow", metadata: { alerts_exec_mode: "shadow" } },
      ],
      pulse_jobs: [
        {
          id: jobCfiId,
          client_id: CLIENT_ID,
          tab_type: "confirmed",
          sheet_row_num: 206,
          customer_name: "Community Foundation Ireland",
          job_name: "CFI : Donor Research Agent and Reports",
          project_code: "RSC-2235",
          revenue: 12852.14,
        },
        {
          id: jobOmnId,
          client_id: CLIENT_ID,
          tab_type: "confirmed",
          sheet_row_num: 226,
          customer_name: "Omnis Intelligence Limited",
          job_name: "OMN : Strategy and GTM Proposition",
          project_code: "RSC-2424",
          revenue: 32050.0,
        },
      ],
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
    },
    { strictSchema: true }
  );

  const matcher = await loadProactiveSweepSubjectMatcher({
    sb,
    clientChunk: [{ clientName: "Rascal Test", _sbCtx: { clientId: CLIENT_ID } }],
  });

  // 1. Snoozed uninvoiced_revenue row keeps matching after ClickUp rename ("CFI:" -> "CFI :")
  const oldCfiTaskRow = {
    fingerprintHash: "2a003c2c21c4898d",
    alertType: "uninvoiced_revenue",
    clientName: "Rascal Test",
    alertSummary: "Completed job has uninvoiced revenue",
    dataSnapshot: JSON.stringify({
      alertType: "uninvoiced_revenue",
      alertKey: "uninvoiced_revenue|Rascal Test|Community Foundation Ireland|community foundation ireland|cfi: donor research agent and reports|code:rsc-2235|uninv:6435.52",
      jobUuid: jobCfiId,
      projectCode: "RSC-2235",
      jobName: "CFI: Donor Research Agent and Reports",
    }),
  };
  const renamedCfiAlert = {
    alertType: "uninvoiced_revenue",
    alertKey: "uninvoiced_revenue|Rascal Test|Community Foundation Ireland|community foundation ireland|cfi : donor research agent and reports|code:rsc-2235|uninv:6435.52",
    jobUuid: jobCfiId,
    projectCode: "RSC-2235",
    jobName: "CFI : Donor Research Agent and Reports",
  };
  assert.equal(matcher.getMemoryRowSubject(oldCfiTaskRow), `job:${jobCfiId}`);
  assert.equal(matcher.getAlertSubject("Rascal Test", "uninvoiced_revenue", renamedCfiAlert), `job:${jobCfiId}`);

  // 2. Historical Nov 8 revenue_mismatch row without jobUuid matches renamed job via project code lookup
  const oldOmnAcceptedRow = {
    fingerprintHash: "9317302aa8df9f63",
    alertType: "revenue_mismatch",
    clientName: "Rascal Test",
    alertSummary: "Revenue / total invoiced mismatch",
    dataSnapshot: JSON.stringify({
      alertType: "revenue_mismatch",
      alertKey: "revenue_mismatch|Rascal Test|Omnis Intelligence Limited|Omnis : Strategy and GTM Proposition|RSC-2424|rev:32050.00|inv:32158.90",
      projectCode: "RSC-2424",
      jobName: "Omnis : Strategy and GTM Proposition",
      endClientName: "Omnis Intelligence Limited",
    }),
  };
  const renamedOmnAlert = {
    alertType: "revenue_mismatch",
    alertKey: "revenue_mismatch|Rascal Test|Omnis Intelligence Limited|OMN : Strategy and GTM Proposition|RSC-2424|rev:32050.00|inv:32158.90",
    jobUuid: jobOmnId,
    projectCode: "RSC-2424",
    jobName: "OMN : Strategy and GTM Proposition",
    endClientName: "Omnis Intelligence Limited",
  };
  assert.equal(matcher.getMemoryRowSubject(oldOmnAcceptedRow), `job:${jobOmnId}`);
  assert.equal(matcher.getAlertSubject("Rascal Test", "revenue_mismatch", renamedOmnAlert), `job:${jobOmnId}`);

  // 3. normalizeJobSubject aligns job_period:<uuid>:<ym> with job:<uuid> for uninvoiced_new_job supersession
  const bare = createProactiveSweepSubjectMatcher();
  assert.equal(bare.normalizeJobSubject(`job_period:${jobCfiId}:2026-12`), `job:${jobCfiId}`);
  assert.equal(bare.normalizeJobSubject(`job:${jobCfiId}`), `job:${jobCfiId}`);
});
