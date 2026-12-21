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
  inspectAccountingNonInvoiceRevenueEntries,
  parseAccountingPlByYm,
  detectPlFromAppAnomalies_,
  saveCrossCheckSignoff,
  clearCrossCheckSignoff,
  CROSS_CHECK_TOLERANCE,
  STAFF_NON_OP_RECLASS_ITEM_KEY,
} = await import("../../services/accountingCrossCheckService.js");
const { updateNativeSingleMonthPL } = await import("../../services/nativeAccountingPullService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { resyncDriftedPlAdjustmentsForClient } = await import("../../services/relationalReconService.js");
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
  assert.equal(may.cells.operating_profit_residual.variance, 500);
  assert.equal(res.drilldownsByYm["2026-05"].invoicedRevenueDetail.nonInvoicePlRevenue, 500);

  // Unsigned unexplained_variance stays in /pma?nav=crosscheck without raising a proactive alert
  const alerts = await checkAccountingCrossCheckDrift_(f.clientId, f.clientName);
  assert.equal(alerts.length, 0);
});

test("Cat70.4: Sign-off suppresses watchdog alerts within £1.00 drift and re-triggers when variance drifts > £1.00", async () => {
  clearAllCaches();
  const f = buildPhasedCrossCheckFixture({ bankPulseOct: 50025, bankBsOct: 50000 });
  const { supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  // Before sign-off: unsigned £25 bank variance does NOT raise a proactive alert
  const alertsBefore = await checkAccountingCrossCheckDrift_(f.clientId, f.clientName);
  assert.equal(alertsBefore.length, 0);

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

  const alertsRedriftedObj = await checkAccountingCrossCheckDrift_({
    clientId: f.clientId,
    clientName: f.clientName,
  });
  assert.equal(alertsRedriftedObj.length, 1);
  assert.equal(alertsRedriftedObj[0].alertType, "accounting_cross_check_drift");
  assert.equal(alertsRedriftedObj[0].periodYm, "2026-05");
  assert.ok(alertsRedriftedObj[0].detail.includes("drifted since sign-off"));

  // Clear sign-off restores unsigned state cleanly (no proactive alert)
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
  const alertsAfterClear = await checkAccountingCrossCheckDrift_(f.clientId, f.clientName);
  assert.equal(alertsAfterClear.length, 0);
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
  assert.ok(navSrc.includes('key: "adminTools"') && navSrc.includes('label: "Tools"') && navSrc.includes('{ key: "crosscheck", label: "Cross-check", handler: onCrossCheck }'));
  assert.ok(navSrc.includes("isAdmin ? [{") && navSrc.includes("isAdmin && isAdminToolsSubActive"));
});

test("Cat70.6: Structural bridges (dividends in lieu of salary, scheduled Outgoings depreciation, subcontractors phasing, CoS recon adjustments, CrossCheckPLArchive & scoped totals)", async () => {
  clearAllCaches();
  const clientId = makeSyntheticUuid(70601);
  const clientName = "Eleven Style Agency Ltd";
  const jobId = makeSyntheticUuid(70602);
  const makeRow36 = (v = "") => new Array(36).fill(v);

  // FY starts 2025-04 -> idx 0 = 2025-04 (missing P&L), idx 1 = 2025-05 (CrossCheckPLArchive), idx 12 = 2026-04 (PLFromApp)
  const perfR2 = makeRow36("");
  perfR2[0] = "Actual"; // 2025-04: no P&L -> must NOT distort period totals!
  perfR2[1] = "Actual"; // 2025-05: covered by CrossCheckPLArchive
  perfR2[12] = "Actual"; // 2026-04: covered by PLFromApp

  const perfR5 = makeRow36(0);
  const perfR18 = makeRow36(0);
  const perfR26 = makeRow36(0);
  const perfR29 = makeRow36(0);
  const perfR30 = makeRow36(0);
  const perfR40 = makeRow36(0);
  const perfR41 = makeRow36(0);
  const perfR47 = makeRow36(0);
  const dashR50 = makeRow36(0);

  // 2025-04 (no P&L): Pulse invoiced = 9999 (must be excluded from totals!)
  perfR5[0] = 9999;
  perfR26[0] = 9999;
  perfR47[0] = 5000;
  dashR50[0] = 5000;

  // 2025-05 (CrossCheckPLArchive): Revenue = 20000 (invoiced = 20000), PAYE = 8000, OH = 1000 -> OpProfit = 11000
  perfR5[1] = 20000;
  perfR26[1] = 20000;
  perfR29[1] = 6000;
  perfR40[1] = 2000;
  perfR41[1] = 1000;
  perfR47[1] = 11000;
  dashR50[1] = 11000;

  // 2026-04 (PLFromApp):
  // Invoiced = 50000, Xero Sales = 50000
  // Xero PAYE = 15000, Pulse PAYE = 15000
  // Xero 321-Subcontractors = 8000; Pulse Contractors Outgoings = 6000 + Job Direct Costs (R18) = 1500 => 7500 (subcontractorPhasingShift = +500)
  // Xero T&S On Jobs = 0 + Recon CoS Adj (+35) => 35; Pulse CoS direct = 35
  // Xero OH (Software) = 2000 + Recon OH Adj (+200) => 2200; Pulse OH ex-dep = 2200, plus Outgoings Scheduled Depreciation = 480 => perfR41 = 2680
  // Pulse Dividends in lieu of salary = 7000 (included in perfR40/R47 -> dashR50 is +7000 higher)
  // perfR29 = 15000 + 7500 = 22500; perfR40 = 0 + 7000 = 7000
  // perfR47 = 50000 - 35 - 22500 - 7000 - 2680 = 17785; dashR50 = 17785 + 7000 = 24785
  perfR5[12] = 50000;
  perfR18[12] = 1500;
  perfR26[12] = 50000;
  perfR29[12] = 22500;
  perfR30[12] = 35;
  perfR40[12] = 7000;
  perfR41[12] = 2680;
  perfR47[12] = 17785;
  dashR50[12] = 24785;

  const makeStmt = (type, rowIdx, vals) => ({
    id: makeSyntheticUuid(70620 + (type === "dashboard" ? 100 : 0) + rowIdx),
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

  const archiveValue = {
    headers: ["Description", "May 2025"],
    pulledAt: "2026-12-11T12:00:00Z",
    rows: [
      { source_tab: "CrossCheckPLArchive", sheet_row_num: 2, row_kind: "section", section: "Income", account_name: "Income", monthly_amounts: [] },
      { source_tab: "CrossCheckPLArchive", sheet_row_num: 3, row_kind: "account", section: "Income", account_name: "Sales", monthly_amounts: [20000] },
      { source_tab: "CrossCheckPLArchive", sheet_row_num: 4, row_kind: "section", section: "Less Cost of Sales", account_name: "Less Cost of Sales", monthly_amounts: [] },
      { source_tab: "CrossCheckPLArchive", sheet_row_num: 5, row_kind: "account", section: "Less Cost of Sales", account_name: "Employee Salaries", monthly_amounts: [6000] },
      { source_tab: "CrossCheckPLArchive", sheet_row_num: 6, row_kind: "section", section: "Less Operating Expenses", account_name: "Less Operating Expenses", monthly_amounts: [] },
      { source_tab: "CrossCheckPLArchive", sheet_row_num: 7, row_kind: "account", section: "Less Operating Expenses", account_name: "Directors Salaries", monthly_amounts: [2000] },
      { source_tab: "CrossCheckPLArchive", sheet_row_num: 8, row_kind: "account", section: "Less Operating Expenses", account_name: "Software", monthly_amounts: [1000] },
    ],
  };

  resetOfflineHarness({
    supabaseSeed: {
      clients: [{ id: clientId, client_name: clientName, status: "Active", metadata: {} }],
      tenant_key_info: [
        {
          client_id: clientId,
          client_name: clientName,
          normalized_key: "eleven_style_agency_ltd",
          fy_start_date: "2025-04-01",
          accounting_tool: "Xero",
          currency_symbol: "£",
          revenue_or_income_mode: "Revenue",
          direct_costs_mode: "Contractors",
          use_gross_profit_method: "Yes",
          accounting_category_mappings: {
            revenue: ["Sales"],
            cosStaffCosts: ["Employee Salaries", "Subcontractors"],
            nonCosStaffCosts: ["Directors Salaries"],
            corporationTax: [],
            depreciation: ["Depreciation Expense"],
            otherCostOfSale: ["Travel and Subsistence (on jobs only)"],
            nonOperatingIncome: [],
            nonOperatingExpenses: [],
            ignore: [],
          },
          contractor_categories: ["321 - Subcontractors"],
          passthrough_categories: [],
          connector_state: {
            pl_headers: ["Description", "April 2026"],
            year0_pl_headers: [],
          },
        },
      ],
      system_config: [
        {
          key: `cross_check_pl_archive:${clientId}`,
          value: JSON.stringify(archiveValue),
          updated_at: "2026-12-11T12:00:00Z",
        },
      ],
      pulse_financial_statements: [
        makeStmt("performance", 2, perfR2),
        makeStmt("performance", 5, perfR5),
        makeStmt("performance", 18, perfR18),
        makeStmt("performance", 26, perfR26),
        makeStmt("performance", 29, perfR29),
        makeStmt("performance", 30, perfR30),
        makeStmt("performance", 40, perfR40),
        makeStmt("performance", 41, perfR41),
        makeStmt("performance", 47, perfR47),
        makeStmt("dashboard", 30, perfR47),
        makeStmt("dashboard", 50, dashR50),
      ],
      accounting_pl_lines: [
        { id: makeSyntheticUuid(70640), client_id: clientId, client_name: clientName, source_tab: "PLFromApp", sheet_row_num: 2, row_kind: "section", section: "Income", account_name: "Income", monthly_amounts: [], synced_at: "2026-12-11T12:00:00Z" },
        { id: makeSyntheticUuid(70641), client_id: clientId, client_name: clientName, source_tab: "PLFromApp", sheet_row_num: 3, row_kind: "account", section: "Income", account_name: "Sales", monthly_amounts: [50000], synced_at: "2026-12-11T12:00:00Z" },
        { id: makeSyntheticUuid(70642), client_id: clientId, client_name: clientName, source_tab: "PLFromApp", sheet_row_num: 4, row_kind: "section", section: "Less Cost of Sales", account_name: "Less Cost of Sales", monthly_amounts: [], synced_at: "2026-12-11T12:00:00Z" },
        { id: makeSyntheticUuid(70643), client_id: clientId, client_name: clientName, source_tab: "PLFromApp", sheet_row_num: 5, row_kind: "account", section: "Less Cost of Sales", account_name: "Employee Salaries", monthly_amounts: [15000], synced_at: "2026-12-11T12:00:00Z" },
        { id: makeSyntheticUuid(70644), client_id: clientId, client_name: clientName, source_tab: "PLFromApp", sheet_row_num: 6, row_kind: "account", section: "Less Cost of Sales", account_name: "Subcontractors", monthly_amounts: [8000], synced_at: "2026-12-11T12:00:00Z" },
        { id: makeSyntheticUuid(70645), client_id: clientId, client_name: clientName, source_tab: "PLFromApp", sheet_row_num: 7, row_kind: "section", section: "Less Operating Expenses", account_name: "Less Operating Expenses", monthly_amounts: [], synced_at: "2026-12-11T12:00:00Z" },
        { id: makeSyntheticUuid(70646), client_id: clientId, client_name: clientName, source_tab: "PLFromApp", sheet_row_num: 8, row_kind: "account", section: "Less Operating Expenses", account_name: "Software", monthly_amounts: [2000], synced_at: "2026-12-11T12:00:00Z" },
      ],
      accounting_invoices: [],
      accounting_direct_costs: [],
      pulse_jobs: [
        { id: jobId, client_id: clientId, client_name: clientName, tab_type: "confirmed", customer_name: "Client A", job_name: "Retainer", start_date: "2025-04-01", end_date: "2026-12-31", no_end_date: false, sheet_row_num: 2 },
      ],
      pulse_job_invoices: [
        { id: makeSyntheticUuid(70651), client_id: clientId, client_name: clientName, job_id: jobId, amount: 9999, invoice_ref: "INV-0", send_date: "2025-04-15", status: "Paid", of_which_recharged: 0, is_placeholder: false },
        { id: makeSyntheticUuid(70652), client_id: clientId, client_name: clientName, job_id: jobId, amount: 20000, invoice_ref: "INV-1", send_date: "2025-05-15", status: "Paid", of_which_recharged: 0, is_placeholder: false },
        { id: makeSyntheticUuid(70653), client_id: clientId, client_name: clientName, job_id: jobId, amount: 50000, invoice_ref: "INV-2", send_date: "2026-04-15", status: "Paid", of_which_recharged: 0, is_placeholder: false },
      ],
      pulse_job_expenses: [],
      pulse_job_period_recognitions: [
        { id: makeSyntheticUuid(70661), client_id: clientId, client_name: clientName, scenario_id: "base", job_id: jobId, tab_type: "confirmed", period_ym: "2025-04", recognised_revenue: 9999, recognised_direct_cost: 0 },
        { id: makeSyntheticUuid(70662), client_id: clientId, client_name: clientName, scenario_id: "base", job_id: jobId, tab_type: "confirmed", period_ym: "2025-05", recognised_revenue: 20000, recognised_direct_cost: 0 },
        { id: makeSyntheticUuid(70663), client_id: clientId, client_name: clientName, scenario_id: "base", job_id: jobId, tab_type: "confirmed", period_ym: "2026-04", recognised_revenue: 50000, recognised_direct_cost: 0 },
      ],
      pulse_outgoing_items: [
        { id: makeSyntheticUuid(70671), client_id: clientId, client_name: clientName, sheet_row_num: 13, section: "contractor", name: "Freelancer A", delivery_pct: 1, is_system_row: false, monthly_ym_amounts: { "2026-04": 6000 }, monthly_amounts: {} },
        { id: makeSyntheticUuid(70672), client_id: clientId, client_name: clientName, sheet_row_num: 118, section: "dividend", name: "Dividends in lieu of salary", delivery_pct: 0, is_system_row: false, monthly_ym_amounts: { "2026-04": 7000 }, monthly_amounts: {} },
        { id: makeSyntheticUuid(70673), client_id: clientId, client_name: clientName, sheet_row_num: 130, section: "expense", name: "Software", delivery_pct: 0, is_system_row: false, monthly_ym_amounts: { "2025-05": 1000, "2026-04": 2200 }, monthly_amounts: {} },
        { id: makeSyntheticUuid(70674), client_id: clientId, client_name: clientName, sheet_row_num: 131, section: "expense", name: "Travel and Subsistence (on jobs only)", delivery_pct: 1, is_system_row: false, monthly_ym_amounts: { "2026-04": 35 }, monthly_amounts: {} },
        { id: makeSyntheticUuid(70675), client_id: clientId, client_name: clientName, sheet_row_num: 224, section: "expense", name: "Depreciation expense", delivery_pct: 0, is_system_row: false, monthly_ym_amounts: { "2026-04": 480 }, monthly_amounts: {} },
      ],
      pulse_pl_adjustments: [
        { id: makeSyntheticUuid(70681), client_id: clientId, client_name: clientName, month_key: "2604", period_ym: "2026-04", line_order: 1, account_name: "Software", amount: 200 },
        { id: makeSyntheticUuid(70682), client_id: clientId, client_name: clientName, month_key: "2604", period_ym: "2026-04", line_order: 2, account_name: "Travel and Subsistence (on jobs only)", amount: 35 },
      ],
      pulse_cash_bank_balances: [],
      pulse_vat_period_actuals: [],
      pulse_vat_schedules: [],
      accounting_balance_sheet_snapshots: [],
      pulse_cross_check_signoffs: [],
    },
    supabaseOptions: { strictSchema: true },
  });

  const res = await evaluateClientAccountingCrossCheck(
    { clientId, clientName },
    { includeYear0: false, nowDate: new Date("2026-12-11T10:00:00Z") }
  );

  // Scoped totals must ignore 2025-04 (missing P&L) and sum only 2025-05 (from CrossCheckPLArchive) + 2026-04 (from PLFromApp)
  assert.equal(res.summary.closedMonthsCount, 3);
  assert.equal(res.summary.plCoverageCount, 2);
  assert.equal(res.totals.pulseInvoicedNet, 70000);
  assert.equal(res.totals.acctPlRevenue, 70000);
  assert.equal(res.totals.invoicedVsAcctRevenue, 0);
  assert.equal(res.totals.operatingProfitResidual, 0);
  assert.equal(res.totals.staffCosts, 0);
  assert.equal(res.totals.overheadsExpenses, 0);
  assert.equal(res.summary.status, "aligned");
  assert.equal(res.summary.unexplainedCount, 0);

  const apr26 = res.months.find((m) => m.ym === "2026-04");
  assert.equal(apr26.cells.staff_costs.pulseAmount, 15000);
  assert.equal(apr26.cells.staff_costs.accountingAmount, 15000);
  assert.equal(apr26.cells.staff_costs.status, "aligned");
  assert.equal(apr26.cells.subcontractors_phasing.pulseAmount, 7500);
  assert.equal(apr26.cells.subcontractors_phasing.accountingAmount, 8000);
  assert.equal(apr26.cells.subcontractors_phasing.status, "explained_timing");
  assert.equal(apr26.cells.direct_costs_billed.variance, 0);
  assert.equal(apr26.cells.direct_costs_billed.status, "aligned");
  assert.equal(apr26.cells.overheads_expenses.variance, 0);
  assert.equal(apr26.cells.overheads_expenses.status, "aligned");
  assert.equal(apr26.cells.pulse_structural_deductions.pulseAmount, -7480);
  assert.equal(apr26.handledDifferently.depreciation.pulseAmount, 480);
});

test("Cat70.7: Completed-jobs lifetime audit excludes pre-FY1 jobs and classifies placeholder-covered gaps as awaiting_invoice", async () => {
  clearAllCaches();
  const f = buildPhasedCrossCheckFixture({ fyStartDate: "2026-04-01" });
  const preFy1JobId = makeSyntheticUuid(70701);
  const placeholderJobId = makeSyntheticUuid(70702);
  const realGapJobId = makeSyntheticUuid(70703);

  f.tables.pulse_jobs.push(
    {
      id: preFy1JobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      customer_name: "Legacy Co",
      job_name: "Pre-FY1 Project",
      project_code: "OLD-1",
      revenue: 17500,
      direct_costs: 0,
      recharged_expenses: 0,
      job_type: "Project",
      start_date: "2024-08-01",
      end_date: "2024-10-31",
      no_end_date: false,
      sheet_row_num: 3,
    },
    {
      id: placeholderJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      customer_name: "Awaiting Bill Co",
      job_name: "Phase 2",
      project_code: "AW-1",
      revenue: 25000,
      direct_costs: 0,
      recharged_expenses: 0,
      job_type: "Project",
      start_date: "2026-05-01",
      end_date: "2026-07-31",
      no_end_date: false,
      sheet_row_num: 4,
    }
  );
  f.tables.pulse_job_invoices.push(
    {
      id: makeSyntheticUuid(70711),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: preFy1JobId,
      amount: 17500,
      invoice_ref: "INV-OLD-1",
      send_date: "2024-10-31",
      status: "Paid",
      of_which_recharged: 0,
      is_placeholder: false,
      raw_cells: [],
    },
    {
      id: makeSyntheticUuid(70712),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: placeholderJobId,
      amount: 15000,
      invoice_ref: "INV-2001",
      send_date: "2026-05-15",
      status: "Paid",
      of_which_recharged: 0,
      is_placeholder: false,
      raw_cells: [],
    },
    {
      id: makeSyntheticUuid(70713),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: placeholderJobId,
      amount: 10000,
      invoice_ref: "Placeholder 2",
      send_date: "2026-08-15",
      status: "Placeholder",
      of_which_recharged: 0,
      is_placeholder: true,
      raw_cells: [],
    }
  );
  f.tables.pulse_job_period_recognitions.push({
    id: makeSyntheticUuid(70721),
    client_id: f.clientId,
    client_name: f.clientName,
    scenario_id: "base",
    job_id: placeholderJobId,
    tab_type: "confirmed",
    period_ym: "2026-05",
    recognised_revenue: 25000,
    recognised_direct_cost: 0,
  });

  // Align May 2026 P&L & Pulse Statements with the added placeholderJob (£15,000 invoiced, £25,000 recognised)
  const updateStmtVal = (type, rowIdx, mIdx, delta) => {
    const row = f.tables.pulse_financial_statements.find((r) => r.statement_type === type && r.row_index === rowIdx);
    if (!row) return;
    row.fy1_months[mIdx] = (Number(row.fy1_months[mIdx]) || 0) + delta;
    row.fy_months_by_index[0][mIdx] = row.fy1_months[mIdx];
  };
  updateStmtVal("performance", 5, 1, 25000);
  updateStmtVal("performance", 26, 1, 25000);
  updateStmtVal("performance", 47, 1, 25000);
  updateStmtVal("dashboard", 9, 1, 25000);
  updateStmtVal("dashboard", 30, 1, 25000);
  f.tables.accounting_pl_lines.find((r) => r.account_name === "Sales").monthly_amounts[0] += 15000;
  // Also mark INV-2001 as paid in May so AR balance at 2026-05 remains unchanged
  f.tables.accounting_invoices.push({
    id: makeSyntheticUuid(70715),
    client_id: f.clientId,
    client_name: f.clientName,
    external_id: "xinv-2001",
    invoice_number: "INV-2001",
    contact_name: "Awaiting Bill Co",
    issue_date: "2026-05-15",
    fully_paid_date: "2026-05-20",
    status: "PAID",
    invoice_type: "ACCREC",
    sub_total: 15000,
    tax_total: 3000,
    total: 18000,
    amount_due: 0,
    record_kind: "invoice",
    sheet_row_num: 3,
  });

  // Step A: only pre-FY1 job + placeholder-covered job -> issueCount === 0 & status === "aligned"
  resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });
  const resPlaceholderOnly = await evaluateClientAccountingCrossCheck(
    { clientId: f.clientId, clientName: f.clientName },
    { includeYear0: false, nowDate: new Date("2026-12-11T10:00:00Z") }
  );
  assert.equal(resPlaceholderOnly.completedJobAudit.excludedPreHorizonCount, 1);
  assert.equal(resPlaceholderOnly.completedJobAudit.checkedCount, 2);
  assert.equal(resPlaceholderOnly.completedJobAudit.awaitingInvoiceCount, 1);
  assert.equal(resPlaceholderOnly.completedJobAudit.issueCount, 0);
  assert.equal(resPlaceholderOnly.completedJobAudit.issues.length, 1);
  assert.equal(resPlaceholderOnly.completedJobAudit.issues[0].status, "awaiting_invoice");
  assert.equal(resPlaceholderOnly.summary.unexplainedCount, 0);
  assert.equal(resPlaceholderOnly.summary.status, "aligned");

  // Step B: add a genuine post-FY1 unbilled gap without placeholder -> flagged as unexplained_variance
  clearAllCaches();
  updateStmtVal("performance", 5, 1, 8000);
  updateStmtVal("performance", 26, 1, 8000);
  updateStmtVal("performance", 47, 1, 8000);
  updateStmtVal("dashboard", 9, 1, 8000);
  updateStmtVal("dashboard", 30, 1, 8000);
  f.tables.pulse_jobs.push({
    id: realGapJobId,
    client_id: f.clientId,
    client_name: f.clientName,
    tab_type: "confirmed",
    customer_name: "Missed Bill Co",
    job_name: "Completed Without Final Bill",
    project_code: "MISS-1",
    revenue: 8000,
    direct_costs: 0,
    recharged_expenses: 0,
    job_type: "Project",
    start_date: "2026-05-01",
    end_date: "2026-07-31",
    no_end_date: false,
    sheet_row_num: 5,
  });
  f.tables.pulse_job_period_recognitions.push({
    id: makeSyntheticUuid(70722),
    client_id: f.clientId,
    client_name: f.clientName,
    scenario_id: "base",
    job_id: realGapJobId,
    tab_type: "confirmed",
    period_ym: "2026-05",
    recognised_revenue: 8000,
    recognised_direct_cost: 0,
  });
  resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });
  const resWithGap = await evaluateClientAccountingCrossCheck(
    { clientId: f.clientId, clientName: f.clientName },
    { includeYear0: false, nowDate: new Date("2026-12-11T10:00:00Z") }
  );
  assert.equal(resWithGap.completedJobAudit.issueCount, 1);
  const gapIssue = resWithGap.completedJobAudit.issues.find((j) => j.jobId === realGapJobId);
  assert.equal(gapIssue.status, "unexplained_variance");
  assert.equal(gapIssue.variance, 8000);
  assert.equal(resWithGap.summary.status, "needs_attention");
});

test("Cat70.8: Delivery_% alignment, FX invoice conversion, non-op director pension reclass, and cumulative/DLA dividends", async () => {
  clearAllCaches();
  const f = buildPhasedCrossCheckFixture({
    fyStartDate: "2026-04-01",
    divPulseOct: 4000,
    divBsOct: 0, // Lump-sum dividends declared later; May draws £4k via DLA!
  });

  // 1. Add unmapped Xero CoS account `Private Healthcare` (£900) where Pulse Outgoings has delivery_pct = 0
  //    AND Xero Operating Expense `Shared Tool` (£400) where Pulse Outgoings has delivery_pct = 0.5
  f.tables.accounting_pl_lines.push(
    {
      id: makeSyntheticUuid(70801),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 10,
      row_kind: "section",
      section: "Less Cost of Sales",
      account_name: "Less Cost of Sales",
      monthly_amounts: [],
      raw_row: ["Less Cost of Sales"],
      synced_at: "2026-12-01T10:00:00Z",
    },
    {
      id: makeSyntheticUuid(70802),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 11,
      row_kind: "account",
      section: "Less Cost of Sales",
      account_name: "Private Healthcare",
      monthly_amounts: [900, 0, 0],
      raw_row: ["Private Healthcare", 900, 0, 0],
      synced_at: "2026-12-01T10:00:00Z",
    },
    {
      id: makeSyntheticUuid(70803),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 12,
      row_kind: "account",
      section: "Less Operating Expenses",
      account_name: "Shared Tool",
      monthly_amounts: [400, 0, 0],
      raw_row: ["Shared Tool", 400, 0, 0],
      synced_at: "2026-12-01T10:00:00Z",
    },
    // One-off £40,000 director pension in `Pensions Costs` (May 2026)
    {
      id: makeSyntheticUuid(70804),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 13,
      row_kind: "account",
      section: "Less Operating Expenses",
      account_name: "Pensions Costs",
      monthly_amounts: [40000, 0, 0],
      raw_row: ["Pensions Costs", 40000, 0, 0],
      synced_at: "2026-12-01T10:00:00Z",
    }
  );
  f.tables.tenant_key_info[0].accounting_category_mappings.nonCosStaffCosts.push("Pensions Costs");

  // Matching Pulse Outgoings rows in May 2026 (idx 1 => colIdx 7):
  //   Private Healthcare: £900 at delivery_pct = 0 => £900 OH
  //   Shared Tool: £400 at delivery_pct = 0.5 => £200 CoS direct + £200 OH
  // Update perfR30 (CoS direct +£200), perfR41 (OH +£1,100), perfR47 (-£1,300) in May 2026
  f.tables.pulse_outgoing_items.push(
    {
      id: makeSyntheticUuid(70811),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "expense",
      name: "Private Healthcare",
      delivery_pct: 0,
      is_system_row: false,
      monthly_amounts: { "7": 900 },
      monthly_ym_amounts: {},
    },
    {
      id: makeSyntheticUuid(70812),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "expense",
      name: "Shared Tool",
      delivery_pct: 0.5,
      is_system_row: false,
      monthly_amounts: { "7": 400 },
      monthly_ym_amounts: {},
    }
  );
  const bumpStmt = (type, rowIdx, mIdx, delta) => {
    const r = f.tables.pulse_financial_statements.find((x) => x.statement_type === type && x.row_index === rowIdx);
    r.fy1_months[mIdx] = (Number(r.fy1_months[mIdx]) || 0) + delta;
    r.fy_months_by_index[0][mIdx] = r.fy1_months[mIdx];
  };
  bumpStmt("performance", 30, 1, 200);
  bumpStmt("performance", 41, 1, 1100);
  bumpStmt("performance", 47, 1, -1300);
  bumpStmt("dashboard", 30, 1, -1300);

  // 2. Replace INV-1001 in accounting_invoices with an equivalent USD invoice (sub_total = 15000 USD / 1.25 = £12,000, total = 18000 USD / 1.25 = £14,400)
  f.tables.accounting_invoices[0].currency_code = "USD";
  f.tables.accounting_invoices[0].currency_rate = 1.25;
  f.tables.accounting_invoices[0].sub_total = 15000;
  f.tables.accounting_invoices[0].total = 18000;

  // 3. Draw £4,000 via DLA in May 2026 so Equity Divs = £0, DLA = £4,000 => Combined = £4,000
  f.tables.accounting_balance_sheet_snapshots[0].dla_period_movement = 4000;

  // 4. Add Pulse Cashflow non-op expense (£40,000 outflow => stored negative as -40000 on R26 in May 2026)
  const cfMv = new Array(36).fill(0);
  cfMv[1] = -40000;
  f.tables.pulse_cashflow_lines = [
    {
      id: makeSyntheticUuid(70820),
      client_id: f.clientId,
      client_name: f.clientName,
      row_index: 26,
      section: "primary",
      line_label: "Non-operating expenses",
      monthly_values: cfMv,
      fy_months_by_index: { "1": cfMv.slice(0, 12), "2": cfMv.slice(12, 24), "3": cfMv.slice(24, 36) },
      raw_row: [],
    },
  ];

  // 5. Reclassify £40,000 Pensions Costs to non-operating for May 2026
  f.tables.pulse_cross_check_signoffs.push({
    id: makeSyntheticUuid(70821),
    client_id: f.clientId,
    client_name: f.clientName,
    period_ym: "2026-05",
    check_domain: "pnl_line",
    item_key: STAFF_NON_OP_RECLASS_ITEM_KEY,
    signed_off_pulse_amount: 0,
    signed_off_accounting_amount: 40000,
    signed_off_variance: -40000,
    reason_tag: "Director pension contribution",
    note_text: "One-off SIPP contribution",
    signed_off_by: "admin@gothrive.uk",
    signed_off_at: "2026-12-11T12:00:00Z",
  });

  resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });

  const res = await evaluateClientAccountingCrossCheck(
    { clientId: f.clientId, clientName: f.clientName },
    { includeYear0: false, nowDate: new Date("2026-12-11T10:00:00Z") }
  );

  const may = res.months[0];
  const mayDrill = res.drilldownsByYm["2026-05"];
  // Unmapped accounts == 0 because Private Healthcare matched Pulse Outgoings delivery_pct (0%)
  assert.equal(may.cells.unmapped_accounts.count, 0);
  assert.equal(mayDrill.reclassifiedCosOverheads.length, 2);
  // FX conversion: 15,000 USD / 1.25 == £12,000, 18,000 USD / 1.25 == £14,400 AR
  assert.equal(mayDrill.invoicedRevenueDetail.accountingInvoicesNet, 12000);
  assert.equal(may.cells.trade_debtors_ar.variance, 0);
  // Reclassification moved £40k out of staff_costs into non-op expenses -> staff_costs & op_profit_residual == £0.00!
  assert.equal(may.cells.staff_costs.accountingAmount, 1500);
  assert.equal(may.cells.staff_costs.variance, 0);
  assert.equal(may.cells.overheads_expenses.variance, 0);
  assert.equal(may.cells.operating_profit_residual.variance, 0);
  assert.equal(may.handledDifferently.nonOperatingExpenses.pulseCashflow, 40000);
  assert.equal(may.handledDifferently.nonOperatingExpenses.accountingPl, 40000);
  assert.equal(may.handledDifferently.nonOperatingExpenses.reclassifiedFromStaff, 40000);
  // Dividends Option A+C: monthly cell is explained_timing (0 monthly alerts!), combined DLA matches £4,000!
  assert.equal(may.cells.dividends_and_drawings.status, "explained_timing");
  assert.equal(may.cells.dividends_and_drawings.combinedVariance, 0);
  assert.equal(res.periodSummaries.last12m.dividends.matchedViaDla, true);
  assert.equal(res.periodSummaries.last12m.dividends.status, "aligned");
  assert.equal(res.fyCalendarMeta.fyStartMonth, 4);
  assert.equal(res.fyCalendarMeta.currentFyStartYm, "2026-04");
  assert.equal(res.summary.unexplainedCount, 0);

  const alerts = await checkAccountingCrossCheckDrift_(f.clientId, f.clientName);
  assert.equal(alerts.length, 0);
});

test("Cat70.9: Step 1 unmatched invoices (Right4 + split refs), Employment Allowance payroll breakdown, and live non-invoice Xero inspection", async () => {
  clearAllCaches();
  const f = buildPhasedCrossCheckFixture({ fyStartDate: "2026-04-01" });

  // 1. Invoice matching:
  //    - Replace default INV-1001 with:
  //      (a) Pulse split invoice "1528" (£4,000 + £3,000 = £7,000) vs Xero "INV-1528" (£7,000) -> matched
  //      (b) Pulse Right4 ref "4118" (£5,000) vs Xero "PARTNER-COM-9894118" (£5,000) -> matched
  //      (c) Xero missing invoice "PARTNER-COM-9937975" (£299.37) -> accountingOnlyInvoices
  //      (d) Pulse-only invoice "9991" (£250.00) -> pulseOnlyInvoices
  f.tables.pulse_job_invoices = [
    {
      id: makeSyntheticUuid(70901),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: f.jobId,
      amount: 4000,
      invoice_ref: "1528",
      send_date: "2026-05-12",
      status: "Paid",
      of_which_recharged: 0,
      is_placeholder: false,
    },
    {
      id: makeSyntheticUuid(70902),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: f.jobId,
      amount: 3000,
      invoice_ref: "1528",
      send_date: "2026-05-12",
      status: "Paid",
      of_which_recharged: 0,
      is_placeholder: false,
    },
    {
      id: makeSyntheticUuid(70903),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: f.jobId,
      amount: 5000,
      invoice_ref: "4118",
      send_date: "2026-05-15",
      status: "Paid",
      of_which_recharged: 0,
      is_placeholder: false,
    },
    {
      id: makeSyntheticUuid(70904),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: f.jobId,
      amount: 250,
      invoice_ref: "9991",
      send_date: "2026-05-20",
      status: "Sent",
      of_which_recharged: 0,
      is_placeholder: false,
    },
  ];
  f.tables.accounting_invoices = [
    {
      id: makeSyntheticUuid(70911),
      client_id: f.clientId,
      client_name: f.clientName,
      invoice_number: "INV-1528",
      contact_name: "Acme Ltd",
      issue_date: "2026-05-12",
      status: "PAID",
      invoice_type: "ACCREC",
      sub_total: 7000,
      tax_total: 1400,
      total: 8400,
      amount_due: 0,
      currency_code: "GBP",
      currency_rate: 1,
      record_kind: "invoice",
    },
    {
      id: makeSyntheticUuid(70912),
      client_id: f.clientId,
      client_name: f.clientName,
      invoice_number: "PARTNER-COM-9894118",
      contact_name: "Shopify International Limited",
      issue_date: "2026-05-15",
      status: "PAID",
      invoice_type: "ACCREC",
      sub_total: 5000,
      tax_total: 0,
      total: 5000,
      amount_due: 0,
      currency_code: "GBP",
      currency_rate: 1,
      record_kind: "invoice",
    },
    {
      id: makeSyntheticUuid(70913),
      client_id: f.clientId,
      client_name: f.clientName,
      invoice_number: "PARTNER-COM-9937975",
      contact_name: "Shopify International Limited",
      issue_date: "2026-05-18",
      status: "PAID",
      invoice_type: "ACCREC",
      sub_total: 299.37,
      tax_total: 0,
      total: 299.37,
      amount_due: 0,
      currency_code: "GBP",
      currency_rate: 1,
      record_kind: "invoice",
    },
  ];

  // 2. Payroll component comparison with Employment Allowance:
  //    Pulse employee on £18,000/yr (£1,500/mo), er_nic = (1500-500)*0.15 = £150/mo covered by EA (£10,500),
  //    while Xero P&L has Salaries £1,500 + Employers NI £150 in May 2026 (EA exhausted in Xero).
  f.tables.tenant_key_info[0].xero_tenant_id = "xero-tenant-709";
  f.tables.tenant_key_info[0].employment_allowance_eligible = "Yes";
  f.tables.tenant_key_info[0].employment_allowance_amount = 10500;
  f.tables.tenant_key_info[0].payroll_tax_tables = {
    "27": {
      eeNicPrimaryThreshold: 1048,
      eeNicUel: 4189,
      eeNicMaxMain: 251.28,
      eeNicRateMain: 0.08,
      eeNicRateAboveUel: 0.02,
      erNicSecondaryThreshold: 500,
      erNicRateAboveSt: 0.15,
      studentLoanThreshold: 2274,
      studentLoanRate: 0.09,
      pensionMinThreshold: 520,
      pensionMaxThreshold: 4189,
      pensionEeRate: 0.05,
      pensionErRate: 0.03,
      payePersonalAllowance: 1047.5,
      payeBasicLimit: 4189,
      payeHigherLimit: 10428,
      payeBasicRate: 0.2,
      payeHigherRate: 0.4,
      payeAdditionalRate: 0.45,
      payeBasicTaxMax: 628.3,
      payeHigherTaxMax: 2495.6,
      payeTaperStart: 8333.33,
      payeTaperEnd: 10428,
      payeTaperRate: 0.5,
      payeTaperMaxReduction: 1047.5,
    },
  };
  f.tables.tenant_key_info[0].accounting_category_mappings.nonCosStaffCosts = ["Salaries", "Employers NI"];
  f.tables.accounting_pl_lines.push({
    id: makeSyntheticUuid(70920),
    client_id: f.clientId,
    client_name: f.clientName,
    source_tab: "PLFromApp",
    sheet_row_num: 9,
    row_kind: "account",
    section: "Less Operating Expenses",
    account_name: "Employers NI",
    monthly_amounts: [150, 0, 0],
    raw_row: ["Employers NI", 150, 0, 0],
    synced_at: "2026-12-01T10:00:00Z",
  });
  f.tables.pulse_employees = [
    {
      id: makeSyntheticUuid(70921),
      client_id: f.clientId,
      client_name: f.clientName,
      sort_order: 1,
      sheet_row_num: 4,
      employee_name: "Jane Dev",
      fte_salary: 18000,
      fte: 1,
      start_date: "2025-01-01",
      end_date: "",
      delivery_pct: 0,
      student_loan_plan: "No",
      pension_pct: "No",
      monthly_overrides: {},
      monthly_ym_overrides: {},
      raw_scalars: {},
      custom_formulas: {},
      field_formulas: {},
    },
  ];

  resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });

  const res = await evaluateClientAccountingCrossCheck(
    { clientId: f.clientId, clientName: f.clientName },
    { includeYear0: false, nowDate: new Date("2026-12-11T10:00:00Z") }
  );

  const mayRev = res.drilldownsByYm["2026-05"].invoicedRevenueDetail;
  assert.equal(mayRev.matchedCount, 2);
  assert.equal(mayRev.accountingOnlyInvoices.length, 1);
  assert.equal(mayRev.accountingOnlyInvoices[0].invoiceNumber, "PARTNER-COM-9937975");
  assert.equal(mayRev.accountingOnlyInvoices[0].amountHome, 299.37);
  assert.equal(mayRev.pulseOnlyInvoices.length, 1);
  assert.equal(mayRev.pulseOnlyInvoices[0].invoiceRef, "9991");

  const mayStaff = res.drilldownsByYm["2026-05"].staffDetail.payrollComponentComparison;
  assert.equal(mayStaff.hasPulseBreakdown, true);
  assert.equal(mayStaff.eaClaimed, 150);
  const salRow = mayStaff.rows.find((r) => r.key === "gross_salaries");
  const niRow = mayStaff.rows.find((r) => r.key === "employer_ni");
  assert.equal(salRow.variance, 0);
  assert.equal(niRow.pulseAmount, 0);
  assert.equal(niRow.accountingAmount, 150);
  assert.equal(niRow.variance, -150);

  // 3. Live non-invoice Xero entries inspection (CreditNote, ManualJournal, Direct Bank RECEIVE)
  const mockFetch = async (url) => {
    const okJson = (obj) => ({ ok: true, status: 200, text: async () => JSON.stringify(obj) });
    if (url.includes("/Accounts?")) {
      return okJson({ Accounts: [{ Code: "200", Name: "Sales", Class: "REVENUE" }] });
    }
    if (url.includes("/CreditNotes?")) {
      return okJson({
        CreditNotes: [
          {
            CreditNoteNumber: "CN-1646",
            Status: "PAID",
            SubTotal: 4750,
            CurrencyRate: 1,
            DateString: "2026-05-20",
            Contact: { Name: "Marmoris Srl" },
            Allocations: [{ Invoice: { InvoiceNumber: "INV-1495" } }],
            LineItems: [{ AccountCode: "200", Description: "Full credit" }],
          },
        ],
      });
    }
    if (url.includes("/ManualJournals?")) {
      return okJson({
        ManualJournals: [
          {
            ManualJournalID: "mj-12345678",
            Status: "POSTED",
            DateString: "2026-05-25",
            Narration: "Accrued income adjustment",
            JournalLines: [{ AccountCode: "200", LineAmount: -1200, Description: "WIP accrual" }],
          },
        ],
      });
    }
    if (url.includes("/BankTransactions?")) {
      return okJson({
        BankTransactions: [
          {
            Status: "AUTHORISED",
            DateString: "2026-05-28",
            Reference: "SHOP-PAY",
            Contact: { Name: "Shopify" },
            LineAmountTypes: "Exclusive",
            LineItems: [{ AccountCode: "200", LineAmount: 499.93, Description: "Commission payout" }],
          },
        ],
      });
    }
    return okJson({});
  };

  const live = await inspectAccountingNonInvoiceRevenueEntries(
    { clientId: f.clientId, clientName: f.clientName },
    { periodYm: "2026-05", fetchImpl: mockFetch, tokenOverride: { accessToken: "tok", tenantId: "xero-tenant-709" } }
  );
  assert.equal(live.success, true);
  assert.equal(live.entries.length, 3);
  assert.equal(live.entries[0].reference, "CN-1646");
  assert.equal(live.entries[0].amount, -4750);
  assert.equal(live.entries[0].description, "Applied to INV-1495");
  assert.equal(live.entriesTotal, -3050.07);
});

test("Cat70.10: Fleet audit fixes — QBO Other Expenses -> Overheads, Summary Revenue + Subcontractor routing, Taxes/ProfitShare payroll, and PL Col 0 guard", async () => {
  clearAllCaches();

  // 1. QBO Other Expenses mapped via Pulse Outgoings expense delivery map + Subcontractor auto-detection & Taxes/Bonus Accrual
  const parsed = parseAccountingPlByYm({
    plHeaders: ["Description", "2026-05"],
    plLines: [
      { source_tab: "PLFromApp", sheet_row_num: 2, row_kind: "section", section: "Income", account_name: "Income", monthly_amounts: [] },
      { source_tab: "PLFromApp", sheet_row_num: 3, row_kind: "account", section: "Income", account_name: "Sales", monthly_amounts: [50000] },
      { source_tab: "PLFromApp", sheet_row_num: 4, row_kind: "section", section: "Cost of Sales", account_name: "Cost of Sales", monthly_amounts: [] },
      { source_tab: "PLFromApp", sheet_row_num: 5, row_kind: "account", section: "Cost of Sales", account_name: "COS - Subcontractor UK", monthly_amounts: [12000] },
      { source_tab: "PLFromApp", sheet_row_num: 6, row_kind: "account", section: "Cost of Sales", account_name: "Wages", monthly_amounts: [10000] },
      { source_tab: "PLFromApp", sheet_row_num: 7, row_kind: "account", section: "Cost of Sales", account_name: "Taxes", monthly_amounts: [1300] },
      { source_tab: "PLFromApp", sheet_row_num: 8, row_kind: "account", section: "Cost of Sales", account_name: "Bonus Accrual", monthly_amounts: [-2500] },
      { source_tab: "PLFromApp", sheet_row_num: 9, row_kind: "section", section: "Other Expenses", account_name: "Other Expenses", monthly_amounts: [] },
      { source_tab: "PLFromApp", sheet_row_num: 10, row_kind: "account", section: "Other Expenses", account_name: "Press cuttings", monthly_amounts: [450] },
      { source_tab: "PLFromApp", sheet_row_num: 11, row_kind: "account", section: "Other Expenses", account_name: "Dividend", monthly_amounts: [3000] },
      { source_tab: "PLFromApp", sheet_row_num: 12, row_kind: "account", section: "Other Expenses", account_name: "Unmapped NonOp Cost", monthly_amounts: [175] },
    ],
    tki: {
      direct_costs_mode: "Contractors",
      contractor_categories: [],
      accounting_category_mappings: {
        revenue: ["Sales"],
        cosStaffCosts: ["COS - Subcontractor UK", "Wages", "Taxes", "Bonus Accrual"],
        nonCosStaffCosts: [],
        ignore: ["Dividend"],
      },
    },
    pulseExpenseDeliveryMap: {
      "press cuttings": { name: "Press cuttings", deliveryPct: 0 },
    },
  });
  const mayPl = parsed["2026-05"];
  assert.equal(mayPl.staffContractors, 12000, "COS - Subcontractor UK must auto-route to staffContractors");
  assert.equal(mayPl.cosStaff, 8800, "Wages (10000) + Taxes (1300) + Bonus Accrual (-2500) = 8800 PAYE");
  assert.equal(mayPl.overheads, 450, "Press cuttings in QBO Other Expenses matching Pulse Outgoings routes to overheads");
  assert.equal(mayPl.nonOpExpenses, 175, "Unmapped Other Expenses remains in nonOpExpenses");
  assert.equal(mayPl.ignored, 3000, "Dividend stays ignored");

  // 2. Summary-revenue-bucket mode (0 real Pulse invoices, 0 accounting_invoices) + Profit share accrual/release & Taxes ER NI
  const f = buildPhasedCrossCheckFixture({ fyStartDate: "2026-04-01" });
  const sumJobId = makeSyntheticUuid(70991);
  f.tables.accounting_invoices = [];
  f.tables.accounting_balance_sheet_snapshots = [];
  f.tables.pulse_jobs = [
    {
      id: sumJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      customer_name: "Summary Bucket",
      job_name: "May 2026 Revenue",
      project_code: "SUM-1",
      revenue: 50000,
      direct_costs: 0,
      recharged_expenses: 0,
      job_type: "Project",
      start_date: "2026-05-01",
      end_date: "2026-05-31",
      no_end_date: false,
      sheet_row_num: 2,
    },
  ];
  f.tables.pulse_job_invoices = [
    {
      id: makeSyntheticUuid(70992),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: sumJobId,
      amount: 50000,
      invoice_ref: "",
      send_date: "2026-05-31",
      status: "Paid",
      of_which_recharged: 0,
      is_placeholder: true,
      raw_cells: [],
    },
  ];
  f.tables.pulse_job_period_recognitions = [
    {
      id: makeSyntheticUuid(70993),
      client_id: f.clientId,
      client_name: f.clientName,
      scenario_id: "base",
      job_id: sumJobId,
      tab_type: "confirmed",
      period_ym: "2026-05",
      recognised_revenue: 50000,
      recognised_direct_cost: 0,
    },
  ];

  // Setup May 2026 only as Actual with £50k rev, £1,500 gross salary + £150 ER NI + £500 profit share accrual - £2,000 profit share release + £2,000 software OH
  // Pulse Op Profit before profit share = 50000 - 1500 - 150 + 2000 - 2000 = 48350? Wait: keep profit share = 10% so op profit = (50000 - (1500+150-2000) - 2000) * 0.9 = 48350 * 0.9 = 43515, accrual = 4835
  f.tables.tenant_key_info[0].accounting_tool = "QuickBooks";
  f.tables.tenant_key_info[0].profit_share_pct = 0.1;
  f.tables.tenant_key_info[0].profit_share_accrual = "Monthly";
  f.tables.tenant_key_info[0].employment_allowance_eligible = "No";
  f.tables.tenant_key_info[0].accounting_category_mappings = {
    revenue: ["Sales"],
    cosStaffCosts: ["Wages", "Taxes", "Bonus Accrual"],
    nonCosStaffCosts: [],
    otherCostOfSale: [],
    nonOperatingIncome: [],
    nonOperatingExpenses: [],
    depreciation: [],
    corporationTax: [],
    ignore: [],
  };
  f.tables.tenant_key_info[0].payroll_tax_tables = {
    "27": {
      eeNicPrimaryThreshold: 1048,
      eeNicUel: 4189,
      eeNicMaxMain: 251.28,
      eeNicRateMain: 0.08,
      eeNicRateAboveUel: 0.02,
      erNicSecondaryThreshold: 500,
      erNicRateAboveSt: 0.15,
      studentLoanThreshold: 2274,
      studentLoanRate: 0.09,
      pensionMinThreshold: 520,
      pensionMaxThreshold: 4189,
      pensionEeRate: 0.05,
      pensionErRate: 0.03,
      payePersonalAllowance: 1047.5,
      payeBasicLimit: 4189,
      payeHigherLimit: 10428,
      payeBasicRate: 0.2,
      payeHigherRate: 0.4,
      payeAdditionalRate: 0.45,
      payeBasicTaxMax: 628.3,
      payeHigherTaxMax: 2495.6,
      payeTaperStart: 8333.33,
      payeTaperEnd: 10428,
      payeTaperRate: 0.5,
      payeTaperMaxReduction: 1047.5,
    },
  };
  f.tables.pulse_employees = [
    {
      id: makeSyntheticUuid(70994),
      client_id: f.clientId,
      client_name: f.clientName,
      sort_order: 1,
      sheet_row_num: 4,
      employee_name: "Sam Dev",
      fte_salary: 18000,
      fte: 1,
      start_date: "2025-01-01",
      end_date: "",
      delivery_pct: 1,
      student_loan_plan: "No",
      pension_pct: "No",
      monthly_overrides: {},
      monthly_ym_overrides: {},
      raw_scalars: {},
      custom_formulas: {},
      field_formulas: {},
    },
  ];
  f.tables.pulse_outgoing_items = [
    { id: makeSyntheticUuid(70995), client_id: f.clientId, client_name: f.clientName, sheet_row_num: 130, section: "expense", name: "Software", delivery_pct: 0, is_system_row: false, monthly_ym_amounts: { "2026-05": 2000 }, monthly_amounts: {} },
    { id: makeSyntheticUuid(70996), client_id: f.clientId, client_name: f.clientName, sheet_row_num: 238, section: "system", name: "Profit share accrual release", is_system_row: true, monthly_ym_amounts: { "2026-05": 2000 }, monthly_amounts: {} },
  ];
  f.tables.pulse_pl_adjustments = [];
  f.tables.pulse_bank_balances = [];
  f.tables.pulse_cash_bank_balances = [];

  // Set only May 2026 (idx 1) as Actual
  const resetRow = (r, valAt1) => {
    r.fy1_months = new Array(12).fill("");
    r.fy1_months[1] = valAt1;
    r.fy_months_by_index = [r.fy1_months, new Array(12).fill(""), new Array(12).fill("")];
  };
  for (const r of f.tables.pulse_financial_statements) {
    if (r.statement_type === "performance") {
      if (r.row_index === 2) resetRow(r, "Actual");
      else if (r.row_index === 5 || r.row_index === 26) resetRow(r, 50000);
      else if (r.row_index === 29) resetRow(r, 4485); // 1500 + 150 + 4835 - 2000 = 4485
      else if (r.row_index === 30 || r.row_index === 31 || r.row_index === 40) resetRow(r, 0);
      else if (r.row_index === 41) resetRow(r, 2000);
      else if (r.row_index === 47) resetRow(r, 43515);
    } else if (r.statement_type === "dashboard") {
      if (r.row_index === 4 || r.row_index === 9) resetRow(r, 50000);
      else if (r.row_index === 12) resetRow(r, 4485);
      else if (r.row_index === 13 || r.row_index === 14 || r.row_index === 15 || r.row_index === 23) resetRow(r, 0);
      else if (r.row_index === 24) resetRow(r, 2000);
      else if (r.row_index === 30) resetRow(r, 43515);
    }
  }
  f.tables.tenant_connector_configs = [
    { client_id: f.clientId, client_name: f.clientName, pl_headers: ["Description", "2026-05"], year0_pl_headers: [] },
  ];
  f.tables.accounting_pl_lines = [
    { id: makeSyntheticUuid(70980), client_id: f.clientId, client_name: f.clientName, source_tab: "PLFromApp", sheet_row_num: 2, row_kind: "section", section: "Income", account_name: "Income", monthly_amounts: [] },
    { id: makeSyntheticUuid(70981), client_id: f.clientId, client_name: f.clientName, source_tab: "PLFromApp", sheet_row_num: 3, row_kind: "account", section: "Income", account_name: "Sales", monthly_amounts: [50000] },
    { id: makeSyntheticUuid(70982), client_id: f.clientId, client_name: f.clientName, source_tab: "PLFromApp", sheet_row_num: 4, row_kind: "section", section: "Cost of Sales", account_name: "Cost of Sales", monthly_amounts: [] },
    { id: makeSyntheticUuid(70983), client_id: f.clientId, client_name: f.clientName, source_tab: "PLFromApp", sheet_row_num: 5, row_kind: "account", section: "Cost of Sales", account_name: "Wages", monthly_amounts: [1500] },
    { id: makeSyntheticUuid(70984), client_id: f.clientId, client_name: f.clientName, source_tab: "PLFromApp", sheet_row_num: 6, row_kind: "account", section: "Cost of Sales", account_name: "Taxes", monthly_amounts: [150] },
    { id: makeSyntheticUuid(70985), client_id: f.clientId, client_name: f.clientName, source_tab: "PLFromApp", sheet_row_num: 7, row_kind: "account", section: "Cost of Sales", account_name: "Bonus Accrual", monthly_amounts: [2835] },
    { id: makeSyntheticUuid(70986), client_id: f.clientId, client_name: f.clientName, source_tab: "PLFromApp", sheet_row_num: 8, row_kind: "section", section: "Expenses", account_name: "Expenses", monthly_amounts: [] },
    { id: makeSyntheticUuid(70987), client_id: f.clientId, client_name: f.clientName, source_tab: "PLFromApp", sheet_row_num: 9, row_kind: "account", section: "Expenses", account_name: "Software", monthly_amounts: [2000] },
  ];

  resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });
  const sumRes = await evaluateClientAccountingCrossCheck(
    { clientId: f.clientId, clientName: f.clientName },
    { includeYear0: false, nowDate: new Date("2026-12-11T10:00:00Z") }
  );

  assert.equal(sumRes.isSummaryRevenueMode, true);
  assert.equal(sumRes.completedJobAudit.issues.length, 0, "Placeholder summary jobs must not trigger incomplete-job warnings");
  const mayCell = sumRes.months[0].cells;
  assert.equal(mayCell.invoiced_vs_acct_revenue.pulseAmount, 50000);
  assert.equal(mayCell.invoiced_vs_acct_revenue.variance, 0);
  assert.equal(mayCell.rev_phasing_bridge.pulseAmount, 0);
  assert.equal(mayCell.operating_profit_residual.variance, 0);

  const pComp = sumRes.drilldownsByYm["2026-05"].staffDetail.payrollComponentComparison;
  assert.equal(pComp.rows.find((r) => r.key === "employer_ni").accountingAmount, 150);
  assert.equal(pComp.rows.find((r) => r.key === "employer_ni").variance, 0);
  const psRow = pComp.rows.find((r) => r.key === "profit_share_accrual");
  assert.ok(psRow, "Profit share accrual/release row must be shown");
  assert.equal(psRow.pulseAmount, 2835, "4835 accrual - 2000 release = 2835");
  assert.equal(psRow.accountingAmount, 2835, "QBO Bonus Accrual matches");
  assert.equal(psRow.variance, 0);
  assert.equal(pComp.rows.find((r) => r.key === "other_payroll"), undefined, "No unexplained other_payroll residual");

  // 3. updateNativeSingleMonthPL: fail closed on missing headers when monthly_amounts exist, + serial header match + summaryTotals update
  const plHeaders12 = ["Description", 45992, 46023, 46054, 46082, 46113, 46143, 46174, 46204, 46235, 46266, 46296, 46327];
  const plRows12 = [
    {
      id: makeSyntheticUuid(70971),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 2,
      row_kind: "section",
      section: "Income",
      account_name: "Income",
      monthly_amounts: [],
      raw_row: ["Income"],
    },
    {
      id: makeSyntheticUuid(70972),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 3,
      row_kind: "account",
      section: "Income",
      account_name: "Sales",
      monthly_amounts: [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000, 11000, 12000],
      raw_row: ["Sales", 1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000, 11000, 12000],
    },
    {
      id: makeSyntheticUuid(70973),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 4,
      row_kind: "total",
      section: "Income",
      account_name: "Total Income",
      monthly_amounts: [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000, 11000, 12000],
      raw_row: ["Total Income", 1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000, 11000, 12000],
    },
  ];

  // Missing pl_headers with existing monthly_amounts must abort fail-closed instead of writing into Col 0
  f.tables.pulse_master_sync_configs = [{ client_id: f.clientId, client_name: f.clientName, pl_headers: [], year0_pl_headers: [] }];
  f.tables.tenant_connector_configs = [{ client_id: f.clientId, client_name: f.clientName, pl_headers: [], year0_pl_headers: [] }];
  f.tables.tenant_key_info[0].connector_state = { pl_headers: [] };
  f.tables.accounting_pl_lines = structuredClone(plRows12);
  invalidateClientRelationalMasterCache(f.clientName);
  resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });
  const ctxNative = { clientId: f.clientId, clientName: f.clientName, connectorPullMode: "native", masterComputeMode: "relational" };
  const freshOct = {
    categories: new Map([["sales", { originalTitle: "Sales", amount: 9999 }]]),
    summaryTotals: new Map([["total income", { originalTitle: "Total Income", amount: 9999 }]]),
    depreciation: 0,
  };
  const guardRes = await updateNativeSingleMonthPL(ctxNative, 2026, 9, freshOct, { persistToDb: false });
  assert.equal(guardRes.aborted, true, "Must abort when pl_headers missing while monthly_amounts exist");

  // With valid serial headers (46296 = 2026-10 at col idx 11 -> monthly_amounts[10]), Col 0 (Dec 2025 = 1000) stays untouched and Total Income updates cleanly
  f.tables.pulse_master_sync_configs = [{ client_id: f.clientId, client_name: f.clientName, pl_headers: plHeaders12, year0_pl_headers: [] }];
  f.tables.tenant_connector_configs = [{ client_id: f.clientId, client_name: f.clientName, pl_headers: plHeaders12, year0_pl_headers: [] }];
  f.tables.tenant_key_info[0].connector_state = { pl_headers: plHeaders12 };
  f.tables.accounting_pl_lines = structuredClone(plRows12);
  invalidateClientRelationalMasterCache(f.clientName);
  resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });
  const okUpd = await updateNativeSingleMonthPL(ctxNative, 2026, 9, freshOct, { persistToDb: false });
  assert.equal(okUpd.success, true);
  assert.equal(okUpd.targetColIdx, 12, "Oct 2026 serial 46296 is 1-based col 12 (monthly_amounts[10])");
  assert.equal(okUpd.nextGrid[2][1], 1000, "Dec 2025 (Col 0) must remain 1000");
  assert.equal(okUpd.nextGrid[2][11], 9999, "Oct 2026 Sales updated");
  assert.equal(okUpd.nextGrid[3][11], 9999, "Oct 2026 Total Income summary row updated");

  // 4. Anomaly detector catches Col 0 == Col 10 & Total Income mismatch
  const badRows = structuredClone(plRows12);
  badRows[1].monthly_amounts[0] = 11000;
  for (let k = 1; k <= 4; k++) {
    badRows.push({
      source_tab: "PLFromApp",
      sheet_row_num: 10 + k,
      row_kind: "account",
      account_name: `Exp ${k}`,
      monthly_amounts: [500, 1, 1, 1, 1, 1, 1, 1, 1, 1, 500, 1],
    });
  }
  const anom = detectPlFromAppAnomalies_(badRows, plHeaders12, { latestClosedYm: "2026-11", currentLondonYm: "2026-12" });
  assert.equal(anom.needsRefresh, true);
  assert.ok(anom.reasons.some((r) => r.includes("Col 0 duplicates Col 10")));
  assert.ok(anom.reasons.some((r) => r.includes("Total Income does not match")));
});

test("Cat70.11: Per-category recon adjustments combine cleanly, fresher bank_recon_periods supersedes stale pulse_pl_adjustments, and resyncDriftedPlAdjustmentsForClient repairs drift without wiping breakdowns", async () => {
  clearAllCaches();
  const f = buildPhasedCrossCheckFixture({ fyStartDate: "2026-04-01" });

  // Configure May 2026 (2605) with Travel - International £1,053.50 in Outgoings, £0 on Accounting P&L,
  // Rent £86 Pulse vs £86 P&L + £100 Recon adj = £186 (Diff -£100), Subsistence £78.23 Pulse vs £75.23 P&L + £39 Recon adj = £114.23 (Diff -£36).
  // Deliberately seed stale pulse_pl_adjustments ('Travel - National' @ 11:32) superseded by fresher bank_recon_periods.pl_adds_json ('Travel - International' @ 12:00).
  f.tables.pulse_outgoing_items = [
    { id: makeSyntheticUuid(71101), client_id: f.clientId, client_name: f.clientName, sheet_row_num: 130, section: "expense", name: "Travel - International", delivery_pct: 0, is_system_row: false, monthly_ym_amounts: { "2026-05": 1053.5 }, monthly_amounts: {} },
    { id: makeSyntheticUuid(71102), client_id: f.clientId, client_name: f.clientName, sheet_row_num: 131, section: "expense", name: "Rent", delivery_pct: 0, is_system_row: false, monthly_ym_amounts: { "2026-05": 86 }, monthly_amounts: {} },
    { id: makeSyntheticUuid(71103), client_id: f.clientId, client_name: f.clientName, sheet_row_num: 132, section: "expense", name: "Subsistence", delivery_pct: 0, is_system_row: false, monthly_ym_amounts: { "2026-05": 78.23 }, monthly_amounts: {} },
  ];
  f.tables.accounting_pl_lines = [
    { id: makeSyntheticUuid(71110), client_id: f.clientId, client_name: f.clientName, source_tab: "PLFromApp", sheet_row_num: 2, row_kind: "section", section: "Income", account_name: "Income", monthly_amounts: [] },
    { id: makeSyntheticUuid(71111), client_id: f.clientId, client_name: f.clientName, source_tab: "PLFromApp", sheet_row_num: 3, row_kind: "account", section: "Income", account_name: "Sales", monthly_amounts: [12000, 0, 0] },
    { id: makeSyntheticUuid(71112), client_id: f.clientId, client_name: f.clientName, source_tab: "PLFromApp", sheet_row_num: 4, row_kind: "section", section: "Less Operating Expenses", account_name: "Less Operating Expenses", monthly_amounts: [] },
    { id: makeSyntheticUuid(71113), client_id: f.clientId, client_name: f.clientName, source_tab: "PLFromApp", sheet_row_num: 5, row_kind: "account", section: "Less Operating Expenses", account_name: "Rent", monthly_amounts: [86, 0, 0] },
    { id: makeSyntheticUuid(71114), client_id: f.clientId, client_name: f.clientName, source_tab: "PLFromApp", sheet_row_num: 6, row_kind: "account", section: "Less Operating Expenses", account_name: "Subsistence", monthly_amounts: [75.23, 0, 0] },
  ];
  f.tables.pulse_pl_adjustments = [
    { id: makeSyntheticUuid(71120), client_id: f.clientId, client_name: f.clientName, month_key: "2605", period_ym: "2026-05", line_order: 0, account_name: "Travel - National", amount: 1053.5, updated_at: "2026-12-08T11:32:00Z" },
    { id: makeSyntheticUuid(71121), client_id: f.clientId, client_name: f.clientName, month_key: "2605", period_ym: "2026-05", line_order: 1, account_name: "Rent", amount: 100, updated_at: "2026-12-08T11:32:00Z" },
    { id: makeSyntheticUuid(71122), client_id: f.clientId, client_name: f.clientName, month_key: "2605", period_ym: "2026-05", line_order: 2, account_name: "Subsistence", amount: 39, updated_at: "2026-12-08T11:32:00Z" },
  ];
  f.tables.bank_recon_periods = [
    {
      id: makeSyntheticUuid(71130),
      client_id: f.clientId,
      client_name: f.clientName,
      month_key: "2605",
      iso_month: "2026-05",
      updated_at: "2026-12-11T12:00:00Z",
      pl_adds_json: [
        { rowNum: 3, accountName: "Travel - International", amount: 1053.5 },
        { rowNum: 4, accountName: "Rent", amount: 100 },
        { rowNum: 5, accountName: "Subsistence", amount: 39 },
      ],
    },
  ];
  f.tables.pulse_bank_recon_breakdowns = [
    {
      id: makeSyntheticUuid(71140),
      client_id: f.clientId,
      client_name: f.clientName,
      period_id: makeSyntheticUuid(71130),
      month_key: "2605",
      breakdown_kind: "revenue",
      line_order: 0,
      cells_json: ["Inv-1", 12000],
    },
  ];

  const h = resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });

  const evalRes = await evaluateClientAccountingCrossCheck(
    { clientId: f.clientId, clientName: f.clientName },
    { includeYear0: false, nowDate: new Date("2026-12-11T10:00:00Z") }
  );
  const mayCats = evalRes.drilldownsByYm["2026-05"].overheadCategoryRows;
  const travelRow = mayCats.find((r) => r.category === "Travel - International");
  const rentRow = mayCats.find((r) => r.category === "Rent");
  const subsRow = mayCats.find((r) => r.category === "Subsistence");
  assert.ok(travelRow, "Fresher bank_recon_periods Travel - International must supersede stale Travel - National");
  assert.equal(travelRow.pulseAmount, 1053.5);
  assert.equal(travelRow.accountingPlAmount, 0);
  assert.equal(travelRow.reconAdjustmentAmount, 1053.5);
  assert.equal(travelRow.variance, 0, "Travel - International nets cleanly to £0.00 once Recon adj is combined");
  assert.equal(mayCats.find((r) => r.category === "Travel - National"), undefined, "Stale Travel - National must not appear");
  assert.equal(rentRow.variance, -100);
  assert.equal(subsRow.variance, -36);

  // Dry-run drift check reports drift without modifying pulse_pl_adjustments or breakdowns
  const dryRes = await resyncDriftedPlAdjustmentsForClient(
    { clientId: f.clientId, clientName: f.clientName },
    { dryRun: true }
  );
  assert.equal(dryRes.driftedCount, 1);
  assert.equal(h.supabase.__getRows("pulse_pl_adjustments").some((r) => r.account_name === "Travel - National"), true);

  // Apply resync repairs pulse_pl_adjustments while leaving pulse_bank_recon_breakdowns intact
  const applyRes = await resyncDriftedPlAdjustmentsForClient(
    { clientId: f.clientId, clientName: f.clientName },
    { dryRun: false }
  );
  assert.equal(applyRes.driftedCount, 1);
  const updatedAdj = h.supabase.__getRows("pulse_pl_adjustments");
  assert.equal(updatedAdj.some((r) => r.account_name === "Travel - National"), false);
  assert.equal(updatedAdj.some((r) => r.account_name === "Travel - International" && r.amount === 1053.5), true);
  assert.equal(h.supabase.__getRows("pulse_bank_recon_breakdowns").length, 1, "Breakdowns must remain untouched");
});
