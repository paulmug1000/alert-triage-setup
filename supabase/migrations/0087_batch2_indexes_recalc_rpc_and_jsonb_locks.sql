-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0087: BATCH 2 INDEXES, RECALC RPC & JSONB LOCKS
-- ============================================================================
-- Purely additive indexes and atomic RPC upgrades for Batch 2:
--   1. (client_id, updated_at DESC) freshness-probe indexes across all 48
--      remaining tables referenced in services/relationalDomainTables.js
--      (so 53/53 domain tables have direct index-backed freshness probes).
--   2. Targeted partial, composite pagination, and TTL retention indexes
--      for external sheet links, bank reconciliation, metric series,
--      discrepancies, pipeline snapshots, and pulse_automation_logs.
--   3. Hardened public.commit_recalc_core_outputs_tx (same 18-param signature):
--      - Supersession check changed from v_obs > 0 to v_obs >= 0.
--      - IS DISTINCT FROM guards on all 8 data-table ON CONFLICT DO UPDATE
--        blocks to eliminate no-op WAL/write amplification (leaving
--        pulse_calc_dag_states unconditional so RETURNING always populates
--        v_existing_dirty and v_existing_clean).
--   4. New public.patch_system_config_jsonb_tx RPC for advisory-locked,
--      conflict-free partial JSONB merges on public.system_config rows
--      (eom_revenue_checks_state, eom_reporting_control_state,
--       user_session_revocations).
--
-- Note: Do NOT reference dropped table public.client_jobs (removed in 0038).
-- All existing tables retain forced default-deny RLS.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- SECTION 1: (client_id, updated_at DESC) Freshness-Probe Indexes (48 tables)
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_accounting_direct_costs_cid_upd
  ON public.accounting_direct_costs (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_accounting_invoices_cid_upd
  ON public.accounting_invoices (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_accounting_pl_lines_cid_upd
  ON public.accounting_pl_lines (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_bank_recon_items_cid_upd
  ON public.bank_recon_items (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_bank_recon_periods_cid_upd
  ON public.bank_recon_periods (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_crm_deals_raw_cid_upd
  ON public.crm_deals_raw (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_bank_recon_brk_cid_upd
  ON public.pulse_bank_recon_breakdowns (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_bank_recon_splits_cid_upd
  ON public.pulse_bank_recon_item_splits (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_budget_items_cid_upd
  ON public.pulse_budget_items (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_cash_adj_items_cid_upd
  ON public.pulse_cash_adjustment_items (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_cash_adj_sched_cid_upd
  ON public.pulse_cash_adjustment_schedules (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_cash_adjustments_cid_upd
  ON public.pulse_cash_adjustments (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_cash_bank_bal_cid_upd
  ON public.pulse_cash_bank_balances (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_cashflow_lines_cid_upd
  ON public.pulse_cashflow_lines (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_contractor_comm_cid_upd
  ON public.pulse_contractor_commitments (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_contractor_entries_cid_upd
  ON public.pulse_contractor_entries (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_dir_cost_alloc_cid_upd
  ON public.pulse_direct_cost_allocations (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_dir_div_items_cid_upd
  ON public.pulse_director_dividend_items (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_dir_div_sched_cid_upd
  ON public.pulse_director_dividend_schedules (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_emp_adjustments_cid_upd
  ON public.pulse_employee_adjustments (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_employee_bonuses_cid_upd
  ON public.pulse_employee_bonuses (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_employee_terms_cid_upd
  ON public.pulse_employee_terms (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_employees_cid_upd
  ON public.pulse_employees (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_fin_statements_cid_upd
  ON public.pulse_financial_statements (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_ignored_acct_items_cid_upd
  ON public.pulse_ignored_accounting_items (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_job_comm_inst_cid_upd
  ON public.pulse_job_commission_instalments (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_job_commissions_cid_upd
  ON public.pulse_job_commissions (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_job_expenses_cid_upd
  ON public.pulse_job_expenses (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_job_invoices_cid_upd
  ON public.pulse_job_invoices (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_job_mo_rollups_cid_upd
  ON public.pulse_job_monthly_rollups (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_job_rec_sched_cid_upd
  ON public.pulse_job_recognition_schedules (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_jobs_cid_upd
  ON public.pulse_jobs (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_nb_to_find_cid_upd
  ON public.pulse_nb_to_find (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_outgoing_items_cid_upd
  ON public.pulse_outgoing_items (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_outg_period_txns_cid_upd
  ON public.pulse_outgoing_period_transactions (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_payment_tranches_cid_upd
  ON public.pulse_payment_tranches (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_pl_adjustments_cid_upd
  ON public.pulse_pl_adjustments (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_retainer_periods_cid_upd
  ON public.pulse_retainer_periods (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_retainer_tiers_cid_upd
  ON public.pulse_retainer_rate_tiers (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_retainer_series_cid_upd
  ON public.pulse_retainer_series (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_bridge_layout_map_cid_upd
  ON public.pulse_sheet_bridge_layout_map (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_tax_bills_cid_upd
  ON public.pulse_tax_bills (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_vat_period_actuals_cid_upd
  ON public.pulse_vat_period_actuals (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_vat_schedules_cid_upd
  ON public.pulse_vat_schedules (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_ye_journal_treat_cid_upd
  ON public.pulse_ye_journal_treatments (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pulse_year0_lines_cid_upd
  ON public.pulse_year0_lines (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tenant_key_info_cid_upd
  ON public.tenant_key_info (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_time_entries_raw_cid_upd
  ON public.time_entries_raw (client_id, updated_at DESC);

-- ----------------------------------------------------------------------------
-- SECTION 2: Targeted Partial, Composite Pagination & TTL Indexes (8 indexes)
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_pulse_jobs_external_links_id
  ON public.pulse_jobs (id)
  WHERE (extra_fields -> '_externalLinks') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_jobs_cname_ext_links_id
  ON public.pulse_jobs (client_name, id)
  WHERE (extra_fields -> '_externalLinks') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_bank_recon_items_cid_recon_id
  ON public.bank_recon_items (client_id, is_reconciled, id);

CREATE INDEX IF NOT EXISTS idx_pulse_metric_series_cid_scen_id
  ON public.pulse_metric_series (client_id, scenario_id, id);

CREATE INDEX IF NOT EXISTS idx_pulse_discrepancies_client_id_id
  ON public.pulse_discrepancies (client_id, id);

CREATE INDEX IF NOT EXISTS idx_pulse_pipeline_snaps_cid_id
  ON public.pulse_pipeline_snapshots (client_id, id);

CREATE INDEX IF NOT EXISTS idx_pulse_pipeline_snap_items_cid_id
  ON public.pulse_pipeline_snapshot_items (client_id, id);

CREATE INDEX IF NOT EXISTS idx_pulse_automation_logs_logged_at
  ON public.pulse_automation_logs (logged_at);

-- ----------------------------------------------------------------------------
-- SECTION 3: Hardened commit_recalc_core_outputs_tx
--   - v_obs >= 0 supersession guard
--   - IS DISTINCT FROM guards on all 8 data-table ON CONFLICT DO UPDATE clauses
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.commit_recalc_core_outputs_tx(
  p_client_id UUID,
  p_client_name TEXT,
  p_scenario_id TEXT DEFAULT 'base',
  p_now_iso TIMESTAMPTZ DEFAULT NOW(),
  p_observed_dirty_seq BIGINT DEFAULT 0,
  p_mark_clean BOOLEAN DEFAULT FALSE,
  p_rollups JSONB DEFAULT '[]'::jsonb,
  p_cleanup_rollups_gt INTEGER DEFAULT NULL,
  p_statements JSONB DEFAULT '[]'::jsonb,
  p_vat_rows JSONB DEFAULT '[]'::jsonb,
  p_cashflow_rows JSONB DEFAULT '[]'::jsonb,
  p_year0_rows JSONB DEFAULT '[]'::jsonb,
  p_nb_patch JSONB DEFAULT NULL,
  p_series_upserts JSONB DEFAULT '[]'::jsonb,
  p_stale_series_ids UUID[] DEFAULT ARRAY[]::UUID[],
  p_job_rec_upserts JSONB DEFAULT '[]'::jsonb,
  p_stale_job_rec_ids UUID[] DEFAULT ARRAY[]::UUID[],
  p_dag_state JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_scenario TEXT := COALESCE(NULLIF(BTRIM(p_scenario_id), ''), 'base');
  v_now TIMESTAMPTZ := COALESCE(p_now_iso, NOW());
  v_obs BIGINT := COALESCE(p_observed_dirty_seq, 0);
  v_existing_dirty BIGINT := 0;
  v_existing_clean BIGINT := 0;
  v_superseded_in_db BOOLEAN := FALSE;
  v_dag_in public.pulse_calc_dag_states;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('recalc_commit:' || p_client_id::text || ':' || v_scenario)
  );
  PERFORM pg_advisory_xact_lock(
    hashtext('dag_seq:' || p_client_id::text || ':' || v_scenario)
  );

  SELECT inputs_dirty_seq, calc_clean_seq
    INTO v_existing_dirty, v_existing_clean
  FROM public.pulse_calc_dag_states
  WHERE client_id = p_client_id
    AND scenario_id = v_scenario
  FOR UPDATE;

  IF FOUND AND v_obs >= 0 AND v_existing_dirty > GREATEST(v_obs, v_existing_clean) THEN
    v_superseded_in_db := TRUE;
    RETURN jsonb_build_object(
      'ok', TRUE,
      'superseded_in_db', TRUE,
      'dirty_seq', v_existing_dirty,
      'clean_seq', v_existing_clean
    );
  END IF;

  IF p_rollups IS NOT NULL AND jsonb_typeof(p_rollups) = 'array' AND jsonb_array_length(p_rollups) > 0 THEN
    INSERT INTO public.pulse_job_monthly_rollups (
      client_id,
      client_name,
      month_index,
      month_serial,
      iso_month,
      confirmed_revenue,
      confirmed_net_income,
      confirmed_direct_costs,
      pipeline_revenue,
      pipeline_income,
      pipeline_direct_costs,
      confirmed_cash_in,
      pipeline_cash_in,
      confirmed_direct_costs_out,
      pipeline_direct_costs_out,
      raw_row,
      updated_at
    )
    SELECT
      p_client_id,
      COALESCE(rec.client_name, p_client_name, ''),
      rec.month_index,
      rec.month_serial,
      COALESCE(rec.iso_month, ''),
      rec.confirmed_revenue,
      rec.confirmed_net_income,
      rec.confirmed_direct_costs,
      rec.pipeline_revenue,
      rec.pipeline_income,
      rec.pipeline_direct_costs,
      rec.confirmed_cash_in,
      rec.pipeline_cash_in,
      rec.confirmed_direct_costs_out,
      rec.pipeline_direct_costs_out,
      COALESCE(rec.raw_row, '[]'::jsonb),
      v_now
    FROM jsonb_populate_recordset(NULL::public.pulse_job_monthly_rollups, p_rollups) AS rec
    ON CONFLICT (client_id, month_index) DO UPDATE SET
      client_name = EXCLUDED.client_name,
      month_serial = EXCLUDED.month_serial,
      iso_month = EXCLUDED.iso_month,
      confirmed_revenue = EXCLUDED.confirmed_revenue,
      confirmed_net_income = EXCLUDED.confirmed_net_income,
      confirmed_direct_costs = EXCLUDED.confirmed_direct_costs,
      pipeline_revenue = EXCLUDED.pipeline_revenue,
      pipeline_income = EXCLUDED.pipeline_income,
      pipeline_direct_costs = EXCLUDED.pipeline_direct_costs,
      confirmed_cash_in = EXCLUDED.confirmed_cash_in,
      pipeline_cash_in = EXCLUDED.pipeline_cash_in,
      confirmed_direct_costs_out = EXCLUDED.confirmed_direct_costs_out,
      pipeline_direct_costs_out = EXCLUDED.pipeline_direct_costs_out,
      raw_row = EXCLUDED.raw_row,
      updated_at = v_now
    WHERE (
      public.pulse_job_monthly_rollups.client_name,
      public.pulse_job_monthly_rollups.month_serial,
      public.pulse_job_monthly_rollups.iso_month,
      public.pulse_job_monthly_rollups.confirmed_revenue,
      public.pulse_job_monthly_rollups.confirmed_net_income,
      public.pulse_job_monthly_rollups.confirmed_direct_costs,
      public.pulse_job_monthly_rollups.pipeline_revenue,
      public.pulse_job_monthly_rollups.pipeline_income,
      public.pulse_job_monthly_rollups.pipeline_direct_costs,
      public.pulse_job_monthly_rollups.confirmed_cash_in,
      public.pulse_job_monthly_rollups.pipeline_cash_in,
      public.pulse_job_monthly_rollups.confirmed_direct_costs_out,
      public.pulse_job_monthly_rollups.pipeline_direct_costs_out,
      public.pulse_job_monthly_rollups.raw_row
    ) IS DISTINCT FROM (
      EXCLUDED.client_name,
      EXCLUDED.month_serial,
      EXCLUDED.iso_month,
      EXCLUDED.confirmed_revenue,
      EXCLUDED.confirmed_net_income,
      EXCLUDED.confirmed_direct_costs,
      EXCLUDED.pipeline_revenue,
      EXCLUDED.pipeline_income,
      EXCLUDED.pipeline_direct_costs,
      EXCLUDED.confirmed_cash_in,
      EXCLUDED.pipeline_cash_in,
      EXCLUDED.confirmed_direct_costs_out,
      EXCLUDED.pipeline_direct_costs_out,
      EXCLUDED.raw_row
    );
  END IF;

  IF p_cleanup_rollups_gt IS NOT NULL THEN
    DELETE FROM public.pulse_job_monthly_rollups
    WHERE client_id = p_client_id
      AND month_index > p_cleanup_rollups_gt;
  END IF;

  IF p_statements IS NOT NULL AND jsonb_typeof(p_statements) = 'array' AND jsonb_array_length(p_statements) > 0 THEN
    INSERT INTO public.pulse_financial_statements (
      client_id,
      client_name,
      statement_type,
      row_index,
      section,
      line_label,
      fy1_months,
      fy1_total,
      fy2_months,
      fy2_total,
      fy3_months,
      fy3_total,
      fy_months_by_index,
      fy_totals_by_index,
      raw_row,
      updated_at
    )
    SELECT
      p_client_id,
      COALESCE(rec.client_name, p_client_name, ''),
      rec.statement_type,
      rec.row_index,
      COALESCE(rec.section, ''),
      COALESCE(rec.line_label, ''),
      COALESCE(rec.fy1_months, '[]'::jsonb),
      rec.fy1_total,
      COALESCE(rec.fy2_months, '[]'::jsonb),
      rec.fy2_total,
      COALESCE(rec.fy3_months, '[]'::jsonb),
      rec.fy3_total,
      COALESCE(rec.fy_months_by_index, '{}'::jsonb),
      COALESCE(rec.fy_totals_by_index, '{}'::jsonb),
      COALESCE(rec.raw_row, '[]'::jsonb),
      v_now
    FROM jsonb_populate_recordset(NULL::public.pulse_financial_statements, p_statements) AS rec
    ON CONFLICT (client_id, statement_type, row_index) DO UPDATE SET
      client_name = EXCLUDED.client_name,
      section = EXCLUDED.section,
      line_label = EXCLUDED.line_label,
      fy1_months = EXCLUDED.fy1_months,
      fy1_total = EXCLUDED.fy1_total,
      fy2_months = EXCLUDED.fy2_months,
      fy2_total = EXCLUDED.fy2_total,
      fy3_months = EXCLUDED.fy3_months,
      fy3_total = EXCLUDED.fy3_total,
      fy_months_by_index = EXCLUDED.fy_months_by_index,
      fy_totals_by_index = EXCLUDED.fy_totals_by_index,
      raw_row = EXCLUDED.raw_row,
      updated_at = v_now
    WHERE (
      public.pulse_financial_statements.client_name,
      public.pulse_financial_statements.section,
      public.pulse_financial_statements.line_label,
      public.pulse_financial_statements.fy1_months,
      public.pulse_financial_statements.fy1_total,
      public.pulse_financial_statements.fy2_months,
      public.pulse_financial_statements.fy2_total,
      public.pulse_financial_statements.fy3_months,
      public.pulse_financial_statements.fy3_total,
      public.pulse_financial_statements.fy_months_by_index,
      public.pulse_financial_statements.fy_totals_by_index,
      public.pulse_financial_statements.raw_row
    ) IS DISTINCT FROM (
      EXCLUDED.client_name,
      EXCLUDED.section,
      EXCLUDED.line_label,
      EXCLUDED.fy1_months,
      EXCLUDED.fy1_total,
      EXCLUDED.fy2_months,
      EXCLUDED.fy2_total,
      EXCLUDED.fy3_months,
      EXCLUDED.fy3_total,
      EXCLUDED.fy_months_by_index,
      EXCLUDED.fy_totals_by_index,
      EXCLUDED.raw_row
    );
  END IF;

  IF p_vat_rows IS NOT NULL AND jsonb_typeof(p_vat_rows) = 'array' AND jsonb_array_length(p_vat_rows) > 0 THEN
    INSERT INTO public.pulse_vat_schedules (
      client_id,
      client_name,
      row_index,
      scheme,
      line_label,
      fy1_months,
      fy2_months,
      fy3_months,
      fy_months_by_index,
      raw_row,
      updated_at
    )
    SELECT
      p_client_id,
      COALESCE(rec.client_name, p_client_name, ''),
      rec.row_index,
      COALESCE(rec.scheme, ''),
      COALESCE(rec.line_label, ''),
      COALESCE(rec.fy1_months, '[]'::jsonb),
      COALESCE(rec.fy2_months, '[]'::jsonb),
      COALESCE(rec.fy3_months, '[]'::jsonb),
      COALESCE(rec.fy_months_by_index, '{}'::jsonb),
      COALESCE(rec.raw_row, '[]'::jsonb),
      v_now
    FROM jsonb_populate_recordset(NULL::public.pulse_vat_schedules, p_vat_rows) AS rec
    ON CONFLICT (client_id, row_index) DO UPDATE SET
      client_name = EXCLUDED.client_name,
      scheme = EXCLUDED.scheme,
      line_label = EXCLUDED.line_label,
      fy1_months = EXCLUDED.fy1_months,
      fy2_months = EXCLUDED.fy2_months,
      fy3_months = EXCLUDED.fy3_months,
      fy_months_by_index = EXCLUDED.fy_months_by_index,
      raw_row = EXCLUDED.raw_row,
      updated_at = v_now
    WHERE (
      public.pulse_vat_schedules.client_name,
      public.pulse_vat_schedules.scheme,
      public.pulse_vat_schedules.line_label,
      public.pulse_vat_schedules.fy1_months,
      public.pulse_vat_schedules.fy2_months,
      public.pulse_vat_schedules.fy3_months,
      public.pulse_vat_schedules.fy_months_by_index,
      public.pulse_vat_schedules.raw_row
    ) IS DISTINCT FROM (
      EXCLUDED.client_name,
      EXCLUDED.scheme,
      EXCLUDED.line_label,
      EXCLUDED.fy1_months,
      EXCLUDED.fy2_months,
      EXCLUDED.fy3_months,
      EXCLUDED.fy_months_by_index,
      EXCLUDED.raw_row
    );
  END IF;

  IF p_cashflow_rows IS NOT NULL AND jsonb_typeof(p_cashflow_rows) = 'array' AND jsonb_array_length(p_cashflow_rows) > 0 THEN
    INSERT INTO public.pulse_cashflow_lines (
      client_id,
      client_name,
      row_index,
      section,
      line_label,
      monthly_values,
      fy_months_by_index,
      raw_row,
      updated_at
    )
    SELECT
      p_client_id,
      COALESCE(rec.client_name, p_client_name, ''),
      rec.row_index,
      COALESCE(rec.section, ''),
      COALESCE(rec.line_label, ''),
      COALESCE(rec.monthly_values, '[]'::jsonb),
      COALESCE(rec.fy_months_by_index, '{}'::jsonb),
      COALESCE(rec.raw_row, '[]'::jsonb),
      v_now
    FROM jsonb_populate_recordset(NULL::public.pulse_cashflow_lines, p_cashflow_rows) AS rec
    ON CONFLICT (client_id, row_index) DO UPDATE SET
      client_name = EXCLUDED.client_name,
      section = EXCLUDED.section,
      line_label = EXCLUDED.line_label,
      monthly_values = EXCLUDED.monthly_values,
      fy_months_by_index = EXCLUDED.fy_months_by_index,
      raw_row = EXCLUDED.raw_row,
      updated_at = v_now
    WHERE (
      public.pulse_cashflow_lines.client_name,
      public.pulse_cashflow_lines.section,
      public.pulse_cashflow_lines.line_label,
      public.pulse_cashflow_lines.monthly_values,
      public.pulse_cashflow_lines.fy_months_by_index,
      public.pulse_cashflow_lines.raw_row
    ) IS DISTINCT FROM (
      EXCLUDED.client_name,
      EXCLUDED.section,
      EXCLUDED.line_label,
      EXCLUDED.monthly_values,
      EXCLUDED.fy_months_by_index,
      EXCLUDED.raw_row
    );
  END IF;

  IF p_year0_rows IS NOT NULL AND jsonb_typeof(p_year0_rows) = 'array' AND jsonb_array_length(p_year0_rows) > 0 THEN
    INSERT INTO public.pulse_year0_lines (
      client_id,
      client_name,
      row_index,
      line_label,
      fy0_months,
      fy0_total,
      breakdown_label,
      breakdown_months,
      breakdown_total,
      raw_row,
      updated_at
    )
    SELECT
      p_client_id,
      COALESCE(rec.client_name, p_client_name, ''),
      rec.row_index,
      COALESCE(rec.line_label, ''),
      COALESCE(rec.fy0_months, '[]'::jsonb),
      rec.fy0_total,
      COALESCE(rec.breakdown_label, ''),
      COALESCE(rec.breakdown_months, '[]'::jsonb),
      rec.breakdown_total,
      COALESCE(rec.raw_row, '[]'::jsonb),
      v_now
    FROM jsonb_populate_recordset(NULL::public.pulse_year0_lines, p_year0_rows) AS rec
    ON CONFLICT (client_id, row_index) DO UPDATE SET
      client_name = EXCLUDED.client_name,
      line_label = EXCLUDED.line_label,
      fy0_months = EXCLUDED.fy0_months,
      fy0_total = EXCLUDED.fy0_total,
      breakdown_label = EXCLUDED.breakdown_label,
      breakdown_months = EXCLUDED.breakdown_months,
      breakdown_total = EXCLUDED.breakdown_total,
      raw_row = EXCLUDED.raw_row,
      updated_at = v_now
    WHERE (
      public.pulse_year0_lines.client_name,
      public.pulse_year0_lines.line_label,
      public.pulse_year0_lines.fy0_months,
      public.pulse_year0_lines.fy0_total,
      public.pulse_year0_lines.breakdown_label,
      public.pulse_year0_lines.breakdown_months,
      public.pulse_year0_lines.breakdown_total,
      public.pulse_year0_lines.raw_row
    ) IS DISTINCT FROM (
      EXCLUDED.client_name,
      EXCLUDED.line_label,
      EXCLUDED.fy0_months,
      EXCLUDED.fy0_total,
      EXCLUDED.breakdown_label,
      EXCLUDED.breakdown_months,
      EXCLUDED.breakdown_total,
      EXCLUDED.raw_row
    );
  END IF;

  IF p_nb_patch IS NOT NULL AND jsonb_typeof(p_nb_patch) = 'object' THEN
    INSERT INTO public.pulse_nb_to_find (
      client_id,
      client_name,
      use_targets,
      use_budget_for_targets,
      direct_costs_pct,
      salaries_rollups,
      outgoings_rollups,
      budget_rollups,
      reconciled_rollups,
      budget_targets,
      ym_budget_targets,
      updated_at
    ) VALUES (
      p_client_id,
      COALESCE(p_client_name, ''),
      'No',
      'No',
      '0%',
      COALESCE(p_nb_patch->'salaries_rollups', '{}'::jsonb),
      COALESCE(p_nb_patch->'outgoings_rollups', '{}'::jsonb),
      COALESCE(p_nb_patch->'budget_rollups', '{}'::jsonb),
      COALESCE(p_nb_patch->'reconciled_rollups', '{}'::jsonb),
      COALESCE(p_nb_patch->'budget_targets', '{}'::jsonb),
      COALESCE(p_nb_patch->'ym_budget_targets', '{}'::jsonb),
      v_now
    )
    ON CONFLICT (client_id) DO UPDATE SET
      salaries_rollups = CASE WHEN p_nb_patch ? 'salaries_rollups' THEN EXCLUDED.salaries_rollups ELSE public.pulse_nb_to_find.salaries_rollups END,
      outgoings_rollups = CASE WHEN p_nb_patch ? 'outgoings_rollups' THEN EXCLUDED.outgoings_rollups ELSE public.pulse_nb_to_find.outgoings_rollups END,
      budget_rollups = CASE WHEN p_nb_patch ? 'budget_rollups' THEN EXCLUDED.budget_rollups ELSE public.pulse_nb_to_find.budget_rollups END,
      reconciled_rollups = CASE WHEN p_nb_patch ? 'reconciled_rollups' THEN EXCLUDED.reconciled_rollups ELSE public.pulse_nb_to_find.reconciled_rollups END,
      budget_targets = CASE WHEN p_nb_patch ? 'budget_targets' THEN EXCLUDED.budget_targets ELSE public.pulse_nb_to_find.budget_targets END,
      ym_budget_targets = CASE WHEN p_nb_patch ? 'ym_budget_targets' THEN EXCLUDED.ym_budget_targets ELSE public.pulse_nb_to_find.ym_budget_targets END,
      updated_at = v_now
    WHERE (
      public.pulse_nb_to_find.salaries_rollups,
      public.pulse_nb_to_find.outgoings_rollups,
      public.pulse_nb_to_find.budget_rollups,
      public.pulse_nb_to_find.reconciled_rollups,
      public.pulse_nb_to_find.budget_targets,
      public.pulse_nb_to_find.ym_budget_targets
    ) IS DISTINCT FROM (
      CASE WHEN p_nb_patch ? 'salaries_rollups' THEN EXCLUDED.salaries_rollups ELSE public.pulse_nb_to_find.salaries_rollups END,
      CASE WHEN p_nb_patch ? 'outgoings_rollups' THEN EXCLUDED.outgoings_rollups ELSE public.pulse_nb_to_find.outgoings_rollups END,
      CASE WHEN p_nb_patch ? 'budget_rollups' THEN EXCLUDED.budget_rollups ELSE public.pulse_nb_to_find.budget_rollups END,
      CASE WHEN p_nb_patch ? 'reconciled_rollups' THEN EXCLUDED.reconciled_rollups ELSE public.pulse_nb_to_find.reconciled_rollups END,
      CASE WHEN p_nb_patch ? 'budget_targets' THEN EXCLUDED.budget_targets ELSE public.pulse_nb_to_find.budget_targets END,
      CASE WHEN p_nb_patch ? 'ym_budget_targets' THEN EXCLUDED.ym_budget_targets ELSE public.pulse_nb_to_find.ym_budget_targets END
    );
  END IF;

  IF COALESCE(array_length(p_stale_series_ids, 1), 0) > 0 THEN
    DELETE FROM public.pulse_metric_series
    WHERE client_id = p_client_id
      AND id = ANY(p_stale_series_ids);
  END IF;

  IF p_series_upserts IS NOT NULL AND jsonb_typeof(p_series_upserts) = 'array' AND jsonb_array_length(p_series_upserts) > 0 THEN
    INSERT INTO public.pulse_metric_series (
      client_id,
      client_name,
      scenario_id,
      statement_scope,
      metric_key,
      product_line_key,
      period_ym,
      row_index,
      line_label,
      numeric_value,
      text_value,
      metadata,
      updated_at
    )
    SELECT
      p_client_id,
      COALESCE(rec.client_name, p_client_name, ''),
      COALESCE(rec.scenario_id, v_scenario),
      rec.statement_scope,
      rec.metric_key,
      COALESCE(rec.product_line_key, ''),
      rec.period_ym,
      rec.row_index,
      COALESCE(rec.line_label, ''),
      rec.numeric_value,
      rec.text_value,
      COALESCE(rec.metadata, '{}'::jsonb),
      v_now
    FROM jsonb_populate_recordset(NULL::public.pulse_metric_series, p_series_upserts) AS rec
    ON CONFLICT (client_id, scenario_id, statement_scope, metric_key, product_line_key, period_ym) DO UPDATE SET
      client_name = EXCLUDED.client_name,
      row_index = EXCLUDED.row_index,
      line_label = EXCLUDED.line_label,
      numeric_value = EXCLUDED.numeric_value,
      text_value = EXCLUDED.text_value,
      metadata = EXCLUDED.metadata,
      updated_at = v_now
    WHERE (
      public.pulse_metric_series.client_name,
      public.pulse_metric_series.row_index,
      public.pulse_metric_series.line_label,
      public.pulse_metric_series.numeric_value,
      public.pulse_metric_series.text_value,
      public.pulse_metric_series.metadata
    ) IS DISTINCT FROM (
      EXCLUDED.client_name,
      EXCLUDED.row_index,
      EXCLUDED.line_label,
      EXCLUDED.numeric_value,
      EXCLUDED.text_value,
      EXCLUDED.metadata
    );
  END IF;

  IF COALESCE(array_length(p_stale_job_rec_ids, 1), 0) > 0 THEN
    DELETE FROM public.pulse_job_period_recognitions
    WHERE client_id = p_client_id
      AND id = ANY(p_stale_job_rec_ids);
  END IF;

  IF p_job_rec_upserts IS NOT NULL AND jsonb_typeof(p_job_rec_upserts) = 'array' AND jsonb_array_length(p_job_rec_upserts) > 0 THEN
    INSERT INTO public.pulse_job_period_recognitions (
      client_id,
      client_name,
      scenario_id,
      job_id,
      period_ym,
      tab_type,
      product_line_key,
      is_retainer,
      recognised_revenue,
      recognised_net_income,
      recognised_direct_cost,
      unweighted_revenue,
      booked_revenue,
      booked_income,
      recharged_amount,
      invoiced_raised,
      invoiced_cash,
      expense_cash,
      output_vat_invoiced,
      input_vat_cost_rec,
      output_vat_cash_in,
      input_vat_cost_paid,
      metadata,
      updated_at
    )
    SELECT
      p_client_id,
      COALESCE(rec.client_name, p_client_name, ''),
      COALESCE(rec.scenario_id, v_scenario),
      rec.job_id,
      rec.period_ym,
      COALESCE(rec.tab_type, 'confirmed'),
      COALESCE(rec.product_line_key, ''),
      COALESCE(rec.is_retainer, FALSE),
      COALESCE(rec.recognised_revenue, 0),
      COALESCE(rec.recognised_net_income, 0),
      COALESCE(rec.recognised_direct_cost, 0),
      COALESCE(rec.unweighted_revenue, 0),
      COALESCE(rec.booked_revenue, 0),
      COALESCE(rec.booked_income, 0),
      COALESCE(rec.recharged_amount, 0),
      COALESCE(rec.invoiced_raised, 0),
      COALESCE(rec.invoiced_cash, 0),
      COALESCE(rec.expense_cash, 0),
      COALESCE(rec.output_vat_invoiced, 0),
      COALESCE(rec.input_vat_cost_rec, 0),
      COALESCE(rec.output_vat_cash_in, 0),
      COALESCE(rec.input_vat_cost_paid, 0),
      COALESCE(rec.metadata, '{}'::jsonb),
      v_now
    FROM jsonb_populate_recordset(NULL::public.pulse_job_period_recognitions, p_job_rec_upserts) AS rec
    ON CONFLICT (client_id, scenario_id, job_id, period_ym) DO UPDATE SET
      client_name = EXCLUDED.client_name,
      tab_type = EXCLUDED.tab_type,
      product_line_key = EXCLUDED.product_line_key,
      is_retainer = EXCLUDED.is_retainer,
      recognised_revenue = EXCLUDED.recognised_revenue,
      recognised_net_income = EXCLUDED.recognised_net_income,
      recognised_direct_cost = EXCLUDED.recognised_direct_cost,
      unweighted_revenue = EXCLUDED.unweighted_revenue,
      booked_revenue = EXCLUDED.booked_revenue,
      booked_income = EXCLUDED.booked_income,
      recharged_amount = EXCLUDED.recharged_amount,
      invoiced_raised = EXCLUDED.invoiced_raised,
      invoiced_cash = EXCLUDED.invoiced_cash,
      expense_cash = EXCLUDED.expense_cash,
      output_vat_invoiced = EXCLUDED.output_vat_invoiced,
      input_vat_cost_rec = EXCLUDED.input_vat_cost_rec,
      output_vat_cash_in = EXCLUDED.output_vat_cash_in,
      input_vat_cost_paid = EXCLUDED.input_vat_cost_paid,
      metadata = EXCLUDED.metadata,
      updated_at = v_now
    WHERE (
      public.pulse_job_period_recognitions.client_name,
      public.pulse_job_period_recognitions.tab_type,
      public.pulse_job_period_recognitions.product_line_key,
      public.pulse_job_period_recognitions.is_retainer,
      public.pulse_job_period_recognitions.recognised_revenue,
      public.pulse_job_period_recognitions.recognised_net_income,
      public.pulse_job_period_recognitions.recognised_direct_cost,
      public.pulse_job_period_recognitions.unweighted_revenue,
      public.pulse_job_period_recognitions.booked_revenue,
      public.pulse_job_period_recognitions.booked_income,
      public.pulse_job_period_recognitions.recharged_amount,
      public.pulse_job_period_recognitions.invoiced_raised,
      public.pulse_job_period_recognitions.invoiced_cash,
      public.pulse_job_period_recognitions.expense_cash,
      public.pulse_job_period_recognitions.output_vat_invoiced,
      public.pulse_job_period_recognitions.input_vat_cost_rec,
      public.pulse_job_period_recognitions.output_vat_cash_in,
      public.pulse_job_period_recognitions.input_vat_cost_paid,
      public.pulse_job_period_recognitions.metadata
    ) IS DISTINCT FROM (
      EXCLUDED.client_name,
      EXCLUDED.tab_type,
      EXCLUDED.product_line_key,
      EXCLUDED.is_retainer,
      EXCLUDED.recognised_revenue,
      EXCLUDED.recognised_net_income,
      EXCLUDED.recognised_direct_cost,
      EXCLUDED.unweighted_revenue,
      EXCLUDED.booked_revenue,
      EXCLUDED.booked_income,
      EXCLUDED.recharged_amount,
      EXCLUDED.invoiced_raised,
      EXCLUDED.invoiced_cash,
      EXCLUDED.expense_cash,
      EXCLUDED.output_vat_invoiced,
      EXCLUDED.input_vat_cost_rec,
      EXCLUDED.output_vat_cash_in,
      EXCLUDED.input_vat_cost_paid,
      EXCLUDED.metadata
    );
  END IF;

  -- Intentionally unconditional so RETURNING always populates v_existing_dirty & v_existing_clean
  IF p_dag_state IS NOT NULL AND jsonb_typeof(p_dag_state) = 'object' THEN
    v_dag_in := jsonb_populate_record(NULL::public.pulse_calc_dag_states, p_dag_state);
    INSERT INTO public.pulse_calc_dag_states (
      client_id,
      client_name,
      scenario_id,
      fy_start_date,
      fy_count,
      reconciled_through_ym,
      pipeline_date_bucket,
      horizon_fy_idx,
      statement_inputs,
      domain_vectors,
      computed_at,
      inputs_dirty_seq,
      calc_clean_seq,
      dirty_marked_at,
      updated_at
    ) VALUES (
      p_client_id,
      COALESCE(v_dag_in.client_name, p_client_name, ''),
      v_scenario,
      COALESCE(v_dag_in.fy_start_date, ''),
      COALESCE(v_dag_in.fy_count, 3),
      COALESCE(v_dag_in.reconciled_through_ym, ''),
      COALESCE(v_dag_in.pipeline_date_bucket, 'STATIC'),
      COALESCE(v_dag_in.horizon_fy_idx, 0),
      COALESCE(v_dag_in.statement_inputs, '{}'::jsonb),
      COALESCE(v_dag_in.domain_vectors, '{}'::jsonb),
      COALESCE(v_dag_in.computed_at, v_now),
      CASE WHEN p_mark_clean THEN v_obs ELSE 0 END,
      CASE WHEN p_mark_clean THEN v_obs ELSE 0 END,
      NULL,
      v_now
    )
    ON CONFLICT (client_id, scenario_id) DO UPDATE SET
      client_name = EXCLUDED.client_name,
      fy_start_date = EXCLUDED.fy_start_date,
      fy_count = EXCLUDED.fy_count,
      reconciled_through_ym = EXCLUDED.reconciled_through_ym,
      pipeline_date_bucket = EXCLUDED.pipeline_date_bucket,
      horizon_fy_idx = EXCLUDED.horizon_fy_idx,
      statement_inputs = EXCLUDED.statement_inputs,
      domain_vectors = EXCLUDED.domain_vectors,
      computed_at = EXCLUDED.computed_at,
      inputs_dirty_seq = CASE
        WHEN p_mark_clean THEN GREATEST(public.pulse_calc_dag_states.inputs_dirty_seq, v_obs)
        ELSE public.pulse_calc_dag_states.inputs_dirty_seq
      END,
      calc_clean_seq = CASE
        WHEN p_mark_clean AND public.pulse_calc_dag_states.inputs_dirty_seq <= GREATEST(v_obs, public.pulse_calc_dag_states.calc_clean_seq)
          THEN GREATEST(public.pulse_calc_dag_states.calc_clean_seq, v_obs, public.pulse_calc_dag_states.inputs_dirty_seq)
        ELSE public.pulse_calc_dag_states.calc_clean_seq
      END,
      dirty_marked_at = CASE
        WHEN p_mark_clean AND public.pulse_calc_dag_states.inputs_dirty_seq <= GREATEST(v_obs, public.pulse_calc_dag_states.calc_clean_seq)
          THEN NULL
        ELSE public.pulse_calc_dag_states.dirty_marked_at
      END,
      updated_at = v_now
    RETURNING inputs_dirty_seq, calc_clean_seq INTO v_existing_dirty, v_existing_clean;
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'superseded_in_db', v_superseded_in_db,
    'dirty_seq', COALESCE(v_existing_dirty, v_obs),
    'clean_seq', COALESCE(v_existing_clean, CASE WHEN p_mark_clean THEN v_obs ELSE 0 END)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.commit_recalc_core_outputs_tx(UUID, TEXT, TEXT, TIMESTAMPTZ, BIGINT, BOOLEAN, JSONB, INTEGER, JSONB, JSONB, JSONB, JSONB, JSONB, JSONB, UUID[], JSONB, UUID[], JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_recalc_core_outputs_tx(UUID, TEXT, TEXT, TIMESTAMPTZ, BIGINT, BOOLEAN, JSONB, INTEGER, JSONB, JSONB, JSONB, JSONB, JSONB, JSONB, UUID[], JSONB, UUID[], JSONB) TO postgres, service_role;

-- ----------------------------------------------------------------------------
-- SECTION 4: Atomic Advisory-Locked JSONB Merge RPC for public.system_config
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.patch_system_config_jsonb_tx(
  p_key TEXT,
  p_top_patch JSONB DEFAULT '{}'::jsonb,
  p_nested_patches JSONB DEFAULT '{}'::jsonb,
  p_nested_deletes JSONB DEFAULT '{}'::jsonb,
  p_preserve_sub_notes BOOLEAN DEFAULT FALSE,
  p_min_numeric_cutoff NUMERIC DEFAULT NULL,
  p_description TEXT DEFAULT NULL,
  p_updated_by TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_key TEXT := NULLIF(BTRIM(p_key), '');
  v_cur JSONB;
  v_desc TEXT;
  v_pruned JSONB;
  v_k TEXT;
  v_v JSONB;
  v_map_key TEXT;
  v_map_entries JSONB;
  v_sub JSONB;
  v_entry_key TEXT;
  v_entry_val JSONB;
  v_del_map TEXT;
  v_del_keys JSONB;
  v_del_key TEXT;
BEGIN
  IF v_key IS NULL THEN
    RAISE EXCEPTION 'p_key is required';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('system_config:' || v_key));

  SELECT value, description
    INTO v_cur, v_desc
  FROM public.system_config
  WHERE key = v_key
  FOR UPDATE;

  IF v_cur IS NULL OR jsonb_typeof(v_cur) <> 'object' THEN
    v_cur := '{}'::jsonb;
  END IF;

  IF p_min_numeric_cutoff IS NOT NULL THEN
    v_pruned := '{}'::jsonb;
    FOR v_k, v_v IN SELECT key, value FROM jsonb_each(v_cur) LOOP
      IF v_k IN ('__proto__', 'constructor', 'prototype') THEN
        CONTINUE;
      END IF;
      IF jsonb_typeof(v_v) = 'number' AND (v_v::text)::numeric >= p_min_numeric_cutoff THEN
        v_pruned := jsonb_set(v_pruned, ARRAY[v_k], v_v, TRUE);
      END IF;
    END LOOP;
    v_cur := v_pruned;
  END IF;

  IF p_top_patch IS NOT NULL AND jsonb_typeof(p_top_patch) = 'object' THEN
    FOR v_k, v_v IN SELECT key, value FROM jsonb_each(p_top_patch) LOOP
      IF v_k IN ('__proto__', 'constructor', 'prototype') THEN
        CONTINUE;
      END IF;
      v_cur := jsonb_set(v_cur, ARRAY[v_k], v_v, TRUE);
    END LOOP;
  END IF;

  IF p_nested_patches IS NOT NULL AND jsonb_typeof(p_nested_patches) = 'object' THEN
    FOR v_map_key, v_map_entries IN SELECT key, value FROM jsonb_each(p_nested_patches) LOOP
      IF v_map_key IN ('__proto__', 'constructor', 'prototype') OR jsonb_typeof(v_map_entries) <> 'object' THEN
        CONTINUE;
      END IF;
      v_sub := CASE WHEN jsonb_typeof(v_cur -> v_map_key) = 'object' THEN v_cur -> v_map_key ELSE '{}'::jsonb END;
      FOR v_entry_key, v_entry_val IN SELECT key, value FROM jsonb_each(v_map_entries) LOOP
        IF v_entry_key IN ('__proto__', 'constructor', 'prototype') THEN
          CONTINUE;
        END IF;
        IF p_preserve_sub_notes
          AND jsonb_typeof(v_sub -> v_entry_key) = 'object'
          AND jsonb_typeof(v_entry_val) = 'object'
          AND jsonb_typeof((v_sub -> v_entry_key) -> 'notes') = 'object'
        THEN
          v_entry_val := jsonb_set(
            v_entry_val,
            '{notes}',
            ((v_sub -> v_entry_key) -> 'notes') ||
              COALESCE(
                CASE WHEN jsonb_typeof(v_entry_val -> 'notes') = 'object' THEN v_entry_val -> 'notes' ELSE '{}'::jsonb END,
                '{}'::jsonb
              ),
            TRUE
          );
        END IF;
        v_sub := jsonb_set(v_sub, ARRAY[v_entry_key], v_entry_val, TRUE);
      END LOOP;
      v_cur := jsonb_set(v_cur, ARRAY[v_map_key], v_sub, TRUE);
    END LOOP;
  END IF;

  IF p_nested_deletes IS NOT NULL AND jsonb_typeof(p_nested_deletes) = 'object' THEN
    FOR v_del_map, v_del_keys IN SELECT key, value FROM jsonb_each(p_nested_deletes) LOOP
      IF jsonb_typeof(v_del_keys) <> 'array' THEN
        CONTINUE;
      END IF;
      IF v_del_map = '' THEN
        FOR v_del_key IN SELECT jsonb_array_elements_text(v_del_keys) LOOP
          v_cur := v_cur - v_del_key;
        END LOOP;
      ELSIF jsonb_typeof(v_cur -> v_del_map) = 'object' THEN
        v_sub := v_cur -> v_del_map;
        FOR v_del_key IN SELECT jsonb_array_elements_text(v_del_keys) LOOP
          v_sub := v_sub - v_del_key;
        END LOOP;
        v_cur := jsonb_set(v_cur, ARRAY[v_del_map], v_sub, TRUE);
      END IF;
    END LOOP;
  END IF;

  INSERT INTO public.system_config (key, value, description, updated_by, updated_at)
  VALUES (v_key, v_cur, COALESCE(p_description, v_desc), p_updated_by, NOW())
  ON CONFLICT (key) DO UPDATE SET
    value = EXCLUDED.value,
    description = COALESCE(EXCLUDED.description, public.system_config.description),
    updated_by = COALESCE(EXCLUDED.updated_by, public.system_config.updated_by),
    updated_at = NOW();

  RETURN jsonb_build_object(
    'ok', TRUE,
    'key', v_key,
    'value', v_cur
  );
END;
$$;

REVOKE ALL ON FUNCTION public.patch_system_config_jsonb_tx(TEXT, JSONB, JSONB, JSONB, BOOLEAN, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.patch_system_config_jsonb_tx(TEXT, JSONB, JSONB, JSONB, BOOLEAN, NUMERIC, TEXT, TEXT) TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
