/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 1: DIRECT RELATIONAL & SHEET BRIDGE ADMIN INSPECTORS
 * ============================================================================
 * Powers the `/pma?nav=db` direct inspection modal without loading virtual
 * sheet blueprints or `master_sheet_grids`:
 *   1. Relational domain table browser (`pulse_jobs`, `pulse_job_invoices`, ...)
 *   2. Master comparison direct inspector (`InvComp`, `DirComp`, `CRMComp`,
 *      `PLComp`, `TimeComp`, `Outgoings`)
 *   3. Sheet Bridge diagnostics (`projectRelationalTabForBridge` dry-run +
 *      `pulse_sheet_bridge_layout_map` + `pulse_sheet_bridge_baselines`)
 *   4. Execution & automation log viewer (`pulse_execution_logs`,
 *      `pulse_automation_logs`)
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadPersistedOrEvaluateMasterComparisonTab } from "./nativeMasterComparisonService.js";
import { evaluateStage1MasterComparisonTabDirect, STAGE1_RELATIONAL_COMP_TABS } from "./relationalMasterPlTimeService.js";
import { projectRelationalTabForBridge } from "./sheetBridge/sheetBridgeProjector.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/relationalAdminInspectorService.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function escapeIlikePattern_(val) {
  return String(val ?? "")
    .replace(/[\r\n"'\\(),%_]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildIlikeTokens_(terms) {
  return (Array.isArray(terms) ? terms : [])
    .slice(0, 6)
    .flatMap((t) => String(t ?? "").split(/[%_*,()"'\\\r\n]+/))
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 12);
}

function clampPagination_(limit, offset) {
  const cleanLimit = Math.min(200, Math.max(1, Number.parseInt(limit ?? 50, 10) || 50));
  const cleanOffset = Math.max(0, Number.parseInt(offset ?? 0, 10) || 0);
  return { limit: cleanLimit, offset: cleanOffset };
}

function sliceGridWindow_(grid, maxRows = 200, maxCols = 60) {
  const safeGrid = Array.isArray(grid) ? grid : [];
  const rowCap = Math.min(500, Math.max(1, Number.parseInt(String(maxRows), 10) || 200));
  const colCap = Math.min(120, Math.max(1, Number.parseInt(String(maxCols), 10) || 60));
  const totalRows = safeGrid.length;
  let totalCols = 0;
  const rows = [];
  for (let r = 0; r < totalRows; r++) {
    const row = Array.isArray(safeGrid[r]) ? safeGrid[r] : [];
    if (row.length > totalCols) totalCols = row.length;
    if (r < rowCap) {
      rows.push(row.slice(0, colCap).map((v) => (v === null || v === undefined ? "" : v)));
    }
  }
  return {
    rows,
    totalRows,
    totalCols,
    truncatedRows: totalRows > rowCap,
    truncatedCols: totalCols > colCap,
  };
}

export const INSPECTABLE_RELATIONAL_TABLES = Object.freeze({
  // Jobs & retainers
  pulse_jobs: Object.freeze({
    group: "Jobs & retainers",
    scope: "client_id",
    label: "Jobs & retainers",
    cols: "id, client_id, tab_type, sort_order, sheet_row_num, sheet_child_row_count, customer_name, job_name, project_code, revenue, direct_costs, recharged_expenses, job_type, product_line, lead_source, start_date, end_date, likelihood_pct, copied_to_confirmed, is_job_costing, updated_at",
    orderBy: [{ col: "tab_type", ascending: true }, { col: "sheet_row_num", ascending: true }],
    searchCols: ["customer_name", "job_name", "project_code"],
  }),
  pulse_job_invoices: Object.freeze({
    group: "Jobs & retainers",
    scope: "client_id",
    label: "Job invoices",
    cols: "id, client_id, job_id, accounting_invoice_id, slot_order, row_offset, slot_index, amount, invoice_ref, send_date, days_to_pay, status, of_which_recharged, cost_month, is_placeholder, updated_at",
    orderBy: [{ col: "job_id", ascending: true }, { col: "slot_order", ascending: true }],
    searchCols: ["invoice_ref", "status"],
  }),
  pulse_job_expenses: Object.freeze({
    group: "Jobs & retainers",
    scope: "client_id",
    label: "Job expenses",
    cols: "id, client_id, job_id, accounting_direct_cost_id, slot_order, row_offset, slot_index, description, amount, vat_applicable, received_date, days_to_pay, status, external_app_id, is_placeholder, updated_at",
    orderBy: [{ col: "job_id", ascending: true }, { col: "slot_order", ascending: true }],
    searchCols: ["description", "external_app_id"],
  }),
  pulse_retainer_series: Object.freeze({
    group: "Jobs & retainers",
    scope: "client_id",
    label: "Retainer series",
    cols: "id, client_id, tab_type, series_type, series_key, customer_name, series_name, project_code, base_revenue, base_direct_costs, billing_interval_months, start_date, end_date, no_end_date, updated_at",
    orderBy: [{ col: "customer_name", ascending: true }, { col: "series_name", ascending: true }],
    searchCols: ["customer_name", "series_name", "project_code"],
  }),
  pulse_retainer_rate_tiers: Object.freeze({
    group: "Jobs & retainers",
    scope: "client_id",
    label: "Retainer rate tiers",
    cols: "id, client_id, retainer_series_id, effective_from_ym, effective_to_ym, monthly_revenue, monthly_direct_costs, billing_interval_months, billing_timing, invoice_send_day, tier_status, product_line, change_reason, created_by, updated_at",
    orderBy: [{ col: "effective_from_ym", ascending: true }],
    searchCols: ["effective_from_ym", "tier_status", "product_line", "change_reason"],
  }),
  pulse_retainer_periods: Object.freeze({
    group: "Jobs & retainers",
    scope: "client_id",
    label: "Retainer periods",
    cols: "id, client_id, tab_type, retainer_series_id, job_id, period_index, period_ym, customer_name, job_name, start_date, end_date, revenue, direct_costs, rate_tier_id, period_status, is_manual_override, billing_group_key, updated_at",
    orderBy: [{ col: "period_ym", ascending: true }, { col: "period_index", ascending: true }],
    searchCols: ["customer_name", "job_name", "period_ym", "period_status", "billing_group_key"],
  }),
  pulse_pipeline_snapshots: Object.freeze({
    group: "Jobs & retainers",
    scope: "client_id",
    label: "Weekly pipeline snapshots",
    cols: "id, client_id, week_start_date, captured_at, capture_source, revenue_or_income_mode, deal_count, project_count, retainer_count, unweighted_revenue, weighted_revenue, unweighted_income, weighted_income, nb_to_find_fy_label, nb_to_find_fy_remaining, pipeline_in_fy_weighted, updated_at",
    orderBy: [{ col: "week_start_date", ascending: false }],
    searchCols: ["week_start_date", "capture_source", "nb_to_find_fy_label"],
  }),
  pulse_pipeline_snapshot_items: Object.freeze({
    group: "Jobs & retainers",
    scope: "client_id",
    label: "Weekly pipeline snapshot items",
    cols: "id, snapshot_id, client_id, week_start_date, job_id, customer_name, job_name, project_code, job_type, product_line, lead_source, likelihood_pct, unweighted_revenue, weighted_revenue, unweighted_income, weighted_income, updated_at",
    orderBy: [{ col: "week_start_date", ascending: false }],
    searchCols: ["week_start_date", "customer_name", "job_name", "project_code", "product_line", "lead_source"],
  }),
  pulse_job_commissions: Object.freeze({
    group: "Jobs & retainers",
    scope: "client_id",
    label: "Job & retainer commissions",
    cols: "id, client_id, job_id, retainer_series_id, tab_type, payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, rate_pct, fixed_amount, payment_trigger, retainer_duration_mode, retainer_duration_months, source, crm_locked, updated_at",
    orderBy: [{ col: "updated_at", ascending: false }],
    searchCols: ["payee_display_name", "tab_type", "calc_basis", "payment_trigger", "source"],
  }),
  pulse_job_commission_instalments: Object.freeze({
    group: "Jobs & retainers",
    scope: "client_id",
    label: "Commission instalments",
    cols: "id, client_id, commission_id, job_id, retainer_period_id, job_invoice_id, accounting_direct_cost_id, instalment_index, status, trigger_date, scheduled_ym, payment_date, unweighted_amount, likelihood_pct, effective_amount, is_manual_override, paid_month_ym, updated_at",
    orderBy: [{ col: "scheduled_ym", ascending: true }, { col: "instalment_index", ascending: true }],
    searchCols: ["scheduled_ym", "status", "description", "external_bill_id"],
  }),
  pulse_commission_payee_aliases: Object.freeze({
    group: "Jobs & retainers",
    scope: "client_id",
    label: "Commission payee aliases",
    cols: "id, client_id, alias_normalized, alias_raw, payee_type, employee_id, outgoing_item_id, created_by, updated_at",
    orderBy: [{ col: "alias_normalized", ascending: true }],
    searchCols: ["alias_raw", "alias_normalized", "payee_type"],
  }),

  // Operating inputs & cash
  pulse_employees: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "Employees & salaries",
    cols: "id, client_id, sort_order, sheet_row_num, employee_name, role_title, fte_salary, fte, start_date, end_date, delivery_pct, pension_pct, ni_calculation_method, director_appointed_date, updated_at",
    orderBy: [{ col: "sheet_row_num", ascending: true }, { col: "sort_order", ascending: true }],
    searchCols: ["employee_name", "role_title"],
  }),
  pulse_employee_terms: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "Employee terms & career history",
    cols: "id, client_id, employee_id, effective_from_date, effective_to_date, role_title, fte_salary, fte, delivery_pct, pension_pct, student_loan_plan, ni_calculation_method, director_appointed_date, change_type, note, created_by, updated_at",
    orderBy: [{ col: "effective_from_date", ascending: true }],
    searchCols: ["role_title", "change_type", "ni_calculation_method", "note"],
  }),
  pulse_booking_adjustments: Object.freeze({
    group: "Jobs & billing",
    scope: "client_id",
    label: "Booking adjustments",
    cols: "id, client_id, job_id, retainer_series_id, tab_type, customer_name, job_name, job_type, adjustment_kind, reason_code, reason_label, effective_date, effective_ym, revenue_delta, income_delta, lead_source, original_lead_source, months_delta, source_origin, is_ignored, ignore_reason, notes, created_by, updated_by, created_at, updated_at",
    orderBy: [{ col: "effective_ym", ascending: false }, { col: "updated_at", ascending: false }],
    searchCols: ["customer_name", "job_name", "adjustment_kind", "reason_code", "lead_source", "source_origin"],
  }),
  pulse_director_dividend_schedules: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "Director dividend schedules",
    cols: "id, client_id, director_name, employee_id, delivery_pct, frequency, default_amount, start_ym, end_ym, is_active, sort_order, notes, created_by, updated_at",
    orderBy: [{ col: "sort_order", ascending: true }, { col: "director_name", ascending: true }],
    searchCols: ["director_name", "frequency", "notes"],
  }),
  pulse_director_dividend_items: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "Director dividend schedule items",
    cols: "id, client_id, schedule_id, period_ym, amount, delivery_pct, status, notes, updated_at",
    orderBy: [{ col: "period_ym", ascending: true }],
    searchCols: ["period_ym", "status", "notes"],
  }),
  pulse_employee_bonuses: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "Employee one-off bonuses",
    cols: "id, client_id, employee_id, period_ym, amount, label, note, batch_id, source, status, settled_at, created_by, updated_at",
    orderBy: [{ col: "period_ym", ascending: false }, { col: "updated_at", ascending: false }],
    searchCols: ["period_ym", "label", "note", "source", "status"],
  }),
  pulse_employee_adjustments: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "Employee salary adjustments",
    cols: "id, client_id, scope, employee_id, budget_item_id, sheet_row_num, fy_start_ym, adjustment_type, label, start_date, end_date, enabled, note, created_by, updated_at",
    orderBy: [{ col: "start_date", ascending: false }, { col: "updated_at", ascending: false }],
    searchCols: ["adjustment_type", "label", "note", "scope", "fy_start_ym"],
  }),
  pulse_outgoing_items: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "Outgoings items",
    cols: "id, client_id, section, sort_order, sheet_row_num, name, vat_applicable, invoice_timing, payment_timing, delivery_pct, is_hidden, updated_at",
    orderBy: [{ col: "sheet_row_num", ascending: true }, { col: "sort_order", ascending: true }],
    searchCols: ["name", "section"],
  }),
  pulse_contractor_entries: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "Contractor entries",
    cols: "id, client_id, outgoing_item_id, accounting_direct_cost_id, entry_type, sheet_row_num, sheet_col_idx, period_ym, external_app_id, amount, status, received_date, description, is_placeholder, updated_at",
    orderBy: [{ col: "period_ym", ascending: false }, { col: "sheet_row_num", ascending: true }],
    searchCols: ["description", "external_app_id", "period_ym"],
  }),
  pulse_outgoing_period_transactions: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "Outgoing period transactions",
    cols: "id, client_id, client_name, period_ym, txn_index, txn_date, category, supplier_desc, reference, net_amount, vat_amount, gross_amount, paid_date, is_unreconciled, updated_at",
    orderBy: [{ col: "period_ym", ascending: false }, { col: "txn_index", ascending: true }],
    searchCols: ["category", "supplier_desc", "reference", "period_ym"],
  }),
  pulse_budget_items: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "Budget items",
    cols: "id, client_id, section, sort_order, sheet_row_num, name, equiv_salary, start_date, end_date, delivery_pct, fy_totals, updated_at",
    orderBy: [{ col: "sheet_row_num", ascending: true }, { col: "sort_order", ascending: true }],
    searchCols: ["name", "section"],
  }),
  pulse_nb_to_find: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "New business targets",
    cols: "id, client_id, client_name, use_targets, use_budget_for_targets, direct_costs_pct, ym_manual_revenue_targets, ym_manual_direct_costs, ym_total_income_targets, updated_at",
    orderBy: [{ col: "updated_at", ascending: false }],
    searchCols: ["client_name"],
  }),
  pulse_cash_adjustment_schedules: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "Cash adjustment schedules",
    cols: "id, client_id, schedule_type, target_row_key, title, pipeline_scope, frequency, start_ym, end_ym, default_amount, total_amount, is_active, updated_at",
    orderBy: [{ col: "start_ym", ascending: true }],
    searchCols: ["title", "target_row_key", "schedule_type"],
  }),
  pulse_cash_adjustment_items: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "Cash adjustment items",
    cols: "id, client_id, schedule_id, target_row_key, period_ym, pipeline_scope, effect_mode, source_kind, leg_role, amount, title, client_note, is_active, updated_at",
    orderBy: [{ col: "period_ym", ascending: true }, { col: "sort_order", ascending: true }],
    searchCols: ["title", "target_row_key", "period_ym", "source_kind"],
  }),
  pulse_cashflow_snapshots: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "Cashflow forecast snapshots",
    cols: "id, client_id, period_ym, snapshot_kind, opening_balance_excl, net_movement_excl, closing_balance_excl, opening_balance_incl, net_movement_incl, closing_balance_incl, captured_by, captured_at, updated_at",
    orderBy: [{ col: "period_ym", ascending: false }, { col: "snapshot_kind", ascending: true }],
    searchCols: ["period_ym", "snapshot_kind", "captured_by"],
  }),
  pulse_cash_adjustments: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "Cash adjustments",
    cols: "id, client_id, sheet_row_num, sheet_col_idx, period_ym, line_key, section_key, semantic_line_key, numeric_value, formula, cell_note, updated_at",
    orderBy: [{ col: "sheet_row_num", ascending: true }, { col: "sheet_col_idx", ascending: true }],
    searchCols: ["line_key", "semantic_line_key", "period_ym"],
  }),
  pulse_cash_bank_balances: Object.freeze({
    group: "Operating inputs & cash",
    scope: "client_id",
    label: "Cash bank balances",
    cols: "id, client_id, period_ym, source, basis, total_balance, accounts, updated_by, updated_at",
    orderBy: [{ col: "period_ym", ascending: false }],
    searchCols: ["period_ym", "source"],
  }),

  // Financial engine & time series
  pulse_metric_series: Object.freeze({
    group: "Financial engine & time series",
    scope: "client_id",
    label: "Continuous metric series",
    cols: "id, client_id, scenario_id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value, updated_at",
    orderBy: [{ col: "statement_scope", ascending: true }, { col: "row_index", ascending: true }, { col: "period_ym", ascending: true }],
    searchCols: ["metric_key", "line_label", "period_ym", "statement_scope"],
  }),
  pulse_job_period_recognitions: Object.freeze({
    group: "Financial engine & time series",
    scope: "client_id",
    label: "Job period recognitions",
    cols: "id, client_id, scenario_id, job_id, tab_type, product_line_key, is_retainer, period_ym, recognised_revenue, recognised_net_income, recognised_direct_cost, invoiced_raised, invoiced_cash, expense_cash, updated_at",
    orderBy: [{ col: "period_ym", ascending: true }, { col: "job_id", ascending: true }],
    searchCols: ["period_ym", "tab_type", "product_line_key"],
  }),
  pulse_calc_dag_states: Object.freeze({
    group: "Financial engine & time series",
    scope: "client_id",
    label: "Calculation DAG states",
    cols: "id, client_id, client_name, scenario_id, fy_start_date, fy_count, reconciled_through_ym, pipeline_date_bucket, horizon_fy_idx, computed_at, updated_at",
    orderBy: [{ col: "computed_at", ascending: false }],
    searchCols: ["client_name", "scenario_id", "reconciled_through_ym"],
  }),
  pulse_financial_statements: Object.freeze({
    group: "Financial engine & time series",
    scope: "client_id",
    label: "Financial statements (3-FY)",
    cols: "id, client_id, statement_type, row_index, section, line_label, fy1_total, fy2_total, fy3_total, fy_totals_by_index, updated_at",
    orderBy: [{ col: "statement_type", ascending: true }, { col: "row_index", ascending: true }],
    searchCols: ["line_label", "statement_type", "section"],
  }),
  pulse_cashflow_lines: Object.freeze({
    group: "Financial engine & time series",
    scope: "client_id",
    label: "Cash flow lines",
    cols: "id, client_id, row_index, section, line_label, monthly_values, fy_months_by_index, updated_at",
    orderBy: [{ col: "row_index", ascending: true }],
    searchCols: ["line_label", "section"],
  }),
  pulse_vat_schedules: Object.freeze({
    group: "Financial engine & time series",
    scope: "client_id",
    label: "VAT schedules",
    cols: "id, client_id, row_index, scheme, line_label, fy1_months, fy2_months, fy3_months, updated_at",
    orderBy: [{ col: "row_index", ascending: true }],
    searchCols: ["line_label", "scheme"],
  }),
  pulse_vat_period_actuals: Object.freeze({
    group: "Financial engine & time series",
    scope: "client_id",
    label: "VAT period actuals",
    cols: "id, client_id, client_name, period_ym, cash_vat_actual, accrual_vat_actual, is_reconciled, updated_at",
    orderBy: [{ col: "period_ym", ascending: false }],
    searchCols: ["period_ym", "client_name"],
  }),
  pulse_year0_lines: Object.freeze({
    group: "Financial engine & time series",
    scope: "client_id",
    label: "Year 0 baseline lines",
    cols: "id, client_id, row_index, line_label, fy0_total, fy0_months, updated_at",
    orderBy: [{ col: "row_index", ascending: true }],
    searchCols: ["line_label"],
  }),
  pulse_job_monthly_rollups: Object.freeze({
    group: "Financial engine & time series",
    scope: "client_id",
    label: "Job monthly rollups",
    cols: "id, client_id, month_index, iso_month, confirmed_revenue, confirmed_net_income, confirmed_direct_costs, pipeline_revenue, pipeline_income, confirmed_cash_in, updated_at",
    orderBy: [{ col: "month_index", ascending: true }],
    searchCols: ["iso_month"],
  }),
  pulse_pl_adjustments: Object.freeze({
    group: "Financial engine & time series",
    scope: "client_id",
    label: "P&L adjustments",
    cols: "id, client_id, month_key, period_ym, line_order, account_name, amount, raw_amount, updated_at",
    orderBy: [{ col: "period_ym", ascending: false }, { col: "line_order", ascending: true }],
    searchCols: ["account_name", "month_key", "period_ym"],
  }),
  pulse_tax_bills: Object.freeze({
    group: "Financial engine & time series",
    scope: "client_id",
    label: "Actual tax bills",
    cols: "id, client_id, client_name, tax_type, period_key, period_start_ym, period_end_ym, period_label, default_due_ym, actual_amount, modelled_amount_snapshot, cashflow_mode, status, source, reference, notes, confirmed_by, confirmed_at, paid_at, updated_at",
    orderBy: [{ col: "default_due_ym", ascending: false }, { col: "tax_type", ascending: true }],
    searchCols: ["tax_type", "period_key", "period_label", "status", "reference", "notes"],
  }),
  pulse_tax_transfers: Object.freeze({
    group: "Financial engine & time series",
    scope: "client_id",
    label: "Tax pot transfers",
    cols: "id, client_id, client_name, transfer_ym, transfer_date, source_ym, amount, account_name, reference, notes, recorded_by, created_at, updated_at",
    orderBy: [{ col: "transfer_date", ascending: false }],
    searchCols: ["transfer_ym", "source_ym", "account_name", "reference", "notes", "recorded_by"],
  }),

  // External ingestion & comparisons
  accounting_invoices: Object.freeze({
    group: "External ingestion & comparisons",
    scope: "client_id",
    label: "Accounting invoices",
    cols: "id, client_id, external_id, invoice_number, contact_name, issue_date, due_date, fully_paid_date, status, sub_total, tax_total, total, amount_due, currency_code, updated_at",
    orderBy: [{ col: "issue_date", ascending: false }],
    searchCols: ["invoice_number", "contact_name"],
  }),
  accounting_direct_costs: Object.freeze({
    group: "External ingestion & comparisons",
    scope: "client_id",
    label: "Accounting direct costs",
    cols: "id, client_id, external_id, cost_type, supplier_name, description, account_name, txn_date, net_amount, vat_amount, gross_amount, status, reference, updated_at",
    orderBy: [{ col: "txn_date", ascending: false }],
    searchCols: ["supplier_name", "external_id", "reference"],
  }),
  accounting_pl_lines: Object.freeze({
    group: "External ingestion & comparisons",
    scope: "client_id",
    label: "Accounting P&L lines",
    cols: "id, client_id, month_date, section, account_name, basis, net_amount, source_tab, row_kind, updated_at",
    orderBy: [{ col: "month_date", ascending: false }, { col: "account_name", ascending: true }],
    searchCols: ["account_name", "section"],
  }),
  accounting_balance_sheet_snapshots: Object.freeze({
    group: "External ingestion & comparisons",
    scope: "client_id",
    label: "Accounting balance sheet snapshots",
    cols: "id, client_id, period_ym, as_of_date, accounting_tool, basis, bank_total, ar_total, ap_total, vat_liability, corp_tax_liability, dividends_equity_balance, dla_balance, pulled_at, updated_at",
    orderBy: [{ col: "period_ym", ascending: false }],
    searchCols: ["period_ym", "accounting_tool", "basis"],
  }),
  crm_deals_raw: Object.freeze({
    group: "External ingestion & comparisons",
    scope: "client_id",
    label: "CRM deals",
    cols: "id, client_id, external_id, deal_name, company_name, project_code, revenue, direct_costs, start_date, end_date, likelihood, status, deal_type, updated_at",
    orderBy: [{ col: "start_date", ascending: false }],
    searchCols: ["deal_name", "company_name", "project_code"],
  }),
  pulse_external_crm_rows: Object.freeze({
    group: "External ingestion & comparisons",
    scope: "client_id",
    label: "External CRM rows",
    cols: "id, client_id, source_kind, row_order, is_header, external_row_id, row_object, updated_at",
    orderBy: [{ col: "source_kind", ascending: true }, { col: "row_order", ascending: true }],
    searchCols: ["source_kind", "external_row_id"],
  }),
  time_entries_raw: Object.freeze({
    group: "External ingestion & comparisons",
    scope: "client_id",
    label: "Time entries",
    cols: "id, client_id, month_date, staff_name, client_label, job_label, hours_logged, billable_amount, cost_amount, status, is_included, updated_at",
    orderBy: [{ col: "month_date", ascending: false }, { col: "staff_name", ascending: true }],
    searchCols: ["staff_name", "job_label", "client_label"],
  }),
  pulse_discrepancies: Object.freeze({
    group: "External ingestion & comparisons",
    scope: "client_id",
    label: "Discrepancies",
    cols: "id, client_id, domain, crm_mode, side, row_index, entity_key, entity_type, is_flagged, ignored, discrepancy_flags, computed_at, updated_at",
    orderBy: [{ col: "domain", ascending: true }, { col: "row_index", ascending: true }],
    searchCols: ["entity_key", "domain"],
  }),
  pulse_cross_check_signoffs: Object.freeze({
    group: "External ingestion & comparisons",
    scope: "client_id",
    label: "Cross-check sign-offs",
    cols: "id, client_id, period_ym, check_domain, item_key, signed_off_pulse_amount, signed_off_accounting_amount, signed_off_variance, reason_tag, note_text, signed_off_by, signed_off_at",
    orderBy: [{ col: "signed_off_at", ascending: false }],
    searchCols: ["period_ym", "check_domain", "item_key", "reason_tag", "signed_off_by"],
  }),
  pulse_ye_journal_treatments: Object.freeze({
    group: "External ingestion & comparisons",
    scope: "client_id",
    label: "Year-end journal treatments",
    cols: "id, client_id, period_ym, fy_start_ym, period_role, journal_id, doc_number, account_name, pl_bucket, signed_net_amount, treatment, is_adjusting, decided_by, decided_at, updated_at",
    orderBy: [{ col: "period_ym", ascending: false }, { col: "journal_id", ascending: true }],
    searchCols: ["period_ym", "doc_number", "account_name", "narration", "treatment"],
  }),
  pulse_ignored_accounting_items: Object.freeze({
    group: "External ingestion & comparisons",
    scope: "client_id",
    label: "Ignored accounting items",
    cols: "id, client_id, item_type, item_key, external_id, display_ref, party_name, txn_date, net_amount, gross_amount, currency_code, is_credit_note, cost_subtype, ignore_reason, ignored_by, ignored_at, updated_at",
    orderBy: [{ col: "ignored_at", ascending: false }],
    searchCols: ["item_key", "display_ref", "party_name", "ignore_reason", "ignored_by"],
  }),
  // Bank reconciliation
  pulse_direct_cost_allocations: Object.freeze({
    group: "Jobs & billing",
    scope: "client_id",
    label: "Direct cost allocations",
    cols: "id, client_id, accounting_direct_cost_id, external_app_id, target_domain, job_expense_id, contractor_entry_id, outgoing_item_id, period_ym, net_amount, vat_amount, gross_amount, description, updated_at",
    orderBy: [{ col: "updated_at", ascending: false }],
    searchCols: ["external_app_id", "target_domain", "period_ym", "description"],
  }),
  pulse_payment_tranches: Object.freeze({
    group: "Jobs & billing",
    scope: "client_id",
    label: "Payment tranches",
    cols: "id, client_id, domain, job_invoice_id, job_expense_id, contractor_entry_id, tranche_index, tranche_kind, amount_net, amount_vat, amount_gross, expected_or_paid_date, override_payment_date, status, notes, updated_at",
    orderBy: [{ col: "updated_at", ascending: false }],
    searchCols: ["domain", "tranche_kind", "status", "expected_or_paid_date", "notes"],
  }),
  pulse_job_recognition_schedules: Object.freeze({
    group: "Jobs & billing",
    scope: "client_id",
    label: "Job recognition schedules",
    cols: "id, client_id, job_id, period_ym, revenue_mode, revenue_amount, milestone_pct, milestone_label, direct_cost_mode, direct_cost_amount, locked_at, locked_by, notes, updated_at",
    orderBy: [{ col: "period_ym", ascending: true }],
    searchCols: ["period_ym", "revenue_mode", "direct_cost_mode", "milestone_label", "locked_by"],
  }),
  pulse_contractor_commitments: Object.freeze({
    group: "Operating inputs",
    scope: "client_id",
    label: "Contractor commitments",
    cols: "id, client_id, outgoing_item_id, supplier_match_name, title, commitment_type, day_rate, days_per_month, monthly_amount, start_ym, end_ym, is_active, updated_at",
    orderBy: [{ col: "is_active", ascending: false }, { col: "start_ym", ascending: false }],
    searchCols: ["supplier_match_name", "title", "commitment_type"],
  }),
  bank_recon_periods: Object.freeze({
    group: "Bank reconciliation",
    scope: "client_id",
    label: "Bank recon periods",
    cols: "id, client_id, month_key, iso_month, accounting_platform, is_complete, completion_value, row_count, col_count, actuals_summary, updated_at",
    orderBy: [{ col: "month_key", ascending: false }],
    searchCols: ["month_key", "iso_month", "accounting_platform"],
  }),
  bank_recon_items: Object.freeze({
    group: "Bank reconciliation",
    scope: "client_id",
    label: "Bank recon items",
    cols: "id, client_id, month_key, item_type, row_index, is_reconciled, txn_date, account_name, payee, reference, out_amount, in_amount, net_amount, vat_amount, category, is_excluded, updated_at",
    orderBy: [{ col: "month_key", ascending: false }, { col: "row_index", ascending: true }],
    searchCols: ["month_key", "payee", "category", "reference", "account_name"],
  }),
  bank_recon_learning_map: Object.freeze({
    group: "Bank reconciliation",
    scope: "client_id",
    label: "Bank recon learning map",
    cols: "id, client_id, pattern_kind, direction, account_name, match_pattern, category, pl_category, vat_applies, confidence_count, total_occurrences, probability, updated_at",
    orderBy: [{ col: "confidence_count", ascending: false }],
    searchCols: ["match_pattern", "category", "pl_category", "pattern_kind", "account_name"],
  }),
  pulse_bank_recon_rules: Object.freeze({
    group: "Bank reconciliation",
    scope: "client_id",
    label: "Bank recon rules",
    cols: "id, client_id, rule_name, priority, is_active, direction, account_name_match, payee_match_mode, payee_pattern, reference_match_mode, reference_pattern, action_mode, target_cash_category, target_pl_category, target_vat_applies, times_matched, last_matched_at, updated_at",
    orderBy: [{ col: "priority", ascending: true }, { col: "created_at", ascending: true }],
    searchCols: ["rule_name", "payee_pattern", "reference_pattern", "target_cash_category"],
  }),
  pulse_bank_recon_item_splits: Object.freeze({
    group: "Bank reconciliation",
    scope: "client_id",
    label: "Bank recon item splits",
    cols: "id, client_id, bank_recon_item_id, month_key, split_index, cash_category, pl_category, vat_applies, net_amount, vat_amount, gross_amount, note, updated_at",
    orderBy: [{ col: "month_key", ascending: false }, { col: "split_index", ascending: true }],
    searchCols: ["month_key", "cash_category", "pl_category", "note"],
  }),
  pulse_bank_recon_breakdowns: Object.freeze({
    group: "Bank reconciliation",
    scope: "client_id",
    label: "Bank recon breakdowns",
    cols: "id, client_id, month_key, breakdown_kind, line_order, source_row_num, matched_entity_type, matched_entity_id, cells_json, updated_at",
    orderBy: [{ col: "month_key", ascending: false }, { col: "line_order", ascending: true }],
    searchCols: ["month_key", "breakdown_kind", "matched_entity_type"],
  }),

  // Sheet Bridge & scenarios
  pulse_sheet_bridge_layout_map: Object.freeze({
    group: "Sheet Bridge & scenarios",
    scope: "client_id",
    label: "Sheet Bridge layout map",
    cols: "id, client_id, tab_name, entity_type, entity_id, parent_entity_id, sheet_row_num, child_row_count, row_offset, slot_index, needs_repack, last_human_edit_at, updated_at",
    orderBy: [{ col: "tab_name", ascending: true }, { col: "sheet_row_num", ascending: true }],
    searchCols: ["tab_name", "entity_type"],
  }),
  pulse_sheet_bridge_baselines: Object.freeze({
    group: "Sheet Bridge & scenarios",
    scope: "client_id",
    label: "Sheet Bridge baselines",
    cols: "client_id, client_name, drive_version, note_bounds_version, created_at, updated_at",
    orderBy: [{ col: "updated_at", ascending: false }],
    searchCols: ["client_name", "drive_version"],
  }),
  pulse_scenarios: Object.freeze({
    group: "Sheet Bridge & scenarios",
    scope: "client_id",
    label: "Scenarios",
    cols: "id, client_id, client_name, name, description, is_private, is_pinned, created_by_email, updated_by_email, config, updated_at",
    orderBy: [{ col: "updated_at", ascending: false }],
    searchCols: ["name", "description", "created_by_email"],
  }),

  // Tenant config & setup
  clients: Object.freeze({
    group: "Tenant config & setup",
    scope: "client_self",
    label: "Clients registry",
    cols: "id, client_name, normalized_key, short_code, service_type, status, client_sheet_id, version_in_use, metadata, created_at, updated_at",
    orderBy: [{ col: "client_name", ascending: true }],
    searchCols: ["client_name", "normalized_key", "short_code", "status"],
  }),
  tenant_key_info: Object.freeze({
    group: "Tenant config & setup",
    scope: "client_id",
    label: "Tenant KeyInfo config",
    cols: "client_id, client_name, fy_start_date, fy_count, sheet_fy_start_date, revenue_or_income_mode, direct_costs_mode, accounting_tool, crm_tool, crm_drives, time_tool, primary_currency, currency_symbol, invoice_method, vat_payment_scheme, vat_rate, portal_feature_flags, automation_config, connector_state, updated_at",
    orderBy: [{ col: "client_name", ascending: true }],
    searchCols: ["client_name", "accounting_tool", "crm_tool"],
  }),
  tenant_integrations: Object.freeze({
    group: "Tenant config & setup",
    scope: "client_id",
    label: "Tenant integrations (redacted)",
    cols: "id, client_id, client_key, tool, account_label, tenant_org_id, tenant_org_name, status, updated_at, created_at",
    orderBy: [{ col: "tool", ascending: true }],
    searchCols: ["client_key", "tool", "account_label", "tenant_org_name", "status"],
  }),
  sync_schedules: Object.freeze({
    group: "Tenant config & setup",
    scope: "client_id",
    label: "Sync schedules",
    cols: "id, client_id, client_name, automation_enabled, inv_freq, last_inv_run, inv_status, crm_freq, last_crm_run, crm_status, exp_freq, last_exp_run, exp_status, flags, updated_at",
    orderBy: [{ col: "client_name", ascending: true }],
    searchCols: ["client_name", "inv_status", "crm_status", "exp_status"],
  }),
  client_setup_state: Object.freeze({
    group: "Tenant config & setup",
    scope: "client_id",
    label: "Client setup state",
    cols: "id, client_id, client_name, setup_status, accounting_tool, crm_tool, crm_drives, overview_data, tasks_map, updated_at",
    orderBy: [{ col: "client_name", ascending: true }],
    searchCols: ["client_name", "setup_status", "accounting_tool", "crm_tool"],
  }),

  // Notes, tasks, EoM & alerts
  pulse_notes: Object.freeze({
    group: "Notes, tasks, EoM & alerts",
    scope: "client_id",
    label: "Notes",
    cols: "id, client_id, scope_type, entity_type, entity_key, entity_label, visibility_scope, status, author_email, author_name, body, created_at, updated_at",
    orderBy: [{ col: "created_at", ascending: false }],
    searchCols: ["entity_label", "entity_type", "author_email", "body", "status"],
  }),
  pulse_note_replies: Object.freeze({
    group: "Notes, tasks, EoM & alerts",
    scope: "global",
    label: "Note replies",
    cols: "id, note_id, author_email, author_name, author_role, is_staff_reply, body, created_at, updated_at",
    orderBy: [{ col: "created_at", ascending: false }],
    searchCols: ["author_email", "author_name", "body"],
  }),
  pma_tasks: Object.freeze({
    group: "Notes, tasks, EoM & alerts",
    scope: "client_name",
    label: "PMA tasks",
    cols: "id, client_name, fingerprint_hash, task_key, alert_type, alert_summary, task_note, status, snoozed_until, created_by_email, is_admin_only, updated_at",
    orderBy: [{ col: "updated_at", ascending: false }],
    searchCols: ["client_name", "alert_type", "alert_summary", "task_note", "status"],
  }),
  eom_cycles_and_tasks: Object.freeze({
    group: "Notes, tasks, EoM & alerts",
    scope: "client_name",
    label: "EoM cycles & tasks",
    cols: "id, work_month_key, client_name, record_type, report_url, updated_by, tasks_payload, narrative_payload, updated_at",
    orderBy: [{ col: "work_month_key", ascending: false }],
    searchCols: ["work_month_key", "client_name", "record_type", "updated_by"],
  }),
  alert_memory: Object.freeze({
    group: "Notes, tasks, EoM & alerts",
    scope: "client_name",
    label: "Alert memory",
    cols: "id, client_name, fingerprint_hash, alert_type, category, status, alert_summary, ignore_reason, first_seen, last_seen, updated_at",
    orderBy: [{ col: "last_seen", ascending: false }],
    searchCols: ["client_name", "fingerprint_hash", "alert_type", "alert_summary", "status"],
  }),
  pulse_alerts: Object.freeze({
    group: "Notes, tasks, EoM & alerts",
    scope: "client_id",
    label: "Relational alerts",
    cols: "id, client_id, client_name, category, alert_type, subject_key, condition_hash, legacy_fingerprint_hash, status, alert_summary, ignore_reason, review_after_date, snoozed_until, period_ym, beyond_legacy_grid_cap, first_seen_at, last_seen_at, updated_at",
    orderBy: [{ col: "updated_at", ascending: false }],
    searchCols: ["client_name", "alert_type", "subject_key", "alert_summary", "status"],
    optionalTable: true,
  }),
  activity_logs: Object.freeze({
    group: "Notes, tasks, EoM & alerts",
    scope: "client_name",
    label: "Activity logs",
    cols: "id, logged_at, source, client_name, category, action, summary, user_email, details",
    orderBy: [{ col: "logged_at", ascending: false }],
    searchCols: ["client_name", "category", "action", "summary", "user_email"],
  }),
  pulse_crm_overrides: Object.freeze({
    group: "Notes, tasks, EoM & alerts",
    scope: "client_id",
    label: "CRM overrides",
    cols: "id, client_id, client_name, project_code, project_code_norm, job_id, end_client_name, job_name, crm_tool, field_overrides, stage_override, conflict_state, superseded_events, created_at, updated_at",
    orderBy: [{ col: "updated_at", ascending: false }],
    searchCols: ["client_name", "project_code", "end_client_name", "job_name", "crm_tool"],
  }),

  // Logs, users & system
  pulse_execution_logs: Object.freeze({
    group: "Logs, users & system",
    scope: "client_id",
    label: "Execution logs",
    cols: "id, client_id, sort_seq, executed_at, timestamp_display, function_name, trigger_source, duration_text, status, summary",
    orderBy: [{ col: "sort_seq", ascending: false }],
    searchCols: ["function_name", "trigger_source", "status", "summary"],
  }),
  pulse_automation_logs: Object.freeze({
    group: "Logs, users & system",
    scope: "client_id",
    label: "Automation logs",
    cols: "id, client_id, sort_seq, logged_at, timestamp_display, category, summary, source, details",
    orderBy: [{ col: "sort_seq", ascending: false }],
    searchCols: ["category", "summary", "source"],
  }),
  ai_usage_logs: Object.freeze({
    group: "Logs, users & system",
    scope: "client_name",
    label: "AI usage logs",
    cols: "id, created_at, client_name, feature, model, input_tokens, output_tokens, estimated_cost_usd, duration_ms, status, user_email, error_message",
    orderBy: [{ col: "created_at", ascending: false }],
    searchCols: ["client_name", "feature", "model", "status", "user_email"],
  }),
  users: Object.freeze({
    group: "Logs, users & system",
    scope: "global",
    label: "Users",
    cols: "id, email, full_name, role, assigned_clients, status, daily_alerts_email, last_login_at, created_at, updated_at",
    orderBy: [{ col: "email", ascending: true }],
    searchCols: ["email", "full_name", "role", "status"],
  }),
  system_config: Object.freeze({
    group: "Logs, users & system",
    scope: "global",
    label: "System config",
    cols: "key, description, updated_by, updated_at, value",
    orderBy: [{ col: "key", ascending: true }],
    searchCols: ["key", "description", "updated_by"],
  }),
  mobile_device_sessions: Object.freeze({
    group: "Logs, users & system",
    scope: "global",
    label: "Mobile device sessions",
    cols: "id, user_email, auth_provider, platform, device_name, last_used_at, expires_at, revoked_at, created_at, updated_at",
    orderBy: [{ col: "last_used_at", ascending: false }],
    searchCols: ["user_email", "auth_provider", "platform", "device_name"],
  }),
  mobile_push_devices: Object.freeze({
    group: "Logs, users & system",
    scope: "global",
    label: "Mobile push devices",
    cols: "id, user_email, platform, app_version, notifications_enabled, last_seen_at, disabled_at, created_at, updated_at",
    orderBy: [{ col: "last_seen_at", ascending: false }],
    searchCols: ["user_email", "platform", "app_version"],
  }),
  client_workspace_memberships: Object.freeze({
    group: "Onboarding & setup",
    scope: "client_id",
    label: "Workspace memberships",
    cols: "id, client_id, user_email, membership_role, invited_by, created_at, updated_at",
    orderBy: [{ col: "created_at", ascending: false }],
    searchCols: ["user_email", "membership_role", "invited_by"],
  }),
  workspace_onboarding_invites: Object.freeze({
    group: "Onboarding & setup",
    scope: "client_id",
    label: "Onboarding invites",
    cols: "id, client_id, invited_email, invited_name, scope, invited_by_email, status, expires_at, accepted_at, accepted_by_email, created_at, updated_at",
    orderBy: [{ col: "created_at", ascending: false }],
    searchCols: ["invited_email", "invited_name", "scope", "invited_by_email", "status"],
  }),
  onboarding_ingestion_runs: Object.freeze({
    group: "Onboarding & setup",
    scope: "client_id",
    label: "Onboarding ingestion runs",
    cols: "id, client_id, phase, status, current_stage, checkpoints_json, summary_json, error_code, error_message_safe, started_at, completed_at, created_at, updated_at",
    orderBy: [{ col: "created_at", ascending: false }],
    searchCols: ["phase", "status", "current_stage", "error_code"],
  }),
  pulse_matching_affinities: Object.freeze({
    group: "Alerts & logs",
    scope: "client_id",
    label: "Learned matching affinities",
    cols: "id, client_id, client_name, affinity_kind, source_key, source_display, context_key, context_display, target_kind, target_key, target_display, positive_count, negative_count, is_pinned, is_active, origin, last_matched_at, updated_at",
    orderBy: [{ col: "last_matched_at", ascending: false }],
    searchCols: ["source_display", "context_display", "target_display", "affinity_kind"],
    optionalTable: true,
  }),
});

export function getInspectableRelationalCatalog() {
  return Object.entries(INSPECTABLE_RELATIONAL_TABLES).map(([table, cfg]) => ({
    table,
    label: cfg.label,
    group: cfg.group,
    scope: cfg.scope,
    searchable: cfg.searchCols.length > 0,
  }));
}

export async function inspectRelationalDomain({
  clientName = "APPTEST",
  domainTable = "pulse_jobs",
  search = "",
  limit = 50,
  offset = 0,
  scope = "client",
  _deps = /** @type {any} */ ({}),
} = {}) {
  const cleanTable = String(domainTable || "pulse_jobs").trim();
  if (PROTOTYPE_KEYS.has(cleanTable) || !Object.prototype.hasOwnProperty.call(INSPECTABLE_RELATIONAL_TABLES, cleanTable)) {
    throw new Error(`Unsupported inspectable table: ${cleanTable}`);
  }
  const spec = INSPECTABLE_RELATIONAL_TABLES[cleanTable];
  const { limit: cleanLimit, offset: cleanOffset } = clampPagination_(limit, offset);
  const cleanScope = String(scope || "client").trim().toLowerCase() === "all" ? "all" : "client";
  const effectiveScope = spec.scope === "global" ? "all" : cleanScope;

  const ctx =
    _deps.ctx ||
    (effectiveScope === "client"
      ? await resolveSupabaseSheetContext({ clientName: String(clientName || "APPTEST").trim() })
      : await resolveSupabaseSheetContext({ clientName: String(clientName || "APPTEST").trim() }).catch(() => null));
  if (effectiveScope === "client" && !ctx?.clientId) {
    throw new Error(`Client "${clientName}" was not found in Supabase.`);
  }

  const supabase = _deps.supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) throw new Error("Supabase is not configured.");

  let query = supabase
    .from(cleanTable)
    .select(spec.cols, { count: "exact" });

  if (effectiveScope === "client" && ctx) {
    if (spec.scope === "client_id") {
      query = query.eq("client_id", ctx.clientId);
    } else if (spec.scope === "client_self") {
      query = query.eq("id", ctx.clientId);
    } else if (spec.scope === "client_name") {
      query = query.eq("client_name", ctx.clientName);
    }
  }

  const parsedSearch = compileSearchQuery(search);
  const needsQuoteFilter = !parsedSearch.isEmpty && (parsedSearch.hasQuotes || parsedSearch.terms.some((t) => /[%_*,()"'\\]/.test(t)));
  if (!parsedSearch.isEmpty && spec.searchCols.length > 0) {
    const safeTerms = buildIlikeTokens_(parsedSearch.terms);
    for (const esc of safeTerms) {
      const orExpr = spec.searchCols.map((c) => `${c}.ilike.%${escapeIlikePattern_(esc)}%`).join(",");
      query = query.or(orExpr);
    }
  }

  for (const ord of spec.orderBy || []) {
    query = query.order(ord.col, { ascending: ord.ascending !== false });
  }
  query = needsQuoteFilter
    ? query.range(0, Math.min(Math.max((cleanOffset + cleanLimit) * 4, 200), 999))
    : query.range(cleanOffset, cleanOffset + cleanLimit - 1);

  let { data, count, error } = await query;
  if (!error && needsQuoteFilter && Array.isArray(data)) {
    const filtered = data.filter((r) => matchesCompiledSearchQuery(spec.searchCols.map((c) => r?.[c]), parsedSearch));
    count = filtered.length;
    data = filtered.slice(cleanOffset, cleanOffset + cleanLimit);
  }
  if (error) {
    const isMissingTable =
      error.code === "42P01" ||
      error.code === "PGRST205" ||
      /could not find the table|does not exist/i.test(String(error.message || ""));
    if (spec.optionalTable && isMissingTable) {
      const columns = spec.cols.split(",").map((s) => s.trim()).filter(Boolean);
      return {
        clientName: ctx?.clientName || clientName,
        clientId: ctx?.clientId || null,
        table: cleanTable,
        label: spec.label,
        group: spec.group,
        tableScope: spec.scope,
        scope: effectiveScope,
        columns,
        rows: [],
        totalCount: 0,
        limit: cleanLimit,
        offset: cleanOffset,
        schemaPending: true,
        catalog: getInspectableRelationalCatalog(),
      };
    }
    throw new Error(`Failed querying ${cleanTable}: ${error.message}`);
  }

  const rows = Array.isArray(data) ? data : [];
  const columns = spec.cols.split(",").map((s) => s.trim()).filter(Boolean);
  return {
    clientName: ctx?.clientName || clientName,
    clientId: ctx?.clientId || null,
    table: cleanTable,
    label: spec.label,
    group: spec.group,
    tableScope: spec.scope,
    scope: effectiveScope,
    columns,
    rows,
    totalCount: count ?? rows.length,
    limit: cleanLimit,
    offset: cleanOffset,
    catalog: getInspectableRelationalCatalog(),
  };
}

export async function inspectMasterComparisonDirect({
  clientName = "APPTEST",
  tabName = "InvComp",
  maxRows = 200,
  maxCols = 60,
  refresh = false,
  _deps = /** @type {any} */ ({}),
} = {}) {
  const ALLOWED_TABS = new Set(["InvComp", "DirComp", "CRMComp", "PLComp", "TimeComp", "Outgoings"]);
  const cleanTab = String(tabName || "InvComp").trim();
  if (!ALLOWED_TABS.has(cleanTab)) {
    throw new Error(`Unsupported Master comparison tab: ${cleanTab}`);
  }
  const ctx =
    _deps.ctx ||
    (await resolveSupabaseSheetContext({ clientName: String(clientName || "APPTEST").trim() }));
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" was not found in Supabase.`);

  let grid = [];
  let evaluationMode = "relational_discrepancies";
  if (STAGE1_RELATIONAL_COMP_TABS.includes(cleanTab)) {
    evaluationMode = "pure_entity_direct";
    grid = refresh
      ? await evaluateStage1MasterComparisonTabDirect(ctx, cleanTab)
      : await loadPersistedOrEvaluateMasterComparisonTab(ctx, cleanTab, {
        allowRecompute: true,
        _forceStage1ReadMode: "pure_entity",
      });
  } else {
    grid = await loadPersistedOrEvaluateMasterComparisonTab(ctx, cleanTab, {
      maxAgeMs: refresh ? 1 : 0,
      allowRecompute: true,
    });
  }

  const sliced = sliceGridWindow_(grid, maxRows, maxCols);
  return {
    clientName: ctx.clientName,
    clientId: ctx.clientId,
    tabName: cleanTab,
    evaluationMode,
    ...sliced,
  };
}

export async function inspectSheetBridgeDiagnostics({
  clientName = "APPTEST",
  tabName = "Confirmed",
  maxRows = 150,
  maxCols = 60,
  limit = 50,
  offset = 0,
  _deps = /** @type {any} */ ({}),
} = {}) {
  const ALLOWED_BRIDGE_TABS = new Set(["Confirmed", "Pipeline", "Outgoings", "OutgNotes", "NBtoFind", "Salaries", "Budget", "Cash", "KeyInfo"]);
  const cleanTab = String(tabName || "Confirmed").trim();
  if (!ALLOWED_BRIDGE_TABS.has(cleanTab)) {
    throw new Error(`Unsupported Sheet Bridge tab: ${cleanTab}`);
  }
  const { limit: cleanLimit, offset: cleanOffset } = clampPagination_(limit, offset);
  const ctx =
    _deps.ctx ||
    (await resolveSupabaseSheetContext({ clientName: String(clientName || "APPTEST").trim() }));
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" was not found in Supabase.`);

  const supabase = _deps.supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) throw new Error("Supabase is not configured.");

  const [projectedRes, layoutRes, baselineRes] = await Promise.all([
    (_deps.projectTab || projectRelationalTabForBridge)(ctx, cleanTab, { includeNotes: true })
      .then((res) => ({ ok: true, res }))
      .catch((err) => ({ ok: false, error: err?.message || String(err) })),
    // bounded-select-ok: paginated via clamped cleanOffset/cleanLimit range
    supabase
      .from("pulse_sheet_bridge_layout_map")
      .select(
        "id, tab_name, entity_type, entity_id, parent_entity_id, sheet_row_num, child_row_count, row_offset, slot_index, needs_repack, last_human_edit_at, updated_at",
        { count: "exact" }
      )
      .eq("client_id", ctx.clientId)
      .eq("tab_name", cleanTab)
      .order("sheet_row_num", { ascending: true })
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true, nullsFirst: true })
      .range(cleanOffset, cleanOffset + cleanLimit - 1),
    supabase
      .from("pulse_sheet_bridge_baselines")
      .select("client_id, drive_version, note_bounds_version, updated_at")
      .eq("client_id", ctx.clientId)
      .maybeSingle(),
  ]);

  const rawValues = projectedRes.ok ? (projectedRes.res?.valuesGrid || projectedRes.res?.rows || []) : [];
  const preview = sliceGridWindow_(rawValues, maxRows, maxCols);
  const layoutRows = layoutRes?.error ? [] : (Array.isArray(layoutRes?.data) ? layoutRes.data : []);
  const layoutWarning = layoutRes?.error ? layoutRes.error.message : null;
  const baseline = baselineRes?.error ? null : (baselineRes?.data || null);

  return {
    clientName: ctx.clientName,
    clientId: ctx.clientId,
    tabName: cleanTab,
    bridgeCodecMode: ctx.bridgeCodecMode || "legacy_virtual",
    stage1ReadMode: ctx.stage1ReadMode || "legacy_grid",
    phase9CalcMode: ctx.phase9CalcMode || "blueprint_ast",
    sheetBridgeMode: ctx.sheetBridgeMode || "off",
    preview: {
      ok: Boolean(projectedRes.ok),
      error: projectedRes.ok ? null : projectedRes.error,
      codecSource: projectedRes.res?.source || projectedRes.res?.codecSource || "direct_sql",
      noteCount: Object.keys(projectedRes.res?.notesGrid || {}).length,
      ...preview,
    },
    layoutMap: {
      rows: layoutRows,
      totalCount: layoutRes?.count ?? layoutRows.length,
      repackPendingCount: layoutRows.filter((r) => Boolean(r.needs_repack)).length,
      limit: cleanLimit,
      offset: cleanOffset,
      warning: layoutWarning,
    },
    baseline,
  };
}

export async function inspectExecutionLogsDirect({
  clientName = "APPTEST",
  logSource = "execution",
  search = "",
  limit = 50,
  offset = 0,
  _deps = /** @type {any} */ ({}),
} = {}) {
  const cleanSource = String(logSource || "execution").trim().toLowerCase() === "automation" ? "automation" : "execution";
  const { limit: cleanLimit, offset: cleanOffset } = clampPagination_(limit, offset);
  const ctx =
    _deps.ctx ||
    (await resolveSupabaseSheetContext({ clientName: String(clientName || "APPTEST").trim() }));
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" was not found in Supabase.`);

  const supabase = _deps.supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) throw new Error("Supabase is not configured.");

  const table = cleanSource === "automation" ? "pulse_automation_logs" : "pulse_execution_logs";
  const cols =
    cleanSource === "automation"
      ? "id, sort_seq, logged_at, timestamp_display, category, summary, details, source"
      : "id, sort_seq, executed_at, timestamp_display, function_name, trigger_source, duration_text, status, summary, transcript";

  let query = supabase
    .from(table)
    .select(cols, { count: "exact" })
    .eq("client_id", ctx.clientId);

  const parsedSearch = compileSearchQuery(search);
  const searchCols = cleanSource === "automation" ? ["category", "summary", "details"] : ["function_name", "summary", "status"];
  const needsQuoteFilter = !parsedSearch.isEmpty && (parsedSearch.hasQuotes || parsedSearch.terms.some((t) => /[%_*,()"'\\]/.test(t)));
  if (!parsedSearch.isEmpty) {
    const safeTerms = buildIlikeTokens_(parsedSearch.terms);
    for (const esc of safeTerms) {
      query = query.or(searchCols.map((c) => `${c}.ilike.%${escapeIlikePattern_(esc)}%`).join(","));
    }
  }

  query = query.order("sort_seq", { ascending: false });
  query = needsQuoteFilter
    ? query.range(0, Math.min(Math.max((cleanOffset + cleanLimit) * 4, 200), 999))
    : query.range(cleanOffset, cleanOffset + cleanLimit - 1);
  let { data, count, error } = await query;
  if (!error && needsQuoteFilter && Array.isArray(data)) {
    const filtered = data.filter((r) => matchesCompiledSearchQuery(searchCols.map((c) => r?.[c]), parsedSearch));
    count = filtered.length;
    data = filtered.slice(cleanOffset, cleanOffset + cleanLimit);
  }
  if (error) {
    throw new Error(`Failed loading ${table}: ${error.message}`);
  }
  return {
    clientName: ctx.clientName,
    clientId: ctx.clientId,
    logSource: cleanSource,
    table,
    rows: Array.isArray(data) ? data : [],
    totalCount: count ?? (Array.isArray(data) ? data.length : 0),
    limit: cleanLimit,
    offset: cleanOffset,
  };
}
