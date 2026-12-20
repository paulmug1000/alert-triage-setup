import test from "node:test";
import assert from "node:assert/strict";

import { createInMemorySupabase } from "./helpers/in-memory-supabase.mjs";
import {
  ALERTS_SHADOW_BURNIN_REQUIRED_DAYS,
  ALERT_TYPE_MANIFEST,
  OPERATIONAL_ALERT_VIEWS,
  validateAlertTypeManifestCompleteness,
  deriveAlertSubjectAndCondition,
} from "../../services/relationalAlertsIdentityService.js";
import {
  reconcileClientPulseAlerts,
  setClientAlertsExecMode,
} from "../../services/relationalAlertsService.js";
import {
  ALERTS_BURNIN_TELEMETRY_KEY,
  computeBurnInStreakSummary_,
  verifyRelationalAlertsParity,
} from "../../services/alertsParityWatchdogService.js";
import { resetPulseAlertsSchemaStatusCache } from "../../services/pulseAlertsSchemaStatus.js";

const CLIENT_ID = "11111111-1111-4111-8111-111111111111";
const JOB_ID = "22222222-2222-4222-8222-222222222222";
const ACC_INV_ID = "33333333-3333-4333-8333-333333333333";
const EMP_ID = "44444444-4444-4444-8444-444444444444";

test("Cat166.1: ALERT_TYPE_MANIFEST covers all 51 canonical alert types + 2 operational views", () => {
  const check = validateAlertTypeManifestCompleteness();
  assert.equal(check.ok, true, `Manifest incomplete: ${JSON.stringify(check)}`);
  assert.equal(check.totalCount, 51);
  assert.equal(check.expectedCount, 51);
  assert.deepEqual(OPERATIONAL_ALERT_VIEWS, ["get_overdue_invoices", "get_stale_pipeline_jobs"]);
  assert.equal(ALERTS_SHADOW_BURNIN_REQUIRED_DAYS, 21);
  assert.equal(ALERT_TYPE_MANIFEST.invoiceDashboardDiscr.category, "discrepancy");
  assert.equal(ALERT_TYPE_MANIFEST.invoiceStaleUnsentChanges.category, "info");
  assert.equal(ALERT_TYPE_MANIFEST.uninvoiced_revenue.category, "proactive");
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
    flagType: "crmPipeAppDiscr",
    clientName: "Acme Ltd",
    data: { crmData: ["Old Co", "Old Deal", "hs-12345", "1000"], sheetData: [], flags: ["1"] },
  }, { clientId: CLIENT_ID });
  const crm2 = deriveAlertSubjectAndCondition({
    type: "crm",
    flagType: "crmPipeAppDiscr",
    clientName: "Acme Ltd",
    data: { crmData: ["New Co", "New Deal", "hs-12345", "1000"], sheetData: [], flags: ["1"] },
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
      flagType: "crmPipeAppDiscr",
      mode: "Pipeline",
      entityMeta: { crmDealId: oldCrmDealId },
      data: { crmData: ["Acme", "Retainer Deal", "hubspot-deal-99"], sheetData: [] },
    },
    { clientId: CLIENT_ID, clientName: "Acme Ltd", entityLookups }
  );
  assert.equal(churnedCrmDerived.subjectKey, "crm_ext:pipe:hubspot-deal-99");
  assert.equal(churnedCrmDerived.entityFks.crm_deal_id, liveCrmDealId);
  assert.deepEqual(churnedCrmDerived.staleFksCleared, []);
});
