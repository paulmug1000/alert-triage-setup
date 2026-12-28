-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0086: BATCH 0 P0 RPC & SEQUENCE LOCK FIXES
-- ============================================================================
-- Additive, idempotent migration addressing two verified P0 defects:
--   1. `public.save_job_with_children_tx` (from 0081):
--      - Replace invalid `'auto'` recognition_mode fallback with validated
--        `('straight_line', 'custom_schedule', 'milestone_pct')` default
--        `'straight_line'` (matching 0075 CHECK constraint) and validate
--        `direct_cost_phasing_mode` default `'follow_revenue'`.
--      - Scope all 4 child DELETE/UPDATE statements with
--        `AND job_id = v_job_rec.id` so wrong cross-job UUIDs for the same
--        client can never be deleted or reparented.
--   2. `public.patch_sync_schedule_flags_tx`:
--      - Atomic cross-worker JSONB lock acquire/release and rolling history
--        persistence on `public.sync_schedules.flags` under a per-tenant
--        advisory transaction lock (zero lost updates / split-brain RMW).
--
-- Pre-migration safe: JS callers retain safe pre-migration fallbacks until
-- this migration is executed in the Supabase SQL Editor.
-- ============================================================================

-- 1. Hardened atomic job + invoice/expense child slot mutation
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
      CASE WHEN v_job_in.recognition_mode IN ('straight_line', 'custom_schedule', 'milestone_pct') THEN v_job_in.recognition_mode ELSE 'straight_line' END,
      CASE WHEN v_job_in.direct_cost_phasing_mode IN ('follow_revenue', 'auto_even', 'custom_schedule') THEN v_job_in.direct_cost_phasing_mode ELSE 'follow_revenue' END,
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
      recognition_mode = CASE WHEN p_job_row ? 'recognition_mode' THEN (CASE WHEN v_job_in.recognition_mode IN ('straight_line', 'custom_schedule', 'milestone_pct') THEN v_job_in.recognition_mode ELSE 'straight_line' END) ELSE recognition_mode END,
      direct_cost_phasing_mode = CASE WHEN p_job_row ? 'direct_cost_phasing_mode' THEN (CASE WHEN v_job_in.direct_cost_phasing_mode IN ('follow_revenue', 'auto_even', 'custom_schedule') THEN v_job_in.direct_cost_phasing_mode ELSE 'follow_revenue' END) ELSE direct_cost_phasing_mode END,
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

  -- Invoices: delete, update, insert (scoped strictly to job_id = v_job_rec.id)
  IF COALESCE(array_length(p_inv_delete_ids, 1), 0) > 0 THEN
    DELETE FROM public.pulse_job_invoices
    WHERE client_id = p_client_id
      AND job_id = v_job_rec.id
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
        AND job_id = v_job_rec.id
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

  -- Expenses: delete, update, insert (scoped strictly to job_id = v_job_rec.id)
  IF COALESCE(array_length(p_exp_delete_ids, 1), 0) > 0 THEN
    DELETE FROM public.pulse_job_expenses
    WHERE client_id = p_client_id
      AND job_id = v_job_rec.id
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
        AND job_id = v_job_rec.id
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

-- 2. Atomic cross-worker sync_schedules.flags JSONB lock & rolling history patch
CREATE OR REPLACE FUNCTION public.patch_sync_schedule_flags_tx(
  p_client_id UUID DEFAULT NULL,
  p_client_name TEXT DEFAULT '',
  p_op TEXT DEFAULT '',
  p_domain TEXT DEFAULT '',
  p_slot JSONB DEFAULT NULL,
  p_expected_token TEXT DEFAULT '',
  p_force BOOLEAN DEFAULT FALSE,
  p_stale_ms BIGINT DEFAULT 600000,
  p_history_json TEXT DEFAULT NULL,
  p_now TIMESTAMPTZ DEFAULT NOW()
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_clean_name TEXT := trim(COALESCE(p_client_name, ''));
  v_now TIMESTAMPTZ := COALESCE(p_now, NOW());
  v_row public.sync_schedules;
  v_flags JSONB;
  v_cur_slot JSONB;
  v_locked BOOLEAN := FALSE;
  v_locked_ts TIMESTAMPTZ := NULL;
  v_stored_tok TEXT := '';
  v_slot_val JSONB;
  v_next_flags JSONB;
BEGIN
  IF p_client_id IS NULL AND v_clean_name = '' THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'missing_client_identifier');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('sync_sched_flags:' || COALESCE(p_client_id::text, lower(v_clean_name)))
  );

  IF p_client_id IS NOT NULL THEN
    SELECT * INTO v_row
    FROM public.sync_schedules
    WHERE client_id = p_client_id
    LIMIT 1
    FOR UPDATE;
  END IF;

  IF v_row.id IS NULL AND v_clean_name <> '' THEN
    SELECT * INTO v_row
    FROM public.sync_schedules
    WHERE client_name = v_clean_name
    LIMIT 1
    FOR UPDATE;
  END IF;

  v_flags := CASE
    WHEN v_row.flags IS NOT NULL AND jsonb_typeof(v_row.flags) = 'object' THEN v_row.flags
    ELSE '{}'::jsonb
  END;

  IF p_op = 'acquire_lock' THEN
    IF p_domain NOT IN ('invoice', 'outgoings', 'expense', 'crm') THEN
      RETURN jsonb_build_object('ok', FALSE, 'reason', 'invalid_domain');
    END IF;

    IF v_row.id IS NOT NULL AND NOT COALESCE(p_force, FALSE) THEN
      v_cur_slot := COALESCE(v_flags->'sequence_locks'->p_domain, '{}'::jsonb);
      IF jsonb_typeof(v_cur_slot) = 'object' THEN
        v_locked := (
          lower(COALESCE(v_cur_slot->>'locked', '')) IN ('true', 'yes', 't', '1')
        );
      END IF;

      IF v_locked THEN
        BEGIN
          IF NULLIF(trim(COALESCE(v_cur_slot->>'locked_at', '')), '') IS NOT NULL THEN
            v_locked_ts := (v_cur_slot->>'locked_at')::timestamptz;
          END IF;
        EXCEPTION WHEN OTHERS THEN
          v_locked_ts := NULL;
        END;

        IF v_locked_ts IS NULL OR (EXTRACT(EPOCH FROM (v_now - v_locked_ts)) * 1000) <= COALESCE(p_stale_ms, 600000) THEN
          RETURN jsonb_build_object(
            'ok', FALSE,
            'alreadyLocked', TRUE,
            'reason', 'already_locked',
            'lockedAt', COALESCE(v_cur_slot->>'locked_at', '')
          );
        END IF;
      END IF;
    END IF;

    v_slot_val := COALESCE(p_slot, jsonb_build_object('locked', TRUE, 'locked_at', v_now::text));
    IF v_row.id IS NOT NULL THEN
      v_next_flags := CASE
        WHEN jsonb_typeof(v_flags->'sequence_locks') = 'object' THEN
          jsonb_set(v_flags, ARRAY['sequence_locks', p_domain], v_slot_val, TRUE)
        ELSE
          v_flags || jsonb_build_object('sequence_locks', jsonb_build_object(p_domain, v_slot_val))
      END;
      UPDATE public.sync_schedules
      SET flags = v_next_flags, updated_at = v_now
      WHERE id = v_row.id;
    ELSE
      IF v_clean_name = '' THEN
        RETURN jsonb_build_object('ok', FALSE, 'reason', 'missing_client_name');
      END IF;
      INSERT INTO public.sync_schedules (client_id, client_name, automation_enabled, flags, updated_at)
      VALUES (
        p_client_id,
        v_clean_name,
        TRUE,
        jsonb_build_object('sequence_locks', jsonb_build_object(p_domain, v_slot_val)),
        v_now
      )
      ON CONFLICT (client_name) DO UPDATE
      SET
        flags = CASE
          WHEN jsonb_typeof(COALESCE(public.sync_schedules.flags, '{}'::jsonb)->'sequence_locks') = 'object' THEN
            jsonb_set(COALESCE(public.sync_schedules.flags, '{}'::jsonb), ARRAY['sequence_locks', p_domain], v_slot_val, TRUE)
          ELSE
            COALESCE(public.sync_schedules.flags, '{}'::jsonb) || jsonb_build_object('sequence_locks', jsonb_build_object(p_domain, v_slot_val))
        END,
        updated_at = EXCLUDED.updated_at;
    END IF;

    RETURN jsonb_build_object('ok', TRUE);
  ELSIF p_op = 'release_lock' THEN
    IF p_domain NOT IN ('invoice', 'outgoings', 'expense', 'crm') THEN
      RETURN jsonb_build_object('ok', FALSE, 'reason', 'invalid_domain');
    END IF;

    IF v_row.id IS NOT NULL AND NOT COALESCE(p_force, FALSE) THEN
      v_stored_tok := COALESCE(v_flags->'sequence_locks'->p_domain->>'lock_token', '');
      IF v_stored_tok <> '' AND (COALESCE(p_expected_token, '') = '' OR v_stored_tok <> p_expected_token) THEN
        RETURN jsonb_build_object('ok', FALSE, 'reason', 'not_lock_owner');
      END IF;
    END IF;

    v_slot_val := COALESCE(p_slot, '{"locked":false,"locked_at":""}'::jsonb);
    IF v_row.id IS NOT NULL THEN
      v_next_flags := CASE
        WHEN jsonb_typeof(v_flags->'sequence_locks') = 'object' THEN
          jsonb_set(v_flags, ARRAY['sequence_locks', p_domain], v_slot_val, TRUE)
        ELSE
          v_flags || jsonb_build_object('sequence_locks', jsonb_build_object(p_domain, v_slot_val))
      END;
      UPDATE public.sync_schedules
      SET flags = v_next_flags, updated_at = v_now
      WHERE id = v_row.id;
    ELSE
      IF v_clean_name = '' THEN
        RETURN jsonb_build_object('ok', FALSE, 'reason', 'missing_client_name');
      END IF;
      INSERT INTO public.sync_schedules (client_id, client_name, automation_enabled, flags, updated_at)
      VALUES (
        p_client_id,
        v_clean_name,
        TRUE,
        jsonb_build_object('sequence_locks', jsonb_build_object(p_domain, v_slot_val)),
        v_now
      )
      ON CONFLICT (client_name) DO UPDATE
      SET
        flags = CASE
          WHEN jsonb_typeof(COALESCE(public.sync_schedules.flags, '{}'::jsonb)->'sequence_locks') = 'object' THEN
            jsonb_set(COALESCE(public.sync_schedules.flags, '{}'::jsonb), ARRAY['sequence_locks', p_domain], v_slot_val, TRUE)
          ELSE
            COALESCE(public.sync_schedules.flags, '{}'::jsonb) || jsonb_build_object('sequence_locks', jsonb_build_object(p_domain, v_slot_val))
        END,
        updated_at = EXCLUDED.updated_at;
    END IF;

    RETURN jsonb_build_object('ok', TRUE);
  ELSIF p_op = 'set_rolling_history' THEN
    IF p_domain NOT IN ('invoice', 'crm', 'expense') THEN
      RETURN jsonb_build_object('ok', FALSE, 'reason', 'invalid_domain');
    END IF;

    IF v_row.id IS NOT NULL THEN
      v_next_flags := CASE
        WHEN jsonb_typeof(v_flags->'rolling_exec_history') = 'object' THEN
          jsonb_set(v_flags, ARRAY['rolling_exec_history', p_domain], to_jsonb(COALESCE(p_history_json, '{}')), TRUE)
        ELSE
          v_flags || jsonb_build_object('rolling_exec_history', jsonb_build_object(p_domain, to_jsonb(COALESCE(p_history_json, '{}'))))
      END;
      UPDATE public.sync_schedules
      SET flags = v_next_flags, updated_at = v_now
      WHERE id = v_row.id;
    ELSE
      IF v_clean_name = '' THEN
        RETURN jsonb_build_object('ok', FALSE, 'reason', 'missing_client_name');
      END IF;
      INSERT INTO public.sync_schedules (client_id, client_name, automation_enabled, flags, updated_at)
      VALUES (
        p_client_id,
        v_clean_name,
        TRUE,
        jsonb_build_object('rolling_exec_history', jsonb_build_object(p_domain, to_jsonb(COALESCE(p_history_json, '{}')))),
        v_now
      )
      ON CONFLICT (client_name) DO UPDATE
      SET
        flags = CASE
          WHEN jsonb_typeof(COALESCE(public.sync_schedules.flags, '{}'::jsonb)->'rolling_exec_history') = 'object' THEN
            jsonb_set(COALESCE(public.sync_schedules.flags, '{}'::jsonb), ARRAY['rolling_exec_history', p_domain], to_jsonb(COALESCE(p_history_json, '{}')), TRUE)
          ELSE
            COALESCE(public.sync_schedules.flags, '{}'::jsonb) || jsonb_build_object('rolling_exec_history', jsonb_build_object(p_domain, to_jsonb(COALESCE(p_history_json, '{}'))))
        END,
        updated_at = EXCLUDED.updated_at;
    END IF;

    RETURN jsonb_build_object('ok', TRUE);
  END IF;

  RETURN jsonb_build_object('ok', FALSE, 'reason', 'invalid_op');
END;
$$;

REVOKE ALL ON FUNCTION public.patch_sync_schedule_flags_tx(UUID, TEXT, TEXT, TEXT, JSONB, TEXT, BOOLEAN, BIGINT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.patch_sync_schedule_flags_tx(UUID, TEXT, TEXT, TEXT, JSONB, TEXT, BOOLEAN, BIGINT, TEXT, TIMESTAMPTZ) TO postgres, service_role;
