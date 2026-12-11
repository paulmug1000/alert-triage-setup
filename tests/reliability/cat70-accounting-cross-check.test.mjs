import "./helpers/offline-harness.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const {
  parseXeroBalanceSheetChunk,
  parseQuickBooksBalanceSheetChunk,
  invalidateCrossCheckSchemaStatusCache,
} = await import("../../services/accountingBalanceSheetPullService.js");
const {
  evaluateClientAccountingCrossCheck,
  saveCrossCheckSignoff,
  clearCrossCheckSignoff,
  CROSS_CHECK_TOLERANCE,
} = await import("../../services/accountingCrossCheckService.js");
const { checkAccountingCrossCheckDrift_ } = await import("../../services/proactiveChecks.js");
const { ADMIN_ONLY_ALERT_TYPES, ADMIN_ONLY_PROACTIVE_TYPES } = await import("../../utils/helpers.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateStage6SchemaStatusCache } = await import("../../services/stage6SchemaStatus.js");

const APP_ROOT = path.resolve(process.cwd());

function clearAllCaches() {
  invalidateCrossCheckSchemaStatusCache();
  invalidateStage6SchemaStatusCache();
  invalidateTenantKeyInfoCache();
  invalidateSheetContextCache();
}

function makeEmptyRow36() {
  return new Array(36).fill("");
}

function buildPhasedCrossCheckFixture({
  fyStartDate = "2026-04-01",
  manualJournalAmt = 0,
  bankPulseOct = 50000,
  bankBsOct = 50000,
  divPulseOct = 2000,
  divBsOct = -2000,
  includeOverlappingYear0 = false,
} = {}) {
  const clientId = makeSyntheticUuid(70001);
  const clientName = "CrossCheck Phased Co";
  const jobId = makeSyntheticUuid(70002);
  const divId = makeSyntheticUuid(70003);
  const expId = makeSyntheticUuid(70004);

  // FY starts Apr 2026 -> indices 0..7 are 2026-04 .. 2026-11 (assuming current date is 2026-12)
  // Mark May 2026 (idx 1), Jun 2026 (idx 2), Jul 2026 (idx 3) as Actual closed months
  // Job invoiced £12,000 in May 2026 (idx 1), recognised £4,000/mo across May, Jun, Jul 2026
  const perfR2 = makeEmptyRow36();
  perfR2[1] = "Actual";
  perfR2[2] = "Actual";
  perfR2[3] = "Actual";
  perfR2[4] = "Forecast";

  const perfR5 = makeEmptyRow36(); // Confirmed rev
  const perfR26 = makeEmptyRow36(); // Total rev
  const perfR29 = makeEmptyRow36(); // CoS staff
  const perfR30 = makeEmptyRow36(); // CoS direct
  const perfR40 = makeEmptyRow36(); // OH staff
  const perfR41 = makeEmptyRow36(); // OH exp
  const perfR47 = makeEmptyRow36(); // Operating profit
  const perfR75 = makeEmptyRow36(); // Corp tax estimate

  // Overheads = £1,000/mo, Staff = £1,500/mo in May/Jun/Jul -> Total costs = £2,500/mo
  // Recognised rev = £4,000/mo -> Operating profit = £1,500/mo
  for (const m of [1, 2, 3]) {
    perfR5[m] = 4000;
    perfR26[m] = 4000;
    perfR29[m] = 0;
    perfR30[m] = 0;
    perfR40[m] = 1500;
    perfR41[m] = 1000;
    perfR47[m] = 1500;
    perfR75[m] = 285; // 19% corp tax estimate
  }

  const makeStmtRow = (type, rowIdx, vals) => ({
    id: makeSyntheticUuid(70100 + (type === "dashboard" ? 100 : 0) + rowIdx),
    client_id: clientId,
    client_name: clientName,
    statement_type: type,
    row_index: rowIdx,
    section: "",
    line_label: "",
    fy1_months: vals.slice(0, 12),
    fy2_months: vals.slice(12, 24),
    fy3_months: vals.slice(24, 36),
    fy_months_by_index: [vals.slice(0, 12), vals.slice(12, 24), vals.slice(24, 36)],
    raw_row: [],
  });

  const plLines = [
    {
      id: makeSyntheticUuid(70201),
      client_id: clientId,
      client_name: clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 2,
      row_kind: "section",
      section: "Income",
      account_name: "Income",
      monthly_amounts: [],
      raw_row: ["Income"],
      synced_at: "2026-12-01T10:00:00Z",
    },
    {
      id: makeSyntheticUuid(70202),
      client_id: clientId,
      client_name: clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 3,
      row_kind: "account",
      section: "Income",
      account_name: "Sales",
      monthly_amounts: [12000 + manualJournalAmt, 0, 0],
      raw_row: ["Sales", 12000 + manualJournalAmt, 0, 0],
      synced_at: "2026-12-01T10:00:00Z",
    },
    {
      id: makeSyntheticUuid(70203),
      client_id: clientId,
      client_name: clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 4,
      row_kind: "section",
      section: "Less Operating Expenses",
      account_name: "Less Operating Expenses",
      monthly_amounts: [],
      raw_row: ["Less Operating Expenses"],
      synced_at: "2026-12-01T10:00:00Z",
    },
    {
      id: makeSyntheticUuid(70204),
      client_id: clientId,
      client_name: clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 5,
      row_kind: "account",
      section: "Less Operating Expenses",
      account_name: "Salaries",
      monthly_amounts: [1500, 1500, 1500],
      raw_row: ["Salaries", 1500, 1500, 1500],
      synced_at: "2026-12-01T10:00:00Z",
    },
    {
      id: makeSyntheticUuid(70205),
      client_id: clientId,
      client_name: clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 6,
      row_kind: "account",
      section: "Less Operating Expenses",
      account_name: "Software",
      monthly_amounts: [800, 1000, 1000],
      raw_row: ["Software", 800, 1000, 1000],
      synced_at: "2026-12-01T10:00:00Z",
    },
    {
      id: makeSyntheticUuid(70206),
      client_id: clientId,
      client_name: clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 7,
      row_kind: "account",
      section: "Less Operating Expenses",
      account_name: "Depreciation",
      monthly_amounts: [250, 250, 250],
      raw_row: ["Depreciation", 250, 250, 250],
      synced_at: "2026-12-01T10:00:00Z",
    },
    {
      id: makeSyntheticUuid(70207),
      client_id: clientId,
      client_name: clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 8,
      row_kind: "account",
      section: "Less Operating Expenses",
      account_name: "Corporation Tax",
      monthly_amounts: [0, 0, 1200],
      raw_row: ["Corporation Tax", 0, 0, 1200],
      synced_at: "2026-12-01T10:00:00Z",
    },
  ];

  if (includeOverlappingYear0) {
    plLines.push({
      id: makeSyntheticUuid(70208),
      client_id: clientId,
      client_name: clientName,
      source_tab: "Year0PLFromApp",
      sheet_row_num: 3,
      row_kind: "account",
      section: "Income",
      account_name: "Sales",
      monthly_amounts: [9999],
      raw_row: ["Sales", 9999],
      synced_at: "2026-12-01T10:00:00Z",
    });
  }

  return {
    clientId,
    clientName,
    jobId,
    tables: {
      clients: [
        {
          id: clientId,
          client_name: clientName,
          status: "Active",
          metadata: {},
        },
      ],
      tenant_key_info: [
        {
          client_id: clientId,
          client_name: clientName,
          normalized_key: "crosscheck_phased_co",
          fy_start_date: fyStartDate,
          accounting_tool: "Xero",
          currency_symbol: "£",
          revenue_or_income_mode: "Revenue",
          use_gross_profit_method: "Yes",
          accounting_category_mappings: {
            revenue: ["Sales"],
            cosStaffCosts: [],
            nonCosStaffCosts: ["Salaries"],
            corporationTax: ["Corporation Tax"],
            depreciation: ["Depreciation"],
            otherCostOfSale: [],
            nonOperatingIncome: [],
            nonOperatingExpenses: [],
            ignore: [],
          },
          contractor_categories: [],
          passthrough_categories: [],
          connector_state: {
            pl_headers: ["Description", "May 2026", "June 2026", "July 2026"],
            year0_pl_headers: includeOverlappingYear0 ? ["Description", "May 2026"] : [],
          },
        },
      ],
      pulse_financial_statements: [
        makeStmtRow("performance", 2, perfR2),
        makeStmtRow("performance", 5, perfR5),
        makeStmtRow("performance", 26, perfR26),
        makeStmtRow("performance", 29, perfR29),
        makeStmtRow("performance", 30, perfR30),
        makeStmtRow("performance", 40, perfR40),
        makeStmtRow("performance", 41, perfR41),
        makeStmtRow("performance", 47, perfR47),
        makeStmtRow("performance", 75, perfR75),
        makeStmtRow("dashboard", 9, perfR26),
        makeStmtRow("dashboard", 30, perfR47),
      ],
      accounting_pl_lines: plLines,
      accounting_invoices: [
        {
          id: makeSyntheticUuid(70301),
          client_id: clientId,
          client_name: clientName,
          external_id: "xinv-1",
          invoice_number: "INV-1001",
          contact_name: "Acme Client",
          issue_date: "2026-05-15",
          fully_paid_date: "2026-06-10",
          status: "PAID",
          invoice_type: "ACCREC",
          sub_total: 12000,
          tax_total: 2400,
          total: 14400,
          amount_due: 0,
          record_kind: "invoice",
          sheet_row_num: 2,
        },
      ],
      accounting_direct_costs: [],
      pulse_jobs: [
        {
          id: jobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          customer_name: "Acme Client",
          job_name: "Retainer Q2",
          project_code: "AC-01",
          revenue: 12000,
          direct_costs: 0,
          recharged_expenses: 0,
          job_type: "Project",
          start_date: "2026-05-01",
          end_date: "2026-07-31",
          no_end_date: false,
          sheet_row_num: 2,
        },
      ],
      pulse_job_invoices: [
        {
          id: makeSyntheticUuid(70310),
          client_id: clientId,
          client_name: clientName,
          job_id: jobId,
          accounting_invoice_id: makeSyntheticUuid(70301),
          amount: 12000,
          invoice_ref: "INV-1001",
          send_date: "2026-05-15",
          status: "Paid",
          of_which_recharged: 0,
          is_placeholder: false,
          raw_cells: [],
        },
      ],
      pulse_job_expenses: [],
      pulse_job_period_recognitions: [
        { id: makeSyntheticUuid(70321), client_id: clientId, client_name: clientName, scenario_id: "base", job_id: jobId, tab_type: "confirmed", period_ym: "2026-05", recognised_revenue: 4000, recognised_direct_cost: 0 },
        { id: makeSyntheticUuid(70322), client_id: clientId, client_name: clientName, scenario_id: "base", job_id: jobId, tab_type: "confirmed", period_ym: "2026-06", recognised_revenue: 4000, recognised_direct_cost: 0 },
        { id: makeSyntheticUuid(70323), client_id: clientId, client_name: clientName, scenario_id: "base", job_id: jobId, tab_type: "confirmed", period_ym: "2026-07", recognised_revenue: 4000, recognised_direct_cost: 0 },
      ],
      pulse_outgoing_items: [
        // Test colIdxForMonth36(1) = "7" for Software (May 2026) AND monthly_ym_amounts for Jun/Jul!
        {
          id: expId,
          client_id: clientId,
          client_name: clientName,
          section: "expense",
          name: "Software",
          is_system_row: false,
          monthly_amounts: { "7": 1000 },
          monthly_ym_amounts: { "2026-06": 1000, "2026-07": 1000 },
        },
        {
          id: divId,
          client_id: clientId,
          client_name: clientName,
          section: "dividend",
          name: "Director dividends",
          is_system_row: false,
          monthly_amounts: { "7": divPulseOct },
          monthly_ym_amounts: { "2026-06": 0, "2026-07": 0 },
        },
      ],
      // £200 recon adjustment in May 2026 brings Accounting Software (£800) + Recon (£200) = £1,000 == Pulse (£1,000)
      // Also includes a [Total for month] row that MUST be ignored to prevent double-counting!
      pulse_pl_adjustments: [
        { id: makeSyntheticUuid(70401), client_id: clientId, client_name: clientName, month_key: "2605", period_ym: "2026-05", line_order: 1, account_name: "Software", amount: 200 },
        { id: makeSyntheticUuid(70402), client_id: clientId, client_name: clientName, month_key: "2605", period_ym: "2026-05", line_order: 2, account_name: "[Total for month]", amount: 200 },
      ],
      pulse_cash_bank_balances: [
        { id: makeSyntheticUuid(70410), client_id: clientId, client_name: clientName, period_ym: "2026-05", total_balance: bankPulseOct, accounts: [] },
        { id: makeSyntheticUuid(70411), client_id: clientId, client_name: clientName, period_ym: "2026-06", total_balance: 55000, accounts: [] },
        { id: makeSyntheticUuid(70412), client_id: clientId, client_name: clientName, period_ym: "2026-07", total_balance: 60000, accounts: [] },
      ],
      pulse_vat_period_actuals: [],
      pulse_vat_schedules: [],
      accounting_balance_sheet_snapshots: [
        {
          id: makeSyntheticUuid(70501),
          client_id: clientId,
          client_name: clientName,
          period_ym: "2026-05",
          as_of_date: "2026-05-31",
          accounting_tool: "Xero",
          bank_total: bankBsOct,
          bank_accounts_json: [{ accountId: "b1", name: "Main Bank", balance: bankBsOct, included: true }],
          ar_total: 14400, // May invoice INV-1001 paid in June
          ap_total: 0,
          vat_liability: 2400,
          corp_tax_liability: 0,
          dividends_equity_balance: divBsOct,
          dividends_period_movement: Math.abs(divBsOct),
          dla_balance: 0,
          dla_period_movement: 0,
          equity_accounts_json: [],
        },
        {
          id: makeSyntheticUuid(70502),
          client_id: clientId,
          client_name: clientName,
          period_ym: "2026-06",
          as_of_date: "2026-06-30",
          accounting_tool: "Xero",
          bank_total: 55000,
          bank_accounts_json: [],
          ar_total: 0,
          ap_total: 0,
          vat_liability: 2400,
          corp_tax_liability: 0,
          dividends_equity_balance: divBsOct,
          dividends_period_movement: 0,
          dla_balance: 0,
          dla_period_movement: 0,
          equity_accounts_json: [],
        },
        {
          id: makeSyntheticUuid(70503),
          client_id: clientId,
          client_name: clientName,
          period_ym: "2026-07",
          as_of_date: "2026-07-31",
          accounting_tool: "Xero",
          bank_total: 60000,
          bank_accounts_json: [],
          ar_total: 0,
          ap_total: 0,
          vat_liability: 2400,
          corp_tax_liability: 1200,
          dividends_equity_balance: divBsOct,
          dividends_period_movement: 0,
          dla_balance: 0,
          dla_period_movement: 0,
          equity_accounts_json: [],
        },
      ],
      pulse_cross_check_signoffs: [],
    },
  };
}

test("Cat70.1: Xero & QuickBooks multi-month Balance Sheet parsers extract bank inclusion, dividends (with FY reset), DLA, AR, and VAT", () => {
  const xeroAccounts = {
    Accounts: [
      { AccountID: "b1", Name: "Operating Bank", Type: "BANK", Class: "ASSET" },
      { AccountID: "b2", Name: "Savings Excluded", Type: "BANK", Class: "ASSET" },
      { AccountID: "ar1", Name: "Accounts Receivable", Type: "ACCREC", Class: "ASSET", SystemAccount: "DEBTORS" },
      { AccountID: "vat1", Name: "VAT", Type: "CURRLIAB", Class: "LIABILITY" },
      { AccountID: "div1", Name: "Dividends Paid", Type: "EQUITY", Class: "EQUITY" },
      { AccountID: "dla1", Name: "Director's Loan Account", Type: "CURRLIAB", Class: "LIABILITY" },
    ],
  };
  const xeroOpenBs = {
    Reports: [
      {
        Rows: [
          {
            RowType: "Section",
            Title: "Equity",
            Rows: [
              { RowType: "Row", Cells: [{ Value: "Dividends Paid", Attributes: [{ Id: "account", Value: "div1" }] }, { Value: "-5000.00" }] },
              { RowType: "Row", Cells: [{ Value: "Director's Loan Account", Attributes: [{ Id: "account", Value: "dla1" }] }, { Value: "10000.00" }] },
            ],
          },
        ],
      },
    ],
  };
  // Months: 2026-03, 2026-04 (Accounting FY start: April = 4, Dividends Paid resets from -5000 -> -2000!)
  // Xero returns newest-first: cells[1] = 2026-04, cells[2] = 2026-03
  const xeroMultiBs = {
    Reports: [
      {
        Rows: [
          {
            RowType: "Section",
            Title: "Bank",
            Rows: [
              { RowType: "Row", Cells: [{ Value: "Operating Bank", Attributes: [{ Id: "account", Value: "b1" }] }, { Value: "45000" }, { Value: "40000" }] },
              { RowType: "Row", Cells: [{ Value: "Savings Excluded", Attributes: [{ Id: "account", Value: "b2" }] }, { Value: "99000" }, { Value: "99000" }] },
            ],
          },
          {
            RowType: "Section",
            Title: "Current Assets",
            Rows: [
              { RowType: "Row", Cells: [{ Value: "Accounts Receivable", Attributes: [{ Id: "account", Value: "ar1" }] }, { Value: "12000" }, { Value: "8500" }] },
            ],
          },
          {
            RowType: "Section",
            Title: "Current Liabilities",
            Rows: [
              { RowType: "Row", Cells: [{ Value: "VAT", Attributes: [{ Id: "account", Value: "vat1" }] }, { Value: "3100" }, { Value: "2200" }] },
              { RowType: "Row", Cells: [{ Value: "Director's Loan Account", Attributes: [{ Id: "account", Value: "dla1" }] }, { Value: "7500" }, { Value: "9000" }] },
            ],
          },
          {
            RowType: "Section",
            Title: "Equity",
            Rows: [
              { RowType: "Row", Cells: [{ Value: "Dividends Paid", Attributes: [{ Id: "account", Value: "div1" }] }, { Value: "-2000" }, { Value: "-7000" }] },
            ],
          },
        ],
      },
    ],
  };

  const xeroSnaps = parseXeroBalanceSheetChunk({
    accountsJson: xeroAccounts,
    openBsJson: xeroOpenBs,
    multiBsJson: xeroMultiBs,
    monthYms: ["2026-03", "2026-04"],
    tki: {
      bank_account_details: [
        { id: "b1", name: "Operating Bank", included: true },
        { id: "b2", name: "Savings Excluded", included: false },
      ],
    },
    accountingFyStartMonth: 4,
  });

  assert.equal(xeroSnaps.length, 2);
  assert.equal(xeroSnaps[0].bank_total, 40000);
  assert.equal(xeroSnaps[1].bank_total, 45000);
  assert.equal(xeroSnaps[0].ar_total, 8500);
  assert.equal(xeroSnaps[1].vat_liability, 3100);
  assert.equal(xeroSnaps[0].dividends_period_movement, 2000); // -5000 -> -7000
  assert.equal(xeroSnaps[1].dividends_period_movement, 2000); // FY reset at April: 0 -> -2000
  assert.equal(xeroSnaps[0].dla_period_movement, 1000); // Liability DLA 10000 -> 9000 = +1000 drawn
  assert.equal(xeroSnaps[1].dla_period_movement, 1500); // 9000 -> 7500 = +1500 drawn

  // QuickBooks parser (chronological columns + trailing Total column)
  const qbAccounts = {
    QueryResponse: {
      Account: [
        { Id: "1", Name: "Current Account", AccountType: "Bank", Classification: "Asset" },
        { Id: "2", Name: "Debtors", AccountType: "Accounts Receivable", Classification: "Asset" },
        { Id: "3", Name: "VAT Control", AccountType: "Other Current Liability", Classification: "Liability" },
        { Id: "4", Name: "Dividends", AccountType: "Equity", Classification: "Equity" },
      ],
    },
  };
  const qbOpen = { Rows: { Row: [{ ColData: [{ value: "Dividends", id: "4" }, { value: "0" }] }] } };
  const qbMulti = {
    Columns: { Column: [{ ColTitle: "" }, { ColTitle: "May 2026" }, { ColTitle: "Jun 2026" }, { ColTitle: "Total" }] },
    Rows: {
      Row: [
        {
          type: "Section",
          group: "BankAccounts",
          Header: { ColData: [{ value: "Bank" }] },
          Rows: { Row: [{ ColData: [{ value: "Current Account", id: "1" }, { value: "10000" }, { value: "14500" }, { value: "14500" }] }] },
        },
        { ColData: [{ value: "Debtors", id: "2" }, { value: "4000" }, { value: "2500" }, { value: "2500" }] },
        { ColData: [{ value: "VAT Control", id: "3" }, { value: "1200" }, { value: "1800" }, { value: "1800" }] },
        { ColData: [{ value: "Dividends", id: "4" }, { value: "-1500" }, { value: "-3000" }, { value: "-3000" }] },
      ],
    },
  };
  const qbSnaps = parseQuickBooksBalanceSheetChunk({
    accountsJson: qbAccounts,
    openBsJson: qbOpen,
    multiBsJson: qbMulti,
    monthYms: ["2026-05", "2026-06"],
    tki: {},
  });
  assert.equal(qbSnaps[0].bank_total, 10000);
  assert.equal(qbSnaps[1].bank_total, 14500);
  assert.equal(qbSnaps[1].ar_total, 2500);
  assert.equal(qbSnaps[1].vat_liability, 1800);
  assert.equal(qbSnaps[0].dividends_period_movement, 1500);
  assert.equal(qbSnaps[1].dividends_period_movement, 1500);
});

test("Cat70.2: Multi-month phased job reconciles to £0.00 residual, PLFromApp replaces overlapping Year0PLFromApp, and [Total for month] is ignored", async () => {
  clearAllCaches();
  const f = buildPhasedCrossCheckFixture({ includeOverlappingYear0: true });
  resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  const res = await evaluateClientAccountingCrossCheck(
    { clientId: f.clientId, clientName: f.clientName },
    { includeYear0: false, nowDate: new Date("2026-12-11T10:00:00Z") }
  );

  assert.equal(res.summary.status, "aligned");
  assert.equal(res.summary.unexplainedCount, 0);
  assert.equal(res.months.length, 3);
  assert.equal(res.totals.operatingProfitResidual, 0);
  assert.equal(res.totals.invoicedVsAcctRevenue, 0);

  // May 2026: £12,000 invoiced vs £4,000 recognised -> rev phasing shift = -£8,000
  const may = res.months[0];
  assert.equal(may.ym, "2026-05");
  assert.equal(may.cells.invoiced_vs_acct_revenue.status, "aligned");
  assert.equal(may.cells.rev_phasing_bridge.pulseAmount, -8000);
  assert.equal(may.cells.operating_profit_residual.variance, 0);
  assert.equal(may.cells.operating_profit_residual.status, "aligned");
  assert.equal(may.cells.overheads_expenses.status, "aligned"); // £1000 vs £800 + £200 (not £1200!)
  assert.equal(may.cells.closing_bank_balance.status, "aligned");
  assert.equal(may.cells.dividends_and_drawings.status, "aligned");
  assert.equal(may.cells.trade_debtors_ar.status, "aligned");
  // Structural exclusions isolated in footer
  assert.equal(may.handledDifferently.depreciation.accountingPl, 250);
  assert.equal(may.handledDifferently.corpTax.pulseEstimate, 285);
});

test("Cat70.3: Manual revenue journal (> £1.00) triggers invoiced_vs_acct_revenue variance and watchdog alert", async () => {
  clearAllCaches();
  const f = buildPhasedCrossCheckFixture({ manualJournalAmt: 500 });
  resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  const res = await evaluateClientAccountingCrossCheck(
    { clientId: f.clientId, clientName: f.clientName },
    { includeYear0: false, nowDate: new Date("2026-12-11T10:00:00Z") }
  );

  assert.equal(res.summary.status, "needs_attention");
  const may = res.months[0];
  assert.equal(may.cells.invoiced_vs_acct_revenue.status, "unexplained_variance");
  assert.equal(may.cells.invoiced_vs_acct_revenue.variance, -500);
  assert.equal(may.cells.operating_profit_residual.status, "unexplained_variance");
  assert.equal(may.cells.operating_profit_residual.variance, -500);
  assert.equal(res.drilldownsByYm["2026-05"].invoicedRevenueDetail.nonInvoicePlRevenue, 500);

  const alerts = await checkAccountingCrossCheckDrift_(f.clientId, f.clientName);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].alertType, "accounting_cross_check_drift");
  assert.equal(alerts[0].periodYm, "2026-05");
  assert.ok(alerts[0].issues.some((i) => i.key === "invoiced_vs_acct_revenue"));
});

test("Cat70.4: Sign-off suppresses watchdog alerts within £1.00 drift and re-triggers when variance drifts > £1.00", async () => {
  clearAllCaches();
  const f = buildPhasedCrossCheckFixture({ bankPulseOct: 50025, bankBsOct: 50000 });
  const { supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  // Before sign-off: £25 bank variance triggers alert
  const alertsBefore = await checkAccountingCrossCheckDrift_(f.clientId, f.clientName);
  assert.equal(alertsBefore.length, 1);

  // Sign off the £25.00 bank variance
  await saveCrossCheckSignoff({
    clientId: f.clientId,
    clientName: f.clientName,
    periodYm: "2026-05",
    checkDomain: "balance_sheet",
    itemKey: "closing_bank_balance",
    pulseAmount: 50025,
    accountingAmount: 50000,
    reasonTag: "FX / rounding",
    noteText: "Approved £25 FX float difference",
    signedOffBy: "admin@gothrive.uk",
  });

  // Small 0.60 drift (<= £1.00) -> remains signed_off, 0 alerts
  await supabase
    .from("pulse_cash_bank_balances")
    .update({ total_balance: 50025.6 })
    .eq("client_id", f.clientId)
    .eq("period_ym", "2026-05");

  const evalSmallDrift = await evaluateClientAccountingCrossCheck(
    { clientId: f.clientId, clientName: f.clientName },
    { includeYear0: false, nowDate: new Date("2026-12-11T10:00:00Z") }
  );
  assert.equal(evalSmallDrift.months[0].cells.closing_bank_balance.status, "signed_off");
  const alertsSuppressed = await checkAccountingCrossCheckDrift_(f.clientId, f.clientName);
  assert.equal(alertsSuppressed.length, 0);

  // Larger £2.50 drift (> £1.00) -> transitions to drifted_since_signoff and re-raises alert
  await supabase
    .from("pulse_cash_bank_balances")
    .update({ total_balance: 50027.5 })
    .eq("client_id", f.clientId)
    .eq("period_ym", "2026-05");

  const evalBigDrift = await evaluateClientAccountingCrossCheck(
    { clientId: f.clientId, clientName: f.clientName },
    { includeYear0: false, nowDate: new Date("2026-12-11T10:00:00Z") }
  );
  assert.equal(evalBigDrift.months[0].cells.closing_bank_balance.status, "drifted_since_signoff");
  assert.equal(evalBigDrift.months[0].cells.closing_bank_balance.driftFromSignoff, 2.5);
  const alertsRedrifted = await checkAccountingCrossCheckDrift_(f.clientId, f.clientName);
  assert.equal(alertsRedrifted.length, 1);
  assert.ok(alertsRedrifted[0].detail.includes("drifted since sign-off"));

  // Clear sign-off restores unsigned state cleanly
  await clearCrossCheckSignoff({
    clientId: f.clientId,
    clientName: f.clientName,
    periodYm: "2026-05",
    checkDomain: "balance_sheet",
    itemKey: "closing_bank_balance",
  });
  const evalCleared = await evaluateClientAccountingCrossCheck(
    { clientId: f.clientId, clientName: f.clientName },
    { includeYear0: false, nowDate: new Date("2026-12-11T10:00:00Z") }
  );
  assert.equal(evalCleared.months[0].cells.closing_bank_balance.status, "unexplained_variance");
});

test("Cat70.5: Admin-only security isolation for alerts, NavShell, and /api/pma/cross-check (403 for non-admins)", () => {
  assert.equal(CROSS_CHECK_TOLERANCE, 1.0);
  assert.equal(ADMIN_ONLY_PROACTIVE_TYPES.has("accounting_cross_check_drift"), true);
  assert.equal(ADMIN_ONLY_ALERT_TYPES.has("accounting_cross_check_drift"), true);

  const apiSrc = fs.readFileSync(path.join(APP_ROOT, "pages/api/pma/cross-check.js"), "utf8");
  assert.ok(apiSrc.includes("resolveLiveSessionUser"));
  assert.ok(apiSrc.includes("assertTrustedOrigin"));
  assert.ok(apiSrc.includes("isReadOnlySession(sessionUser)"));
  assert.ok(apiSrc.includes("res.status(403)"));

  const navSrc = fs.readFileSync(path.join(APP_ROOT, "components/NavShell.jsx"), "utf8");
  assert.ok(navSrc.includes('isAdmin ? [{ key: "crosscheck", label: "Cross-check", handler: onCrossCheck }] : []'));
});
