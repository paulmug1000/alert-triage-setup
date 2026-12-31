/**
 * Cat258: Regression tests for the 2026-12-29 system health warning fixes:
 *   Cat258.1 — pureExpenseAutomatorService clears stale tranches when a part-paid
 *              expense is cleared/reduced by a credit note or settled by a single
 *              payment, while preserving legitimate multi-payment settled schedules.
 *   Cat258.2 — pureInvoiceAutomatorService clears stale tranches when a part-paid
 *              invoice is cleared/reduced by a credit note or settled by a single
 *              payment, while preserving legitimate multi-payment settled schedules.
 *   Cat258.3 — Setup-mode guard in triageFlagSweepRunnerService shadow alerts loop,
 *              test-client tagging for Check #13b alerts_shadow_parity_drift, and
 *              dailyAlertsNotifier skipping System (platform health) for test-only
 *              alerts parity mismatches.
 *   Cat258.4 — pureRelationalRecalcRunner falls back cleanly on client-side
 *              TimeoutError (both returned { error } and thrown exception) while
 *              still throwing on non-timeout errors (e.g. 42501 permission denied).
 */

import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { makeSyntheticUuid, makeClientRowRecord } from "./fixtures/format-v2-snapshots.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { SYSTEM_VERSION } = await import("../../config/version.js");
const { runPureUpdatePartPaidExpensesDirect } = await import("../../services/automators/pureExpenseAutomatorService.js");
const { runPureUpdatePartPaidInvoicesDirect } = await import("../../services/automators/pureInvoiceAutomatorService.js");
const {
  getSystemHealthSummary,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");
const { collectZeroGridHealthAndMetrics_ } = await import("../../services/dailyAlertsNotifier.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalRecalcRunner.js");
const { reconcileClientPulseAlerts } = await import("../../services/relationalAlertsService.js");
const { redisClient } = await import("../../services/redisClient.js");

function makeMinimalAutomatorRepo({
  clientId,
  clientName,
  accountingTool = "Xero",
  confirmedJobs = [],
  expensesByJob = new Map(),
  invoicesByJob = new Map(),
  accountingDirectCosts = [],
  accountingInvoices = [],
  initialTranches = [],
}) {
  const tranchesByKey = new Map();
  for (const t of initialTranches) {
    const pId = t.domain === "ar_invoice" ? t.job_invoice_id : t.domain === "ap_job_expense" ? t.job_expense_id : t.contractor_entry_id;
    const k = `${t.domain}::${pId}`;
    if (!tranchesByKey.has(k)) tranchesByKey.set(k, []);
    tranchesByKey.get(k).push({ ...t });
  }
  const dirtyTabs = new Set();
  const removedExpenses = [];
  const removedInvoices = [];
  const setTranchesCalls = [];
  const upsertedExpenses = [];
  const upsertedInvoices = [];

  return {
    clientId,
    clientName,
    paymentTranchesReady: true,
    tenantKeyInfo: {
      vat_rate: 0.2,
      accounting_tool: accountingTool,
      fy_start_date: "2026-04-01",
      key_info_extra: {},
      automation_config: {},
    },
    masterBundle: {
      config: {
        jnl_headers: [],
        inv_headers: [],
        inv_app_list_meta: { headerRows: [["", "", "", "", "", "Full"]] },
      },
      accountingDirectCosts,
      accountingInvoices,
    },
    confirmedJobs,
    pipelineJobs: [],
    outgoingItems: [],
    contractorEntries: [],
    seriesById: new Map(),
    keyInfoGrid: Array.from({ length: 60 }, () => new Array(50).fill("")),
    alertGrid: Array.from({ length: 120 }, () => new Array(60).fill("")),
    getExpensesForJob(jobId) {
      return expensesByJob.get(jobId) || [];
    },
    getInvoicesForJob(jobId) {
      return invoicesByJob.get(jobId) || [];
    },
    getPeriodsForJob() {
      return [];
    },
    upsertExpense(exp) {
      upsertedExpenses.push({ ...exp });
      const list = expensesByJob.get(exp.job_id) || [];
      const idx = list.findIndex((e) => e.id === exp.id);
      if (idx >= 0) list[idx] = exp;
      else list.push(exp);
      expensesByJob.set(exp.job_id, list);
    },
    removeExpense(jobId, expId) {
      removedExpenses.push({ jobId, expId });
      const list = expensesByJob.get(jobId) || [];
      expensesByJob.set(jobId, list.filter((e) => e.id !== expId));
    },
    syncExpenseRawCells(exp) {
      exp.raw_cells = [exp.description, exp.amount, exp.vat_applicable, exp.received_date, exp.days_to_pay, exp.status, exp.external_app_id];
    },
    upsertInvoice(inv) {
      upsertedInvoices.push({ ...inv });
      const list = invoicesByJob.get(inv.job_id) || [];
      const idx = list.findIndex((i) => i.id === inv.id);
      if (idx >= 0) list[idx] = inv;
      else list.push(inv);
      invoicesByJob.set(inv.job_id, list);
    },
    removeInvoice(jobId, invId) {
      removedInvoices.push({ jobId, invId });
      const list = invoicesByJob.get(jobId) || [];
      invoicesByJob.set(jobId, list.filter((i) => i.id !== invId));
    },
    syncInvoiceRawCells(inv) {
      inv.raw_cells = [inv.amount, inv.invoice_ref, inv.send_date, inv.days_to_pay, inv.status];
    },
    upsertJob() {},
    markJobTabDirty(tab) {
      dirtyTabs.add(tab);
    },
    markOutgoingItemsDirty() {
      dirtyTabs.add("Outgoings");
    },
    getTranchesForParent(domain, parentId) {
      return (tranchesByKey.get(`${domain}::${parentId}`) || []).map((t) => ({ ...t }));
    },
    setTranchesForParent(domain, parentId, rows) {
      setTranchesCalls.push({ domain, parentId, rows: rows.map((r) => ({ ...r })) });
      tranchesByKey.set(`${domain}::${parentId}`, rows.map((r) => ({ ...r })));
    },
    getYmForColIdx() {
      return "2026-12";
    },
    // Test inspection helpers
    _dirtyTabs: dirtyTabs,
    _removedExpenses: removedExpenses,
    _removedInvoices: removedInvoices,
    _setTranchesCalls: setTranchesCalls,
    _upsertedExpenses: upsertedExpenses,
    _upsertedInvoices: upsertedInvoices,
    _tranchesByKey: tranchesByKey,
  };
}

test("Cat258.1: expense automator clears stale tranches on credit-note/single-payment bills and preserves legitimate multi-payment schedules", async () => {
  const clientId = makeSyntheticUuid(25801);
  const jobId = makeSyntheticUuid(25802);

  // Case A: Part-paid expense (£1,593.75 with 2 tranches) cleared by credit note to £1,218.75 (1 payment)
  const expCreditId = makeSyntheticUuid(25803);
  const expCredit = {
    id: expCreditId,
    job_id: jobId,
    description: "Tune In Limited",
    amount: 1593.75,
    vat_applicable: "Yes",
    received_date: "03-Dec-26",
    days_to_pay: 4,
    status: "Part-paid",
    external_app_id: "bill-credit-1",
    accounting_direct_cost_id: "dc-credit-1",
    field_formulas: {},
    custom_formulas: {},
    semantic_formulas: {},
  };
  const repoCredit = makeMinimalAutomatorRepo({
    clientId,
    clientName: "Beyond Test",
    confirmedJobs: [{ id: jobId, customer_name: "Nevine", job_name: "Coaching" }],
    expensesByJob: new Map([[jobId, [expCredit]]]),
    accountingDirectCosts: [
      {
        external_id: "bill-credit-1",
        status: "PAID",
        net_amount: 1218.75,
        gross_amount: 1462.5,
        amount_paid: 1462.5,
        amount_due: 0,
        txn_date: "2026-12-03",
        paid_date: "2026-12-07",
        description: "Tune In Limited",
        reference: "1058",
        payments: [{ paymentId: "p-1", date: "2026-12-07", amount: 1462.5 }],
      },
    ],
    initialTranches: [
      { domain: "ap_job_expense", job_expense_id: expCreditId, amount_net: 1218.75, amount_gross: 1462.5, status: "paid", tranche_kind: "actual_settled", expected_or_paid_date: "2026-12-07" },
      { domain: "ap_job_expense", job_expense_id: expCreditId, amount_net: 375, amount_gross: 450, status: "scheduled", tranche_kind: "remaining_balance", expected_or_paid_date: "2027-01-03" },
    ],
  });
  const resCredit = await runPureUpdatePartPaidExpensesDirect({ clientId, clientName: "Beyond Test" }, { repoOverride: repoCredit });
  assert.equal(resCredit.count, 1);
  assert.equal(expCredit.amount, 1218.75);
  assert.equal(expCredit.status, "Paid");
  assert.deepEqual(repoCredit.getTranchesForParent("ap_job_expense", expCreditId), []);
  assert.match(resCredit.logs.join("\n"), /Cleared credit-note balance/);

  // Case B: Post-match state where parent.amount was already updated to £1,218.75 and status=Paid, but 2 stale tranches sum to £1,593.75
  const expPostMatchId = makeSyntheticUuid(25804);
  const expPostMatch = {
    ...expCredit,
    id: expPostMatchId,
    amount: 1218.75,
    status: "Paid",
  };
  const repoPostMatch = makeMinimalAutomatorRepo({
    clientId,
    clientName: "Beyond Test",
    confirmedJobs: [{ id: jobId, customer_name: "Nevine", job_name: "Coaching" }],
    expensesByJob: new Map([[jobId, [expPostMatch]]]),
    accountingDirectCosts: repoCredit.masterBundle.accountingDirectCosts,
    initialTranches: [
      { domain: "ap_job_expense", job_expense_id: expPostMatchId, amount_net: 1218.75, amount_gross: 1462.5, status: "paid", tranche_kind: "actual_settled", expected_or_paid_date: "2026-12-07" },
      { domain: "ap_job_expense", job_expense_id: expPostMatchId, amount_net: 375, amount_gross: 450, status: "paid", tranche_kind: "actual_settled", expected_or_paid_date: "2026-12-07" },
    ],
  });
  await runPureUpdatePartPaidExpensesDirect({ clientId, clientName: "Beyond Test" }, { repoOverride: repoPostMatch });
  assert.deepEqual(repoPostMatch.getTranchesForParent("ap_job_expense", expPostMatchId), []);

  // Case C: Legitimate 2-payment bill preserves both settled tranches
  const expMultiId = makeSyntheticUuid(25805);
  const expMulti = {
    ...expCredit,
    id: expMultiId,
    amount: 1000,
    status: "Part-paid",
    external_app_id: "bill-multi-1",
  };
  const repoMulti = makeMinimalAutomatorRepo({
    clientId,
    clientName: "Beyond Test",
    confirmedJobs: [{ id: jobId, customer_name: "Nevine", job_name: "Coaching" }],
    expensesByJob: new Map([[jobId, [expMulti]]]),
    accountingDirectCosts: [
      {
        external_id: "bill-multi-1",
        status: "PAID",
        net_amount: 1000,
        gross_amount: 1200,
        amount_paid: 1200,
        amount_due: 0,
        txn_date: "2026-11-01",
        paid_date: "2026-12-05",
        description: "Multi supplier",
        reference: "2001",
        payments: [
          { paymentId: "mp-1", date: "2026-11-10", amount: 480 },
          { paymentId: "mp-2", date: "2026-12-05", amount: 720 },
        ],
      },
    ],
    initialTranches: [
      { domain: "ap_job_expense", job_expense_id: expMultiId, amount_net: 400, amount_gross: 480, status: "paid", tranche_kind: "actual_settled", expected_or_paid_date: "2026-11-10" },
      { domain: "ap_job_expense", job_expense_id: expMultiId, amount_net: 600, amount_gross: 720, status: "scheduled", tranche_kind: "remaining_balance", expected_or_paid_date: "2026-12-05" },
    ],
  });
  await runPureUpdatePartPaidExpensesDirect({ clientId, clientName: "Beyond Test" }, { repoOverride: repoMulti });
  const multiTranches = repoMulti.getTranchesForParent("ap_job_expense", expMultiId);
  assert.equal(multiTranches.length, 2);
  assert.equal(multiTranches.reduce((s, t) => s + t.amount_net, 0), 1000);
  assert.ok(multiTranches.every((t) => t.status === "paid" && t.tranche_kind === "actual_settled"));

  // Case D: No payments array, existing tranches sum matches full amount -> flips existing tranches to paid
  const expNoPayId = makeSyntheticUuid(25806);
  const expNoPay = {
    ...expCredit,
    id: expNoPayId,
    amount: 1000,
    status: "Part-paid",
    external_app_id: "bill-nopay-1",
  };
  const repoNoPay = makeMinimalAutomatorRepo({
    clientId,
    clientName: "Beyond Test",
    confirmedJobs: [{ id: jobId, customer_name: "Nevine", job_name: "Coaching" }],
    expensesByJob: new Map([[jobId, [expNoPay]]]),
    accountingDirectCosts: [
      {
        external_id: "bill-nopay-1",
        status: "PAID",
        net_amount: 1000,
        gross_amount: 1200,
        amount_paid: 1200,
        amount_due: 0,
        txn_date: "2026-11-01",
        paid_date: "2026-12-05",
        description: "No pay array",
        reference: "2002",
        payments: [],
      },
    ],
    initialTranches: [
      { domain: "ap_job_expense", job_expense_id: expNoPayId, amount_net: 400, amount_gross: 480, status: "paid", tranche_kind: "actual_settled", expected_or_paid_date: "2026-11-10" },
      { domain: "ap_job_expense", job_expense_id: expNoPayId, amount_net: 600, amount_gross: 720, status: "scheduled", tranche_kind: "remaining_balance", expected_or_paid_date: "2026-12-05" },
    ],
  });
  await runPureUpdatePartPaidExpensesDirect({ clientId, clientName: "Beyond Test" }, { repoOverride: repoNoPay });
  const noPayTranches = repoNoPay.getTranchesForParent("ap_job_expense", expNoPayId);
  assert.equal(noPayTranches.length, 2);
  assert.ok(noPayTranches.every((t) => t.status === "paid" && t.tranche_kind === "actual_settled"));
});

test("Cat258.2: invoice automator clears stale tranches on credit-note/single-payment invoices and preserves multi-payment schedules", async () => {
  const clientId = makeSyntheticUuid(25810);
  const jobId = makeSyntheticUuid(25811);

  // Case A: Credit-note cleared invoice with 1 payment
  const invCreditId = makeSyntheticUuid(25812);
  const invCredit = {
    id: invCreditId,
    job_id: jobId,
    invoice_ref: "INV-2581",
    amount: 1500,
    of_which_recharged: 0,
    vat_applicable: "Yes",
    send_date: "2026-11-01",
    days_to_pay: 30,
    status: "Part-paid",
    row_offset: 0,
    slot_index: 0,
    accounting_invoice_id: "ai-1",
    field_formulas: {},
    custom_formulas: {},
    semantic_formulas: {},
  };
  const repoInvCredit = makeMinimalAutomatorRepo({
    clientId,
    clientName: "Beyond Test",
    confirmedJobs: [{ id: jobId, customer_name: "Acme", job_name: "Brand", vat_applicable: "Yes" }],
    invoicesByJob: new Map([[jobId, [invCredit]]]),
    accountingInvoices: [
      {
        record_kind: "invoice",
        invoice_type: "ACCREC",
        invoice_number: "INV-2581",
        status: "PAID",
        sub_total: 1000,
        total: 1200,
        amount_paid: 1200,
        amount_due: 0,
        currency_rate: 1,
        fully_paid_date: "2026-12-01",
        payments: [{ PaymentID: "ip-1", Date: "2026-12-01", Amount: 1200 }],
      },
    ],
    initialTranches: [
      { domain: "ar_invoice", job_invoice_id: invCreditId, amount_net: 1000, amount_gross: 1200, status: "paid", tranche_kind: "actual_settled", expected_or_paid_date: "2026-12-01" },
      { domain: "ar_invoice", job_invoice_id: invCreditId, amount_net: 500, amount_gross: 600, status: "scheduled", tranche_kind: "remaining_balance", expected_or_paid_date: "2026-12-15" },
    ],
  });
  await runPureUpdatePartPaidInvoicesDirect({ clientId, clientName: "Beyond Test" }, { repoOverride: repoInvCredit });
  assert.equal(invCredit.amount, 1000);
  assert.equal(invCredit.status, "Paid");
  assert.deepEqual(repoInvCredit.getTranchesForParent("ar_invoice", invCreditId), []);

  // Case B: Legitimate 2-payment invoice preserves both settled tranches
  const invMultiId = makeSyntheticUuid(25813);
  const invMulti = {
    ...invCredit,
    id: invMultiId,
    invoice_ref: "INV-2582",
    amount: 1000,
    status: "Part-paid",
  };
  const repoInvMulti = makeMinimalAutomatorRepo({
    clientId,
    clientName: "Beyond Test",
    confirmedJobs: [{ id: jobId, customer_name: "Acme", job_name: "Brand", vat_applicable: "Yes" }],
    invoicesByJob: new Map([[jobId, [invMulti]]]),
    accountingInvoices: [
      {
        record_kind: "invoice",
        invoice_type: "ACCREC",
        invoice_number: "INV-2582",
        status: "PAID",
        sub_total: 1000,
        total: 1200,
        amount_paid: 1200,
        amount_due: 0,
        currency_rate: 1,
        fully_paid_date: "2026-12-10",
        payments: [
          { PaymentID: "ip-2a", Date: "2026-11-15", Amount: 480 },
          { PaymentID: "ip-2b", Date: "2026-12-10", Amount: 720 },
        ],
      },
    ],
    initialTranches: [
      { domain: "ar_invoice", job_invoice_id: invMultiId, amount_net: 400, amount_gross: 480, status: "paid", tranche_kind: "actual_settled", expected_or_paid_date: "2026-11-15" },
      { domain: "ar_invoice", job_invoice_id: invMultiId, amount_net: 600, amount_gross: 720, status: "scheduled", tranche_kind: "remaining_balance", expected_or_paid_date: "2026-12-10" },
    ],
  });
  await runPureUpdatePartPaidInvoicesDirect({ clientId, clientName: "Beyond Test" }, { repoOverride: repoInvMulti });
  const invTranches = repoInvMulti.getTranchesForParent("ar_invoice", invMultiId);
  assert.equal(invTranches.length, 2);
  assert.equal(invTranches.reduce((s, t) => s + t.amount_net, 0), 1000);
  assert.ok(invTranches.every((t) => t.status === "paid" && t.tranche_kind === "actual_settled"));
});

test("Cat258.3: setup-mode shadow alerts guard, test-client alerts parity tagging, and dailyAlertsNotifier platform issue filter", async () => {
  const sweepSrc = fs.readFileSync(path.join(ROOT, "services/triageFlagSweepRunnerService.js"), "utf8");
  assert.match(sweepSrc, /if\s*\(!cl\s*\|\|\s*cl\._sweepFetchFailed\s*\|\|\s*cl\.setupMode\)\s*continue;/);

  const nowIso = new Date().toISOString();
  const liveId = makeSyntheticUuid(25820);

  // Test-only APPTEST alerts shadow mismatch -> test_client_alerts_shadow_parity_drift (isTestClient: true)
  invalidateSystemHealthCache();
  resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId: liveId,
          clientName: "Live Client Co",
          clientSheetId: "sb-client-live258",
          masterSheetId: "sb-master-live258",
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      system_config: [
        { key: "supabase_cron_clock", value: { lastWebhookReceivedAt: nowIso } },
        { key: "parity_monitor_telemetry", value: { lastCompletedAt: nowIso, lastStatus: "success" } },
        { key: "system_integrity_telemetry", value: { checkedAt: nowIso, telemetryErrors: [] } },
        {
          key: "pulse_alerts_burnin_telemetry",
          value: {
            lastRunAt: nowIso,
            lastRunStatus: "mismatch",
            shadowClientsChecked: 2,
            lastMismatches: [{ clientName: "APPTEST", mismatchCount: 1, error: null }],
          },
        },
        { key: "system_watchdog_state", value: { activeIncidents: {}, transientCounts: {} } },
      ],
    },
  });
  if (redisClient?.isOpen) {
    await redisClient.set("triage_precomputed", JSON.stringify({ computedAt: nowIso }));
  }

  const testOnlyHealth = await getSystemHealthSummary({ bypassCache: true });
  assert.equal(testOnlyHealth.hasProductionIssues, false);
  assert.equal(testOnlyHealth.hasTestClientIssues, true);
  assert.equal(testOnlyHealth.issues.find((i) => i.id === "alerts_shadow_parity_drift"), undefined);
  const testAlertsIss = testOnlyHealth.issues.find((i) => i.id === "test_client_alerts_shadow_parity_drift");
  assert.ok(testAlertsIss);
  assert.equal(testAlertsIss.isTestClient, true);
  assert.equal(testAlertsIss.severity, "warning");
  assert.deepEqual(testAlertsIss.testClientNames, ["APPTEST"]);

  // dailyAlertsNotifier omits System (platform health) Alerts parity for test-only APPTEST mismatch
  const testOnlyGrid = await collectZeroGridHealthAndMetrics_(
    globalThis.__pulseOfflineSupabase,
    [],
    [],
    { phase7aReady: false }
  );
  assert.equal(
    testOnlyGrid.platformIssues.some((p) => p.tab === "Health telemetry"),
    false,
    `Unexpected health telemetry collector error: ${JSON.stringify(testOnlyGrid.platformIssues)}`
  );
  assert.equal(
    testOnlyGrid.platformIssues.some((p) => p.tab === "Alerts parity"),
    false,
    "Test-only APPTEST alerts mismatch must not raise System (platform health) Alerts parity issue"
  );

  // Production alerts shadow mismatch -> critical alerts_shadow_parity_drift & System (platform health) issue
  invalidateSystemHealthCache();
  resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId: liveId,
          clientName: "Live Client Co",
          clientSheetId: "sb-client-live258",
          masterSheetId: "sb-master-live258",
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      system_config: [
        { key: "supabase_cron_clock", value: { lastWebhookReceivedAt: nowIso } },
        { key: "parity_monitor_telemetry", value: { lastCompletedAt: nowIso, lastStatus: "success" } },
        { key: "system_integrity_telemetry", value: { checkedAt: nowIso, telemetryErrors: [] } },
        {
          key: "pulse_alerts_burnin_telemetry",
          value: {
            lastRunAt: nowIso,
            lastRunStatus: "mismatch",
            shadowClientsChecked: 2,
            lastMismatches: [{ clientName: "Live Client Co", mismatchCount: 2, error: null }],
          },
        },
        { key: "system_watchdog_state", value: { activeIncidents: {}, transientCounts: {} } },
      ],
    },
  });
  const prodHealth = await getSystemHealthSummary({ bypassCache: true });
  assert.equal(prodHealth.hasProductionIssues, true);
  const prodAlertsIss = prodHealth.issues.find((i) => i.id === "alerts_shadow_parity_drift");
  assert.ok(prodAlertsIss);
  assert.equal(prodAlertsIss.severity, "critical");
  assert.equal(prodAlertsIss.isTestClient, false);

  const prodGrid = await collectZeroGridHealthAndMetrics_(
    globalThis.__pulseOfflineSupabase,
    [],
    [],
    { phase7aReady: false }
  );
  assert.equal(
    prodGrid.platformIssues.some((p) => p.tab === "Health telemetry"),
    false,
    `Unexpected health telemetry collector error: ${JSON.stringify(prodGrid.platformIssues)}`
  );
  assert.equal(
    prodGrid.platformIssues.some((p) => p.tab === "Alerts parity"),
    true,
    "Production alerts mismatch must raise System (platform health) Alerts parity issue"
  );
});

test("Cat258.4: pureRelationalRecalcRunner falls back cleanly on TimeoutError and still throws on non-timeout errors", async () => {
  const clientId = makeSyntheticUuid(25830);
  const seed = () => ({
    clients: [
      {
        id: clientId,
        client_name: "Timeout Test Co",
        normalized_key: "timeout_test_co",
        status: "live",
        master_sheet_id: "sb-master-to258",
        client_sheet_id: "sb-client-to258",
        metadata: { sheet_bridge_mode: "off" },
      },
    ],
    tenant_key_info: [
      {
        client_id: clientId,
        client_name: "Timeout Test Co",
        fy_start_date: "2026-04-01",
        currency_symbol: "£",
        vat_rate: 0.2,
        tax_payment_method: "Standard",
        vat_payment_scheme: "Accrual",
        key_info_extra: {},
      },
    ],
    pulse_calc_dag_states: [
      {
        client_id: clientId,
        scenario_id: "base",
        inputs_dirty_seq: 1,
        calc_clean_seq: 0,
      },
    ],
    pulse_metric_series: [],
    pulse_job_period_recognitions: [],
  });

  // Warm baseline once so incremental diff stays below MAX_ATOMIC_RECALC_RPC_ROWS (8000)
  resetOfflineHarness({ supabaseSeed: seed() });
  await recalculateClientPureRelational({
    clientId,
    clientName: "Timeout Test Co",
    persist: true,
    supabase: globalThis.__pulseOfflineSupabase,
  });
  const warmSnapshot = () => {
    const sb = globalThis.__pulseOfflineSupabase;
    const cloneRows = (t) => JSON.parse(JSON.stringify(sb.__getRows(t) || []));
    const dag = cloneRows("pulse_calc_dag_states");
    if (dag[0]) dag[0].inputs_dirty_seq = (Number(dag[0].calc_clean_seq) || 0) + 1;
    return {
      ...seed(),
      pulse_calc_dag_states: dag,
      pulse_metric_series: cloneRows("pulse_metric_series"),
      pulse_job_period_recognitions: cloneRows("pulse_job_period_recognitions"),
      pulse_financial_statements: cloneRows("pulse_financial_statements"),
      pulse_job_monthly_rollups: cloneRows("pulse_job_monthly_rollups"),
      pulse_vat_summary: cloneRows("pulse_vat_summary"),
      pulse_cashflow_monthly: cloneRows("pulse_cashflow_monthly"),
    };
  };
  const warmed = warmSnapshot();
  const cloneWarmed = () => JSON.parse(JSON.stringify(warmed));

  // 1) Returned { error: TimeoutError } -> falls back cleanly
  resetOfflineHarness({ supabaseSeed: cloneWarmed() });
  let rpcCalls = 0;
  globalThis.__pulseOfflineSupabase.__registerRpc("commit_recalc_core_outputs_tx", async () => {
    rpcCalls++;
    return {
      data: null,
      error: { message: "TimeoutError: The operation was aborted due to timeout" },
    };
  });
  const okRes = await recalculateClientPureRelational({
    clientId,
    clientName: "Timeout Test Co",
    persist: true,
    dirtyDomains: ["cashflow"],
    supabase: globalThis.__pulseOfflineSupabase,
  });
  assert.equal(okRes.ok, true);
  assert.equal(rpcCalls, 1);

  // 2) Thrown DOMException-like TimeoutError -> falls back cleanly
  resetOfflineHarness({ supabaseSeed: cloneWarmed() });
  globalThis.__pulseOfflineSupabase.__registerRpc("commit_recalc_core_outputs_tx", async () => {
    const err = new Error("The operation was aborted due to timeout");
    err.name = "TimeoutError";
    throw err;
  });
  const okThrownRes = await recalculateClientPureRelational({
    clientId,
    clientName: "Timeout Test Co",
    persist: true,
    dirtyDomains: ["cashflow"],
    supabase: globalThis.__pulseOfflineSupabase,
  });
  assert.equal(okThrownRes.ok, true);

  // 3) Non-timeout error (42501 permission denied) -> still throws
  resetOfflineHarness({ supabaseSeed: cloneWarmed() });
  globalThis.__pulseOfflineSupabase.__registerRpc("commit_recalc_core_outputs_tx", async () => ({
    data: null,
    error: { code: "42501", message: "permission denied for function commit_recalc_core_outputs_tx" },
  }));
  await assert.rejects(
    () =>
      recalculateClientPureRelational({
        clientId,
        clientName: "Timeout Test Co",
        persist: true,
        dirtyDomains: ["cashflow"],
        supabase: globalThis.__pulseOfflineSupabase,
      }),
    /Atomic recalc commit failed: permission denied/
  );

  assert.match(SYSTEM_VERSION, /^\d+\.\d{3}$/);
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.184, `Expected SYSTEM_VERSION >= 3.184, got ${SYSTEM_VERSION}`);
});

test("Cat258.5: pending_automation alerts stay pending when condition/fingerprint changes or legacyPendingFingerprints holds them, and wake when unchanged after automation run", async () => {
  const sweepSrc = fs.readFileSync(path.join(ROOT, "services/triageFlagSweepRunnerService.js"), "utf8");
  assert.match(sweepSrc, /legacyPendingFingerprints/);

  const cid = makeSyntheticUuid(25840);
  const accInvId = makeSyntheticUuid(25841);
  const nowMs = Date.parse("2026-12-29T16:10:45.000Z");
  const nowIso = new Date(nowMs).toISOString();
  const threeHoursAgoIso = new Date(nowMs - 3 * 3600_000).toISOString();
  const oneHourAgoMs = nowMs - 3600_000;

  const baseSeed = (overrides = {}) => ({
    clients: [
      {
        id: cid,
        client_name: "BtB Pending Test",
        master_sheet_id: "m-258p",
        client_sheet_id: "c-258p",
        status: "live",
        alerts_exec_mode: "shadow",
        metadata: { alerts_exec_mode: "shadow" },
      },
    ],
    accounting_invoices: [
      {
        id: accInvId,
        client_id: cid,
        record_kind: "invoice",
        invoice_number: "INV-0112",
      },
    ],
    pulse_alerts: [
      {
        id: makeSyntheticUuid(25842),
        client_id: cid,
        client_name: "BtB Pending Test",
        category: "discrepancy",
        alert_type: "invoiceDashboardDiscr",
        subject_key: `acc_inv:${accInvId}`,
        condition_hash: "old-cond",
        legacy_fingerprint_hash: "old-fp-3000",
        status: "pending_automation",
        alert_summary: "Invoice INV-0112 • GBP3,000.00 + VAT • Google • Draft",
        payload: { invoiceNo: "INV-0112", detectedAt: threeHoursAgoIso },
        history: [{ at: threeHoursAgoIso, event: "created", status: "pending_automation" }],
        first_seen_at: threeHoursAgoIso,
        last_seen_at: threeHoursAgoIso,
        last_rechecked_at: threeHoursAgoIso,
        ...overrides,
      },
    ],
  });

  // A) Changed fingerprint/condition (reproducing INV-0112 £3,000 -> £5,364.22) resets detectedAt and stays pending_automation
  const { supabase: sbA } = resetOfflineHarness({ supabaseSeed: baseSeed() });
  await reconcileClientPulseAlerts(sbA, {
    clientId: cid,
    clientName: "BtB Pending Test",
    hasActiveCrm: true,
    clientMeta: { invFreq: "1 hr", invAutoLastRunMs: oneHourAgoMs },
    nowIso,
    sweepItems: [
      {
        clientName: "BtB Pending Test",
        alertType: "invoiceDashboardDiscr",
        category: "discrepancy",
        alerts: [
          {
            alertType: "invoiceDashboardDiscr",
            accountingInvoiceId: accInvId,
            invoiceNo: "INV-0112",
            amount: 5364.22,
            status: "Authorised",
            _fingerprint: "new-fp-5364",
            summary: "Invoice INV-0112 • GBP5,364.22 • Google Ireland Ltd • Draft",
          },
        ],
      },
    ],
  });
  const rowA = sbA.__getRows("pulse_alerts")[0];
  assert.equal(rowA.status, "pending_automation");
  assert.equal(rowA.legacy_fingerprint_hash, "new-fp-5364");
  assert.equal(rowA.payload.detectedAt, nowIso);
  assert.equal(
    (rowA.history || []).some((h) => h.event === "pending_automation_woken"),
    false
  );

  // B) Unchanged condition/fingerprint with invAutoLastRunMs > old detectedAt DOES wake to active
  const { supabase: sbB } = resetOfflineHarness({ supabaseSeed: baseSeed({ legacy_fingerprint_hash: "same-fp" }) });
  const unchangedAlert = {
    alertType: "invoiceDashboardDiscr",
    accountingInvoiceId: accInvId,
    invoiceNo: "INV-0112",
    amount: 3000,
    status: "Draft",
    _fingerprint: "same-fp",
    summary: "Invoice INV-0112 • GBP3,000.00 + VAT • Google • Draft",
  };
  await reconcileClientPulseAlerts(sbB, {
    clientId: cid,
    clientName: "BtB Pending Test",
    hasActiveCrm: true,
    clientMeta: { invFreq: "1 hr", invAutoLastRunMs: oneHourAgoMs },
    nowIso,
    sweepItems: [
      {
        clientName: "BtB Pending Test",
        alertType: "invoiceDashboardDiscr",
        category: "discrepancy",
        alerts: [unchangedAlert],
      },
    ],
  });
  // First pass aligned condition_hash with the seeded row (old-cond -> derived); seed matching condition_hash and test clean wake
  const exactCondHash = sbB.__getRows("pulse_alerts")[0].condition_hash;
  const { supabase: sbB2 } = resetOfflineHarness({
    supabaseSeed: baseSeed({ legacy_fingerprint_hash: "same-fp", condition_hash: exactCondHash }),
  });
  await reconcileClientPulseAlerts(sbB2, {
    clientId: cid,
    clientName: "BtB Pending Test",
    hasActiveCrm: true,
    clientMeta: { invFreq: "1 hr", invAutoLastRunMs: oneHourAgoMs },
    nowIso,
    sweepItems: [
      {
        clientName: "BtB Pending Test",
        alertType: "invoiceDashboardDiscr",
        category: "discrepancy",
        alerts: [unchangedAlert],
      },
    ],
  });
  const rowB2 = sbB2.__getRows("pulse_alerts")[0];
  assert.equal(rowB2.status, "active");
  assert.ok((rowB2.history || []).some((h) => h.event === "pending_automation_woken"));

  // C) Unchanged condition/fingerprint present in legacyPendingFingerprints stays pending_automation for shadow parity
  const { supabase: sbC } = resetOfflineHarness({
    supabaseSeed: baseSeed({ legacy_fingerprint_hash: "same-fp", condition_hash: exactCondHash }),
  });
  await reconcileClientPulseAlerts(sbC, {
    clientId: cid,
    clientName: "BtB Pending Test",
    hasActiveCrm: true,
    clientMeta: { invFreq: "1 hr", invAutoLastRunMs: oneHourAgoMs },
    legacyPendingFingerprints: new Set(["same-fp"]),
    nowIso,
    sweepItems: [
      {
        clientName: "BtB Pending Test",
        alertType: "invoiceDashboardDiscr",
        category: "discrepancy",
        alerts: [unchangedAlert],
      },
    ],
  });
  const rowC = sbC.__getRows("pulse_alerts")[0];
  assert.equal(rowC.status, "pending_automation");
  assert.equal(
    (rowC.history || []).some((h) => h.event === "pending_automation_woken"),
    false
  );
});
