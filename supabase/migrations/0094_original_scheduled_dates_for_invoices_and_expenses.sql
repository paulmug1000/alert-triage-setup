-- ============================================================================
-- MIGRATION 0094: Original Scheduled Dates for Job Invoices & Expenses
-- ============================================================================
-- Additive, idempotent migration storing structured original scheduled dates
-- before stale-roll automation shifts `send_date` / `received_date`:
--   1. `public.pulse_job_invoices.original_send_date` (YYYY-MM-DD, '' when unset)
--   2. `public.pulse_job_expenses.original_received_date` (YYYY-MM-DD, '' when unset)
--   3. Updates `public.save_job_with_children_tx(...)` (verbatim copy from
--      0092_audit_2week_rpc_and_schema_hardening.sql plus the 2 new columns).
--
-- Security invariants (`AGENTS.md` Rule 15):
--   - SECURITY DEFINER with pinned `search_path = public, pg_temp`
--   - Revoked from PUBLIC, anon, authenticated; granted to postgres, service_role
-- ============================================================================

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS original_send_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS original_received_date TEXT NOT NULL DEFAULT '';

-- ----------------------------------------------------------------------------
-- Updated `save_job_with_children_tx` (verbatim from 0092 + original_*_date)
-- ----------------------------------------------------------------------------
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
      exclude_from_bookings,
      exclude_from_bookings_reason,
      bookings_baseline_revenue,
      bookings_baseline_income,
      bookings_baseline_months,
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
      COALESCE(v_job_in.exclude_from_bookings, FALSE),
      COALESCE(v_job_in.exclude_from_bookings_reason, ''),
      v_job_in.bookings_baseline_revenue,
      v_job_in.bookings_baseline_income,
      v_job_in.bookings_baseline_months,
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
      exclude_from_bookings = CASE WHEN p_job_row ? 'exclude_from_bookings' THEN COALESCE(v_job_in.exclude_from_bookings, FALSE) ELSE exclude_from_bookings END,
      exclude_from_bookings_reason = CASE WHEN p_job_row ? 'exclude_from_bookings_reason' THEN COALESCE(v_job_in.exclude_from_bookings_reason, '') ELSE exclude_from_bookings_reason END,
      bookings_baseline_revenue = CASE WHEN p_job_row ? 'bookings_baseline_revenue' THEN v_job_in.bookings_baseline_revenue ELSE bookings_baseline_revenue END,
      bookings_baseline_income = CASE WHEN p_job_row ? 'bookings_baseline_income' THEN v_job_in.bookings_baseline_income ELSE bookings_baseline_income END,
      bookings_baseline_months = CASE WHEN p_job_row ? 'bookings_baseline_months' THEN v_job_in.bookings_baseline_months ELSE bookings_baseline_months END,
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
      v_payload := CASE WHEN jsonb_typeof(v_elem->'payload') = 'object' THEN v_elem->'payload' ELSE '{}'::jsonb END;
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
        original_send_date = CASE WHEN v_payload ? 'original_send_date' THEN COALESCE(v_inv_in.original_send_date, '') ELSE original_send_date END,
        days_to_pay = CASE WHEN v_payload ? 'days_to_pay' THEN v_inv_in.days_to_pay ELSE days_to_pay END,
        status = COALESCE(v_inv_in.status, ''),
        cost_month = COALESCE(v_inv_in.cost_month, ''),
        description = COALESCE(v_inv_in.description, ''),
        is_placeholder = COALESCE(v_inv_in.is_placeholder, FALSE),
        terms_due_date = CASE WHEN v_payload ? 'terms_due_date' THEN COALESCE(v_inv_in.terms_due_date, '') ELSE terms_due_date END,
        terms_days_to_pay = CASE WHEN v_payload ? 'terms_days_to_pay' THEN v_inv_in.terms_days_to_pay ELSE terms_days_to_pay END,
        predicted_payment_date = CASE WHEN v_payload ? 'predicted_payment_date' THEN COALESCE(v_inv_in.predicted_payment_date, '') ELSE predicted_payment_date END,
        predicted_days_to_pay = CASE WHEN v_payload ? 'predicted_days_to_pay' THEN v_inv_in.predicted_days_to_pay ELSE predicted_days_to_pay END,
        override_payment_date = CASE WHEN v_payload ? 'override_payment_date' THEN COALESCE(v_inv_in.override_payment_date, '') ELSE override_payment_date END,
        override_note = CASE WHEN v_payload ? 'override_note' THEN COALESCE(v_inv_in.override_note, '') ELSE override_note END,
        override_status = CASE WHEN v_payload ? 'override_status' THEN COALESCE(v_inv_in.override_status, '') ELSE override_status END,
        override_set_by = CASE WHEN v_payload ? 'override_set_by' THEN COALESCE(v_inv_in.override_set_by, '') ELSE override_set_by END,
        override_set_at = CASE WHEN v_payload ? 'override_set_at' THEN v_inv_in.override_set_at ELSE override_set_at END,
        payment_date_source = CASE WHEN v_payload ? 'payment_date_source' THEN COALESCE(v_inv_in.payment_date_source, '') ELSE payment_date_source END,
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
        original_send_date,
        days_to_pay,
        status,
        cost_month,
        description,
        is_placeholder,
        terms_due_date,
        terms_days_to_pay,
        predicted_payment_date,
        predicted_days_to_pay,
        override_payment_date,
        override_note,
        override_status,
        override_set_by,
        override_set_at,
        payment_date_source,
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
        COALESCE(rec.original_send_date, ''),
        rec.days_to_pay,
        COALESCE(rec.status, ''),
        COALESCE(rec.cost_month, ''),
        COALESCE(rec.description, ''),
        COALESCE(rec.is_placeholder, FALSE),
        COALESCE(rec.terms_due_date, ''),
        rec.terms_days_to_pay,
        COALESCE(rec.predicted_payment_date, ''),
        rec.predicted_days_to_pay,
        COALESCE(rec.override_payment_date, ''),
        COALESCE(rec.override_note, ''),
        COALESCE(rec.override_status, ''),
        COALESCE(rec.override_set_by, ''),
        rec.override_set_at,
        COALESCE(rec.payment_date_source, ''),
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
      v_payload := CASE WHEN jsonb_typeof(v_elem->'payload') = 'object' THEN v_elem->'payload' ELSE '{}'::jsonb END;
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
        original_received_date = CASE WHEN v_payload ? 'original_received_date' THEN COALESCE(v_exp_in.original_received_date, '') ELSE original_received_date END,
        days_to_pay = CASE WHEN v_payload ? 'days_to_pay' THEN v_exp_in.days_to_pay ELSE days_to_pay END,
        status = COALESCE(v_exp_in.status, ''),
        external_app_id = COALESCE(v_exp_in.external_app_id, ''),
        is_placeholder = COALESCE(v_exp_in.is_placeholder, FALSE),
        terms_due_date = CASE WHEN v_payload ? 'terms_due_date' THEN COALESCE(v_exp_in.terms_due_date, '') ELSE terms_due_date END,
        terms_days_to_pay = CASE WHEN v_payload ? 'terms_days_to_pay' THEN v_exp_in.terms_days_to_pay ELSE terms_days_to_pay END,
        override_payment_date = CASE WHEN v_payload ? 'override_payment_date' THEN COALESCE(v_exp_in.override_payment_date, '') ELSE override_payment_date END,
        override_note = CASE WHEN v_payload ? 'override_note' THEN COALESCE(v_exp_in.override_note, '') ELSE override_note END,
        override_status = CASE WHEN v_payload ? 'override_status' THEN COALESCE(v_exp_in.override_status, '') ELSE override_status END,
        override_set_by = CASE WHEN v_payload ? 'override_set_by' THEN COALESCE(v_exp_in.override_set_by, '') ELSE override_set_by END,
        override_set_at = CASE WHEN v_payload ? 'override_set_at' THEN v_exp_in.override_set_at ELSE override_set_at END,
        payment_date_source = CASE WHEN v_payload ? 'payment_date_source' THEN COALESCE(v_exp_in.payment_date_source, '') ELSE payment_date_source END,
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
        original_received_date,
        days_to_pay,
        status,
        external_app_id,
        is_placeholder,
        terms_due_date,
        terms_days_to_pay,
        override_payment_date,
        override_note,
        override_status,
        override_set_by,
        override_set_at,
        payment_date_source,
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
        COALESCE(rec.original_received_date, ''),
        rec.days_to_pay,
        COALESCE(rec.status, ''),
        COALESCE(rec.external_app_id, ''),
        COALESCE(rec.is_placeholder, FALSE),
        COALESCE(rec.terms_due_date, ''),
        rec.terms_days_to_pay,
        COALESCE(rec.override_payment_date, ''),
        COALESCE(rec.override_note, ''),
        COALESCE(rec.override_status, ''),
        COALESCE(rec.override_set_by, ''),
        rec.override_set_at,
        COALESCE(rec.payment_date_source, ''),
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
