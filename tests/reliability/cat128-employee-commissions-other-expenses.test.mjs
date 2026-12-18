import test from "node:test";
import assert from "node:assert/strict";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const UK_TAX_TABLES = {
  "2026-27": {
    erNicRate: 0.15,
    erNicSecondaryThresholdAnnual: 5000,
    eeNicMainRate: 0.08,
    eeNicUpperRate: 0.02,
    eeNicPrimaryThresholdAnnual: 12570,
    eeNicUpperEarningsLimitAnnual: 50270,
    pensionEmployerRate: 0.03,
    pensionEmployeeRate: 0.05,
    pensionQualifyingLowerAnnual: 6240,
    pensionQualifyingUpperAnnual: 50270,
    personalAllowanceAnnual: 12570,
    basicRateLimitAnnual: 50270,
    higherRateLimitAnnual: 125140,
    basicTaxRate: 0.2,
    higherTaxRate: 0.4,
    additionalTaxRate: 0.45,
    studentLoanPlan2ThresholdAnnual: 28470,
    studentLoanRate: 0.09,
  },
};

function createStage1Stub(initialTables = {}) {
  const tables = {};
  for (const [k, v] of Object.entries(initialTables)) {
    tables[k] = Array.isArray(v) ? structuredClone(v) : [];
  }
  const updateCounts = new Map();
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
        if (f.op === "neq" && row?.[f.col] === f.val) return false;
        if (f.op === "in" && !(Array.isArray(f.val) && f.val.includes(row?.[f.col]))) return false;
        if (f.op === "lte" && String(row?.[f.col] ?? "") > String(f.val ?? "")) return false;
        if (f.op === "gte" && String(row?.[f.col] ?? "") < String(f.val ?? "")) return false;
        if (
          f.op === "ilike" &&
          !String(row?.[f.col] ?? "")
            .toLowerCase()
            .includes(String(f.val ?? "").replace(/%/g, "").toLowerCase())
        ) {
          return false;
        }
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
        updateCounts.set(tableName, (updateCounts.get(tableName) || 0) + 1);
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
      neq: (col, val) => { filters.push({ op: "neq", col, val }); return q; },
      in: (col, val) => { filters.push({ op: "in", col, val }); return q; },
      lte: (col, val) => { filters.push({ op: "lte", col, val }); return q; },
      gte: (col, val) => { filters.push({ op: "gte", col, val }); return q; },
      ilike: (col, val) => { filters.push({ op: "ilike", col, val }); return q; },
      order: () => q,
      range: (a, b) => { rangeBounds = [a, b]; return q; },
      limit: (n) => { limitCount = n; return q; },
      maybeSingle: () => exec().then((r) => ({ data: r.data?.[0] ?? null, error: r.error })),
      single: () => exec().then((r) => ({ data: r.data?.[0] ?? null, error: r.data?.[0] ? null : { code: "PGRST116", message: "Not found" } })),
      then: (res, rej) => exec().then(res, rej),
    };
    return q;
  }

  return {
    tables,
    updateCounts,
    from: (t) => makeQuery(t),
  };
}

test("Cat128.1: Employee commissions reclassify into bottom-up Other expenses rows with zero Op Profit, Cash, and VAT impact + 2nd-pass idempotency", async () => {
  const { syncClientCommissionsBeforeRecalc } = await import("../../services/commissionsService.js");
  const { computeSalariesRollups } = await import("../../services/calcEngine/salariesCalc.js");
  const { computeOutgoingsRollups } = await import("../../services/calcEngine/outgoingsCalc.js");
  const { computeVat } = await import("../../services/calcEngine/statementsCalc.js");
  const { computeFyCalendar, invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  invalidateTenantKeyInfoCache();

  const clientId = "12800001-0000-4000-8000-000000000001";
  const delEmpId = "12800001-0000-4000-8000-000000000101";
  const nonDelEmpId = "12800001-0000-4000-8000-000000000102";
  const jobId = "12800001-0000-4000-8000-000000000201";
  const agrDelId = "12800001-0000-4000-8000-000000000301";
  const agrNonDelId = "12800001-0000-4000-8000-000000000302";

  const stub = createStage1Stub({
    clients: [{ id: clientId, client_name: "Reclass Co", status: "live" }],
    tenant_key_info: [{
      client_id: clientId,
      client_name: "Reclass Co",
      fy_start_date: "2026-04-01",
      fy_count: 3,
      use_gross_profit_method: "Yes",
      revenue_or_income_mode: "Revenue",
      direct_costs_mode: "Contractors",
      employment_allowance_eligible: "Yes",
      employment_allowance_amount: 10500,
      paye_cycle: "Monthly",
      vat_rate: 0.2,
      vat_payment_scheme: "Accrual",
      payroll_tax_tables: UK_TAX_TABLES,
      key_info_extra: {
        commissions: { enabled: true, pnlRecognitionMode: "payout_month" },
      },
    }],
    pulse_employees: [
      {
        id: delEmpId,
        client_id: clientId,
        sheet_row_num: 4,
        employee_name: "Alice SecretName",
        role_title: "Delivery Director",
        fte_salary: 60000,
        fte: 1,
        start_date: "2025-01-01",
        end_date: "",
        delivery_pct: 1,
        student_loan_plan: "No",
        pension_pct: "Yes",
        monthly_ym_overrides: {},
        monthly_overrides: {},
        raw_scalars: {},
      },
      {
        id: nonDelEmpId,
        client_id: clientId,
        sheet_row_num: 5,
        employee_name: "Bob SecretName",
        role_title: "BD Lead",
        fte_salary: 48000,
        fte: 1,
        start_date: "2025-01-01",
        end_date: "",
        delivery_pct: 0,
        student_loan_plan: "No",
        pension_pct: "Yes",
        monthly_ym_overrides: {},
        monthly_overrides: {},
        raw_scalars: {},
      },
    ],
    pulse_outgoing_items: [
      {
        id: "12800001-0000-4000-8000-000000000401",
        client_id: clientId,
        section: "expense",
        row_type: "item",
        sheet_row_num: 126,
        name: "Software",
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_timing: "Curr",
        delivery_pct: 1,
        monthly_ym_amounts: { "2026-06": 500 },
        raw_scalars: {},
      },
      {
        id: "12800001-0000-4000-8000-000000000402",
        client_id: clientId,
        section: "expense",
        row_type: "item",
        sheet_row_num: 224,
        name: "Depreciation",
        vat_applicable: "No",
        invoice_timing: "Curr",
        payment_timing: "Curr",
        delivery_pct: 0,
        monthly_ym_amounts: { "2026-06": 100 },
        raw_scalars: {},
      },
    ],
    pulse_jobs: [{
      id: jobId,
      client_id: clientId,
      tab_type: "confirmed",
      customer_name: "Acme",
      job_name: "Launch",
      revenue: 25000,
      start_date: "2026-06-01",
      end_date: "2026-06-30",
    }],
    pulse_job_commissions: [
      {
        id: agrDelId,
        client_id: clientId,
        client_name: "Reclass Co",
        job_id: jobId,
        tab_type: "confirmed",
        payee_type: "employee",
        employee_id: delEmpId,
        payee_display_name: "Alice SecretName",
        calc_basis: "fixed_amount",
        fixed_amount: 1000,
        payment_trigger: "on_confirmation",
        timing_override_mode: "same_month",
      },
      {
        id: agrNonDelId,
        client_id: clientId,
        client_name: "Reclass Co",
        job_id: jobId,
        tab_type: "confirmed",
        payee_type: "employee",
        employee_id: nonDelEmpId,
        payee_display_name: "Bob SecretName",
        calc_basis: "fixed_amount",
        fixed_amount: 500,
        payment_trigger: "on_confirmation",
        timing_override_mode: "same_month",
      },
    ],
    pulse_job_commission_instalments: [
      {
        id: "12800001-0000-4000-8000-000000000501",
        client_id: clientId,
        commission_id: agrDelId,
        job_id: jobId,
        instalment_index: 0,
        status: "payable",
        trigger_date: "2026-06-05",
        scheduled_ym: "2026-06",
        payment_date: "2026-06-30",
        unweighted_amount: 1000,
        likelihood_pct: 1,
        effective_amount: 1000,
      },
      {
        id: "12800001-0000-4000-8000-000000000502",
        client_id: clientId,
        commission_id: agrNonDelId,
        job_id: jobId,
        instalment_index: 0,
        status: "payable",
        trigger_date: "2026-06-05",
        scheduled_ym: "2026-06",
        payment_date: "2026-06-30",
        unweighted_amount: 500,
        likelihood_pct: 1,
        effective_amount: 500,
      },
    ],
  });

  const res1 = await syncClientCommissionsBeforeRecalc(stub, clientId, { clientName: "Reclass Co" });
  assert.equal(res1.empExpenseChanged, true);
  assert.equal(res1.dirtyDomains.includes("outgoings"), true);

  const empExpDel = stub.tables.pulse_outgoing_items.find(
    (o) => o.raw_scalars?._isEmployeeCommissionExpenseRow && o.raw_scalars?._employeeCommissionBucket === "delivery"
  );
  const empExpNonDel = stub.tables.pulse_outgoing_items.find(
    (o) => o.raw_scalars?._isEmployeeCommissionExpenseRow && o.raw_scalars?._employeeCommissionBucket === "non_delivery"
  );
  assert.ok(empExpDel && empExpNonDel, "Both delivery & non-delivery Employee commissions expense rows materialized");
  // Bottom-up allocation above row 224 Depreciation -> 223 & 222
  assert.equal(empExpDel.sheet_row_num, 223);
  assert.equal(empExpNonDel.sheet_row_num, 222);
  assert.equal(empExpDel.name, "Employee commissions");
  assert.equal(empExpNonDel.name, "Employee commissions (non-delivery)");
  assert.equal(empExpDel.vat_applicable, "No");
  assert.equal(empExpDel.payment_timing, "");
  assert.equal(empExpDel.invoice_timing, "");
  // Strictly aggregate-only notes (no employee names exposed in expenses)
  const noteDel = String(empExpDel.field_notes?.["ym:2026-06"] || "");
  assert.equal(noteDel.includes("Alice SecretName"), false);
  assert.equal(noteDel.includes("Bob SecretName"), false);

  // Verify Outgoings calc engine moves net employer cost from R6/R7 -> R227/R228 with 0 Op Profit / R250 Cash / VAT diff
  const tki = stub.tables.tenant_key_info[0];
  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const salRes = computeSalariesRollups({
    employees: stub.tables.pulse_employees,
    tenantKeyInfo: tki,
    fyCalendar,
  });
  const mJun = 2; // Apr=0, May=1, Jun=2
  const srJun = salRes.monthlyRollups[mJun];
  assert.ok(srJun.empCommNetDeliveryStaffCost > 900);
  assert.ok(srJun.empCommNetNonDeliveryStaffCost > 450);

  const calcsRollups = Array.from({ length: 36 }, (_, m) => ({
    confirmed_revenue: m === mJun ? 25000 : 0,
    confirmed_direct_costs: 0,
    pipeline_revenue: 0,
    pipeline_direct_costs: 0,
  }));
  const outResWithReclass = computeOutgoingsRollups({
    outgoingItems: stub.tables.pulse_outgoing_items,
    salariesResult: salRes,
    calcsRollups,
    tenantKeyInfo: tki,
    fyCalendar,
  });
  const outResWithoutReclass = computeOutgoingsRollups({
    outgoingItems: stub.tables.pulse_outgoing_items.filter((o) => !o.raw_scalars?._isEmployeeCommissionExpenseRow),
    salariesResult: salRes,
    calcsRollups,
    tenantKeyInfo: tki,
    fyCalendar,
  });

  // Salaries!R62/R63 untouched; Outgoings!R6 & R7 reduced; R227 & R228 increased identically; Pre-PS Op Profit R233 invariant
  assert.equal(Math.round((outResWithReclass.R6[mJun] + outResWithReclass.R227[mJun]) * 100), Math.round((outResWithoutReclass.R6[mJun] + outResWithoutReclass.R227[mJun]) * 100));
  assert.equal(Math.round((outResWithReclass.R7[mJun] + outResWithReclass.R228[mJun]) * 100), Math.round((outResWithoutReclass.R7[mJun] + outResWithoutReclass.R228[mJun]) * 100));
  assert.ok(outResWithReclass.R6[mJun] < outResWithoutReclass.R6[mJun]);
  assert.ok(outResWithReclass.R227[mJun] > outResWithoutReclass.R227[mJun]);
  assert.equal(Math.round(outResWithReclass.R233[mJun] * 100), Math.round(outResWithoutReclass.R233[mJun] * 100));
  // Cash-neutral & VAT-neutral
  assert.equal(outResWithReclass.R250[mJun], outResWithoutReclass.R250[mJun]);
  const vatWith = computeVat({ outgoingsResult: outResWithReclass, calcsRollups, tenantKeyInfo: tki, fyCalendar });
  const vatWithout = computeVat({ outgoingsResult: outResWithoutReclass, calcsRollups, tenantKeyInfo: tki, fyCalendar });
  assert.equal(vatWith.rows.R5[mJun], vatWithout.rows.R5[mJun]);
  assert.equal(vatWith.rows.R19[mJun], vatWithout.rows.R19[mJun]);

  // 2nd-pass sync performs ZERO pulse_outgoing_items updates
  stub.updateCounts.clear();
  const res2 = await syncClientCommissionsBeforeRecalc(stub, clientId, { clientName: "Reclass Co" });
  assert.equal(stub.updateCounts.get("pulse_outgoing_items") || 0, 0);
  assert.deepEqual(res2.dirtyDomains, []);

  // Deleting agreements removes system employee commission expense rows cleanly
  stub.tables.pulse_job_commissions = [];
  await syncClientCommissionsBeforeRecalc(stub, clientId, { clientName: "Reclass Co" });
  assert.equal(stub.tables.pulse_outgoing_items.some((o) => o.raw_scalars?._isEmployeeCommissionExpenseRow), false);
});

test("Cat128.2: Outgoings mode (use_gross_profit_method = No) reclassifies gross employer commission cost from R6 to R227 with invariant Op Profit", async () => {
  const { computeSalariesRollups } = await import("../../services/calcEngine/salariesCalc.js");
  const { computeOutgoingsRollups } = await import("../../services/calcEngine/outgoingsCalc.js");
  const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");

  const tki = {
    fy_start_date: "2026-04-01",
    fy_count: 3,
    use_gross_profit_method: "No",
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Pass-through",
    employment_allowance_eligible: "No",
    paye_cycle: "Monthly",
    payroll_tax_tables: UK_TAX_TABLES,
  };
  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const employees = [
    {
      id: "e1",
      sheet_row_num: 4,
      employee_name: "Staff Member",
      fte_salary: 48000,
      fte: 1,
      delivery_pct: 1,
      student_loan_plan: "No",
      pension_pct: "No",
      monthly_ym_overrides: {},
      raw_scalars: {},
    },
    {
      id: "e2",
      sheet_row_num: 5,
      employee_name: "Employee commissions (delivery)",
      fte_salary: 0,
      fte: 0,
      delivery_pct: 1,
      student_loan_plan: "No",
      pension_pct: "No",
      monthly_ym_overrides: { "2026-05:salary": 1000, "2026-05:er_nic": 150, "2026-05:er_pension": 30 },
      raw_scalars: { _isSystemCommissionRow: true, _commissionDeliveryBucket: "delivery" },
    },
  ];
  const salRes = computeSalariesRollups({ employees, tenantKeyInfo: tki, fyCalendar });
  const mMay = 1;
  assert.equal(salRes.monthlyRollups[mMay].empCommGrossStaffCost, 1180);

  const calcsRollups = Array.from({ length: 36 }, (_, m) => ({
    confirmed_revenue: m === mMay ? 15000 : 0,
    confirmed_direct_costs: 0,
    pipeline_revenue: 0,
    pipeline_direct_costs: 0,
  }));
  const empCommItem = {
    id: "o-emp",
    section: "expense",
    row_type: "item",
    sheet_row_num: 223,
    name: "Employee commissions",
    vat_applicable: "No",
    invoice_timing: "",
    payment_timing: "",
    delivery_pct: 1,
    monthly_ym_amounts: { "2026-05": 1180 },
    raw_scalars: { _isEmployeeCommissionExpenseRow: true, _employeeCommissionBucket: "delivery" },
  };
  const withRow = computeOutgoingsRollups({ outgoingItems: [empCommItem], salariesResult: salRes, calcsRollups, tenantKeyInfo: tki, fyCalendar });
  const withoutRow = computeOutgoingsRollups({ outgoingItems: [], salariesResult: salRes, calcsRollups, tenantKeyInfo: tki, fyCalendar });

  assert.equal(withRow.R6[mMay], withoutRow.R6[mMay] - 1180);
  assert.equal(withRow.R7[mMay], "");
  assert.equal(withRow.R227[mMay], withoutRow.R227[mMay] + 1180);
  assert.equal(Math.round(withRow.R233[mMay] * 100), Math.round(withoutRow.R233[mMay] * 100));
});

test("Cat128.3: Portal Staff & Other expenses breakdowns exclude Employee commissions from Salaries and synthesize clean Other expenses item", async () => {
  const { buildDeepDiveData } = await import("../../services/deepDiveHelper.js");
  const { buildPerformanceExpansionNodes } = await import("../../services/performanceExpansionHelper.js");

  const keyData = {
    currencySymbol: "£",
    thousandsSeparator: ",",
    salaries: {
      staff: [
        { rowNumber: 4, name: "Regular Staff", role: "Consultant", deliveryPct: "100%", actualAnnualCost: 36000, isSystemCommissionRow: false },
        { rowNumber: 5, name: "Employee commissions (delivery)", role: "Auto-calculated commissions", deliveryPct: "100%", actualAnnualCost: 0, isSystemCommissionRow: true },
      ],
      monthHeaders: ["Name", "Role", "FTE", "Base", "Start", "End", "Del%", "SL", "Pen%", "Total", "", "May 26", "EE", "ER", "SL", "EEP", "ERP", "PAYE"],
      deepDive: [
        ["Regular Staff", "Consultant", "", "", "", "", "100%", "", "", "", "", "3000", "0", "300", "0", "0", "100", "0"],
        ["Employee commissions (delivery)", "Auto-calculated commissions", "", "", "", "", "100%", "", "", "", "", "500", "0", "75", "0", "0", "15", "0"],
      ],
    },
    outgoings: {
      headers: { 1: ["Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26", "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27"] },
      expenses: [
        { name: "Software", isDelivery: true, rawAllocations: { 1: [0, 200, ...Array(10).fill(0)] } },
        { name: "Employee commissions", isDelivery: true, isSystemRow: true, rawAllocations: { 1: [0, 590, ...Array(10).fill(0)] } },
      ],
      contractors: [],
      dividends: [],
      transactionsByMonth: {},
    },
    outgoingsMeta: {
      salariesDel: { 0: [0, 3400, ...Array(10).fill(0)] },
      salariesNonDel: { 0: [0, 0, ...Array(10).fill(0)] },
    },
  };

  // Staff costs deep-dive excludes Employee commissions & shows £0 fake EA diff
  const staffDd = buildDeepDiveData({
    ddType: "staffDel",
    periodLabel: "May 26",
    monthIndex: 1,
    cellValue: "£3,400",
    yearIndex: 1,
    targetDate: new Date(2026, 4, 1),
    keyData,
  });
  const salSec = staffDd.sections.find((s) => s.key === "salaries");
  assert.equal(salSec.items.length, 1);
  assert.equal(salSec.items[0].name, "Regular Staff");
  assert.equal(salSec.items[0].amount, 3400);

  // Staff inline expansion excludes Employee commissions too
  const staffNodes = buildPerformanceExpansionNodes({
    expType: "staffDel",
    headerMonths: keyData.outgoings.headers[1],
    parentMonthlyValues: [0, 3400, ...Array(10).fill(0)],
    parentTotalValue: 3400,
    yearIdx: 1,
    keyData,
  });
  const empNodeLabels = staffNodes.find((n) => n.key.includes("salaries")).children.map((c) => c.label);
  assert.equal(empNodeLabels.some((l) => /Employee commissions/i.test(l)), false);

  // Other expenses deep-dive surfaces Employee commissions with aggregate System txn (Senior Restricted visible, zero employee names)
  const expDd = buildDeepDiveData({
    ddType: "expDel",
    periodLabel: "May 26",
    monthIndex: 1,
    cellValue: "£790",
    yearIndex: 1,
    targetDate: new Date(2026, 4, 1),
    keyData,
    isRestricted: true,
  });
  const empCommExp = expDd.items.find((it) => it.name === "Employee commissions");
  assert.ok(empCommExp);
  assert.equal(empCommExp.amount, 590);
  assert.equal(empCommExp.transactions[0]?.supplier, "Employee commissions (from Commissions)");
  assert.equal(empCommExp.transactions[0]?.ref, "System");
});

test("Cat128.4: Accounting Cross-Check bridges reclassified Employee commissions between Xero PAYE wages and Pulse Other expenses with £0.00 variance", async () => {
  const { evaluateClientAccountingCrossCheck } = await import("../../services/accountingCrossCheckService.js");
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  invalidateTenantKeyInfoCache();

  const clientId = "12800004-0000-4000-8000-000000000001";
  const fyMonthsZero = Array(12).fill(0);
  const perfRow = (rowIndex, mayVal) => {
    const fy0 = [...fyMonthsZero];
    fy0[1] = mayVal;
    return {
      client_id: clientId,
      statement_type: "performance",
      row_index: rowIndex,
      fy_months_by_index: { 0: fy0, 1: fyMonthsZero, 2: fyMonthsZero },
      fy1_months: fy0,
      fy2_months: fyMonthsZero,
      fy3_months: fyMonthsZero,
    };
  };

  // Regular staff = £4,000; Xero Employee Salaries includes £400 delivery + £200 non-delivery commissions (£4,600 total)
  // Pulse reclassifies Employee commissions into Other expenses (CoS R31 = £400, OH R41 = £200) -> Staff costs R29 = £4,000, R40 = £0
  const stub = createStage1Stub({
    clients: [{ id: clientId, client_name: "CC Reclass Co", status: "live", accounting_tool: "xero" }],
    tenant_key_info: [{
      client_id: clientId,
      client_name: "CC Reclass Co",
      fy_start_date: "2026-04-01",
      fy_count: 3,
      use_gross_profit_method: "Yes",
      revenue_or_income_mode: "Revenue",
      direct_costs_mode: "Contractors",
      vat_payment_scheme: "Accrual",
      accounting_category_mappings: {
        revenue: ["Sales"],
        cosStaffCosts: ["Employee Salaries"],
        nonCosStaffCosts: [],
        corporationTax: [],
        depreciation: [],
        otherCostOfSale: [],
        nonOperatingIncome: [],
        nonOperatingExpenses: [],
        ignore: [],
      },
      connector_state: {
        pl_headers: ["Description", "April 2026", "May 2026"],
        year0_pl_headers: [],
      },
    }],
    pulse_financial_statements: [
      perfRow(2, "Actual"),
      perfRow(26, 10000), // Total Revenue
      perfRow(5, 10000),  // Confirmed Revenue
      perfRow(29, 4000),  // CoS Staff (pure non-commission)
      perfRow(30, 0),     // Contractors CoS
      perfRow(31, 400),   // Other expenses CoS (Employee commissions delivery)
      perfRow(40, 0),     // OH Staff
      perfRow(41, 200),   // OH Expenses (Employee commissions non-delivery)
      perfRow(47, 5400),  // Pulse Op Profit = 10000 - 4400 - 200
    ],
    accounting_pl_lines: [
      { id: "pl-h", client_id: clientId, source_tab: "PLFromApp", sheet_row_num: 1, row_kind: "header", section: "", account_name: "", monthly_amounts: ["Apr-26", "May-26"], synced_at: "2026-06-15T12:00:00Z" },
      { id: "pl-s1", client_id: clientId, source_tab: "PLFromApp", sheet_row_num: 2, row_kind: "section", section: "Income", account_name: "Income", monthly_amounts: [], synced_at: "2026-06-15T12:00:00Z" },
      { id: "pl-a1", client_id: clientId, source_tab: "PLFromApp", sheet_row_num: 3, row_kind: "account", section: "Income", account_name: "Sales", monthly_amounts: [0, 10000], synced_at: "2026-06-15T12:00:00Z" },
      { id: "pl-s2", client_id: clientId, source_tab: "PLFromApp", sheet_row_num: 4, row_kind: "section", section: "Less Cost of Sales", account_name: "Less Cost of Sales", monthly_amounts: [], synced_at: "2026-06-15T12:00:00Z" },
      { id: "pl-a2", client_id: clientId, source_tab: "PLFromApp", sheet_row_num: 5, row_kind: "account", section: "Less Cost of Sales", account_name: "Employee Salaries", monthly_amounts: [0, 4600], synced_at: "2026-06-15T12:00:00Z" },
      { id: "pl-s3", client_id: clientId, source_tab: "PLFromApp", sheet_row_num: 6, row_kind: "section", section: "Less Operating Expenses", account_name: "Less Operating Expenses", monthly_amounts: [], synced_at: "2026-06-15T12:00:00Z" },
    ],
    accounting_invoices: [
      { id: "ai-1", client_id: clientId, issue_date: "2026-05-10", sub_total: 10000, status: "AUTHORISED" },
    ],
    pulse_jobs: [{ id: "j1", client_id: clientId, tab_type: "confirmed", customer_name: "C", job_name: "P", start_date: "2026-05-01", end_date: "2026-05-31", sheet_row_num: 2 }],
    pulse_job_invoices: [{ id: "inv1", client_id: clientId, job_id: "j1", amount: 10000, invoice_ref: "INV-1", send_date: "2026-05-10", status: "Paid", of_which_recharged: 0, is_placeholder: false }],
    pulse_job_period_recognitions: [{ id: "rec1", client_id: clientId, scenario_id: "base", job_id: "j1", tab_type: "confirmed", period_ym: "2026-05", recognised_revenue: 10000, recognised_direct_cost: 0 }],
    pulse_outgoing_items: [
      {
        id: "o-emp-del",
        client_id: clientId,
        section: "expense",
        row_type: "item",
        sheet_row_num: 223,
        name: "Employee commissions",
        delivery_pct: 1,
        monthly_ym_amounts: { "2026-05": 400 },
        raw_scalars: { _isEmployeeCommissionExpenseRow: true, _employeeCommissionBucket: "delivery" },
      },
      {
        id: "o-emp-nondel",
        client_id: clientId,
        section: "expense",
        row_type: "item",
        sheet_row_num: 222,
        name: "Employee commissions (non-delivery)",
        delivery_pct: 0,
        monthly_ym_amounts: { "2026-05": 200 },
        raw_scalars: { _isEmployeeCommissionExpenseRow: true, _employeeCommissionBucket: "non_delivery" },
      },
    ],
  });

  const ccRes = await evaluateClientAccountingCrossCheck(
    { clientId, clientName: "CC Reclass Co" },
    { supabase: stub, nowDate: new Date("2026-06-15T12:00:00Z") }
  );
  const may = ccRes.months.find((m) => m.ym === "2026-05");
  assert.ok(may);
  assert.equal(may.cells.operating_profit_residual.variance, 0);
  assert.equal(may.cells.operating_profit_residual.status, "aligned");
  assert.equal(may.cells.staff_costs.pulseAmount, 4600);
  assert.equal(may.cells.staff_costs.accountingAmount, 4600);
  assert.equal(may.cells.staff_costs.status, "aligned");
  assert.equal(may.cells.direct_costs_billed.pulseAmount, 0);
  assert.equal(may.cells.direct_costs_billed.status, "aligned");
  assert.equal(may.cells.overheads_expenses.pulseAmount, 0);
  assert.equal(may.cells.overheads_expenses.status, "aligned");
  assert.equal((may.overheadCategoryRows || []).some((r) => /employee commissions/i.test(r.category || "")), false);
});

test("Cat128.5: Google Sheet Bridge Outgoings!R6:R7 formula helper is idempotent and Expense/Budget guards protect system rows", async () => {
  const { buildOutboundEmployeeCommissionSalaryRowFormulaRanges } = await import("../../services/clientSheetBridgeService.js");
  const {
    isEmployeeCommissionExpenseLabel,
    isEmployeeCommissionOutgoingRow,
    isSystemManagedCommissionExpenseLabel,
    isSystemManagedCommissionOutgoingRow,
  } = await import("../../utils/outgoingFyVisibilityHelpers.js");

  const firstPass = buildOutboundEmployeeCommissionSalaryRowFormulaRanges([]);
  assert.equal(firstPass.length, 3);
  assert.deepEqual(firstPass.map((r) => r.range), [
    "'Outgoings'!G6:R7",
    "'Outgoings'!V6:AG7",
    "'Outgoings'!AK6:AV7",
  ]);
  assert.ok(firstPass[0].values[0][0].includes("Employee commissions"));
  assert.ok(firstPass[0].values[1][0].includes("Employee commissions"));

  // Build simulated Outgoings sheet formula grid matching firstPass and confirm 2nd pass emits 0 updates
  const formulasGrid = Array.from({ length: 10 }, () => []);
  const colStarts = [6, 21, 36];
  firstPass.forEach((band, bIdx) => {
    for (let c = 0; c < 12; c++) {
      formulasGrid[5][colStarts[bIdx] + c] = band.values[0][c];
      formulasGrid[6][colStarts[bIdx] + c] = band.values[1][c];
    }
  });
  const secondPass = buildOutboundEmployeeCommissionSalaryRowFormulaRanges(formulasGrid);
  assert.deepEqual(secondPass, []);

  assert.equal(isEmployeeCommissionExpenseLabel("Employee commissions"), true);
  assert.equal(isEmployeeCommissionExpenseLabel("Employee commissions (non-delivery)"), true);
  assert.equal(isEmployeeCommissionExpenseLabel("Referral fees"), false);
  assert.equal(isSystemManagedCommissionExpenseLabel("Employee commissions"), true);
  assert.equal(isSystemManagedCommissionExpenseLabel("Commission phasing"), true);
  assert.equal(isEmployeeCommissionOutgoingRow({ name: "Any", raw_scalars: { _isEmployeeCommissionExpenseRow: true } }), true);
  assert.equal(isSystemManagedCommissionOutgoingRow({ name: "Employee commissions (non-delivery)", raw_scalars: {} }), true);
});
