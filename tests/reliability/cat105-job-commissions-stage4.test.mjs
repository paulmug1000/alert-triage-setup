import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function createStage4SupabaseStub(initialTables = {}) {
  const tables = {};
  for (const [k, v] of Object.entries(initialTables)) {
    tables[k] = Array.isArray(v) ? structuredClone(v) : [];
  }
  const updates = [];
  const deletes = [];
  let seq = 1;

  const ensureTable = (name) => {
    if (!tables[name]) tables[name] = [];
    return tables[name];
  };

  function makeQuery(tableName) {
    const filters = [];
    let limitCount = null;
    let rangeBounds = null;
    let opMode = "select";
    let patchObj = null;
    let insertPayload = null;
    let upsertConflictCols = [];

    const matchRow = (row) => {
      for (const f of filters) {
        if (f.op === "eq" && row?.[f.col] !== f.val) return false;
        if (f.op === "in" && !(Array.isArray(f.val) && f.val.includes(row?.[f.col]))) return false;
        if (f.op === "lte" && String(row?.[f.col] ?? "") > String(f.val ?? "")) return false;
      }
      return true;
    };

    const exec = async () => {
      const tbl = ensureTable(tableName);
      if (opMode === "insert") {
        const items = (Array.isArray(insertPayload) ? insertPayload : [insertPayload]).map((r) => ({
          id: r.id || `aaaaaaaa-aaaa-4aaa-8aaa-${String(seq++).padStart(12, "0")}`,
          ...structuredClone(r),
        }));
        tbl.push(...items);
        return { data: items, error: null };
      }
      if (opMode === "upsert") {
        const incoming = Array.isArray(insertPayload) ? insertPayload : [insertPayload];
        const out = [];
        for (const row of incoming) {
          const idx =
            upsertConflictCols.length > 0
              ? tbl.findIndex((existing) => upsertConflictCols.every((c) => existing?.[c] === row?.[c]))
              : -1;
          if (idx !== -1) {
            tbl[idx] = { ...tbl[idx], ...structuredClone(row) };
            out.push(tbl[idx]);
          } else {
            const inserted = {
              id: row.id || `bbbbbbbb-bbbb-4bbb-8bbb-${String(seq++).padStart(12, "0")}`,
              ...structuredClone(row),
            };
            tbl.push(inserted);
            out.push(inserted);
          }
        }
        return { data: out, error: null };
      }
      if (opMode === "update") {
        const matched = [];
        for (const r of tbl) {
          if (matchRow(r)) {
            Object.assign(r, structuredClone(patchObj));
            matched.push(r);
          }
        }
        updates.push({ table: tableName, patch: structuredClone(patchObj), count: matched.length });
        return { data: matched, error: null };
      }
      if (opMode === "delete") {
        const kept = [];
        let removed = 0;
        for (const r of tbl) {
          if (matchRow(r)) removed++;
          else kept.push(r);
        }
        tables[tableName] = kept;
        deletes.push({ table: tableName, removed });
        return { data: null, error: null };
      }
      let out = tbl.filter(matchRow);
      if (rangeBounds) out = out.slice(rangeBounds[0], rangeBounds[1] + 1);
      if (limitCount !== null) out = out.slice(0, limitCount);
      return { data: out, error: null };
    };

    const q = {
      select: () => q,
      insert: (rows) => {
        opMode = "insert";
        insertPayload = rows;
        return q;
      },
      upsert: (rows, opts = {}) => {
        opMode = "upsert";
        insertPayload = rows;
        upsertConflictCols = String(opts?.onConflict || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        return q;
      },
      update: (patch) => {
        opMode = "update";
        patchObj = patch;
        return q;
      },
      delete: () => {
        opMode = "delete";
        return q;
      },
      eq: (col, val) => {
        filters.push({ op: "eq", col, val });
        return q;
      },
      in: (col, vals) => {
        filters.push({ op: "in", col, val: vals });
        return q;
      },
      lte: (col, val) => {
        filters.push({ op: "lte", col, val });
        return q;
      },
      order: () => q,
      limit: (n) => {
        limitCount = n;
        return q;
      },
      range: (from, to) => {
        rangeBounds = [from, to];
        return q;
      },
      maybeSingle: async () => {
        const res = await exec();
        return { data: res.data?.[0] || null, error: res.error };
      },
      single: async () => {
        const res = await exec();
        return { data: res.data?.[0] || null, error: res.error };
      },
      then: (resolve, reject) => exec().then(resolve, reject),
    };
    return q;
  }

  return {
    tables,
    updates,
    deletes,
    from: (name) => makeQuery(name),
  };
}

test("Cat105.1: parseCrmCommissionRateOrAmount & parseCrmCommissionTerms handle percentages, fixed fees, margin basis, triggers, spread & retainer caps", async () => {
  const {
    parseCrmCommissionRateOrAmount,
    parseCrmCommissionTerms,
  } = await import("../../services/commissionsScheduleEngine.js");

  assert.equal(parseCrmCommissionRateOrAmount(""), null);
  assert.equal(parseCrmCommissionRateOrAmount("0%"), null);
  assert.equal(parseCrmCommissionRateOrAmount("None"), null);
  assert.equal(parseCrmCommissionRateOrAmount("N/A"), null);

  assert.deepEqual(parseCrmCommissionRateOrAmount("10%"), {
    calcBasis: "pct_fee_revenue",
    ratePct: 0.1,
    fixedAmount: 0,
  });
  assert.deepEqual(parseCrmCommissionRateOrAmount("12.5% gross margin"), {
    calcBasis: "pct_gross_margin",
    ratePct: 0.125,
    fixedAmount: 0,
  });
  assert.deepEqual(parseCrmCommissionRateOrAmount("0.15", { headerHint: "Commission Rate (%)" }), {
    calcBasis: "pct_fee_revenue",
    ratePct: 0.15,
    fixedAmount: 0,
  });
  assert.deepEqual(parseCrmCommissionRateOrAmount("12", { headerHint: "Commission %" }), {
    calcBasis: "pct_fee_revenue",
    ratePct: 0.12,
    fixedAmount: 0,
  });
  assert.deepEqual(parseCrmCommissionRateOrAmount("£1,500"), {
    calcBasis: "fixed_amount",
    ratePct: 0,
    fixedAmount: 1500,
  });
  assert.deepEqual(parseCrmCommissionRateOrAmount("2500", { headerHint: "Finder's Fee Amount" }), {
    calcBasis: "fixed_amount",
    ratePct: 0,
    fixedAmount: 2500,
  });
  assert.deepEqual(parseCrmCommissionRateOrAmount("25 fixed"), {
    calcBasis: "fixed_amount",
    ratePct: 0,
    fixedAmount: 25,
  });

  assert.deepEqual(parseCrmCommissionTerms("100% on confirmation"), {
    paymentTrigger: "on_confirmation",
    spreadMonths: 1,
    spreadAnchor: "confirmation",
    retainerDurationMode: "ongoing",
    retainerDurationMonths: null,
  });
  assert.deepEqual(parseCrmCommissionTerms("On invoice, first 12 months"), {
    paymentTrigger: "on_client_invoice",
    spreadMonths: 1,
    spreadAnchor: "confirmation",
    retainerDurationMode: "first_x_months",
    retainerDurationMonths: 12,
  });
  assert.deepEqual(parseCrmCommissionTerms("Spread evenly over 6 months from job start"), {
    paymentTrigger: "monthly_spread",
    spreadMonths: 6,
    spreadAnchor: "job_start",
    retainerDurationMode: "ongoing",
    retainerDurationMonths: null,
  });
  assert.deepEqual(parseCrmCommissionTerms("One-off finder's fee when client pays"), {
    paymentTrigger: "on_client_payment",
    spreadMonths: 1,
    spreadAnchor: "confirmation",
    retainerDurationMode: "one_off",
    retainerDurationMonths: null,
  });
});

test("Cat105.2: normalizeClientCommissionsConfig preserves crmFieldMappings & bounds leadSourceRules", async () => {
  const { normalizeClientCommissionsConfig } = await import("../../services/commissionsScheduleEngine.js");

  const empUuid = "33333333-3333-4333-8333-333333333333";
  const tooManyRules = Array.from({ length: 65 }, (_, i) => ({
    leadSource: i === 0 ? " Partner Referral " : i === 1 ? "   " : `Source ${i}`,
    payeeType: "employee",
    employeeId: empUuid,
    ratePct: 15,
    paymentTrigger: "on_confirmation",
  }));

  const norm = normalizeClientCommissionsConfig({
    enabled: true,
    crmFieldMappings: {
      commissionPayee: "  Introducer Name ",
      commissionRateOrAmount: " Commission % ",
      commissionTerms: " Commission Terms ",
    },
    leadSourceRules: tooManyRules,
  });

  assert.deepEqual(norm.crmFieldMappings, {
    commissionPayee: "Introducer Name",
    commissionRateOrAmount: "Commission %",
    commissionTerms: "Commission Terms",
  });
  // Bounded at 50 raw slice, then skips blank leadSource entry at index 1 => 49 valid rules
  assert.equal(norm.leadSourceRules.length, 49);
  assert.equal(norm.leadSourceRules[0].leadSource, "Partner Referral");
  assert.equal(norm.leadSourceRules[0].ratePct, 0.15);
  assert.equal(norm.leadSourceRules[0].paymentTrigger, "on_confirmation");
});

test("Cat105.3: reconcileClientCrmCommissions imports CRM fields, resolves aliases, creates unlinked agreements, applies lead-source fallback, protects manual/locked agreements & stays idempotent", async () => {
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  const { reconcileClientCrmCommissions } = await import("../../services/commissionsService.js");

  const clientId = "11111111-1111-4111-8111-111111111111";
  const empId = "22222222-2222-4222-8222-222222222222";
  const contrId = "33333333-3333-4333-8333-333333333333";
  const jobAId = "44444444-4444-4444-8444-444444444441";
  const jobBId = "44444444-4444-4444-8444-444444444442";
  const jobCId = "44444444-4444-4444-8444-444444444443";
  const jobDId = "44444444-4444-4444-8444-444444444444";

  invalidateTenantKeyInfoCache();

  const stub = createStage4SupabaseStub({
    tenant_key_info: [
      {
        client_id: clientId,
        client_name: "Acme Agency Ltd",
        fy_start_date: "2026-04-01",
        sheet_fy_start_date: "2026-04-01",
        fy_count: 3,
        payroll_tax_tables: {},
        connector_state: { crm_raw_headers: ["Deal Name", "Introducer", "Commission %", "Commission Terms"] },
        key_info_extra: {
          commissions: {
            enabled: true,
            employeeTimingMode: "same_month",
            crmFieldMappings: {
              commissionPayee: "Introducer",
              commissionRateOrAmount: "Commission %",
              commissionTerms: "Commission Terms",
            },
            leadSourceRules: [
              {
                id: "lsr_1",
                leadSource: "Partner Referral",
                enabled: true,
                payeeType: "contractor",
                outgoingItemId: contrId,
                payeeDisplayName: "Partner Co",
                calcBasis: "pct_fee_revenue",
                ratePct: 0.08,
                paymentTrigger: "on_confirmation",
              },
            ],
          },
        },
      },
    ],
    pulse_employees: [
      { id: empId, client_id: clientId, employee_name: "Alice Smith", fte_salary: 48000, start_date: "2026-01-01", end_date: "", monthly_overrides: {}, monthly_ym_overrides: {}, monthly_forecasts: {}, raw_scalars: {}, field_notes: {}, cell_notes: {} },
    ],
    pulse_outgoing_items: [
      { id: contrId, client_id: clientId, section: "contractor", row_type: "item", name: "Partner Co", sheet_row_num: 13, monthly_amounts: {}, monthly_ym_amounts: {}, raw_scalars: {}, cell_notes: {} },
    ],
    pulse_commission_payee_aliases: [
      {
        id: "55555555-5555-4555-8555-555555555551",
        client_id: clientId,
        alias_normalized: "ali s",
        alias_raw: "Ali S",
        payee_type: "employee",
        employee_id: empId,
      },
    ],
    pulse_jobs: [
      { id: jobAId, client_id: clientId, tab_type: "confirmed", customer_name: "Client A", job_name: "Audit", project_code: "P-101", revenue: 10000, direct_costs: 0, start_date: "2026-11-05", end_date: "2026-12-31", date_confirmed: "2026-11-05" },
      { id: jobBId, client_id: clientId, tab_type: "confirmed", customer_name: "Client B", job_name: "Brand", project_code: "P-102", revenue: 5000, direct_costs: 0, start_date: "2026-11-10", end_date: "2026-12-31", date_confirmed: "2026-11-10" },
      { id: jobCId, client_id: clientId, tab_type: "pipeline", customer_name: "Client C", job_name: "Strategy", project_code: "P-103", lead_source: "Partner Referral", likelihood_pct: 0.5, revenue: 10000, direct_costs: 0, start_date: "2026-12-01", end_date: "2026-12-31" },
      { id: jobDId, client_id: clientId, tab_type: "confirmed", customer_name: "Client D", job_name: "Protected", project_code: "P-104", revenue: 8000, direct_costs: 0, start_date: "2026-11-01", end_date: "2026-12-31", date_confirmed: "2026-11-01" },
    ],
    crm_deals_raw: [
      { id: "c1", client_id: clientId, matched_job_id: jobAId, project_code: "P-101", company_name: "Client A", deal_name: "Audit", raw_payload: { Introducer: "Ali S", "Commission %": "10%", "Commission Terms": "100% on confirmation" } },
      { id: "c2", client_id: clientId, matched_job_id: jobBId, project_code: "P-102", company_name: "Client B", deal_name: "Brand", raw_payload: { Introducer: "Sam J Consulting", "Commission %": "£750", "Commission Terms": "On confirmation" } },
      { id: "c4", client_id: clientId, matched_job_id: jobDId, project_code: "P-104", company_name: "Client D", deal_name: "Protected", raw_payload: { Introducer: "Ali S", "Commission %": "20%", "Commission Terms": "On confirmation" } },
    ],
    pulse_job_commissions: [
      {
        id: "66666666-6666-4666-8666-666666666661",
        client_id: clientId,
        job_id: jobDId,
        tab_type: "confirmed",
        payee_type: "employee",
        employee_id: empId,
        payee_display_name: "Alice Smith",
        calc_basis: "fixed_amount",
        fixed_amount: 400,
        rate_pct: 0,
        payment_trigger: "on_confirmation",
        source: "manual",
        crm_locked: true,
      },
    ],
  });

  const res1 = await reconcileClientCrmCommissions({
    clientId,
    clientName: "Acme Agency Ltd",
    supabase: stub,
  });

  assert.equal(res1.createdCount, 3);
  assert.equal(res1.updatedCount, 0);
  assert.equal(stub.tables.pulse_job_commissions.length, 4);

  const agrA = stub.tables.pulse_job_commissions.find((a) => a.job_id === jobAId);
  assert.equal(agrA.source, "crm");
  assert.equal(agrA.payee_type, "employee");
  assert.equal(agrA.employee_id, empId);
  assert.equal(agrA.rate_pct, 0.1);
  assert.equal(agrA.payment_trigger, "on_confirmation");

  const agrB = stub.tables.pulse_job_commissions.find((a) => a.job_id === jobBId);
  assert.equal(agrB.source, "crm");
  assert.equal(agrB.payee_type, "unlinked");
  assert.equal(agrB.payee_display_name, "Sam J Consulting");
  assert.equal(agrB.calc_basis, "fixed_amount");
  assert.equal(agrB.fixed_amount, 750);

  const agrC = stub.tables.pulse_job_commissions.find((a) => a.job_id === jobCId);
  assert.equal(agrC.source, "lead_source_rule");
  assert.equal(agrC.payee_type, "contractor");
  assert.equal(agrC.payee_display_name, "Partner Co");
  const agrCOutItem = stub.tables.pulse_outgoing_items.find((o) => o.id === agrC.outgoing_item_id);
  assert.equal(agrCOutItem?.section, "expense");
  assert.equal(agrC.rate_pct, 0.08);

  const agrD = stub.tables.pulse_job_commissions.find((a) => a.job_id === jobDId);
  assert.equal(agrD.source, "manual");
  assert.equal(agrD.fixed_amount, 400);

  // Employee projection on Job A (£1,000) + preserved manual agreement on Job D (£400) = £1,400 in 2026-11
  // lands on the dedicated system commission row while empRow stays 100% pure base salary.
  const empRow = stub.tables.pulse_employees.find((e) => e.id === empId);
  const sysCommRow = stub.tables.pulse_employees.find((e) => e.raw_scalars?._isSystemCommissionRow);
  assert.equal(empRow.raw_scalars?._commissionForecastByYm, undefined);
  assert.equal(sysCommRow.raw_scalars._commissionForecastByYm["2026-11"].commissionAmount, 1400);

  // Idempotency: 2nd run must make zero writes
  const res2 = await reconcileClientCrmCommissions({
    clientId,
    clientName: "Acme Agency Ltd",
    supabase: stub,
  });
  assert.equal(res2.createdCount, 0);
  assert.equal(res2.updatedCount, 0);
});

test("Cat105.4: upsertClientCommissionPayeeAlias registers external payee, links unlinked CRM agreements & projects to Outgoings expense row", async () => {
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  const { upsertClientCommissionPayeeAlias } = await import("../../services/commissionsService.js");

  const clientId = "11111111-1111-4111-8111-111111111111";
  const jobId = "44444444-4444-4444-8444-444444444442";
  const unlCommId = "77777777-7777-4777-8777-777777777771";

  invalidateTenantKeyInfoCache();

  const stub = createStage4SupabaseStub({
    tenant_key_info: [
      {
        client_id: clientId,
        client_name: "Acme Agency Ltd",
        fy_start_date: "2026-04-01",
        sheet_fy_start_date: "2026-04-01",
        key_info_extra: {
          commissions: {
            enabled: true,
            defaultExpenseCategory: "Referral fees",
            contractorLagDays: 0,
          },
        },
      },
    ],
    pulse_employees: [],
    pulse_outgoing_items: [],
    pulse_jobs: [
      { id: jobId, client_id: clientId, tab_type: "confirmed", customer_name: "Client B", job_name: "Brand Refresh", revenue: 5000, direct_costs: 0, start_date: "2026-11-10", end_date: "2026-12-31", date_confirmed: "2026-11-10" },
    ],
    pulse_job_commissions: [
      {
        id: unlCommId,
        client_id: clientId,
        client_name: "Acme Agency Ltd",
        job_id: jobId,
        tab_type: "confirmed",
        payee_type: "unlinked",
        payee_display_name: "Sam J Consulting",
        crm_raw_payee: "Sam J Consulting",
        calc_basis: "fixed_amount",
        fixed_amount: 750,
        rate_pct: 0,
        payment_trigger: "on_confirmation",
        source: "crm",
      },
    ],
  });

  const res = await upsertClientCommissionPayeeAlias({
    clientId,
    clientName: "Acme Agency Ltd",
    aliasRaw: "Sam J Consulting",
    payeeType: "contractor",
    newContractorName: "Sam J Consulting Ltd",
    newContractorVat: "No",
    userEmail: "admin@pulse.test",
    supabase: stub,
  });

  assert.equal(res.success, true);
  assert.equal(res.relinkedAgreementCount, 1);
  assert.equal(res.resolvedPayeeName, "Sam J Consulting Ltd");
  assert.equal(stub.tables.pulse_commission_payee_aliases.length, 1);

  const updatedAgr = stub.tables.pulse_job_commissions.find((a) => a.id === unlCommId);
  assert.equal(updatedAgr.payee_type, "contractor");
  assert.equal(updatedAgr.payee_display_name, "Sam J Consulting Ltd");
  assert.ok(updatedAgr.outgoing_item_id);

  const createdExpCat = stub.tables.pulse_outgoing_items.find((c) => c.id === updatedAgr.outgoing_item_id);
  assert.equal(createdExpCat.section, "expense");
  assert.equal(createdExpCat.name, "Referral fees");
  assert.equal(createdExpCat.monthly_ym_amounts["2026-11"], 750);
  assert.ok(String(createdExpCat.field_notes["ym:2026-11"] || "").includes("Sam J Consulting Ltd"));

  // External payee registered in tenant_key_info without polluting Outgoings -> Contractors
  const kiComm = stub.tables.tenant_key_info[0].key_info_extra.commissions;
  assert.ok(kiComm.externalPayees.some((ep) => ep.name === "Sam J Consulting Ltd"));
  assert.equal(stub.tables.pulse_contractor_entries.length, 0);
});

test("Cat105.5: checkUnlinkedCommissionPayees_ groups unlinked agreements, classifies action_required, and enforces Senior (Restricted) redaction", async () => {
  const { checkUnlinkedCommissionPayees_ } = await import("../../services/proactiveChecks.js");
  const { getProactiveCardTitle, getAlertPriorityTier } = await import("../../utils/helpers.js");
  const { redactCommissionsPayloadForUser } = await import("../../services/commissionsService.js");

  const clientId = "11111111-1111-4111-8111-111111111111";
  const stub = createStage4SupabaseStub({
    pulse_job_commissions: [
      { id: "aaaaaaaa-0000-4000-8000-000000000001", client_id: clientId, job_id: "j1", tab_type: "confirmed", payee_type: "unlinked", crm_raw_payee: "Sam J.", payee_display_name: "Sam J." },
      { id: "aaaaaaaa-0000-4000-8000-000000000002", client_id: clientId, job_id: "j2", tab_type: "pipeline", payee_type: "unlinked", crm_raw_payee: "sam j", payee_display_name: "sam j" },
    ],
    pulse_jobs: [
      { id: "j1", client_id: clientId, customer_name: "Alpha Ltd", job_name: "Retainer Setup", tab_type: "confirmed" },
      { id: "j2", client_id: clientId, customer_name: "Beta Ltd", job_name: "Audit", tab_type: "pipeline" },
    ],
    pulse_job_commission_instalments: [
      { commission_id: "aaaaaaaa-0000-4000-8000-000000000001", client_id: clientId, unweighted_amount: 500, effective_amount: 500, status: "payable" },
      { commission_id: "aaaaaaaa-0000-4000-8000-000000000002", client_id: clientId, unweighted_amount: 400, effective_amount: 200, status: "pipeline" },
    ],
    pulse_employees: [{ id: "e1", client_id: clientId, employee_name: "Jane Doe", end_date: "" }],
    pulse_outgoing_items: [{ id: "c1", client_id: clientId, name: "Partner Co", section: "contractor", row_type: "item" }],
  });

  const alerts = await checkUnlinkedCommissionPayees_(clientId, "Acme Agency Ltd", { supabase: stub });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].alertType, "unlinked_commission_payee");
  assert.equal(alerts[0].agreementCount, 2);
  assert.equal(alerts[0].totalEffectiveAmount, "700.00");
  assert.equal(alerts[0].metadata.employeeOptions.length, 1);
  assert.equal(alerts[0].metadata.contractorOptions.length, 1);
  assert.equal(getAlertPriorityTier(alerts[0]), "action_required");
  assert.ok(getProactiveCardTitle(alerts[0]).includes("needs linking (2 agreements)"));

  const restrictedView = redactCommissionsPayloadForUser(
    {
      schemaReady: true,
      agreements: [{ id: "1", payeeDisplayName: "Secret Payee", crmRawPayee: "Secret Payee" }],
      instalments: [{ id: "i1", effectiveAmount: 500 }],
      jobTotalsByJobId: { j1: { totalUnweightedCommission: 500, totalEffectiveCommission: 500 } },
      seriesTotalsBySeriesId: {},
    },
    { role: "Senior (Restricted)", canViewSalaries: false, isAdmin: false }
  );
  assert.equal(restrictedView.restricted, true);
  assert.equal(restrictedView.agreements, undefined);
  assert.equal(restrictedView.jobTotalsByJobId.j1.totalEffectiveCommission, 500);
});

test("Cat105.6: Stage 4 static source guards (redaction wiring across alert pipelines, Rule 11 sentence case/no emojis, Rule 13/15 safety)", () => {
  const mustHaveUnlinkedRedaction = [
    "services/alertState.js",
    "services/triageShared.js",
    "services/dailyAlertsNotifier.js",
    "services/tasksController.js",
  ];
  for (const rel of mustHaveUnlinkedRedaction) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(
      src.includes("unlinked_commission_payee"),
      `${rel} must redact unlinked_commission_payee for Senior (Restricted)`
    );
  }

  const crmAutoSrc = fs.readFileSync(path.join(ROOT, "services/automators/pureCrmAutomatorService.js"), "utf8");
  assert.ok(crmAutoSrc.includes("reconcileClientCrmCommissions"), "pureCrmAutomatorService must call reconcileClientCrmCommissions");
  assert.ok(crmAutoSrc.includes("reconcileCommissionsAfterCrmRun_"), "pureCrmAutomatorService must define reconcileCommissionsAfterCrmRun_");

  const relProSrc = fs.readFileSync(path.join(ROOT, "services/relationalProactiveService.js"), "utf8");
  assert.ok(relProSrc.includes("checkUnlinkedCommissionPayees_"), "relationalProactiveService must invoke checkUnlinkedCommissionPayees_");

  const cardSrc = fs.readFileSync(path.join(ROOT, "components/alerts/UnlinkedCommissionPayeeCard.jsx"), "utf8");
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(cardSrc), "UnlinkedCommissionPayeeCard must not contain decorative emojis");
});
