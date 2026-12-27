-- ============================================================================
-- Migration 0081: Atomic Multi-Table Mutation RPCs & Durable DAG Sequences
-- ============================================================================
-- Eliminates partial-write / half-committed multi-table states across domain
-- mutations and adds durable PostgreSQL dirty/clean sequence tracking on
-- `public.pulse_calc_dag_states` so dirty state survives Redis eviction/TTL.
--
-- Schema additions:
--   - public.pulse_calc_dag_states.inputs_dirty_seq BIGINT NOT NULL DEFAULT 0
--   - public.pulse_calc_dag_states.calc_clean_seq   BIGINT NOT NULL DEFAULT 0
--   - public.pulse_calc_dag_states.dirty_marked_at  TIMESTAMPTZ
--
-- Transactional RPCs:
--   1. public.bump_client_calc_dirty_seq_tx
--   2. public.mark_client_calc_clean_seq_tx
--   3. public.replace_payment_tranches_and_parent_tx
--   4. public.save_job_with_children_tx
--   5. public.allocate_supplier_bill_tx
--   6. public.save_cash_adjustment_schedule_tx
--   7. public.compile_client_cash_cells_tx
--   8. public.apply_tax_bill_and_cash_sync_tx
--   9. public.commit_recalc_core_outputs_tx
--
-- Security invariants (`AGENTS.md` Rule 15):
--   - Every function is SECURITY DEFINER with pinned `search_path = public, pg_temp`
--   - Per-client / per-entity `pg_advisory_xact_lock` serializes concurrent writers
--   - Revoked from PUBLIC, anon, authenticated; granted to postgres, service_role
-- ============================================================================

-- 0. Durable DAG dirty/clean sequence columns on public.pulse_calc_dag_states
ALTER TABLE public.pulse_calc_dag_states
  ADD COLUMN IF NOT EXISTS inputs_dirty_seq BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS calc_clean_seq BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS dirty_marked_at TIMESTAMPTZ;

-- 1. Atomically bump durable dirty sequence on an existing DAG state row
CREATE OR REPLACE FUNCTION public.bump_client_calc_dirty_seq_tx(
  p_client_id UUID,
  p_scenario_id TEXT DEFAULT 'base'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_scenario TEXT := COALESCE(NULLIF(BTRIM(p_scenario_id), ''), 'base');
  v_dirty BIGINT;
  v_clean BIGINT;
  v_found BOOLEAN := FALSE;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('dag_seq:' || p_client_id::text || ':' || v_scenario)
  );

  UPDATE public.pulse_calc_dag_states
  SET
    inputs_dirty_seq = GREATEST(inputs_dirty_seq, calc_clean_seq) + 1,
    dirty_marked_at = COALESCE(dirty_marked_at, NOW()),
    updated_at = NOW()
  WHERE client_id = p_client_id
    AND scenario_id = v_scenario
  RETURNING inputs_dirty_seq, calc_clean_seq INTO v_dirty, v_clean;

  v_found := FOUND;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'row_exists', v_found,
    'dirty_seq', COALESCE(v_dirty, 1),
    'clean_seq', COALESCE(v_clean, 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.bump_client_calc_dirty_seq_tx(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bump_client_calc_dirty_seq_tx(UUID, TEXT) TO postgres, service_role;

-- 2. Atomically advance durable clean sequence when not superseded by newer writes
CREATE OR REPLACE FUNCTION public.mark_client_calc_clean_seq_tx(
  p_client_id UUID,
  p_observed_dirty_seq BIGINT,
  p_scenario_id TEXT DEFAULT 'base'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_scenario TEXT := COALESCE(NULLIF(BTRIM(p_scenario_id), ''), 'base');
  v_obs BIGINT := COALESCE(p_observed_dirty_seq, 0);
  v_cur_dirty BIGINT;
  v_cur_clean BIGINT;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('dag_seq:' || p_client_id::text || ':' || v_scenario)
  );

  SELECT inputs_dirty_seq, calc_clean_seq
    INTO v_cur_dirty, v_cur_clean
  FROM public.pulse_calc_dag_states
  WHERE client_id = p_client_id
    AND scenario_id = v_scenario
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'row_exists', FALSE,
      'superseded', FALSE,
      'dirty_seq', v_obs,
      'clean_seq', v_obs
    );
  END IF;

  IF v_cur_dirty > GREATEST(v_obs, v_cur_clean) THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'row_exists', TRUE,
      'superseded', TRUE,
      'dirty_seq', v_cur_dirty,
      'clean_seq', v_cur_clean
    );
  END IF;

  UPDATE public.pulse_calc_dag_states
  SET
    calc_clean_seq = GREATEST(calc_clean_seq, v_obs, inputs_dirty_seq),
    inputs_dirty_seq = GREATEST(inputs_dirty_seq, v_obs),
    dirty_marked_at = NULL,
    updated_at = NOW()
  WHERE client_id = p_client_id
    AND scenario_id = v_scenario
  RETURNING inputs_dirty_seq, calc_clean_seq INTO v_cur_dirty, v_cur_clean;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'row_exists', TRUE,
    'superseded', FALSE,
    'dirty_seq', v_cur_dirty,
    'clean_seq', v_cur_clean
  );
END;
$$;

REVOKE ALL ON FUNCTION public.mark_client_calc_clean_seq_tx(UUID, BIGINT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_client_calc_clean_seq_tx(UUID, BIGINT, TEXT) TO postgres, service_role;

-- 3. Atomic payment tranche schedule replacement + parent row timing patch
CREATE OR REPLACE FUNCTION public.replace_payment_tranches_and_parent_tx(
  p_client_id UUID,
  p_domain TEXT,
  p_fk_col TEXT,
  p_parent_id UUID,
  p_rows JSONB DEFAULT '[]'::jsonb,
  p_expected_parent_net NUMERIC DEFAULT NULL,
  p_enforce_sum BOOLEAN DEFAULT FALSE,
  p_parent_patch JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted INTEGER := 0;
  v_inserted INTEGER := 0;
  v_parent_updated INTEGER := 0;
  v_sum_net NUMERIC := 0;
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

  IF p_enforce_sum
     AND p_expected_parent_net IS NOT NULL
     AND p_rows IS NOT NULL
     AND jsonb_typeof(p_rows) = 'array'
     AND jsonb_array_length(p_rows) > 0 THEN
    SELECT COALESCE(SUM(COALESCE((elem->>'amount_net')::numeric, 0)), 0)
      INTO v_sum_net
    FROM jsonb_array_elements(p_rows) AS elem;
    IF ABS(v_sum_net - p_expected_parent_net) > 0.05 THEN
      RAISE EXCEPTION 'Payment tranche net sum (%) does not match expected parent net (%)', v_sum_net, p_expected_parent_net;
    END IF;
  END IF;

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

  IF p_parent_patch IS NOT NULL AND jsonb_typeof(p_parent_patch) = 'object' THEN
    IF p_domain = 'ar_invoice' THEN
      UPDATE public.pulse_job_invoices
      SET
        days_to_pay = CASE WHEN p_parent_patch ? 'days_to_pay' THEN (p_parent_patch->>'days_to_pay')::integer ELSE days_to_pay END,
        raw_cells = CASE WHEN p_parent_patch ? 'raw_cells' THEN p_parent_patch->'raw_cells' ELSE raw_cells END,
        updated_at = NOW()
      WHERE client_id = p_client_id
        AND id = p_parent_id;
      GET DIAGNOSTICS v_parent_updated = ROW_COUNT;
    ELSIF p_domain = 'ap_job_expense' THEN
      UPDATE public.pulse_job_expenses
      SET
        days_to_pay = CASE WHEN p_parent_patch ? 'days_to_pay' THEN (p_parent_patch->>'days_to_pay')::integer ELSE days_to_pay END,
        raw_cells = CASE WHEN p_parent_patch ? 'raw_cells' THEN p_parent_patch->'raw_cells' ELSE raw_cells END,
        updated_at = NOW()
      WHERE client_id = p_client_id
        AND id = p_parent_id;
      GET DIAGNOSTICS v_parent_updated = ROW_COUNT;
    ELSE
      UPDATE public.pulse_contractor_entries
      SET
        payment_date = CASE WHEN p_parent_patch ? 'payment_date' THEN COALESCE(p_parent_patch->>'payment_date', '') ELSE payment_date END,
        raw_block = CASE WHEN p_parent_patch ? 'raw_block' THEN COALESCE(p_parent_patch->>'raw_block', '') ELSE raw_block END,
        updated_at = NOW()
      WHERE client_id = p_client_id
        AND id = p_parent_id;
      GET DIAGNOSTICS v_parent_updated = ROW_COUNT;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'deleted', v_deleted,
    'inserted', v_inserted,
    'parent_updated', v_parent_updated
  );
END;
$$;

REVOKE ALL ON FUNCTION public.replace_payment_tranches_and_parent_tx(UUID, TEXT, TEXT, UUID, JSONB, NUMERIC, BOOLEAN, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_payment_tranches_and_parent_tx(UUID, TEXT, TEXT, UUID, JSONB, NUMERIC, BOOLEAN, JSONB) TO postgres, service_role;

-- 4. Atomic job + invoice/expense child slot mutation
CREATE OR REPLACE FUNCTION public.save_job_with_children_tx(
  p_client_id UUID,
  p_is_insert BOOLEAN,
  p_job_id UUID,
  p_job_row JSONB,
  p_inv_delete_ids UUID[] DEFAULT ARRAY[]::UUID[],
  p_inv_updates JSONB DEFAULT '[]'::jsonb,
  p_inv_inserts JSONB DEFAULT '[]'::jsonb,
  p_exp_delete_ids UUID[] DEFAULT ARRAY[]::UUID[],
  p_exp_updates JSONB DEFAULT '[]'::jsonb,
  p_exp_inserts JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_job_rec public.pulse_jobs;
  v_job_in public.pulse_jobs;
  v_job_json JSONB;
  v_invs JSONB := '[]'::jsonb;
  v_exps JSONB := '[]'::jsonb;
  v_elem JSONB;
  v_payload JSONB;
  v_child_id UUID;
  v_inv_rec public.pulse_job_invoices;
  v_exp_rec public.pulse_job_expenses;
  v_inv_in public.pulse_job_invoices;
  v_exp_in public.pulse_job_expenses;
BEGIN
  IF p_client_id IS NULL OR p_job_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id and p_job_id are required';
  END IF;
  IF p_job_row IS NULL OR jsonb_typeof(p_job_row) <> 'object' THEN
    RAISE EXCEPTION 'p_job_row must be a JSON object';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext(p_client_id::text || ':job_save:' || p_job_id::text)
  );

  v_job_in := jsonb_populate_record(NULL::public.pulse_jobs, p_job_row);

  IF p_is_insert THEN
    INSERT INTO public.pulse_jobs (
      id,
      client_id,
      client_name,
      tab_type,
      retainer_series_id,
      retainer_period_ym,
      sort_order,
      sheet_row_num,
      sheet_child_row_count,
      customer_name,
      job_name,
      project_code,
      lead_owner,
      date_confirmed,
      lead_source,
      uneven_split,
      recognition_mode,
      direct_cost_phasing_mode,
      revenue,
      direct_costs,
      recharged_expenses,
      vat_applicable,
      job_type,
      product_line,
      start_date,
      end_date,
      no_end_date,
      likelihood_pct,
      copied_to_confirmed,
      is_job_costing,
      jc_start_date,
      jc_end_date,
      jc_fixed_variable,
      jc_job_revenue,
      jc_likelihood_input,
      jc_contractor_costs,
      jc_external_costs,
      jc_prop_succ_fee_pct,
      jc_prop_succ_fee_rec,
      jc_inv_no,
      raw_scalars,
      custom_formulas,
      field_formulas,
      semantic_formulas,
      extra_fields,
      cell_notes,
      field_notes,
      updated_at
    ) VALUES (
      COALESCE(v_job_in.id, p_job_id),
      p_client_id,
      COALESCE(v_job_in.client_name, ''),
      COALESCE(v_job_in.tab_type, 'confirmed'),
      v_job_in.retainer_series_id,
      COALESCE(v_job_in.retainer_period_ym, ''),
      COALESCE(v_job_in.sort_order, 0),
      v_job_in.sheet_row_num,
      COALESCE(v_job_in.sheet_child_row_count, 0),
      COALESCE(v_job_in.customer_name, ''),
      COALESCE(v_job_in.job_name, ''),
      COALESCE(v_job_in.project_code, ''),
      COALESCE(v_job_in.lead_owner, ''),
      COALESCE(v_job_in.date_confirmed, ''),
      COALESCE(v_job_in.lead_source, ''),
      COALESCE(v_job_in.uneven_split, ''),
      COALESCE(v_job_in.recognition_mode, 'auto'),
      COALESCE(v_job_in.direct_cost_phasing_mode, 'follow_revenue'),
      COALESCE(v_job_in.revenue, 0),
      COALESCE(v_job_in.direct_costs, 0),
      COALESCE(v_job_in.recharged_expenses, 0),
      COALESCE(v_job_in.vat_applicable, ''),
      COALESCE(v_job_in.job_type, ''),
      COALESCE(v_job_in.product_line, ''),
      COALESCE(v_job_in.start_date, ''),
      COALESCE(v_job_in.end_date, ''),
      COALESCE(v_job_in.no_end_date, FALSE),
      v_job_in.likelihood_pct,
      COALESCE(v_job_in.copied_to_confirmed, ''),
      COALESCE(v_job_in.is_job_costing, FALSE),
      COALESCE(v_job_in.jc_start_date, ''),
      COALESCE(v_job_in.jc_end_date, ''),
      COALESCE(v_job_in.jc_fixed_variable, ''),
      v_job_in.jc_job_revenue,
      v_job_in.jc_likelihood_input,
      v_job_in.jc_contractor_costs,
      v_job_in.jc_external_costs,
      v_job_in.jc_prop_succ_fee_pct,
      COALESCE(v_job_in.jc_prop_succ_fee_rec, ''),
      COALESCE(v_job_in.jc_inv_no, ''),
      COALESCE(v_job_in.raw_scalars, '{}'::jsonb),
      COALESCE(v_job_in.custom_formulas, '{}'::jsonb),
      COALESCE(v_job_in.field_formulas, '{}'::jsonb),
      COALESCE(v_job_in.semantic_formulas, '{}'::jsonb),
      COALESCE(v_job_in.extra_fields, '{}'::jsonb),
      COALESCE(v_job_in.cell_notes, '{}'::jsonb),
      COALESCE(v_job_in.field_notes, '{}'::jsonb),
      NOW()
    )
    RETURNING * INTO v_job_rec;
  ELSE
    UPDATE public.pulse_jobs
    SET
      sheet_child_row_count = COALESCE(v_job_in.sheet_child_row_count, sheet_child_row_count),
      customer_name = COALESCE(v_job_in.customer_name, ''),
      job_name = COALESCE(v_job_in.job_name, ''),
      project_code = COALESCE(v_job_in.project_code, ''),
      lead_owner = COALESCE(v_job_in.lead_owner, ''),
      date_confirmed = COALESCE(v_job_in.date_confirmed, ''),
      lead_source = COALESCE(v_job_in.lead_source, ''),
      uneven_split = COALESCE(v_job_in.uneven_split, ''),
      recognition_mode = CASE WHEN p_job_row ? 'recognition_mode' THEN COALESCE(v_job_in.recognition_mode, 'auto') ELSE recognition_mode END,
      direct_cost_phasing_mode = CASE WHEN p_job_row ? 'direct_cost_phasing_mode' THEN COALESCE(v_job_in.direct_cost_phasing_mode, 'follow_revenue') ELSE direct_cost_phasing_mode END,
      revenue = COALESCE(v_job_in.revenue, 0),
      direct_costs = COALESCE(v_job_in.direct_costs, 0),
      recharged_expenses = COALESCE(v_job_in.recharged_expenses, 0),
      vat_applicable = COALESCE(v_job_in.vat_applicable, ''),
      job_type = COALESCE(v_job_in.job_type, ''),
      product_line = COALESCE(v_job_in.product_line, ''),
      start_date = COALESCE(v_job_in.start_date, ''),
      end_date = COALESCE(v_job_in.end_date, ''),
      no_end_date = COALESCE(v_job_in.no_end_date, FALSE),
      likelihood_pct = v_job_in.likelihood_pct,
      copied_to_confirmed = COALESCE(v_job_in.copied_to_confirmed, ''),
      is_job_costing = COALESCE(v_job_in.is_job_costing, FALSE),
      jc_start_date = COALESCE(v_job_in.jc_start_date, ''),
      jc_end_date = COALESCE(v_job_in.jc_end_date, ''),
      jc_fixed_variable = COALESCE(v_job_in.jc_fixed_variable, ''),
      jc_job_revenue = v_job_in.jc_job_revenue,
      jc_likelihood_input = v_job_in.jc_likelihood_input,
      jc_contractor_costs = v_job_in.jc_contractor_costs,
      jc_external_costs = v_job_in.jc_external_costs,
      jc_prop_succ_fee_pct = v_job_in.jc_prop_succ_fee_pct,
      jc_prop_succ_fee_rec = COALESCE(v_job_in.jc_prop_succ_fee_rec, ''),
      jc_inv_no = COALESCE(v_job_in.jc_inv_no, ''),
      raw_scalars = COALESCE(v_job_in.raw_scalars, '{}'::jsonb),
      custom_formulas = COALESCE(v_job_in.custom_formulas, '{}'::jsonb),
      field_formulas = COALESCE(v_job_in.field_formulas, '{}'::jsonb),
      semantic_formulas = COALESCE(v_job_in.semantic_formulas, '{}'::jsonb),
      extra_fields = COALESCE(v_job_in.extra_fields, '{}'::jsonb),
      cell_notes = COALESCE(v_job_in.cell_notes, '{}'::jsonb),
      field_notes = COALESCE(v_job_in.field_notes, '{}'::jsonb),
      updated_at = NOW()
    WHERE client_id = p_client_id
      AND id = p_job_id
    RETURNING * INTO v_job_rec;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Target job % not found for client %', p_job_id, p_client_id;
    END IF;
  END IF;

  v_job_json := to_jsonb(v_job_rec);

  -- Invoices: delete, update, insert
  IF COALESCE(array_length(p_inv_delete_ids, 1), 0) > 0 THEN
    DELETE FROM public.pulse_job_invoices
    WHERE client_id = p_client_id
      AND id = ANY(p_inv_delete_ids);
  END IF;

  IF p_inv_updates IS NOT NULL AND jsonb_typeof(p_inv_updates) = 'array' THEN
    FOR v_elem IN SELECT value FROM jsonb_array_elements(p_inv_updates) LOOP
      v_child_id := (v_elem->>'id')::uuid;
      v_payload := COALESCE(v_elem->'payload', '{}'::jsonb);
      v_inv_in := jsonb_populate_record(NULL::public.pulse_job_invoices, v_payload);

      UPDATE public.pulse_job_invoices
      SET
        job_id = v_job_rec.id,
        client_name = COALESCE(v_inv_in.client_name, client_name),
        retainer_period_id = CASE WHEN v_payload ? 'retainer_period_id' THEN v_inv_in.retainer_period_id ELSE retainer_period_id END,
        accounting_invoice_id = CASE WHEN v_payload ? 'accounting_invoice_id' THEN v_inv_in.accounting_invoice_id ELSE accounting_invoice_id END,
        row_offset = COALESCE(v_inv_in.row_offset, row_offset),
        slot_index = COALESCE(v_inv_in.slot_index, slot_index),
        slot_order = COALESCE(v_inv_in.slot_order, slot_order),
        amount = COALESCE(v_inv_in.amount, 0),
        of_which_recharged = COALESCE(v_inv_in.of_which_recharged, 0),
        invoice_ref = COALESCE(v_inv_in.invoice_ref, ''),
        send_date = COALESCE(v_inv_in.send_date, ''),
        days_to_pay = CASE WHEN v_payload ? 'days_to_pay' THEN v_inv_in.days_to_pay ELSE days_to_pay END,
        status = COALESCE(v_inv_in.status, ''),
        cost_month = COALESCE(v_inv_in.cost_month, ''),
        description = COALESCE(v_inv_in.description, ''),
        is_placeholder = COALESCE(v_inv_in.is_placeholder, FALSE),
        raw_cells = COALESCE(v_inv_in.raw_cells, '[]'::jsonb),
        custom_formulas = COALESCE(v_inv_in.custom_formulas, '{}'::jsonb),
        field_formulas = COALESCE(v_inv_in.field_formulas, '{}'::jsonb),
        semantic_formulas = COALESCE(v_inv_in.semantic_formulas, '{}'::jsonb),
        cell_notes = COALESCE(v_inv_in.cell_notes, '{}'::jsonb),
        field_notes = COALESCE(v_inv_in.field_notes, '{}'::jsonb),
        accounting_line_ids = CASE WHEN v_payload ? 'accounting_line_ids' THEN COALESCE(v_inv_in.accounting_line_ids, '[]'::jsonb) ELSE accounting_line_ids END,
        updated_at = NOW()
      WHERE client_id = p_client_id
        AND id = v_child_id
      RETURNING * INTO v_inv_rec;

      IF FOUND THEN
        v_invs := v_invs || jsonb_build_array(to_jsonb(v_inv_rec));
      END IF;
    END LOOP;
  END IF;

  IF p_inv_inserts IS NOT NULL AND jsonb_typeof(p_inv_inserts) = 'array' AND jsonb_array_length(p_inv_inserts) > 0 THEN
    FOR v_inv_rec IN
      INSERT INTO public.pulse_job_invoices (
        id,
        job_id,
        client_id,
        client_name,
        retainer_period_id,
        accounting_invoice_id,
        row_offset,
        slot_index,
        slot_order,
        amount,
        of_which_recharged,
        invoice_ref,
        send_date,
        days_to_pay,
        status,
        cost_month,
        description,
        is_placeholder,
        raw_cells,
        custom_formulas,
        field_formulas,
        semantic_formulas,
        cell_notes,
        field_notes,
        accounting_line_ids,
        updated_at
      )
      SELECT
        COALESCE(rec.id, gen_random_uuid()),
        v_job_rec.id,
        p_client_id,
        COALESCE(rec.client_name, ''),
        rec.retainer_period_id,
        rec.accounting_invoice_id,
        COALESCE(rec.row_offset, 0),
        COALESCE(rec.slot_index, 0),
        COALESCE(rec.slot_order, 0),
        COALESCE(rec.amount, 0),
        COALESCE(rec.of_which_recharged, 0),
        COALESCE(rec.invoice_ref, ''),
        COALESCE(rec.send_date, ''),
        rec.days_to_pay,
        COALESCE(rec.status, ''),
        COALESCE(rec.cost_month, ''),
        COALESCE(rec.description, ''),
        COALESCE(rec.is_placeholder, FALSE),
        COALESCE(rec.raw_cells, '[]'::jsonb),
        COALESCE(rec.custom_formulas, '{}'::jsonb),
        COALESCE(rec.field_formulas, '{}'::jsonb),
        COALESCE(rec.semantic_formulas, '{}'::jsonb),
        COALESCE(rec.cell_notes, '{}'::jsonb),
        COALESCE(rec.field_notes, '{}'::jsonb),
        COALESCE(rec.accounting_line_ids, '[]'::jsonb),
        NOW()
      FROM jsonb_populate_recordset(NULL::public.pulse_job_invoices, p_inv_inserts) AS rec
      RETURNING *
    LOOP
      v_invs := v_invs || jsonb_build_array(to_jsonb(v_inv_rec));
    END LOOP;
  END IF;

  -- Expenses: delete, update, insert
  IF COALESCE(array_length(p_exp_delete_ids, 1), 0) > 0 THEN
    DELETE FROM public.pulse_job_expenses
    WHERE client_id = p_client_id
      AND id = ANY(p_exp_delete_ids);
  END IF;

  IF p_exp_updates IS NOT NULL AND jsonb_typeof(p_exp_updates) = 'array' THEN
    FOR v_elem IN SELECT value FROM jsonb_array_elements(p_exp_updates) LOOP
      v_child_id := (v_elem->>'id')::uuid;
      v_payload := COALESCE(v_elem->'payload', '{}'::jsonb);
      v_exp_in := jsonb_populate_record(NULL::public.pulse_job_expenses, v_payload);

      UPDATE public.pulse_job_expenses
      SET
        job_id = v_job_rec.id,
        client_name = COALESCE(v_exp_in.client_name, client_name),
        retainer_period_id = CASE WHEN v_payload ? 'retainer_period_id' THEN v_exp_in.retainer_period_id ELSE retainer_period_id END,
        accounting_direct_cost_id = CASE WHEN v_payload ? 'accounting_direct_cost_id' THEN v_exp_in.accounting_direct_cost_id ELSE accounting_direct_cost_id END,
        row_offset = COALESCE(v_exp_in.row_offset, row_offset),
        slot_index = COALESCE(v_exp_in.slot_index, slot_index),
        slot_order = COALESCE(v_exp_in.slot_order, slot_order),
        description = COALESCE(v_exp_in.description, ''),
        amount = COALESCE(v_exp_in.amount, 0),
        vat_applicable = COALESCE(v_exp_in.vat_applicable, ''),
        received_date = COALESCE(v_exp_in.received_date, ''),
        days_to_pay = CASE WHEN v_payload ? 'days_to_pay' THEN v_exp_in.days_to_pay ELSE days_to_pay END,
        status = COALESCE(v_exp_in.status, ''),
        external_app_id = COALESCE(v_exp_in.external_app_id, ''),
        is_placeholder = COALESCE(v_exp_in.is_placeholder, FALSE),
        raw_cells = COALESCE(v_exp_in.raw_cells, '[]'::jsonb),
        custom_formulas = COALESCE(v_exp_in.custom_formulas, '{}'::jsonb),
        field_formulas = COALESCE(v_exp_in.field_formulas, '{}'::jsonb),
        semantic_formulas = COALESCE(v_exp_in.semantic_formulas, '{}'::jsonb),
        cell_notes = COALESCE(v_exp_in.cell_notes, '{}'::jsonb),
        field_notes = COALESCE(v_exp_in.field_notes, '{}'::jsonb),
        accounting_line_ids = CASE WHEN v_payload ? 'accounting_line_ids' THEN COALESCE(v_exp_in.accounting_line_ids, '[]'::jsonb) ELSE accounting_line_ids END,
        updated_at = NOW()
      WHERE client_id = p_client_id
        AND id = v_child_id
      RETURNING * INTO v_exp_rec;

      IF FOUND THEN
        v_exps := v_exps || jsonb_build_array(to_jsonb(v_exp_rec));
      END IF;
    END LOOP;
  END IF;

  IF p_exp_inserts IS NOT NULL AND jsonb_typeof(p_exp_inserts) = 'array' AND jsonb_array_length(p_exp_inserts) > 0 THEN
    FOR v_exp_rec IN
      INSERT INTO public.pulse_job_expenses (
        id,
        job_id,
        client_id,
        client_name,
        retainer_period_id,
        accounting_direct_cost_id,
        row_offset,
        slot_index,
        slot_order,
        description,
        amount,
        vat_applicable,
        received_date,
        days_to_pay,
        status,
        external_app_id,
        is_placeholder,
        raw_cells,
        custom_formulas,
        field_formulas,
        semantic_formulas,
        cell_notes,
        field_notes,
        accounting_line_ids,
        updated_at
      )
      SELECT
        COALESCE(rec.id, gen_random_uuid()),
        v_job_rec.id,
        p_client_id,
        COALESCE(rec.client_name, ''),
        rec.retainer_period_id,
        rec.accounting_direct_cost_id,
        COALESCE(rec.row_offset, 0),
        COALESCE(rec.slot_index, 0),
        COALESCE(rec.slot_order, 0),
        COALESCE(rec.description, ''),
        COALESCE(rec.amount, 0),
        COALESCE(rec.vat_applicable, ''),
        COALESCE(rec.received_date, ''),
        rec.days_to_pay,
        COALESCE(rec.status, ''),
        COALESCE(rec.external_app_id, ''),
        COALESCE(rec.is_placeholder, FALSE),
        COALESCE(rec.raw_cells, '[]'::jsonb),
        COALESCE(rec.custom_formulas, '{}'::jsonb),
        COALESCE(rec.field_formulas, '{}'::jsonb),
        COALESCE(rec.semantic_formulas, '{}'::jsonb),
        COALESCE(rec.cell_notes, '{}'::jsonb),
        COALESCE(rec.field_notes, '{}'::jsonb),
        COALESCE(rec.accounting_line_ids, '[]'::jsonb),
        NOW()
      FROM jsonb_populate_recordset(NULL::public.pulse_job_expenses, p_exp_inserts) AS rec
      RETURNING *
    LOOP
      v_exps := v_exps || jsonb_build_array(to_jsonb(v_exp_rec));
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'job', v_job_json,
    'invoices', v_invs,
    'expenses', v_exps
  );
END;
$$;

REVOKE ALL ON FUNCTION public.save_job_with_children_tx(UUID, BOOLEAN, UUID, JSONB, UUID[], JSONB, JSONB, UUID[], JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_job_with_children_tx(UUID, BOOLEAN, UUID, JSONB, UUID[], JSONB, JSONB, UUID[], JSONB, JSONB) TO postgres, service_role;

-- 5. Atomic cross-domain supplier bill split allocation
CREATE OR REPLACE FUNCTION public.allocate_supplier_bill_tx(
  p_client_id UUID,
  p_accounting_direct_cost_id UUID,
  p_max_abs_net_gbp NUMERIC DEFAULT NULL,
  p_del_job_exp_ids UUID[] DEFAULT ARRAY[]::UUID[],
  p_del_contr_ids UUID[] DEFAULT ARRAY[]::UUID[],
  p_clear_prev_allocs BOOLEAN DEFAULT FALSE,
  p_job_expenses JSONB DEFAULT '[]'::jsonb,
  p_contractor_entries JSONB DEFAULT '[]'::jsonb,
  p_job_budget_patches JSONB DEFAULT '[]'::jsonb,
  p_overhead_patches JSONB DEFAULT '[]'::jsonb,
  p_touched_contractor_months JSONB DEFAULT '[]'::jsonb,
  p_allocations JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_existing_alloc_sum NUMERIC := 0;
  v_new_alloc_sum NUMERIC := 0;
  v_exp_ids JSONB := '[]'::jsonb;
  v_ce_ids JSONB := '[]'::jsonb;
  v_alloc_ids JSONB := '[]'::jsonb;
  v_elem JSONB;
  v_outg_id UUID;
  v_ym TEXT;
  v_month_sum NUMERIC;
BEGIN
  IF p_client_id IS NULL OR p_accounting_direct_cost_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id and p_accounting_direct_cost_id are required';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext(p_client_id::text || ':bill_alloc:' || p_accounting_direct_cost_id::text)
  );

  IF COALESCE(array_length(p_del_job_exp_ids, 1), 0) > 0 THEN
    DELETE FROM public.pulse_job_expenses
    WHERE client_id = p_client_id
      AND id = ANY(p_del_job_exp_ids);
  END IF;

  IF COALESCE(array_length(p_del_contr_ids, 1), 0) > 0 THEN
    DELETE FROM public.pulse_contractor_entries
    WHERE client_id = p_client_id
      AND id = ANY(p_del_contr_ids);
  END IF;

  IF p_clear_prev_allocs THEN
    DELETE FROM public.pulse_direct_cost_allocations
    WHERE client_id = p_client_id
      AND accounting_direct_cost_id = p_accounting_direct_cost_id;
  END IF;

  IF p_max_abs_net_gbp IS NOT NULL AND p_max_abs_net_gbp > 0 THEN
    SELECT COALESCE(SUM(net_amount), 0)
      INTO v_existing_alloc_sum
    FROM public.pulse_direct_cost_allocations
    WHERE client_id = p_client_id
      AND accounting_direct_cost_id = p_accounting_direct_cost_id;

    IF p_allocations IS NOT NULL AND jsonb_typeof(p_allocations) = 'array' AND jsonb_array_length(p_allocations) > 0 THEN
      SELECT COALESCE(SUM(COALESCE((elem->>'net_amount')::numeric, 0)), 0)
        INTO v_new_alloc_sum
      FROM jsonb_array_elements(p_allocations) AS elem;
    END IF;

    IF ABS(v_existing_alloc_sum + v_new_alloc_sum) > (p_max_abs_net_gbp + 0.05) THEN
      RAISE EXCEPTION 'Total supplier bill allocation (%) exceeds bill net GBP (%)',
        ABS(v_existing_alloc_sum + v_new_alloc_sum),
        p_max_abs_net_gbp;
    END IF;
  END IF;

  IF p_job_expenses IS NOT NULL AND jsonb_typeof(p_job_expenses) = 'array' AND jsonb_array_length(p_job_expenses) > 0 THEN
    WITH inserted AS (
      INSERT INTO public.pulse_job_expenses (
        id,
        client_id,
        client_name,
        job_id,
        retainer_period_id,
        accounting_direct_cost_id,
        row_offset,
        slot_index,
        slot_order,
        description,
        amount,
        vat_applicable,
        received_date,
        days_to_pay,
        status,
        external_app_id,
        is_placeholder,
        raw_cells,
        accounting_line_ids,
        updated_at
      )
      SELECT
        COALESCE(rec.id, gen_random_uuid()),
        p_client_id,
        COALESCE(rec.client_name, ''),
        rec.job_id,
        rec.retainer_period_id,
        COALESCE(rec.accounting_direct_cost_id, p_accounting_direct_cost_id),
        COALESCE(rec.row_offset, 0),
        COALESCE(rec.slot_index, 0),
        COALESCE(rec.slot_order, 0),
        COALESCE(rec.description, ''),
        COALESCE(rec.amount, 0),
        COALESCE(rec.vat_applicable, ''),
        COALESCE(rec.received_date, ''),
        rec.days_to_pay,
        COALESCE(rec.status, ''),
        COALESCE(rec.external_app_id, ''),
        COALESCE(rec.is_placeholder, FALSE),
        COALESCE(rec.raw_cells, '[]'::jsonb),
        COALESCE(rec.accounting_line_ids, '[]'::jsonb),
        NOW()
      FROM jsonb_populate_recordset(NULL::public.pulse_job_expenses, p_job_expenses) AS rec
      RETURNING id
    )
    SELECT COALESCE(jsonb_agg(id), '[]'::jsonb) INTO v_exp_ids FROM inserted;
  END IF;

  IF p_contractor_entries IS NOT NULL AND jsonb_typeof(p_contractor_entries) = 'array' AND jsonb_array_length(p_contractor_entries) > 0 THEN
    WITH inserted AS (
      INSERT INTO public.pulse_contractor_entries (
        id,
        client_id,
        client_name,
        outgoing_item_id,
        accounting_direct_cost_id,
        entry_type,
        period_ym,
        sheet_row_num,
        block_order,
        external_app_id,
        amount,
        status,
        received_date,
        payment_date,
        description,
        is_placeholder,
        raw_block,
        accounting_line_ids,
        updated_at
      )
      SELECT
        COALESCE(rec.id, gen_random_uuid()),
        p_client_id,
        COALESCE(rec.client_name, ''),
        rec.outgoing_item_id,
        COALESCE(rec.accounting_direct_cost_id, p_accounting_direct_cost_id),
        COALESCE(rec.entry_type, 'bill'),
        COALESCE(rec.period_ym, ''),
        rec.sheet_row_num,
        COALESCE(rec.block_order, 0),
        COALESCE(rec.external_app_id, ''),
        COALESCE(rec.amount, 0),
        COALESCE(rec.status, ''),
        COALESCE(rec.received_date, ''),
        COALESCE(rec.payment_date, ''),
        COALESCE(rec.description, ''),
        COALESCE(rec.is_placeholder, FALSE),
        COALESCE(rec.raw_block, ''),
        COALESCE(rec.accounting_line_ids, '[]'::jsonb),
        NOW()
      FROM jsonb_populate_recordset(NULL::public.pulse_contractor_entries, p_contractor_entries) AS rec
      RETURNING id
    )
    SELECT COALESCE(jsonb_agg(id), '[]'::jsonb) INTO v_ce_ids FROM inserted;
  END IF;

  IF p_job_budget_patches IS NOT NULL AND jsonb_typeof(p_job_budget_patches) = 'array' THEN
    FOR v_elem IN SELECT value FROM jsonb_array_elements(p_job_budget_patches) LOOP
      UPDATE public.pulse_jobs
      SET direct_costs = (v_elem->>'direct_costs')::numeric,
          updated_at = NOW()
      WHERE client_id = p_client_id
        AND id = (v_elem->>'id')::uuid;
    END LOOP;
  END IF;

  IF p_overhead_patches IS NOT NULL AND jsonb_typeof(p_overhead_patches) = 'array' THEN
    FOR v_elem IN SELECT value FROM jsonb_array_elements(p_overhead_patches) LOOP
      UPDATE public.pulse_outgoing_items
      SET monthly_ym_amounts = COALESCE(v_elem->'monthly_ym_amounts', '{}'::jsonb),
          updated_at = NOW()
      WHERE client_id = p_client_id
        AND id = (v_elem->>'id')::uuid;
    END LOOP;
  END IF;

  IF p_touched_contractor_months IS NOT NULL AND jsonb_typeof(p_touched_contractor_months) = 'array' THEN
    FOR v_elem IN SELECT value FROM jsonb_array_elements(p_touched_contractor_months) LOOP
      v_outg_id := (v_elem->>'outgoing_item_id')::uuid;
      v_ym := COALESCE(v_elem->>'period_ym', '');
      IF v_outg_id IS NOT NULL AND v_ym <> '' THEN
        SELECT ROUND(COALESCE(SUM(COALESCE(amount, 0)), 0), 2)
          INTO v_month_sum
        FROM public.pulse_contractor_entries
        WHERE client_id = p_client_id
          AND outgoing_item_id = v_outg_id
          AND period_ym = v_ym
          AND entry_type <> 'note';

        UPDATE public.pulse_outgoing_items
        SET monthly_ym_amounts = jsonb_set(
              COALESCE(monthly_ym_amounts, '{}'::jsonb),
              ARRAY[v_ym],
              to_jsonb(COALESCE(v_month_sum, 0)),
              TRUE
            ),
            updated_at = NOW()
        WHERE client_id = p_client_id
          AND id = v_outg_id;
      END IF;
    END LOOP;
  END IF;

  IF p_allocations IS NOT NULL AND jsonb_typeof(p_allocations) = 'array' AND jsonb_array_length(p_allocations) > 0 THEN
    WITH inserted AS (
      INSERT INTO public.pulse_direct_cost_allocations (
        id,
        client_id,
        client_name,
        accounting_direct_cost_id,
        external_app_id,
        accounting_line_ids,
        target_domain,
        job_expense_id,
        contractor_entry_id,
        outgoing_item_id,
        period_ym,
        net_amount,
        vat_amount,
        gross_amount,
        vat_applicable,
        description,
        notes,
        created_by,
        updated_at
      )
      SELECT
        COALESCE(rec.id, gen_random_uuid()),
        p_client_id,
        COALESCE(rec.client_name, ''),
        COALESCE(rec.accounting_direct_cost_id, p_accounting_direct_cost_id),
        COALESCE(rec.external_app_id, ''),
        COALESCE(rec.accounting_line_ids, '[]'::jsonb),
        rec.target_domain,
        rec.job_expense_id,
        rec.contractor_entry_id,
        rec.outgoing_item_id,
        COALESCE(rec.period_ym, ''),
        COALESCE(rec.net_amount, 0),
        COALESCE(rec.vat_amount, 0),
        COALESCE(rec.gross_amount, 0),
        COALESCE(rec.vat_applicable, 'Yes'),
        COALESCE(rec.description, ''),
        COALESCE(rec.notes, ''),
        COALESCE(rec.created_by, ''),
        NOW()
      FROM jsonb_populate_recordset(NULL::public.pulse_direct_cost_allocations, p_allocations) AS rec
      RETURNING id
    )
    SELECT COALESCE(jsonb_agg(id), '[]'::jsonb) INTO v_alloc_ids FROM inserted;
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'job_expense_ids', v_exp_ids,
    'contractor_entry_ids', v_ce_ids,
    'allocation_ids', v_alloc_ids
  );
END;
$$;

REVOKE ALL ON FUNCTION public.allocate_supplier_bill_tx(UUID, UUID, NUMERIC, UUID[], UUID[], BOOLEAN, JSONB, JSONB, JSONB, JSONB, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.allocate_supplier_bill_tx(UUID, UUID, NUMERIC, UUID[], UUID[], BOOLEAN, JSONB, JSONB, JSONB, JSONB, JSONB, JSONB) TO postgres, service_role;

-- 6. Atomic composable cash adjustment schedule lifecycle
CREATE OR REPLACE FUNCTION public.save_cash_adjustment_schedule_tx(
  p_client_id UUID,
  p_mode TEXT,
  p_schedule_id UUID DEFAULT NULL,
  p_schedule_row JSONB DEFAULT NULL,
  p_item_rows JSONB DEFAULT '[]'::jsonb,
  p_is_active BOOLEAN DEFAULT TRUE,
  p_updated_by TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sched public.pulse_cash_adjustment_schedules;
  v_sched_in public.pulse_cash_adjustment_schedules;
  v_items_cnt INTEGER := 0;
  v_leg_cnt INTEGER := 0;
  v_leg_sum NUMERIC := 0;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('upsert_replace_items', 'toggle_active', 'delete_schedule') THEN
    RAISE EXCEPTION 'Invalid p_mode: %', COALESCE(p_mode, 'NULL');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext(p_client_id::text || ':cash_adj_sched:' || COALESCE(p_schedule_id::text, 'new'))
  );

  IF p_mode = 'upsert_replace_items' THEN
    IF p_schedule_row IS NULL OR jsonb_typeof(p_schedule_row) <> 'object' THEN
      RAISE EXCEPTION 'p_schedule_row must be a JSON object';
    END IF;
    v_sched_in := jsonb_populate_record(NULL::public.pulse_cash_adjustment_schedules, p_schedule_row);

    IF p_schedule_id IS NULL THEN
      INSERT INTO public.pulse_cash_adjustment_schedules (
        client_id,
        client_name,
        schedule_type,
        target_row_key,
        title,
        pipeline_scope,
        frequency,
        start_ym,
        end_ym,
        default_amount,
        total_amount,
        client_note,
        internal_note,
        is_active,
        metadata,
        created_by,
        updated_by,
        updated_at
      ) VALUES (
        p_client_id,
        COALESCE(v_sched_in.client_name, ''),
        v_sched_in.schedule_type,
        v_sched_in.target_row_key,
        v_sched_in.title,
        COALESCE(v_sched_in.pipeline_scope, 'both'),
        COALESCE(v_sched_in.frequency, 'monthly'),
        v_sched_in.start_ym,
        v_sched_in.end_ym,
        COALESCE(v_sched_in.default_amount, 0),
        v_sched_in.total_amount,
        COALESCE(v_sched_in.client_note, ''),
        COALESCE(v_sched_in.internal_note, ''),
        COALESCE(v_sched_in.is_active, TRUE),
        COALESCE(v_sched_in.metadata, '{}'::jsonb),
        COALESCE(v_sched_in.created_by, ''),
        COALESCE(v_sched_in.updated_by, ''),
        NOW()
      )
      RETURNING * INTO v_sched;
    ELSE
      UPDATE public.pulse_cash_adjustment_schedules
      SET
        target_row_key = v_sched_in.target_row_key,
        title = v_sched_in.title,
        pipeline_scope = COALESCE(v_sched_in.pipeline_scope, pipeline_scope),
        frequency = CASE WHEN p_schedule_row ? 'frequency' THEN COALESCE(v_sched_in.frequency, frequency) ELSE frequency END,
        start_ym = v_sched_in.start_ym,
        end_ym = v_sched_in.end_ym,
        default_amount = COALESCE(v_sched_in.default_amount, 0),
        total_amount = v_sched_in.total_amount,
        client_note = COALESCE(v_sched_in.client_note, ''),
        internal_note = COALESCE(v_sched_in.internal_note, ''),
        is_active = COALESCE(v_sched_in.is_active, TRUE),
        metadata = COALESCE(v_sched_in.metadata, '{}'::jsonb),
        updated_by = COALESCE(v_sched_in.updated_by, ''),
        updated_at = NOW()
      WHERE client_id = p_client_id
        AND id = p_schedule_id
      RETURNING * INTO v_sched;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Cash adjustment schedule % not found', p_schedule_id;
      END IF;
    END IF;

    DELETE FROM public.pulse_cash_adjustment_items
    WHERE client_id = p_client_id
      AND schedule_id = v_sched.id;

    IF p_item_rows IS NOT NULL AND jsonb_typeof(p_item_rows) = 'array' AND jsonb_array_length(p_item_rows) > 0 THEN
      INSERT INTO public.pulse_cash_adjustment_items (
        client_id,
        client_name,
        schedule_id,
        target_row_key,
        period_ym,
        pipeline_scope,
        effect_mode,
        source_kind,
        leg_role,
        amount,
        formula_expr,
        semantic_formula,
        title,
        client_note,
        internal_note,
        is_active,
        sort_order,
        metadata,
        created_by,
        updated_by,
        updated_at
      )
      SELECT
        p_client_id,
        COALESCE(rec.client_name, ''),
        v_sched.id,
        rec.target_row_key,
        rec.period_ym,
        COALESCE(rec.pipeline_scope, 'both'),
        COALESCE(rec.effect_mode, 'delta'),
        COALESCE(rec.source_kind, 'manual'),
        rec.leg_role,
        COALESCE(rec.amount, 0),
        COALESCE(rec.formula_expr, ''),
        COALESCE(rec.semantic_formula, ''),
        COALESCE(rec.title, ''),
        COALESCE(rec.client_note, ''),
        COALESCE(rec.internal_note, ''),
        COALESCE(rec.is_active, TRUE),
        COALESCE(rec.sort_order, 0),
        COALESCE(rec.metadata, '{}'::jsonb),
        COALESCE(rec.created_by, ''),
        COALESCE(rec.updated_by, ''),
        NOW()
      FROM jsonb_populate_recordset(NULL::public.pulse_cash_adjustment_items, p_item_rows) AS rec;
      GET DIAGNOSTICS v_items_cnt = ROW_COUNT;
    END IF;

    IF v_sched.schedule_type = 'timing_shift' AND v_sched.is_active THEN
      SELECT COUNT(*), COALESCE(SUM(amount), 0)
        INTO v_leg_cnt, v_leg_sum
      FROM public.pulse_cash_adjustment_items
      WHERE client_id = p_client_id
        AND schedule_id = v_sched.id
        AND is_active = TRUE;
      IF v_leg_cnt < 2 OR ABS(v_leg_sum) > 0.02 THEN
        RAISE EXCEPTION 'Timing shift legs must have at least 2 active entries summing to 0.00 (count=%, sum=%)', v_leg_cnt, v_leg_sum;
      END IF;
    END IF;

    RETURN jsonb_build_object(
      'ok', TRUE,
      'schedule', to_jsonb(v_sched),
      'items_count', v_items_cnt
    );
  ELSIF p_mode = 'toggle_active' THEN
    IF p_schedule_id IS NULL THEN
      RAISE EXCEPTION 'p_schedule_id is required for toggle_active';
    END IF;

    UPDATE public.pulse_cash_adjustment_schedules
    SET is_active = COALESCE(p_is_active, TRUE),
        updated_by = COALESCE(p_updated_by, ''),
        updated_at = NOW()
    WHERE client_id = p_client_id
      AND id = p_schedule_id
    RETURNING * INTO v_sched;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Cash adjustment schedule % not found', p_schedule_id;
    END IF;

    UPDATE public.pulse_cash_adjustment_items
    SET is_active = COALESCE(p_is_active, TRUE),
        updated_by = COALESCE(p_updated_by, ''),
        updated_at = NOW()
    WHERE client_id = p_client_id
      AND schedule_id = p_schedule_id;
    GET DIAGNOSTICS v_items_cnt = ROW_COUNT;

    IF v_sched.schedule_type = 'timing_shift' AND COALESCE(p_is_active, TRUE) THEN
      SELECT COUNT(*), COALESCE(SUM(amount), 0)
        INTO v_leg_cnt, v_leg_sum
      FROM public.pulse_cash_adjustment_items
      WHERE client_id = p_client_id
        AND schedule_id = p_schedule_id
        AND is_active = TRUE;
      IF v_leg_cnt < 2 OR ABS(v_leg_sum) > 0.02 THEN
        RAISE EXCEPTION 'Cannot reactivate unbalanced timing shift (count=%, sum=%)', v_leg_cnt, v_leg_sum;
      END IF;
    END IF;

    RETURN jsonb_build_object(
      'ok', TRUE,
      'schedule', to_jsonb(v_sched),
      'items_count', v_items_cnt
    );
  ELSE
    IF p_schedule_id IS NULL THEN
      RAISE EXCEPTION 'p_schedule_id is required for delete_schedule';
    END IF;

    DELETE FROM public.pulse_cash_adjustment_items
    WHERE client_id = p_client_id
      AND schedule_id = p_schedule_id;
    GET DIAGNOSTICS v_items_cnt = ROW_COUNT;

    DELETE FROM public.pulse_cash_adjustment_schedules
    WHERE client_id = p_client_id
      AND id = p_schedule_id;

    RETURN jsonb_build_object(
      'ok', TRUE,
      'schedule', NULL,
      'items_count', v_items_cnt
    );
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.save_cash_adjustment_schedule_tx(UUID, TEXT, UUID, JSONB, JSONB, BOOLEAN, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_cash_adjustment_schedule_tx(UUID, TEXT, UUID, JSONB, JSONB, BOOLEAN, TEXT) TO postgres, service_role;

-- 7. Atomic compiled pulse_cash_adjustments batch write
CREATE OR REPLACE FUNCTION public.compile_client_cash_cells_tx(
  p_client_id UUID,
  p_delete_ids UUID[] DEFAULT ARRAY[]::UUID[],
  p_upserts JSONB DEFAULT '[]'::jsonb,
  p_inserts JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted INTEGER := 0;
  v_upserted INTEGER := 0;
  v_inserted INTEGER := 0;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext(p_client_id::text || ':cash_adj_compile')
  );

  IF COALESCE(array_length(p_delete_ids, 1), 0) > 0 THEN
    DELETE FROM public.pulse_cash_adjustments
    WHERE client_id = p_client_id
      AND id = ANY(p_delete_ids);
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
  END IF;

  IF p_upserts IS NOT NULL AND jsonb_typeof(p_upserts) = 'array' AND jsonb_array_length(p_upserts) > 0 THEN
    INSERT INTO public.pulse_cash_adjustments (
      id,
      client_id,
      client_name,
      sheet_row_num,
      sheet_col_idx,
      period_ym,
      line_key,
      section_key,
      semantic_line_key,
      formula,
      semantic_formula,
      numeric_value,
      raw_value,
      cell_note,
      managed_by_tax_bills,
      managed_tax_bill_ids,
      updated_at
    )
    SELECT
      rec.id,
      p_client_id,
      COALESCE(rec.client_name, ''),
      rec.sheet_row_num,
      rec.sheet_col_idx,
      COALESCE(rec.period_ym, ''),
      COALESCE(rec.line_key, ''),
      COALESCE(rec.section_key, ''),
      COALESCE(rec.semantic_line_key, ''),
      COALESCE(rec.formula, ''),
      COALESCE(rec.semantic_formula, ''),
      rec.numeric_value,
      rec.raw_value,
      COALESCE(rec.cell_note, ''),
      COALESCE(rec.managed_by_tax_bills, FALSE),
      COALESCE(rec.managed_tax_bill_ids, '[]'::jsonb),
      NOW()
    FROM jsonb_populate_recordset(NULL::public.pulse_cash_adjustments, p_upserts) AS rec
    ON CONFLICT (id) DO UPDATE SET
      client_name = EXCLUDED.client_name,
      sheet_row_num = EXCLUDED.sheet_row_num,
      sheet_col_idx = EXCLUDED.sheet_col_idx,
      period_ym = EXCLUDED.period_ym,
      line_key = EXCLUDED.line_key,
      section_key = EXCLUDED.section_key,
      semantic_line_key = EXCLUDED.semantic_line_key,
      formula = EXCLUDED.formula,
      semantic_formula = EXCLUDED.semantic_formula,
      numeric_value = EXCLUDED.numeric_value,
      raw_value = EXCLUDED.raw_value,
      cell_note = EXCLUDED.cell_note,
      managed_by_tax_bills = EXCLUDED.managed_by_tax_bills,
      managed_tax_bill_ids = EXCLUDED.managed_tax_bill_ids,
      updated_at = NOW()
    WHERE public.pulse_cash_adjustments.client_id = p_client_id;
    GET DIAGNOSTICS v_upserted = ROW_COUNT;
  END IF;

  IF p_inserts IS NOT NULL AND jsonb_typeof(p_inserts) = 'array' AND jsonb_array_length(p_inserts) > 0 THEN
    INSERT INTO public.pulse_cash_adjustments (
      id,
      client_id,
      client_name,
      sheet_row_num,
      sheet_col_idx,
      period_ym,
      line_key,
      section_key,
      semantic_line_key,
      formula,
      semantic_formula,
      numeric_value,
      raw_value,
      cell_note,
      managed_by_tax_bills,
      managed_tax_bill_ids,
      updated_at
    )
    SELECT
      COALESCE(rec.id, gen_random_uuid()),
      p_client_id,
      COALESCE(rec.client_name, ''),
      rec.sheet_row_num,
      rec.sheet_col_idx,
      COALESCE(rec.period_ym, ''),
      COALESCE(rec.line_key, ''),
      COALESCE(rec.section_key, ''),
      COALESCE(rec.semantic_line_key, ''),
      COALESCE(rec.formula, ''),
      COALESCE(rec.semantic_formula, ''),
      rec.numeric_value,
      rec.raw_value,
      COALESCE(rec.cell_note, ''),
      COALESCE(rec.managed_by_tax_bills, FALSE),
      COALESCE(rec.managed_tax_bill_ids, '[]'::jsonb),
      NOW()
    FROM jsonb_populate_recordset(NULL::public.pulse_cash_adjustments, p_inserts) AS rec;
    GET DIAGNOSTICS v_inserted = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'deleted', v_deleted,
    'upserted', v_upserted,
    'inserted', v_inserted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.compile_client_cash_cells_tx(UUID, UUID[], JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compile_client_cash_cells_tx(UUID, UUID[], JSONB, JSONB) TO postgres, service_role;

-- 8. Atomic tax bill upsert/delete + VAT placeholder + Cash adjustments sync
CREATE OR REPLACE FUNCTION public.apply_tax_bill_and_cash_sync_tx(
  p_client_id UUID,
  p_op TEXT,
  p_tax_bill_row JSONB DEFAULT NULL,
  p_delete_bill_id UUID DEFAULT NULL,
  p_vat_rows JSONB DEFAULT '[]'::jsonb,
  p_cash_delete_ids UUID[] DEFAULT ARRAY[]::UUID[],
  p_cash_upserts JSONB DEFAULT '[]'::jsonb,
  p_cash_inserts JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bill_in public.pulse_tax_bills;
  v_bill_rec public.pulse_tax_bills;
  v_bill_json JSONB := NULL;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;
  IF p_op IS NULL OR p_op NOT IN ('upsert_bill', 'delete_bill', 'reapply_cash_only') THEN
    RAISE EXCEPTION 'Invalid p_op: %', COALESCE(p_op, 'NULL');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext(p_client_id::text || ':tax_bills_sync')
  );

  IF p_op = 'upsert_bill' THEN
    IF p_tax_bill_row IS NULL OR jsonb_typeof(p_tax_bill_row) <> 'object' THEN
      RAISE EXCEPTION 'p_tax_bill_row is required for upsert_bill';
    END IF;
    v_bill_in := jsonb_populate_record(NULL::public.pulse_tax_bills, p_tax_bill_row);
    INSERT INTO public.pulse_tax_bills (
      id,
      client_id,
      client_name,
      tax_type,
      period_key,
      period_start_ym,
      period_end_ym,
      period_label,
      default_due_ym,
      actual_amount,
      modelled_amount_snapshot,
      cashflow_mode,
      payment_schedule,
      rebalance_schedule,
      status,
      source,
      reference,
      notes,
      confirmed_by,
      confirmed_at,
      paid_at,
      updated_at
    ) VALUES (
      COALESCE(v_bill_in.id, gen_random_uuid()),
      p_client_id,
      COALESCE(v_bill_in.client_name, ''),
      v_bill_in.tax_type,
      v_bill_in.period_key,
      v_bill_in.period_start_ym,
      v_bill_in.period_end_ym,
      COALESCE(v_bill_in.period_label, ''),
      v_bill_in.default_due_ym,
      COALESCE(v_bill_in.actual_amount, 0),
      v_bill_in.modelled_amount_snapshot,
      COALESCE(v_bill_in.cashflow_mode, 'standard'),
      COALESCE(v_bill_in.payment_schedule, '[]'::jsonb),
      COALESCE(v_bill_in.rebalance_schedule, '[]'::jsonb),
      COALESCE(v_bill_in.status, 'confirmed'),
      COALESCE(v_bill_in.source, 'Client'),
      COALESCE(v_bill_in.reference, ''),
      COALESCE(v_bill_in.notes, ''),
      COALESCE(v_bill_in.confirmed_by, ''),
      COALESCE(v_bill_in.confirmed_at, NOW()),
      v_bill_in.paid_at,
      NOW()
    )
    ON CONFLICT (client_id, tax_type, period_key) DO UPDATE SET
      client_name = EXCLUDED.client_name,
      period_start_ym = EXCLUDED.period_start_ym,
      period_end_ym = EXCLUDED.period_end_ym,
      period_label = EXCLUDED.period_label,
      default_due_ym = EXCLUDED.default_due_ym,
      actual_amount = EXCLUDED.actual_amount,
      modelled_amount_snapshot = EXCLUDED.modelled_amount_snapshot,
      cashflow_mode = EXCLUDED.cashflow_mode,
      payment_schedule = EXCLUDED.payment_schedule,
      rebalance_schedule = EXCLUDED.rebalance_schedule,
      status = EXCLUDED.status,
      source = EXCLUDED.source,
      reference = EXCLUDED.reference,
      notes = EXCLUDED.notes,
      confirmed_by = EXCLUDED.confirmed_by,
      confirmed_at = EXCLUDED.confirmed_at,
      paid_at = EXCLUDED.paid_at,
      updated_at = NOW()
    RETURNING * INTO v_bill_rec;
    v_bill_json := to_jsonb(v_bill_rec);
  ELSIF p_op = 'delete_bill' THEN
    IF p_delete_bill_id IS NULL THEN
      RAISE EXCEPTION 'p_delete_bill_id is required for delete_bill';
    END IF;
    DELETE FROM public.pulse_tax_bills
    WHERE client_id = p_client_id
      AND id = p_delete_bill_id;
  END IF;

  IF p_vat_rows IS NOT NULL AND jsonb_typeof(p_vat_rows) = 'array' AND jsonb_array_length(p_vat_rows) > 0 THEN
    INSERT INTO public.pulse_vat_schedules (
      id,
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
      COALESCE(rec.id, gen_random_uuid()),
      p_client_id,
      COALESCE(rec.client_name, ''),
      rec.row_index,
      COALESCE(rec.scheme, ''),
      COALESCE(rec.line_label, ''),
      COALESCE(rec.fy1_months, '[]'::jsonb),
      COALESCE(rec.fy2_months, '[]'::jsonb),
      COALESCE(rec.fy3_months, '[]'::jsonb),
      COALESCE(rec.fy_months_by_index, '{}'::jsonb),
      COALESCE(rec.raw_row, '[]'::jsonb),
      NOW()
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
      updated_at = NOW();
  END IF;

  IF COALESCE(array_length(p_cash_delete_ids, 1), 0) > 0 THEN
    DELETE FROM public.pulse_cash_adjustments
    WHERE client_id = p_client_id
      AND id = ANY(p_cash_delete_ids);
  END IF;

  IF p_cash_upserts IS NOT NULL AND jsonb_typeof(p_cash_upserts) = 'array' AND jsonb_array_length(p_cash_upserts) > 0 THEN
    INSERT INTO public.pulse_cash_adjustments (
      id,
      client_id,
      client_name,
      sheet_row_num,
      sheet_col_idx,
      period_ym,
      line_key,
      section_key,
      semantic_line_key,
      formula,
      semantic_formula,
      numeric_value,
      raw_value,
      cell_note,
      managed_by_tax_bills,
      managed_tax_bill_ids,
      updated_at
    )
    SELECT
      rec.id,
      p_client_id,
      COALESCE(rec.client_name, ''),
      rec.sheet_row_num,
      rec.sheet_col_idx,
      COALESCE(rec.period_ym, ''),
      COALESCE(rec.line_key, ''),
      COALESCE(rec.section_key, ''),
      COALESCE(rec.semantic_line_key, ''),
      COALESCE(rec.formula, ''),
      COALESCE(rec.semantic_formula, ''),
      rec.numeric_value,
      rec.raw_value,
      COALESCE(rec.cell_note, ''),
      COALESCE(rec.managed_by_tax_bills, FALSE),
      COALESCE(rec.managed_tax_bill_ids, '[]'::jsonb),
      NOW()
    FROM jsonb_populate_recordset(NULL::public.pulse_cash_adjustments, p_cash_upserts) AS rec
    ON CONFLICT (id) DO UPDATE SET
      client_name = EXCLUDED.client_name,
      sheet_row_num = EXCLUDED.sheet_row_num,
      sheet_col_idx = EXCLUDED.sheet_col_idx,
      period_ym = EXCLUDED.period_ym,
      line_key = EXCLUDED.line_key,
      section_key = EXCLUDED.section_key,
      semantic_line_key = EXCLUDED.semantic_line_key,
      formula = EXCLUDED.formula,
      semantic_formula = EXCLUDED.semantic_formula,
      numeric_value = EXCLUDED.numeric_value,
      raw_value = EXCLUDED.raw_value,
      cell_note = EXCLUDED.cell_note,
      managed_by_tax_bills = EXCLUDED.managed_by_tax_bills,
      managed_tax_bill_ids = EXCLUDED.managed_tax_bill_ids,
      updated_at = NOW()
    WHERE public.pulse_cash_adjustments.client_id = p_client_id;
  END IF;

  IF p_cash_inserts IS NOT NULL AND jsonb_typeof(p_cash_inserts) = 'array' AND jsonb_array_length(p_cash_inserts) > 0 THEN
    INSERT INTO public.pulse_cash_adjustments (
      id,
      client_id,
      client_name,
      sheet_row_num,
      sheet_col_idx,
      period_ym,
      line_key,
      section_key,
      semantic_line_key,
      formula,
      semantic_formula,
      numeric_value,
      raw_value,
      cell_note,
      managed_by_tax_bills,
      managed_tax_bill_ids,
      updated_at
    )
    SELECT
      COALESCE(rec.id, gen_random_uuid()),
      p_client_id,
      COALESCE(rec.client_name, ''),
      rec.sheet_row_num,
      rec.sheet_col_idx,
      COALESCE(rec.period_ym, ''),
      COALESCE(rec.line_key, ''),
      COALESCE(rec.section_key, ''),
      COALESCE(rec.semantic_line_key, ''),
      COALESCE(rec.formula, ''),
      COALESCE(rec.semantic_formula, ''),
      rec.numeric_value,
      rec.raw_value,
      COALESCE(rec.cell_note, ''),
      COALESCE(rec.managed_by_tax_bills, FALSE),
      COALESCE(rec.managed_tax_bill_ids, '[]'::jsonb),
      NOW()
    FROM jsonb_populate_recordset(NULL::public.pulse_cash_adjustments, p_cash_inserts) AS rec;
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'bill', v_bill_json
  );
END;
$$;

REVOKE ALL ON FUNCTION public.apply_tax_bill_and_cash_sync_tx(UUID, TEXT, JSONB, UUID, JSONB, UUID[], JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_tax_bill_and_cash_sync_tx(UUID, TEXT, JSONB, UUID, JSONB, UUID[], JSONB, JSONB) TO postgres, service_role;

-- 9. Atomic core recalculation outputs + DAG state commit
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

  IF FOUND AND v_obs > 0 AND v_existing_dirty > GREATEST(v_obs, v_existing_clean) THEN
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
      updated_at = v_now;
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
      updated_at = v_now;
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
      updated_at = v_now;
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
      updated_at = v_now;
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
      updated_at = v_now;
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
      updated_at = v_now;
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
      updated_at = v_now;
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
      updated_at = v_now;
  END IF;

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

NOTIFY pgrst, 'reload schema';
