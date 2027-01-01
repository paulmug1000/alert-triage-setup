import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module, { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(import.meta.url);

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
        if (f.op === "neq" && row?.[f.col] === f.val) return false;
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
      neq: (col, val) => {
        filters.push({ op: "neq", col, val });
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
            pnlRecognitionMode: "payout_month",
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

test("Cat105.6: Stage 4 static source guards (redaction wiring across alert pipelines, Rule 11 sentence case/no emojis, Rule 13/15 safety)", async () => {
  const mustHaveUnlinkedRedaction = [
    "services/alertState.js",
    "services/triageShared.js",
    "services/dailyAlertsNotifier.js",
    "services/tasksController.js",
  ];
  for (const rel of mustHaveUnlinkedRedaction) {
    let src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    if (rel === "services/triageShared.js") {
      src += "\n" + fs.readFileSync(path.join(ROOT, "services/precomputedAlertsBootstrapService.js"), "utf8");
    }
    assert.ok(
      src.includes("unlinked_commission_payee"),
      `${rel} must redact unlinked_commission_payee for Senior (Restricted)`
    );
    assert.ok(
      src.includes("commission_payable_on_payment"),
      `${rel} must redact commission_payable_on_payment for Senior (Restricted)`
    );
  }

  const sweepSrc = readModuleFamilySource(ROOT, "services/triageSweepService.js");
  assert.ok(sweepSrc.includes("checkPayableCommissionsOnClientPayment_"), "triageSweepService must call checkPayableCommissionsOnClientPayment_");
  assert.ok(
    sweepSrc.includes('"commission_payable_on_payment"') || sweepSrc.includes("getStandardProactiveSweepTypes()"),
    "triageSweepService must include commission_payable_on_payment via proactiveTypes or getStandardProactiveSweepTypes()"
  );
  const { getStandardProactiveSweepTypes } = await import("../../services/triageFlagSweepRunnerService.js");
  assert.ok(
    getStandardProactiveSweepTypes().includes("commission_payable_on_payment"),
    "getStandardProactiveSweepTypes() must include commission_payable_on_payment"
  );

  const crmAutoSrc = fs.readFileSync(path.join(ROOT, "services/automators/pureCrmAutomatorService.js"), "utf8");
  assert.ok(crmAutoSrc.includes("reconcileClientCrmCommissions"), "pureCrmAutomatorService must call reconcileClientCrmCommissions");
  assert.ok(crmAutoSrc.includes("reconcileCommissionsAfterCrmRun_"), "pureCrmAutomatorService must define reconcileCommissionsAfterCrmRun_");

  const relProSrc = fs.readFileSync(path.join(ROOT, "services/relationalProactiveService.js"), "utf8");
  assert.ok(relProSrc.includes("checkUnlinkedCommissionPayees_"), "relationalProactiveService must invoke checkUnlinkedCommissionPayees_");
  assert.ok(relProSrc.includes("checkPayableCommissionsOnClientPayment_"), "relationalProactiveService must invoke checkPayableCommissionsOnClientPayment_");

  const cardSrc = fs.readFileSync(path.join(ROOT, "components/alerts/UnlinkedCommissionPayeeCard.jsx"), "utf8");
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(cardSrc), "UnlinkedCommissionPayeeCard must not contain decorative emojis");

  const payableCardSrc = fs.readFileSync(path.join(ROOT, "components/alerts/PayableCommissionAlertCard.jsx"), "utf8");
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(payableCardSrc), "PayableCommissionAlertCard must not contain decorative emojis");

  const settingsViewSrc = readModuleFamilySource(ROOT, "components/ClientSettingsView.jsx");
  assert.ok(settingsViewSrc.includes("CRM_COMMISSION_FIELDS"), "ClientSettingsView must define CRM_COMMISSION_FIELDS in the main CRM table");
  assert.ok(settingsViewSrc.includes("const totalPreviewCols = activeCrmPulseFields.length + CRM_COMMISSION_FIELDS.length;"), "ClientSettingsView must compute totalPreviewCols dynamically for Wave 10 + commission columns");
  assert.ok(settingsViewSrc.includes("colSpan={totalPreviewCols}"), "ClientSettingsView must render colSpan={totalPreviewCols} for the dynamic CRM preview columns");
  assert.ok(!settingsViewSrc.includes("Optional commission field mappings"), "ClientSettingsView must not render a separate Optional commission field mappings section");
});

test("Cat105.7: checkPayableCommissionsOnClientPayment_ raises alerts for unpaid payable on_client_payment slices and PayableCommissionAlertCard renders via SSR", async () => {
  const { checkPayableCommissionsOnClientPayment_ } = await import("../../services/proactiveChecks.js");
  const { getProactiveCardTitle, getAlertPriorityTier } = await import("../../utils/helpers.js");

  const clientId = "11111111-1111-4111-8111-111111111111";
  const stub = createStage4SupabaseStub({
    pulse_job_commissions: [
      {
        id: "comm-payable-1",
        client_id: clientId,
        job_id: "job-1",
        tab_type: "confirmed",
        payee_type: "contractor",
        outgoing_item_id: "out-exp-1",
        payee_display_name: "MNC",
        calc_basis: "pct_fee_revenue",
        rate_pct: 0.1,
        fixed_amount: 0,
        payment_trigger: "on_client_payment",
      },
      {
        id: "comm-on-conf-skip",
        client_id: clientId,
        job_id: "job-1",
        tab_type: "confirmed",
        payee_type: "contractor",
        outgoing_item_id: "out-exp-1",
        payee_display_name: "Michael Wilson",
        calc_basis: "fixed_amount",
        rate_pct: 0,
        fixed_amount: 1000,
        payment_trigger: "on_confirmation",
      },
      {
        id: "comm-pipeline-skip",
        client_id: clientId,
        job_id: "job-pipe",
        tab_type: "pipeline",
        payee_type: "contractor",
        outgoing_item_id: "out-exp-1",
        payee_display_name: "Pipeline Co",
        calc_basis: "pct_fee_revenue",
        rate_pct: 0.1,
        fixed_amount: 0,
        payment_trigger: "on_client_payment",
      },
      {
        id: "comm-unlinked-skip",
        client_id: clientId,
        job_id: "job-1",
        tab_type: "confirmed",
        payee_type: "unlinked",
        outgoing_item_id: null,
        payee_display_name: "Unknown",
        calc_basis: "pct_fee_revenue",
        rate_pct: 0.1,
        fixed_amount: 0,
        payment_trigger: "on_client_payment",
      },
    ],
    pulse_job_commission_instalments: [
      {
        id: "inst-payable-ok",
        client_id: clientId,
        commission_id: "comm-payable-1",
        job_id: "job-1",
        job_invoice_id: "inv-paid-1",
        accounting_direct_cost_id: null,
        instalment_index: 0,
        status: "payable",
        trigger_date: "2026-12-10",
        scheduled_ym: "2027-01",
        unweighted_amount: 393.75,
        effective_amount: 393.75,
        override_ym: "",
        external_bill_id: "",
        description: "Client — Job (Inv INV-1647)",
      },
      {
        id: "inst-scheduled-skip",
        client_id: clientId,
        commission_id: "comm-payable-1",
        job_id: "job-1",
        job_invoice_id: "inv-unpaid-2",
        accounting_direct_cost_id: null,
        instalment_index: 1,
        status: "scheduled",
        trigger_date: "2027-02-01",
        scheduled_ym: "2027-03",
        unweighted_amount: 200,
        effective_amount: 200,
        override_ym: "",
        external_bill_id: "",
        description: "Client — Job (Inv INV-1648)",
      },
      {
        id: "inst-billed-skip",
        client_id: clientId,
        commission_id: "comm-payable-1",
        job_id: "job-1",
        job_invoice_id: "inv-paid-1",
        accounting_direct_cost_id: null,
        instalment_index: 2,
        status: "payable",
        trigger_date: "2026-12-10",
        scheduled_ym: "2027-01",
        unweighted_amount: 100,
        effective_amount: 100,
        override_ym: "",
        external_bill_id: "BILL-123",
        description: "Already matched in Xero",
      },
      {
        id: "inst-adc-skip",
        client_id: clientId,
        commission_id: "comm-payable-1",
        job_id: "job-1",
        job_invoice_id: "inv-paid-1",
        accounting_direct_cost_id: "adc-999",
        instalment_index: 3,
        status: "payable",
        trigger_date: "2026-12-10",
        scheduled_ym: "2027-01",
        unweighted_amount: 50,
        effective_amount: 50,
        override_ym: "",
        external_bill_id: "",
        description: "Already linked to accounting direct cost",
      },
      {
        id: "inst-on-conf-skip",
        client_id: clientId,
        commission_id: "comm-on-conf-skip",
        job_id: "job-1",
        job_invoice_id: null,
        accounting_direct_cost_id: null,
        instalment_index: 0,
        status: "payable",
        trigger_date: "2026-12-01",
        scheduled_ym: "2027-01",
        unweighted_amount: 1000,
        effective_amount: 1000,
        override_ym: "",
        external_bill_id: "",
        description: "On confirmation trigger",
      },
    ],
    pulse_jobs: [
      {
        id: "job-1",
        client_id: clientId,
        customer_name: "Acme Client",
        job_name: "Brand Campaign",
        project_code: "AC-101",
        tab_type: "confirmed",
      },
      {
        id: "job-pipe",
        client_id: clientId,
        customer_name: "Prospect Client",
        job_name: "Pipeline Pitch",
        project_code: "PP-001",
        tab_type: "pipeline",
      },
    ],
    pulse_job_invoices: [
      {
        id: "inv-paid-1",
        client_id: clientId,
        job_id: "job-1",
        amount: 3937.5,
        of_which_recharged: 0,
        invoice_ref: "INV-1647",
        send_date: "2026-11-20",
        status: "Paid",
      },
    ],
    pulse_outgoing_items: [
      {
        id: "out-exp-1",
        client_id: clientId,
        name: "Referral fees",
        section: "expense",
        row_type: "item",
        vat_applicable: "No",
      },
    ],
    tenant_key_info: [
      {
        client_id: clientId,
        key_info_extra: {
          commissions: {
            externalPayees: [{ name: "MNC", defaultCostType: "delivery", vatApplicable: "Yes" }],
          },
        },
      },
    ],
  });

  const alerts = await checkPayableCommissionsOnClientPayment_(clientId, "Eleven", { supabase: stub });
  assert.equal(alerts.length, 1);
  const a = alerts[0];
  assert.equal(a.alertType, "commission_payable_on_payment");
  assert.equal(a.payeeName, "MNC");
  assert.equal(a.expenseCategoryName, "Referral fees");
  assert.equal(a.vatApplicable, "Yes");
  assert.equal(a.commissionAmount, "393.75");
  assert.equal(a.clientInvoiceRef, "INV-1647");
  assert.equal(a.endClientName, "Acme Client");
  assert.equal(a.jobName, "Brand Campaign");
  assert.equal(a.paidDate, "2026-12-10");
  assert.equal(a.scheduledYm, "2027-01");
  assert.equal(a.alertKey, "commission_payable_on_payment|Eleven|comm-payable-1|inv_inv-paid-1|39375");
  assert.equal(a.revenue, undefined);
  assert.equal(a.totalInvoiced, undefined);
  assert.equal(a.directCosts, undefined);
  assert.equal(a.totalExpenses, undefined);
  assert.equal(getAlertPriorityTier(a), "action_required");
  assert.equal(getProactiveCardTitle(a), "Commission payable to MNC — £393.75 (invoice #INV-1647 paid)");

  // Repeating sweep with identical amount yields identical alertKey
  const alertsRepeat = await checkPayableCommissionsOnClientPayment_(clientId, "Eleven", { supabase: stub });
  assert.equal(alertsRepeat[0].alertKey, a.alertKey);

  // Increasing payable amount (e.g. part-paid -> full paid) yields a new alertKey
  stub.tables.pulse_job_commission_instalments[0].effective_amount = 500;
  const alertsUpdated = await checkPayableCommissionsOnClientPayment_(clientId, "Eleven", { supabase: stub });
  assert.notEqual(alertsUpdated[0].alertKey, a.alertKey);
  assert.ok(alertsUpdated[0].alertKey.endsWith("|50000"));

  // SSR render verification for PayableCommissionAlertCard (editable vs read-only)
  const origJsx = require.extensions[".jsx"];
  const loaded = [];
  require.extensions[".jsx"] = function (mod, filename) {
    loaded.push(filename);
    const source = fs.readFileSync(filename, "utf8");
    const transpiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.React,
        esModuleInterop: true,
      },
      fileName: filename,
    });
    return mod._compile(transpiled.outputText, filename);
  };
  try {
    const React = require("react");
    const ReactDOMServer = require("react-dom/server");
    const PayableCommissionAlertCard = require(path.join(
      ROOT,
      "components/alerts/PayableCommissionAlertCard.jsx"
    )).default;

    const editableHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(PayableCommissionAlertCard, {
        alert: a,
        user: { role: "Admin", isAdmin: true, isReadOnly: false },
        clientId,
        clientName: "Eleven",
        onResolved: () => {},
        onOpenCommissions: () => {},
      })
    );
    assert.ok(editableHtml.includes("Mark client informed"));
    assert.ok(editableHtml.includes("Copy client summary"));
    assert.ok(editableHtml.includes("Open commissions"));
    assert.ok(editableHtml.includes("MNC"));
    assert.ok(editableHtml.includes("INV-1647"));
    assert.ok(editableHtml.includes("+ VAT"));
    assert.ok(!/spreadsheet|google sheet|cell|master sheet|client sheet/i.test(editableHtml));

    const readOnlyHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(PayableCommissionAlertCard, {
        alert: a,
        user: { role: "Standard", isAdmin: false, isReadOnly: true },
        clientId,
        clientName: "Eleven",
      })
    );
    assert.ok(readOnlyHtml.includes("disabled"));
  } finally {
    if (origJsx) require.extensions[".jsx"] = origJsx;
    else delete require.extensions[".jsx"];
    for (const f of loaded) delete require.cache[f];
    Module._initPaths();
  }
});

test("Cat105.8: per-client default commission terms fallback (config bounds, partial/blank CRM terms merge, retainer series reconcile & UI guards)", async () => {
  const { normalizeClientCommissionsConfig, parseCrmCommissionTerms } = await import(
    "../../services/commissionsScheduleEngine.js"
  );
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  const { reconcileClientCrmCommissions } = await import("../../services/commissionsService.js");

  // 1. Default normalization bounds and legacy compatibility
  const legacyDefault = normalizeClientCommissionsConfig({ enabled: true });
  assert.equal(legacyDefault.defaultPaymentTrigger, "on_client_payment");
  assert.equal(legacyDefault.defaultSpreadMonths, 3);
  assert.equal(legacyDefault.defaultSpreadAnchor, "confirmation");
  assert.equal(legacyDefault.defaultRetainerDurationMode, "ongoing");
  assert.equal(legacyDefault.defaultRetainerDurationMonths, 12);

  const bounded = normalizeClientCommissionsConfig({
    defaultPaymentTrigger: "monthly_spread",
    defaultSpreadMonths: 999,
    defaultSpreadAnchor: "first_invoice",
    defaultRetainerDurationMode: "first_x_months",
    defaultRetainerDurationMonths: 240,
  });
  assert.equal(bounded.defaultPaymentTrigger, "monthly_spread");
  assert.equal(bounded.defaultSpreadMonths, 120);
  assert.equal(bounded.defaultSpreadAnchor, "first_invoice");
  assert.equal(bounded.defaultRetainerDurationMode, "first_x_months");
  assert.equal(bounded.defaultRetainerDurationMonths, 120);

  // 2. Blank CRM terms apply full client defaults; partial CRM terms merge cleanly; explicit non-spread resets spreadMonths
  const clientDefaults = {
    defaultPaymentTrigger: "monthly_spread",
    defaultSpreadMonths: 4,
    defaultSpreadAnchor: "first_invoice",
    defaultRetainerDurationMode: "first_x_months",
    defaultRetainerDurationMonths: 6,
  };
  assert.deepEqual(parseCrmCommissionTerms("", clientDefaults), {
    paymentTrigger: "monthly_spread",
    spreadMonths: 4,
    spreadAnchor: "first_invoice",
    retainerDurationMode: "first_x_months",
    retainerDurationMonths: 6,
  });
  assert.deepEqual(parseCrmCommissionTerms("On invoice", clientDefaults), {
    paymentTrigger: "on_client_invoice",
    spreadMonths: 1,
    spreadAnchor: "confirmation",
    retainerDurationMode: "first_x_months",
    retainerDurationMonths: 6,
  });
  assert.deepEqual(parseCrmCommissionTerms("First 9 months", clientDefaults), {
    paymentTrigger: "monthly_spread",
    spreadMonths: 4,
    spreadAnchor: "first_invoice",
    retainerDurationMode: "first_x_months",
    retainerDurationMonths: 9,
  });
  assert.deepEqual(parseCrmCommissionTerms("100% on confirmation", clientDefaults), {
    paymentTrigger: "on_confirmation",
    spreadMonths: 1,
    spreadAnchor: "confirmation",
    retainerDurationMode: "first_x_months",
    retainerDurationMonths: 6,
  });

  // 3. End-to-end reconcileClientCrmCommissions applies client default terms when commissionTerms is unmapped
  const clientId = "11111111-1111-4111-8111-111111111112";
  const empId = "22222222-2222-4222-8222-222222222223";
  const seriesId = "77777777-7777-4777-8777-777777777771";
  const retJobId = "44444444-4444-4444-8444-444444444449";

  invalidateTenantKeyInfoCache();
  const stub = createStage4SupabaseStub({
    tenant_key_info: [
      {
        client_id: clientId,
        client_name: "Defaults Test Agency",
        fy_start_date: "2026-04-01",
        sheet_fy_start_date: "2026-04-01",
        fy_count: 3,
        payroll_tax_tables: {},
        connector_state: { crm_raw_headers: ["Deal Name", "Introducer", "Commission %"] },
        key_info_extra: {
          commissions: {
            enabled: true,
            employeeTimingMode: "same_month",
            defaultPaymentTrigger: "on_client_invoice",
            defaultRetainerDurationMode: "first_x_months",
            defaultRetainerDurationMonths: 6,
            crmFieldMappings: {
              commissionPayee: "Introducer",
              commissionRateOrAmount: "Commission %",
              commissionTerms: "",
            },
          },
        },
      },
    ],
    pulse_employees: [
      {
        id: empId,
        client_id: clientId,
        employee_name: "Bob Advisor",
        fte_salary: 50000,
        start_date: "2026-01-01",
        end_date: "",
        monthly_overrides: {},
        monthly_ym_overrides: {},
        monthly_forecasts: {},
        raw_scalars: {},
        field_notes: {},
        cell_notes: {},
      },
    ],
    pulse_retainer_series: [
      {
        id: seriesId,
        client_id: clientId,
        tab_type: "confirmed",
        customer_name: "Retainer Co",
        series_name: "Monthly SEO",
        project_code: "RET-901",
      },
    ],
    pulse_jobs: [
      {
        id: retJobId,
        client_id: clientId,
        tab_type: "confirmed",
        retainer_series_id: seriesId,
        customer_name: "Retainer Co",
        job_name: "Monthly SEO",
        project_code: "RET-901",
        job_type: "Retainer",
        revenue: 3000,
        direct_costs: 0,
        start_date: "2026-11-01",
        end_date: "2027-10-31",
      },
    ],
    crm_deals_raw: [
      {
        id: "crm-ret-1",
        client_id: clientId,
        matched_job_id: retJobId,
        project_code: "RET-901",
        company_name: "Retainer Co",
        deal_name: "Monthly SEO",
        raw_payload: { Introducer: "Bob Advisor", "Commission %": "15%" },
      },
    ],
  });

  const recRes = await reconcileClientCrmCommissions({
    clientId,
    clientName: "Defaults Test Agency",
    supabase: stub,
  });
  assert.equal(recRes.createdCount, 1);
  assert.equal(stub.tables.pulse_job_commissions.length, 1);
  const createdAgr = stub.tables.pulse_job_commissions[0];
  assert.equal(createdAgr.payment_trigger, "on_client_invoice");
  assert.equal(createdAgr.retainer_duration_mode, "first_x_months");
  assert.equal(createdAgr.retainer_duration_months, 6);
  assert.equal(createdAgr.source, "crm");

  // 4. ClientSettingsView UI source guards
  const settingsViewSrc = readModuleFamilySource(ROOT, "components/ClientSettingsView.jsx");
  assert.ok(settingsViewSrc.includes("Default terms (if unmapped / blank):"));
  assert.ok(settingsViewSrc.includes("formatDefaultCommissionTermsPreview"));
});

test("Cat105.9: commission_payable_on_payment View job target & client-scoped Open commissions navigation", async () => {
  const { getAlertJobTarget } = await import("../../utils/helpers.js");
  const clientId = "11111111-1111-4111-8111-111111111199";

  // 1. Project job commission alert resolves View job target with jobUuid + Confirmed tab
  const projectAlert = {
    alertType: "commission_payable_on_payment",
    clientId,
    clientName: "Eleven",
    endClientName: "Acme Client",
    jobName: "Brand Campaign",
    projectCode: "AC-101",
    metadata: {
      clientId,
      jobId: "job-1",
      retainerSeriesId: null,
      endClientName: "Acme Client",
      jobName: "Brand Campaign",
      projectCode: "AC-101",
    },
  };
  const projectTarget = getAlertJobTarget(projectAlert, false, { clientId, clientName: "Eleven" });
  assert.ok(projectTarget, "commission_payable_on_payment should produce a View job target");
  assert.equal(projectTarget.isOutgoings, false);
  assert.equal(projectTarget.tabName, "Confirmed");
  assert.equal(projectTarget.jobUuid, "job-1");
  assert.equal(projectTarget.clientId, clientId);
  assert.equal(projectTarget.clientName, "Eleven");
  assert.equal(projectTarget.endClientName, "Acme Client");
  assert.equal(projectTarget.jobName, "Brand Campaign");
  assert.equal(projectTarget.projectCode, "AC-101");

  // 2. Retainer-series commission alert (jobId: null, retainerSeriesId set) resolves retainerSeriesId
  const retainerAlert = {
    alertType: "commission_payable_on_payment",
    clientId,
    clientName: "Eleven",
    endClientName: "Retainer Co",
    jobName: "Monthly SEO",
    metadata: {
      clientId,
      jobId: null,
      retainerSeriesId: "series-1",
      endClientName: "Retainer Co",
      jobName: "Monthly SEO",
    },
  };
  const retainerTarget = getAlertJobTarget(retainerAlert, false, { clientId, clientName: "Eleven" });
  assert.ok(retainerTarget, "Retainer commission alert should produce a View job target");
  assert.equal(retainerTarget.tabName, "Confirmed");
  assert.equal(retainerTarget.retainerSeriesId, "series-1");
  assert.equal(retainerTarget.jobUuid, undefined);

  // 3. Alert missing all job identifiers returns null
  const emptyTarget = getAlertJobTarget(
    { alertType: "commission_payable_on_payment", clientName: "Eleven", metadata: {} },
    false,
    { clientId, clientName: "Eleven" }
  );
  assert.equal(emptyTarget, null);

  // 4. Source/wiring contracts for PmaJobModalHost, PortalJobsView, triage.jsx, AlertSelectionView, NonAdminAlertListView, CommissionsView
  const pmaHostSrc = fs.readFileSync(path.join(ROOT, "components/jobs/PmaJobModalHost.jsx"), "utf8");
  const portalJobsSrc = readModuleFamilySource(ROOT, "components/portal/PortalJobsView.jsx");
  assert.ok(
    portalJobsSrc.includes("targetSeriesId") && portalJobsSrc.includes("j?.retainerSeriesId === targetSeriesId"),
    "PortalJobsView must match retainerSeriesId for externalOpenJobTarget"
  );
  assert.ok(
    pmaHostSrc.includes('retainerSeriesId: resolvedJobDetailTarget?.retainerSeriesId || ""'),
    "PmaJobModalHost must include retainerSeriesId in targetKey"
  );

  const triageSrc = fs.readFileSync(path.join(ROOT, "pages/triage.jsx"), "utf8");
  assert.ok(
    triageSrc.includes("handleNavCommissionsForClient") &&
      triageSrc.includes("setEditStickyClient(resolved)") &&
      triageSrc.includes('setActiveNav("commissions")'),
    "pages/triage.jsx must define handleNavCommissionsForClient setting editStickyClient and activeNav='commissions'"
  );
  assert.ok(
    triageSrc.includes("onNavCommissions={handleNavCommissionsForClient}"),
    "pages/triage.jsx must pass onNavCommissions={handleNavCommissionsForClient} to AlertSelectionView"
  );

  const alertSelSrc = readModuleFamilySource(ROOT, "components/AlertSelectionView.jsx");
  assert.ok(alertSelSrc.includes("onNavCommissions={onNavCommissions}"), "AlertSelectionView must forward onNavCommissions to NonAdminAlertListView");
  assert.equal(
    (alertSelSrc.match(/onNavCommissions\(targetClient\)/g) || []).length,
    2,
    "AlertSelectionView must call onNavCommissions(targetClient) for both unlinked_commission_payee and commission_payable_on_payment"
  );

  const nonAdminSrc = fs.readFileSync(path.join(ROOT, "components/NonAdminAlertListView.jsx"), "utf8");
  assert.ok(nonAdminSrc.includes("onNavCommissions,"), "NonAdminAlertListView must accept onNavCommissions prop");
  assert.equal(
    (nonAdminSrc.match(/onNavCommissions\(targetClient\)/g) || []).length,
    2,
    "NonAdminAlertListView must call onNavCommissions(targetClient) for both unlinked_commission_payee and commission_payable_on_payment"
  );

  const commViewSrc = fs.readFileSync(path.join(ROOT, "components/CommissionsView.jsx"), "utf8");
  const settingsPanelSrc = fs.readFileSync(path.join(ROOT, "components/commissions/CommissionsSettingsPanel.jsx"), "utf8");
  assert.ok(
    commViewSrc.includes("resolveCommissionsClient") && commViewSrc.includes("userClearedClientRef"),
    "CommissionsView must resolve initialClient by clientId/clientName and guard Back with userClearedClientRef"
  );
  assert.ok(settingsPanelSrc.includes("Default calculation basis"), "CommissionsSettingsPanel must expose client-level Default calculation basis");
});

test("Cat105.10: multi-payee CRM splitting, placeholders, known ampersand company preservation, default rate fallback, and jc_prop_succ_fee_pct > 0 skip", async () => {
  const {
    extractCrmCommissionPayeeNames,
    splitCommissionRateEvenly,
    normalizeClientCommissionsConfig,
    normalizePayeeAliasKey,
  } = await import("../../services/commissionsScheduleEngine.js");
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  const { reconcileClientCrmCommissions } = await import("../../services/commissionsService.js");

  const knownSingleKeys = new Set([
    normalizePayeeAliasKey("N&O"),
    normalizePayeeAliasKey("Noughts & Ones"),
    normalizePayeeAliasKey("Smith & Co Ltd"),
  ]);
  assert.deepEqual(extractCrmCommissionPayeeNames("Patrick + Gareth", { knownSingleKeys }), ["Patrick", "Gareth"]);
  assert.deepEqual(extractCrmCommissionPayeeNames("Charli, Jen + Gareth", { knownSingleKeys }), ["Charli", "Jen", "Gareth"]);
  assert.deepEqual(extractCrmCommissionPayeeNames("Patrick, Gareth and Will", { knownSingleKeys }), ["Patrick", "Gareth", "Will"]);
  assert.deepEqual(extractCrmCommissionPayeeNames("Gareth/Patrick", { knownSingleKeys }), ["Gareth", "Patrick"]);
  assert.deepEqual(extractCrmCommissionPayeeNames("Charli & Patrick", { knownSingleKeys }), ["Charli", "Patrick"]);
  assert.deepEqual(extractCrmCommissionPayeeNames("TBC", { knownSingleKeys }), []);
  assert.deepEqual(extractCrmCommissionPayeeNames("N&O", { knownSingleKeys }), ["N&O"]);
  assert.deepEqual(extractCrmCommissionPayeeNames("Noughts & Ones", { knownSingleKeys }), ["Noughts & Ones"]);
  assert.deepEqual(extractCrmCommissionPayeeNames("Apex & Co Ltd", { knownSingleKeys }), ["Apex & Co Ltd"]);

  const pctTwo = splitCommissionRateEvenly({ calcBasis: "pct_fee_revenue", ratePct: 0.1, fixedAmount: 0 }, 2);
  assert.deepEqual(pctTwo, [
    { calcBasis: "pct_fee_revenue", ratePct: 0.05, fixedAmount: 0 },
    { calcBasis: "pct_fee_revenue", ratePct: 0.05, fixedAmount: 0 },
  ]);
  const pctThree = splitCommissionRateEvenly({ calcBasis: "pct_gross_margin", ratePct: 0.1, fixedAmount: 0 }, 3);
  assert.equal(pctThree.length, 3);
  assert.equal(pctThree[0].ratePct, 0.033333);
  const fixedTwo = splitCommissionRateEvenly({ calcBasis: "fixed_amount", ratePct: 0, fixedAmount: 100.01 }, 2);
  assert.deepEqual(fixedTwo.map((x) => x.fixedAmount), [50.01, 50]);

  const normWithDefaults = normalizeClientCommissionsConfig({
    defaultCalcBasis: "pct_gross_margin",
    defaultRatePct: 10,
  });
  assert.equal(normWithDefaults.defaultCalcBasis, "pct_gross_margin");
  assert.equal(normWithDefaults.defaultRatePct, 0.1);
  assert.equal(normWithDefaults.defaultFixedAmount, 0);

  const clientId = "99999999-9999-4999-8999-999999999911";
  const jobMultiId = "99999999-9999-4999-8999-999999999921";
  const jobTripleId = "99999999-9999-4999-8999-999999999922";
  const jobTbcId = "99999999-9999-4999-8999-999999999923";
  const jobLegacyFeeId = "99999999-9999-4999-8999-999999999924";
  const expRowId = "99999999-9999-4999-8999-999999999931";

  invalidateTenantKeyInfoCache();
  const stub = createStage4SupabaseStub({
    tenant_key_info: [
      {
        client_id: clientId,
        client_name: "Beyond Test",
        fy_start_date: "2026-04-01",
        sheet_fy_start_date: "2026-04-01",
        fy_count: 3,
        job_costing_style: "JobCosting",
        payroll_tax_tables: {},
        connector_state: { crm_raw_headers: ["Client", "BD Leads"] },
        key_info_extra: {
          commissions: {
            enabled: true,
            defaultCalcBasis: "pct_gross_margin",
            defaultRatePct: 0.1,
            defaultPaymentTrigger: "on_client_invoice",
            deliveryExpenseItemId: expRowId,
            crmFieldMappings: {
              commissionPayee: "BD Leads",
              commissionRateOrAmount: "",
              commissionTerms: "",
            },
            externalPayees: [
              { id: "ext1", name: "Tune In Limited", defaultCostType: "delivery", vatApplicable: "Yes" },
              { id: "ext2", name: "Growth Perspective Ltd", defaultCostType: "delivery", vatApplicable: "Yes" },
              { id: "ext3", name: "Jen Co", defaultCostType: "delivery", vatApplicable: "No" },
            ],
          },
        },
      },
    ],
    pulse_outgoing_items: [
      {
        id: expRowId,
        client_id: clientId,
        name: "Successful proposal development fees",
        section: "expense",
        row_type: "item",
        sheet_row_num: 153,
        delivery_pct: 1,
        vat_applicable: "Yes",
      },
    ],
    pulse_commission_payee_aliases: [
      {
        id: "al-p",
        client_id: clientId,
        alias_normalized: "patrick",
        alias_raw: "Patrick",
        payee_type: "contractor",
        employee_id: null,
        outgoing_item_id: expRowId,
      },
      {
        id: "al-g",
        client_id: clientId,
        alias_normalized: "gareth",
        alias_raw: "Gareth",
        payee_type: "contractor",
        employee_id: null,
        outgoing_item_id: expRowId,
      },
      {
        id: "al-j",
        client_id: clientId,
        alias_normalized: "jen",
        alias_raw: "Jen",
        payee_type: "contractor",
        employee_id: null,
        outgoing_item_id: expRowId,
      },
    ],
    pulse_jobs: [
      {
        id: jobMultiId,
        client_id: clientId,
        tab_type: "confirmed",
        customer_name: "Next 15",
        job_name: "Sport Coaching",
        project_code: "P-MULTI",
        revenue: 68000,
        start_date: "2027-01-15",
        end_date: "2027-03-31",
        is_job_costing: true,
        jc_job_revenue: 68000,
        jc_external_costs: 8000,
        jc_prop_succ_fee_pct: 0,
      },
      {
        id: jobTripleId,
        client_id: clientId,
        tab_type: "pipeline",
        customer_name: "UK Agri-tech",
        job_name: "121 Coaching",
        project_code: "P-TRIPLE",
        revenue: 15000,
        start_date: "2027-02-01",
        end_date: "2027-04-30",
        likelihood_pct: 0.5,
        is_job_costing: true,
        jc_job_revenue: 15000,
        jc_external_costs: 0,
        jc_prop_succ_fee_pct: 0,
      },
      {
        id: jobTbcId,
        client_id: clientId,
        tab_type: "pipeline",
        customer_name: "Bare Biology",
        job_name: "Op Model",
        project_code: "P-TBC",
        revenue: 10000,
        likelihood_pct: 0.25,
        is_job_costing: true,
        jc_prop_succ_fee_pct: 0,
      },
      {
        id: jobLegacyFeeId,
        client_id: clientId,
        tab_type: "confirmed",
        customer_name: "Legacy Corp",
        job_name: "Old Job",
        project_code: "P-LEGACY",
        revenue: 25000,
        is_job_costing: true,
        jc_prop_succ_fee_pct: 0.1,
      },
    ],
    crm_deals_raw: [
      {
        id: "crm-1",
        client_id: clientId,
        external_id: "P-MULTI",
        project_code: "P-MULTI",
        company_name: "Next 15",
        deal_name: "Sport Coaching",
        matched_job_id: jobMultiId,
        raw_payload: { "BD Leads": "Patrick + Gareth" },
      },
      {
        id: "crm-2",
        client_id: clientId,
        external_id: "P-TRIPLE",
        project_code: "P-TRIPLE",
        company_name: "UK Agri-tech",
        deal_name: "121 Coaching",
        matched_job_id: jobTripleId,
        raw_payload: { "BD Leads": "Charli, Jen + Gareth" },
      },
      {
        id: "crm-3",
        client_id: clientId,
        external_id: "P-TBC",
        project_code: "P-TBC",
        company_name: "Bare Biology",
        deal_name: "Op Model",
        matched_job_id: jobTbcId,
        raw_payload: { "BD Leads": "TBC" },
      },
      {
        id: "crm-4",
        client_id: clientId,
        external_id: "P-LEGACY",
        project_code: "P-LEGACY",
        company_name: "Legacy Corp",
        deal_name: "Old Job",
        matched_job_id: jobLegacyFeeId,
        raw_payload: { "BD Leads": "Patrick + Gareth" },
      },
    ],
  });

  // Update alias target display names in settings so resolved payees get clean names
  stub.tables.tenant_key_info[0].key_info_extra.commissions.aliasTargetNames = {
    patrick: "Tune In Limited",
    gareth: "Growth Perspective Ltd",
    jen: "Jen Co",
  };

  const r1 = await reconcileClientCrmCommissions({ clientId, clientName: "Beyond Test", supabase: stub });
  assert.equal(r1.createdCount, 5); // 2 for P-MULTI + 3 for P-TRIPLE; P-TBC & P-LEGACY skipped
  assert.equal(stub.tables.pulse_job_commissions.filter((a) => a.job_id === jobTbcId).length, 0);
  assert.equal(stub.tables.pulse_job_commissions.filter((a) => a.job_id === jobLegacyFeeId).length, 0);

  const multiAgrs = stub.tables.pulse_job_commissions.filter((a) => a.job_id === jobMultiId);
  assert.equal(multiAgrs.length, 2);
  assert.deepEqual(multiAgrs.map((a) => a.rate_pct), [0.05, 0.05]);
  assert.equal(multiAgrs[0].calc_basis, "pct_gross_margin");
  assert.equal(multiAgrs[0].payment_trigger, "on_client_invoice");
  assert.equal(multiAgrs[0].payee_display_name, "Tune In Limited");
  assert.equal(multiAgrs[1].payee_display_name, "Growth Perspective Ltd");

  const tripleAgrs = stub.tables.pulse_job_commissions.filter((a) => a.job_id === jobTripleId);
  assert.equal(tripleAgrs.length, 3);
  assert.deepEqual(tripleAgrs.map((a) => a.rate_pct), [0.033333, 0.033333, 0.033333]);
  const charliAgr = tripleAgrs.find((a) => a.crm_raw_payee === "Charli");
  assert.equal(charliAgr?.payee_type, "unlinked");

  // Re-running is 100% idempotent
  const r2 = await reconcileClientCrmCommissions({ clientId, clientName: "Beyond Test", supabase: stub });
  assert.equal(r2.createdCount, 0);
  assert.equal(r2.updatedCount, 0);

  // Editing "Patrick + Gareth" -> "Patrick" updates Patrick to 10% and removes Gareth's stale unlocked row
  stub.tables.crm_deals_raw[0].raw_payload["BD Leads"] = "Patrick";
  const r3 = await reconcileClientCrmCommissions({ clientId, clientName: "Beyond Test", supabase: stub });
  assert.ok(r3.updatedCount >= 2);
  const afterEdit = stub.tables.pulse_job_commissions.filter((a) => a.job_id === jobMultiId);
  assert.equal(afterEdit.length, 1);
  assert.equal(afterEdit[0].payee_display_name, "Tune In Limited");
  assert.equal(afterEdit[0].rate_pct, 0.1);
});

test("Cat105.11: extractDirectCostSupplierPayees & loadClientCommissionsPayload populate discoveredCrmPayees and direct-cost contractors", async () => {
  const { extractDirectCostSupplierPayees } = await import("../../services/commissionsScheduleEngine.js");
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  const { loadClientCommissionsPayload } = await import("../../services/commissionsService.js");

  const extracted = extractDirectCostSupplierPayees([
    {
      supplier_name: "Tune In Limited (Win fees: DC Thomson)",
      vat_amount: 180,
      bill_details: { supplierName: "Tune In Limited" },
    },
    {
      supplier_name: "FutureSmart Media Ltd (Coaching)",
      vat_amount: 0,
      bill_details: null,
    },
    {
      supplier_name: "PLACE-COMM-123",
      vat_amount: 0,
    },
    {
      supplier_name: "Recharged expenses",
      vat_amount: 0,
    },
  ]);
  assert.equal(extracted.length, 2);
  assert.deepEqual(
    extracted.map((e) => ({ name: e.name, vatApplicable: e.vatApplicable, source: e.source })),
    [
      { name: "FutureSmart Media Ltd", vatApplicable: "No", source: "direct_cost" },
      { name: "Tune In Limited", vatApplicable: "Yes", source: "direct_cost" },
    ]
  );

  const clientId = "88888888-8888-4888-8888-888888888811";
  invalidateTenantKeyInfoCache();
  const stub = createStage4SupabaseStub({
    tenant_key_info: [
      {
        client_id: clientId,
        client_name: "BtB Starter",
        fy_start_date: "2026-04-01",
        sheet_fy_start_date: "2026-04-01",
        fy_count: 3,
        job_costing_style: "JobCosting",
        payroll_tax_tables: {},
        connector_state: { crm_raw_headers: ["Client", "BD Leads"] },
        key_info_extra: {
          commissions: {
            enabled: true,
            crmFieldMappings: { commissionPayee: "BD Leads", commissionRateOrAmount: "", commissionTerms: "" },
          },
        },
      },
    ],
    accounting_direct_costs: [
      {
        id: "dc-row-1",
        client_id: clientId,
        supplier_name: "Growth Perspective Ltd (Win fee)",
        vat_amount: 100,
        bill_details: { supplierName: "Growth Perspective Ltd" },
      },
      {
        id: "dc-row-2",
        client_id: clientId,
        supplier_name: "Charli Kumar (Win fee)",
        vat_amount: 0,
        bill_details: { supplierName: "Charli Kumar" },
      },
    ],
    crm_deals_raw: [
      { id: "cd-1", client_id: clientId, raw_payload: { "BD Leads": "Patrick + Gareth" } },
      { id: "cd-2", client_id: clientId, raw_payload: { "BD Leads": "Charli + Patrick" } },
      { id: "cd-3", client_id: clientId, raw_payload: { "BD Leads": "TBC" } },
    ],
    pulse_commission_payee_aliases: [
      {
        id: "al-charli",
        client_id: clientId,
        alias_normalized: "charli",
        alias_raw: "Charli",
        payee_type: "contractor",
        employee_id: null,
        outgoing_item_id: null,
      },
    ],
  });

  const payload = await loadClientCommissionsPayload({ clientId, clientName: "BtB Starter", supabase: stub });
  assert.equal(payload.schemaReady, true);
  assert.deepEqual(
    payload.externalPayees.map((ep) => ({ name: ep.name, vat: ep.vatApplicable, source: ep.source })),
    [
      { name: "Charli Kumar", vat: "No", source: "direct_cost" },
      { name: "Growth Perspective Ltd", vat: "Yes", source: "direct_cost" },
    ]
  );
  assert.equal(payload.discoveredCrmPayees.length, 3);
  assert.deepEqual(
    payload.discoveredCrmPayees.map((p) => ({ name: p.name, dealCount: p.dealCount, status: p.status })),
    [
      { name: "Patrick", dealCount: 2, status: "unmapped" },
      { name: "Gareth", dealCount: 1, status: "unmapped" },
      { name: "Charli", dealCount: 1, status: "aliased" },
    ]
  );
});

test("cat105 JobCosting Pipeline formulas match Confirmed unified breakdown regardless of commissionsEnabled", async () => {
  const { getJobCostingRowFormulasMap } = await import("../../utils/helpers.js");
  const { ensureJobCostingSemanticFormulasLocal_ } = await import("../../services/automators/pureCrmAutomatorService.js");

  const defaultPipe = getJobCostingRowFormulasMap("Pipeline", 10);
  const legacyPipe = getJobCostingRowFormulasMap("Pipeline", 10, { commissionsEnabled: false });
  const commPipe = getJobCostingRowFormulasMap("Pipeline", 10, { commissionsEnabled: true });
  const confMap = getJobCostingRowFormulasMap("Confirmed", 10);

  assert.deepEqual(defaultPipe, confMap);
  assert.deepEqual(legacyPipe, confMap);
  assert.deepEqual(commPipe, confMap);
  assert.equal(defaultPipe[10], "=M10*KeyInfo!$D$13");
  assert.equal(defaultPipe[12], "=AG10/KeyInfo!$D$12");
  assert.equal(defaultPipe[20], undefined);
  assert.equal(defaultPipe[32], undefined);
  assert.equal(defaultPipe[33], '=if(K10+Q10=0,"",K10+Q10)');

  const legacyJob = {
    semantic_formulas: {
      direct_costs:
        '=if(@{job.revenue}="","",((@{job.revenue}/@{keyinfo.standard_charge_out_rate})*@{keyinfo.contractor_day_rate})+(@{job.revenue}*0.1))',
    },
  };
  ensureJobCostingSemanticFormulasLocal_(legacyJob, false, false, { isExistingJob: true, commissionsEnabled: false });
  assert.equal(
    legacyJob.semantic_formulas.direct_costs,
    '=if(@{job.jc_contractor_costs}+@{job.jc_external_costs}=0,"",@{job.jc_contractor_costs}+@{job.jc_external_costs})'
  );
  assert.equal(
    legacyJob.semantic_formulas.jc_contractor_costs,
    "=@{job.jc_equiv_days}*@{keyinfo.contractor_day_rate}"
  );

  // Manual static contractor cost override on existing Pipeline job must NOT be overwritten
  const manualOverrideJob = {
    jc_contractor_costs: 4500,
    semantic_formulas: {
      direct_costs:
        '=if(@{job.revenue}="","",((@{job.revenue}/@{keyinfo.standard_charge_out_rate})*@{keyinfo.contractor_day_rate}))',
    },
  };
  ensureJobCostingSemanticFormulasLocal_(manualOverrideJob, false, false, { isExistingJob: true, commissionsEnabled: true });
  assert.equal(manualOverrideJob.semantic_formulas.jc_contractor_costs, undefined);
  assert.equal(
    manualOverrideJob.semantic_formulas.direct_costs,
    '=if(@{job.jc_contractor_costs}+@{job.jc_external_costs}=0,"",@{job.jc_contractor_costs}+@{job.jc_external_costs})'
  );
});

test("cat105 reconcileClientCrmCommissions skips deals and series stamped with _commissionCrmSkip", async () => {
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  const { reconcileClientCrmCommissions } = await import("../../services/commissionsService.js");

  const clientId = "88888888-8888-4888-8888-888888888822";
  invalidateTenantKeyInfoCache();
  const stub = createStage4SupabaseStub({
    tenant_key_info: [
      {
        client_id: clientId,
        client_name: "BtB Skip Guard Co",
        fy_start_date: "2026-04-01",
        sheet_fy_start_date: "2026-04-01",
        fy_count: 3,
        job_costing_style: "JobCosting",
        payroll_tax_tables: {},
        connector_state: { crm_raw_headers: ["Client", "Deal", "BD Leads"] },
        key_info_extra: {
          commissions: {
            enabled: true,
            defaultRatePct: 0.1,
            defaultCalcBasis: "pct_gross_margin",
            externalPayees: [{ id: "ext-1", name: "Tune In Limited", vatApplicable: "Yes", defaultCostType: "delivery" }],
            crmFieldMappings: { commissionPayee: "BD Leads", commissionRateOrAmount: "", commissionTerms: "" },
          },
        },
      },
    ],
    pulse_retainer_series: [
      {
        id: "ser-skip-1",
        client_id: clientId,
        tab_type: "confirmed",
        customer_name: "Client A",
        series_name: "Skipped Series",
        project_code: "SK-1",
      },
    ],
    pulse_jobs: [
      {
        id: "job-ser-member",
        client_id: clientId,
        tab_type: "confirmed",
        retainer_series_id: "ser-skip-1",
        customer_name: "Client A",
        job_name: "Skipped Series",
        project_code: "SK-1",
        extra_fields: { _commissionCrmSkip: true },
      },
      {
        id: "job-skip-standalone",
        client_id: clientId,
        tab_type: "confirmed",
        retainer_series_id: null,
        customer_name: "Transform UK",
        job_name: "Jane Barrett Coaching (Q2 2026)",
        project_code: "JB-Q2",
        extra_fields: { _commissionCrmSkip: true },
      },
      {
        id: "job-active-crm",
        client_id: clientId,
        tab_type: "pipeline",
        retainer_series_id: null,
        customer_name: "Acme Ltd",
        job_name: "New CRM Deal",
        project_code: "NEW-1",
        likelihood_pct: 0.5,
        extra_fields: {},
      },
    ],
    crm_deals_raw: [
      {
        id: "crm-1",
        client_id: clientId,
        deal_name: "Skipped Series",
        company_name: "Client A",
        project_code: "SK-1",
        matched_job_id: "job-ser-member",
        raw_payload: { "BD Leads": "Gareth" },
      },
      {
        id: "crm-2",
        client_id: clientId,
        deal_name: "Jane Barrett Coaching (Q2 2026)",
        company_name: "Transform UK",
        project_code: "JB-Q2",
        matched_job_id: "job-skip-standalone",
        raw_payload: { "BD Leads": "Gareth" },
      },
      {
        id: "crm-3",
        client_id: clientId,
        deal_name: "New CRM Deal",
        company_name: "Acme Ltd",
        project_code: "NEW-1",
        matched_job_id: "job-active-crm",
        raw_payload: { "BD Leads": "Gareth" },
      },
    ],
    pulse_commission_payee_aliases: [
      {
        id: "al-gareth",
        client_id: clientId,
        alias_normalized: "gareth",
        alias_raw: "Gareth",
        payee_type: "contractor",
        employee_id: null,
        outgoing_item_id: "out-del-1",
      },
    ],
    pulse_outgoing_items: [
      {
        id: "out-del-1",
        client_id: clientId,
        name: "Referral fees",
        section: "expense",
        row_type: "item",
        vat_applicable: "Yes",
        delivery_pct: 1,
      },
    ],
  });

  const res = await reconcileClientCrmCommissions({
    clientId,
    clientName: "BtB Skip Guard Co",
    dryRun: false,
    supabase: stub,
  });
  assert.equal(res.createdCount, 1);
  const { data: createdAgrs } = await stub.from("pulse_job_commissions").select("*").eq("client_id", clientId);
  assert.equal(createdAgrs.length, 1);
  assert.equal(createdAgrs[0].job_id, "job-active-crm");
});

test("cat105 mergePreservedGridExtraFields preserves _commissionCrmSkip across sheet bridge syncs", async () => {
  const { mergePreservedGridExtraFields } = await import("../../services/relationalJobsService.js");
  const merged = mergePreservedGridExtraFields(
    { _commissionCrmSkip: true, _externalLinks: { revenue: { tab: "A" } }, _transient: 123 },
    { "1:0": "Client" }
  );
  assert.equal(merged._commissionCrmSkip, true);
  assert.deepEqual(merged._externalLinks, { revenue: { tab: "A" } });
  assert.equal(merged["1:0"], "Client");
  assert.equal(merged._transient, undefined);
});

test("cat105 syncClientCommissionsBeforeRecalc treats all months <= maxClosedYm as closed actuals", async () => {
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  const { syncClientCommissionsBeforeRecalc } = await import("../../services/commissionsService.js");

  const clientId = "88888888-8888-4888-8888-888888888833";
  const outRowId = "88888888-8888-4888-8888-888888888834";
  const jobId = "88888888-8888-4888-8888-888888888835";
  const commId = "88888888-8888-4888-8888-888888888836";

  invalidateTenantKeyInfoCache();
  const stub = createStage4SupabaseStub({
    tenant_key_info: [
      {
        client_id: clientId,
        client_name: "Closed Horizon Co",
        fy_start_date: "2026-01-01",
        sheet_fy_start_date: "2026-01-01",
        fy_count: 3,
        job_costing_style: "JobCosting",
        payroll_tax_tables: {},
        key_info_extra: {
          commissions: {
            enabled: true,
            defaultExpenseCategory: "Referral fees",
            deliveryExpenseItemId: outRowId,
            contractorLagDays: 0,
          },
        },
      },
    ],
    pulse_vat_period_actuals: [{ client_id: clientId, period_ym: "2026-11", is_reconciled: true }],
    pulse_outgoing_items: [
      {
        id: outRowId,
        client_id: clientId,
        client_name: "Closed Horizon Co",
        section: "expense",
        row_type: "item",
        sheet_row_num: 151,
        sort_order: 151,
        name: "Referral fees",
        delivery_pct: 1,
        vat_applicable: "No",
        monthly_ym_amounts: {
          "2026-06": 500,
          "2026-08": 750,
          "2025-11": 2131.26,
        },
        monthly_amounts: {},
        raw_scalars: {
          _commissionExclusiveRow: true,
          _commissionProjectedByYm: {
            "2026-06": 295,
          },
        },
        field_notes: {
          "ym:2026-06": "[Auto Commission] £295.00 total:\n  - Stale note",
        },
        cell_notes: {},
      },
    ],
    pulse_jobs: [
      {
        id: jobId,
        client_id: clientId,
        tab_type: "confirmed",
        customer_name: "Acme",
        job_name: "Historic Coaching",
        revenue: 10000,
      },
    ],
    pulse_job_commissions: [
      {
        id: commId,
        client_id: clientId,
        client_name: "Closed Horizon Co",
        job_id: jobId,
        tab_type: "confirmed",
        payee_type: "contractor",
        outgoing_item_id: outRowId,
        payee_display_name: "Tune In Limited",
        calc_basis: "fixed_amount",
        rate_pct: 0,
        fixed_amount: 500,
        payment_trigger: "on_client_payment",
        retainer_duration_mode: "ongoing",
      },
    ],
    pulse_job_commission_instalments: [
      {
        id: "inst-hist-paid",
        client_id: clientId,
        commission_id: commId,
        job_id: jobId,
        instalment_index: 0,
        status: "paid",
        trigger_date: "2026-06-15",
        scheduled_ym: "2026-06",
        payment_date: "2026-06-30",
        unweighted_amount: 200,
        likelihood_pct: 1,
        effective_amount: 200,
        is_manual_override: true,
      },
      {
        id: "inst-hist-payable",
        client_id: clientId,
        commission_id: commId,
        job_id: jobId,
        instalment_index: 1,
        status: "payable",
        trigger_date: "2026-08-15",
        scheduled_ym: "2026-08",
        payment_date: "2026-08-30",
        unweighted_amount: 300,
        likelihood_pct: 1,
        effective_amount: 300,
        is_manual_override: true,
      },
    ],
  });

  await syncClientCommissionsBeforeRecalc(stub, clientId, { clientName: "Closed Horizon Co", todayYmd: "2026-10-15" });
  const { data: outRow } = await stub.from("pulse_outgoing_items").select("*").eq("id", outRowId).single();
  // Closed actuals in 2026-06, 2026-08, 2025-11 must NOT be overwritten; stale 2026-06 forecast note/map cleared; unbilled 2026-08 payable carried forward to first open month (2026-12)
  assert.equal(outRow.monthly_ym_amounts["2026-06"], 500);
  assert.equal(outRow.monthly_ym_amounts["2026-08"], 750);
  assert.equal(outRow.monthly_ym_amounts["2025-11"], 2131.26);
  assert.equal(outRow.monthly_ym_amounts["2026-12"], 300);
  assert.equal(outRow.raw_scalars?._commissionProjectedByYm?.["2026-06"], undefined);
  assert.equal(outRow.field_notes?.["ym:2026-06"], undefined);
});

test("cat105 isJobCostingStyle detects pure_entity KeyInfo style without headers and unlocks JC breakdown fields under CRM", async () => {
  const {
    isJobCostingStyle,
    buildJobRowClearAndRestorePlan,
    rewriteRowFormulasToTargetRow,
  } = await import("../../utils/helpers.js");
  const { isCrmJobFieldLocked } = await import("../../utils/crmSyncPermissions.js");

  // pure_entity / Beyond the Blueprint regression: headers are empty []
  assert.equal(isJobCostingStyle({ headers: [], keyInfoD11: "JobCosting" }), true);
  assert.equal(isJobCostingStyle({ headers: [], d11Val: "JobCosting" }), true);
  assert.equal(isJobCostingStyle({ headers: [], keyInfoStyle: "JobCosting" }), true);
  assert.equal(isJobCostingStyle({ headers: [], keyInfoD11: "Standard" }), false);

  // CRM locks must allow editing Job Costing breakdown fields for both Confirmed & Pipeline
  const jcCrmJob = { tabName: "Pipeline", projectCode: "hs-123", isJobCosting: true, leadSrc: "HubSpot" };
  assert.equal(isCrmJobFieldLocked(jcCrmJob, "revenue", { crmTool: "HubSpot", crmDrives: "Pipe & Conf" }), true);
  for (const fieldKey of ["contractorCosts", "externalCosts"]) {
    assert.equal(
      isCrmJobFieldLocked(jcCrmJob, fieldKey, { crmTool: "HubSpot", crmDrives: "Pipe & Conf" }),
      false,
      `${fieldKey} must remain editable on Job Costing CRM deals`
    );
  }

  // Confirmed <-> Pipeline Job Costing clear/restore/rewrite preserves K & Q, clears retired cols (F:J, P:T, T:V), and restores unified AH formula
  const confirmedRow = new Array(42).fill("");
  confirmedRow[10] = 3500;
  confirmedRow[16] = 1200;
  confirmedRow[32] = 10000;
  confirmedRow[33] = '=if(K5+Q5=0,"",K5+Q5)';

  const toPipePlan = buildJobRowClearAndRestorePlan({
    sheetName: "Pipeline",
    rowNums: [12],
    isJobCosting: true,
  });
  assert.ok(toPipePlan.clearRanges.includes("Pipeline!A12:J12"));
  assert.ok(toPipePlan.clearRanges.includes("Pipeline!P12:AG12"));
  assert.equal(
    toPipePlan.restoreData.find((d) => d.range === "Pipeline!AH12")?.values?.[0]?.[0],
    '=if(K12+Q12=0,"",K12+Q12)'
  );
  assert.equal(
    toPipePlan.restoreData.find((d) => d.range === "Pipeline!M12:O12")?.values?.[0]?.[0],
    "=AG12/KeyInfo!$D$12"
  );

  const migratedRow = rewriteRowFormulasToTargetRow(confirmedRow, 5, 12, "Pipeline", true, true);
  assert.equal(migratedRow[10], 3500);
  assert.equal(migratedRow[16], 1200);
  assert.equal(migratedRow[32], 10000);
  assert.equal(migratedRow[33], '=if(K12+Q12=0,"",K12+Q12)');
});

