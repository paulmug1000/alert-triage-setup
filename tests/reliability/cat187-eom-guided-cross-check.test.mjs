import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const APP_ROOT = fs.existsSync(path.join(process.cwd(), "pages"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");

const { evaluateEomSingleMonthCrossCheck } = await import("../../services/eomCrossCheckService.js");
const { getPmaPageTitle } = await import("../../utils/pmaPageTitle.js");

function makeUuid(n) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function makeFakeSupabase(tables) {
  const makeBuilder = (tableName) => {
    const state = {
      rows: Array.isArray(tables[tableName]) ? [...tables[tableName]] : [],
      singleMode: null,
    };
    const api = {
      select() { return api; },
      eq(col, val) {
        state.rows = state.rows.filter((r) => r && r[col] === val);
        return api;
      },
      in(col, vals) {
        const s = new Set(vals || []);
        state.rows = state.rows.filter((r) => r && s.has(r[col]));
        return api;
      },
      ilike(col, val) {
        const needle = String(val || "").toLowerCase();
        state.rows = state.rows.filter((r) => String(r?.[col] || "").toLowerCase() === needle);
        return api;
      },
      order() { return api; },
      range(from, to) {
        state.rows = state.rows.slice(from, to + 1);
        return api;
      },
      limit(n) {
        state.rows = state.rows.slice(0, n);
        return api;
      },
      maybeSingle() {
        state.singleMode = "maybe";
        return api;
      },
      single() {
        state.singleMode = "single";
        return api;
      },
      then(resolve, reject) {
        const data = state.singleMode
          ? (state.rows[0] || null)
          : state.rows;
        return Promise.resolve({ data, error: null }).then(resolve, reject);
      },
    };
    return api;
  };
  return {
    from(tableName) {
      return makeBuilder(tableName);
    },
  };
}

function buildPhasingFixture({ perfFlag = "Actual" } = {}) {
  const clientId = makeUuid(18701);
  const clientName = "Meridian Digital Ltd";
  const jobPhasedOctId = makeUuid(18711); // Billed £12k in Oct, recognised £4k/mo Oct-Dec -> explained_phasing
  const jobPhasedSepId = makeUuid(18712); // Billed £6k in Sep, recognised £3k/mo Sep-Oct -> explained_phasing
  const jobUnbilledDoneId = makeUuid(18713); // No invoice at all, single month Oct -> discrepancy (pulse_job_not_in_accounting)
  const jobOngoingPlaceholderId = makeUuid(18714); // Ongoing Oct-Nov, ONLY future placeholder in Nov, £0 real Xero -> discrepancy!
  const jobPartialBilledId = makeUuid(18715); // Deposit £2k billed in Sep, £4k rec through Oct -> discrepancy (recognition_exceeds_accounting_invoices)
  const oiContractorId = makeUuid(18721);
  const oiOverheadId = makeUuid(18722);

  const acctInvOctId = makeUuid(18731);
  const acctInvSepId = makeUuid(18732);
  const acctInvUnassignedId = makeUuid(18733);
  const acctInvDraftId = makeUuid(18734);
  const acctInvPartialId = makeUuid(18735);

  const dcPhasedOutId = makeUuid(18741); // Dated Oct, assigned to Sep contractor entry -> explainedPhasing
  const dcUnassignedId = makeUuid(18742); // Dated Oct, unassigned -> discrepancy
  const dcPhasedInId = makeUuid(18743); // Dated Sep, assigned to Oct contractor entry -> explainedPhasing

  const perfR2 = new Array(36).fill("Forecast");
  for (let i = 0; i < 6; i++) perfR2[i] = "Actual";
  perfR2[6] = perfFlag; // index 6 = 2026-10 (FY starts 2026-04)

  const perfR26 = new Array(36).fill(0);
  perfR26[6] = 17000;
  const dashR30 = new Array(36).fill(0);
  dashR30[6] = 8000;
  const perfR41 = new Array(36).fill(0);
  perfR41[6] = 1200;

  const tables = {
    clients: [{ id: clientId, client_name: clientName, status: "Active", metadata: {} }],
    tenant_key_info: [{
      client_id: clientId,
      fy_start_date: "2026-04-01",
      fy_count: 3,
      accounting_tool: "Xero",
      currency_symbol: "£",
      use_gross_profit_method: "Yes",
      direct_costs_mode: "Contractors",
      contractor_categories: ["Subcontractors"],
      connector_state: {
        pl_headers: [
          "Description",
          "2025-11", "2025-12", "2026-01", "2026-02", "2026-03", "2026-04",
          "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10",
        ],
      },
      accounting_category_mappings: {
        revenue: ["Sales"],
        cosStaffCosts: ["Wages and Salaries"],
        nonCosStaffCosts: [],
        otherCostOfSale: ["Direct Costs"],
        depreciation: [],
        corporationTax: [],
        nonOperatingIncome: [],
        nonOperatingExpenses: [],
        ignore: [],
      },
    }],
    pulse_master_sync_configs: [{
      client_id: clientId,
      client_name: clientName,
      pl_headers: [
        "Description",
        "2025-11", "2025-12", "2026-01", "2026-02", "2026-03", "2026-04",
        "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10",
      ],
    }],
    accounting_pl_lines: [
      { source_tab: "PLFromApp", sheet_row_num: 1, row_kind: "section", section: "Income", account_name: "Income", monthly_amounts: new Array(12).fill(0) },
      { source_tab: "PLFromApp", sheet_row_num: 2, row_kind: "account", section: "Income", account_name: "Sales", monthly_amounts: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 8000, 15000] },
      { source_tab: "PLFromApp", sheet_row_num: 3, row_kind: "section", section: "Cost of Sales", account_name: "Cost of Sales", monthly_amounts: new Array(12).fill(0) },
      { source_tab: "PLFromApp", sheet_row_num: 4, row_kind: "account", section: "Cost of Sales", account_name: "Subcontractors", monthly_amounts: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 500, 1500] },
      { source_tab: "PLFromApp", sheet_row_num: 5, row_kind: "section", section: "Operating Expenses", account_name: "Operating Expenses", monthly_amounts: new Array(12).fill(0) },
      { source_tab: "PLFromApp", sheet_row_num: 6, row_kind: "account", section: "Operating Expenses", account_name: "Software", monthly_amounts: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1000, 1200] },
    ],
    pulse_financial_statements: [
      { statement_type: "performance", row_index: 2, fy1_months: perfR2.slice(0, 12), fy2_months: perfR2.slice(12, 24), fy3_months: perfR2.slice(24, 36) },
      { statement_type: "performance", row_index: 26, fy1_months: perfR26.slice(0, 12), fy2_months: perfR26.slice(12, 24), fy3_months: perfR26.slice(24, 36) },
      { statement_type: "performance", row_index: 41, fy1_months: perfR41.slice(0, 12), fy2_months: perfR41.slice(12, 24), fy3_months: perfR41.slice(24, 36) },
      { statement_type: "dashboard", row_index: 30, fy1_months: dashR30.slice(0, 12), fy2_months: dashR30.slice(12, 24), fy3_months: dashR30.slice(24, 36) },
    ],
    pulse_jobs: [
      { id: jobPhasedOctId, tab_type: "confirmed", customer_name: "Alpha Co", job_name: "Website Build", project_code: "P-100", revenue: 12000, start_date: "2026-10-01", end_date: "2026-12-31", no_end_date: false, sheet_row_num: 12 },
      { id: jobPhasedSepId, tab_type: "confirmed", customer_name: "Beta Co", job_name: "App Sprint", project_code: "P-101", revenue: 6000, start_date: "2026-09-01", end_date: "2026-10-31", no_end_date: false, sheet_row_num: 13 },
      { id: jobUnbilledDoneId, tab_type: "confirmed", customer_name: "Gamma Co", job_name: "Ghost Job", project_code: "P-102", revenue: 4000, start_date: "2026-10-01", end_date: "2026-10-31", no_end_date: false, sheet_row_num: 14 },
      { id: jobOngoingPlaceholderId, tab_type: "confirmed", customer_name: "Delta Co", job_name: "Ongoing WIP", project_code: "P-103", revenue: 4000, start_date: "2026-10-01", end_date: "2026-11-30", no_end_date: false, sheet_row_num: 15 },
      { id: jobPartialBilledId, tab_type: "confirmed", customer_name: "Epsilon Co", job_name: "Partial Deposit", project_code: "P-104", revenue: 6000, start_date: "2026-09-01", end_date: "2026-11-30", no_end_date: false, sheet_row_num: 16 },
    ],
    pulse_job_invoices: [
      { id: makeUuid(18751), job_id: jobPhasedOctId, accounting_invoice_id: acctInvOctId, amount: 12000, invoice_ref: "INV-100", send_date: "2026-10-05", status: "Authorised", of_which_recharged: 0, is_placeholder: false },
      { id: makeUuid(18752), job_id: jobPhasedSepId, accounting_invoice_id: acctInvSepId, amount: 6000, invoice_ref: "INV-099", send_date: "2026-09-05", status: "Paid", of_which_recharged: 0, is_placeholder: false },
      { id: makeUuid(18753), job_id: jobOngoingPlaceholderId, accounting_invoice_id: null, amount: 4000, invoice_ref: "Placeholder", send_date: "2026-11-15", status: "Placeholder", of_which_recharged: 0, is_placeholder: true },
      { id: makeUuid(18754), job_id: jobPartialBilledId, accounting_invoice_id: acctInvPartialId, amount: 2000, invoice_ref: "INV-098", send_date: "2026-09-10", status: "Paid", of_which_recharged: 0, is_placeholder: false },
    ],
    pulse_job_period_recognitions: [
      { id: makeUuid(18761), job_id: jobPhasedOctId, tab_type: "confirmed", scenario_id: "base", is_retainer: false, period_ym: "2026-10", recognised_revenue: 4000, recognised_direct_cost: 0 },
      { id: makeUuid(18762), job_id: jobPhasedOctId, tab_type: "confirmed", scenario_id: "base", is_retainer: false, period_ym: "2026-11", recognised_revenue: 4000, recognised_direct_cost: 0 },
      { id: makeUuid(18763), job_id: jobPhasedOctId, tab_type: "confirmed", scenario_id: "base", is_retainer: false, period_ym: "2026-12", recognised_revenue: 4000, recognised_direct_cost: 0 },
      { id: makeUuid(18764), job_id: jobPhasedSepId, tab_type: "confirmed", scenario_id: "base", is_retainer: false, period_ym: "2026-09", recognised_revenue: 3000, recognised_direct_cost: 0 },
      { id: makeUuid(18765), job_id: jobPhasedSepId, tab_type: "confirmed", scenario_id: "base", is_retainer: false, period_ym: "2026-10", recognised_revenue: 3000, recognised_direct_cost: 0 },
      { id: makeUuid(18766), job_id: jobUnbilledDoneId, tab_type: "confirmed", scenario_id: "base", is_retainer: false, period_ym: "2026-10", recognised_revenue: 4000, recognised_direct_cost: 0 },
      { id: makeUuid(18767), job_id: jobOngoingPlaceholderId, tab_type: "confirmed", scenario_id: "base", is_retainer: false, period_ym: "2026-10", recognised_revenue: 2000, recognised_direct_cost: 0 },
      { id: makeUuid(18768), job_id: jobOngoingPlaceholderId, tab_type: "confirmed", scenario_id: "base", is_retainer: false, period_ym: "2026-11", recognised_revenue: 2000, recognised_direct_cost: 0 },
      { id: makeUuid(18769), job_id: jobPartialBilledId, tab_type: "confirmed", scenario_id: "base", is_retainer: false, period_ym: "2026-09", recognised_revenue: 2000, recognised_direct_cost: 0 },
      { id: makeUuid(18770), job_id: jobPartialBilledId, tab_type: "confirmed", scenario_id: "base", is_retainer: false, period_ym: "2026-10", recognised_revenue: 2000, recognised_direct_cost: 0 },
    ],
    accounting_invoices: [
      { id: acctInvOctId, external_id: "x-inv-100", invoice_number: "INV-100", contact_name: "Alpha Co", issue_date: "2026-10-05", status: "AUTHORISED", invoice_type: "ACCREC", sub_total: 12000, total: 14400, currency_code: "GBP", currency_rate: 1, record_kind: "invoice" },
      { id: acctInvSepId, external_id: "x-inv-099", invoice_number: "INV-099", contact_name: "Beta Co", issue_date: "2026-09-05", status: "PAID", invoice_type: "ACCREC", sub_total: 6000, total: 7200, currency_code: "GBP", currency_rate: 1, record_kind: "invoice" },
      { id: acctInvUnassignedId, external_id: "x-inv-101", invoice_number: "INV-101", contact_name: "Mystery Client", issue_date: "2026-10-12", status: "AUTHORISED", invoice_type: "ACCREC", sub_total: 3000, total: 3600, currency_code: "GBP", currency_rate: 1, record_kind: "invoice" },
      { id: acctInvDraftId, external_id: "x-inv-102", invoice_number: "DRAFT-102", contact_name: "Zeta Ltd", issue_date: "2026-10-20", status: "DRAFT", invoice_type: "ACCREC", sub_total: 1500, total: 1800, currency_code: "GBP", currency_rate: 1, record_kind: "invoice" },
      { id: acctInvPartialId, external_id: "x-inv-098", invoice_number: "INV-098", contact_name: "Epsilon Co", issue_date: "2026-09-10", status: "PAID", invoice_type: "ACCREC", sub_total: 2000, total: 2400, currency_code: "GBP", currency_rate: 1, record_kind: "invoice" },
    ],
    accounting_direct_costs: [
      { id: dcPhasedOutId, external_id: "bill-1", cost_type: "contractor", supplier_name: "Jane Dev", account_name: "Subcontractors", txn_date: "2026-10-03", net_amount: 1000, status: "AUTHORISED", currency_code: "GBP", currency_rate: 1 },
      { id: dcUnassignedId, external_id: "bill-2", cost_type: "contractor", supplier_name: "Unlinked Studio", account_name: "Subcontractors", txn_date: "2026-10-15", net_amount: 500, status: "AUTHORISED", currency_code: "GBP", currency_rate: 1 },
      { id: dcPhasedInId, external_id: "bill-3", cost_type: "contractor", supplier_name: "Sam Design", account_name: "Subcontractors", txn_date: "2026-09-28", net_amount: 800, status: "PAID", currency_code: "GBP", currency_rate: 1 },
    ],
    pulse_outgoing_items: [
      { id: oiContractorId, sheet_row_num: 30, section: "contractor", name: "Jane Dev", delivery_pct: 1, is_system_row: false, monthly_ym_amounts: { "2026-09": 1000, "2026-10": 800 } },
      { id: oiOverheadId, sheet_row_num: 130, section: "expense", name: "Software", delivery_pct: 0, is_system_row: false, monthly_ym_amounts: { "2026-09": 1000, "2026-10": 1200, "2026-11": 1200 } },
    ],
    pulse_contractor_entries: [
      { id: makeUuid(18781), outgoing_item_id: oiContractorId, accounting_direct_cost_id: dcPhasedOutId, period_ym: "2026-09", external_app_id: "bill-1", amount: 1000, description: "Sep sprint", received_date: "2026-10-03", status: "AUTHORISED", is_placeholder: false },
      { id: makeUuid(18782), outgoing_item_id: oiContractorId, accounting_direct_cost_id: dcPhasedInId, period_ym: "2026-10", external_app_id: "bill-3", amount: 800, description: "Oct work", received_date: "2026-09-28", status: "PAID", is_placeholder: false },
      { id: makeUuid(18783), outgoing_item_id: oiContractorId, accounting_direct_cost_id: null, period_ym: "2026-10", external_app_id: "Placeholder", amount: 650, description: "Forecast contractor", received_date: "2026-10-20", status: "Placeholder", is_placeholder: true },
    ],
    pulse_job_expenses: [],
    pulse_employees: [],
    pulse_nb_to_find: [],
    pulse_pl_adjustments: [],
    bank_recon_periods: [],
    pulse_cash_bank_balances: [],
    pulse_vat_period_actuals: [],
    pulse_vat_schedules: [],
    pulse_cashflow_lines: [],
    system_config: [],
  };
  for (const [tbl, rows] of Object.entries(tables)) {
    if (tbl === "clients" || tbl === "system_config") continue;
    tables[tbl] = rows.map((r) => ({ client_id: clientId, ...r }));
  }
  return { clientId, clientName, tables };
}

test("Cat187.1: Step 1 strictly separates verified job phasing from Pulse jobs with no real accounting invoice", async () => {
  const fx = buildPhasingFixture({ perfFlag: "Actual" });
  const sb = makeFakeSupabase(fx.tables);
  const res = await evaluateEomSingleMonthCrossCheck(
    { clientId: fx.clientId, clientName: fx.clientName },
    { monthKey: "2026-10", isSysAdmin: false, supabase: sb }
  );

  const cd = res.steps.revenue.customerComparison.comparisonData;
  const allRows = [...cd.clientVariances, ...cd.unmatchedAccounting, ...cd.unmatchedPulse];
  const findByClient = (name) => allRows.find((r) => r.clientName === name);

  // Real-invoice backed multi-month phasing => explained_phasing
  const alpha = findByClient("Alpha Co");
  assert.equal(alpha.phasingCategory, "explained_phasing");
  assert.ok(alpha.linkedPhasingJobs.some((j) => j.jobName === "Website Build"));
  assert.ok(alpha.linkedPhasingInvoices.some((i) => i.invoiceNumber === "INV-100"));
  assert.equal(alpha.linkedPhasingJobs[0].sheetRow, undefined, "Non-admin must not receive sheetRow");

  const beta = findByClient("Beta Co");
  assert.equal(beta.phasingCategory, "explained_phasing");
  assert.ok(beta.linkedPhasingInvoices.some((i) => i.invoiceNumber === "INV-099"));

  // Jobs in Pulse with NO real accounting invoice => ALWAYS discrepancy
  const gamma = findByClient("Gamma Co");
  assert.equal(gamma.phasingCategory, "discrepancy");
  assert.equal(gamma.discrepancyKind, "pulse_job_not_in_accounting");

  const delta = findByClient("Delta Co");
  assert.equal(delta.phasingCategory, "discrepancy");
  assert.equal(delta.discrepancyKind, "pulse_job_not_in_accounting");
  assert.match(delta.discrepancyBadge, /placeholder/i);

  // Partially billed job where cumulative recognition > invoiced => discrepancy
  const epsilon = findByClient("Epsilon Co");
  assert.equal(epsilon.phasingCategory, "discrepancy");
  assert.equal(epsilon.discrepancyKind, "recognition_exceeds_accounting_invoices");

  // Unassigned Xero invoice & draft Xero invoice => discrepancy
  assert.equal(findByClient("Mystery Client").phasingCategory, "discrepancy");
  assert.equal(findByClient("Mystery Client").discrepancyKind, "unassigned_accounting_invoice");
  assert.equal(findByClient("Zeta Ltd").phasingCategory, "discrepancy");
  assert.equal(findByClient("Zeta Ltd").discrepancyKind, "draft_accounting");
});

test("Cat187.2: Step 2 separates real phased contractor bills from unassigned bills and unbacked placeholders", async () => {
  const fx = buildPhasingFixture({ perfFlag: "Actual" });
  const sb = makeFakeSupabase(fx.tables);
  const res = await evaluateEomSingleMonthCrossCheck(
    { clientId: fx.clientId, clientName: fx.clientName },
    { monthKey: "2026-10", isSysAdmin: false, supabase: sb }
  );

  const dc = res.steps.directCosts;
  assert.equal(dc.discrepancies.unassignedAccountingBills.length, 1);
  assert.equal(dc.discrepancies.unassignedAccountingBills[0].supplierName, "Unlinked Studio");
  assert.equal(dc.discrepancies.unassignedAccountingBills[0].externalId, "bill-2");

  assert.equal(dc.discrepancies.unbackedPulsePlaceholders.length, 1);
  assert.equal(dc.discrepancies.unbackedPulsePlaceholders[0].amount, 650);

  assert.equal(dc.explainedPhasing.billsDatedThisMonthPhasedElsewhere.length, 1);
  assert.equal(dc.explainedPhasing.billsDatedThisMonthPhasedElsewhere[0].supplierName, "Jane Dev");

  assert.equal(dc.explainedPhasing.billsDatedOtherMonthsRecognisedHere.length, 1);
  assert.equal(dc.explainedPhasing.billsDatedOtherMonthsRecognisedHere[0].supplierName, "Sam Design");
});

test("Cat187.3: Pre-Actual (Forecast) target month is evaluated cleanly via forceIncludeYm", async () => {
  const fx = buildPhasingFixture({ perfFlag: "Forecast" });
  const sb = makeFakeSupabase(fx.tables);
  const res = await evaluateEomSingleMonthCrossCheck(
    { clientId: fx.clientId, clientName: fx.clientName },
    { monthKey: "2026-10", isSysAdmin: true, supabase: sb }
  );

  assert.equal(res.preflight.isMonthMarkedActual, false);
  assert.equal(res.preflight.periodFlag, "Forecast");
  assert.equal(res.preflight.hasPl, true);
});

test("Cat187.4: Security isolation, UI labels, guided 5-step components, and in-place modal hosts", () => {
  assert.equal(getPmaPageTitle({ activeNav: "tools", eomSubView: "revenue_check" }), "PMA - Cross check");

  // Pure-relational guard (zero sheetsClient / googleapis imports)
  const svcSrc = fs.readFileSync(path.join(APP_ROOT, "services/eomCrossCheckService.js"), "utf8");
  assert.equal(/(?:import|from)\s+["'][^"']*(?:sheetsClient|googleapis)/.test(svcSrc), false);

  const eomApiSrc = fs.readFileSync(path.join(APP_ROOT, "pages/api/pma/eom-cross-check.js"), "utf8");
  assert.ok(eomApiSrc.includes("resolveLiveSessionUser"));
  assert.ok(eomApiSrc.includes("assertTrustedOrigin"));
  assert.ok(eomApiSrc.includes("isUserAuthorizedForClient"));
  assert.ok(eomApiSrc.includes("ClientManager"));
  assert.ok(eomApiSrc.includes("isReadOnly"));
  assert.equal(/(?:import|from)\s+["'][^"']*(?:sheetsClient|googleapis)/.test(eomApiSrc), false);

  // Admin-only /api/pma/cross-check must remain strictly Admin-only
  const adminApiSrc = fs.readFileSync(path.join(APP_ROOT, "pages/api/pma/cross-check.js"), "utf8");
  assert.ok(adminApiSrc.includes("System administrator access is required."));

  // ToolsView label & RevenueCheckTab guided 5-step + 5 modals
  const toolsSrc = readModuleFamilySource(APP_ROOT, "components/ToolsView.jsx");
  assert.ok(toolsSrc.includes('["revenue_check", "Cross check"]'));

  const tabSrc = fs.readFileSync(path.join(APP_ROOT, "components/RevenueCheckTab.jsx"), "utf8");
  for (const needle of [
    "EomCrossCheckStep1Revenue",
    "EomCrossCheckStep2DirectCosts",
    "EomCrossCheckStep3Payroll",
    "EomCrossCheckStep4Overheads",
    "EomCrossCheckStep5ProfitSignoff",
    "EomCrossCheckDetailModal",
    "PmaJobModalHost",
    "InvoiceDetailsModal",
    "ExpenseDetailsModal",
    "OutgoingsDetailModal",
  ]) {
    assert.ok(tabSrc.includes(needle), `RevenueCheckTab.jsx must mount ${needle}`);
  }

  const step5Src = fs.readFileSync(path.join(APP_ROOT, "components/eomCrossCheck/EomCrossCheckStep5ProfitSignoff.jsx"), "utf8");
  assert.ok(step5Src.includes("Sign off and mark EoM task as complete"));
});

test("Cat187.5: Unexplained CoS P&L variance triggers needs_attention and non-admin JSON obeys Rule 13", async () => {
  const fx = buildPhasingFixture({ perfFlag: "Actual" });
  // Remove phased/unassigned bills and placeholders, leaving only an extra £2,000 in Accounting P&L CoS
  fx.tables.accounting_direct_costs = [];
  fx.tables.pulse_contractor_entries = [];
  fx.tables.pulse_outgoing_items = fx.tables.pulse_outgoing_items.filter((i) => i.section !== "contractor");
  const subRow = fx.tables.accounting_pl_lines.find((r) => r.account_name === "Subcontractors");
  subRow.monthly_amounts = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2000];

  const sb = makeFakeSupabase(fx.tables);
  const res = await evaluateEomSingleMonthCrossCheck(
    { clientId: fx.clientId, clientName: fx.clientName },
    { monthKey: "2026-10", isSysAdmin: false, supabase: sb }
  );

  assert.equal(res.steps.directCosts.status, "needs_attention");
  assert.equal(res.steps.directCosts.discrepancies.unexplainedCosPlVariance, -2000);

  // Rule 13 check on serialized non-admin payload
  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes('"sheetRow"'), false, "Non-admin JSON must not expose sheetRow");
  for (const forbidden of ["Outgoings tab", "PLComp", "RevFromApp", "Confirmed tab", "Recon sheet"]) {
    assert.equal(serialized.includes(forbidden), false, `Non-admin JSON must not expose ${forbidden}`);
  }
});
