import { describe, it } from "node:test";
import assert from "node:assert/strict";

const {
  evaluateClientForensicInvariants_,
  getSystemHealthSummary,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");
const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");

describe("Cat82 — Watchdog Forensic Invariants (Orphan FKs & Scalar-vs-Computed Formula Drift)", () => {
  it("returns null for a clean client with valid FKs and consistent _computed scalars", () => {
    const res = evaluateClientForensicInvariants_({
      clientName: "Clean Agency",
      jobs: [
        {
          id: "job-1",
          customer_name: "Acme",
          job_name: "Retainer",
          start_date: "01/04/2026",
          revenue: 12000,
          direct_costs: 3000,
          recharged_expenses: 0,
          semantic_formulas: {
            revenue: "=6000*2",
            _computed: { revenue: 12000, direct_costs: 3000 },
          },
          field_formulas: {},
        },
      ],
      jobInvoices: [
        { id: "inv-1", accounting_invoice_id: "acct-inv-1", retainer_period_id: "ret-1" },
      ],
      jobExpenses: [
        { id: "exp-1", accounting_direct_cost_id: "acct-exp-1" },
      ],
      accountingInvoiceIds: new Set(["acct-inv-1"]),
      accountingDirectCostIds: new Set(["acct-exp-1"]),
      retainerPeriodIds: new Set(["ret-1"]),
    });
    assert.equal(res, null);
  });

  it("flags orphaned accounting_invoice_id, retainer_period_id, accounting_direct_cost_id, and scalar drift", () => {
    const res = evaluateClientForensicInvariants_({
      clientName: "Drift Agency",
      jobs: [
        {
          id: "job-1",
          customer_name: "Beta",
          job_name: "Build",
          revenue: 5000,
          direct_costs: 1000,
          recharged_expenses: 0,
          semantic_formulas: {
            revenue: "=10000/2+1500",
            _computed: { revenue: 6500 },
          },
          field_formulas: {},
        },
      ],
      jobInvoices: [
        { id: "inv-bad-acct", accounting_invoice_id: "missing-acct-inv", retainer_period_id: null },
        { id: "inv-bad-ret", accounting_invoice_id: null, retainer_period_id: "missing-ret-period" },
      ],
      jobExpenses: [
        { id: "exp-bad-dc", accounting_direct_cost_id: "missing-dc" },
      ],
      accountingInvoiceIds: new Set(),
      accountingDirectCostIds: new Set(),
      retainerPeriodIds: new Set(),
    });
    assert.ok(res);
    assert.equal(res.orphanAccountingInvIds, 1);
    assert.equal(res.orphanRetainerPeriodIds, 1);
    assert.equal(res.orphanDirectCostIds, 1);
    assert.equal(res.formulaDriftCount, 1);
    assert.equal(res.totalIssues, 4);
    assert.equal(res.samples.length, 4);
  });

  it("getSystemHealthSummary emits relational_forensic_integrity critical issue when forensicIntegrityIssues has active non-test rows", async () => {
    invalidateSystemHealthCache();
    const nowIso = new Date().toISOString();
    const { supabase } = resetOfflineHarness({
      supabaseSeed: {
        system_config: [
          {
            key: "triage_precomputed",
            value: { computedAt: nowIso, totalAlerts: 0 },
          },
          {
            key: "system_watchdog_sweep_telemetry",
            value: { lastSweepAt: nowIso, status: "ok", errors: [] },
          },
          {
            key: "parity_monitor_telemetry",
            value: { checkedAt: nowIso, driftedClients: [] },
          },
          {
            key: "system_integrity_telemetry",
            value: {
              checkedAt: nowIso,
              clientsEvaluated: 1,
              bloatedClients: [],
              driftClients: [],
              criticalErrorClients: [],
              legacyFormulaErrorClients: [],
              wipedFormulaIssues: [],
              ghostSlotIssues: [],
              duplicateJobClients: [],
              crmBurstClients: [],
              stage5HealthIssues: [],
              bridgeCapacityOverflowClients: [],
              forensicIntegrityIssues: [
                {
                  clientName: "Prod Forensic Agency",
                  orphanAccountingInvIds: 2,
                  orphanRetainerPeriodIds: 0,
                  orphanDirectCostIds: 1,
                  formulaDriftCount: 1,
                  totalIssues: 4,
                  samples: ["sample"],
                },
              ],
              stuckRepackClients: [],
              telemetryErrors: [],
            },
          },
        ],
      },
    });

    const summary = await getSystemHealthSummary({ bypassCache: true, sb: supabase });
    const issue = summary.issues.find((i) => i.id === "relational_forensic_integrity");
    assert.ok(issue, `Expected relational_forensic_integrity issue in ${JSON.stringify(summary.issues)}`);
    assert.equal(issue.severity, "critical");
    assert.equal(issue.immediateEmail, true);
    assert.match(issue.detail, /Prod Forensic Agency/);
    assert.match(issue.detail, /invFK=2/);
    assert.match(issue.detail, /expFK=1/);
    assert.match(issue.detail, /formulaDrift=1/);
  });
});
