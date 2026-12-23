import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache } = await import("../../services/masterEngineCore.js");
const { invalidateTenantKeyInfoCache, computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { computeOutgoingsRollups } = await import("../../services/calcEngine/outgoingsCalc.js");
const { computeVat } = await import("../../services/calcEngine/statementsCalc.js");
const { computeNbToFindCashflowSeries, NB_CASH_METRIC_KEYS } = await import("../../services/calcEngine/nbCashSeriesCalc.js");
const {
  extractOutgoingCashSchedule,
  hasCustomOutgoingCashScheduleOrVat,
  normalizeOutgoingCashSchedule,
  buildOutgoingCashScheduleDbColumns,
  resolveOutgoingMonthlyCashAndVatVectors,
} = await import("../../utils/outgoingsCashScheduleHelpers.js");
const {
  aggregateCustomerPaymentStats,
  lookupCustomerPaymentStat,
  computeUnscheduledCashJobsSummary,
} = await import("../../services/customerPaymentStatsService.js");
const { auditInvoiceGapsOnRepo } = await import("../../services/automators/pureInvoiceAutomatorService.js");
const { saveInitialTaxSetupData } = await import("../../services/taxSetupService.js");
const { checkUnconfiguredInitialTaxPlaceholders_ } = await import("../../services/proactiveChecks.js");

const REPO_ROOT = process.cwd();

test("Cat149.1: 0058 overhead cash schedules & effective VAT rate (R250/VAT updates, P&L R227/R228 invariant, pre-0058 fallback)", () => {
  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const tenantKeyInfo = {
    fy_start_date: "2026-04-01",
    vat_rate: 0.2,
    vat_payment_scheme: "Cash",
    vat_quarters: "Apr-Jun, Jul-Sep, Oct-Dec, Jan-Mar",
    tax_payment_method: "Standard",
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    use_gross_profit_method: "Yes",
    profit_share_accrual: "None",
    profit_share_pct: 0,
  };

  const makeMonthly = (amt) => {
    const map = {};
    for (const fm of fyCalendar.months) map[fm.ym] = amt;
    return map;
  };

  // Baseline follow_pnl
  const baseExpense = {
    id: "exp-1",
    section: "expense",
    sheet_row_num: 126,
    name: "Insurance",
    vat_applicable: "Yes",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 0,
    monthly_ym_amounts: makeMonthly(1000),
    raw_scalars: {},
  };

  const baseOutg = computeOutgoingsRollups({
    outgoingItems: [baseExpense],
    tenantKeyInfo,
    fyCalendar,
  });
  const baseVat = computeVat({
    calcsRollups: [],
    outgoingsResult: baseOutg,
    tenantKeyInfo,
    fyCalendar,
  });
  assert.equal(baseOutg.R228[0], 1000);
  assert.equal(baseOutg.R250[0], 1200);
  assert.equal(baseVat.rows.R19[0], 200);

  // Annual single payment in April (month 1 = 4) via pre-0058 raw_scalars._cashSchedule fallback
  const pre0058Cols = buildOutgoingCashScheduleDbColumns(
    { raw_scalars: { _fyVisibility: { "2026-04": "pinned" } } },
    { cashScheduleMode: "annual", cashScheduleConfig: { paymentMonth1: 4, invoiceUpfront: true }, effectiveVatRate: 0.08 },
    false
  );
  assert.equal(pre0058Cols.raw_scalars._fyVisibility["2026-04"], "pinned");
  assert.equal(pre0058Cols.raw_scalars._cashSchedule.mode, "annual");
  assert.equal(pre0058Cols.raw_scalars._cashSchedule.effectiveVatRate, 0.08);
  assert.equal(Object.prototype.hasOwnProperty.call(pre0058Cols, "cash_schedule_mode"), false);

  const annualExpense = {
    ...baseExpense,
    raw_scalars: pre0058Cols.raw_scalars,
  };
  assert.equal(hasCustomOutgoingCashScheduleOrVat(annualExpense), true);
  assert.equal(extractOutgoingCashSchedule(annualExpense).cashScheduleMode, "annual");

  const annualOutg = computeOutgoingsRollups({
    outgoingItems: [annualExpense],
    tenantKeyInfo,
    fyCalendar,
  });
  const annualVat = computeVat({
    calcsRollups: [],
    outgoingsResult: annualOutg,
    tenantKeyInfo,
    fyCalendar,
  });

  // P&L R228 MUST remain 100% unchanged (1000/month)
  assert.equal(annualOutg.R228[0], 1000);
  assert.equal(annualOutg.R228[1], 1000);
  // Cash R250 MUST lump 12,000 * 1.08 = 12,960 into April and 0 in May
  assert.equal(Math.round(annualOutg.R250[0] * 100) / 100, 12960);
  assert.equal(annualOutg.R250[1], 0);
  // VAT R19 reflects effective 8% blended rate in April (12,000 * 0.08 = 960), 0 in May
  assert.equal(Math.round(annualVat.rows.R19[0] * 100) / 100, 960);
  assert.equal(annualVat.rows.R19[1], 0);

  // Reconciled actual VAT override (R304) MUST take precedence over computed R19
  const annualOutgWithActualVat = computeOutgoingsRollups({
    outgoingItems: [annualExpense],
    outgoingsExtraMeta: {
      actualVatCashByMonth: [444, ...new Array(35).fill("")],
    },
    tenantKeyInfo,
    fyCalendar,
  });
  const vatWithActual = computeVat({
    calcsRollups: [],
    outgoingsResult: annualOutgWithActualVat,
    tenantKeyInfo,
    fyCalendar,
  });
  assert.equal(vatWithActual.rows.R19[0], 444);

  // Quarterly advance vs arrears conservation
  const vals = new Array(36).fill(100);
  const qAdv = resolveOutgoingMonthlyCashAndVatVectors({
    vals,
    totalMonths: 36,
    fyMonths: fyCalendar.months,
    vatYes: true,
    tenantVatRate: 0.2,
    schedule: normalizeOutgoingCashSchedule({
      cashScheduleMode: "quarterly",
      cashScheduleConfig: { timing: "advance", invoiceUpfront: true },
    }),
  });
  const qArr = resolveOutgoingMonthlyCashAndVatVectors({
    vals,
    totalMonths: 36,
    fyMonths: fyCalendar.months,
    vatYes: true,
    tenantVatRate: 0.2,
    schedule: normalizeOutgoingCashSchedule({
      cashScheduleMode: "quarterly",
      cashScheduleConfig: { timing: "arrears", invoiceUpfront: true },
    }),
  });
  assert.equal(Math.round(qAdv.grossCashOut[0]), 360);
  assert.equal(qAdv.grossCashOut[1], 0);
  assert.equal(qArr.grossCashOut[0], 0);
  assert.equal(Math.round(qArr.grossCashOut[2]), 360);

  // custom_ym schedule
  const customVec = resolveOutgoingMonthlyCashAndVatVectors({
    vals,
    totalMonths: 36,
    fyMonths: fyCalendar.months,
    vatYes: true,
    tenantVatRate: 0.2,
    schedule: normalizeOutgoingCashSchedule({
      cashScheduleMode: "custom_ym",
      cashScheduleConfig: { amountsByYm: { "2026-05": 2500 } },
    }),
  });
  assert.equal(customVec.grossCashOut[0], 0);
  assert.equal(customVec.grossCashOut[1], 3000);
});

test("Cat149.2: NBtoFind continuous multi-year cashflow series aligns R18/R23 and prevents Table 2 double-counting", () => {
  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const R18 = new Array(36).fill(0);
  const R23 = new Array(36).fill(0);
  // Put £10,000 gross revenue & £2,000 direct costs in FY2 month 0 (idx 12)
  R18[12] = 10000;
  R23[12] = 2000;

  const res = computeNbToFindCashflowSeries({
    fyCalendar,
    fyCount: 3,
    tenantKeyInfo: {
      vat_rate: 0.2,
      vat_payment_scheme: "Accrual",
      vat_quarters: "Apr-Jun, Jul-Sep, Oct-Dec, Jan-Mar",
      tax_payment_method: "Transfers",
      direct_costs_mode: "Pass-through",
      revenue_or_income_mode: "Income",
      default_days_to_pay: 30,
      use_gross_profit_method: "Yes",
      profit_share_accrual: "Monthly",
      profit_share_payment: "Monthly",
      profit_share_pct: 0.1,
    },
    nbToFindResult: { R18, R23 },
    outgoingsResult: { R111: new Array(36).fill(0), R112HardZero: new Array(36).fill(true) },
  });

  assert.equal(res.hasAnyNb, true);
  assert.equal(res.lagMonths, 1);
  for (const mk of NB_CASH_METRIC_KEYS) {
    assert.equal(res.series[mk].length, 36);
  }
  // R18 is already gross revenue (10,000), never R18 + R23 (12,000) -> 10,000 * 1.2 = 12,000 at idx 13
  assert.equal(res.series.nb_cash_in[13], 12000);
  // Pass-through DC (no VAT) at idx 13 = -2,000
  assert.equal(res.series.nb_direct_costs_out[13], -2000);
  // Transfers VAT lag +1 on 2,000 output VAT at idx 13 = -2,000
  assert.equal(res.series.nb_vat_delta[13], -2000);
  // Non-double-counted additive delta onto Table 2 = nb_cash_in + nb_direct_costs_out + nb_vat_delta = 8,000
  assert.equal(res.series.nb_net_cash_delta[13], 8000);
  assert.equal(res.series.nb_cumulative_cash_delta[35], 8000);
  // Standalone Profit Share & Corp Tax attribution recorded under embeddedInTable2
  assert.equal(res.embeddedInTable2.nb_profit_share_delta[12], -800);
  assert.ok(res.embeddedInTable2.nb_corp_tax_delta[13] < 0);
});

test("Cat149.3: Customer payment stats, opt-in placeholder days, and unscheduled job dates warning", () => {
  const refDate = new Date("2026-06-15T00:00:00Z");
  const stats = aggregateCustomerPaymentStats(
    [
      { contact_name: "Acme Ltd", status: "PAID", invoice_type: "ACCREC", record_kind: "invoice", total: 1000, issue_date: "2026-01-01", due_date: "2026-01-31", fully_paid_date: "2026-02-10" }, // 40d (+10 slip)
      { contact_name: "Acme Limited", status: "PAID", invoice_type: "ACCREC", record_kind: "invoice", total: 1200, issue_date: "2026-02-01", due_date: "2026-03-03", fully_paid_date: "2026-03-18" }, // 45d (+15 slip)
      { contact_name: "Acme", status: "PAID", invoice_type: "ACCREC", record_kind: "invoice", total: 900, issue_date: "2026-03-01", due_date: "2026-03-31", fully_paid_date: "2026-04-20" }, // 50d (+20 slip)
      // Old invoice outside 18m lookback — ignored
      { contact_name: "Acme Ltd", status: "PAID", invoice_type: "ACCREC", record_kind: "invoice", total: 900, issue_date: "2022-01-01", due_date: "2022-01-31", fully_paid_date: "2022-04-01" },
      // Supplier bill — ignored
      { contact_name: "Acme Ltd", status: "PAID", invoice_type: "ACCPAY", record_kind: "invoice", total: 500, issue_date: "2026-03-01", due_date: "2026-03-31", fully_paid_date: "2026-03-05" },
    ],
    { referenceDate: refDate, lookbackMonths: 18 }
  );

  const acme = lookupCustomerPaymentStat(stats, "ACME");
  assert.ok(acme);
  assert.equal(acme.sampleCount, 3);
  assert.equal(acme.medianDaysToPay, 45);
  assert.equal(acme.p75DaysToPay, 48);
  assert.equal(acme.avgSlippageDays, 15);

  // Unscheduled jobs summary checks tab_type, no_end_date, likelihood_pct=0, copied_to_confirmed='yes'
  const unsch = computeUnscheduledCashJobsSummary(
    [
      { id: "j1", tab_type: "confirmed", customer_name: "Acme", job_name: "No dates", revenue: 5000, recharged_expenses: 500, start_date: "", end_date: "", no_end_date: false },
      { id: "j2", tab_type: "confirmed", customer_name: "Beta", job_name: "Open retainer", revenue: 3000, start_date: "2026-04-01", end_date: "", no_end_date: true },
      { id: "j3", tab_type: "pipeline", customer_name: "Gamma", job_name: "Zero prob", revenue: 4000, start_date: "", end_date: "", likelihood_pct: 0 },
      { id: "j4", tab_type: "pipeline", customer_name: "Delta", job_name: "Already won", revenue: 4000, start_date: "", end_date: "", copied_to_confirmed: "Yes" },
      { id: "j5", tab_type: "pipeline", customer_name: "Epsilon", job_name: "Missing end", revenue: 2000, start_date: "2026-07-01", end_date: "", likelihood_pct: 80 },
    ],
    [
      { job_id: "j1", amount: 1000, invoice_ref: "INV-1", is_placeholder: false },
      { job_id: "j5", amount: 500, invoice_ref: "PLACE-INV-1", is_placeholder: true },
    ]
  );
  assert.equal(unsch.totalCount, 2);
  assert.equal(unsch.confirmedCount, 1);
  assert.equal(unsch.pipelineCount, 1);
  assert.equal(unsch.totalUnscheduledRevenue, 6500);

  // auditInvoiceGapsOnRepo: opt-in useHistoricalCustomerDaysOnPlaceholders (false default vs true)
  const makeMockRepo = (extraKeyInfo = {}) => {
    const invs = [];
    const job = {
      id: "job-acme-1",
      customer_name: "Acme Ltd",
      job_name: "Strategy sprint",
      revenue: 10000,
      recharged_expenses: 0,
      start_date: "2026-07-01",
      end_date: "2026-08-31",
      job_type: "Project",
    };
    return {
      clientId: "cid-1",
      clientName: "TestCo",
      keyInfoExtra: extraKeyInfo,
      customerPaymentStats: stats,
      newUuid: () => `uuid-${invs.length + 1}`,
      getJobs: (tab) => (tab === "Confirmed" ? [job] : []),
      getInvoicesForJob: (jid) => invs.filter((i) => i.job_id === jid),
      getExpensesForJob: () => [],
      getPeriodsForJob: () => [],
      seriesById: new Map(),
      computeJobCalcMeta: () => new Map(),
      syncInvoiceRawCells: () => {},
      upsertInvoice: (inv) => invs.push(inv),
      upsertJob: () => {},
      markJobTabDirty: () => {},
      _invs: invs,
    };
  };

  const repoOff = makeMockRepo({ useHistoricalCustomerDaysOnPlaceholders: false });
  auditInvoiceGapsOnRepo(repoOff, { nowDate: new Date("2026-06-01T00:00:00Z") });
  assert.ok(repoOff._invs.length > 0);
  assert.equal(repoOff._invs[0].days_to_pay, 30);

  const repoOn = makeMockRepo({ useHistoricalCustomerDaysOnPlaceholders: true });
  auditInvoiceGapsOnRepo(repoOn, { nowDate: new Date("2026-06-01T00:00:00Z") });
  assert.ok(repoOn._invs.length > 0);
  assert.equal(repoOn._invs[0].days_to_pay, 45);
});

test("Cat149.4: saveInitialTaxSetupData syncs pulse_tax_bills (including zero-clear) & unconfigured_initial_tax_placeholder check", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientName: "TaxSetupTestCo",
    includeTabHeaders: true,
  });
  f.tables.tenant_key_info[0].fy_start_date = "2026-04-01";
  f.tables.tenant_key_info[0].fy_count = 3;
  f.tables.tenant_key_info[0].vat_quarters = "Apr-Jun, Jul-Sep, Oct-Dec, Jan-Mar";
  f.tables.tenant_key_info[0].vat_period_offset = 1;
  f.tables.tenant_key_info[0].tax_payment_method = "Standard";
  f.tables.pulse_cash_adjustments = [];
  f.tables.pulse_tax_bills = [];
  f.tables.pulse_metric_series = [];

  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  const clientId = f.clientId;
  const clientSheetId = f.clientSheetId;
  const masterSheetId = f.masterSheetId;

  // 1) Seed initial CT bill via saveInitialTaxSetupData
  await saveInitialTaxSetupData({
    clientName: f.clientName,
    masterSheetId,
    clientSheetId,
    corpTaxAmount: 18500,
    vatSlots: [],
  });
  let bills = supabase.__getRows("pulse_tax_bills");
  assert.equal(bills.length, 1);
  assert.equal(bills[0].tax_type, "corp_tax");
  assert.equal(Number(bills[0].actual_amount), 18500);
  assert.equal(bills[0].source, "Initial setup");

  // 2) Clear CT to 0 -> deletes Initial setup pulse_tax_bills row AND records confirmed £0 in initialTaxState
  await saveInitialTaxSetupData({
    clientName: f.clientName,
    masterSheetId,
    clientSheetId,
    corpTaxAmount: 0,
    vatSlots: [],
  });
  bills = supabase.__getRows("pulse_tax_bills");
  assert.equal(bills.length, 0);
  const tkiAfterClear = supabase.__getRows("tenant_key_info").find((r) => r.client_id === clientId);
  assert.equal(tkiAfterClear?.key_info_extra?.initialTaxState?.corpTax?.status, "confirmed");
  assert.equal(tkiAfterClear?.key_info_extra?.initialTaxState?.corpTax?.amount, 0);

  // 3) Structural check fires for unconfirmed upcoming Year 0 CT & initial VAT even when forecast value is £0
  const unconfirmedFound = await checkUnconfiguredInitialTaxPlaceholders_({
    supabase,
    clientId,
    clientName: f.clientName,
    tenantKeyInfo: {
      fy_start_date: "2026-04-01",
      tax_payment_method: "Standard",
      vat_quarters: "Apr-Jun, Jul-Sep, Oct-Dec, Jan-Mar",
      vat_payment_scheme: "Accrual",
    },
    isSetupClient: false,
    nowYm: "2026-04",
  });
  assert.equal(unconfirmedFound.length, 1);
  assert.equal(unconfirmedFound[0].alertType, "unconfigured_initial_tax_placeholder");
  assert.deepEqual(unconfirmedFound[0].taxKinds, ["Corporation Tax", "VAT"]);
  assert.ok(unconfirmedFound[0].taxesUrl.startsWith("/pma?nav=taxes"));

  // Confirmed £0 in initialTaxState suppresses CT & initial VAT alerts cleanly
  const ctConfirmedOnly = await checkUnconfiguredInitialTaxPlaceholders_({
    supabase,
    clientId,
    clientName: f.clientName,
    tenantKeyInfo: {
      fy_start_date: "2026-04-01",
      tax_payment_method: "Standard",
      vat_quarters: "Apr-Jun, Jul-Sep, Oct-Dec, Jan-Mar",
      vat_payment_scheme: "Accrual",
      key_info_extra: {
        initialTaxState: {
          corpTax: { periodKey: "2025-04..2026-03", dueYm: "2026-12", status: "confirmed", amount: 0, basis: "initial_setup" },
          vat: {
            "2025-12..2026-02": { periodKey: "2025-12..2026-02", dueYm: "2026-04", status: "confirmed", amount: 0, basis: "initial_setup" },
            "2026-03..2026-05": { periodKey: "2026-03..2026-05", dueYm: "2026-07", status: "confirmed", amount: 0, basis: "initial_setup" },
          },
        },
      },
    },
    isSetupClient: false,
    nowYm: "2026-04",
  });
  assert.equal(ctConfirmedOnly.length, 0);

  // 4) Legacy safety net still detects residual -1,000,000 CT and +50,000 VAT in next 12 months
  const now = new Date();
  const ymNext = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  await supabase.from("pulse_metric_series").insert([
    { client_id: clientId, client_name: f.clientName, scenario_id: "base", statement_scope: "cashflow", metric_key: "R19", product_line_key: "", period_ym: ymNext, numeric_value: -1000000 },
    { client_id: clientId, client_name: f.clientName, scenario_id: "base", statement_scope: "cashflow", metric_key: "R20", product_line_key: "", period_ym: ymNext, numeric_value: 0 },
    { client_id: clientId, client_name: f.clientName, scenario_id: "base", statement_scope: "cashflow", metric_key: "R21", product_line_key: "", period_ym: ymNext, numeric_value: 50000 },
    { client_id: clientId, client_name: f.clientName, scenario_id: "base", statement_scope: "cashflow", metric_key: "R22", product_line_key: "", period_ym: ymNext, numeric_value: 0 },
  ]);

  const found = await checkUnconfiguredInitialTaxPlaceholders_({
    supabase,
    clientId,
    clientName: f.clientName,
    tenantKeyInfo: { fy_start_date: "2026-04-01", tax_payment_method: "Standard" },
    isSetupClient: false,
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].alertType, "unconfigured_initial_tax_placeholder");
  assert.deepEqual(found[0].taxKinds, ["Corporation Tax", "VAT"]);

  // Suppressed when tax_payment_method is Transfers
  const transfersRes = await checkUnconfiguredInitialTaxPlaceholders_({
    supabase,
    clientId,
    clientName: f.clientName,
    tenantKeyInfo: { fy_start_date: "2026-04-01", tax_payment_method: "Transfers" },
    isSetupClient: false,
  });
  assert.equal(transfersRes.length, 0);

  // Suppressed when overridden by adjustment R20/R22
  await supabase.from("pulse_metric_series").insert([
    { client_id: clientId, client_name: f.clientName, scenario_id: "base", statement_scope: "cashflow", metric_key: "R20", product_line_key: "", period_ym: ymNext, numeric_value: 980000 },
    { client_id: clientId, client_name: f.clientName, scenario_id: "base", statement_scope: "cashflow", metric_key: "R22", product_line_key: "", period_ym: ymNext, numeric_value: -40000 },
  ]);
  const suppressed = await checkUnconfiguredInitialTaxPlaceholders_({
    supabase,
    clientId,
    clientName: f.clientName,
    tenantKeyInfo: { fy_start_date: "2026-04-01", tax_payment_method: "Standard" },
    isSetupClient: false,
  });
  assert.equal(suppressed.length, 0);
});

test("Cat149.5: Phase 3 UI/API static compliance (zero emojis, security guards, /pma canonical URL)", () => {
  const uiFiles = [
    "components/expenses/CashTimingVatSection.jsx",
    "components/portal/CashflowView.jsx",
    "components/portal/CashflowBreakdownView.jsx",
  ];
  for (const rel of uiFiles) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(src), false, `${rel} must not contain decorative emojis`);
  }

  const routeSrc = fs.readFileSync(path.join(REPO_ROOT, "pages/api/portal/customer-payment-stats.js"), "utf8");
  for (const guard of [
    "resolveLiveSessionUser",
    "assertTrustedOrigin",
    "isReadOnlySession",
    "checkRateLimit",
    "installSheetIdBoundary",
    "resolveAuthorizedApiTenant",
    "assertClientPortalLive",
  ]) {
    assert.equal(routeSrc.includes(guard), true, `customer-payment-stats API must call ${guard}`);
  }

  const alertSrc = readModuleFamilySource(REPO_ROOT, "components/AlertSelectionView.jsx");
  assert.equal(alertSrc.includes("/pma?nav=taxes"), true, "PMA taxes alert link must use canonical /pma prefix");
});
