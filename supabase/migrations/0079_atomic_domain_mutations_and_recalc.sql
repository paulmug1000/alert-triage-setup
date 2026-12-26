-- ============================================================================
-- Migration 0079: Atomic Domain Mutations & Tenant Rename RPCs
-- ============================================================================
-- Provides transactional PostgreSQL RPCs guarded by per-client advisory locks
-- so multi-step replaces and tenant renames commit atomically without leaving
-- half-written state on transient errors:
--   1. public.replace_payment_tranches_tx
--   2. public.replace_job_recognition_schedules_tx
--   3. public.rename_tenant_client_core_tx
--
-- Security invariants (`AGENTS.md` Rule 15):
--   - SECURITY DEFINER with pinned `search_path = public, pg_temp`
--   - Revoked from PUBLIC, anon, authenticated; granted to postgres, service_role
-- ============================================================================

-- 1. Atomic payment tranche schedule replacement
CREATE OR REPLACE FUNCTION public.replace_payment_tranches_tx(
  p_client_id UUID,
  p_domain TEXT,
  p_fk_col TEXT,
  p_parent_id UUID,
  p_rows JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted INTEGER := 0;
  v_inserted INTEGER := 0;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;
  IF p_parent_id IS NULL THEN
    RAISE EXCEPTION 'p_parent_id is required';
  END IF;
  IF p_domain IS NULL OR p_domain NOT IN ('ar_invoice', 'ap_job_expense', 'ap_contractor_entry') THEN
    RAISE EXCEPTION 'p_domain is invalid: %', COALESCE(p_domain, 'NULL');
  END IF;
  IF p_fk_col IS NULL OR p_fk_col NOT IN ('job_invoice_id', 'job_expense_id', 'contractor_entry_id') THEN
    RAISE EXCEPTION 'p_fk_col is invalid: %', COALESCE(p_fk_col, 'NULL');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext(p_client_id::text || ':tranches:' || p_domain || ':' || p_parent_id::text)
  );

  IF p_fk_col = 'job_invoice_id' THEN
    DELETE FROM public.pulse_payment_tranches
    WHERE client_id = p_client_id
      AND domain = p_domain
      AND job_invoice_id = p_parent_id;
  ELSIF p_fk_col = 'job_expense_id' THEN
    DELETE FROM public.pulse_payment_tranches
    WHERE client_id = p_client_id
      AND domain = p_domain
      AND job_expense_id = p_parent_id;
  ELSE
    DELETE FROM public.pulse_payment_tranches
    WHERE client_id = p_client_id
      AND domain = p_domain
      AND contractor_entry_id = p_parent_id;
  END IF;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  IF p_rows IS NOT NULL
     AND jsonb_typeof(p_rows) = 'array'
     AND jsonb_array_length(p_rows) > 0 THEN
    INSERT INTO public.pulse_payment_tranches (
      client_id,
      client_name,
      domain,
      job_invoice_id,
      job_expense_id,
      contractor_entry_id,
      accounting_invoice_id,
      accounting_direct_cost_id,
      external_payment_id,
      tranche_index,
      tranche_kind,
      amount_net,
      amount_vat,
      amount_gross,
      of_which_recharged,
      expected_or_paid_date,
      override_payment_date,
      status,
      notes,
      created_by
    )
    SELECT
      p_client_id,
      COALESCE(rec.client_name, ''),
      p_domain,
      rec.job_invoice_id,
      rec.job_expense_id,
      rec.contractor_entry_id,
      rec.accounting_invoice_id,
      rec.accounting_direct_cost_id,
      COALESCE(rec.external_payment_id, ''),
      COALESCE(rec.tranche_index, 0),
      COALESCE(rec.tranche_kind, 'scheduled_instalment'),
      COALESCE(rec.amount_net, 0),
      COALESCE(rec.amount_vat, 0),
      COALESCE(rec.amount_gross, 0),
      COALESCE(rec.of_which_recharged, 0),
      COALESCE(rec.expected_or_paid_date, ''),
      COALESCE(rec.override_payment_date, ''),
      COALESCE(rec.status, 'scheduled'),
      COALESCE(rec.notes, ''),
      COALESCE(rec.created_by, '')
    FROM jsonb_populate_recordset(NULL::public.pulse_payment_tranches, p_rows) AS rec;
    GET DIAGNOSTICS v_inserted = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object('deleted', v_deleted, 'inserted', v_inserted);
END;
$$;

REVOKE ALL ON FUNCTION public.replace_payment_tranches_tx(UUID, TEXT, TEXT, UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_payment_tranches_tx(UUID, TEXT, TEXT, UUID, JSONB) TO postgres, service_role;

-- 2. Atomic job recognition schedule replacement + job metadata patch
CREATE OR REPLACE FUNCTION public.replace_job_recognition_schedules_tx(
  p_client_id UUID,
  p_job_id UUID,
  p_rows JSONB DEFAULT '[]'::jsonb,
  p_job_patch JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted INTEGER := 0;
  v_inserted INTEGER := 0;
  v_job_updated INTEGER := 0;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;
  IF p_job_id IS NULL THEN
    RAISE EXCEPTION 'p_job_id is required';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext(p_client_id::text || ':rec_sched:' || p_job_id::text)
  );

  DELETE FROM public.pulse_job_recognition_schedules
  WHERE client_id = p_client_id
    AND job_id = p_job_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  IF p_rows IS NOT NULL
     AND jsonb_typeof(p_rows) = 'array'
     AND jsonb_array_length(p_rows) > 0 THEN
    INSERT INTO public.pulse_job_recognition_schedules (
      client_id,
      client_name,
      job_id,
      period_ym,
      revenue_mode,
      revenue_amount,
      milestone_pct,
      milestone_label,
      direct_cost_mode,
      direct_cost_amount,
      locked_at,
      locked_by,
      notes
    )
    SELECT
      p_client_id,
      COALESCE(rec.client_name, ''),
      p_job_id,
      rec.period_ym,
      COALESCE(rec.revenue_mode, 'auto'),
      COALESCE(rec.revenue_amount, 0),
      COALESCE(rec.milestone_pct, 0),
      COALESCE(rec.milestone_label, ''),
      COALESCE(rec.direct_cost_mode, 'follow_revenue'),
      COALESCE(rec.direct_cost_amount, 0),
      rec.locked_at,
      COALESCE(rec.locked_by, ''),
      COALESCE(rec.notes, '')
    FROM jsonb_populate_recordset(NULL::public.pulse_job_recognition_schedules, p_rows) AS rec;
    GET DIAGNOSTICS v_inserted = ROW_COUNT;
  END IF;

  IF p_job_patch IS NOT NULL AND jsonb_typeof(p_job_patch) = 'object' THEN
    UPDATE public.pulse_jobs
    SET
      uneven_split = CASE
        WHEN p_job_patch ? 'uneven_split' THEN p_job_patch->>'uneven_split'
        ELSE uneven_split
      END,
      recognition_mode = CASE
        WHEN p_job_patch ? 'recognition_mode' THEN p_job_patch->>'recognition_mode'
        ELSE recognition_mode
      END,
      direct_cost_phasing_mode = CASE
        WHEN p_job_patch ? 'direct_cost_phasing_mode' THEN p_job_patch->>'direct_cost_phasing_mode'
        ELSE direct_cost_phasing_mode
      END,
      extra_fields = CASE
        WHEN p_job_patch ? 'extra_fields' THEN p_job_patch->'extra_fields'
        ELSE extra_fields
      END,
      updated_at = NOW()
    WHERE client_id = p_client_id
      AND id = p_job_id;
    GET DIAGNOSTICS v_job_updated = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object('deleted', v_deleted, 'inserted', v_inserted, 'job_updated', v_job_updated);
END;
$$;

REVOKE ALL ON FUNCTION public.replace_job_recognition_schedules_tx(UUID, UUID, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_job_recognition_schedules_tx(UUID, UUID, JSONB, JSONB) TO postgres, service_role;

-- 3. Atomic core tenant rename across client-keyed tables
CREATE OR REPLACE FUNCTION public.rename_tenant_client_core_tx(
  p_client_id UUID,
  p_old_name TEXT,
  p_new_name TEXT,
  p_old_norm_key TEXT,
  p_new_norm_key TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_updated_tables TEXT[] := ARRAY[]::TEXT[];
  v_table TEXT;
  v_sql TEXT;
  v_cnt BIGINT;
  v_core_id_tables TEXT[] := ARRAY[
    'sync_schedules',
    'master_sync_configs',
    'pulse_financial_configs',
    'pulse_tax_bills',
    'pulse_tax_pot_transfers',
    'pulse_cash_bank_balances',
    'pulse_cash_adjustments',
    'pulse_cash_adjustment_items',
    'pulse_outgoing_items',
    'pulse_contractor_entries',
    'pulse_employees',
    'pulse_employee_terms',
    'pulse_employee_adjustments',
    'pulse_employee_bonuses',
    'pulse_budget_items',
    'pulse_nb_to_find',
    'pulse_jobs',
    'pulse_job_invoices',
    'pulse_job_expenses',
    'pulse_job_recognition_schedules',
    'pulse_retainer_series',
    'pulse_retainer_periods',
    'pulse_payment_tranches',
    'pulse_direct_cost_allocations',
    'pulse_job_commissions',
    'pulse_job_commission_instalments',
    'pulse_commission_payee_aliases',
    'pulse_director_dividend_schedules',
    'pulse_director_dividend_items',
    'pulse_pipeline_snapshots',
    'pulse_pipeline_snapshot_items',
    'pulse_ye_journal_treatments',
    'pulse_crm_overrides',
    'pulse_ignored_accounting_items',
    'pulse_financial_statements',
    'pulse_metric_series',
    'pulse_job_period_recognitions',
    'pulse_job_monthly_rollups',
    'pulse_vat_schedules',
    'pulse_cashflow_lines',
    'pulse_year0_lines',
    'pulse_calc_dag_states',
    'pulse_discrepancies',
    'pulse_alerts',
    'pulse_bank_recon_rules',
    'pulse_bank_recon_item_splits',
    'pulse_notes',
    'accounting_invoices',
    'accounting_direct_costs',
    'accounting_pl_lines',
    'crm_deals_raw',
    'time_entries_raw',
    'bank_recon_periods',
    'bank_recon_items',
    'bank_recon_learning_map',
    'activity_logs',
    'ai_usage_logs'
  ];
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;
  IF NULLIF(BTRIM(p_new_name), '') IS NULL OR NULLIF(BTRIM(p_new_norm_key), '') IS NULL THEN
    RAISE EXCEPTION 'p_new_name and p_new_norm_key are required';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('tenant_rename:' || p_client_id::text));

  IF EXISTS (
    SELECT 1 FROM public.clients
    WHERE id <> p_client_id
      AND (LOWER(client_name) = LOWER(p_new_name) OR normalized_key = p_new_norm_key)
  ) THEN
    RAISE EXCEPTION 'Target client name or normalized key already exists';
  END IF;

  UPDATE public.clients
  SET client_name = p_new_name,
      normalized_key = p_new_norm_key,
      updated_at = NOW()
  WHERE id = p_client_id;
  v_updated_tables := array_append(v_updated_tables, 'clients');

  IF to_regclass('public.client_setup_state') IS NOT NULL THEN
    UPDATE public.client_setup_state
    SET client_name = p_new_name,
        normalized_key = p_new_norm_key,
        updated_at = NOW()
    WHERE client_id = p_client_id;
    GET DIAGNOSTICS v_cnt = ROW_COUNT;
    IF v_cnt > 0 THEN
      v_updated_tables := array_append(v_updated_tables, 'client_setup_state');
    END IF;
  END IF;

  IF to_regclass('public.tenant_key_info') IS NOT NULL THEN
    UPDATE public.tenant_key_info
    SET client_name = p_new_name,
        normalized_key = p_new_norm_key,
        updated_at = NOW()
    WHERE client_id = p_client_id;
    GET DIAGNOSTICS v_cnt = ROW_COUNT;
    IF v_cnt > 0 THEN
      v_updated_tables := array_append(v_updated_tables, 'tenant_key_info');
    END IF;
  END IF;

  FOREACH v_table IN ARRAY v_core_id_tables LOOP
    IF to_regclass('public.' || v_table) IS NULL THEN
      CONTINUE;
    END IF;
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = v_table AND column_name = 'client_id'
    ) AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = v_table AND column_name = 'client_name'
    ) THEN
      v_sql := format(
        'UPDATE public.%I SET client_name = $1 WHERE client_id = $2 AND client_name IS DISTINCT FROM $1',
        v_table
      );
      EXECUTE v_sql USING p_new_name, p_client_id;
      GET DIAGNOSTICS v_cnt = ROW_COUNT;
      IF v_cnt > 0 THEN
        v_updated_tables := array_append(v_updated_tables, v_table);
      END IF;
    ELSIF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = v_table AND column_name = 'client_name'
    ) THEN
      v_sql := format(
        'UPDATE public.%I SET client_name = $1 WHERE client_name = $2',
        v_table
      );
      EXECUTE v_sql USING p_new_name, p_old_name;
      GET DIAGNOSTICS v_cnt = ROW_COUNT;
      IF v_cnt > 0 THEN
        v_updated_tables := array_append(v_updated_tables, v_table);
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'client_id', p_client_id,
    'old_name', p_old_name,
    'new_name', p_new_name,
    'updated_tables', to_jsonb(v_updated_tables)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rename_tenant_client_core_tx(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rename_tenant_client_core_tx(UUID, TEXT, TEXT, TEXT, TEXT) TO postgres, service_role;
