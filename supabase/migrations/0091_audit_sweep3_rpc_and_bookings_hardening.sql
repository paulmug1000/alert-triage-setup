-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0091: AUDIT SWEEP 3 RPC & BOOKINGS HARDENING
-- ============================================================================
-- Additive, idempotent migration addressing findings from the 48-hour audit:
--   1. `public.save_job_with_children_tx`:
--      - Persist the 5 migration-0088 booking columns (`exclude_from_bookings`,
--        `exclude_from_bookings_reason`, `bookings_baseline_revenue`,
--        `bookings_baseline_income`, `bookings_baseline_months`) on INSERT and
--        conditionally on UPDATE (only when present in `p_job_row` so legacy
--        callers never wipe existing exclusions/baselines).
--      - Guard child `v_payload` in `p_inv_updates` / `p_exp_updates` with
--        `jsonb_typeof(v_elem->'payload') = 'object'` so `{"payload": null}`
--        cannot crash `jsonb_populate_record`.
--   2. `public.patch_sync_schedule_flags_tx`:
--      - Resolve canonical `(client_id, client_name)` from `public.clients`
--        BEFORE computing the advisory lock key so callers passing `clientId`
--        vs `clientName`-only serialize on the exact same lock key.
--      - Avoid inserting a phantom `sync_schedules` row in `release_lock` when
--        no row exists yet.
--      - Add `p_op = 'merge_flags'` for atomic JSONB merges (preserving active
--        `sequence_locks.<domain>.lock_token` values on stale force-clears).
--   3. `public.patch_system_config_jsonb_tx`:
--      - Filter `p_nested_deletes` array elements to JSON strings only (and
--        skip prototype-pollution keys) so JSON `null` never propagates SQL
--        `NULL` into `v_cur`.
--   4. Idempotent `0088` backfill & `effective_ym` CHECK tightening:
--      - Backfill `pulse_jobs.extra_fields->'_bookingsMeta'` into the 5 typed
--        columns on `pulse_jobs` and `extra_fields->'_bookingAdjustments'`
--        into `public.pulse_booking_adjustments` (`ON CONFLICT (id) DO NOTHING`).
--      - Tighten `pulse_booking_adjustments_effective_ym_check` to valid months
--        `01`–`12`.
-- ============================================================================

-- 0. Ensure Migration 0088 prerequisite table, RLS & pulse_jobs columns exist
--    (idempotent so this migration succeeds even if 0088 has not yet been run)
CREATE TABLE IF NOT EXISTS public.pulse_booking_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  job_id UUID REFERENCES public.pulse_jobs(id) ON DELETE SET NULL,
  retainer_series_id UUID REFERENCES public.pulse_retainer_series(id) ON DELETE SET NULL,
  tab_type TEXT NOT NULL DEFAULT 'confirmed' CHECK (tab_type IN ('confirmed', 'pipeline')),
  customer_name TEXT NOT NULL DEFAULT '',
  job_name TEXT NOT NULL DEFAULT '',
  job_type TEXT NOT NULL DEFAULT 'Retainer',
  adjustment_kind TEXT NOT NULL CHECK (adjustment_kind IN ('addition', 'reduction')),
  reason_code TEXT NOT NULL DEFAULT 'other' CHECK (reason_code IN (
    'retainer_extension',
    'retainer_rolling_conversion',
    'rate_uplift',
    'monthly_override_up',
    'pause_resumed',
    'project_scope_increase',
    'retainer_ended_early',
    'paused_months',
    'rate_reduction',
    'monthly_override_down',
    'project_reduction',
    'project_cancelled',
    'retainer_cancelled',
    'other'
  )),
  reason_label TEXT NOT NULL DEFAULT '',
  effective_date TEXT NOT NULL DEFAULT '',
  effective_ym TEXT NOT NULL CHECK (effective_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  revenue_delta NUMERIC(14,2) NOT NULL DEFAULT 0,
  income_delta NUMERIC(14,2) NOT NULL DEFAULT 0,
  lead_source TEXT NOT NULL DEFAULT '',
  original_lead_source TEXT NOT NULL DEFAULT '',
  months_delta INTEGER NOT NULL DEFAULT 0,
  source_origin TEXT NOT NULL DEFAULT 'portal' CHECK (source_origin IN (
    'portal',
    'pma',
    'sheet_bridge',
    'crm_sync',
    'retainer_lifecycle',
    'manual'
  )),
  is_ignored BOOLEAN NOT NULL DEFAULT FALSE,
  ignore_reason TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pulse_booking_adj_client_ym
  ON public.pulse_booking_adjustments (client_id, effective_ym);

CREATE INDEX IF NOT EXISTS idx_pulse_booking_adj_job_id
  ON public.pulse_booking_adjustments (job_id)
  WHERE job_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_booking_adj_series_id
  ON public.pulse_booking_adjustments (retainer_series_id)
  WHERE retainer_series_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_pulse_booking_adjustments_updated_at ON public.pulse_booking_adjustments;
CREATE TRIGGER trg_pulse_booking_adjustments_updated_at
  BEFORE UPDATE ON public.pulse_booking_adjustments
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_booking_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_booking_adjustments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_booking_adjustments_deny_all_anon ON public.pulse_booking_adjustments;
CREATE POLICY pulse_booking_adjustments_deny_all_anon
  ON public.pulse_booking_adjustments
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_booking_adjustments FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_booking_adjustments TO postgres, service_role;

ALTER TABLE public.pulse_jobs
  ADD COLUMN IF NOT EXISTS exclude_from_bookings BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.pulse_jobs
  ADD COLUMN IF NOT EXISTS exclude_from_bookings_reason TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_jobs
  ADD COLUMN IF NOT EXISTS bookings_baseline_revenue NUMERIC(14,2);

ALTER TABLE public.pulse_jobs
  ADD COLUMN IF NOT EXISTS bookings_baseline_income NUMERIC(14,2);

ALTER TABLE public.pulse_jobs
  ADD COLUMN IF NOT EXISTS bookings_baseline_months INTEGER;

-- 1. Hardened atomic job + invoice/expense child slot mutation (includes 0088 cols)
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

-- 2. Canonical advisory-locked sync_schedules.flags JSONB RPC + merge_flags op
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
  v_cid UUID := p_client_id;
  v_cname TEXT := '';
  v_eff_name TEXT := '';
  v_now TIMESTAMPTZ := COALESCE(p_now, NOW());
  v_row public.sync_schedules;
  v_flags JSONB;
  v_cur_slot JSONB;
  v_locked BOOLEAN := FALSE;
  v_locked_ts TIMESTAMPTZ := NULL;
  v_stored_tok TEXT := '';
  v_slot_val JSONB;
  v_next_flags JSONB;
  v_k TEXT;
  v_v JSONB;
  v_dom TEXT;
  v_dom_val JSONB;
  v_existing_locks JSONB;
  v_existing_dom JSONB;
  v_dom_locked BOOLEAN;
  v_existing_tok TEXT;
BEGIN
  IF p_client_id IS NULL AND v_clean_name = '' THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'missing_client_identifier');
  END IF;

  -- Canonicalize (client_id, client_name) before hashing advisory lock key
  SELECT c.id, c.client_name
    INTO v_cid, v_cname
  FROM public.clients c
  WHERE (p_client_id IS NOT NULL AND c.id = p_client_id)
     OR (v_clean_name <> '' AND lower(c.client_name) = lower(v_clean_name))
  ORDER BY CASE WHEN p_client_id IS NOT NULL AND c.id = p_client_id THEN 0 ELSE 1 END
  LIMIT 1;

  v_cid := COALESCE(v_cid, p_client_id);
  v_eff_name := COALESCE(NULLIF(trim(COALESCE(v_cname, '')), ''), v_clean_name);

  PERFORM pg_advisory_xact_lock(
    hashtext('sync_sched_flags:' || COALESCE(v_cid::text, lower(v_eff_name)))
  );

  IF v_cid IS NOT NULL THEN
    SELECT * INTO v_row
    FROM public.sync_schedules
    WHERE client_id = v_cid
    LIMIT 1
    FOR UPDATE;
  END IF;

  IF v_row.id IS NULL AND v_eff_name <> '' THEN
    SELECT * INTO v_row
    FROM public.sync_schedules
    WHERE lower(client_name) = lower(v_eff_name)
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
      IF v_eff_name = '' THEN
        RETURN jsonb_build_object('ok', FALSE, 'reason', 'missing_client_name');
      END IF;
      INSERT INTO public.sync_schedules (client_id, client_name, automation_enabled, flags, updated_at)
      VALUES (
        v_cid,
        v_eff_name,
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

    IF v_row.id IS NULL THEN
      RETURN jsonb_build_object('ok', TRUE);
    END IF;

    IF NOT COALESCE(p_force, FALSE) THEN
      v_stored_tok := COALESCE(v_flags->'sequence_locks'->p_domain->>'lock_token', '');
      IF v_stored_tok <> '' AND (COALESCE(p_expected_token, '') = '' OR v_stored_tok <> p_expected_token) THEN
        RETURN jsonb_build_object('ok', FALSE, 'reason', 'not_lock_owner');
      END IF;
    END IF;

    v_slot_val := COALESCE(p_slot, '{"locked":false,"locked_at":""}'::jsonb);
    v_next_flags := CASE
      WHEN jsonb_typeof(v_flags->'sequence_locks') = 'object' THEN
        jsonb_set(v_flags, ARRAY['sequence_locks', p_domain], v_slot_val, TRUE)
      ELSE
        v_flags || jsonb_build_object('sequence_locks', jsonb_build_object(p_domain, v_slot_val))
    END;
    UPDATE public.sync_schedules
    SET flags = v_next_flags, updated_at = v_now
    WHERE id = v_row.id;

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
      IF v_eff_name = '' THEN
        RETURN jsonb_build_object('ok', FALSE, 'reason', 'missing_client_name');
      END IF;
      INSERT INTO public.sync_schedules (client_id, client_name, automation_enabled, flags, updated_at)
      VALUES (
        v_cid,
        v_eff_name,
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
  ELSIF p_op = 'merge_flags' THEN
    IF p_slot IS NULL OR jsonb_typeof(p_slot) <> 'object' THEN
      RETURN jsonb_build_object('ok', FALSE, 'reason', 'invalid_flags_patch');
    END IF;

    v_next_flags := v_flags;
    FOR v_k, v_v IN SELECT key, value FROM jsonb_each(p_slot) LOOP
      IF v_k IN ('__proto__', 'constructor', 'prototype') THEN
        CONTINUE;
      END IF;
      IF v_k = 'sequence_locks' AND jsonb_typeof(v_v) = 'object' THEN
        v_existing_locks := CASE
          WHEN jsonb_typeof(v_next_flags->'sequence_locks') = 'object' THEN v_next_flags->'sequence_locks'
          ELSE '{}'::jsonb
        END;
        FOR v_dom, v_dom_val IN SELECT key, value FROM jsonb_each(v_v) LOOP
          IF v_dom NOT IN ('invoice', 'outgoings', 'expense', 'crm') OR jsonb_typeof(v_dom_val) <> 'object' THEN
            CONTINUE;
          END IF;
          v_existing_dom := CASE
            WHEN jsonb_typeof(v_existing_locks->v_dom) = 'object' THEN v_existing_locks->v_dom
            ELSE '{}'::jsonb
          END;
          v_dom_locked := lower(COALESCE(v_dom_val->>'locked', '')) IN ('true', 'yes', 't', '1');
          v_existing_tok := COALESCE(v_existing_dom->>'lock_token', '');
          IF v_dom_locked AND NOT (v_dom_val ? 'lock_token') AND v_existing_tok <> '' THEN
            v_dom_val := jsonb_set(v_dom_val, '{lock_token}', to_jsonb(v_existing_tok), TRUE);
          END IF;
          v_existing_locks := jsonb_set(v_existing_locks, ARRAY[v_dom], v_dom_val, TRUE);
        END LOOP;
        v_next_flags := jsonb_set(v_next_flags, ARRAY['sequence_locks'], v_existing_locks, TRUE);
      ELSE
        v_next_flags := jsonb_set(v_next_flags, ARRAY[v_k], v_v, TRUE);
      END IF;
    END LOOP;

    IF v_row.id IS NOT NULL THEN
      UPDATE public.sync_schedules
      SET flags = v_next_flags, updated_at = v_now
      WHERE id = v_row.id;
    ELSE
      IF v_eff_name = '' THEN
        RETURN jsonb_build_object('ok', FALSE, 'reason', 'missing_client_name');
      END IF;
      INSERT INTO public.sync_schedules (client_id, client_name, automation_enabled, flags, updated_at)
      VALUES (v_cid, v_eff_name, TRUE, v_next_flags, v_now)
      ON CONFLICT (client_name) DO UPDATE
      SET flags = COALESCE(public.sync_schedules.flags, '{}'::jsonb) || EXCLUDED.flags,
          updated_at = EXCLUDED.updated_at;
    END IF;

    RETURN jsonb_build_object('ok', TRUE, 'flags', v_next_flags);
  END IF;

  RETURN jsonb_build_object('ok', FALSE, 'reason', 'invalid_op');
END;
$$;

REVOKE ALL ON FUNCTION public.patch_sync_schedule_flags_tx(UUID, TEXT, TEXT, TEXT, JSONB, TEXT, BOOLEAN, BIGINT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.patch_sync_schedule_flags_tx(UUID, TEXT, TEXT, TEXT, JSONB, TEXT, BOOLEAN, BIGINT, TEXT, TIMESTAMPTZ) TO postgres, service_role;

-- 3. Guard patch_system_config_jsonb_tx p_nested_deletes against JSON null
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
      IF v_del_map IN ('__proto__', 'constructor', 'prototype') OR jsonb_typeof(v_del_keys) <> 'array' THEN
        CONTINUE;
      END IF;
      IF v_del_map = '' THEN
        FOR v_del_key IN
          SELECT elem #>> '{}'
          FROM jsonb_array_elements(v_del_keys) AS elem
          WHERE jsonb_typeof(elem) = 'string'
        LOOP
          IF v_del_key IS NOT NULL AND v_del_key NOT IN ('__proto__', 'constructor', 'prototype') THEN
            v_cur := v_cur - v_del_key;
          END IF;
        END LOOP;
      ELSIF jsonb_typeof(v_cur -> v_del_map) = 'object' THEN
        v_sub := v_cur -> v_del_map;
        FOR v_del_key IN
          SELECT elem #>> '{}'
          FROM jsonb_array_elements(v_del_keys) AS elem
          WHERE jsonb_typeof(elem) = 'string'
        LOOP
          IF v_del_key IS NOT NULL AND v_del_key NOT IN ('__proto__', 'constructor', 'prototype') THEN
            v_sub := v_sub - v_del_key;
          END IF;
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

-- 4. Idempotent backfill from pre-0088 extra_fields._bookingsMeta & _bookingAdjustments
UPDATE public.pulse_jobs
SET
  exclude_from_bookings = CASE
    WHEN exclude_from_bookings = FALSE
      AND lower(COALESCE(extra_fields->'_bookingsMeta'->>'excludeFromBookings', '')) IN ('true', 't', '1')
    THEN TRUE
    ELSE exclude_from_bookings
  END,
  exclude_from_bookings_reason = CASE
    WHEN exclude_from_bookings_reason = ''
      AND COALESCE(extra_fields->'_bookingsMeta'->>'excludeFromBookingsReason', '') <> ''
    THEN extra_fields->'_bookingsMeta'->>'excludeFromBookingsReason'
    ELSE exclude_from_bookings_reason
  END,
  bookings_baseline_revenue = CASE
    WHEN bookings_baseline_revenue IS NULL
      AND COALESCE(extra_fields->'_bookingsMeta'->>'baselineRevenue', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
    THEN (extra_fields->'_bookingsMeta'->>'baselineRevenue')::NUMERIC(14,2)
    ELSE bookings_baseline_revenue
  END,
  bookings_baseline_income = CASE
    WHEN bookings_baseline_income IS NULL
      AND COALESCE(extra_fields->'_bookingsMeta'->>'baselineIncome', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
    THEN (extra_fields->'_bookingsMeta'->>'baselineIncome')::NUMERIC(14,2)
    ELSE bookings_baseline_income
  END,
  bookings_baseline_months = CASE
    WHEN bookings_baseline_months IS NULL
      AND COALESCE(extra_fields->'_bookingsMeta'->>'baselineMonths', '') ~ '^-?[0-9]+$'
    THEN (extra_fields->'_bookingsMeta'->>'baselineMonths')::INTEGER
    ELSE bookings_baseline_months
  END
WHERE extra_fields ? '_bookingsMeta'
  AND jsonb_typeof(extra_fields->'_bookingsMeta') = 'object';

INSERT INTO public.pulse_booking_adjustments (
  id,
  client_id,
  client_name,
  job_id,
  retainer_series_id,
  tab_type,
  customer_name,
  job_name,
  job_type,
  adjustment_kind,
  reason_code,
  reason_label,
  effective_date,
  effective_ym,
  revenue_delta,
  income_delta,
  lead_source,
  original_lead_source,
  months_delta,
  source_origin,
  is_ignored,
  ignore_reason,
  notes,
  created_by,
  updated_by,
  metadata
)
SELECT
  (elem->>'id')::uuid,
  j.client_id,
  COALESCE(NULLIF(elem->>'client_name', ''), j.client_name, ''),
  j.id,
  CASE
    WHEN COALESCE(elem->>'retainer_series_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (elem->>'retainer_series_id')::uuid
    ELSE j.retainer_series_id
  END,
  CASE WHEN lower(COALESCE(elem->>'tab_type', 'confirmed')) = 'pipeline' THEN 'pipeline' ELSE 'confirmed' END,
  COALESCE(elem->>'customer_name', j.customer_name, ''),
  COALESCE(elem->>'job_name', j.job_name, ''),
  COALESCE(elem->>'job_type', j.job_type, 'Retainer'),
  elem->>'adjustment_kind',
  CASE
    WHEN COALESCE(elem->>'reason_code', '') IN (
      'retainer_extension', 'retainer_rolling_conversion', 'rate_uplift',
      'monthly_override_up', 'pause_resumed', 'project_scope_increase',
      'retainer_ended_early', 'paused_months', 'rate_reduction',
      'monthly_override_down', 'project_reduction', 'project_cancelled',
      'retainer_cancelled', 'other'
    )
    THEN elem->>'reason_code'
    ELSE 'other'
  END,
  COALESCE(elem->>'reason_label', ''),
  COALESCE(elem->>'effective_date', ''),
  elem->>'effective_ym',
  CASE WHEN COALESCE(elem->>'revenue_delta', '') ~ '^-?[0-9]+(\.[0-9]+)?$' THEN (elem->>'revenue_delta')::NUMERIC(14,2) ELSE 0 END,
  CASE WHEN COALESCE(elem->>'income_delta', '') ~ '^-?[0-9]+(\.[0-9]+)?$' THEN (elem->>'income_delta')::NUMERIC(14,2) ELSE 0 END,
  COALESCE(elem->>'lead_source', ''),
  COALESCE(elem->>'original_lead_source', ''),
  CASE WHEN COALESCE(elem->>'months_delta', '') ~ '^-?[0-9]+$' THEN (elem->>'months_delta')::INTEGER ELSE 0 END,
  CASE
    WHEN COALESCE(elem->>'source_origin', '') IN ('portal', 'pma', 'sheet_bridge', 'crm_sync', 'retainer_lifecycle', 'manual')
    THEN elem->>'source_origin'
    ELSE 'portal'
  END,
  lower(COALESCE(elem->>'is_ignored', 'false')) IN ('true', 't', '1'),
  COALESCE(elem->>'ignore_reason', ''),
  COALESCE(elem->>'notes', ''),
  COALESCE(elem->>'created_by', ''),
  COALESCE(elem->>'updated_by', ''),
  CASE WHEN jsonb_typeof(elem->'metadata') = 'object' THEN elem->'metadata' ELSE '{}'::jsonb END
FROM public.pulse_jobs j
CROSS JOIN LATERAL jsonb_array_elements(j.extra_fields->'_bookingAdjustments') AS elem
WHERE j.extra_fields ? '_bookingAdjustments'
  AND jsonb_typeof(j.extra_fields->'_bookingAdjustments') = 'array'
  AND COALESCE(elem->>'id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  AND COALESCE(elem->>'adjustment_kind', '') IN ('addition', 'reduction')
  AND COALESCE(elem->>'effective_ym', '') ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
ON CONFLICT (id) DO NOTHING;

-- 5. Tighten effective_ym CHECK constraint to valid calendar months 01..12
ALTER TABLE public.pulse_booking_adjustments
  DROP CONSTRAINT IF EXISTS pulse_booking_adjustments_effective_ym_check;

ALTER TABLE public.pulse_booking_adjustments
  ADD CONSTRAINT pulse_booking_adjustments_effective_ym_check
  CHECK (effective_ym ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');

NOTIFY pgrst, 'reload schema';
