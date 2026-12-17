import test from "node:test";
import assert from "node:assert/strict";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

function createCommissionsPhasingStub(initialTables = {}) {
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
        if (f.op === "neq" && row?.[f.col] === f.val) return false;
        if (f.op === "in" && !(Array.isArray(f.val) && f.val.includes(row?.[f.col]))) return false;
        if (f.op === "lte" && String(row?.[f.col] ?? "") > String(f.val ?? "")) return false;
        if (f.op === "gte" && String(row?.[f.col] ?? "") < String(f.val ?? "")) return false;
        if (f.op === "ilike" && !String(row?.[f.col] ?? "").toLowerCase().includes(String(f.val ?? "").replace(/%/g, "").toLowerCase())) {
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
      insert: (r) => {
        op = "insert";
        payload = r;
        return q;
      },
      upsert: (r, opts = {}) => {
        op = "upsert";
        payload = r;
        upsertCols = String(opts?.onConflict || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        return q;
      },
      update: (p) => {
        op = "update";
        patch = p;
        return q;
      },
      delete: () => {
        op = "delete";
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
      in: (col, val) => {
        filters.push({ op: "in", col, val });
        return q;
      },
      lte: (col, val) => {
        filters.push({ op: "lte", col, val });
        return q;
      },
      gte: (col, val) => {
        filters.push({ op: "gte", col, val });
        return q;
      },
      ilike: (col, val) => {
        filters.push({ op: "ilike", col, val });
        return q;
      },
      not: () => q,
      is: () => q,
      order: () => q,
      range: (a, b) => {
        rangeBounds = [a, b];
        return q;
      },
      limit: (n) => {
        limitCount = n;
        return q;
      },
      maybeSingle: () => exec().then((r) => ({ data: r.data?.[0] ?? null, error: r.error })),
      single: () =>
        exec().then((r) => ({
          data: r.data?.[0] ?? null,
          error: r.data?.[0] ? null : { code: "PGRST116", message: "Not found" },
        })),
      then: (res, rej) => exec().then(res, rej),
    };
    return q;
  }

  return { tables, from: (t) => makeQuery(t) };
}

test("Cat122.1: Pure P&L spread matches Pulse revenue spread rules (EvenByMonth, EvenByDay, [Split], Retainers) & normalizes config", async () => {
  const {
    normalizeClientCommissionsConfig,
    computeAgreementJobDurationPnlSpread,
  } = await import("../../services/commissionsScheduleEngine.js");

  assert.equal(normalizeClientCommissionsConfig({}).pnlRecognitionMode, "job_duration");
  assert.equal(normalizeClientCommissionsConfig({ pnlRecognitionMode: "payout_month" }).pnlRecognitionMode, "payout_month");
  assert.equal(normalizeClientCommissionsConfig({ pnlRecognitionMode: "invalid" }).pnlRecognitionMode, "job_duration");

  // 1. EvenByMonth across 3 months
  const evenMonthRes = computeAgreementJobDurationPnlSpread({
    agreement: { id: "a1", tab_type: "confirmed" },
    instalments: [{ id: "i1", commission_id: "a1", status: "payable", effective_amount: 1200, scheduled_ym: "2026-06" }],
    job: {
      id: "j1",
      tab_type: "confirmed",
      job_type: "Project",
      start_date: "2026-06-15",
      end_date: "2026-08-10",
    },
    tenantKeyInfo: { revenue_spread_method: "EvenByMonth", uneven_split: "Yes" },
    todayYmd: "2026-06-20",
  });
  assert.equal(evenMonthRes.methodUsed, "even_by_month");
  assert.deepEqual(Object.fromEntries(evenMonthRes.byYm), {
    "2026-06": 400,
    "2026-07": 400,
    "2026-08": 400,
  });

  // 2. EvenByDay proportional overlap
  const evenDayRes = computeAgreementJobDurationPnlSpread({
    agreement: { id: "a2", tab_type: "confirmed" },
    instalments: [{ id: "i2", commission_id: "a2", status: "scheduled", effective_amount: 900, scheduled_ym: "2026-07" }],
    job: {
      id: "j2",
      tab_type: "confirmed",
      job_type: "Project",
      start_date: "2026-06-21", // 10 days in June (21..30)
      end_date: "2026-07-20",   // 20 days in July (1..20)
    },
    tenantKeyInfo: { revenue_spread_method: "EvenByDay", uneven_split: "Yes" },
    todayYmd: "2026-06-20",
  });
  assert.equal(evenDayRes.methodUsed, "even_by_day");
  assert.deepEqual(Object.fromEntries(evenDayRes.byYm), {
    "2026-06": 300,
    "2026-07": 600,
  });

  // 3. [Split] uneven split weighted proportionally
  const splitRes = computeAgreementJobDurationPnlSpread({
    agreement: { id: "a3", tab_type: "confirmed" },
    instalments: [{ id: "i3", commission_id: "a3", status: "payable", effective_amount: 1000, scheduled_ym: "2026-06" }],
    job: {
      id: "j3",
      tab_type: "confirmed",
      job_type: "Project",
      start_date: "2026-06-01",
      end_date: "2026-08-31",
      uneven_split: "[Split] Jun-26: 1000, Jul-26: 2000, Aug-26: 7000",
    },
    tenantKeyInfo: { revenue_spread_method: "EvenByMonth", uneven_split: "Yes" },
    todayYmd: "2026-06-20",
  });
  assert.equal(splitRes.methodUsed, "uneven_split");
  assert.deepEqual(Object.fromEntries(splitRes.byYm), {
    "2026-06": 100,
    "2026-07": 200,
    "2026-08": 700,
  });

  // 4a. Ongoing retainer by service period
  const retOngoingRes = computeAgreementJobDurationPnlSpread({
    agreement: { id: "a4", retainer_series_id: "rs1", retainer_duration_mode: "ongoing" },
    instalments: [
      { id: "ri1", commission_id: "a4", retainer_period_id: "rp1", status: "payable", effective_amount: 250, scheduled_ym: "2026-07" },
      { id: "ri2", commission_id: "a4", retainer_period_id: "rp2", status: "scheduled", effective_amount: 250, scheduled_ym: "2026-08" },
    ],
    retainerSeries: { id: "rs1", duration_mode: "ongoing" },
    retainerPeriods: [
      { id: "rp1", period_ym: "2026-06", start_date: "2026-06-01" },
      { id: "rp2", period_ym: "2026-07", start_date: "2026-07-01" },
    ],
    todayYmd: "2026-06-20",
  });
  assert.equal(retOngoingRes.methodUsed, "retainer_period");
  assert.deepEqual(Object.fromEntries(retOngoingRes.byYm), {
    "2026-06": 250,
    "2026-07": 250,
  });

  // 4b. One-off retainer finder's fee spread evenly across all periods
  const retOneOffRes = computeAgreementJobDurationPnlSpread({
    agreement: { id: "a5", retainer_series_id: "rs2", retainer_duration_mode: "one_off" },
    instalments: [{ id: "ri3", commission_id: "a5", status: "payable", effective_amount: 1200, scheduled_ym: "2026-06" }],
    retainerSeries: { id: "rs2", duration_mode: "one_off" },
    retainerPeriods: [
      { id: "rp10", period_index: 1, period_ym: "2026-06" },
      { id: "rp11", period_index: 2, period_ym: "2026-07" },
      { id: "rp12", period_index: 3, period_ym: "2026-08" },
    ],
    todayYmd: "2026-06-20",
  });
  assert.equal(retOneOffRes.methodUsed, "retainer_one_off");
  assert.deepEqual(Object.fromEntries(retOneOffRes.byYm), {
    "2026-06": 400,
    "2026-07": 400,
    "2026-08": 400,
  });
});

test("Cat122.2: External payee job_duration phases closed+open P&L, handles late bills, keeps VAT/Cash R17 payout-aligned & reverts cleanly", async () => {
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  const {
    upsertClientJobCommission,
    reconcileClientContractorCommissionBills,
    saveClientCommissionsSettings,
    loadClientCommissionsPayload,
    isSystemCommissionPhasingExpenseRow,
  } = await import("../../services/commissionsService.js");
  const { computeOutgoingsRollups } = await import("../../services/calcEngine/outgoingsCalc.js");
  const { computeVat } = await import("../../services/calcEngine/statementsCalc.js");
  const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");

  invalidateTenantKeyInfoCache();
  const clientId = "11111111-1111-4111-8111-111111111222";
  const expDelId = "22222222-2222-4222-8222-222222222201";
  const expNonDelId = "22222222-2222-4222-8222-222222222202";
  const jobId1 = "33333333-3333-4333-8333-333333333201";
  const jobId2 = "33333333-3333-4333-8333-333333333202";

  const stub = createCommissionsPhasingStub({
    tenant_key_info: [{
      client_id: clientId,
      client_name: "Phasing Co",
      fy_start_date: "2026-04-01",
      fy_count: 3,
      revenue_spread_method: "EvenByMonth",
      uneven_split: "Yes",
      key_info_extra: {
        commissions: {
          enabled: true,
          pnlRecognitionMode: "job_duration",
          defaultExpenseCategory: "Referral fees",
          deliveryExpenseItemId: expDelId,
          nonDeliveryExpenseItemId: expNonDelId,
          contractorLagDays: 0,
        },
      },
    }],
    pulse_vat_period_actuals: [
      { client_id: clientId, period_ym: "2026-04", is_reconciled: true },
    ],
    pulse_outgoing_items: [
      {
        id: expDelId,
        client_id: clientId,
        client_name: "Phasing Co",
        section: "expense",
        row_type: "item",
        sheet_row_num: 151,
        sort_order: 151,
        name: "Referral fees",
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_timing: "Curr",
        delivery_pct: 1,
        monthly_ym_amounts: { "2026-04": 0 },
        monthly_amounts: {},
        raw_scalars: { _commissionExclusiveRow: true },
        field_notes: {},
        cell_notes: {},
      },
      {
        id: expNonDelId,
        client_id: clientId,
        client_name: "Phasing Co",
        section: "expense",
        row_type: "item",
        sheet_row_num: 152,
        sort_order: 152,
        name: "Referral fees (non-delivery)",
        vat_applicable: "No",
        invoice_timing: "Curr",
        payment_timing: "Curr",
        delivery_pct: 0,
        monthly_ym_amounts: { "2026-04": 0 },
        monthly_amounts: {},
        raw_scalars: { _commissionExclusiveRow: true },
        field_notes: {},
        cell_notes: {},
      },
    ],
    pulse_jobs: [
      {
        id: jobId1,
        client_id: clientId,
        tab_type: "confirmed",
        customer_name: "Acme",
        job_name: "Q1 Build",
        revenue: 12000,
        start_date: "2026-04-01",
        end_date: "2026-06-30", // 3 months: Apr (closed), May (open), Jun (open)
        date_confirmed: "2026-04-02",
      },
      {
        id: jobId2,
        client_id: clientId,
        tab_type: "confirmed",
        customer_name: "Beta",
        job_name: "NonDel Deal",
        revenue: 6000,
        start_date: "2026-05-01",
        end_date: "2026-06-30", // 2 months: May, Jun
        date_confirmed: "2026-05-01",
      },
    ],
    pulse_job_invoices: [
      { id: "44444444-4444-4444-8444-444444444201", client_id: clientId, job_id: jobId1, accounting_invoice_id: "77777777-7777-4777-8777-777777777201", amount: 12000, send_date: "2026-04-05" },
      { id: "44444444-4444-4444-8444-444444444202", client_id: clientId, job_id: jobId2, accounting_invoice_id: "77777777-7777-4777-8777-777777777202", amount: 6000, send_date: "2026-05-05" },
    ],
    accounting_invoices: [
      { id: "77777777-7777-4777-8777-777777777201", client_id: clientId, status: "PAID", total: 12000, amount_due: 0, amount_paid: 12000, issue_date: "2026-04-05", due_date: "2026-04-20", fully_paid_date: "2026-04-10" },
      { id: "77777777-7777-4777-8777-777777777202", client_id: clientId, status: "PAID", total: 6000, amount_due: 0, amount_paid: 6000, issue_date: "2026-05-05", due_date: "2026-05-20", fully_paid_date: "2026-05-15" },
    ],
    pulse_cash_adjustments: [
      {
        // Pre-existing manual user cash adjustment on Row 17 for 2026-05 that must remain intact
        id: "55555555-5555-4555-8555-555555555201",
        client_id: clientId,
        client_name: "Phasing Co",
        sheet_row_num: 17,
        sheet_col_idx: 7,
        period_ym: "2026-05",
        line_key: "Other expenses adjustment",
        raw_value: "=250",
        numeric_value: 250,
        formula: "=250",
        cell_note: "Manual reserve adjustment",
      },
    ],
  });

  // Delivery commission: £1,200 fixed payable in closed 2026-04 (unbilled -> carried into 2026-05)
  await upsertClientJobCommission({
    clientId,
    clientName: "Phasing Co",
    supabase: stub,
    payload: {
      jobId: jobId1,
      payeeType: "contractor",
      expenseItemId: expDelId,
      costType: "delivery",
      externalPayeeName: "Partner Del",
      calcBasis: "fixed_amount",
      fixedAmount: 1200,
      paymentTrigger: "on_client_payment",
    },
  });

  // Non-delivery commission: £600 fixed payable in 2026-05 across May-Jun (£300/mo)
  await upsertClientJobCommission({
    clientId,
    clientName: "Phasing Co",
    supabase: stub,
    payload: {
      jobId: jobId2,
      payeeType: "contractor",
      expenseItemId: expNonDelId,
      costType: "non_delivery",
      externalPayeeName: "Partner NonDel",
      calcBasis: "fixed_amount",
      fixedAmount: 600,
      paymentTrigger: "on_client_payment",
    },
  });

  const phasingDel = stub.tables.pulse_outgoing_items.find((o) => o.name === "Commission phasing");
  const phasingNonDel = stub.tables.pulse_outgoing_items.find((o) => o.name === "Commission phasing (non-delivery)");
  assert.ok(phasingDel && isSystemCommissionPhasingExpenseRow(phasingDel));
  assert.ok(phasingNonDel && isSystemCommissionPhasingExpenseRow(phasingNonDel));
  assert.equal(phasingDel.vat_applicable, "No");
  assert.equal(phasingDel.payment_timing, "Curr");
  assert.equal(phasingDel.delivery_pct, 1);
  assert.equal(phasingNonDel.delivery_pct, 0);

  // Delivery: Referral fees has 2026-04: 0 (closed), 2026-05: 1200 (carry-forward), 2026-06: 0
  // Commission phasing must be: 2026-04: +400, 2026-05: -800 (= 400 - 1200), 2026-06: +400
  const refDel = stub.tables.pulse_outgoing_items.find((o) => o.id === expDelId);
  assert.equal(refDel.monthly_ym_amounts["2026-04"], 0); // Closed actual untouched!
  assert.equal(refDel.monthly_ym_amounts["2026-05"], 1200);
  assert.equal(phasingDel.monthly_ym_amounts["2026-04"], 400);
  assert.equal(phasingDel.monthly_ym_amounts["2026-05"], -800);
  assert.equal(phasingDel.monthly_ym_amounts["2026-06"], 400);

  // Non-delivery: Referral fees (non-del) has 2026-05: 600, 2026-06: 0 -> phasing: 2026-05: -300, 2026-06: +300
  assert.equal(phasingNonDel.monthly_ym_amounts["2026-05"], -300);
  assert.equal(phasingNonDel.monthly_ym_amounts["2026-06"], 300);

  // VAT check via computeVat: Commission phasing (`vat_applicable = "No"`) adds zero VAT to input VAT!
  const fyCal = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const outRollup = computeOutgoingsRollups({
    outgoingItems: stub.tables.pulse_outgoing_items,
    tenantKeyInfo: stub.tables.tenant_key_info[0],
    fyCalendar: fyCal,
    salariesResult: { monthlyRollups: fyCal.months.map(() => ({})) },
  });
  const vatRes = computeVat({
    outgoingsResult: outRollup,
    tenantKeyInfo: stub.tables.tenant_key_info[0],
    fyCalendar: fyCal,
  });
  const mayIdx = fyCal.months.findIndex((m) => m.ym === "2026-05");
  const junIdx = fyCal.months.findIndex((m) => m.ym === "2026-06");
  // VAT in May comes solely from £1,200 Referral fees (20% = £240), not from Commission phasing (-£800/-£300)
  assert.equal(vatRes.rows.R5[mayIdx], 240);
  assert.equal(vatRes.rows.R5[junIdx], 0);
  assert.equal(vatRes.rows.R19[mayIdx], 240);
  assert.equal(vatRes.rows.R19[junIdx], 0);

  // Cash Row 17 checks:
  // Total external phasing in 2026-05 = -800 + (-300) = -1100 -> manual `=250` becomes `=250-(1100)` (-850)
  // Total external phasing in 2026-06 = +400 + 300 = +700 -> Cash Row 17 insert = +700
  const r17May = stub.tables.pulse_cash_adjustments.find((r) => r.sheet_row_num === 17 && r.period_ym === "2026-05");
  const r17Jun = stub.tables.pulse_cash_adjustments.find((r) => r.sheet_row_num === 17 && r.period_ym === "2026-06");
  assert.equal(r17May.formula, "=250-(1100)");
  assert.equal(r17May.raw_value, -850);
  assert.equal(r17May.numeric_value, -850);
  assert.match(r17May.cell_note, /^Manual reserve adjustment\n\[Auto Commission Cash: -1100\.00\]$/);
  assert.equal(r17Jun.numeric_value, 700);

  // Payload hides system phasing rows from assignable expenseCategories
  const payload = await loadClientCommissionsPayload({ clientId, clientName: "Phasing Co", supabase: stub });
  assert.equal(payload.expenseCategories.some((c) => isSystemCommissionPhasingExpenseRow(c)), false);

  // Simulate late Xero bill arriving in 2026-05 for Partner Del's £1,200 (after Apr & May are closed)
  stub.tables.pulse_vat_period_actuals.push(
    { client_id: clientId, period_ym: "2026-05", is_reconciled: true }
  );
  refDel.monthly_ym_amounts["2026-05"] = 1200; // Actual Xero bill arrived in May
  await reconcileClientContractorCommissionBills({
    clientId,
    clientName: "Phasing Co",
    supabase: stub,
    liveExpenseTransactions: [
      ["2026-05-18", "Partner Del - Q1 Build", 1200, 240, 1440, "XERO-BILL-99", "Referral fees", "Paid", "line-1", "2026-05-25"],
    ],
  });
  const delInstAfterBill = stub.tables.pulse_job_commission_instalments.find((i) => i.external_bill_id === "XERO-BILL-99");
  assert.equal(delInstAfterBill.scheduled_ym, "2026-05");

  // Trigger sync after late bill: May phasing becomes 400 - 1200 = -800 so May P&L stays smoothed at £400!
  await saveClientCommissionsSettings({
    clientId,
    clientName: "Phasing Co",
    supabase: stub,
    settings: { pnlRecognitionMode: "job_duration" },
  });
  const phasingDelAfterBill = stub.tables.pulse_outgoing_items.find((o) => o.name === "Commission phasing");
  assert.equal(phasingDelAfterBill.monthly_ym_amounts["2026-04"], 400);
  assert.equal(phasingDelAfterBill.monthly_ym_amounts["2026-05"], -800);
  assert.equal(phasingDelAfterBill.monthly_ym_amounts["2026-06"], 400);

  // Switch back to payout_month -> deletes Commission phasing rows & restores Cash Row 17 manual formula cleanly!
  await saveClientCommissionsSettings({
    clientId,
    clientName: "Phasing Co",
    supabase: stub,
    settings: { pnlRecognitionMode: "payout_month" },
  });
  assert.equal(stub.tables.pulse_outgoing_items.filter(isSystemCommissionPhasingExpenseRow).length, 0);
  const r17MayRestored = stub.tables.pulse_cash_adjustments.find((r) => r.id === r17May.id);
  assert.equal(r17MayRestored.formula, "=250");
  assert.equal(r17MayRestored.raw_value, 250);
  assert.equal(r17MayRestored.numeric_value, 250);
  assert.equal(r17MayRestored.cell_note, "Manual reserve adjustment");
  assert.equal(stub.tables.pulse_cash_adjustments.some((r) => r.sheet_row_num === 17 && r.period_ym === "2026-06"), false);
});

test("Cat122.3: Employee job_duration spreads unsettled & payroll-split commissions, preserves Cash R9 neutrality & reverts cleanly", async () => {
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
  const { computeSalariesRollups } = await import("../../services/calcEngine/salariesCalc.js");
  const {
    upsertClientJobCommission,
    overrideClientCommissionInstalments,
    saveClientCommissionsSettings,
  } = await import("../../services/commissionsService.js");

  invalidateTenantKeyInfoCache();
  const clientId = "11111111-1111-4111-8111-111111111333";
  const empId = "66666666-6666-4666-8666-666666666301";
  const jobId = "33333333-3333-4333-8333-333333333301";

  const stub = createCommissionsPhasingStub({
    tenant_key_info: [{
      client_id: clientId,
      client_name: "Emp Phasing Co",
      fy_start_date: "2026-04-01",
      fy_count: 3,
      revenue_spread_method: "EvenByMonth",
      key_info_extra: {
        commissions: {
          enabled: true,
          pnlRecognitionMode: "payout_month",
          employeeTimingMode: "same_month",
        },
      },
      payroll_tax_tables: {
        "2026-27": {
          niThresholdMonthly: 758,
          erNicRate: 0.15,
          eeNicThresholdMonthly: 1048,
          eeNicRate: 0.08,
          payeBasicRate: 0.2,
          payeAllowanceMonthly: 1047.5,
          pensionErRate: 0.03,
          pensionEeRate: 0.05,
        },
      },
    }],
    pulse_employees: [{
      id: empId,
      client_id: clientId,
      client_name: "Emp Phasing Co",
      sheet_row_num: 4,
      sort_order: 0,
      employee_name: "Alice Rep",
      role_title: "Sales",
      fte_salary: 36000,
      fte: 1,
      start_date: "2025-01-01",
      end_date: "",
      delivery_pct: 1,
      student_loan_plan: "No",
      pension_pct: "No",
      monthly_ym_overrides: {
        // Closed May 2026 imported payroll included £1,200 commission on top of £3,000 base
        "2026-05:salary": 4200,
        "2026-05:ee_nic": 252.16,
        "2026-05:er_nic": 516.3,
        "2026-05:student_loan": 0,
        "2026-05:ee_pension": 0,
        "2026-05:er_pension": 0,
        "2026-05:paye": 630.5,
      },
      monthly_overrides: {},
      raw_scalars: {},
      field_notes: {},
      cell_notes: {},
    }],
    pulse_jobs: [{
      id: jobId,
      client_id: clientId,
      tab_type: "confirmed",
      customer_name: "Omega",
      job_name: "3M Project",
      revenue: 12000,
      start_date: "2026-05-01",
      end_date: "2026-07-31", // 3 months: May, Jun, Jul
      date_confirmed: "2026-05-01",
    }],
    pulse_job_invoices: [{
      id: "44444444-4444-4444-8444-444444444301",
      client_id: clientId,
      job_id: jobId,
      accounting_invoice_id: "77777777-7777-4777-8777-777777777301",
      amount: 12000,
      send_date: "2026-05-05",
    }],
    accounting_invoices: [{
      id: "77777777-7777-4777-8777-777777777301",
      client_id: clientId,
      status: "PAID",
      total: 12000,
      amount_due: 0,
      amount_paid: 12000,
      issue_date: "2026-05-05",
      due_date: "2026-05-20",
      fully_paid_date: "2026-05-12",
    }],
  });

  const created = await upsertClientJobCommission({
    clientId,
    clientName: "Emp Phasing Co",
    supabase: stub,
    payload: {
      jobId,
      payeeType: "employee",
      employeeId: empId,
      payeeDisplayName: "Alice Rep",
      calcBasis: "fixed_amount",
      fixedAmount: 1200,
      paymentTrigger: "on_client_payment",
    },
  });
  const inst = stub.tables.pulse_job_commission_instalments.find((i) => i.commission_id === created.commissionId);

  // Settle Payroll Import split for May 2026 in payout_month mode first
  await overrideClientCommissionInstalments({
    clientId,
    clientName: "Emp Phasing Co",
    supabase: stub,
    payrollSplitMonthYm: "2026-05",
    overrides: [{ id: inst.id, status: "paid", paidDate: "2026-05-28", paidMonthYm: "2026-05" }],
  });

  const fyCal = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const payoutRollup = computeSalariesRollups({
    employees: stub.tables.pulse_employees,
    tenantKeyInfo: stub.tables.tenant_key_info[0],
    fyCalendar: fyCal,
  });

  const sysRowPayout = stub.tables.pulse_employees.find((e) => e.raw_scalars?._isSystemCommissionRow);
  assert.equal(sysRowPayout.monthly_ym_overrides["2026-05:salary"], 1200);
  const settledMayErNic = sysRowPayout.monthly_ym_overrides["2026-05:er_nic"];

  // Now enable job_duration -> spreads the settled 7-col vector evenly across May, Jun, Jul!
  await saveClientCommissionsSettings({
    clientId,
    clientName: "Emp Phasing Co",
    supabase: stub,
    settings: { pnlRecognitionMode: "job_duration" },
  });

  const sysRowPhased = stub.tables.pulse_employees.find((e) => e.raw_scalars?._isSystemCommissionRow);
  assert.equal(sysRowPhased.raw_scalars._commissionPhasingActive, true);
  assert.equal(sysRowPhased.monthly_ym_overrides["2026-05:salary"], 400);
  assert.equal(sysRowPhased.monthly_ym_overrides["2026-06:salary"], 400);
  assert.equal(sysRowPhased.monthly_ym_overrides["2026-07:salary"], 400);
  const spreadErNicSum =
    Math.round(
      ((sysRowPhased.monthly_ym_overrides["2026-05:er_nic"] || 0) +
        (sysRowPhased.monthly_ym_overrides["2026-06:er_nic"] || 0) +
        (sysRowPhased.monthly_ym_overrides["2026-07:er_nic"] || 0)) *
        100
    ) / 100;
  assert.equal(spreadErNicSum, settledMayErNic);

  // Verify Cash Row 9 offset makes (Cash R8 + Cash R9) in May, Jun, Jul, Aug match payoutRollup.totalSalariesCash!
  const phasedRollup = computeSalariesRollups({
    employees: stub.tables.pulse_employees,
    tenantKeyInfo: stub.tables.tenant_key_info[0],
    fyCalendar: fyCal,
  });
  for (const ym of ["2026-05", "2026-06", "2026-07", "2026-08"]) {
    const mIdx = fyCal.months.findIndex((m) => m.ym === ym);
    const r9 = stub.tables.pulse_cash_adjustments.find((r) => r.sheet_row_num === 9 && r.period_ym === ym);
    const adj9 = r9 ? Number(r9.numeric_value) : 0;
    const netCashPhasedWithAdj = Math.round((-phasedRollup.monthlyRollups[mIdx].totalSalariesCash + adj9) * 100) / 100;
    const netCashPayout = Math.round(-payoutRollup.monthlyRollups[mIdx].totalSalariesCash * 100) / 100;
    assert.equal(netCashPhasedWithAdj, netCashPayout, `Salary cash neutrality failed for ${ym}`);
  }

  // Toggle back to payout_month -> restores settled May actuals & removes Cash R9 auto rows!
  await saveClientCommissionsSettings({
    clientId,
    clientName: "Emp Phasing Co",
    supabase: stub,
    settings: { pnlRecognitionMode: "payout_month" },
  });
  const sysRowReverted = stub.tables.pulse_employees.find((e) => e.raw_scalars?._isSystemCommissionRow);
  assert.equal(sysRowReverted.monthly_ym_overrides["2026-05:salary"], 1200);
  assert.equal(sysRowReverted.monthly_ym_overrides["2026-06:salary"], undefined);
  assert.equal(stub.tables.pulse_cash_adjustments.filter((r) => r.sheet_row_num === 9).length, 0);
});

test("Cat122.4: EoM Outgoings push preserves Commission phasing rows and Accounting Cross-Check bridges phasing with zero variance", async () => {
  const { computePushOutgoingsGridEdits_ } = await import("../../services/nativeOutgoingsSyncService.js");
  const { evaluateClientAccountingCrossCheck } = await import("../../services/accountingCrossCheckService.js");
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");

  invalidateTenantKeyInfoCache();

  // Part A: EoM push protection
  const plCompGrid = Array.from({ length: 110 }, () => Array(30).fill(""));
  plCompGrid[86][5] = true; // month checkbox ticked
  plCompGrid[0][5] = "May-26";
  plCompGrid[3][4] = "Depreciation total";
  plCompGrid[88][4] = "Referral fees";
  plCompGrid[88][5] = 0;

  const outgoingsValues = Array.from({ length: 162 }, () => Array(15).fill(""));
  const outgoingsFormulas = Array.from({ length: 162 }, () => Array(15).fill(""));
  outgoingsValues[0][5] = "May-26";
  outgoingsValues[148][0] = "Other expenses";
  outgoingsValues[150][0] = "Commission phasing";
  outgoingsValues[150][5] = 400;
  outgoingsValues[151][0] = "Commission phasing (non-delivery)";
  outgoingsValues[151][5] = -300;
  outgoingsValues[152][0] = "Unmapped stale overhead";
  outgoingsValues[152][5] = 999;
  outgoingsValues[158][0] = "Total other expenses";

  const pushRes = computePushOutgoingsGridEdits_({
    plCompGrid,
    outgoingsValues,
    outgoingsFormulas,
    selectedCheckboxes: [true, false, false, false, false, false],
  });
  assert.equal(pushRes.success, true);
  assert.equal(pushRes.nextValues[150][5], 400);
  assert.equal(pushRes.nextValues[151][5], -300);
  assert.equal(pushRes.nextValues[152][5], 0);

  // Part B: Accounting Cross-Check `commission_phasing_bridge` leaves £0.00 operating_profit_residual
  const clientId = "11111111-1111-4111-8111-111111111444";
  const fyMonthsZero = Array(12).fill(0);
  const perfRow = (rowIdx, mayVal) => {
    const fy0 = [...fyMonthsZero];
    fy0[1] = mayVal; // Index 1 = May-26 when fy_start_date = 2026-04-01
    return {
      client_id: clientId,
      statement_type: "performance",
      row_index: rowIdx,
      fy_months_by_index: { 0: fy0, 1: fyMonthsZero, 2: fyMonthsZero },
      fy1_months: fy0,
      fy2_months: fyMonthsZero,
      fy3_months: fyMonthsZero,
    };
  };

  const crossCheckStub = createCommissionsPhasingStub({
    clients: [{ id: clientId, client_name: "CrossCheck Co", status: "Active", metadata: {} }],
    tenant_key_info: [{
      client_id: clientId,
      client_name: "CrossCheck Co",
      fy_start_date: "2026-04-01",
      fy_count: 3,
      use_gp: "No",
      use_gross_profit_method: "No",
      uneven_split: "Yes",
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
      payroll_tax_tables: {
        "2026-27": { niThresholdMonthly: 758, erNicRate: 0.15 },
      },
    }],
    pulse_financial_statements: [
      perfRow(2, "Actual"),
      perfRow(26, 10000), // Recognised revenue
      perfRow(29, 4400),  // COS Staff (4000 regular + 400 phased commission)
      perfRow(30, 0),
      perfRow(40, 0),     // OH Staff
      perfRow(41, 300),   // OH Expenses (0 Xero + 300 Commission phasing non-delivery)
      perfRow(47, 5300),  // Pulse Op Profit = 10000 - 4400 - 300
    ],
    accounting_pl_lines: [
      { id: "pl-h", client_id: clientId, source_tab: "PLFromApp", sheet_row_num: 1, row_kind: "header", section: "", account_name: "", monthly_amounts: ["Apr-26", "May-26"], synced_at: "2026-06-15T12:00:00Z" },
      { id: "pl-s1", client_id: clientId, source_tab: "PLFromApp", sheet_row_num: 2, row_kind: "section", section: "Income", account_name: "Income", monthly_amounts: [], synced_at: "2026-06-15T12:00:00Z" },
      { id: "pl-a1", client_id: clientId, source_tab: "PLFromApp", sheet_row_num: 3, row_kind: "account", section: "Income", account_name: "Sales", monthly_amounts: [0, 10000], synced_at: "2026-06-15T12:00:00Z" },
      { id: "pl-s2", client_id: clientId, source_tab: "PLFromApp", sheet_row_num: 4, row_kind: "section", section: "Less Cost of Sales", account_name: "Less Cost of Sales", monthly_amounts: [], synced_at: "2026-06-15T12:00:00Z" },
      { id: "pl-a2", client_id: clientId, source_tab: "PLFromApp", sheet_row_num: 5, row_kind: "account", section: "Less Cost of Sales", account_name: "Employee Salaries", monthly_amounts: [0, 4000], synced_at: "2026-06-15T12:00:00Z" },
      { id: "pl-s3", client_id: clientId, source_tab: "PLFromApp", sheet_row_num: 6, row_kind: "section", section: "Less Operating Expenses", account_name: "Less Operating Expenses", monthly_amounts: [], synced_at: "2026-06-15T12:00:00Z" },
    ],
    accounting_invoices: [
      { id: "ai-1", client_id: clientId, issue_date: "2026-05-10", sub_total: 10000, status: "AUTHORISED" },
    ],
    pulse_jobs: [
      { id: "j1", client_id: clientId, tab_type: "confirmed", customer_name: "Client", job_name: "Project", start_date: "2026-05-01", end_date: "2026-05-31", sheet_row_num: 2 },
    ],
    pulse_job_invoices: [
      { id: "inv1", client_id: clientId, job_id: "j1", amount: 10000, invoice_ref: "INV-1", send_date: "2026-05-10", status: "Paid", of_which_recharged: 0, is_placeholder: false },
    ],
    pulse_job_period_recognitions: [
      { id: "rec1", client_id: clientId, scenario_id: "base", job_id: "j1", tab_type: "confirmed", period_ym: "2026-05", recognised_revenue: 10000, recognised_direct_cost: 0 },
    ],
    pulse_employees: [
      {
        id: "e1",
        client_id: clientId,
        sheet_row_num: 4,
        employee_name: "Regular Staff",
        fte_salary: 48000,
        fte: 1,
        delivery_pct: 1,
        student_loan_plan: "No",
        pension_pct: "No",
        monthly_ym_overrides: { "2026-05:salary": 4000, "2026-05:er_nic": 0 },
        raw_scalars: {},
      },
      {
        id: "e2",
        client_id: clientId,
        sheet_row_num: 5,
        employee_name: "Employee commissions (delivery)",
        fte_salary: 0,
        fte: 0,
        delivery_pct: 1,
        student_loan_plan: "No",
        pension_pct: "No",
        monthly_ym_overrides: { "2026-05:salary": 400, "2026-05:er_nic": 0 },
        raw_scalars: { _isSystemCommissionRow: true, _commissionDeliveryBucket: "delivery", _commissionPhasingActive: true },
      },
    ],
    pulse_outgoing_items: [
      {
        id: "o1",
        client_id: clientId,
        section: "expense",
        row_type: "item",
        sheet_row_num: 151,
        name: "Commission phasing (non-delivery)",
        delivery_pct: 0,
        monthly_ym_amounts: { "2026-05": 300 },
        raw_scalars: { _isCommissionPhasingRow: true, _commissionPhasingBucket: "non_delivery" },
      },
    ],
  });

  const ccRes = await evaluateClientAccountingCrossCheck(
    { clientId, clientName: "CrossCheck Co" },
    { supabase: crossCheckStub, nowDate: new Date("2026-06-15T12:00:00Z") }
  );
  const mayCellMonth = ccRes.months.find((m) => m.ym === "2026-05");
  assert.ok(mayCellMonth);
  assert.equal(mayCellMonth.cells.commission_phasing_bridge.pulseAmount, -700);
  assert.equal(mayCellMonth.cells.operating_profit_residual.variance, 0);
  assert.equal(mayCellMonth.cells.operating_profit_residual.status, "aligned");
  assert.equal(mayCellMonth.cells.staff_costs.status, "explained_timing");
  assert.equal(mayCellMonth.cells.overheads_expenses.status, "explained_timing");
  // Commission phasing row must NOT appear as an overhead category mismatch
  assert.equal(
    (mayCellMonth.overheadCategoryRows || []).some((r) => /commission phasing/i.test(r.category || "")),
    false
  );
});

test("Cat122.5: Job_duration claims blank 126..223 slot for Commission phasing, spreads negative credit reversals, and dedupes Xero lineIds", async () => {
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  const { syncClientCommissionsBeforeRecalc, reconcileClientContractorCommissionBills } = await import(
    "../../services/commissionsService.js"
  );

  invalidateTenantKeyInfoCache();
  const clientId = "11111111-1111-4111-8111-111111111555";
  const expRowId = "22222222-2222-4222-8222-222222222501";
  const jobId = "33333333-3333-4333-8333-333333333501";
  const agrId = "44444444-4444-4444-8444-444444444501";

  // Pre-populate ALL rows 126..223 so no unallocated row number remains, with rows 158..223 blank placeholders
  const outgoingItems = [
    {
      id: expRowId,
      client_id: clientId,
      client_name: "Blank Slot Co",
      section: "expense",
      row_type: "item",
      sheet_row_num: 153,
      sort_order: 153,
      name: "Successful proposal development fees",
      delivery_pct: 1,
      vat_applicable: "Yes",
      monthly_ym_amounts: { "2026-04": 350, "2026-08": -55 },
      monthly_amounts: {},
      raw_scalars: {},
      field_notes: {},
      cell_notes: {},
    },
  ];
  for (let r = 126; r <= 223; r++) {
    if (r === 153) continue;
    const isBlankSlot = r >= 158;
    outgoingItems.push({
      id: `22222222-2222-4222-8222-22222222${String(r).padStart(4, "0")}`,
      client_id: clientId,
      client_name: "Blank Slot Co",
      section: "expense",
      row_type: "item",
      sheet_row_num: r,
      sort_order: r,
      name: isBlankSlot ? "" : `Existing Expense ${r}`,
      delivery_pct: 1,
      vat_applicable: "No",
      monthly_ym_amounts: isBlankSlot ? {} : { "2026-04": 10 },
      monthly_amounts: {},
      raw_scalars: {},
      field_notes: {},
      cell_notes: {},
    });
  }

  const stub = createCommissionsPhasingStub({
    tenant_key_info: [
      {
        client_id: clientId,
        client_name: "Blank Slot Co",
        fy_start_date: "2026-01-01",
        sheet_fy_start_date: "2026-01-01",
        fy_count: 3,
        revenue_spread_method: "EvenByMonth",
        key_info_extra: {
          commissions: {
            enabled: true,
            deliveryExpenseItemId: expRowId,
          },
        },
      },
    ],
    pulse_vat_period_actuals: [{ client_id: clientId, period_ym: "2026-11", is_reconciled: true }],
    pulse_outgoing_items: outgoingItems,
    pulse_jobs: [
      {
        id: jobId,
        client_id: clientId,
        tab_type: "confirmed",
        customer_name: "Transform UK",
        job_name: "Jane Barrett Coaching (Q2)",
        revenue: 2950,
        start_date: "2026-05-01",
        end_date: "2026-09-30", // 5 months: May..Sep => 295 / 5 = 59/month
      },
    ],
    pulse_job_commissions: [
      {
        id: agrId,
        client_id: clientId,
        client_name: "Blank Slot Co",
        job_id: jobId,
        tab_type: "confirmed",
        payee_type: "contractor",
        outgoing_item_id: expRowId,
        payee_display_name: "FutureSmart Media Ltd",
        calc_basis: "fixed_amount",
        fixed_amount: 295,
        payment_trigger: "on_client_invoice",
        crm_locked: true,
        source: "manual",
      },
    ],
    pulse_job_commission_instalments: [
      {
        id: "55555555-5555-4555-8555-555555555501",
        client_id: clientId,
        commission_id: agrId,
        job_id: jobId,
        instalment_index: 0,
        status: "paid",
        trigger_date: "2026-04-30",
        scheduled_ym: "2026-04",
        payment_date: "2026-05-10",
        paid_date: "2026-05-10",
        paid_month_ym: "2026-05",
        unweighted_amount: 350,
        likelihood_pct: 1,
        effective_amount: 350,
        is_manual_override: true,
        override_ym: "2026-04",
        override_amount: 350,
        external_bill_id: "7e4dd12c-010b-408f-b102-a87fe8aaa3e0",
      },
      {
        id: "55555555-5555-4555-8555-555555555502",
        client_id: clientId,
        commission_id: agrId,
        job_id: jobId,
        instalment_index: 1,
        status: "paid",
        trigger_date: "2026-08-31",
        scheduled_ym: "2026-08",
        payment_date: "2026-09-10",
        paid_date: "2026-09-10",
        paid_month_ym: "2026-09",
        unweighted_amount: -55,
        likelihood_pct: 1,
        effective_amount: -55,
        is_manual_override: true,
        override_ym: "2026-08",
        override_amount: -55,
        external_bill_id: "54315c39-9f7b-41fa-a47b-141409239ae3",
      },
    ],
  });

  await syncClientCommissionsBeforeRecalc(stub, clientId, { clientName: "Blank Slot Co" });

  const phasingRows = stub.tables.pulse_outgoing_items.filter((o) => o.name === "Commission phasing");
  assert.equal(phasingRows.length, 1);
  assert.equal(phasingRows[0].sheet_row_num, 158, "Must claim lowest blank slot (Row 158) instead of sheet_row_num=null");
  assert.equal(phasingRows[0].raw_scalars["0"], "Commission phasing");
  // Apr: 0 - 350 = -350; May/Jun/Jul: +59 each; Aug: 59 - (-55) = +114; Sep: +59 (Total phasing = -350+59+59+59+114+59 = 0)
  assert.equal(phasingRows[0].monthly_ym_amounts["2026-04"], -350);
  assert.equal(phasingRows[0].monthly_ym_amounts["2026-05"], 59);
  assert.equal(phasingRows[0].monthly_ym_amounts["2026-06"], 59);
  assert.equal(phasingRows[0].monthly_ym_amounts["2026-07"], 59);
  assert.equal(phasingRows[0].monthly_ym_amounts["2026-08"], 114);
  assert.equal(phasingRows[0].monthly_ym_amounts["2026-09"], 59);

  // Add an unbilled payable £350 instalment on another agreement and ensure Xero lineId already stored in external_bill_id is NOT matched again
  stub.tables.pulse_job_commissions.push({
    id: "44444444-4444-4444-8444-444444444502",
    client_id: clientId,
    client_name: "Blank Slot Co",
    job_id: jobId,
    tab_type: "confirmed",
    payee_type: "contractor",
    outgoing_item_id: expRowId,
    payee_display_name: "FutureSmart Media Ltd",
    calc_basis: "fixed_amount",
    fixed_amount: 350,
    payment_trigger: "on_client_invoice",
  });
  stub.tables.pulse_job_commission_instalments.push({
    id: "55555555-5555-4555-8555-555555555503",
    client_id: clientId,
    commission_id: "44444444-4444-4444-8444-444444444502",
    job_id: jobId,
    instalment_index: 0,
    status: "payable",
    scheduled_ym: "2026-04",
    effective_amount: 350,
  });

  const billMatchRes = await reconcileClientContractorCommissionBills({
    clientId,
    clientName: "Blank Slot Co",
    dryRun: true,
    supabase: stub,
    liveExpenseTransactions: [
      [
        "2026-04-30",
        "FutureSmart Media Ltd (BD Fee: Jane Barrett Coaching Q2)",
        350,
        0,
        350,
        "INV-0042",
        "403 - Successful proposal development fees",
        "PAID",
        "7e4dd12c-010b-408f-b102-a87fe8aaa3e0",
        "2026-05-10",
      ],
    ],
  });
  assert.equal(billMatchRes.matchedCount, 0, "Xero lineId already in external_bill_id must never be double-matched");
});

test("Cat122.6: Cash R17 bank-recon formula preserves numeric raw_value, compiled semantic_formula, normalizes whole-pound offsets, and computeCash ignores corrupted formula raw_value", async () => {
  const { invalidateTenantKeyInfoCache, computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
  const { syncClientCommissionsBeforeRecalc } = await import("../../services/commissionsService.js");
  const { computeCash, computeVat } = await import("../../services/calcEngine/statementsCalc.js");

  invalidateTenantKeyInfoCache();
  const clientId = "11111111-1111-4111-8111-111111111601";
  const jobId = "33333333-3333-4333-8333-333333333601";
  const expId = "22222222-2222-4222-8222-222222222601";
  const r17Id = "77777777-7777-4777-8777-777777777601";

  const stub = createCommissionsPhasingStub({
    tenant_key_info: [{
      client_id: clientId,
      client_name: "Eleven Cash Formula Co",
      fy_start_date: "2026-04-01",
      fy_count: 3,
      revenue_spread_method: "EvenByMonth",
      key_info_extra: {
        commissions: {
          enabled: true,
          pnlRecognitionMode: "job_duration",
          employeeTimingMode: "same_month",
        },
      },
    }],
    pulse_vat_period_actuals: [{ client_id: clientId, period_ym: "2026-04", is_reconciled: true }],
    pulse_outgoing_items: [{
      id: expId,
      client_id: clientId,
      client_name: "Eleven Cash Formula Co",
      section: "expense",
      row_type: "item",
      sheet_row_num: 151,
      sort_order: 151,
      name: "Referral fees",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      monthly_ym_amounts: { "2026-04": 0, "2026-05": 0 },
      monthly_amounts: {},
      raw_scalars: { _commissionExclusiveRow: true },
      field_notes: {},
      cell_notes: {},
    }],
    pulse_jobs: [{
      id: jobId,
      client_id: clientId,
      tab_type: "confirmed",
      customer_name: "SpecterOps",
      job_name: "May Build",
      revenue: 5000,
      start_date: "2026-05-01",
      end_date: "2026-05-31",
      date_confirmed: "2026-05-01",
    }],
    pulse_job_invoices: [{
      id: "44444444-4444-4444-8444-444444444601",
      client_id: clientId,
      job_id: jobId,
      amount: 5000,
      send_date: "2026-06-05", // Invoiced in Jun while job P&L is in May -> May R17 phasing offset = +250
    }],
    pulse_job_commissions: [{
      id: "44444444-4444-4444-8444-444444444602",
      client_id: clientId,
      client_name: "Eleven Cash Formula Co",
      job_id: jobId,
      tab_type: "confirmed",
      payee_type: "contractor",
      outgoing_item_id: expId,
      payee_display_name: "Partner",
      calc_basis: "fixed_amount",
      fixed_amount: 250,
      payment_trigger: "on_client_invoice",
      source: "manual",
    }],
    pulse_job_commission_instalments: [{
      id: "55555555-5555-4555-8555-555555555601",
      client_id: clientId,
      commission_id: "44444444-4444-4444-8444-444444444602",
      job_id: jobId,
      instalment_index: 0,
      status: "expected",
      trigger_date: "2026-06-05",
      scheduled_ym: "2026-06",
      payment_date: "2026-06-05",
      unweighted_amount: 250,
      likelihood_pct: 1,
      effective_amount: 250,
    }],
    pulse_cash_adjustments: [{
      id: r17Id,
      client_id: clientId,
      client_name: "Eleven Cash Formula Co",
      sheet_row_num: 17,
      sheet_col_idx: 2, // Col C (May 2026 in 2026-04..2027-03 calendar)
      period_ym: "2026-05",
      section_key: "primary",
      semantic_line_key: "other_expenses_adjustment",
      line_key: "Other expenses adjustment",
      formula: "=-C16-5028.11",
      semantic_formula: "=-@{cash.primary.other_expenses_outgoing:2026-05}-5028.11",
      raw_value: 522.456,
      numeric_value: 522.46,
      cell_note: "",
    }],
  });

  // 1) First sync updates R17 May cleanly with normalized whole-pound formula, numeric raw_value, and compiled semantic_formula
  await syncClientCommissionsBeforeRecalc(stub, clientId, { clientName: "Eleven Cash Formula Co" });
  const r17After = stub.tables.pulse_cash_adjustments.find((r) => r.id === r17Id);
  assert.equal(r17After.formula, "=-C16-5028.11+(250)");
  assert.equal(typeof r17After.raw_value, "number", "raw_value must remain numeric, never formula text");
  assert.equal(r17After.numeric_value, 772.46);
  assert.equal(r17After.semantic_formula, "=-@{cash.primary.other_expenses_outgoing:2026-05}-5028.11+(250)");

  // 2) computeCash evaluates R17[1] to 772.456 (since R16 = -5550.566 -> -(-5550.566) - 5028.11 + 250 = 772.456)
  const fyCal = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const r250 = new Array(36).fill(0);
  r250[1] = 5550.566;
  const outgRes = { R8: new Array(36).fill(0), R118: new Array(36).fill(0), R246: new Array(36).fill(0), R247: new Array(36).fill(0), R250: r250 };
  const calcsRollups = Array.from({ length: 36 }, () => ({ confirmed_cash_in: 0, confirmed_direct_costs_out: 0 }));
  const vatRes = computeVat({ calcsRollups, outgoingsResult: outgRes, fyCalendar: fyCal });
  const cashRes = computeCash({
    calcsRollups,
    outgoingsResult: outgRes,
    performanceResult: { rows: {}, fyTotals: [{}, {}, {}] },
    vatResult: vatRes,
    cashAdjustments: stub.tables.pulse_cash_adjustments,
    tenantKeyInfo: { fy_start_date: "2026-04-01", fy_count: 3 },
    fyCalendar: fyCal,
  });
  assert.ok(Math.abs(cashRes.rows.R17[1] - 772.456) < 0.001, `Expected Cash R17[1] ~= 772.456, got ${cashRes.rows.R17[1]}`);

  // 3) Re-running sync is idempotent when row is already clean
  const sync2 = await syncClientCommissionsBeforeRecalc(stub, clientId, { clientName: "Eleven Cash Formula Co" });
  assert.equal(sync2.dirtyDomains.includes("cash"), false, "Second sync must be idempotent without dirtying cash");

  // 4) Defense-in-depth: computeCash evaluates a legacy corrupted row (raw_value & semantic_formula polluted with A1 formula text) accurately instead of returning 0
  const corruptedEntry = {
    ...r17After,
    formula: "=-C16-5028.11+(250.00)",
    raw_value: "=-C16-5028.11+(250.00)",
    semantic_formula: "=-C16-5028.11+(250.00)",
    numeric_value: 772.46,
  };
  const cashFromCorrupted = computeCash({
    calcsRollups,
    outgoingsResult: outgRes,
    performanceResult: { rows: {}, fyTotals: [{}, {}, {}] },
    vatResult: vatRes,
    cashAdjustments: [corruptedEntry],
    tenantKeyInfo: { fy_start_date: "2026-04-01", fy_count: 3 },
    fyCalendar: fyCal,
  });
  assert.ok(
    Math.abs(cashFromCorrupted.rows.R17[1] - 772.456) < 0.001,
    `computeCash must evaluate corrupted formula raw_value live (~772.456), got ${cashFromCorrupted.rows.R17[1]}`
  );

  // 5) Re-syncing automatically self-heals a legacy corrupted row back to numeric raw_value + compiled semantic_formula + normalized formula
  r17After.formula = "=-C16-5028.11+(250.00)";
  r17After.raw_value = "=-C16-5028.11+(250.00)";
  r17After.semantic_formula = "=-C16-5028.11+(250.00)";
  const healSync = await syncClientCommissionsBeforeRecalc(stub, clientId, { clientName: "Eleven Cash Formula Co" });
  assert.equal(healSync.dirtyDomains.includes("cash"), true, "Sync must self-heal legacy corrupted Cash row");
  assert.equal(r17After.formula, "=-C16-5028.11+(250)");
  assert.equal(typeof r17After.raw_value, "number");
  assert.equal(r17After.semantic_formula, "=-@{cash.primary.other_expenses_outgoing:2026-05}-5028.11+(250)");
});

test("Cat122.7: Automatic P&L breakdown sync preserves Commission phasing rows without false alerts, and late Xero bill match realigns overridden instalment month cleanly", async () => {
  const { computeExpenseTransactionBreakdownEdits_ } = await import("../../services/nativeOutgoingsSyncService.js");
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  const { syncClientCommissionsBeforeRecalc, reconcileClientContractorCommissionBills } = await import(
    "../../services/commissionsService.js"
  );

  invalidateTenantKeyInfoCache();

  // Part A: computeExpenseTransactionBreakdownEdits_ updates finalised month on `Successful proposal development fees`
  // without zeroing or logging `Commission phasing` rows (`Row 158` & `Row 159`).
  const outgoingsValues = Array.from({ length: 310 }, () => Array(50).fill(""));
  outgoingsValues[0][6] = "Nov 26";
  outgoingsValues[117][0] = "Overheads";
  outgoingsValues[123][0] = "Other expenses";
  outgoingsValues[152][0] = "Successful proposal development fees";
  outgoingsValues[152][6] = 0;
  outgoingsValues[157][0] = "Commission phasing";
  outgoingsValues[157][6] = 288.89;
  outgoingsValues[158][0] = "Commission phasing (non-delivery)";
  outgoingsValues[158][6] = -120;
  outgoingsValues[226][0] = "Total other expenses";

  const plCompGrid = Array.from({ length: 240 }, () => Array(20).fill(""));
  plCompGrid[19][5] = "Cost of Sale";
  plCompGrid[29][4] = "Successful proposal development fees";

  const plFromAppGrid = [
    ["Description", "November 2026"],
    ["Successful proposal development fees", 1375],
  ];

  const reconGrid = Array.from({ length: 5 }, () => Array(100).fill(""));
  reconGrid[1][95] = true;

  const bdRes = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues,
    plCompGrid,
    plFromAppGrid,
    keyInfoGrid: Array.from({ length: 60 }, () => Array(55).fill("")),
    reconTabsMap: { "2611": reconGrid },
    expenseRows: [
      [
        "2026-11-09",
        "Tune In Limited (Win Fees Hablaw Phase 2)",
        1375,
        275,
        1650,
        "1057",
        "403 - Successful proposal development fees",
        "PAID",
        "2a0881c3-93ad-4c30-8e88-af9239544ef5",
        "2026-11-15",
      ],
    ],
    storedFingerprints: {},
    nowDate: new Date("2026-12-16T17:20:00Z"),
    allowQuarantine: false,
  });

  assert.equal(bdRes.success, true);
  assert.equal(bdRes.nextOutgoingsValues[152][6], 1375, "Underlying P&L category must update to £1,375");
  assert.equal(bdRes.nextOutgoingsValues[157][6], 288.89, "Commission phasing row must not be overwritten to 0");
  assert.equal(bdRes.nextOutgoingsValues[158][6], -120, "Commission phasing (non-delivery) row must not be overwritten to 0");
  assert.equal(bdRes.dirtyCategoryRowNums.includes(158), false, "Row 158 must not be marked dirty by P&L breakdown sync");
  assert.equal(bdRes.dirtyCategoryRowNums.includes(159), false, "Row 159 must not be marked dirty by P&L breakdown sync");
  assert.equal(bdRes.autoLogEntries.length, 1);
  assert.equal(bdRes.autoLogEntries[0].summary, "P&L outgoings updated: 2026-11 (+£1,375.00)");
  assert.ok(bdRes.autoLogEntries[0].details.includes("Successful proposal development fees: £0.00 → £1,375.00"));
  assert.equal(/commission phasing/i.test(bdRes.autoLogEntries[0].details), false, "Alert must not reference Commission phasing");

  // Part B: Matching a late Nov Xero expense bill against a manually overridden Dec payable instalment
  // realigns `scheduled_ym` to 2026-11, clears open Dec forecast, and keeps net P&L evenly spread across Oct-Dec.
  const clientId = "11111111-1111-4111-8111-111111111701";
  const expRowId = "22222222-2222-4222-8222-222222222701";
  const jobId = "33333333-3333-4333-8333-333333333701";
  const agrId = "44444444-4444-4444-8444-444444444701";

  const stub = createCommissionsPhasingStub({
    tenant_key_info: [{
      client_id: clientId,
      client_name: "AutoPL Commission Co",
      fy_start_date: "2026-04-01",
      sheet_fy_start_date: "2026-04-01",
      fy_count: 3,
      revenue_spread_method: "EvenByMonth",
      key_info_extra: {
        commissions: {
          enabled: true,
          pnlRecognitionMode: "job_duration",
          deliveryExpenseItemId: expRowId,
        },
      },
    }],
    pulse_vat_period_actuals: [
      { client_id: clientId, period_ym: "2026-10", is_reconciled: true },
      { client_id: clientId, period_ym: "2026-11", is_reconciled: true },
    ],
    pulse_outgoing_items: [{
      id: expRowId,
      client_id: clientId,
      client_name: "AutoPL Commission Co",
      section: "expense",
      row_type: "item",
      sheet_row_num: 153,
      sort_order: 153,
      name: "Successful proposal development fees",
      delivery_pct: 1,
      vat_applicable: "Yes",
      monthly_ym_amounts: { "2026-10": 1375, "2026-11": 1375 },
      monthly_amounts: {},
      raw_scalars: { _commissionExclusiveRow: true },
      field_notes: {},
      cell_notes: {},
    }],
    pulse_jobs: [{
      id: jobId,
      client_id: clientId,
      tab_type: "confirmed",
      customer_name: "Hablaw",
      job_name: "Hablaw Phase 2",
      revenue: 27500,
      start_date: "2026-10-01",
      end_date: "2026-12-31", // 3 months => 2750 / 3 => 916.67, 916.67, 916.66
    }],
    pulse_job_commissions: [{
      id: agrId,
      client_id: clientId,
      client_name: "AutoPL Commission Co",
      job_id: jobId,
      tab_type: "confirmed",
      payee_type: "contractor",
      outgoing_item_id: expRowId,
      payee_display_name: "Tune In Limited",
      calc_basis: "fixed_amount",
      fixed_amount: 2750,
      payment_trigger: "on_client_invoice",
      source: "manual",
    }],
    pulse_job_commission_instalments: [
      {
        id: "55555555-5555-4555-8555-555555555701",
        client_id: clientId,
        commission_id: agrId,
        job_id: jobId,
        instalment_index: 0,
        status: "paid",
        trigger_date: "2026-10-15",
        scheduled_ym: "2026-10",
        payment_date: "2026-10-20",
        paid_date: "2026-10-20",
        paid_month_ym: "2026-10",
        unweighted_amount: 1375,
        likelihood_pct: 1,
        effective_amount: 1375,
        external_bill_id: "bill-oct-1001",
      },
      {
        id: "55555555-5555-4555-8555-555555555702",
        client_id: clientId,
        commission_id: agrId,
        job_id: jobId,
        instalment_index: 1,
        status: "payable",
        trigger_date: "2026-12-01",
        scheduled_ym: "2026-12",
        payment_date: "2026-12-01",
        unweighted_amount: 1375,
        likelihood_pct: 1,
        effective_amount: 1375,
        is_manual_override: true,
        override_ym: "2026-12",
        override_amount: 1375,
      },
    ],
  });

  await syncClientCommissionsBeforeRecalc(stub, clientId, { clientName: "AutoPL Commission Co" });
  const expRowBefore = stub.tables.pulse_outgoing_items.find((o) => o.id === expRowId);
  assert.equal(expRowBefore.monthly_ym_amounts["2026-12"], 1375);

  const matchRes = await reconcileClientContractorCommissionBills({
    clientId,
    clientName: "AutoPL Commission Co",
    supabase: stub,
    liveExpenseTransactions: [
      [
        "2026-11-09",
        "Tune In Limited (Win Fees Hablaw Phase 2)",
        1375,
        275,
        1650,
        "1057",
        "403 - Successful proposal development fees",
        "PAID",
        "2a0881c3-93ad-4c30-8e88-af9239544ef5",
        "2026-11-15",
      ],
    ],
  });

  assert.equal(matchRes.matchedCount, 1);
  const inst1 = stub.tables.pulse_job_commission_instalments.find((i) => i.id === "55555555-5555-4555-8555-555555555702");
  assert.equal(inst1.status, "paid");
  assert.equal(inst1.scheduled_ym, "2026-11", "Expense-category bill match must align scheduled_ym to Nov Xero bill month");

  const expRowAfter = stub.tables.pulse_outgoing_items.find((o) => o.id === expRowId);
  const phasingAfter = stub.tables.pulse_outgoing_items.find((o) => o.name === "Commission phasing");
  assert.equal(expRowAfter.monthly_ym_amounts["2026-12"] ?? 0, 0, "Open Dec forecast must clear once Nov bill is matched");

  const netMonthCost = (ym) =>
    Math.round(((expRowAfter.monthly_ym_amounts[ym] || 0) + (phasingAfter.monthly_ym_amounts[ym] || 0)) * 100) / 100;
  assert.equal(netMonthCost("2026-10"), 916.67);
  assert.equal(netMonthCost("2026-11"), 916.67);
  assert.equal(netMonthCost("2026-12"), 916.66);
});

test("Cat122.8: Repeated syncClientCommissionsBeforeRecalc is 100% idempotent on Commission phasing rows (zero redundant outgoings updates)", async () => {
  const { syncClientCommissionsBeforeRecalc } = await import("../../services/commissionsService.js");
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  invalidateTenantKeyInfoCache();

  const clientId = "66666666-6666-4666-8666-666666666001";
  const expRowId = "66666666-6666-4666-8666-666666666101";
  const jobId = "66666666-6666-4666-8666-666666666201";
  const agrId = "66666666-6666-4666-8666-666666666301";

  const baseStub = createCommissionsPhasingStub({
    clients: [{ id: clientId, client_name: "Idempotent Phasing Co", status: "active" }],
    tenant_key_info: [{
      client_id: clientId,
      fy_start_date: "2026-04-01",
      commissions_settings: { enabled: true, pnlRecognitionMode: "job_duration" },
    }],
    pulse_outgoing_items: [{
      id: expRowId,
      client_id: clientId,
      client_name: "Idempotent Phasing Co",
      section: "expense",
      row_type: "item",
      sheet_row_num: 151,
      sort_order: 151,
      name: "Referral fees",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      monthly_ym_amounts: {},
      monthly_amounts: {},
      raw_scalars: { 0: "Referral fees", 1: "Yes", 2: "Curr", 3: "Curr", 4: 1, _commissionExclusiveRow: true },
      field_notes: {},
      cell_notes: {},
    }],
    pulse_jobs: [{
      id: jobId,
      client_id: clientId,
      tab_type: "confirmed",
      customer_name: "Client A",
      job_name: "3-Month Delivery",
      revenue: 12000,
      start_date: "2026-10-01",
      end_date: "2026-12-31",
    }],
    pulse_job_commissions: [{
      id: agrId,
      client_id: clientId,
      client_name: "Idempotent Phasing Co",
      job_id: jobId,
      tab_type: "confirmed",
      payee_type: "contractor",
      outgoing_item_id: expRowId,
      payee_display_name: "Partner Co",
      calc_basis: "fixed_amount",
      fixed_amount: 1200,
      payment_trigger: "on_client_payment",
      source: "manual",
    }],
    pulse_job_commission_instalments: [{
      id: "66666666-6666-4666-8666-666666666401",
      client_id: clientId,
      commission_id: agrId,
      job_id: jobId,
      instalment_index: 0,
      status: "payable",
      trigger_date: "2026-12-15",
      scheduled_ym: "2026-12",
      payment_date: "2026-12-15",
      unweighted_amount: 1200,
      likelihood_pct: 1,
      effective_amount: 1200,
    }],
  });

  let outgoingUpdates = 0;
  const trackedStub = {
    tables: baseStub.tables,
    from(tableName) {
      const q = baseStub.from(tableName);
      if (tableName === "pulse_outgoing_items") {
        const origUpdate = q.update.bind(q);
        q.update = (patch) => {
          outgoingUpdates += 1;
          return origUpdate(patch);
        };
      }
      return q;
    },
  };

  // Pass 1: creates Commission phasing row (normalized raw_scalars["4"] = 1) and projects Referral fees
  const res1 = await syncClientCommissionsBeforeRecalc(trackedStub, clientId, { clientName: "Idempotent Phasing Co" });
  assert.equal(res1.dirtyDomains.includes("outgoings"), true);

  const phasingRow = trackedStub.tables.pulse_outgoing_items.find((o) => o.name === "Commission phasing");
  assert.ok(phasingRow, "Commission phasing row must exist after Pass 1");
  assert.equal(phasingRow.raw_scalars["4"], 1);
  assert.equal(phasingRow.delivery_pct, 1);

  // Pass 2: identical state -> zero pulse_outgoing_items UPDATEs and empty dirtyDomains
  outgoingUpdates = 0;
  const res2 = await syncClientCommissionsBeforeRecalc(trackedStub, clientId, { clientName: "Idempotent Phasing Co" });
  assert.equal(outgoingUpdates, 0, "Pass 2 must perform 0 pulse_outgoing_items UPDATEs");
  assert.equal(res2.dirtyDomains.includes("outgoings"), false, "Pass 2 must not mark outgoings dirty");
  assert.deepEqual(res2.dirtyDomains, [], "Pass 2 dirtyDomains must be empty");

  // Legacy drift self-heal: string raw_scalars["4"] = "100%" or drifted delivery_pct normalizes once, then clean again
  phasingRow.raw_scalars["4"] = "100%";
  phasingRow.delivery_pct = 0.8;
  outgoingUpdates = 0;
  const resHeal = await syncClientCommissionsBeforeRecalc(trackedStub, clientId, { clientName: "Idempotent Phasing Co" });
  assert.equal(outgoingUpdates, 1, "Legacy drifted phasing row should self-heal in 1 UPDATE");
  assert.equal(resHeal.dirtyDomains.includes("outgoings"), true);
  const healedPhasingRow = trackedStub.tables.pulse_outgoing_items.find((o) => o.name === "Commission phasing");
  assert.equal(healedPhasingRow.raw_scalars["4"], 1);
  assert.equal(healedPhasingRow.delivery_pct, 1);

  outgoingUpdates = 0;
  const resPostHeal = await syncClientCommissionsBeforeRecalc(trackedStub, clientId, { clientName: "Idempotent Phasing Co" });
  assert.equal(outgoingUpdates, 0, "Post-heal pass must perform 0 pulse_outgoing_items UPDATEs");
  assert.deepEqual(resPostHeal.dirtyDomains, []);
});
