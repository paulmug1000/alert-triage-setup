import test from "node:test";
import assert from "node:assert/strict";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

function createCommissionsExpenseStub(initialTables = {}) {
  const tables = {};
  for (const [k, v] of Object.entries(initialTables)) {
    tables[k] = Array.isArray(v) ? structuredClone(v) : [];
  }
  let seq = 1;
  const ensureTable = (n) => {
    if (!tables[n]) tables[n] = [];
    return tables[n];
  };

  function makeQuery(tableName) {
    const filters = [];
    let op = "select";
    let patch = null;
    let payload = null;
    let upsertCols = [];
    let rangeBounds = null;
    let limitCount = null;

    const matches = (row) => {
      for (const f of filters) {
        if (f.op === "eq" && row?.[f.col] !== f.val) return false;
        if (f.op === "in" && !(Array.isArray(f.val) && f.val.includes(row?.[f.col]))) return false;
        if (f.op === "lte" && String(row?.[f.col] ?? "") > String(f.val ?? "")) return false;
      }
      return true;
    };

    const exec = async () => {
      const tbl = ensureTable(tableName);
      if (op === "insert") {
        const rows = (Array.isArray(payload) ? payload : [payload]).map((r) => ({
          id: r.id || `cccccccc-cccc-4ccc-8ccc-${String(seq++).padStart(12, "0")}`,
          ...structuredClone(r),
        }));
        tbl.push(...rows);
        return { data: rows, error: null };
      }
      if (op === "upsert") {
        const rows = Array.isArray(payload) ? payload : [payload];
        const out = [];
        for (const r of rows) {
          const idx =
            upsertCols.length > 0
              ? tbl.findIndex((ex) => upsertCols.every((c) => ex?.[c] === r?.[c]))
              : -1;
          if (idx !== -1) {
            tbl[idx] = { ...tbl[idx], ...structuredClone(r) };
            out.push(tbl[idx]);
          } else {
            const ins = {
              id: r.id || `dddddddd-dddd-4ddd-8ddd-${String(seq++).padStart(12, "0")}`,
              ...structuredClone(r),
            };
            tbl.push(ins);
            out.push(ins);
          }
        }
        return { data: out, error: null };
      }
      if (op === "update") {
        const out = [];
        for (const r of tbl) {
          if (matches(r)) {
            Object.assign(r, structuredClone(patch));
            out.push(r);
          }
        }
        return { data: out, error: null };
      }
      if (op === "delete") {
        tables[tableName] = tbl.filter((r) => !matches(r));
        return { data: null, error: null };
      }
      let out = tbl.filter(matches);
      if (rangeBounds) out = out.slice(rangeBounds[0], rangeBounds[1] + 1);
      if (limitCount !== null) out = out.slice(0, limitCount);
      return { data: out, error: null };
    };

    const q = {
      select: () => q,
      insert: (r) => { op = "insert"; payload = r; return q; },
      upsert: (r, opts = {}) => {
        op = "upsert";
        payload = r;
        upsertCols = String(opts?.onConflict || "").split(",").map((s) => s.trim()).filter(Boolean);
        return q;
      },
      update: (p) => { op = "update"; patch = p; return q; },
      delete: () => { op = "delete"; return q; },
      eq: (col, val) => { filters.push({ op: "eq", col, val }); return q; },
      in: (col, val) => { filters.push({ op: "in", col, val }); return q; },
      lte: (col, val) => { filters.push({ op: "lte", col, val }); return q; },
      order: () => q,
      range: (a, b) => { rangeBounds = [a, b]; return q; },
      limit: (n) => { limitCount = n; return q; },
      maybeSingle: () => exec().then((r) => ({ data: r.data?.[0] ?? null, error: r.error })),
      single: () => exec().then((r) => ({ data: r.data?.[0] ?? null, error: r.data?.[0] ? null : { code: "PGRST116", message: "Not found" } })),
      then: (res, rej) => exec().then(res, rej),
    };
    return q;
  }

  return { tables, from: (t) => makeQuery(t) };
}

test("Cat108.1: External commissions route to Outgoings->Expenses, protect closed actuals & carry forward unbilled payables", async () => {
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  const { upsertClientJobCommission, syncClientCommissionsBeforeRecalc } = await import("../../services/commissionsService.js");

  invalidateTenantKeyInfoCache();
  const clientId = "11111111-1111-4111-8111-111111111111";
  const expRowId = "22222222-2222-4222-8222-222222222221";
  const jobPastPaidId = "33333333-3333-4333-8333-333333333331";
  const jobUnbilledPastId = "33333333-3333-4333-8333-333333333332";

  const stub = createCommissionsExpenseStub({
    tenant_key_info: [{
      client_id: clientId,
      client_name: "Eleven",
      fy_start_date: "2026-04-01",
      fy_count: 3,
      key_info_extra: {
        commissions: {
          enabled: true,
          defaultExpenseCategory: "Referral fees",
          deliveryExpenseItemId: expRowId,
          contractorLagDays: 0,
        },
      },
    }],
    pulse_vat_period_actuals: [
      { client_id: clientId, period_ym: "2026-10", is_reconciled: true },
      { client_id: clientId, period_ym: "2026-11", is_reconciled: true },
    ],
    pulse_outgoing_period_transactions: [
      { client_id: clientId, period_ym: "2026-11", txn_date: "2026-11-15", category: "451 - Referral fees", supplier_desc: "Noughts & Ones", reference: "INV-2200", net_amount: 500, paid_date: "2026-11-28" },
    ],
    pulse_outgoing_items: [{
      id: expRowId,
      client_id: clientId,
      client_name: "Eleven",
      section: "expense",
      row_type: "item",
      sheet_row_num: 151,
      sort_order: 151,
      name: "Referral fees",
      delivery_pct: 1,
      vat_applicable: "Yes",
      monthly_ym_amounts: {
        "2026-11": 999.99, // Closed actual figure that MUST remain untouched
        "2026-12": 1200,   // Legacy manual forecast on non-exclusive row
      },
      monthly_amounts: {},
      raw_scalars: { _commissionExclusiveRow: true },
      field_notes: {},
      cell_notes: {},
    }],
    pulse_jobs: [
      { id: jobPastPaidId, client_id: clientId, tab_type: "confirmed", customer_name: "Frahm", job_name: "Nov Paid", revenue: 5000, date_confirmed: "2026-11-05" },
      { id: jobUnbilledPastId, client_id: clientId, tab_type: "confirmed", customer_name: "MNC Deal", job_name: "Unpaid Past", revenue: 2000, date_confirmed: "2026-10-10" },
    ],
  });

  // Seed paid November commission + unbilled payable October commission + Dec invoiced commission
  const novUp = await upsertClientJobCommission({
    clientId,
    clientName: "Eleven",
    supabase: stub,
    payload: {
      jobId: jobPastPaidId,
      payeeType: "contractor",
      externalPayeeName: "Noughts & Ones",
      expenseItemId: expRowId,
      costType: "delivery",
      calcBasis: "fixed_amount",
      fixedAmount: 875,
      paymentTrigger: "custom_split",
      customSchedule: [
        { label: "Nov Paid", fixedAmount: 500, targetYm: "2026-11" },
        { label: "Dec Billed", fixedAmount: 375, targetYm: "2026-12" },
      ],
    },
  });
  const novInst = stub.tables.pulse_job_commission_instalments.find(
    (i) => i.commission_id === novUp.commissionId && i.scheduled_ym === "2026-11"
  );
  const decInst = stub.tables.pulse_job_commission_instalments.find(
    (i) => i.commission_id === novUp.commissionId && i.scheduled_ym === "2026-12"
  );
  novInst.status = "paid";
  novInst.external_bill_id = "INV-2200";
  decInst.status = "invoiced";
  decInst.external_bill_id = "INV-2201";

  await upsertClientJobCommission({
    clientId,
    clientName: "Eleven",
    supabase: stub,
    payload: {
      jobId: jobUnbilledPastId,
      payeeType: "contractor",
      externalPayeeName: "MNC",
      expenseItemId: expRowId,
      costType: "delivery",
      calcBasis: "fixed_amount",
      fixedAmount: 281.25,
      paymentTrigger: "on_confirmation",
    },
  });

  await syncClientCommissionsBeforeRecalc(stub, clientId, { clientName: "Eleven" });

  const expRow = stub.tables.pulse_outgoing_items.find((o) => o.id === expRowId);
  // Closed actual month 2026-11 was NEVER modified (remains 999.99)!
  assert.equal(expRow.monthly_ym_amounts["2026-11"], 999.99);
  assert.equal(expRow.monthly_ym_amounts["2026-10"], undefined);
  // Open forecast month 2026-12 gets Dec Billed (375) + unbilled Oct Payable carry-forward (281.25) = 656.25!
  assert.equal(expRow.monthly_ym_amounts["2026-12"], 656.25);
  assert.ok(String(expRow.field_notes["ym:2026-12"] || "").includes("unbilled carry-forward from 2026-10"));
  assert.equal(stub.tables.pulse_contractor_entries.length, 0);
});

test("Cat108.2: Payroll Import split subtracts marginal 7-col tax delta from payslip and locks actuals on system row", async () => {
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  const { upsertClientJobCommission, overrideClientCommissionInstalments, syncClientCommissionsBeforeRecalc } = await import("../../services/commissionsService.js");
  const { computePayrollTaxesForMonthlySalary } = await import("../../services/calcEngine/salariesCalc.js");

  invalidateTenantKeyInfoCache();
  const clientId = "11111111-1111-4111-8111-111111111112";
  const empId = "22222222-2222-4222-8222-222222222222";
  const jobId = "33333333-3333-4333-8333-333333333333";

  const taxTable = {
    eeNicPrimaryThreshold: 1048,
    eeNicUel: 4189,
    eeNicRateMain: 0.08,
    eeNicMaxMain: 251.28,
    eeNicRateAboveUel: 0.02,
    erNicSecondaryThreshold: 417,
    erNicRateAboveSt: 0.15,
    studentLoanThreshold: 2274,
    studentLoanRate: 0.09,
    pensionMinThreshold: 520,
    pensionMaxThreshold: 4189,
    pensionEeRate: 0.05,
    pensionErRate: 0.03,
    payePersonalAllowance: 1047.5,
    payeBasicLimit: 4189.17,
    payeBasicRate: 0.2,
    payeBasicTaxMax: 628.33,
    payeHigherLimit: 10428.33,
    payeHigherRate: 0.4,
    payeHigherTaxMax: 2495.67,
    payeAdditionalRate: 0.45,
    payeTaperStart: 8333.33,
    payeTaperEnd: 10428.33,
    payeTaperRate: 0.5,
  };

  // Imported payslip in 2026-11 included £4,000 base salary + £1,000 commission = £5,000 gross
  const combinedTaxes = computePayrollTaxesForMonthlySalary(5000, { hasStudentLoan: false, hasPension: true }, { "26a": taxTable }, "26a");
  const baseTaxes = computePayrollTaxesForMonthlySalary(4000, { hasStudentLoan: false, hasPension: true }, { "26a": taxTable }, "26a");

  const stub = createCommissionsExpenseStub({
    tenant_key_info: [{
      client_id: clientId,
      client_name: "Payroll Split Co",
      fy_start_date: "2026-04-01",
      fy_count: 3,
      payroll_tax_tables: { "26a": taxTable },
      key_info_extra: { commissions: { enabled: true, employeeTimingMode: "same_month" } },
    }],
    pulse_employees: [{
      id: empId,
      client_id: clientId,
      client_name: "Payroll Split Co",
      sort_order: 0,
      sheet_row_num: 4,
      employee_name: "Alex Smith",
      fte_salary: 48000,
      fte: 1,
      start_date: "2026-01-01",
      delivery_pct: 1,
      student_loan_plan: "No",
      pension_pct: "Yes",
      monthly_overrides: {},
      monthly_ym_overrides: {
        "2026-11:salary": 5000,
        "2026-11:ee_nic": combinedTaxes.ee_nic,
        "2026-11:er_nic": combinedTaxes.er_nic,
        "2026-11:student_loan": combinedTaxes.student_loan,
        "2026-11:ee_pension": combinedTaxes.ee_pension,
        "2026-11:er_pension": combinedTaxes.er_pension,
        "2026-11:paye": combinedTaxes.paye,
      },
      raw_scalars: {},
      field_notes: {},
      cell_notes: {},
    }],
    pulse_jobs: [
      { id: jobId, client_id: clientId, tab_type: "confirmed", customer_name: "Client Z", job_name: "Retainer", revenue: 10000, date_confirmed: "2026-11-10" },
    ],
  });

  const up = await upsertClientJobCommission({
    clientId,
    clientName: "Payroll Split Co",
    supabase: stub,
    payload: {
      jobId,
      payeeType: "employee",
      employeeId: empId,
      calcBasis: "fixed_amount",
      fixedAmount: 1000,
      paymentTrigger: "on_confirmation",
    },
  });

  const instId = stub.tables.pulse_job_commission_instalments.find((i) => i.commission_id === up.commissionId).id;

  // Payroll import prompt marks Nov commission paid -> splits £1,000 + marginal tax delta out of Alex Smith onto Employee commissions (delivery)
  await overrideClientCommissionInstalments({
    clientId,
    clientName: "Payroll Split Co",
    supabase: stub,
    payrollSplitMonthYm: "2026-11",
    overrides: [{ id: instId, status: "paid", paidMonthYm: "2026-11" }],
  });

  // Subsequent sync preserves settled actual split cleanly
  await syncClientCommissionsBeforeRecalc(stub, clientId, { clientName: "Payroll Split Co" });

  const empAfter = stub.tables.pulse_employees.find((e) => e.id === empId);
  const sysDelAfter = stub.tables.pulse_employees.find(
    (e) => e.raw_scalars?._isSystemCommissionRow && e.raw_scalars?._commissionDeliveryBucket === "delivery"
  );
  assert.ok(sysDelAfter);

  const deltaErNic = round2(combinedTaxes.er_nic - baseTaxes.er_nic);
  // Real employee payslip equals exact base salary (5000 - 1000 = 4000) & base Er NIC!
  assert.equal(empAfter.monthly_ym_overrides["2026-11:salary"], 4000);
  assert.ok(Math.abs(empAfter.monthly_ym_overrides["2026-11:er_nic"] - baseTaxes.er_nic) <= 0.02);
  // System row holds the settled £1,000 + marginal Er NIC actual delta!
  assert.equal(sysDelAfter.monthly_ym_overrides["2026-11:salary"], 1000);
  assert.ok(Math.abs(sysDelAfter.monthly_ym_overrides["2026-11:er_nic"] - deltaErNic) <= 0.02);
  assert.ok(sysDelAfter.raw_scalars._actualCommissionByYm["2026-11"]);
  // Sum of employee base + system commission === original imported payslip across columns!
  assert.equal(
    round2(empAfter.monthly_ym_overrides["2026-11:salary"] + sysDelAfter.monthly_ym_overrides["2026-11:salary"]),
    5000
  );
  assert.equal(
    round2(empAfter.monthly_ym_overrides["2026-11:paye"] + sysDelAfter.monthly_ym_overrides["2026-11:paye"]),
    round2(combinedTaxes.paye)
  );
});

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

test("Cat108.3: Single-column CRM parsing + Xero multi-deal combined expense bill matching (INV-2201)", async () => {
  const { extractCrmCommissionPayeeName, parseCrmCommissionRateOrAmount } = await import("../../services/commissionsScheduleEngine.js");
  const { reconcileClientContractorCommissionBills } = await import("../../services/commissionsService.js");
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");

  assert.equal(extractCrmCommissionPayeeName("10% N&O(REF)"), "N&O(REF)");
  assert.equal(extractCrmCommissionPayeeName("15% MNC"), "MNC");
  assert.equal(parseCrmCommissionRateOrAmount("10% N&O(REF)").ratePct, 0.1);

  invalidateTenantKeyInfoCache();
  const clientId = "11111111-1111-4111-8111-111111111113";
  const expRowId = "22222222-2222-4222-8222-222222222223";

  const stub = createCommissionsExpenseStub({
    tenant_key_info: [{
      client_id: clientId,
      client_name: "Eleven",
      fy_start_date: "2026-04-01",
      fy_count: 3,
      key_info_extra: {
        commissions: {
          enabled: true,
          defaultExpenseCategory: "Referral fees",
          deliveryExpenseItemId: expRowId,
          aliasTargetNames: { "no": "Noughts & Ones" },
        },
      },
    }],
    pulse_outgoing_items: [{
      id: expRowId,
      client_id: clientId,
      client_name: "Eleven",
      section: "expense",
      name: "Referral fees",
      delivery_pct: 1,
      monthly_ym_amounts: {},
      monthly_amounts: {},
      raw_scalars: {},
    }],
    pulse_commission_payee_aliases: [{
      client_id: clientId,
      alias_normalized: "no",
      alias_raw: "N&O",
      payee_type: "contractor",
      outgoing_item_id: expRowId,
    }],
    pulse_job_commissions: [
      { id: "c1", client_id: clientId, payee_type: "contractor", outgoing_item_id: expRowId, payee_display_name: "Noughts & Ones", sort_order: 1 },
      { id: "c2", client_id: clientId, payee_type: "contractor", outgoing_item_id: expRowId, payee_display_name: "Noughts & Ones", sort_order: 2 },
      { id: "c3", client_id: clientId, payee_type: "contractor", outgoing_item_id: expRowId, payee_display_name: "Noughts & Ones", sort_order: 3 },
    ],
    pulse_job_commission_instalments: [
      { id: "i1", client_id: clientId, commission_id: "c1", status: "payable", scheduled_ym: "2026-12", effective_amount: 375.0 },
      { id: "i2", client_id: clientId, commission_id: "c2", status: "payable", scheduled_ym: "2026-12", effective_amount: 1008.0 },
      { id: "i3", client_id: clientId, commission_id: "c3", status: "payable", scheduled_ym: "2026-12", effective_amount: 777.6 },
    ],
  });

  // Live Xero combined bill INV-2201: 375 + 1008 + 777.60 = 2160.60 Authorised (not yet paid)
  const liveXeroExpenses = [
    ["2026-12-01", "Noughts and Ones - Frahm Commission", 375.0, 75, 450, "INV-2201", "451 - Referral fees", "Authorised", "line-1", ""],
    ["2026-12-01", "Noughts and Ones - Primal Commission", 1008.0, 201.6, 1209.6, "INV-2201", "451 - Referral fees", "Authorised", "line-2", ""],
    ["2026-12-01", "Noughts and Ones - Furniture Online", 777.6, 155.52, 933.12, "INV-2201", "451 - Referral fees", "Authorised", "line-3", ""],
  ];

  const matchRes = await reconcileClientContractorCommissionBills({
    clientId,
    clientName: "Eleven",
    liveExpenseTransactions: liveXeroExpenses,
    dryRun: false,
    supabase: stub,
  });

  assert.equal(matchRes.matchedCount, 3);
  for (const inst of stub.tables.pulse_job_commission_instalments) {
    assert.equal(inst.status, "invoiced");
    assert.equal(inst.external_bill_id, "INV-2201");
  }
});

test("Cat108.4: Fixed-schedule pulse_retainer_periods (revenue=0 fallback), first_x_months cap & crm_locked protection", async () => {
  const { generateCommissionInstalments } = await import("../../services/commissionsScheduleEngine.js");
  const { reconcileClientCrmCommissions } = await import("../../services/commissionsService.js");
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");

  const seriesId = "11111111-1111-4111-8111-111111111001";
  const jobId = "11111111-1111-4111-8111-111111111002";
  const periodIds = Array.from({ length: 8 }, (_, idx) => `22222222-2222-4222-8222-22222222200${idx}`);
  const invoicesByJobId = new Map([
    [
      jobId,
      periodIds.map((pid, idx) => ({
        id: `33333333-3333-4333-8333-33333333300${idx}`,
        job_id: jobId,
        retainer_period_id: pid,
        amount: 1250,
        send_date: `2026-0${idx + 1}-01`,
        status: idx < 5 ? "Paid" : "Sent",
      })),
    ],
  ]);

  const insts = generateCommissionInstalments({
    agreement: {
      id: "44444444-4444-4444-8444-444444444001",
      retainer_series_id: seriesId,
      calc_basis: "pct_fee_revenue",
      rate_pct: 0.3,
      payment_trigger: "on_client_invoice",
      retainer_duration_mode: "first_x_months",
      retainer_duration_months: 6,
    },
    retainerSeries: { id: seriesId, tab_type: "confirmed", customer_name: "Frahm", series_name: "Dev", base_revenue: 1250 },
    retainerPeriods: periodIds.map((pid, idx) => ({
      id: pid,
      retainer_series_id: seriesId,
      job_id: jobId,
      period_index: idx,
      period_ym: `2026-0${idx + 7 <= 9 ? idx + 7 : 9}`,
      revenue: 0, // Live fixed-schedule period rows carry 0 revenue; revenue sits on linked invoices/series
    })),
    seriesJobs: [{ id: jobId, revenue: 1250 }],
    invoicesByJobId,
    clientConfig: { contractorLagDays: 0 },
    todayYmd: "2026-12-14",
  });

  // First 6 periods active at £375/month; periods 7 and 8 capped by first_x_months=6
  assert.equal(insts.length, 6);
  for (const sl of insts) assert.equal(sl.effective_amount, 375);

  invalidateTenantKeyInfoCache();
  const clientId = "11111111-1111-4111-8111-111111111114";
  const expRowId = "22222222-2222-4222-8222-222222222224";
  const lostPipeId = "55555555-5555-4555-8555-555555555501";
  const lockedJobId = "55555555-5555-4555-8555-555555555502";

  const stub = createCommissionsExpenseStub({
    tenant_key_info: [{
      client_id: clientId,
      client_name: "Crm Guard Co",
      fy_start_date: "2026-04-01",
      key_info_extra: {
        commissions: {
          enabled: true,
          defaultExpenseCategory: "Referral fees",
          deliveryExpenseItemId: expRowId,
          crmFieldMappings: { commissionPayee: "Commission", commissionRateOrAmount: "Commission" },
        },
      },
    }],
    pulse_outgoing_items: [{ id: expRowId, client_id: clientId, section: "expense", name: "Referral fees", delivery_pct: 1 }],
    pulse_jobs: [
      { id: lostPipeId, client_id: clientId, tab_type: "pipeline", customer_name: "Lost Deal", job_name: "Job", likelihood_pct: 0, copied_to_confirmed: "No" },
      { id: lockedJobId, client_id: clientId, tab_type: "confirmed", customer_name: "Locked Deal", job_name: "Job", revenue: 10000, likelihood_pct: 1 },
    ],
    crm_deals_raw: [
      { id: "c1", client_id: clientId, matched_job_id: lostPipeId, raw_payload: { Commission: "10% N&O" } },
      { id: "c2", client_id: clientId, matched_job_id: lockedJobId, raw_payload: { Commission: "5% Staff Scheme" } },
    ],
    pulse_job_commissions: [
      { id: "a1", client_id: clientId, job_id: lockedJobId, tab_type: "confirmed", payee_type: "contractor", outgoing_item_id: expRowId, payee_display_name: "Michael Wilson", source: "manual", crm_locked: true },
    ],
  });

  const crmRes = await reconcileClientCrmCommissions({ clientId, clientName: "Crm Guard Co", supabase: stub });
  assert.equal(crmRes.createdCount, 0);
  assert.equal(stub.tables.pulse_job_commissions.length, 1);
});

test("Cat108.5: Expense projection strips stale open-month formulas & Pass A3 prefers prior-month payable over future scheduled bill", async () => {
  const { syncClientCommissionsBeforeRecalc, reconcileClientContractorCommissionBills } = await import(
    "../../services/commissionsService.js"
  );
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");

  invalidateTenantKeyInfoCache();
  const clientId = "11111111-1111-4111-8111-111111111115";
  const expRowId = "22222222-2222-4222-8222-222222222225";
  const jobId = "66666666-6666-4666-8666-666666666601";
  const commId = "77777777-7777-4777-8777-777777777701";

  const stub = createCommissionsExpenseStub({
    clients: [{ id: clientId, client_name: "Formula Guard Co", metadata: {} }],
    tenant_key_info: [{
      client_id: clientId,
      client_name: "Formula Guard Co",
      fy_start_date: "2025-04-01",
      fy_count: 3,
      key_info_extra: {
        commissions: {
          enabled: true,
          defaultExpenseCategory: "Referral fees",
          deliveryExpenseItemId: expRowId,
        },
      },
    }],
    pulse_outgoing_period_transactions: [
      { id: "pt1", client_id: clientId, period_ym: "2026-11", category: "Referral fees", supplier_desc: "N&O", net_amount: 100 },
    ],
    pulse_outgoing_items: [{
      id: expRowId,
      client_id: clientId,
      client_name: "Formula Guard Co",
      section: "expense",
      sheet_row_num: 151,
      name: "Referral fees",
      delivery_pct: 1,
      monthly_ym_amounts: { "2026-11": 100, "2027-01": 507.81 },
      monthly_amounts: { 28: 100, 30: 507.81 },
      raw_scalars: { _commissionExclusiveRow: true },
      field_formulas: { "ym:2026-11": "=99+1", "ym:2027-01": "=(6093.75/12)" },
      custom_formulas: { 28: "=99+1", 30: "=(6093.75/12)" },
      semantic_formulas: {},
    }],
    pulse_jobs: [{
      id: jobId,
      client_id: clientId,
      tab_type: "confirmed",
      customer_name: "Client A",
      job_name: "Build",
      revenue: 12187.5,
      direct_costs: 0,
      start_date: "2026-11-01",
      end_date: "2027-02-28",
    }],
    pulse_job_invoices: [
      { id: "inv1", client_id: clientId, job_id: jobId, amount: 6093.75, send_date: "15-Nov-26", days_to_pay: 0, status: "Paid", is_placeholder: false },
      { id: "inv2", client_id: clientId, job_id: jobId, amount: 6093.75, send_date: "15-Jan-27", days_to_pay: 0, status: "Draft", is_placeholder: false },
    ],
    pulse_job_commissions: [{
      id: commId,
      client_id: clientId,
      job_id: jobId,
      tab_type: "confirmed",
      payee_type: "contractor",
      outgoing_item_id: expRowId,
      payee_display_name: "Noughts & Ones",
      calc_basis: "pct_fee_revenue",
      rate_pct: 0.1,
      payment_trigger: "on_client_payment",
      timing_override_mode: "same_month",
      sort_order: 1,
    }],
    pulse_job_commission_instalments: [
      {
        id: "inst-nov",
        client_id: clientId,
        commission_id: commId,
        job_id: jobId,
        job_invoice_id: "inv1",
        instalment_index: 0,
        status: "payable",
        trigger_date: "2026-11-15",
        scheduled_ym: "2026-11",
        payment_date: "2026-11-30",
        unweighted_amount: 609.38,
        effective_amount: 609.38,
      },
      {
        id: "inst-jan",
        client_id: clientId,
        commission_id: commId,
        job_id: jobId,
        job_invoice_id: "inv2",
        instalment_index: 1,
        status: "scheduled",
        trigger_date: "2027-01-15",
        scheduled_ym: "2027-01",
        payment_date: "2027-01-31",
        unweighted_amount: 609.38,
        effective_amount: 609.38,
      },
    ],
  });

  // 1) A December Xero bill (INV-2234, 2026-12-01) must match the November payable instalment ahead of January scheduled
  const matchRes = await reconcileClientContractorCommissionBills({
    clientId,
    clientName: "Formula Guard Co",
    liveExpenseTransactions: [
      ["2026-12-01", "Noughts & Ones - Client A 4/10", 609.38, 121.88, 731.26, "INV-2234", "315 - Referral fees", "Authorised", "line-dec", ""],
    ],
    dryRun: false,
    supabase: stub,
  });
  assert.equal(matchRes.matchedCount, 1);
  const novInst = stub.tables.pulse_job_commission_instalments.find((i) => i.id === "inst-nov");
  const janInst = stub.tables.pulse_job_commission_instalments.find((i) => i.id === "inst-jan");
  assert.equal(novInst.external_bill_id, "INV-2234");
  assert.equal(novInst.status, "invoiced");
  assert.equal(novInst.scheduled_ym, "2026-12");
  assert.equal(janInst.external_bill_id || "", "");
  assert.equal(janInst.status, "scheduled");

  // 2) Projection strips open-month stale formulas (2027-01 col 30) while leaving closed actuals (2026-11 col 28) intact
  await syncClientCommissionsBeforeRecalc(stub, clientId, { clientName: "Formula Guard Co" });
  const expRowAfter = stub.tables.pulse_outgoing_items[0];
  assert.equal(expRowAfter.monthly_ym_amounts["2026-11"], 100);
  assert.equal(expRowAfter.field_formulas["ym:2026-11"], "=99+1");
  assert.equal(expRowAfter.custom_formulas[28], "=99+1");
  assert.equal(expRowAfter.monthly_ym_amounts["2026-12"], 609.38);
  assert.equal(expRowAfter.monthly_ym_amounts["2027-01"], 609.37);
  assert.equal(expRowAfter.field_formulas["ym:2027-01"], undefined);
  assert.equal(expRowAfter.custom_formulas[30], undefined);
  assert.ok(stub.tables.clients[0]?.metadata?.bridge_formula_overrides?.Outgoings?.["150:30"]);
});
