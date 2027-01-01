import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

test("Cat126.1 (Issue 1): saveClientDefaultMaternityPolicy and saveClientSmallEmployersRelief persist via 3-arg upsertTenantKeyInfo", async () => {
  const clientId = "11111111-1111-4111-8111-111111111111";
  const clientName = "Audit Client";
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: clientId,
          client_name: clientName,
          normalized_key: "audit client",
          client_sheet_id: "cs_audit_1",
          master_sheet_id: "ms_audit_1",
          phase9_calc_mode: "pure_relational",
        },
      ],
      tenant_key_info: [
        {
          client_id: clientId,
          client_name: clientName,
          normalized_key: "audit client",
          fy_start_date: "01/04/2026",
          primary_currency: "GBP",
          currency_symbol: "£",
          accounting_tool: "Xero",
          payroll_tax_tables: {},
          key_info_extra: {},
        },
      ],
      pulse_employee_adjustments: [],
    },
  });

  const {
    saveClientDefaultMaternityPolicy,
    saveClientSmallEmployersRelief,
    listClientEmployeeAdjustments,
  } = await import("../../services/employeeAdjustmentsService.js");

  const sbCtx = {
    clientId,
    clientName,
    normalizedKey: "audit client",
    clientSheetId: "cs_audit_1",
    masterSheetId: "ms_audit_1",
  };

  const matRes = await saveClientDefaultMaternityPolicy({
    sbCtx,
    policy: { enabled: true, schemeMode: "enhanced", enhancedTiers: [{ weeks: 12, payPct: 100, includesStatutory: true }] },
    sessionUser: { email: "admin@pulse.test" },
  });
  assert.equal(matRes.success, true);
  assert.equal(matRes.defaultMaternityPolicy.enabled, true);
  assert.equal(matRes.defaultMaternityPolicy.enhancedTiers.length, 1);

  const serRes = await saveClientSmallEmployersRelief({
    sbCtx,
    eligible: true,
    sessionUser: { email: "admin@pulse.test" },
  });
  assert.equal(serRes.success, true);
  assert.equal(serRes.smallEmployersReliefEligible, true);

  // Confirm DB row actually mutated in tenant_key_info.key_info_extra
  const { data: tkiRows } = await supabase
    .from("tenant_key_info")
    .select("*")
    .eq("client_id", clientId);
  assert.equal(tkiRows[0].key_info_extra.smallEmployersReliefEligible, "Yes");
  assert.equal(tkiRows[0].key_info_extra.defaultMaternityPolicy.enabled, true);

  const listed = await listClientEmployeeAdjustments({ sbCtx, scope: "live" });
  assert.equal(listed.smallEmployersReliefEligible, true);
  assert.equal(listed.defaultMaternityPolicy.enabled, true);
});

test("Cat126.2 (Issues 2 & 3): relinkCommissionsForJobTransition and propagateCommissionsForRetainerSplit keep retainer splits and confirm transitions aligned", async () => {
  const clientId = "22222222-2222-4222-8222-222222222222";
  const seriesId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
  const oldJobId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
  const newJobId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
  const splitJobId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3";
  const agrId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
  const inst1Id = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: clientId,
          client_name: "Retainer Client",
          normalized_key: "retainer client",
          client_sheet_id: "cs_ret_1",
          master_sheet_id: "ms_ret_1",
          phase9_calc_mode: "pure_relational",
        },
      ],
      pulse_retainer_series: [
        {
          id: seriesId,
          client_id: clientId,
          customer_name: "Acme",
          job_name: "Monthly Retainer",
          tab_type: "confirmed",
          is_variable: true,
        },
      ],
      pulse_jobs: [
        {
          id: oldJobId,
          client_id: clientId,
          tab_type: "pipeline",
          customer_name: "Acme",
          job_name: "Monthly Retainer",
          revenue: 30000,
          recharged_expenses: 0,
          months_count: 6,
          start_date: "2026-04-01",
          end_date: "2026-09-30",
          retainer_series_id: seriesId,
        },
        {
          id: newJobId,
          client_id: clientId,
          tab_type: "confirmed",
          customer_name: "Acme",
          job_name: "Monthly Retainer",
          revenue: 25000,
          recharged_expenses: 0,
          months_count: 5,
          start_date: "2026-04-01",
          end_date: "2026-08-31",
          retainer_series_id: null,
        },
        {
          id: splitJobId,
          client_id: clientId,
          tab_type: "confirmed",
          customer_name: "Acme",
          job_name: "Monthly Retainer (Sep 2026)",
          revenue: 5000,
          recharged_expenses: 0,
          months_count: 1,
          start_date: "2026-09-01",
          end_date: "2026-09-30",
          retainer_series_id: null,
        },
      ],
      pulse_job_commissions: [
        {
          id: agrId,
          client_id: clientId,
          job_id: oldJobId,
          retainer_series_id: seriesId,
          tab_type: "confirmed",
          payee_type: "contractor",
          payee_display_name: "Partner Co",
          calc_basis: "pct_fee_revenue",
          rate_pct: 10,
          retainer_duration_mode: "first_x_months",
          retainer_duration_months: 6,
          payment_trigger: "on_client_invoice",
        },
      ],
      pulse_job_commission_instalments: [
        {
          id: inst1Id,
          client_id: clientId,
          commission_id: agrId,
          job_id: oldJobId,
          scheduled_ym: "2026-04",
          effective_amount: 500,
          status: "scheduled",
        },
      ],
    },
  });

  const {
    relinkCommissionsForJobTransition,
    propagateCommissionsForRetainerSplit,
  } = await import("../../services/commissionsService.js");

  // 1) Relink from pipeline job/series to confirmed non-series job detaches retainer_series_id safely
  const relinkRes = await relinkCommissionsForJobTransition({
    supabase,
    clientId,
    fromJobId: oldJobId,
    fromRetainerSeriesId: seriesId,
    toJobId: newJobId,
    toTabType: "confirmed",
    toRetainerSeriesId: null,
    clearRetainerSeriesIfAbsent: true,
  });
  assert.equal(relinkRes.handled, true);
  assert.equal(relinkRes.updated, 1);

  const { data: agrAfter } = await supabase.from("pulse_job_commissions").select("*").eq("id", agrId);
  assert.equal(agrAfter[0].job_id, newJobId);
  assert.equal(agrAfter[0].retainer_series_id, null);

  const { data: instAfter } = await supabase.from("pulse_job_commission_instalments").select("*").eq("id", inst1Id);
  assert.equal(instAfter[0].job_id, newJobId);

  // 2) Propagate agreement onto newly split retainer job (first 6 months: 5 used on newJobId -> 1 remaining for splitJobId)
  const propRes = await propagateCommissionsForRetainerSplit({
    supabase,
    clientId,
    fromJobId: newJobId,
    fromRetainerSeriesId: seriesId,
    toJobId: splitJobId,
    toRetainerSeriesId: seriesId,
    preSplitElapsedMonths: 5,
  });
  assert.equal(propRes.handled, true);
  assert.equal(propRes.created, 1);

  const { data: allAgrs } = await supabase.from("pulse_job_commissions").select("*").eq("client_id", clientId);
  assert.equal(allAgrs.length, 2);
  const cloned = allAgrs.find((a) => a.job_id === splitJobId);
  assert.ok(cloned);
  assert.equal(cloned.retainer_duration_mode, "first_x_months");
  assert.equal(cloned.retainer_duration_months, 1);
  assert.equal(cloned.rate_pct, 10);
});

test("Cat126.3 (Issue 4): job_duration commission phasing skips unsettled instalments when payout month already has actual payroll", async () => {
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  invalidateTenantKeyInfoCache();

  const clientId = "33333333-3333-4333-8333-333333333333";
  const empId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
  const jobId = "ffffffff-ffff-4fff-8fff-fffffffffff1";
  const agrId = "12121212-1212-4121-8121-121212121211";

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: clientId,
          client_name: "Duration Client",
          normalized_key: "duration client",
          client_sheet_id: "cs_dur_1",
          master_sheet_id: "ms_dur_1",
          phase9_calc_mode: "pure_relational",
        },
      ],
      tenant_key_info: [
        {
          client_id: clientId,
          client_name: "Duration Client",
          normalized_key: "duration client",
          fy_start_date: "2026-04-01",
          fy_count: 3,
          primary_currency: "GBP",
          currency_symbol: "£",
          accounting_tool: "Xero",
          revenue_spread_method: "EvenByMonth",
          uneven_split: "Yes",
          commissions_enabled: "Yes",
          payroll_tax_tables: {},
          key_info_extra: {
            commissions: {
              enabled: true,
              pnlRecognitionMode: "job_duration",
              employeeTimingMode: "same_month",
            },
          },
        },
      ],
      pulse_employees: [
        {
          id: empId,
          client_id: clientId,
          client_name: "Duration Client",
          sheet_row_num: 10,
          employee_name: "Alice Rep",
          fte_salary: 36000,
          fte: 1,
          start_date: "01/01/2025",
          end_date: "",
          delivery_pct: 1,
          student_loan_plan: "No",
          pension_pct: "No",
          // Actual payroll entered for 2026-04 (no _forecastOverrideMonths entry -> locked actual)
          monthly_ym_overrides: { "2026-04:salary": 4000 },
          monthly_overrides: {},
          raw_scalars: {},
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        },
      ],
      pulse_jobs: [
        {
          id: jobId,
          client_id: clientId,
          tab_type: "confirmed",
          job_type: "Project",
          customer_name: "Big Co",
          job_name: "Build",
          revenue: 20000,
          recharged_expenses: 0,
          start_date: "2026-04-01",
          end_date: "2026-05-31",
          date_confirmed: "2026-04-01",
          months_count: 2,
          monthly_ym_revenue: { "2026-04": 10000, "2026-05": 10000 },
        },
      ],
      pulse_job_commissions: [
        {
          id: agrId,
          client_id: clientId,
          job_id: jobId,
          tab_type: "confirmed",
          payee_type: "employee",
          employee_id: empId,
          payee_display_name: "Alice Rep",
          calc_basis: "pct_fee_revenue",
          rate_pct: 10,
          payment_trigger: "monthly_spread",
          spread_months: 2,
          spread_anchor: "job_start",
        },
      ],
      pulse_job_commission_instalments: [
        // 2026-04 instalment (instalment_index 0) whose payout month already has actual payroll (no _payrollCommissionSplitByYm)
        {
          id: "13131313-1313-4131-8131-131313131311",
          client_id: clientId,
          commission_id: agrId,
          job_id: jobId,
          instalment_index: 0,
          scheduled_ym: "2026-04",
          paid_month_ym: "2026-04",
          computed_amount: 1000,
          effective_amount: 1000,
          status: "paid",
          is_locked: true,
        },
        // 2026-05 instalment (instalment_index 1) unpaid forecast -> spreads £1,000 across 2026-04 & 2026-05 (£500 each)
        {
          id: "13131313-1313-4131-8131-131313131312",
          client_id: clientId,
          commission_id: agrId,
          job_id: jobId,
          instalment_index: 1,
          scheduled_ym: "2026-05",
          computed_amount: 1000,
          effective_amount: 1000,
          status: "scheduled",
        },
      ],
      pulse_outgoing_items: [],
    },
  });

  const { syncClientCommissionsBeforeRecalc } = await import("../../services/commissionsService.js");
  const res = await syncClientCommissionsBeforeRecalc(supabase, clientId, {
    clientName: "Duration Client",
  });

  assert.equal(res.skipped, false);
  const { data: updatedEmps } = await supabase.from("pulse_employees").select("*").eq("client_id", clientId);
  const sysRow = updatedEmps.find((e) => e.raw_scalars?._isSystemCommissionRow);
  assert.ok(sysRow, "Expected delivery Commission phasing system row");
  // Only the £1,000 unsettled instalment should be spread (500 + 500), never 2000!
  const aprSalary = Number(sysRow.monthly_ym_overrides?.["2026-04:salary"] || 0);
  const maySalary = Number(sysRow.monthly_ym_overrides?.["2026-05:salary"] || 0);
  assert.equal(aprSalary, 500);
  assert.equal(maySalary, 500);
});

test("Cat126.4 (Issues 5 & 11): Commission phasing labels blocked across expense helpers, PL filters, import, and Portal KPIs", async () => {
  const {
    isCommissionPhasingExpenseLabel,
    isCommissionPhasingOutgoingRow,
  } = await import("../../utils/outgoingFyVisibilityHelpers.js");
  const { isInvalidPlExpenseLabel } = await import("../../services/utils/plCategoryHelpers.js");
  const { isValidExpenseCategory_ } = await import("../../services/nativeOutgoingsSyncService.js");
  const { parseExpensesSpreadsheetRows, buildExpensesImportTemplateBlob } = await import("../../utils/expensesSpreadsheetImport.js");

  assert.equal(isCommissionPhasingExpenseLabel("Commission phasing"), true);
  assert.equal(isCommissionPhasingExpenseLabel("commission phasing (non-delivery)"), true);
  assert.equal(isCommissionPhasingExpenseLabel("Travel & Subsistence"), false);

  assert.equal(isCommissionPhasingOutgoingRow({ name: "Commission phasing", raw_scalars: {} }), true);
  assert.equal(isCommissionPhasingOutgoingRow({ name: "Renamed", raw_scalars: { _isCommissionPhasingRow: true } }), true);
  assert.equal(isCommissionPhasingOutgoingRow({ name: "Rent", is_system_row: false }), false);

  assert.equal(isInvalidPlExpenseLabel("Commission phasing"), true);
  assert.equal(isInvalidPlExpenseLabel("Commission phasing (Non-delivery)"), true);
  assert.equal(isInvalidPlExpenseLabel("Employee commissions"), true);
  assert.equal(isInvalidPlExpenseLabel("Employee commissions (non-delivery)"), true);
  assert.equal(isValidExpenseCategory_("Commission phasing"), false);
  assert.equal(isValidExpenseCategory_("Commission phasing (Non-delivery)"), false);
  assert.equal(isValidExpenseCategory_("Employee commissions"), false);
  assert.equal(isValidExpenseCategory_("Employee commissions (non-delivery)"), false);
  assert.equal(isValidExpenseCategory_("Software Subscriptions"), true);

  // Import parser skips Commission phasing rows, and template builder excludes them
  const parsed = parseExpensesSpreadsheetRows([
    ["Category", "VAT?", "Delivery %", "Apr 26", "May 26"],
    ["Commission phasing", "No", "100%", "500", "500"],
    ["Commission phasing (Non-delivery)", "No", "0%", "200", "200"],
    ["Office Rent", "No", "0%", "1500", "1500"],
  ], {
    fyMonthLabels: ["Apr 26", "May 26"],
    fyMonthCols: [{ colLetter: "G", label: "Apr 26", isoMonth: "2026-04", isReconciled: false }, { colLetter: "H", label: "May 26", isoMonth: "2026-05", isReconciled: false }],
  });
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].name, "Office Rent");

  const tplBlob = await buildExpensesImportTemplateBlob({
    fyLabel: "FY26/27",
    monthLabels: Array.from({ length: 12 }, (_, i) => `M${i + 1}`),
    existingExpenses: [
      { category: "Commission phasing", isSystemRow: false, deliveryPct: "100%", vat: "No" },
      { category: "Commission phasing (Non-delivery)", isSystemRow: true, deliveryPct: "0%", vat: "No" },
      { category: "Software", isSystemRow: false, deliveryPct: "0%", vat: "Yes" },
    ],
  });
  const XLSX = await import("xlsx");
  const wb = XLSX.read(new Uint8Array(await tplBlob.arrayBuffer()), { type: "array" });
  const csvText = XLSX.utils.sheet_to_csv(wb.Sheets[wb.SheetNames[0]]);
  assert.ok(!csvText.includes("Commission phasing"));
  assert.ok(csvText.includes("Software"));

  // Key-data filters human headcount via !s.isSystemCommissionRow and marks system commission expense rows
  const keyDataSrc = readRel("pages/api/portal/key-data.js");
  assert.ok(keyDataSrc.includes("salariesList.filter((s) => !s.isSystemCommissionRow)"));
  assert.ok(
    keyDataSrc.includes("isSystemManagedCommissionExpenseLabel(name)") ||
      keyDataSrc.includes("isCommissionPhasingExpenseLabel(name)")
  );
});

test("Cat126.5 (Issue 6): Cross-FY temporary budget adjustments apply across FY boundaries and do not double-count copied rows", async () => {
  const { computeBudgetModel } = await import("../../services/calcEngine/outgoingsCalc.js");
  const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
  const fyCalendar = computeFyCalendar("01/04/2026", { fyCount: 2 });

  const fy1Item = {
    id: "bi-fy1-alice",
    section: "salary",
    sheet_row_num: 58,
    fy_start_ym: "2026-04",
    name: "Alice Smith",
    fte_salary: 31200,
    fte: 1,
    equiv_salary: 31200,
    pension_opt_in: "No",
    start_date: "01/01/2025",
    end_date: "",
    delivery_pct: 1,
  };
  const fy2Item = {
    id: "bi-fy2-alice",
    section: "salary",
    sheet_row_num: 59, // Row shifted in FY2!
    fy_start_ym: "2027-04",
    name: "Alice Smith",
    fte_salary: 31200,
    fte: 1,
    equiv_salary: 31200,
    pension_opt_in: "No",
    start_date: "01/01/2025",
    end_date: "",
    delivery_pct: 1,
  };

  // Unpaid leave spanning FY1->FY2 boundary attached to FY1 item only
  const crossFyUnpaid = {
    id: "adj-cross-1",
    scope: "budget",
    budget_item_id: "bi-fy1-alice",
    sheet_row_num: 58,
    fy_start_ym: "2026-04",
    adjustment_type: "unpaid_leave",
    start_date: "2027-03-01",
    end_date: "2027-04-30", // Entire April 2027 in FY2!
    enabled: true,
    config: { mode: "calendar_days" },
  };

  const model = computeBudgetModel({
    budgetItems: [fy1Item, fy2Item],
    tenantKeyInfo: {
      fy_start_date: "01/04/2026",
      revenue_or_income_mode: "Revenue",
      direct_costs_mode: "Contractors",
      payroll_tax_tables: {},
    },
    fyCalendar,
    perFyListsEnabled: true,
    salaryParityMinFyStartYm: "2026-04",
    employeeAdjustments: [crossFyUnpaid],
  });

  // Month index 12 is April 2027 (FY2, row 59). Unpaid leave entire month => £0 gross salary!
  const aprCell = model.salaryRuleAppliedCells.find((c) => c.rowNum === 59 && c.ym === "2027-04");
  assert.equal(aprCell?.value, 0, "Expected FY2 Apr 2027 salary to reflect cross-FY unpaid leave");
  assert.equal(model.rows.R113[12], 0, "Expected FY2 Apr 2027 total delivery salary R113 to be 0");

  // Confirm portal/budget.js & pma/budget.js wiring exists
  const portalBudSrc = readRel("pages/api/portal/budget.js");
  assert.ok(portalBudSrc.includes("salaryParityByFy: relBundleRef?.rollups?._budgetRollups?.salaryParityByFy || null"));
  const pmaBudSrc = readRel("pages/api/pma/budget.js");
  assert.ok(pmaBudSrc.includes("copyTemporaryAdjustments: Boolean(body.copyTemporaryAdjustments)"));
});

test("Cat126.6 (Issue 7): Control-plane backup, tenant rename, and relational domains include all new tables", async () => {
  const { RELATIONAL_BACKUP_TABLES } = await import("../../services/supabaseBackupService.js");
  const { BRIDGE_RELATIONAL_SYNC_TABLES, RELATIONAL_DOMAIN_TABLES } = await import("../../services/relationalDomainTables.js");

  const budIdx = RELATIONAL_BACKUP_TABLES.findIndex((s) => s.table === "pulse_budget_items");
  const empIdx = RELATIONAL_BACKUP_TABLES.findIndex((s) => s.table === "pulse_employees");
  const adjIdx = RELATIONAL_BACKUP_TABLES.findIndex((s) => s.table === "pulse_employee_adjustments");
  assert.ok(budIdx >= 0 && empIdx >= 0 && adjIdx > budIdx && adjIdx > empIdx, "pulse_employee_adjustments must restore after pulse_employees and pulse_budget_items");

  assert.equal(BRIDGE_RELATIONAL_SYNC_TABLES.includes("pulse_employee_adjustments"), true);
  assert.equal(RELATIONAL_DOMAIN_TABLES.dir.includes("pulse_employee_adjustments"), true);
  assert.equal(RELATIONAL_DOMAIN_TABLES.pl.includes("pulse_employee_adjustments"), true);
  assert.equal(RELATIONAL_DOMAIN_TABLES.crm.includes("pulse_crm_overrides"), true);

  const renameSrc = readRel("services/tenantRenameService.js");
  assert.ok(renameSrc.includes('"pulse_employee_adjustments"'));
  assert.ok(renameSrc.includes('"pulse_pipeline_snapshots"'));
  assert.ok(renameSrc.includes('"pulse_crm_overrides"'));
});

test("Cat126.7 (Issues 8 & 9): QuickBooks multiplies currencyRate, Xero divides it, overdue invoices convert FX + strip prefix, and direct costs use valid columns", async () => {
  const { convertAccountingInvoiceAmountToBase, normalizeAccountingInvoiceDbRow } = await import("../../services/sharedHelpers.js");
  const { evaluateOverdueInvoicesRows_ } = await import("../../services/alertsOperationalViewsService.js");

  // QuickBooks stores native foreign amount + home-per-foreign ExchangeRate (USD -> GBP @ 0.8 => £800)
  assert.equal(
    convertAccountingInvoiceAmountToBase(1000, {
      currencyCode: "USD",
      baseCurrency: "GBP",
      currencyRate: 0.8,
      accountingTool: "QuickBooks",
      invoiceType: "INVOICE",
    }),
    800
  );
  // Xero stores foreign-per-home CurrencyRate (USD -> GBP @ 1.25 => £800)
  assert.equal(
    convertAccountingInvoiceAmountToBase(1000, {
      currencyCode: "USD",
      baseCurrency: "GBP",
      currencyRate: 1.25,
      accountingTool: "Xero",
      invoiceType: "ACCREC",
    }),
    800
  );

  const qbNorm = normalizeAccountingInvoiceDbRow(
    {
      external_id: "qb-1",
      invoice_number: "INV-001",
      invoice_type: "INVOICE",
      currency_code: "USD",
      currency_rate: 0.8,
      sub_total: 1000,
      tax_total: 0,
      total: 1000,
      amount_paid: 0,
      amount_due: 1000,
      line_items: [{ a: 1000, d: "Dev" }],
    },
    { accountingTool: "QuickBooks", baseCurrency: "GBP" }
  );
  assert.equal(qbNorm.totalGbp, 800);
  assert.equal(qbNorm.amountDueGbp, 800);
  assert.equal(qbNorm.lineItems[0].amountGbp, 800);

  // Overdue invoices FX conversion + StripPre invoice number matching
  const evalRes = evaluateOverdueInvoicesRows_({
    accountingInvoices: [
      {
        id: "inv-qb-fx",
        client_id: "c1",
        invoice_number: "INV-901",
        due_date: "2026-10-01",
        status: "AUTHORISED",
        invoice_type: "INVOICE",
        record_kind: "invoice",
        total: 1000,
        amount_paid: 0,
        amount_due: 1000,
        currency_code: "USD",
        currency_rate: 0.8,
      },
    ],
    jobInvoices: [
      { id: "ji-1", client_id: "c1", job_id: "j1", invoice_ref: "901", send_date: "2026-09-01", days_to_pay: 30, is_placeholder: false },
    ],
    jobsById: new Map([["j1", { id: "j1", customer_name: "US Client", job_name: "Build" }]]),
    clientMapById: new Map([["c1", { id: "c1", client_name: "QB Agency" }]]),
    tenantKeyInfoById: new Map([
      ["c1", { client_id: "c1", accounting_tool: "QuickBooks", primary_currency: "GBP", automation_config: { invoiceNumberFormatting: "StripPre" } }],
    ]),
    todayDate: new Date(2026, 11, 12),
    isAdmin: false,
  });
  assert.equal(evalRes.summary.totalAmountDue, 800);
  assert.equal(evalRes.items[0].amountDue, 800);
  assert.equal(evalRes.items[0].nativeAmountDue, 1000);
  assert.equal(evalRes.items[0].jobId, "j1");

  const dcSrc = readRel("services/portalDirectCostsService.js");
  assert.ok(dcSrc.includes("it.vat_applicable"));
  assert.ok(dcSrc.includes("ce.payment_date"));
});

test("Cat126.8 (Issues 10 & 12): Salary override note cleanup, statutory recovery suppression on manualBaseSalary, and commSyncDirtyDomains/bonus settlement wiring", async () => {
  const { stripManagedAdjustmentNoteLines } = await import("../../utils/salaryAdjustmentCore.js");
  const { computeSalariesRollups } = await import("../../services/calcEngine/salariesCalc.js");
  const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");

  const cleaned = stripManagedAdjustmentNoteLines(
    "User manual note\n[Temporary adjustment] Maternity SMP\nAnother note"
  );
  assert.equal(cleaned, "User manual note\nAnother note");

  const fyCal = computeFyCalendar("01/04/2026", { fyCount: 1 });
  const rollups = computeSalariesRollups({
    employees: [
      {
        id: "emp-1",
        sheet_row_num: 10,
        employee_name: "Bob",
        fte_salary: 31200,
        fte: 1,
        start_date: "01/01/2025",
        end_date: "",
        delivery_pct: 1,
        student_loan_plan: "No",
        pension_pct: "No",
        // User manually overrode 2026-04 salary on Salaries grid
        monthly_ym_overrides: { "2026-04:salary": 2500 },
        monthly_overrides: {},
        raw_scalars: {
          _forecastOverrideMonths: {
            "2026-04": { salary: 2500, manualBaseSalary: 2500 },
          },
        },
      },
    ],
    employeeAdjustments: [
      {
        id: "adj-mat-bob",
        scope: "live",
        employee_id: "emp-1",
        adjustment_type: "maternity",
        start_date: "2026-04-01",
        end_date: "2026-04-30",
        enabled: true,
        config: { schemeMode: "statutory" },
      },
    ],
    tenantKeyInfo: { fy_start_date: "01/04/2026", payroll_tax_tables: {} },
    fyCalendar: fyCal,
  });
  // Month index 0 (2026-04) has manualBaseSalary override -> must NOT credit statutoryRecoveryModelled
  assert.equal(rollups.monthlyRollups[0].statutoryRecoveryModelled, 0);

  const recomputeSrc = readRel("services/masterEngineRecomputeService.js");
  assert.ok(recomputeSrc.includes("commSyncOutboundTabs"));
  const inboundCommitterSrc = readRel("services/sheetBridge/sheetBridgeInboundCommitter.js");
  assert.ok(inboundCommitterSrc.includes("commSyncOutboundTabs"));
  const bridgeSvcSrc = readRel("services/clientSheetBridgeService.js");
  assert.ok(bridgeSvcSrc.includes("commSyncOutboundTabsFromInbound"));
  const relInputsSrc = readRel("services/relationalInputsService.js");
  assert.ok(relInputsSrc.includes("markEmployeeBonusesSettledForMonth_"));
});
