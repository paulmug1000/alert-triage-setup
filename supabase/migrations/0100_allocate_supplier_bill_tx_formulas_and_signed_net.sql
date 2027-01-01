-- ============================================================================
-- MIGRATION 0100: ALLOCATE_SUPPLIER_BILL_TX FORMULAS & SIGNED NET CHECK
-- ============================================================================
-- Additive, idempotent migration updating `public.allocate_supplier_bill_tx`
-- (preserving the exact 12-parameter signature from Migrations 0096–0098) to:
--   1. Persist cleared/updated `field_formulas`, `semantic_formulas`,
--      `custom_formulas`, and `raw_scalars` JSONB objects supplied inside
--      `p_job_budget_patches` so Wave 10 auto-contractor formulas do not
--      overwrite bill-allocated budgets on the next recalc or bridge push.
--   2. Validate signed net allocation totals (`ABS(SUM(net_amount))`) instead
--      of `SUM(ABS(net_amount))` so valid mixed-sign supplier bills (e.g.
--      +£1,000 invoice line and -£200 discount/credit line on an £800 net
--      bill) are accepted while total net overruns remain rejected.
--
-- Security invariants (`AGENTS.md` Rule 15):
--   - SECURITY DEFINER with pinned `search_path = public, pg_temp`
--   - Revoked from PUBLIC, anon, authenticated; granted to postgres, service_role
-- ============================================================================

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

  IF NOT EXISTS (
    SELECT 1 FROM public.accounting_direct_costs
    WHERE id = p_accounting_direct_cost_id AND client_id = p_client_id
  ) THEN
    RAISE EXCEPTION 'Supplier bill % not found for client %', p_accounting_direct_cost_id, p_client_id;
  END IF;

  IF p_job_expenses IS NOT NULL AND jsonb_typeof(p_job_expenses) = 'array' AND jsonb_array_length(p_job_expenses) > 0 THEN
    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_job_expenses) AS elem
      WHERE NULLIF(BTRIM(COALESCE(elem->>'job_id', '')), '') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.pulse_jobs j
          WHERE j.id = (elem->>'job_id')::uuid AND j.client_id = p_client_id
        )
    ) THEN
      RAISE EXCEPTION 'Cross-tenant or missing job_id in p_job_expenses for client %', p_client_id;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_job_expenses) AS elem
      WHERE NULLIF(BTRIM(COALESCE(elem->>'retainer_period_id', '')), '') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.pulse_retainer_periods rp
          WHERE rp.id = (elem->>'retainer_period_id')::uuid AND rp.client_id = p_client_id
        )
    ) THEN
      RAISE EXCEPTION 'Cross-tenant or missing retainer_period_id in p_job_expenses for client %', p_client_id;
    END IF;
  END IF;

  IF p_contractor_entries IS NOT NULL AND jsonb_typeof(p_contractor_entries) = 'array' AND jsonb_array_length(p_contractor_entries) > 0 THEN
    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_contractor_entries) AS elem
      WHERE NULLIF(BTRIM(COALESCE(elem->>'outgoing_item_id', '')), '') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.pulse_outgoing_items oi
          WHERE oi.id = (elem->>'outgoing_item_id')::uuid AND oi.client_id = p_client_id
        )
    ) THEN
      RAISE EXCEPTION 'Cross-tenant or missing outgoing_item_id in p_contractor_entries for client %', p_client_id;
    END IF;
  END IF;

  IF p_allocations IS NOT NULL AND jsonb_typeof(p_allocations) = 'array' AND jsonb_array_length(p_allocations) > 0 THEN
    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_allocations) AS elem
      WHERE NULLIF(BTRIM(COALESCE(elem->>'outgoing_item_id', '')), '') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.pulse_outgoing_items oi
          WHERE oi.id = (elem->>'outgoing_item_id')::uuid AND oi.client_id = p_client_id
        )
    ) THEN
      RAISE EXCEPTION 'Cross-tenant or missing outgoing_item_id in p_allocations for client %', p_client_id;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_allocations) AS elem
      WHERE NULLIF(BTRIM(COALESCE(elem->>'job_expense_id', '')), '') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM public.pulse_job_expenses je
          WHERE je.id = (elem->>'job_expense_id')::uuid AND je.client_id <> p_client_id
        )
    ) THEN
      RAISE EXCEPTION 'Cross-tenant job_expense_id in p_allocations for client %', p_client_id;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_allocations) AS elem
      WHERE NULLIF(BTRIM(COALESCE(elem->>'contractor_entry_id', '')), '') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM public.pulse_contractor_entries ce
          WHERE ce.id = (elem->>'contractor_entry_id')::uuid AND ce.client_id <> p_client_id
        )
    ) THEN
      RAISE EXCEPTION 'Cross-tenant contractor_entry_id in p_allocations for client %', p_client_id;
    END IF;
  END IF;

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

  IF p_max_abs_net_gbp IS NOT NULL AND p_max_abs_net_gbp >= 0 THEN
    SELECT COALESCE(SUM(COALESCE(net_amount, 0)), 0)
      INTO v_existing_alloc_sum
    FROM public.pulse_direct_cost_allocations
    WHERE client_id = p_client_id
      AND accounting_direct_cost_id = p_accounting_direct_cost_id;

    IF p_allocations IS NOT NULL AND jsonb_typeof(p_allocations) = 'array' AND jsonb_array_length(p_allocations) > 0 THEN
      SELECT COALESCE(SUM(COALESCE(NULLIF(BTRIM(COALESCE(elem->>'net_amount', '')), '')::numeric, 0)), 0)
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
        original_received_date,
        days_to_pay,
        status,
        external_app_id,
        is_placeholder,
        cost_category,
        terms_due_date,
        terms_days_to_pay,
        override_payment_date,
        override_note,
        override_status,
        override_set_by,
        override_set_at,
        payment_date_source,
        field_notes,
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
        p_accounting_direct_cost_id,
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
        CASE WHEN rec.cost_category IN ('contractor', 'passthrough') THEN rec.cost_category ELSE 'contractor' END,
        COALESCE(rec.terms_due_date, ''),
        rec.terms_days_to_pay,
        COALESCE(rec.override_payment_date, ''),
        COALESCE(rec.override_note, ''),
        COALESCE(rec.override_status, ''),
        COALESCE(rec.override_set_by, ''),
        rec.override_set_at,
        COALESCE(rec.payment_date_source, ''),
        COALESCE(rec.field_notes, '{}'::jsonb),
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
        p_accounting_direct_cost_id,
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
      SET direct_costs = CASE WHEN v_elem ? 'direct_costs' THEN COALESCE((NULLIF(BTRIM(COALESCE(v_elem->>'direct_costs', '')), ''))::numeric, 0) ELSE direct_costs END,
          jc_contractor_costs = CASE WHEN v_elem ? 'jc_contractor_costs' THEN (NULLIF(BTRIM(COALESCE(v_elem->>'jc_contractor_costs', '')), ''))::numeric ELSE jc_contractor_costs END,
          jc_external_costs = CASE WHEN v_elem ? 'jc_external_costs' THEN (NULLIF(BTRIM(COALESCE(v_elem->>'jc_external_costs', '')), ''))::numeric ELSE jc_external_costs END,
          field_formulas = CASE WHEN v_elem ? 'field_formulas' AND jsonb_typeof(v_elem->'field_formulas') = 'object' THEN v_elem->'field_formulas' ELSE field_formulas END,
          semantic_formulas = CASE WHEN v_elem ? 'semantic_formulas' AND jsonb_typeof(v_elem->'semantic_formulas') = 'object' THEN v_elem->'semantic_formulas' ELSE semantic_formulas END,
          custom_formulas = CASE WHEN v_elem ? 'custom_formulas' AND jsonb_typeof(v_elem->'custom_formulas') = 'object' THEN v_elem->'custom_formulas' ELSE custom_formulas END,
          raw_scalars = CASE WHEN v_elem ? 'raw_scalars' AND jsonb_typeof(v_elem->'raw_scalars') = 'object' THEN v_elem->'raw_scalars' ELSE raw_scalars END,
          updated_at = NOW()
      WHERE client_id = p_client_id
        AND id = NULLIF(BTRIM(COALESCE(v_elem->>'id', '')), '')::uuid;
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
          AND id = NULLIF(BTRIM(COALESCE(v_elem->>'id', '')), '')::uuid;
      END IF;
    END LOOP;
  END IF;

  IF p_touched_contractor_months IS NOT NULL AND jsonb_typeof(p_touched_contractor_months) = 'array' THEN
    FOR v_elem IN SELECT value FROM jsonb_array_elements(p_touched_contractor_months) LOOP
      v_outg_id := NULLIF(BTRIM(COALESCE(v_elem->>'outgoing_item_id', '')), '')::uuid;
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
        p_accounting_direct_cost_id,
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

