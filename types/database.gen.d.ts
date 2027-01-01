// AUTO-GENERATED FILE — DO NOT EDIT MANUALLY.
// Regenerate with: npm run gen:types
// Source: supabase/migrations/*.sql via scripts/lib/supabaseSchemaParser.mjs

export interface AccountingBalanceSheetSnapshotsRow {
  accounting_tool: string;
  ap_total: number | null;
  ar_total: number | null;
  as_of_date: string;
  bank_accounts_json: any;
  bank_total: number;
  basis: string;
  client_id: string;
  client_name: string;
  corp_tax_liability: number | null;
  created_at: string;
  dividends_equity_balance: number | null;
  dividends_period_movement: number | null;
  dla_balance: number | null;
  dla_period_movement: number | null;
  equity_accounts_json: any;
  id: string;
  period_ym: string;
  pulled_at: string;
  raw_summary_json: any;
  updated_at: string;
  vat_liability: number | null;
}

export interface AccountingDirectCostsRow {
  account_code: string | null;
  account_name: string | null;
  amount_due: number;
  amount_paid: number;
  bill_details: any;
  client_id: string;
  client_name: string;
  cost_type: string;
  created_at: string;
  currency_code: string | null;
  currency_rate: number | null;
  description: string | null;
  due_date: string | null;
  external_id: string;
  gross_amount: number;
  id: string;
  net_amount: number;
  override_note: string;
  override_payment_date: string;
  override_set_at: string | null;
  override_set_by: string;
  override_status: string;
  paid_date: string | null;
  payments: any;
  raw_row: any;
  reference: string | null;
  sheet_row_num: number | null;
  sort_order: number;
  source_id: string;
  source_record_key: string;
  source_type: string;
  status: string | null;
  supplier_name: string;
  synced_at: string;
  txn_date: string | null;
  updated_at: string;
  vat_amount: number;
}

export interface AccountingInvoicesRow {
  account_code: string | null;
  amount_due: number;
  amount_paid: number;
  client_id: string;
  client_name: string;
  contact_name: string;
  created_at: string;
  credit_note_meta: any;
  currency_code: string | null;
  currency_rate: number | null;
  description: string | null;
  draft_amount: number;
  due_date: string | null;
  external_id: string;
  fully_paid_date: string | null;
  id: string;
  invoice_number: string;
  invoice_type: string | null;
  issue_date: string | null;
  line_items: any;
  override_note: string;
  override_payment_date: string;
  override_set_at: string | null;
  override_set_by: string;
  override_status: string;
  payments: any;
  raw_row: any;
  recharged_amount: number;
  record_kind: string;
  reference: string;
  sent_to_contact: string;
  sheet_row_num: number | null;
  sort_order: number;
  source_record_key: string;
  status: string | null;
  sub_total: number;
  synced_at: string;
  tax_total: number;
  tax_type: string | null;
  total: number;
  tracking_category: string | null;
  updated_at: string;
}

export interface AccountingPlLinesRow {
  account_name: string;
  basis: string;
  client_id: string;
  client_name: string;
  created_at: string;
  id: string;
  month_date: string;
  monthly_amounts: any;
  net_amount: number;
  raw_row: any;
  row_kind: string;
  section: string;
  sheet_row_num: number | null;
  sort_order: number;
  source_record_key: string;
  source_tab: string;
  synced_at: string;
  transactions_json: any;
  updated_at: string;
  vat_amount: number;
}

export interface ActivityLogsRow {
  action: string;
  alert_key: string | null;
  category: string;
  client_name: string;
  details: any;
  fingerprint_hash: string | null;
  id: number;
  logged_at: string;
  source: string;
  summary: string;
  user_email: string;
}

export interface AiUsageLogsRow {
  cache_creation_tokens: number;
  cache_read_tokens: number;
  client_name: string | null;
  created_at: string;
  duration_ms: number;
  error_message: string | null;
  estimated_cost_usd: number;
  feature: string;
  id: string;
  input_tokens: number;
  model: string;
  output_tokens: number;
  status: string;
  user_email: string | null;
}

export interface AlertMemoryRow {
  alert_summary: string;
  alert_type: string;
  cached_options_json: string;
  category: string;
  client_name: string;
  created_at: string;
  data_snapshot: string;
  fingerprint_hash: string;
  first_seen: string;
  id: string;
  ignore_reason: string;
  last_rechecked: string;
  last_seen: string;
  sheet_row_index: number | null;
  status: string;
  updated_at: string;
}

export interface BankReconItemsRow {
  account_name: string | null;
  category: string | null;
  client_id: string;
  client_name: string;
  cp_flag_value: string | null;
  created_at: string;
  id: string;
  in_amount: number;
  is_excluded: boolean;
  is_new: boolean;
  is_non_cash: boolean;
  is_reconciled: boolean;
  is_resolved: boolean;
  item_type: string;
  matched_cell_coord: string | null;
  matched_entity_id: string | null;
  matched_entity_type: string | null;
  matched_metric_key: string | null;
  matched_period_ym: string | null;
  metadata: any;
  month_key: string;
  net_amount: number;
  out_amount: number;
  particulars: string | null;
  payee: string | null;
  period_id: string | null;
  raw_cp: any;
  raw_row: any;
  reference: string | null;
  row_index: number;
  txn_date: string | null;
  updated_at: string;
  vat_amount: number;
  vat_applies: string | null;
}

export interface BankReconLearningMapRow {
  account_name: string;
  category: string;
  client_id: string;
  client_name: string;
  confidence_count: number;
  created_at: string;
  direction: string;
  id: string;
  match_pattern: string;
  pattern_kind: string;
  pl_category: string;
  probability: number;
  total_occurrences: number;
  updated_at: string;
  vat_applies: string;
}

export interface BankReconPeriodsRow {
  accounting_platform: string;
  actuals_summary: any;
  breakdowns_json: any;
  client_id: string;
  client_name: string;
  col_count: number;
  comparisons_json: any;
  completion_value: string | null;
  created_at: string;
  header_meta: any;
  id: string;
  is_complete: boolean;
  iso_month: string;
  month_key: string;
  notes_grid: any;
  period_frame: any;
  pl_adds_json: any;
  platform_tag: string | null;
  raw_cr2: any;
  raw_da1: string;
  row_count: number;
  updated_at: string;
}

export interface ClientSetupStateRow {
  accounting_tool: string | null;
  client_id: string | null;
  client_name: string;
  created_at: string;
  crm_drives: string | null;
  crm_tool: string | null;
  id: string;
  normalized_key: string;
  overview_data: any;
  setup_status: string;
  tasks_map: any;
  updated_at: string;
}

export interface ClientWorkspaceMembershipsRow {
  client_id: string;
  created_at: string;
  id: string;
  invited_by: string;
  membership_role: string;
  onboarding_scope: string;
  updated_at: string;
  user_email: string;
}

export interface ClientsRow {
  alerts_exec_mode: string;
  client_name: string;
  client_script_id: string | null;
  client_sheet_id: string | null;
  client_sheet_url: string | null;
  created_at: string;
  drive_folder_id: string | null;
  id: string;
  master_sheet_id: string | null;
  metadata: any;
  normalized_key: string;
  recon_sheet_id: string | null;
  reports_folder_id: string | null;
  service_type: string | null;
  short_code: string | null;
  status: string;
  updated_at: string;
  version_in_use: string | null;
}

export interface CrmDealsRawRow {
  client_id: string;
  client_name: string;
  company_name: string;
  created_at: string;
  crm_list_row: any;
  date_added: string;
  date_confirmed: string | null;
  deal_name: string;
  deal_type: string | null;
  direct_costs: number;
  end_date: string | null;
  external_id: string;
  id: string;
  lead_source: string | null;
  likelihood: string | null;
  matched_job_id: string | null;
  product_line: string | null;
  project_code: string | null;
  raw_payload: any;
  raw_row: any;
  revenue: number;
  sheet_row_num: number | null;
  sort_order: number;
  source_record_key: string;
  start_date: string | null;
  status: string | null;
  synced_at: string;
  updated_at: string;
}

export interface CronSecretsRow {
  key: string;
  updated_at: string;
  value: string;
}

export interface EomCyclesAndTasksRow {
  client_name: string;
  created_at: string;
  id: string;
  narrative_payload: any;
  record_type: string;
  report_url: string | null;
  tasks_payload: any;
  updated_at: string;
  updated_by: string | null;
  work_month_key: string;
}

export interface MobileDeviceSessionsRow {
  auth_provider: string;
  created_at: string;
  device_name: string;
  expires_at: string;
  id: string;
  last_used_at: string;
  platform: string;
  revoked_at: string | null;
  token_hash: string;
  updated_at: string;
  user_email: string;
}

export interface MobilePushDevicesRow {
  app_version: string;
  created_at: string;
  disabled_at: string | null;
  id: string;
  last_seen_at: string;
  notifications_enabled: boolean;
  platform: string;
  push_token: string;
  updated_at: string;
  user_email: string;
}

export interface OnboardingIngestionRunsRow {
  checkpoints_json: any;
  client_id: string;
  completed_at: string | null;
  created_at: string;
  current_stage: string;
  error_code: string;
  error_message_safe: string;
  id: string;
  phase: string;
  started_at: string | null;
  status: string;
  summary_json: any;
  updated_at: string;
}

export interface PasswordResetTokensRow {
  created_at: string;
  expires_at: string;
  id: string;
  purpose: string;
  requested_ip: string;
  token_hash: string;
  used_at: string | null;
  user_email: string;
}

export interface PmaTasksRow {
  alert_id: string | null;
  alert_summary: string;
  alert_type: string;
  client_id: string | null;
  client_name: string;
  created_at: string;
  created_by_email: string | null;
  created_by_name: string | null;
  data_snapshot: any;
  fingerprint_hash: string | null;
  id: string;
  is_admin_only: boolean;
  snoozed_until: string | null;
  snoozed_until_ts: string | null;
  status: string;
  subject_key: string;
  task_key: string | null;
  task_note: string;
  updated_at: string;
}

export interface PulseAlertsRow {
  accounting_direct_cost_id: string | null;
  accounting_invoice_id: string | null;
  action_kind: string;
  action_taken: string;
  actioned_at: string | null;
  actioned_by_email: string;
  actioned_by_name: string;
  alert_summary: string;
  alert_type: string;
  auto_resolved_reason: string;
  beyond_legacy_grid_cap: boolean;
  cached_options_json: string;
  category: string;
  client_id: string;
  client_name: string;
  condition_hash: string;
  contractor_entry_id: string | null;
  created_at: string;
  crm_deal_id: string | null;
  employee_id: string | null;
  first_seen_at: string;
  further_notes: any;
  handled_condition_hash: string;
  history: any;
  id: string;
  ignore_reason: string;
  job_expense_id: string | null;
  job_id: string | null;
  job_invoice_id: string | null;
  last_rechecked_at: string;
  last_seen_at: string;
  legacy_alert_key: string;
  legacy_fingerprint_hash: string;
  outgoing_item_id: string | null;
  payload: any;
  period_ym: string;
  permanently_ignored_in_inbox: boolean;
  previous_ack_info: any;
  previous_ignore_reason: any;
  retainer_period_id: string | null;
  retainer_series_id: string | null;
  review_after_date: string;
  secondary_job_id: string | null;
  snoozed_until: string | null;
  status: string;
  subject_key: string;
  task_note: string;
  updated_at: string;
  was_accepted: boolean;
}

export interface PulseAutomationLogsRow {
  category: string;
  client_id: string;
  client_name: string;
  created_at: string;
  details: string;
  id: string;
  logged_at: string;
  raw_timestamp_cell: any;
  sort_seq: number | null;
  source: string;
  summary: string;
  timestamp_display: string;
}

export interface PulseBankReconBreakdownsRow {
  breakdown_kind: string;
  cells_json: any;
  client_id: string;
  client_name: string;
  created_at: string;
  id: string;
  line_order: number;
  matched_entity_id: string | null;
  matched_entity_type: string | null;
  month_key: string;
  period_id: string | null;
  source_row_num: number | null;
  updated_at: string;
}

export interface PulseBankReconItemSplitsRow {
  bank_recon_item_id: string;
  cash_category: string;
  client_id: string;
  client_name: string;
  created_at: string;
  gross_amount: number;
  id: string;
  matched_entity_id: string | null;
  matched_entity_type: string | null;
  month_key: string;
  net_amount: number;
  note: string;
  pl_category: string;
  split_index: number;
  updated_at: string;
  vat_amount: number;
  vat_applies: string;
}

export interface PulseBankReconRulesRow {
  account_name_match: string;
  action_mode: string;
  amount_max: number | null;
  amount_min: number | null;
  client_id: string;
  client_name: string;
  created_at: string;
  created_by: string;
  day_of_month_max: number | null;
  day_of_month_min: number | null;
  direction: string;
  id: string;
  is_active: boolean;
  last_matched_at: string | null;
  particulars_pattern: string;
  payee_match_mode: string;
  payee_pattern: string;
  priority: number;
  reference_match_mode: string;
  reference_pattern: string;
  rule_name: string;
  split_template: any;
  target_cash_category: string;
  target_pl_category: string;
  target_vat_applies: string;
  times_matched: number;
  updated_at: string;
}

export interface PulseBookingAdjustmentsRow {
  adjustment_kind: string;
  client_id: string;
  client_name: string;
  created_at: string;
  created_by: string;
  customer_name: string;
  effective_date: string;
  effective_ym: string;
  id: string;
  ignore_reason: string;
  income_delta: number;
  is_ignored: boolean;
  job_id: string | null;
  job_name: string;
  job_type: string;
  lead_source: string;
  metadata: any;
  months_delta: number;
  notes: string;
  original_lead_source: string;
  reason_code: string;
  reason_label: string;
  retainer_series_id: string | null;
  revenue_delta: number;
  source_origin: string;
  tab_type: string;
  updated_at: string;
  updated_by: string;
}

export interface PulseBudgetItemsRow {
  cell_notes: any;
  client_id: string;
  client_name: string;
  created_at: string;
  custom_formulas: any;
  delivery_pct: number;
  end_date: string;
  equiv_salary: number;
  field_formulas: any;
  field_notes: any;
  fte: number | null;
  fte_salary: number | null;
  fy_start_ym: string | null;
  fy_totals: any;
  id: string;
  making_up_cos_pct: number;
  metadata: any;
  monthly_values: any;
  monthly_ym_values: any;
  name: string;
  pension_opt_in: boolean | null;
  raw_scalars: any;
  section: string;
  sheet_row_num: number | null;
  sort_order: number;
  start_date: string;
  updated_at: string;
}

export interface PulseCalcDagStatesRow {
  calc_clean_seq: number;
  client_id: string;
  client_name: string;
  computed_at: string;
  created_at: string;
  dirty_marked_at: string | null;
  domain_vectors: any;
  fy_count: number;
  fy_start_date: string;
  horizon_fy_idx: number;
  id: string;
  inputs_dirty_seq: number;
  pipeline_date_bucket: string;
  reconciled_through_ym: string;
  scenario_id: string;
  statement_inputs: any;
  updated_at: string;
}

export interface PulseCashAdjustmentItemsRow {
  amount: number;
  client_id: string;
  client_name: string;
  client_note: string;
  created_at: string;
  created_by: string;
  effect_mode: string;
  formula_expr: string;
  id: string;
  internal_note: string;
  is_active: boolean;
  leg_role: string | null;
  metadata: any;
  period_ym: string;
  pipeline_scope: string;
  schedule_id: string | null;
  semantic_formula: string;
  sort_order: number;
  source_kind: string;
  target_row_key: string;
  title: string;
  updated_at: string;
  updated_by: string;
}

export interface PulseCashAdjustmentSchedulesRow {
  client_id: string;
  client_name: string;
  client_note: string;
  created_at: string;
  created_by: string;
  default_amount: number;
  end_ym: string | null;
  frequency: string;
  id: string;
  internal_note: string;
  is_active: boolean;
  metadata: any;
  pipeline_scope: string;
  schedule_type: string;
  start_ym: string;
  target_row_key: string;
  title: string;
  total_amount: number | null;
  updated_at: string;
  updated_by: string;
}

export interface PulseCashAdjustmentsRow {
  cell_note: string;
  client_id: string;
  client_name: string;
  created_at: string;
  formula: string;
  id: string;
  line_key: string;
  managed_by_tax_bills: boolean;
  managed_tax_bill_ids: any;
  numeric_value: number | null;
  period_ym: string;
  raw_value: any;
  section_key: string;
  semantic_formula: string;
  semantic_line_key: string;
  sheet_col_idx: number | null;
  sheet_row_num: number | null;
  updated_at: string;
}

export interface PulseCashBankBalancesRow {
  accounts: any;
  basis: string;
  client_id: string;
  client_name: string;
  created_at: string;
  id: string;
  period_ym: string;
  source: string;
  total_balance: number;
  updated_at: string;
  updated_by: string;
}

export interface PulseCashflowLinesRow {
  client_id: string;
  client_name: string;
  created_at: string;
  fy_months_by_index: any;
  id: string;
  line_label: string;
  monthly_values: any;
  raw_row: any;
  row_index: number;
  section: string;
  updated_at: string;
}

export interface PulseCashflowSnapshotsRow {
  captured_at: string;
  captured_by: string;
  category_breakdown: any;
  client_id: string;
  client_name: string;
  closing_balance_excl: number;
  closing_balance_incl: number;
  created_at: string;
  id: string;
  net_movement_excl: number;
  net_movement_incl: number;
  opening_balance_excl: number;
  opening_balance_incl: number;
  period_ym: string;
  snapshot_kind: string;
  updated_at: string;
}

export interface PulseCommissionPayeeAliasesRow {
  alias_normalized: string;
  alias_raw: string;
  client_id: string;
  client_name: string;
  created_at: string;
  created_by: string;
  employee_id: string | null;
  id: string;
  outgoing_item_id: string | null;
  payee_type: string;
  updated_at: string;
}

export interface PulseContractorCommitmentsRow {
  client_id: string;
  client_name: string;
  commitment_type: string;
  created_at: string;
  created_by: string;
  day_rate: number;
  days_per_month: number;
  end_ym: string | null;
  id: string;
  invoice_timing: string;
  is_active: boolean;
  monthly_amount: number;
  notes: string;
  outgoing_item_id: string;
  payment_lag_days: number;
  start_ym: string;
  supplier_match_name: string;
  title: string;
  updated_at: string;
  updated_by: string;
  vat_applicable: string;
}

export interface PulseContractorEntriesRow {
  accounting_direct_cost_id: string | null;
  accounting_line_ids: any;
  amount: number;
  block_order: number;
  client_id: string;
  client_name: string;
  commission_instalment_id: string | null;
  commitment_id: string | null;
  created_at: string;
  custom_formula: string;
  description: string;
  entry_type: string;
  external_app_id: string;
  fy_index: number;
  id: string;
  is_placeholder: boolean;
  managed_by_commissions: boolean;
  month_index: number;
  outgoing_item_id: string | null;
  override_note: string;
  override_payment_date: string;
  override_set_at: string | null;
  override_set_by: string;
  override_status: string;
  payment_date: string;
  payment_date_source: string;
  period_ym: string;
  raw_block: string;
  received_date: string;
  sheet_col_idx: number | null;
  sheet_row_num: number | null;
  status: string;
  terms_due_date: string;
  updated_at: string;
}

export interface PulseCrmOverridesRow {
  client_id: string;
  client_name: string;
  conflict_state: any;
  created_at: string;
  crm_tool: string;
  end_client_name: string;
  field_overrides: any;
  id: string;
  job_id: string | null;
  job_name: string;
  project_code: string;
  project_code_norm: string;
  stage_override: any;
  superseded_events: any;
  updated_at: string;
}

export interface PulseCrossCheckSignoffsRow {
  check_domain: string;
  client_id: string;
  client_name: string;
  created_at: string;
  id: string;
  item_key: string;
  note_text: string;
  period_ym: string;
  reason_tag: string;
  signed_off_accounting_amount: number;
  signed_off_at: string;
  signed_off_by: string;
  signed_off_pulse_amount: number;
  signed_off_variance: number;
  updated_at: string;
}

export interface PulseDirectCostAllocationsRow {
  accounting_direct_cost_id: string;
  accounting_line_ids: any;
  client_id: string;
  client_name: string;
  contractor_entry_id: string | null;
  created_at: string;
  created_by: string;
  description: string;
  external_app_id: string;
  gross_amount: number;
  id: string;
  job_expense_id: string | null;
  net_amount: number;
  notes: string;
  outgoing_item_id: string | null;
  period_ym: string;
  target_domain: string;
  updated_at: string;
  vat_amount: number;
  vat_applicable: string;
}

export interface PulseDirectorDividendItemsRow {
  amount: number;
  client_id: string;
  client_name: string;
  created_at: string;
  delivery_pct: number;
  id: string;
  notes: string;
  period_ym: string;
  schedule_id: string;
  status: string;
  updated_at: string;
}

export interface PulseDirectorDividendSchedulesRow {
  client_id: string;
  client_name: string;
  created_at: string;
  created_by: string;
  default_amount: number;
  delivery_pct: number;
  director_name: string;
  employee_id: string | null;
  end_ym: string;
  frequency: string;
  id: string;
  is_active: boolean;
  metadata: any;
  notes: string;
  sort_order: number;
  start_ym: string;
  updated_at: string;
}

export interface PulseDiscrepanciesRow {
  accounting_id: string | null;
  action_payload: any;
  app_snapshot: any;
  client_id: string;
  client_name: string;
  computed_at: string;
  contractor_entry_id: string | null;
  created_at: string;
  crm_deal_id: string | null;
  crm_mode: string;
  discrepancy_flags: any;
  domain: string;
  entity_key: string;
  entity_type: string | null;
  id: string;
  ignored: boolean;
  is_flagged: boolean;
  job_expense_id: string | null;
  job_id: string | null;
  job_invoice_id: string | null;
  outgoing_item_id: string | null;
  period_ym: string | null;
  pulse_snapshot: any;
  retainer_period_id: string | null;
  row_index: number;
  side: string;
  updated_at: string;
}

export interface PulseEmployeeAdjustmentsRow {
  adjustment_type: string;
  budget_item_id: string | null;
  client_id: string;
  client_name: string;
  config: any;
  created_at: string;
  created_by: string;
  employee_id: string | null;
  enabled: boolean;
  end_date: string;
  fy_start_ym: string;
  id: string;
  label: string;
  note: string;
  scope: string;
  sheet_row_num: number | null;
  start_date: string;
  updated_at: string;
}

export interface PulseEmployeeBonusesRow {
  amount: number;
  batch_id: string | null;
  client_id: string;
  client_name: string;
  created_at: string;
  created_by: string;
  employee_id: string;
  id: string;
  label: string;
  note: string;
  period_ym: string;
  settled_at: string | null;
  source: string;
  status: string;
  updated_at: string;
}

export interface PulseEmployeeTermsRow {
  change_type: string;
  client_id: string;
  client_name: string;
  created_at: string;
  created_by: string;
  delivery_pct: number;
  director_appointed_date: string;
  effective_from_date: string;
  effective_to_date: string;
  employee_id: string;
  fte: number;
  fte_salary: number;
  id: string;
  ni_calculation_method: string;
  note: string;
  pension_pct: string;
  role_title: string;
  student_loan_plan: string;
  updated_at: string;
}

export interface PulseEmployeesRow {
  cell_notes: any;
  client_id: string;
  client_name: string;
  created_at: string;
  custom_formulas: any;
  delivery_pct: number;
  director_appointed_date: string;
  employee_name: string;
  end_date: string;
  field_formulas: any;
  field_notes: any;
  fte: number;
  fte_salary: number;
  id: string;
  metadata: any;
  monthly_effective: any;
  monthly_forecasts: any;
  monthly_overrides: any;
  monthly_ym_effective: any;
  monthly_ym_forecasts: any;
  monthly_ym_overrides: any;
  ni_calculation_method: string;
  pension_pct: string;
  raw_scalars: any;
  role_title: string;
  sheet_row_num: number | null;
  sort_order: number;
  start_date: string;
  student_loan_plan: string;
  updated_at: string;
}

export interface PulseExecutionLogsRow {
  client_id: string;
  client_name: string;
  created_at: string;
  duration_text: string;
  executed_at: string;
  function_name: string;
  id: string;
  sort_seq: number | null;
  status: string;
  summary: string;
  timestamp_display: string;
  transcript: string;
  trigger_source: string;
}

export interface PulseExternalCrmRowsRow {
  client_id: string;
  client_name: string;
  created_at: string;
  external_row_id: string;
  id: string;
  is_header: boolean;
  row_object: any;
  row_order: number;
  row_values: any;
  source_kind: string;
  updated_at: string;
}

export interface PulseFinancialStatementsRow {
  client_id: string;
  client_name: string;
  created_at: string;
  fy_months_by_index: any;
  fy_totals_by_index: any;
  fy1_months: any;
  fy1_total: number | null;
  fy2_months: any;
  fy2_total: number | null;
  fy3_months: any;
  fy3_total: number | null;
  id: string;
  line_label: string;
  raw_row: any;
  row_index: number;
  section: string;
  statement_type: string;
  updated_at: string;
}

export interface PulseIgnoredAccountingItemsRow {
  accounting_record_id: string | null;
  client_id: string;
  client_name: string;
  cost_subtype: string;
  created_at: string;
  currency_code: string;
  description: string;
  display_ref: string;
  external_id: string;
  gross_amount: number;
  id: string;
  ignore_reason: string;
  ignored_at: string;
  ignored_by: string;
  ignored_by_name: string;
  is_credit_note: boolean;
  item_key: string;
  item_type: string;
  net_amount: number;
  party_name: string;
  txn_date: string;
  updated_at: string;
}

export interface PulseJobCommissionInstalmentsRow {
  accounting_direct_cost_id: string | null;
  client_id: string;
  client_name: string;
  commission_id: string;
  created_at: string;
  description: string;
  effective_amount: number;
  external_bill_id: string;
  id: string;
  instalment_index: number;
  is_manual_override: boolean;
  job_id: string | null;
  job_invoice_id: string | null;
  likelihood_pct: number;
  override_amount: number | null;
  override_payment_date: string;
  override_ym: string;
  paid_date: string;
  paid_month_ym: string;
  payment_date: string;
  retainer_period_id: string | null;
  scheduled_ym: string;
  status: string;
  trigger_date: string;
  unweighted_amount: number;
  updated_at: string;
}

export interface PulseJobCommissionsRow {
  calc_basis: string;
  client_id: string;
  client_name: string;
  created_at: string;
  created_by: string;
  crm_locked: boolean;
  crm_raw_payee: string;
  crm_raw_rate: string;
  crm_raw_terms: string;
  custom_schedule: any;
  employee_id: string | null;
  fixed_amount: number;
  id: string;
  job_id: string | null;
  notes: string;
  outgoing_item_id: string | null;
  payee_display_name: string;
  payee_type: string;
  payment_trigger: string;
  rate_pct: number;
  retainer_duration_mode: string;
  retainer_duration_months: number | null;
  retainer_series_id: string | null;
  sort_order: number;
  source: string;
  spread_anchor: string;
  spread_months: number;
  tab_type: string;
  timing_cutoff_day: number | null;
  timing_lag_days: number | null;
  timing_override_mode: string;
  updated_at: string;
}

export interface PulseJobExpensesRow {
  accounting_direct_cost_id: string | null;
  accounting_line_ids: any;
  amount: number;
  cell_notes: any;
  client_id: string;
  client_name: string;
  cost_category: string;
  created_at: string;
  custom_formulas: any;
  days_to_pay: number | null;
  description: string;
  external_app_id: string;
  field_formulas: any;
  field_notes: any;
  id: string;
  is_placeholder: boolean;
  job_id: string;
  original_received_date: string;
  override_note: string;
  override_payment_date: string;
  override_set_at: string | null;
  override_set_by: string;
  override_status: string;
  payment_date_source: string;
  raw_cells: any;
  received_date: string;
  retainer_period_id: string | null;
  row_offset: number | null;
  semantic_formulas: any;
  slot_index: number | null;
  slot_order: number;
  status: string;
  terms_days_to_pay: number | null;
  terms_due_date: string;
  updated_at: string;
  vat_applicable: string;
}

export interface PulseJobInvoicesRow {
  accounting_invoice_id: string | null;
  accounting_line_ids: any;
  amount: number;
  cell_notes: any;
  client_id: string;
  client_name: string;
  cost_month: string;
  created_at: string;
  custom_formulas: any;
  days_to_pay: number | null;
  description: string;
  field_formulas: any;
  field_notes: any;
  id: string;
  invoice_ref: string;
  is_placeholder: boolean;
  job_id: string;
  of_which_recharged: number;
  original_send_date: string;
  override_note: string;
  override_payment_date: string;
  override_set_at: string | null;
  override_set_by: string;
  override_status: string;
  payment_date_source: string;
  predicted_days_to_pay: number | null;
  predicted_payment_date: string;
  raw_cells: any;
  retainer_period_id: string | null;
  row_offset: number | null;
  semantic_formulas: any;
  send_date: string;
  slot_index: number | null;
  slot_order: number;
  status: string;
  terms_days_to_pay: number | null;
  terms_due_date: string;
  updated_at: string;
}

export interface PulseJobMonthlyRollupsRow {
  client_id: string;
  client_name: string;
  confirmed_cash_in: number | null;
  confirmed_direct_costs: number | null;
  confirmed_direct_costs_out: number | null;
  confirmed_net_income: number | null;
  confirmed_revenue: number | null;
  created_at: string;
  id: string;
  iso_month: string;
  month_index: number;
  month_serial: number | null;
  pipeline_cash_in: number | null;
  pipeline_direct_costs: number | null;
  pipeline_direct_costs_out: number | null;
  pipeline_income: number | null;
  pipeline_revenue: number | null;
  raw_row: any;
  updated_at: string;
}

export interface PulseJobPeriodRecognitionsRow {
  booked_income: number;
  booked_revenue: number;
  client_id: string;
  client_name: string;
  created_at: string;
  expense_cash: number;
  id: string;
  input_vat_cost_paid: number;
  input_vat_cost_rec: number;
  invoiced_cash: number;
  invoiced_raised: number;
  is_retainer: boolean;
  job_id: string;
  metadata: any;
  output_vat_cash_in: number;
  output_vat_invoiced: number;
  period_ym: string;
  product_line_key: string;
  recharged_amount: number;
  recognised_direct_cost: number;
  recognised_net_income: number;
  recognised_revenue: number;
  scenario_id: string;
  tab_type: string;
  unweighted_revenue: number;
  updated_at: string;
}

export interface PulseJobRecognitionSchedulesRow {
  client_id: string;
  client_name: string;
  created_at: string;
  direct_cost_amount: number;
  direct_cost_mode: string;
  id: string;
  job_id: string;
  locked_at: string | null;
  locked_by: string;
  milestone_label: string;
  milestone_pct: number;
  notes: string;
  period_ym: string;
  revenue_amount: number;
  revenue_mode: string;
  updated_at: string;
}

export interface PulseJobsRow {
  bookings_baseline_income: number | null;
  bookings_baseline_months: number | null;
  bookings_baseline_revenue: number | null;
  cell_notes: any;
  client_id: string;
  client_name: string;
  copied_to_confirmed: string;
  created_at: string;
  custom_formulas: any;
  customer_name: string;
  date_confirmed: string;
  direct_cost_phasing_mode: string;
  direct_costs: number;
  end_date: string;
  exclude_from_bookings: boolean;
  exclude_from_bookings_reason: string;
  extra_fields: any;
  field_formulas: any;
  field_notes: any;
  id: string;
  is_job_costing: boolean;
  jc_contractor_costs: number | null;
  jc_end_date: string;
  jc_external_costs: number | null;
  jc_fixed_variable: string;
  jc_inv_no: string;
  jc_job_revenue: number | null;
  jc_likelihood_input: number | null;
  jc_prop_succ_fee_pct: number | null;
  jc_prop_succ_fee_rec: string;
  jc_start_date: string;
  job_costing_opt_out: boolean;
  job_name: string;
  job_type: string;
  lead_owner: string;
  lead_source: string;
  likelihood_pct: number | null;
  no_end_date: boolean;
  product_line: string;
  project_code: string;
  raw_scalars: any;
  recharged_expenses: number;
  recognition_mode: string;
  retainer_period_ym: string;
  retainer_series_id: string | null;
  revenue: number;
  semantic_formulas: any;
  sheet_child_row_count: number;
  sheet_row_num: number | null;
  sort_order: number;
  start_date: string;
  tab_type: string;
  uneven_split: string;
  updated_at: string;
  vat_applicable: string;
}

export interface PulseMatchingAffinitiesRow {
  affinity_kind: string;
  client_id: string;
  client_name: string;
  context_display: string;
  context_key: string;
  created_at: string;
  created_by: string;
  first_seen_at: string;
  id: string;
  is_active: boolean;
  is_pinned: boolean;
  last_matched_at: string;
  metadata: any;
  negative_count: number;
  origin: string;
  positive_count: number;
  source_display: string;
  source_key: string;
  target_client_name: string;
  target_display: string;
  target_job_id: string | null;
  target_key: string;
  target_kind: string;
  target_outgoing_item_id: string | null;
  target_retainer_series_id: string | null;
  target_series_name: string;
  updated_at: string;
  updated_by: string;
}

export interface PulseMetricSeriesRow {
  client_id: string;
  client_name: string;
  created_at: string;
  id: string;
  line_label: string;
  metadata: any;
  metric_key: string;
  numeric_value: number | null;
  period_ym: string;
  product_line_key: string;
  row_index: number | null;
  scenario_id: string;
  statement_scope: string;
  text_value: string | null;
  updated_at: string;
}

export interface PulseNbToFindRow {
  budget_rollups: any;
  budget_targets: any;
  cell_notes: any;
  client_id: string;
  client_name: string;
  created_at: string;
  custom_formulas: any;
  dc_calc_row: any;
  direct_contractor_costs_pct: string;
  direct_costs_pct: string;
  direct_passthrough_costs_pct: string;
  field_formulas: any;
  field_notes: any;
  id: string;
  manual_direct_costs: any;
  manual_revenue_targets: any;
  outgoings_rollups: any;
  raw_cells: any;
  reconciled_rollups: any;
  salaries_rollups: any;
  total_income_targets: any;
  updated_at: string;
  use_budget_for_targets: string;
  use_nb_flags: any;
  use_targets: string;
  ym_budget_targets: any;
  ym_manual_direct_costs: any;
  ym_manual_revenue_targets: any;
  ym_total_income_targets: any;
  ym_use_nb_flags: any;
}

export interface PulseNoteRepliesRow {
  author_email: string;
  author_name: string;
  author_role: string;
  body: string;
  created_at: string;
  id: string;
  is_staff_reply: boolean;
  note_id: string;
  updated_at: string;
}

export interface PulseNotesRow {
  author_email: string;
  author_name: string;
  author_role: string;
  body: string;
  client_id: string | null;
  client_name: string;
  client_unread_reply: boolean;
  context_meta: any;
  contractor_entry_id: string | null;
  created_at: string;
  deleted_at: string | null;
  employee_id: string | null;
  entity_key: string;
  entity_label: string;
  entity_type: string;
  id: string;
  job_id: string | null;
  notified_at: string | null;
  notified_emails: any;
  notify_manager: boolean;
  outgoing_item_id: string | null;
  parent_entity_key: string;
  resolved_at: string | null;
  resolved_by_email: string | null;
  resolved_by_name: string | null;
  scope_type: string;
  status: string;
  updated_at: string;
  visibility_scope: string;
}

export interface PulseOutgoingItemsRow {
  cash_schedule_config: any;
  cash_schedule_mode: string;
  category_name: string;
  cell_notes: any;
  client_id: string;
  client_name: string;
  created_at: string;
  custom_formulas: any;
  delivery_pct: number;
  effective_vat_rate: number | null;
  field_formulas: any;
  field_notes: any;
  fy_totals: any;
  fy_visibility: any;
  id: string;
  invoice_timing: string;
  is_hidden: boolean;
  is_system_row: boolean;
  metadata: any;
  monthly_amounts: any;
  monthly_ym_amounts: any;
  name: string;
  payment_timing: string;
  raw_scalars: any;
  row_type: string;
  section: string;
  sheet_row_num: number | null;
  sort_order: number;
  updated_at: string;
  vat_applicable: string;
}

export interface PulseOutgoingPeriodTransactionsRow {
  category: string;
  client_id: string;
  client_name: string;
  created_at: string;
  gross_amount: number;
  id: string;
  is_unreconciled: boolean;
  net_amount: number;
  paid_date: string;
  period_ym: string;
  reference: string;
  supplier_desc: string;
  txn_date: string;
  txn_index: number;
  updated_at: string;
  vat_amount: number;
}

export interface PulsePaymentTranchesRow {
  accounting_direct_cost_id: string | null;
  accounting_invoice_id: string | null;
  amount_gross: number;
  amount_net: number;
  amount_vat: number;
  client_id: string;
  client_name: string;
  contractor_entry_id: string | null;
  created_at: string;
  created_by: string;
  domain: string;
  expected_or_paid_date: string;
  external_payment_id: string;
  id: string;
  job_expense_id: string | null;
  job_invoice_id: string | null;
  notes: string;
  of_which_recharged: number;
  override_payment_date: string;
  status: string;
  tranche_index: number;
  tranche_kind: string;
  updated_at: string;
}

export interface PulsePipelineSnapshotItemsRow {
  client_id: string;
  client_name: string;
  contract_months: number;
  created_at: string;
  customer_name: string;
  date_added: string;
  deal_fingerprint: string;
  end_date: string;
  id: string;
  job_id: string | null;
  job_name: string;
  job_type: string;
  lead_owner: string;
  lead_source: string;
  likelihood_pct: number;
  monthly_income: number | null;
  monthly_revenue: number | null;
  no_end_date: boolean;
  product_line: string;
  project_code: string;
  snapshot_id: string;
  start_date: string;
  unweighted_income: number;
  unweighted_revenue: number;
  updated_at: string;
  week_start_date: string;
  weighted_income: number;
  weighted_revenue: number;
}

export interface PulsePipelineSnapshotsRow {
  capture_source: string;
  captured_at: string;
  client_id: string;
  client_name: string;
  created_at: string;
  deal_count: number;
  id: string;
  nb_to_find_fy_label: string;
  nb_to_find_fy_remaining: number | null;
  no_end_date_retainer_months: number;
  pipeline_in_fy_weighted: number | null;
  project_count: number;
  retainer_count: number;
  retainer_monthly_unweighted_income: number;
  retainer_monthly_unweighted_revenue: number;
  retainer_monthly_weighted_income: number;
  retainer_monthly_weighted_revenue: number;
  revenue_or_income_mode: string;
  unweighted_income: number;
  unweighted_revenue: number;
  updated_at: string;
  week_start_date: string;
  weighted_income: number;
  weighted_revenue: number;
}

export interface PulsePlAdjustmentsRow {
  account_name: string;
  amount: number;
  client_id: string;
  client_name: string;
  created_at: string;
  id: string;
  line_order: number;
  month_key: string;
  period_ym: string;
  raw_amount: any;
  updated_at: string;
}

export interface PulseRetainerPeriodsRow {
  billing_group_key: string;
  client_id: string;
  client_name: string;
  created_at: string;
  customer_name: string;
  direct_costs: number;
  end_date: string;
  field_formulas: any;
  field_notes: any;
  id: string;
  is_manual_override: boolean;
  job_id: string;
  job_name: string;
  job_type: string;
  likelihood_pct: number | null;
  metadata: any;
  period_index: number;
  period_status: string;
  period_ym: string;
  product_line: string;
  project_code: string;
  rate_tier_id: string | null;
  retainer_series_id: string | null;
  revenue: number;
  semantic_formulas: any;
  start_date: string;
  tab_type: string;
  updated_at: string;
  vat_applicable: string;
}

export interface PulseRetainerRateTiersRow {
  billing_interval_months: number;
  billing_timing: string;
  change_reason: string;
  client_id: string;
  client_name: string;
  created_at: string;
  created_by: string;
  effective_from_ym: string;
  effective_to_ym: string | null;
  id: string;
  invoice_send_day: number;
  monthly_contractor_costs: number;
  monthly_direct_costs: number;
  monthly_passthrough_costs: number;
  monthly_revenue: number;
  product_line: string;
  retainer_series_id: string;
  tier_status: string;
  updated_at: string;
}

export interface PulseRetainerSeriesRow {
  base_contractor_costs: number;
  base_direct_costs: number;
  base_passthrough_costs: number;
  base_revenue: number;
  billing_interval_months: number;
  client_id: string;
  client_name: string;
  created_at: string;
  customer_name: string;
  end_date: string;
  id: string;
  invoice_send_day: number;
  job_costing_opt_out: boolean;
  lead_source: string;
  metadata: any;
  no_end_date: boolean;
  product_line: string;
  project_code: string;
  series_key: string;
  series_name: string;
  series_type: string;
  start_date: string;
  tab_type: string;
  updated_at: string;
  vat_applicable: string;
}

export interface PulseScenariosRow {
  client_id: string;
  client_name: string;
  config: any;
  created_at: string;
  created_by_email: string;
  description: string;
  id: string;
  is_pinned: boolean;
  is_private: boolean;
  name: string;
  updated_at: string;
  updated_by_email: string;
}

export interface PulseSheetBridgeBaselinesRow {
  client_id: string;
  client_name: string;
  created_at: string;
  drive_version: string;
  note_bounds_version: number;
  tabs: any;
  updated_at: string;
}

export interface PulseSheetBridgeLayoutMapRow {
  child_row_count: number;
  client_id: string;
  client_name: string;
  created_at: string;
  entity_id: string;
  entity_type: string;
  id: string;
  last_human_edit_at: string | null;
  layout_metadata: any;
  needs_repack: boolean;
  parent_entity_id: string | null;
  row_offset: number;
  sheet_cell_formulas: any;
  sheet_cell_notes: any;
  sheet_row_num: number;
  slot_index: number | null;
  tab_name: string;
  updated_at: string;
}

export interface PulseTaxBillsRow {
  actual_amount: number;
  cashflow_mode: string;
  client_id: string;
  client_name: string;
  confirmed_at: string;
  confirmed_by: string;
  created_at: string;
  default_due_ym: string;
  id: string;
  modelled_amount_snapshot: number | null;
  notes: string;
  paid_at: string | null;
  payment_schedule: any;
  period_end_ym: string;
  period_key: string;
  period_label: string;
  period_start_ym: string;
  rebalance_schedule: any;
  reference: string;
  source: string;
  status: string;
  tax_type: string;
  updated_at: string;
}

export interface PulseTaxTransfersRow {
  account_name: string;
  amount: number;
  client_id: string;
  client_name: string;
  created_at: string;
  id: string;
  notes: string;
  recorded_by: string;
  reference: string;
  source_ym: string;
  transfer_date: string;
  transfer_ym: string;
  updated_at: string;
}

export interface PulseVatPeriodActualsRow {
  accrual_vat_actual: number | null;
  cash_vat_actual: number | null;
  client_id: string;
  client_name: string;
  created_at: string;
  id: string;
  is_reconciled: boolean;
  period_ym: string;
  updated_at: string;
}

export interface PulseVatSchedulesRow {
  client_id: string;
  client_name: string;
  created_at: string;
  fy_months_by_index: any;
  fy1_months: any;
  fy2_months: any;
  fy3_months: any;
  id: string;
  line_label: string;
  raw_row: any;
  row_index: number;
  scheme: string;
  updated_at: string;
}

export interface PulseYeJournalTreatmentsRow {
  account_name: string;
  client_id: string;
  client_name: string;
  created_at: string;
  decided_at: string | null;
  decided_by: string;
  doc_number: string;
  fy_start_ym: string;
  id: string;
  is_adjusting: boolean;
  journal_id: string;
  line_description: string;
  line_key: string;
  narration: string;
  normalized_account: string;
  note_text: string;
  period_role: string;
  period_ym: string;
  pl_bucket: string;
  signed_net_amount: number;
  treatment: string;
  txn_date: string;
  updated_at: string;
  vat_amount: number;
}

export interface PulseYear0LinesRow {
  breakdown_label: string;
  breakdown_months: any;
  breakdown_total: number | null;
  client_id: string;
  client_name: string;
  created_at: string;
  fy0_months: any;
  fy0_total: number | null;
  id: string;
  line_label: string;
  raw_row: any;
  row_index: number;
  updated_at: string;
}

export interface SyncSchedulesRow {
  automation_enabled: boolean;
  client_id: string | null;
  client_name: string;
  crm_freq: string | null;
  crm_status: string | null;
  exp_freq: string | null;
  exp_status: string | null;
  flags: any;
  id: string;
  inv_freq: string | null;
  inv_status: string | null;
  last_crm_run: string | null;
  last_exp_run: string | null;
  last_inv_run: string | null;
  updated_at: string;
}

export interface SystemConfigRow {
  description: string | null;
  key: string;
  updated_at: string;
  updated_by: string | null;
  value: any;
}

export interface TenantIntegrationsRow {
  account_label: string | null;
  client_id: string | null;
  client_key: string;
  created_at: string;
  encrypted_payload: string;
  id: string;
  master_sheet_id: string | null;
  status: string;
  tenant_org_id: string | null;
  tenant_org_name: string | null;
  tool: string;
  updated_at: string;
}

export interface TenantKeyInfoRow {
  accounting_category_mappings: any;
  accounting_coa_categories: any;
  accounting_tool: string | null;
  ap_payment_run_config: any;
  automation_config: any;
  bank_account_details: any;
  cashflow_contractors_method: string;
  chart_of_accounts: any;
  client_id: string;
  client_importrange_backup: any;
  client_materialized_at: string | null;
  client_name: string;
  connector_state: any;
  contractor_categories: any;
  contractor_day_rate: number;
  corp_tax_deadline: string;
  created_at: string;
  crm_connection_config: any;
  crm_drives: string | null;
  crm_field_mappings: any;
  crm_status_mappings: any;
  crm_tool: string | null;
  currency_symbol: string | null;
  date_adjustment_rules: any;
  direct_costs_mode: string | null;
  employment_allowance_amount: number;
  employment_allowance_eligible: string;
  expected_payment_date_mode: string;
  extended_fy_meta: any;
  external_sheet_linking: string;
  fy_count: number;
  fy_start_date: string | null;
  hours_per_workday: number;
  invoice_method: string | null;
  job_costing_pct: number;
  job_costing_style: string;
  key_info_extra: any;
  kpi_colour_rules: any;
  lead_source_mappings: any;
  lead_sources: any;
  making_up_cos_pct: number;
  no_end_date_retainer_months: number;
  normalized_key: string;
  opening_cash_balance: number | null;
  overhead_mappings: any;
  passthrough_categories: any;
  paye_cycle: string;
  paye_quarterly_months: string;
  payroll_tax_tables: any;
  personal_income_tax_managed: string;
  pl_categories: any;
  portal_feature_flags: any;
  primary_currency: string | null;
  product_line_mappings: any;
  product_lines: any;
  profit_share_accrual: string;
  profit_share_payment: string;
  profit_share_pct: number;
  recharged_expenses_delivery_pct: number;
  revenue_or_income_mode: string | null;
  revenue_spread_method: string;
  sheet_fy_start_date: string | null;
  standard_charge_out_rate: number;
  standard_lead_sources: any;
  start_month_pattern: any;
  tax_payment_method: string;
  thousands_separator: string;
  time_tool: string;
  tolerance_rules: any;
  tracked_bank_accounts: any;
  tracked_non_cash_accounts: any;
  uneven_split: string;
  updated_at: string;
  use_direct_contractor_costs: string;
  use_direct_passthrough_costs: string;
  use_gross_profit_method: string;
  vat_payment_months: string;
  vat_payment_scheme: string;
  vat_quarters: string;
  vat_rate: number;
}

export interface TimeEntriesRawRow {
  billable_amount: number;
  billable_cost: number;
  budget_amount: number;
  budget_hours: number;
  client_id: string;
  client_label: string;
  client_name: string;
  cost_amount: number;
  created_at: string;
  days_pattern: string;
  employee_id: string | null;
  entry_kind: string;
  fte: number;
  hours_logged: number;
  id: string;
  is_included: boolean;
  job_label: string;
  month_date: string;
  monthly_overrides: any;
  non_billable_cost: number;
  raw_row: any;
  sheet_row_num: number | null;
  sort_order: number;
  source_record_key: string;
  staff_name: string;
  status: string;
  synced_at: string;
  total_hours: number;
  updated_at: string;
  util_target_pct: number;
  visibility: string;
}

export interface UserCredentialsRow {
  created_at: string;
  last_totp_step: number;
  password_hash: string;
  password_updated_at: string | null;
  recovery_code_hashes: any;
  totp_enabled: boolean;
  totp_pending_secret_encrypted: string;
  totp_secret_encrypted: string;
  totp_verified_at: string | null;
  updated_at: string;
  user_email: string;
}

export interface UsersRow {
  assigned_clients: any;
  created_at: string;
  daily_alerts_email: string;
  email: string;
  full_name: string;
  id: string;
  last_login_at: string | null;
  role: string;
  sheet_row_index: number | null;
  status: string;
  updated_at: string;
}

export interface WorkspaceOnboardingInvitesRow {
  accepted_at: string | null;
  accepted_by_email: string | null;
  client_id: string;
  created_at: string;
  expires_at: string;
  id: string;
  invited_by_email: string;
  invited_email: string;
  invited_name: string;
  scope: string;
  status: string;
  token_hash: string;
  updated_at: string;
}

export interface DatabaseTables {
  "accounting_balance_sheet_snapshots": AccountingBalanceSheetSnapshotsRow;
  "accounting_direct_costs": AccountingDirectCostsRow;
  "accounting_invoices": AccountingInvoicesRow;
  "accounting_pl_lines": AccountingPlLinesRow;
  "activity_logs": ActivityLogsRow;
  "ai_usage_logs": AiUsageLogsRow;
  "alert_memory": AlertMemoryRow;
  "bank_recon_items": BankReconItemsRow;
  "bank_recon_learning_map": BankReconLearningMapRow;
  "bank_recon_periods": BankReconPeriodsRow;
  "client_setup_state": ClientSetupStateRow;
  "client_workspace_memberships": ClientWorkspaceMembershipsRow;
  "clients": ClientsRow;
  "crm_deals_raw": CrmDealsRawRow;
  "cron_secrets": CronSecretsRow;
  "eom_cycles_and_tasks": EomCyclesAndTasksRow;
  "mobile_device_sessions": MobileDeviceSessionsRow;
  "mobile_push_devices": MobilePushDevicesRow;
  "onboarding_ingestion_runs": OnboardingIngestionRunsRow;
  "password_reset_tokens": PasswordResetTokensRow;
  "pma_tasks": PmaTasksRow;
  "pulse_alerts": PulseAlertsRow;
  "pulse_automation_logs": PulseAutomationLogsRow;
  "pulse_bank_recon_breakdowns": PulseBankReconBreakdownsRow;
  "pulse_bank_recon_item_splits": PulseBankReconItemSplitsRow;
  "pulse_bank_recon_rules": PulseBankReconRulesRow;
  "pulse_booking_adjustments": PulseBookingAdjustmentsRow;
  "pulse_budget_items": PulseBudgetItemsRow;
  "pulse_calc_dag_states": PulseCalcDagStatesRow;
  "pulse_cash_adjustment_items": PulseCashAdjustmentItemsRow;
  "pulse_cash_adjustment_schedules": PulseCashAdjustmentSchedulesRow;
  "pulse_cash_adjustments": PulseCashAdjustmentsRow;
  "pulse_cash_bank_balances": PulseCashBankBalancesRow;
  "pulse_cashflow_lines": PulseCashflowLinesRow;
  "pulse_cashflow_snapshots": PulseCashflowSnapshotsRow;
  "pulse_commission_payee_aliases": PulseCommissionPayeeAliasesRow;
  "pulse_contractor_commitments": PulseContractorCommitmentsRow;
  "pulse_contractor_entries": PulseContractorEntriesRow;
  "pulse_crm_overrides": PulseCrmOverridesRow;
  "pulse_cross_check_signoffs": PulseCrossCheckSignoffsRow;
  "pulse_direct_cost_allocations": PulseDirectCostAllocationsRow;
  "pulse_director_dividend_items": PulseDirectorDividendItemsRow;
  "pulse_director_dividend_schedules": PulseDirectorDividendSchedulesRow;
  "pulse_discrepancies": PulseDiscrepanciesRow;
  "pulse_employee_adjustments": PulseEmployeeAdjustmentsRow;
  "pulse_employee_bonuses": PulseEmployeeBonusesRow;
  "pulse_employee_terms": PulseEmployeeTermsRow;
  "pulse_employees": PulseEmployeesRow;
  "pulse_execution_logs": PulseExecutionLogsRow;
  "pulse_external_crm_rows": PulseExternalCrmRowsRow;
  "pulse_financial_statements": PulseFinancialStatementsRow;
  "pulse_ignored_accounting_items": PulseIgnoredAccountingItemsRow;
  "pulse_job_commission_instalments": PulseJobCommissionInstalmentsRow;
  "pulse_job_commissions": PulseJobCommissionsRow;
  "pulse_job_expenses": PulseJobExpensesRow;
  "pulse_job_invoices": PulseJobInvoicesRow;
  "pulse_job_monthly_rollups": PulseJobMonthlyRollupsRow;
  "pulse_job_period_recognitions": PulseJobPeriodRecognitionsRow;
  "pulse_job_recognition_schedules": PulseJobRecognitionSchedulesRow;
  "pulse_jobs": PulseJobsRow;
  "pulse_matching_affinities": PulseMatchingAffinitiesRow;
  "pulse_metric_series": PulseMetricSeriesRow;
  "pulse_nb_to_find": PulseNbToFindRow;
  "pulse_note_replies": PulseNoteRepliesRow;
  "pulse_notes": PulseNotesRow;
  "pulse_outgoing_items": PulseOutgoingItemsRow;
  "pulse_outgoing_period_transactions": PulseOutgoingPeriodTransactionsRow;
  "pulse_payment_tranches": PulsePaymentTranchesRow;
  "pulse_pipeline_snapshot_items": PulsePipelineSnapshotItemsRow;
  "pulse_pipeline_snapshots": PulsePipelineSnapshotsRow;
  "pulse_pl_adjustments": PulsePlAdjustmentsRow;
  "pulse_retainer_periods": PulseRetainerPeriodsRow;
  "pulse_retainer_rate_tiers": PulseRetainerRateTiersRow;
  "pulse_retainer_series": PulseRetainerSeriesRow;
  "pulse_scenarios": PulseScenariosRow;
  "pulse_sheet_bridge_baselines": PulseSheetBridgeBaselinesRow;
  "pulse_sheet_bridge_layout_map": PulseSheetBridgeLayoutMapRow;
  "pulse_tax_bills": PulseTaxBillsRow;
  "pulse_tax_transfers": PulseTaxTransfersRow;
  "pulse_vat_period_actuals": PulseVatPeriodActualsRow;
  "pulse_vat_schedules": PulseVatSchedulesRow;
  "pulse_ye_journal_treatments": PulseYeJournalTreatmentsRow;
  "pulse_year0_lines": PulseYear0LinesRow;
  "sync_schedules": SyncSchedulesRow;
  "system_config": SystemConfigRow;
  "tenant_integrations": TenantIntegrationsRow;
  "tenant_key_info": TenantKeyInfoRow;
  "time_entries_raw": TimeEntriesRawRow;
  "user_credentials": UserCredentialsRow;
  "users": UsersRow;
  "workspace_onboarding_invites": WorkspaceOnboardingInvitesRow;
}

export type TableName = keyof DatabaseTables;
export type TableRow<T extends TableName> = DatabaseTables[T];
