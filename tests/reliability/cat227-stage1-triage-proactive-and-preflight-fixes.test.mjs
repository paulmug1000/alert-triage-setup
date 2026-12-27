import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { saveIntegrationTokens } from "../../services/vaultService.js";
import { invalidateSheetContextCache } from "../../services/masterEngineService.js";
import test from "node:test";
import assert from "node:assert/strict";

import { SYSTEM_VERSION } from "../../config/version.js";
import { ALERT_TYPE_MANIFEST } from "../../services/relationalAlertsIdentityService.js";
import { getStandardProactiveSweepTypes } from "../../services/triageFlagSweepRunnerService.js";
import { evaluateProactiveAcceptedSituationChange_ } from "../../services/triageSweepService.js";
import { upsertImmediateProactivePulseAlert } from "../../services/relationalAlertsService.js";
import {
  checkExternalSheetSyncErrors_,
  checkAccountingCrossCheckDrift_,
  checkUnallocatedCreditNotes_,
  checkUnlinkedCommissionPayees_,
  checkPayableCommissionsOnClientPayment_,
  checkStaleCashReconCarryovers_,
  checkUnconfiguredInitialTaxPlaceholders_,
  checkSubZeroCashDips_,
  checkTaxPotShortfalls_,
  checkPendingYeJournals_,
  checkFixedDepreciationActuals_,
  checkClosedMonthDateChanges_,
} from "../../services/proactiveAdvisoryAndActionChecks.js";
import { checkAutoLogErrors_ } from "../../services/proactiveOutgoingsAndPartPaidChecks.js";
import { checkAutoLogErrorsFromEntities_ } from "../../services/proactiveEntitySecondaryChecks.js";
import { probeExternalAccountingFingerprint } from "../../services/accountingPreflightService.js";
import { pullNativeAccountingDirectCosts } from "../../services/nativeAccountingPullService.js";
import { pullNativeCrmDeals } from "../../services/nativeCrmPullService.js";
import { buildPayrollValidationReport } from "../../services/payrollImportValidation.js";

const CLIENT_ID = "11111111-1111-4111-8111-111111111111";
const JOB_ID = "22222222-2222-4222-8222-222222222222";

function makeFailingSupabaseProxy(message = "simulated timeout") {
  const errObj = { message, code: "57014" };
  const makeChain = () => {
    const chain = {
      select: () => chain,
      eq: () => chain,
      neq: () => chain,
      in: () => chain,
      not: () => chain,
      order: () => chain,
      limit: () => chain,
      range: () => Promise.resolve({ data: null, error: errObj }),
      maybeSingle: () => Promise.resolve({ data: null, error: errObj }),
      single: () => Promise.resolve({ data: null, error: errObj }),
      then: (res, rej) => Promise.resolve({ data: null, error: errObj }).then(res, rej),
    };
    return chain;
  };
  return {
    from: () => makeChain(),
    rpc: () => Promise.resolve({ data: null, error: errObj }),
  };
}

test("cat227: SYSTEM_VERSION >= 3.122 and all 39 proactive checks are registered in sweep", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.122, `Expected SYSTEM_VERSION >= 3.122, got ${SYSTEM_VERSION}`);

  const stdTypes = getStandardProactiveSweepTypes();
  const manifestProactive = Object.values(ALERT_TYPE_MANIFEST)
    .filter((e) => e.category === "proactive")
    .map((e) => e.alertType);

  assert.equal(manifestProactive.length, 39, `Expected 39 proactive types in manifest, got ${manifestProactive.length}`);
  assert.equal(stdTypes.length, 32, `Expected 32 standard proactive sweep types, got ${stdTypes.length}`);

  for (const restored of [
    "retainer_schedule_anomaly",
    "sheet_bridge_retainer_edit",
    "duplicate_confirmed_job",
    "commission_payable_on_payment",
    "accounting_cross_check_drift",
  ]) {
    assert.ok(stdTypes.includes(restored), `Expected getStandardProactiveSweepTypes() to include ${restored}`);
  }
});

test("cat227: DB failures in advisory proactive checks register in sharedData._failedProactiveTypes", async () => {
  const failingSb = makeFailingSupabaseProxy("simulated db timeout");
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: CLIENT_ID,
          client_name: "Acme",
          normalized_key: "acme",
          status: "active",
          master_sheet_id: "m1",
          client_sheet_id: "s1",
          metadata: {},
        },
      ],
    },
  });
  const origSb = globalThis.__pulseOfflineSupabase;
  globalThis.__pulseOfflineSupabase = failingSb;

  try {
    const sharedData = { _failedProactiveTypes: new Set() };
    await Promise.all([
      checkExternalSheetSyncErrors_(CLIENT_ID, "Acme", "s1", "m1", { sharedData }),
      checkAccountingCrossCheckDrift_({ clientId: CLIENT_ID, clientName: "Acme", sharedData }),
      checkUnallocatedCreditNotes_("Acme", "s1", "m1", sharedData, null),
      checkUnlinkedCommissionPayees_(CLIENT_ID, "Acme", { supabase: failingSb, sharedData }),
      checkPayableCommissionsOnClientPayment_(CLIENT_ID, "Acme", { supabase: failingSb, sharedData }),
      checkStaleCashReconCarryovers_(CLIENT_ID, "Acme", { sharedData }),
      checkUnconfiguredInitialTaxPlaceholders_({ supabase: failingSb, clientId: CLIENT_ID, clientName: "Acme", sharedData }),
      checkSubZeroCashDips_({ supabase: failingSb, clientId: CLIENT_ID, clientName: "Acme", sharedData }),
      checkTaxPotShortfalls_({ supabase: failingSb, clientId: CLIENT_ID, clientName: "Acme", sharedData }),
      checkPendingYeJournals_({ supabase: failingSb, clientId: CLIENT_ID, clientName: "Acme", sharedData }),
      checkFixedDepreciationActuals_({
        supabase: failingSb,
        clientId: CLIENT_ID,
        clientName: "Acme",
        connectorConfig: { depreciation_treatment: { defaultMode: "fixed_per_month" } },
        sharedData,
      }),
      checkClosedMonthDateChanges_({ clientId: CLIENT_ID, clientName: "Acme", sharedData }),
    ]);

    // Every check that executed a failing query must record its type rather than returning silent []
    for (const mustFail of [
      "external_sheet_sync_error",
      "accounting_cross_check_drift",
      "unconfigured_initial_tax_placeholder",
      "sub_zero_cash_dip",
      "tax_pot_shortfall",
      "fixed_depreciation_actuals_detected",
      "closed_month_date_change",
    ]) {
      assert.ok(
        sharedData._failedProactiveTypes.has(mustFail),
        `Expected _failedProactiveTypes to include ${mustFail}; got: ${[...sharedData._failedProactiveTypes].join(", ")}`
      );
    }
  } finally {
    globalThis.__pulseOfflineSupabase = origSb;
  }
});

test("cat227: evaluateProactiveAcceptedSituationChange_ revives on all 7 newly tracked financial fields", () => {
  const cases = [
    ["shortfall", "200.00", "5000.00"],
    ["worstBalance", "-300.00", "-75000.00"],
    ["remainingCredit", "100.00", "450.00"],
    ["amount", "500.00", "1200.00"],
    ["balanceAmount", "250.00", "900.00"],
    ["forecastEmployerCost", "3000.00", "4200.00"],
    ["maxAbsVariance", "25.00", "1800.00"],
  ];
  for (const [key, oldVal, newVal] of cases) {
    const res = evaluateProactiveAcceptedSituationChange_(
      { [key]: newVal },
      { [key]: oldVal }
    );
    assert.equal(res.situationChanged, true, `Expected ${key} change (${oldVal} -> ${newVal}) to trigger revival`);
    assert.equal(res.changes.length, 1);

    const minor = evaluateProactiveAcceptedSituationChange_(
      { [key]: oldVal },
      { [key]: oldVal }
    );
    assert.equal(minor.situationChanged, false, `Expected unchanged ${key} not to trigger revival`);
  }
});

test("cat227: upsertImmediateProactivePulseAlert preserves ignored/accepted state and mirrors to alert_memory", async () => {
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: CLIENT_ID,
          client_name: "Shadow Co",
          normalized_key: "shadow_co",
          status: "active",
          alerts_exec_mode: "shadow",
          metadata: {},
        },
      ],
      pulse_jobs: [
        {
          id: JOB_ID,
          client_id: CLIENT_ID,
          client_name: "Shadow Co",
          tab_type: "confirmed",
          customer_name: "Client A",
          job_name: "Build",
        },
      ],
      pulse_alerts: [],
      alert_memory: [],
    },
    supabaseOptions: { strictSchema: true },
  });
  const sb = globalThis.__pulseOfflineSupabase;

  const baseAlert = {
    alertType: "closed_month_date_change",
    alertKey: "closed_month_date_change|Shadow Co|job-1",
    clientId: CLIENT_ID,
    clientName: "Shadow Co",
    jobUuid: JOB_ID,
    heading: "Project dates changed across closed months",
    detail: "Review schedule",
    revenue: "5000.00",
  };

  // 1. Fresh insert creates active pulse_alerts row AND mirrors cached alert_memory row for shadow mode
  const r1 = await upsertImmediateProactivePulseAlert({ sb, clientId: CLIENT_ID, clientName: "Shadow Co", alert: baseAlert });
  assert.equal(r1.upserted, true);
  assert.equal(r1.status, "active");

  const amRows1 = sb.__getRows("alert_memory");
  assert.equal(amRows1.length, 1);
  assert.equal(amRows1[0].status, "cached");

  // 2. Mark pulse_alerts row as ignored with matching condition_hash and future review_after_date
  const paRows1 = sb.__getRows("pulse_alerts");
  assert.equal(paRows1.length, 1);
  const { error: ignErr } = await sb
    .from("pulse_alerts")
    .update({
      status: "ignored",
      ignore_reason: "Intentional spread",
      review_after_date: "2099-01-01",
      handled_condition_hash: paRows1[0].condition_hash,
    })
    .eq("id", paRows1[0].id);
  assert.equal(ignErr, null);

  // Re-running same alert preserves "ignored" in both pulse_alerts and alert_memory
  const r2 = await upsertImmediateProactivePulseAlert({ sb, clientId: CLIENT_ID, clientName: "Shadow Co", alert: baseAlert });
  assert.equal(r2.status, "ignored");
  assert.equal(sb.__getRows("alert_memory")[0].status, "ignored");

  // 3. Expired review_after_date revives ignored alert back to active / cached
  const { error: expErr } = await sb
    .from("pulse_alerts")
    .update({ review_after_date: "2020-01-01" })
    .eq("id", paRows1[0].id);
  assert.equal(expErr, null);

  const r3 = await upsertImmediateProactivePulseAlert({ sb, clientId: CLIENT_ID, clientName: "Shadow Co", alert: baseAlert });
  assert.equal(r3.status, "active");
  assert.equal(sb.__getRows("alert_memory")[0].status, "cached");
});

test("cat227: probeExternalAccountingFingerprint includes Xero ACCPAYCREDIT supplier credit notes", async () => {
  const prevEncKey = process.env.INTEGRATION_ENCRYPTION_KEY;
  process.env.INTEGRATION_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: CLIENT_ID,
          client_name: "Xero Co",
          normalized_key: "xero_co",
          status: "active",
          master_sheet_id: "m-xero-1",
          client_sheet_id: "s-xero-1",
          metadata: {},
        },
      ],
    },
  });
  invalidateSheetContextCache();

  const ki = Array.from({ length: 10 }, () => Array(25).fill(""));
  ki[3][16] = "Xero"; // Q4
  ki[1][23] = "xero-tenant-1"; // X2

  const origFetch = globalThis.fetch;
  let mockCreditNotes = [];
  globalThis.fetch = async (url) => {
    const u = String(url || "");
    const jsonResp = (data) => ({
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify(data),
      json: async () => data,
    });
    if (u.includes("ACCPAYCREDIT")) return jsonResp({ CreditNotes: mockCreditNotes });
    if (u.includes("BankTransactions")) return jsonResp({ BankTransactions: [] });
    if (u.includes("ManualJournals")) return jsonResp({ ManualJournals: [] });
    return jsonResp({ Invoices: [] });
  };

  try {
    await saveIntegrationTokens({
      clientKey: "Xero Co",
      masterSheetId: "m-xero-1",
      tool: "xero",
      tokens: {
        accessToken: "tok",
        refreshToken: "ref",
        tenantId: "xero-tenant-1",
      },
      expiresIn: 3600,
      metadata: { tenantId: "xero-tenant-1" },
    });

    const ctx = { clientId: CLIENT_ID, clientName: "Xero Co", masterSheetId: "m-xero-1" };
    const sinceIso = "2026-12-01T00:00:00.000Z";

    mockCreditNotes = [
      { CreditNoteID: "cn-1", UpdatedDateUTC: "2026-12-02T10:00:00Z", Status: "AUTHORISED", Total: 120, RemainingCredit: 120 },
    ];
    const fpA = await probeExternalAccountingFingerprint({ ctx, keyInfoGrid: ki, sequence: "expense", sinceIso });

    mockCreditNotes = [
      { CreditNoteID: "cn-1", UpdatedDateUTC: "2026-12-02T11:00:00Z", Status: "AUTHORISED", Total: 250, RemainingCredit: 250 },
    ];
    const fpB = await probeExternalAccountingFingerprint({ ctx, keyInfoGrid: ki, sequence: "expense", sinceIso });

    assert.equal(fpA.ok, true, `Expected fpA.ok=true, got reason=${fpA.reason}`);
    assert.equal(fpB.ok, true, `Expected fpB.ok=true, got reason=${fpB.reason}`);
    assert.match(fpA.fingerprint, /:c=1:/);
    assert.notEqual(fpA.fingerprint, fpB.fingerprint, "Modifying a Xero ACCPAYCREDIT credit note must change the expense fingerprint");

    mockCreditNotes = Array.from({ length: 100 }, (_, i) => ({ CreditNoteID: `cn-${i}`, UpdatedDateUTC: "2026-12-02T10:00:00Z" }));
    const fpOverflow = await probeExternalAccountingFingerprint({ ctx, keyInfoGrid: ki, sequence: "expense", sinceIso });
    assert.equal(fpOverflow.ok, false);
    assert.equal(fpOverflow.reason, "xero_delta_page_full");
  } finally {
    globalThis.fetch = origFetch;
    if (prevEncKey === undefined) delete process.env.INTEGRATION_ENCRYPTION_KEY;
    else process.env.INTEGRATION_ENCRYPTION_KEY = prevEncKey;
  }
});

test("cat227: pullNativeAccountingDirectCosts blocks >=10->0 wipe and Google Sheet CRM rejects missing headers", async () => {
  resetOfflineHarness({
    supabaseSeed: { clients: [] },
    supabaseOptions: { strictSchema: true },
  });

  const kiXero = Array.from({ length: 30 }, () => Array(50).fill(""));
  kiXero[1][1] = 45658;
  kiXero[3][16] = "Xero";
  kiXero[1][23] = "tenant-uuid-offline";
  kiXero[16][1] = 45658;
  kiXero[3][45] = "310 - Contractors"; // AT4

  const tenExistingCosts = [
    ["Date", "Vendor", "Desc", "Net", "VAT", "Gross", "Account", "Status", "ID"],
    ...Array.from({ length: 10 }, (_, i) => [46023, `V${i}`, "Work", 100, 20, 120, "Contractors", "AUTHORISED", `id-${i}`]),
  ];
  const emptyXeroFetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify({ Invoices: [], BankTransactions: [], CreditNotes: [] }),
    json: async () => ({ Invoices: [], BankTransactions: [], CreditNotes: [] }),
  });

  await assert.rejects(
    () =>
      pullNativeAccountingDirectCosts(
        { clientId: CLIENT_ID, clientName: "Acme", masterSheetId: "sb-master-1", clientSheetId: "sb-client-1" },
        {
          tokenOverride: { accessToken: "tok", tenantId: "tenant-uuid-offline" },
          fetchImpl: emptyXeroFetch,
          sleepImpl: async () => {},
          persistToDb: false,
          keyInfoOverride: kiXero,
          existingGridOverride: tenExistingCosts,
        }
      ),
    /aborting to prevent wiping accounting_direct_costs/
  );

  // Google Sheet CRM with explicit X13 headers that are missing must throw (no silent A/B fallback)
  const kiGsheet = Array.from({ length: 45 }, () => Array(25).fill(""));
  kiGsheet[7][16] = "Google Sheet";
  kiGsheet[10][23] = "https://docs.google.com/spreadsheets/d/1ExternalCrmMissingHdr123456/edit";
  kiGsheet[11][23] = "Deals";
  kiGsheet[12][23] = "Account Name,Opportunity Title,Revenue,Start date,End date,Likelihood";
  kiGsheet[13][23] = "1";

  const mockGsheetFetch = async (url) => {
    const u = String(url || "");
    if (u.includes("fields=sheets.properties.title")) {
      const meta = { sheets: [{ properties: { title: "Deals" } }] };
      return { ok: true, status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify(meta), json: async () => meta };
    }
    const vals = {
      values: [
        ["Row #", "Owner", "Value"],
        ["1", "Alice", "5000"],
      ],
    };
    return { ok: true, status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify(vals), json: async () => vals };
  };

  await assert.rejects(
    () =>
      pullNativeCrmDeals(
        {
          clientId: CLIENT_ID,
          clientName: "Acme",
          masterSheetId: "sb-master-1",
          clientSheetId: "sb-client-1",
          connectorPullMode: "native",
        },
        {
          tokenOverride: { accessToken: "fake-token" },
          fetchImpl: mockGsheetFetch,
          persistToDb: false,
          keyInfoOverride: kiGsheet,
          skipComparisonRecompute: true,
        }
      ),
    /Could not find required Client/
  );
});

test("cat227: AutoLog checks detect OAuth/HTTP/Failed entries and payroll report flags gross spikes and missing staff", async () => {
  const nowIso = new Date().toISOString();
  const autoLogData = [
    [nowIso, "Invoices", "Xero pull incomplete", "OAuth token expired — reconnect Xero"],
    [nowIso, "CRM", "HubSpot sync halted", "HTTP 401 unauthorized while reading deals"],
  ];

  const legacyErrs = await checkAutoLogErrors_("Acme", "m1", { autoLogData });
  assert.equal(legacyErrs.length, 2, `Expected 2 legacy autolog_error alerts, got ${legacyErrs.length}`);

  const entityErrs = checkAutoLogErrorsFromEntities_("Acme", {
    relationalBundle: {
      automationLogEntries: autoLogData.map(([ts, category, summary, details]) => ({
        timestampMs: Date.parse(ts),
        timestampFormatted: ts,
        category,
        summary,
        details,
      })),
    },
  });
  assert.equal(entityErrs.length, 2, `Expected 2 entity autolog_error alerts, got ${entityErrs.length}`);

  const payrollReport = buildPayrollValidationReport({
    extractedData: {
      totalsSource: "calculated",
      employees: [
        {
          originalName: "Sam Spike",
          mappedName: "Sam Spike",
          grossPay: 35000,
          paye: 0,
          eeNic: 0,
          erNic: 0,
          studLoan: 0,
          eePension: 0,
          erPension: 0,
          takeHomePay: 35000,
        },
      ],
    },
    importedEmployees: [
      {
        employeeUuid: "emp-1",
        name: "Sam Spike",
        salary: 35000,
        paye: 0,
        eeNic: 0,
        erNic: 0,
        studLoan: 0,
        eePension: 0,
        erPension: 0,
        takeHomePay: 35000,
        status: "matched",
        written: true,
      },
    ],
    columnsSummary: [],
    totalsCheck: [],
    priorMonthByEmployee: new Map([
      ["sam spike", { grossPay: 3500, eePension: 0, erPension: 0 }],
      ["alex missing", { name: "Alex Missing", grossPay: 4000, eePension: 0, erPension: 0 }],
    ]),
  });

  const spike = payrollReport.validationWarnings.find((w) => w.code === "gross_pay_continuity_spike");
  const missing = payrollReport.validationWarnings.find((w) => w.code === "missing_prior_employee");
  assert.ok(spike && spike.severity === "advisory", "Expected advisory gross_pay_continuity_spike");
  assert.ok(missing && missing.severity === "advisory", "Expected advisory missing_prior_employee");

  for (const w of [spike, missing]) {
    assert.ok(!/\b(sheet|spreadsheet|tab|cell|row)\b/i.test(w.message), `Rule 13 term leaked: ${w.message}`);
  }
});
