import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function createStage3SupabaseStub(initialTables = {}) {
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

test("Cat104.1: Out-of-order locked invoice preserves earlier unpaid slice and invoice reconciler detects Scheduled -> Payable + cutoff shift", async () => {
  const { generateCommissionInstalments } = await import("../../services/commissionsScheduleEngine.js");
  const { reconcileClientInvoiceCommissionTriggers } = await import("../../services/commissionsService.js");

  const clientId = "11111111-1111-4111-8111-111111111111";
  const jobId = "22222222-2222-4222-8222-222222222222";
  const empId = "33333333-3333-4333-8333-333333333333";
  const agrId = "44444444-4444-4444-8444-444444444444";
  const inv1Id = "55555555-5555-4555-8555-555555555551";
  const inv2Id = "55555555-5555-4555-8555-555555555552";
  const accInv1Id = "66666666-6666-4666-8666-666666666661";
  const accInv2Id = "66666666-6666-4666-8666-666666666662";

  const agreement = {
    id: agrId,
    client_id: clientId,
    client_name: "Acme Ltd",
    job_id: jobId,
    tab_type: "confirmed",
    payee_type: "employee",
    employee_id: empId,
    payee_display_name: "Sam Jones",
    calc_basis: "pct_fee_revenue",
    rate_pct: 0.1,
    payment_trigger: "on_client_payment",
    timing_override_mode: "inherit",
  };
  const job = {
    id: jobId,
    client_id: clientId,
    tab_type: "confirmed",
    customer_name: "Beta Corp",
    job_name: "Website Build",
    revenue: 10000,
    direct_costs: 0,
    date_confirmed: "2026-11-01",
    start_date: "2026-11-01",
    end_date: "2026-12-31",
  };
  const invoices = [
    { id: inv1Id, client_id: clientId, job_id: jobId, slot_order: 1, amount: 5000, invoice_ref: "INV-001", send_date: "2026-11-10", days_to_pay: 30, status: "Sent", accounting_invoice_id: accInv1Id },
    { id: inv2Id, client_id: clientId, job_id: jobId, slot_order: 2, amount: 5000, invoice_ref: "INV-002", send_date: "2026-11-20", days_to_pay: 30, status: "Paid", accounting_invoice_id: accInv2Id },
  ];
  const accInvMap = new Map([
    [accInv1Id, { id: accInv1Id, status: "AUTHORISED", total: 5000, amount_due: 5000, amount_paid: 0, issue_date: "2026-11-10", due_date: "2026-12-10" }],
    [accInv2Id, { id: accInv2Id, status: "PAID", total: 5000, amount_due: 0, amount_paid: 5000, issue_date: "2026-11-20", fully_paid_date: "2026-12-20" }],
  ]);

  // Inv 2 is ALREADY paid & locked (`paid` status), while Inv 1 is still unpaid (`scheduled`).
  const existingOutOfOrder = [
    {
      id: "77777777-7777-4777-8777-777777777771",
      commission_id: agrId,
      job_id: jobId,
      job_invoice_id: inv1Id,
      instalment_index: 0,
      status: "scheduled",
      unweighted_amount: 500,
      effective_amount: 500,
      scheduled_ym: "2026-12",
    },
    {
      id: "77777777-7777-4777-8777-777777777772",
      commission_id: agrId,
      job_id: jobId,
      job_invoice_id: inv2Id,
      instalment_index: 1,
      status: "paid",
      unweighted_amount: 500,
      effective_amount: 500,
      scheduled_ym: "2027-01",
      paid_month_ym: "2027-01",
    },
  ];

  const regen = generateCommissionInstalments({
    agreement,
    job,
    invoices,
    accountingInvoicesById: accInvMap,
    existingInstalments: existingOutOfOrder,
    clientConfig: { employeeTimingMode: "cutoff_day", employeePayrollCutoffDay: 18 },
    todayYmd: "2026-12-21",
  });

  assert.equal(regen.length, 2);
  const inv1Out = regen.find((i) => i.job_invoice_id === inv1Id);
  const inv2Out = regen.find((i) => i.job_invoice_id === inv2Id);
  assert.ok(inv1Out && inv1Out.status === "scheduled", "Earlier unpaid Inv 1 must NOT be dropped when Inv 2 is locked first");
  assert.equal(inv2Out.status, "paid");

  // Now simulate Inv 1 being paid on 20 Dec (after 18th payroll cutoff -> shifts scheduled_ym from 2026-12 to 2027-01 and transitions Scheduled -> Payable)
  const dbStub = createStage3SupabaseStub({
    tenant_key_info: [{
      client_id: clientId,
      client_name: "Acme Ltd",
      fy_start_date: "2026-04-01",
      fy_count: 3,
      key_info_extra: { commissions: { employeeTimingMode: "cutoff_day", employeePayrollCutoffDay: 18 } },
    }],
    pulse_job_commissions: [agreement],
    pulse_job_commission_instalments: [
      { ...existingOutOfOrder[0], client_id: clientId },
      { ...existingOutOfOrder[1], client_id: clientId },
    ],
    pulse_jobs: [job],
    pulse_job_invoices: [{ ...invoices[0], status: "Paid" }, invoices[1]],
    accounting_invoices: [
      {
        id: accInv1Id,
        client_id: clientId,
        status: "PAID",
        total: 5000,
        amount_due: 0,
        amount_paid: 5000,
        issue_date: "2026-11-10",
        fully_paid_date: "2026-12-20",
      },
      accInvMap.get(accInv2Id) && { ...accInvMap.get(accInv2Id), client_id: clientId },
    ],
    pulse_employees: [{ id: empId, client_id: clientId, employee_name: "Sam Jones", fte_salary: 60000, start_date: "2026-01-01" }],
    pulse_outgoing_items: [],
  });

  const trigRes = await reconcileClientInvoiceCommissionTriggers({
    clientId,
    clientName: "Acme Ltd",
    dryRun: true,
    supabase: dbStub,
  });

  assert.equal(trigRes.transitionedCount, 1);
  assert.equal(trigRes.transitions[0].prevStatus, "scheduled");
  assert.equal(trigRes.transitions[0].nextStatus, "payable");
  assert.equal(trigRes.transitions[0].nextYm, "2027-01");
  assert.match(trigRes.logs[0], /Payable triggered: Sam Jones.*Scheduled -> Payable.*Jan 2027/);
});

test("Cat104.2: Actual payroll import clears _commissionForecastByYm and subsequent commission sync never overwrites real payslip", async () => {
  const { syncClientCommissionsBeforeRecalc } = await import("../../services/commissionsService.js");
  const clientId = "11111111-1111-4111-8111-111111111111";
  const empId = "22222222-2222-4222-8222-222222222222";
  const jobId = "33333333-3333-4333-8333-333333333333";
  const agrId = "44444444-4444-4444-8444-444444444444";

  // Simulate post-payroll-import state: `_forecastOverrideMonths["2026-12"]` was deleted when real payslip (£5,312) was imported,
  // while stale `_commissionForecastByYm["2026-12"]` and stale `[Auto Commission]` note remain.
  const dbStub = createStage3SupabaseStub({
    tenant_key_info: [{
      client_id: clientId,
      client_name: "Acme Ltd",
      fy_start_date: "2026-04-01",
      fy_count: 3,
      payroll_tax_tables: {},
      key_info_extra: { commissions: { enabled: true } },
    }],
    pulse_job_commissions: [{
      id: agrId,
      client_id: clientId,
      job_id: jobId,
      tab_type: "confirmed",
      payee_type: "employee",
      employee_id: empId,
      payee_display_name: "Sam Jones",
      calc_basis: "fixed_amount",
      fixed_amount: 750,
      payment_trigger: "on_confirmation",
      timing_override_mode: "same_month",
      sort_order: 1,
    }],
    pulse_jobs: [{
      id: jobId,
      client_id: clientId,
      tab_type: "confirmed",
      customer_name: "Beta Corp",
      job_name: "Advisory",
      revenue: 5000,
      date_confirmed: "2026-12-05",
    }],
    pulse_job_invoices: [],
    pulse_retainer_series: [],
    pulse_retainer_periods: [],
    accounting_invoices: [],
    pulse_employees: [{
      id: empId,
      client_id: clientId,
      employee_name: "Sam Jones",
      fte_salary: 60000,
      start_date: "2026-01-01",
      monthly_ym_overrides: { "2026-12:salary": 5312, "2026-12:paye": 900 },
      monthly_overrides: {},
      field_notes: { "ym:2026-12:salary": "Payroll actuals imported\n[Auto Commission] Base £5000.00 + Commission £750.00" },
      cell_notes: {},
      raw_scalars: {
        _commissionForecastByYm: { "2026-12": { commissionAmount: 750, baseSalary: 5000 } },
      },
    }],
    pulse_outgoing_items: [],
    pulse_contractor_entries: [],
  });

  await syncClientCommissionsBeforeRecalc(dbStub, clientId, { clientName: "Acme Ltd" });

  const empRow = dbStub.tables.pulse_employees[0];
  assert.equal(empRow.monthly_ym_overrides["2026-12:salary"], 5312, "Actual imported payslip salary must never be overwritten");
  assert.equal(empRow.monthly_ym_overrides["2026-12:paye"], 900, "Actual imported payslip PAYE must remain intact");
  assert.equal(empRow.raw_scalars._commissionForecastByYm, undefined, "Stale _commissionForecastByYm for actual month must be cleared");
  assert.ok(!String(empRow.field_notes["ym:2026-12:salary"] || "").includes("[Auto Commission]"), "Stale [Auto Commission] note must be stripped");
});

test("Cat104.3: Mixed contractor cell preserves PLACE-COMM- when regular bill matches, and links/upgrades commission bills", async () => {
  const { updateOutgoingsNoteCellForExpense_ } = await import("../../services/automators/pureExpenseAutomatorService.js");
  const { reconcileClientContractorCommissionBills, syncClientCommissionsBeforeRecalc } = await import("../../services/commissionsService.js");

  const clientId = "11111111-1111-4111-8111-111111111111";
  const contrId = "22222222-2222-4222-8222-222222222222";
  const instId = "33333333-3333-4333-8333-333333333333";
  const agrId = "44444444-4444-4444-8444-444444444444";
  const accRegId = "55555555-5555-4555-8555-555555555551";
  const accCommId = "55555555-5555-4555-8555-555555555552";

  const placeCommId = `PLACE-COMM-${instId.replace(/-/g, "").slice(0, 12).toUpperCase()}`;
  const outItem = {
    id: contrId,
    client_id: clientId,
    name: "Partner Studio",
    section: "contractor",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    monthly_amounts: { "6": 1500 },
    monthly_ym_amounts: { "2026-12": 1500 },
    cell_notes: {
      "6": `{App ID: PLACE-EXP-COMMBASE-22222222-202612}{Amt: 1000.00}{Status: }{Rec date: 31-Dec-26}{Pay date: 31-Dec-26}{Description: Regular contractor forecast}{App ID: ${placeCommId}}{Amt: 500.00}{Status: Payable}{Rec date: 10-Dec-26}{Pay date: 31-Dec-26}{Description: [Commission] Beta Corp - Advisory}`,
    },
    field_notes: {
      "ym:2026-12": `{App ID: PLACE-EXP-COMMBASE-22222222-202612}{Amt: 1000.00}{Status: }{Rec date: 31-Dec-26}{Pay date: 31-Dec-26}{Description: Regular contractor forecast}{App ID: ${placeCommId}}{Amt: 500.00}{Status: Payable}{Rec date: 10-Dec-26}{Pay date: 31-Dec-26}{Description: [Commission] Beta Corp - Advisory}`,
    },
    raw_scalars: { _commissionProjectedByYm: { "2026-12": 500 } },
  };
  const fakeRepo = {
    getYmForColIdx: (c) => (c === 6 ? "2026-12" : ""),
    upsertOutgoingItem: () => {},
    markOutgoingItemsDirty: () => {},
    markNbOutgoingsRollupsDirty: () => {},
  };

  // Part A: Regular £1,000 retainer bill arrives -> must absorb PLACE-EXP-COMMBASE and PRESERVE PLACE-COMM- without UNRECON-GAP!
  const absorbedA = [];
  updateOutgoingsNoteCellForExpense_(
    fakeRepo,
    outItem,
    6,
    new Date(2026, 11, 1),
    { id: "XERO-REG-1000", desc: "Monthly design retainer", amt: 1000, status: "Received", date: "15-Dec-26", datePaid: "" },
    { updateValue: true, nowDate: new Date(2026, 11, 15), absorbedCommMatches: absorbedA }
  );

  assert.equal(absorbedA.length, 0, "Regular contractor bill must NOT absorb PLACE-COMM- block");
  assert.equal(outItem.monthly_ym_amounts["2026-12"], 1500);
  assert.ok(outItem.field_notes["ym:2026-12"].includes(`{App ID: ${placeCommId}}`), "PLACE-COMM- must be preserved");
  assert.ok(outItem.field_notes["ym:2026-12"].includes("{App ID: XERO-REG-1000}"), "Real regular bill must be added");
  assert.ok(!outItem.field_notes["ym:2026-12"].includes("UNRECON-GAP"), "Must NOT spawn spurious UNRECON-GAP");

  // Part B: Now the £500 commission bill arrives -> absorbs ONLY PLACE-COMM-, decrements _commissionProjectedByYm, keeps XERO-REG-1000
  const absorbedB = [];
  updateOutgoingsNoteCellForExpense_(
    fakeRepo,
    outItem,
    6,
    new Date(2026, 11, 1),
    { id: "XERO-COMM-500", desc: "Introducer commission Beta Corp", amt: 500, status: "Authorised", date: "20-Dec-26", datePaid: "" },
    { updateValue: true, nowDate: new Date(2026, 11, 20), absorbedCommMatches: absorbedB }
  );

  assert.equal(absorbedB.length, 1);
  assert.equal(absorbedB[0].placeCommAppId, placeCommId);
  assert.equal(absorbedB[0].externalBillId, "XERO-COMM-500");
  assert.equal(outItem.monthly_ym_amounts["2026-12"], 1500);
  assert.ok(outItem.field_notes["ym:2026-12"].includes("{App ID: XERO-REG-1000}"));
  assert.ok(outItem.field_notes["ym:2026-12"].includes("{App ID: XERO-COMM-500}"));
  assert.ok(!outItem.field_notes["ym:2026-12"].includes(placeCommId));
  assert.equal(outItem.raw_scalars._commissionProjectedByYm, undefined);

  // Part C: Reconciler links instalment -> `invoiced`, keeps real bill total on subsequent sync, then upgrades `invoiced -> paid`
  const dbStub = createStage3SupabaseStub({
    tenant_key_info: [{ client_id: clientId, client_name: "Acme Ltd", fy_start_date: "2026-04-01", fy_count: 3, key_info_extra: { commissions: {} } }],
    pulse_job_commissions: [{
      id: agrId,
      client_id: clientId,
      client_name: "Acme Ltd",
      payee_type: "contractor",
      outgoing_item_id: contrId,
      payee_display_name: "Partner Studio",
      calc_basis: "fixed_amount",
      fixed_amount: 500,
      payment_trigger: "on_confirmation",
      sort_order: 1,
    }],
    pulse_job_commission_instalments: [{
      id: instId,
      client_id: clientId,
      commission_id: agrId,
      status: "payable",
      scheduled_ym: "2026-12",
      unweighted_amount: 500,
      effective_amount: 500,
    }],
    pulse_outgoing_items: [outItem],
    pulse_contractor_entries: [
      { id: "e-reg", client_id: clientId, outgoing_item_id: contrId, period_ym: "2026-12", external_app_id: "XERO-REG-1000", amount: 1000, status: "Received" },
      { id: "e-comm", client_id: clientId, outgoing_item_id: contrId, period_ym: "2026-12", external_app_id: "XERO-COMM-500", amount: 500, status: "Authorised" },
    ],
    accounting_direct_costs: [
      { id: accRegId, client_id: clientId, external_id: "XERO-REG-1000", status: "AUTHORISED", net_amount: 1000, txn_date: "2026-12-15" },
      { id: accCommId, client_id: clientId, external_id: "XERO-COMM-500", status: "AUTHORISED", net_amount: 500, txn_date: "2026-12-20" },
    ],
    pulse_jobs: [],
    pulse_job_invoices: [],
    pulse_retainer_series: [],
    pulse_retainer_periods: [],
    accounting_invoices: [],
    pulse_employees: [],
  });

  const billMatchRes = await reconcileClientContractorCommissionBills({
    clientId,
    clientName: "Acme Ltd",
    absorbedMatches: absorbedB,
    dryRun: false,
    supabase: dbStub,
  });

  assert.equal(billMatchRes.matchedCount, 1);
  assert.equal(dbStub.tables.pulse_job_commission_instalments[0].status, "invoiced");
  assert.equal(dbStub.tables.pulse_job_commission_instalments[0].accounting_direct_cost_id, accCommId);
  assert.equal(dbStub.tables.pulse_job_commission_instalments[0].external_bill_id, "XERO-COMM-500");

  // Re-running commission sync preserves £1,500 real synced bills via realSyncedSum floor guard
  await syncClientCommissionsBeforeRecalc(dbStub, clientId, { clientName: "Acme Ltd" });
  assert.equal(dbStub.tables.pulse_outgoing_items[0].monthly_ym_amounts["2026-12"], 1500);

  // When Xero bill transitions to PAID -> reconciler upgrades `invoiced` -> `paid`
  dbStub.tables.accounting_direct_costs[1].status = "PAID";
  dbStub.tables.accounting_direct_costs[1].paid_date = "2026-12-28";
  const paidRes = await reconcileClientContractorCommissionBills({
    clientId,
    clientName: "Acme Ltd",
    absorbedMatches: [],
    dryRun: false,
    supabase: dbStub,
  });
  assert.equal(paidRes.paidUpgradeCount, 1);
  assert.equal(dbStub.tables.pulse_job_commission_instalments[0].status, "paid");
  assert.equal(dbStub.tables.pulse_job_commission_instalments[0].paid_date, "2026-12-28");
  assert.equal(dbStub.tables.pulse_job_commission_instalments[0].paid_month_ym, "2026-12");
});

test("Cat104.4: Payroll & EoM commission prompt loaders aggregate current + carry-forward employee payouts", async () => {
  const { loadClientPayrollCommissionsPromptForMonth, loadEomPayableCommissionsSummaryByClient } = await import(
    "../../services/commissionsService.js"
  );

  const clientId = "11111111-1111-4111-8111-111111111111";
  const empId = "22222222-2222-4222-8222-222222222222";
  const agrId = "33333333-3333-4333-8333-333333333333";
  const jobId = "44444444-4444-4444-8444-444444444444";

  const dbStub = createStage3SupabaseStub({
    tenant_key_info: [{ client_id: clientId, client_name: "Acme Ltd", fy_start_date: "2026-04-01", fy_count: 3 }],
    pulse_job_commissions: [{
      id: agrId,
      client_id: clientId,
      client_name: "Acme Ltd",
      job_id: jobId,
      payee_type: "employee",
      employee_id: empId,
      payee_display_name: "Sam Jones",
    }],
    pulse_job_commission_instalments: [
      { id: "i-cf", client_id: clientId, commission_id: agrId, job_id: jobId, status: "payable", scheduled_ym: "2026-11", effective_amount: 300, description: "Prior invoice" },
      { id: "i-cur", client_id: clientId, commission_id: agrId, job_id: jobId, status: "payable", scheduled_ym: "2026-12", effective_amount: 500, description: "Current invoice" },
      { id: "i-pipe", client_id: clientId, commission_id: agrId, job_id: jobId, status: "pipeline", scheduled_ym: "2026-12", effective_amount: 999, description: "Pipeline excluded" },
    ],
    pulse_employees: [{ id: empId, client_id: clientId, employee_name: "Sam Jones", fte_salary: 60000, fte: 1, start_date: "2026-01-01" }],
    pulse_jobs: [{ id: jobId, client_id: clientId, customer_name: "Beta Corp", job_name: "Launch Sprint" }],
    pulse_retainer_series: [],
  });

  const prompt = await loadClientPayrollCommissionsPromptForMonth({
    clientId,
    clientName: "Acme Ltd",
    monthKey: "2026-12",
    monthLabel: "Dec 2026",
    importedEmployees: [{ name: "Sam Jones", salary: 5800 }],
    supabase: dbStub,
  });

  assert.ok(prompt);
  assert.equal(prompt.totalPayableAmount, 800);
  assert.equal(prompt.unsettledCount, 2);
  assert.equal(prompt.allSettled, false);
  assert.equal(prompt.nextMonthYm, "2027-01");
  assert.equal(prompt.employees[0].importedGrossPay, 5800);
  assert.equal(prompt.employees[0].baseSalaryForecast, 5000);
  assert.equal(prompt.employees[0].expectedCombinedGross, 5800);
  assert.equal(prompt.employees[0].instalments.find((i) => i.id === "i-cf")?.isCarryForward, true);

  const eomSummary = await loadEomPayableCommissionsSummaryByClient({
    monthKey: "2026-12",
    supabase: dbStub,
  });
  assert.equal(eomSummary["Acme Ltd"].count, 2);
  assert.equal(eomSummary["Acme Ltd"].totalAmount, 800);
});

test("Cat104.5: Stage 3 files satisfy Rule 11/13/15 UI & contract guards", () => {
  const EMOJI_RE = /[\u{1F300}-\u{1FAFF}]/u;
  const toolsSrc = readModuleFamilySource(ROOT, "components/ToolsView.jsx");
  const idx = toolsSrc.indexOf("Employee commissions payable this month");
  assert.ok(idx > 0, "ToolsView.jsx must render payroll commissions prompt");
  const commSlice = toolsSrc.slice(idx - 800, idx + 4500);
  assert.equal(EMOJI_RE.test(commSlice), false, "Stage 3 commissions prompt UI must contain zero emojis (Rule 11)");

  const useToolsSrc = fs.readFileSync(path.join(ROOT, "hooks/useTools.js"), "utf8");
  assert.ok(useToolsSrc.includes('fetch("/api/pma/commissions"'), "useTools must reconcile payroll commissions via /api/pma/commissions");
  assert.ok(useToolsSrc.includes('"override_instalments"'));

  const importToolsSrc = fs.readFileSync(path.join(ROOT, "services/importTools.js"), "utf8");
  const eomTasksSrc = fs.readFileSync(path.join(ROOT, "services/eomTasksService.js"), "utf8");
  assert.ok(importToolsSrc.includes("canViewSalariesAndDividends(sessionUser)"), "Payroll prompt must gate on Senior (Restricted)");
  assert.ok(eomTasksSrc.includes("canViewSalariesAndDividends(sessionUser)"), "EoM commission summary must gate on Senior (Restricted)");
});
