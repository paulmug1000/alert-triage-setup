-- ============================================================================
-- MIGRATION 0092: 14-Day Code Audit RPC & Schema Hardening
-- ============================================================================
-- Additive, idempotent, self-contained migration addressing verified findings:
--   0. Prerequisite top-level columns (`tenant_key_info.opening_cash_balance`,
--      plus idempotent 0068/0073 AR/AP timing columns so RPC definitions never
--      fail with 42703 on partially migrated environments).
--   1. `save_job_with_children_tx`: adds all 10 AR (`0068`) timing columns on
--      `pulse_job_invoices` and all 8 AP (`0073`) timing columns on
--      `pulse_job_expenses` (using `CASE WHEN v_payload ? '<col>'` on UPDATE
--      so callers omitting them never wipe existing typed columns).
--   2. `apply_tax_bill_and_cash_sync_tx`: acquires both `:tax_bills_sync` and
--      `:cash_adj_compile` advisory locks in fixed order so concurrent cash
--      cell compilation and tax bill updates serialize cleanly.
--   3. `replace_client_domain_discrepancies_tx`: acquires domain-wide lock
--      `:disc:<domain>` first so full-domain (`p_crm_mode IS NULL`) and
--      mode-scoped replaces never race.
--   4. `replace_payment_tranches_tx` & `replace_payment_tranches_and_parent_tx`:
--      enforces `p_domain` <-> `p_fk_col` pairing, validates parent row belongs
--      to `p_client_id`, pins all three parent FK columns in INSERT, and
--      supports optional formula-key clears in `p_parent_patch`.
--   5. `allocate_supplier_bill_tx`: guards `monthly_ym_amounts` against JSONB
--      `'null'::jsonb` overwrite and merges keys safely, and adds all 8/7
--      `0073` AP timing columns on `pulse_job_expenses` /
--      `pulse_contractor_entries` inserts.
--
-- Security invariants (`AGENTS.md` Rule 15):
--   - SECURITY DEFINER with pinned `search_path = public, pg_temp`
--   - Revoked from PUBLIC, anon, authenticated; granted to postgres, service_role
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 0. Prerequisite top-level columns (idempotent)
-- ----------------------------------------------------------------------------
ALTER TABLE public.tenant_key_info
  ADD COLUMN IF NOT EXISTS opening_cash_balance NUMERIC(14,2) DEFAULT NULL;

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS terms_due_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS terms_days_to_pay INTEGER DEFAULT NULL;

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS predicted_payment_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS predicted_days_to_pay INTEGER DEFAULT NULL;

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS override_payment_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS override_note TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS override_status TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS override_set_by TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS override_set_at TIMESTAMPTZ DEFAULT NULL;

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS payment_date_source TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS terms_due_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS terms_days_to_pay INTEGER DEFAULT NULL;

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS override_payment_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS override_note TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS override_status TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS override_set_by TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS override_set_at TIMESTAMPTZ DEFAULT NULL;

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS payment_date_source TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS terms_due_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS override_payment_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS override_note TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS override_status TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS override_set_by TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS override_set_at TIMESTAMPTZ DEFAULT NULL;

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS payment_date_source TEXT NOT NULL DEFAULT '';

-- ----------------------------------------------------------------------------
-- 1. Hardened `save_job_with_children_tx` (preserves 0088 + 0068/0073 cols)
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

-- ----------------------------------------------------------------------------
-- 2. Hardened `apply_tax_bill_and_cash_sync_tx` (serializes with cash compile)
-- ----------------------------------------------------------------------------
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

  -- Fixed lock ordering across tax bill sync + cash adjustment compiler
  PERFORM pg_advisory_xact_lock(
    hashtext(p_client_id::text || ':tax_bills_sync')
  );
  PERFORM pg_advisory_xact_lock(
    hashtext(p_client_id::text || ':cash_adj_compile')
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

-- ----------------------------------------------------------------------------
-- 3. Hardened `replace_client_domain_discrepancies_tx` (domain-wide lock)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.replace_client_domain_discrepancies_tx(
  p_client_id UUID,
  p_domain TEXT,
  p_crm_mode TEXT DEFAULT NULL,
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
  IF p_domain IS NULL OR p_domain NOT IN ('inv', 'dir', 'crm') THEN
    RAISE EXCEPTION 'p_domain must be one of inv, dir, crm';
  END IF;
  IF p_crm_mode IS NOT NULL AND p_crm_mode NOT IN ('', 'Pipeline', 'Confirmed') THEN
    RAISE EXCEPTION 'p_crm_mode is invalid';
  END IF;

  -- Always acquire domain-wide lock first so full-domain and mode-scoped replaces serialize
  PERFORM pg_advisory_xact_lock(
    hashtext(p_client_id::text || ':disc:' || p_domain)
  );
  IF p_crm_mode IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(
      hashtext(p_client_id::text || ':disc:' || p_domain || ':' || p_crm_mode)
    );
  END IF;

  DELETE FROM public.pulse_discrepancies
  WHERE client_id = p_client_id
    AND domain = p_domain
    AND (p_crm_mode IS NULL OR crm_mode = p_crm_mode);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  IF p_rows IS NOT NULL
     AND jsonb_typeof(p_rows) = 'array'
     AND jsonb_array_length(p_rows) > 0 THEN
    INSERT INTO public.pulse_discrepancies (
      client_id,
      client_name,
      domain,
      crm_mode,
      side,
      row_index,
      entity_key,
      job_id,
      job_invoice_id,
      job_expense_id,
      outgoing_item_id,
      contractor_entry_id,
      retainer_period_id,
      accounting_id,
      crm_deal_id,
      is_flagged,
      discrepancy_flags,
      app_snapshot,
      pulse_snapshot,
      action_payload,
      ignored,
      computed_at,
      entity_type,
      period_ym
    )
    SELECT
      p_client_id,
      COALESCE(rec.client_name, ''),
      p_domain,
      COALESCE(rec.crm_mode, ''),
      COALESCE(rec.side, 'meta'),
      COALESCE(rec.row_index, 0),
      COALESCE(rec.entity_key, ''),
      rec.job_id,
      rec.job_invoice_id,
      rec.job_expense_id,
      rec.outgoing_item_id,
      rec.contractor_entry_id,
      rec.retainer_period_id,
      rec.accounting_id,
      rec.crm_deal_id,
      COALESCE(rec.is_flagged, FALSE),
      COALESCE(rec.discrepancy_flags, '{}'::jsonb),
      COALESCE(rec.app_snapshot, '{}'::jsonb),
      COALESCE(rec.pulse_snapshot, '{}'::jsonb),
      COALESCE(rec.action_payload, '{}'::jsonb),
      COALESCE(rec.ignored, FALSE),
      COALESCE(rec.computed_at, NOW()),
      rec.entity_type,
      rec.period_ym
    FROM jsonb_to_recordset(p_rows) AS rec(
      client_name TEXT,
      crm_mode TEXT,
      side TEXT,
      row_index INTEGER,
      entity_key TEXT,
      job_id UUID,
      job_invoice_id UUID,
      job_expense_id UUID,
      outgoing_item_id UUID,
      contractor_entry_id UUID,
      retainer_period_id UUID,
      accounting_id UUID,
      crm_deal_id UUID,
      is_flagged BOOLEAN,
      discrepancy_flags JSONB,
      app_snapshot JSONB,
      pulse_snapshot JSONB,
      action_payload JSONB,
      ignored BOOLEAN,
      computed_at TIMESTAMPTZ,
      entity_type TEXT,
      period_ym TEXT
    );
    GET DIAGNOSTICS v_inserted = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'deletedCount', v_deleted,
    'insertedCount', v_inserted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.replace_client_domain_discrepancies_tx(UUID, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_client_domain_discrepancies_tx(UUID, TEXT, TEXT, JSONB) TO postgres, service_role;

-- ----------------------------------------------------------------------------
-- 4. Hardened `replace_payment_tranches_tx` & `_and_parent_tx`
-- ----------------------------------------------------------------------------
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
  v_parent_exists BOOLEAN := FALSE;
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
  IF (p_domain = 'ar_invoice' AND p_fk_col <> 'job_invoice_id')
     OR (p_domain = 'ap_job_expense' AND p_fk_col <> 'job_expense_id')
     OR (p_domain = 'ap_contractor_entry' AND p_fk_col <> 'contractor_entry_id') THEN
    RAISE EXCEPTION 'p_domain (%) does not match p_fk_col (%)', p_domain, p_fk_col;
  END IF;

  IF p_fk_col = 'job_invoice_id' THEN
    SELECT EXISTS(
      SELECT 1 FROM public.pulse_job_invoices
      WHERE id = p_parent_id AND client_id = p_client_id
    ) INTO v_parent_exists;
  ELSIF p_fk_col = 'job_expense_id' THEN
    SELECT EXISTS(
      SELECT 1 FROM public.pulse_job_expenses
      WHERE id = p_parent_id AND client_id = p_client_id
    ) INTO v_parent_exists;
  ELSE
    SELECT EXISTS(
      SELECT 1 FROM public.pulse_contractor_entries
      WHERE id = p_parent_id AND client_id = p_client_id
    ) INTO v_parent_exists;
  END IF;
  IF NOT v_parent_exists THEN
    RAISE EXCEPTION 'Parent % (%) not found for client %', p_fk_col, p_parent_id, p_client_id;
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
      CASE WHEN p_fk_col = 'job_invoice_id' THEN p_parent_id ELSE NULL END,
      CASE WHEN p_fk_col = 'job_expense_id' THEN p_parent_id ELSE NULL END,
      CASE WHEN p_fk_col = 'contractor_entry_id' THEN p_parent_id ELSE NULL END,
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
  v_parent_exists BOOLEAN := FALSE;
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
  IF (p_domain = 'ar_invoice' AND p_fk_col <> 'job_invoice_id')
     OR (p_domain = 'ap_job_expense' AND p_fk_col <> 'job_expense_id')
     OR (p_domain = 'ap_contractor_entry' AND p_fk_col <> 'contractor_entry_id') THEN
    RAISE EXCEPTION 'p_domain (%) does not match p_fk_col (%)', p_domain, p_fk_col;
  END IF;

  IF p_fk_col = 'job_invoice_id' THEN
    SELECT EXISTS(
      SELECT 1 FROM public.pulse_job_invoices
      WHERE id = p_parent_id AND client_id = p_client_id
    ) INTO v_parent_exists;
  ELSIF p_fk_col = 'job_expense_id' THEN
    SELECT EXISTS(
      SELECT 1 FROM public.pulse_job_expenses
      WHERE id = p_parent_id AND client_id = p_client_id
    ) INTO v_parent_exists;
  ELSE
    SELECT EXISTS(
      SELECT 1 FROM public.pulse_contractor_entries
      WHERE id = p_parent_id AND client_id = p_client_id
    ) INTO v_parent_exists;
  END IF;
  IF NOT v_parent_exists THEN
    RAISE EXCEPTION 'Parent % (%) not found for client %', p_fk_col, p_parent_id, p_client_id;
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
      CASE WHEN p_fk_col = 'job_invoice_id' THEN p_parent_id ELSE NULL END,
      CASE WHEN p_fk_col = 'job_expense_id' THEN p_parent_id ELSE NULL END,
      CASE WHEN p_fk_col = 'contractor_entry_id' THEN p_parent_id ELSE NULL END,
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
        custom_formulas = CASE WHEN p_parent_patch ? 'custom_formulas' AND jsonb_typeof(p_parent_patch->'custom_formulas') = 'object' THEN p_parent_patch->'custom_formulas' ELSE custom_formulas END,
        field_formulas = CASE WHEN p_parent_patch ? 'field_formulas' AND jsonb_typeof(p_parent_patch->'field_formulas') = 'object' THEN p_parent_patch->'field_formulas' ELSE field_formulas END,
        semantic_formulas = CASE WHEN p_parent_patch ? 'semantic_formulas' AND jsonb_typeof(p_parent_patch->'semantic_formulas') = 'object' THEN p_parent_patch->'semantic_formulas' ELSE semantic_formulas END,
        updated_at = NOW()
      WHERE client_id = p_client_id
        AND id = p_parent_id;
      GET DIAGNOSTICS v_parent_updated = ROW_COUNT;
    ELSIF p_domain = 'ap_job_expense' THEN
      UPDATE public.pulse_job_expenses
      SET
        days_to_pay = CASE WHEN p_parent_patch ? 'days_to_pay' THEN (p_parent_patch->>'days_to_pay')::integer ELSE days_to_pay END,
        raw_cells = CASE WHEN p_parent_patch ? 'raw_cells' THEN p_parent_patch->'raw_cells' ELSE raw_cells END,
        custom_formulas = CASE WHEN p_parent_patch ? 'custom_formulas' AND jsonb_typeof(p_parent_patch->'custom_formulas') = 'object' THEN p_parent_patch->'custom_formulas' ELSE custom_formulas END,
        field_formulas = CASE WHEN p_parent_patch ? 'field_formulas' AND jsonb_typeof(p_parent_patch->'field_formulas') = 'object' THEN p_parent_patch->'field_formulas' ELSE field_formulas END,
        semantic_formulas = CASE WHEN p_parent_patch ? 'semantic_formulas' AND jsonb_typeof(p_parent_patch->'semantic_formulas') = 'object' THEN p_parent_patch->'semantic_formulas' ELSE semantic_formulas END,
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

-- ----------------------------------------------------------------------------
-- 5. Hardened `allocate_supplier_bill_tx` (safe JSONB merge + 0073 cols)
-- ----------------------------------------------------------------------------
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
        terms_due_date,
        terms_days_to_pay,
        override_payment_date,
        override_note,
        override_status,
        override_set_by,
        override_set_at,
        payment_date_source,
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
        COALESCE(rec.terms_due_date, ''),
        rec.terms_days_to_pay,
        COALESCE(rec.override_payment_date, ''),
        COALESCE(rec.override_note, ''),
        COALESCE(rec.override_status, ''),
        COALESCE(rec.override_set_by, ''),
        rec.override_set_at,
        COALESCE(rec.payment_date_source, ''),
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
        terms_due_date,
        override_payment_date,
        override_note,
        override_status,
        override_set_by,
        override_set_at,
        payment_date_source,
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
        COALESCE(rec.terms_due_date, ''),
        COALESCE(rec.override_payment_date, ''),
        COALESCE(rec.override_note, ''),
        COALESCE(rec.override_status, ''),
        COALESCE(rec.override_set_by, ''),
        rec.override_set_at,
        COALESCE(rec.payment_date_source, ''),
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
      IF jsonb_typeof(v_elem->'monthly_ym_amounts') = 'object' THEN
        UPDATE public.pulse_outgoing_items
        SET monthly_ym_amounts = (
              CASE WHEN jsonb_typeof(monthly_ym_amounts) = 'object' THEN monthly_ym_amounts ELSE '{}'::jsonb END
            ) || (v_elem->'monthly_ym_amounts'),
            updated_at = NOW()
        WHERE client_id = p_client_id
          AND id = (v_elem->>'id')::uuid;
      END IF;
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
              CASE WHEN jsonb_typeof(monthly_ym_amounts) = 'object' THEN monthly_ym_amounts ELSE '{}'::jsonb END,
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

NOTIFY pgrst, 'reload schema';
