-- ============================================================================
-- MIGRATION 0093: 8-Week Code Audit RPC & Schema Hardening
-- ============================================================================
-- Additive, idempotent, self-contained migration addressing verified Shard 1
-- findings (`v3.197`) plus atomic connector-state patching:
--   0. Idempotent `CHECK` constraints for `override_status` and
--      `payment_date_source` on `pulse_job_invoices`, `accounting_invoices`,
--      `pulse_job_expenses`, `pulse_contractor_entries`, and
--      `accounting_direct_costs` (closing gaps when `0092` Section 0 ran before
--      `0068`/`0073`).
--   1. `compile_client_cash_cells_tx`: normalizes `section_key` to
--      `'primary' | 'secondary'`, removes stale competing semantic rows before
--      `p_upserts`, and adds `ON CONFLICT ON CONSTRAINT uq_pulse_cash_adjustments_semantic`
--      on `p_inserts` to prevent concurrent `23505` / `23514` crashes.
--   2. `apply_tax_bill_and_cash_sync_tx`: applies the same `section_key`
--      normalization, competing semantic row cleanup before `p_cash_upserts`,
--      and `ON CONFLICT ON CONSTRAINT uq_pulse_cash_adjustments_semantic` on
--      `p_cash_inserts` while preserving fixed `:tax_bills_sync` ->
--      `:cash_adj_compile` lock ordering.
--   3. `bump_client_calc_dirty_seq_tx`: inserts a durable
--      `pulse_calc_dag_states` row (`inputs_dirty_seq = 1, calc_clean_seq = 0`)
--      when no row exists yet so initial recalcs never miss supersession.
--   4. `commit_recalc_core_outputs_tx`: advances `calc_clean_seq` and clears
--      `dirty_marked_at` even when `p_dag_state IS NULL` and
--      `p_mark_clean = TRUE`.
--   5. `replace_job_recognition_schedules_tx`: acquires `:job_save:` before
--      `:rec_sched:`, verifies parent `pulse_jobs` ownership for `p_client_id`,
--      and guards `p_job_patch` against JSON `null` / invalid enum values.
--   6. `replace_payment_tranches_and_parent_tx`: casts `days_to_pay` as
--      `NULLIF(BTRIM(...), '')::numeric(10, 2)` instead of `::integer`.
--   7. `allocate_supplier_bill_tx`: verifies parent
--      `accounting_direct_costs` and child FK ownership (`pulse_jobs`,
--      `pulse_retainer_periods`, `pulse_outgoing_items`, existing
--      `pulse_job_expenses` / `pulse_contractor_entries`) for `p_client_id`,
--      enforces `p_max_abs_net_gbp >= 0` (including `£0` bills), and sums
--      `ABS(net_amount)` to block offsetting opposite-sign bypasses.
--   8. `rename_tenant_client_core_tx`: raises when `p_client_id` is not found
--      in `public.clients` instead of mutating `client_id IS NULL` rows.
--   9. `patch_tenant_connector_state_tx`: new advisory-locked (`:connector_state`)
--      atomic JSONB merge RPC for `public.tenant_key_info.connector_state` and
--      `accounting_coa_categories` (used by `services/stage6SchemaStatus.js`).
--
-- Security invariants (`AGENTS.md` Rule 15):
--   - Every function is SECURITY DEFINER with pinned `search_path = public, pg_temp`
--   - Revoked from PUBLIC, anon, authenticated; granted to postgres, service_role
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 0. Idempotent CHECK constraints matching 0068 / 0073 verbatim
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.pulse_job_invoices') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.pulse_job_invoices'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) ILIKE '%override_status%'
    ) THEN
      ALTER TABLE public.pulse_job_invoices
        ADD CONSTRAINT pulse_job_invoices_override_status_check
        CHECK (override_status IN ('', 'active', 'lapsed'));
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.pulse_job_invoices'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) ILIKE '%payment_date_source%'
    ) THEN
      ALTER TABLE public.pulse_job_invoices
        ADD CONSTRAINT pulse_job_invoices_payment_date_source_check
        CHECK (payment_date_source IN ('', 'terms', 'predicted', 'override', 'lapsed_override_rolled', 'rolled', 'actual'));
    END IF;
  END IF;

  IF to_regclass('public.accounting_invoices') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.accounting_invoices'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) ILIKE '%override_status%'
    ) THEN
      ALTER TABLE public.accounting_invoices
        ADD CONSTRAINT accounting_invoices_override_status_check
        CHECK (override_status IN ('', 'active', 'lapsed'));
    END IF;
  END IF;

  IF to_regclass('public.pulse_job_expenses') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.pulse_job_expenses'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) ILIKE '%override_status%'
    ) THEN
      ALTER TABLE public.pulse_job_expenses
        ADD CONSTRAINT pulse_job_expenses_override_status_check
        CHECK (override_status IN ('', 'active', 'lapsed'));
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.pulse_job_expenses'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) ILIKE '%payment_date_source%'
    ) THEN
      ALTER TABLE public.pulse_job_expenses
        ADD CONSTRAINT pulse_job_expenses_payment_date_source_check
        CHECK (payment_date_source IN ('', 'terms', 'scheduled_run', 'override', 'lapsed_override_rolled', 'rolled', 'actual'));
    END IF;
  END IF;

  IF to_regclass('public.pulse_contractor_entries') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.pulse_contractor_entries'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) ILIKE '%override_status%'
    ) THEN
      ALTER TABLE public.pulse_contractor_entries
        ADD CONSTRAINT pulse_contractor_entries_override_status_check
        CHECK (override_status IN ('', 'active', 'lapsed'));
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.pulse_contractor_entries'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) ILIKE '%payment_date_source%'
    ) THEN
      ALTER TABLE public.pulse_contractor_entries
        ADD CONSTRAINT pulse_contractor_entries_payment_date_source_check
        CHECK (payment_date_source IN ('', 'terms', 'scheduled_run', 'override', 'lapsed_override_rolled', 'rolled', 'actual'));
    END IF;
  END IF;

  IF to_regclass('public.accounting_direct_costs') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.accounting_direct_costs'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) ILIKE '%override_status%'
    ) THEN
      ALTER TABLE public.accounting_direct_costs
        ADD CONSTRAINT accounting_direct_costs_override_status_check
        CHECK (override_status IN ('', 'active', 'lapsed'));
    END IF;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 1. Hardened `compile_client_cash_cells_tx` (semantic conflict-safe + section_key)
-- ----------------------------------------------------------------------------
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
    DELETE FROM public.pulse_cash_adjustments AS t
    USING (
      SELECT
        rec.id,
        COALESCE(rec.period_ym, '') AS period_ym,
        CASE WHEN rec.section_key IN ('primary', 'secondary') THEN rec.section_key ELSE 'primary' END AS section_key,
        COALESCE(rec.semantic_line_key, '') AS semantic_line_key
      FROM jsonb_populate_recordset(NULL::public.pulse_cash_adjustments, p_upserts) AS rec
    ) AS u
    WHERE t.client_id = p_client_id
      AND t.section_key = u.section_key
      AND t.period_ym = u.period_ym
      AND t.semantic_line_key = u.semantic_line_key
      AND t.id IS DISTINCT FROM u.id
      AND NOT EXISTS (
        SELECT 1
        FROM jsonb_populate_recordset(NULL::public.pulse_cash_adjustments, p_upserts) AS u2
        WHERE u2.id = t.id
      );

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
      CASE WHEN rec.section_key IN ('primary', 'secondary') THEN rec.section_key ELSE 'primary' END,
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
      CASE WHEN rec.section_key IN ('primary', 'secondary') THEN rec.section_key ELSE 'primary' END,
      COALESCE(rec.semantic_line_key, ''),
      COALESCE(rec.formula, ''),
      COALESCE(rec.semantic_formula, ''),
      rec.numeric_value,
      rec.raw_value,
      COALESCE(rec.cell_note, ''),
      COALESCE(rec.managed_by_tax_bills, FALSE),
      COALESCE(rec.managed_tax_bill_ids, '[]'::jsonb),
      NOW()
    FROM jsonb_populate_recordset(NULL::public.pulse_cash_adjustments, p_inserts) AS rec
    ON CONFLICT ON CONSTRAINT uq_pulse_cash_adjustments_semantic DO UPDATE SET
      client_name = EXCLUDED.client_name,
      sheet_row_num = EXCLUDED.sheet_row_num,
      sheet_col_idx = EXCLUDED.sheet_col_idx,
      line_key = EXCLUDED.line_key,
      formula = EXCLUDED.formula,
      semantic_formula = EXCLUDED.semantic_formula,
      numeric_value = EXCLUDED.numeric_value,
      raw_value = EXCLUDED.raw_value,
      cell_note = EXCLUDED.cell_note,
      managed_by_tax_bills = EXCLUDED.managed_by_tax_bills,
      managed_tax_bill_ids = EXCLUDED.managed_tax_bill_ids,
      updated_at = NOW()
    WHERE public.pulse_cash_adjustments.client_id = p_client_id;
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

-- ----------------------------------------------------------------------------
-- 2. Hardened `apply_tax_bill_and_cash_sync_tx` (semantic conflict-safe + section_key)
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
    DELETE FROM public.pulse_cash_adjustments AS t
    USING (
      SELECT
        rec.id,
        COALESCE(rec.period_ym, '') AS period_ym,
        CASE WHEN rec.section_key IN ('primary', 'secondary') THEN rec.section_key ELSE 'primary' END AS section_key,
        COALESCE(rec.semantic_line_key, '') AS semantic_line_key
      FROM jsonb_populate_recordset(NULL::public.pulse_cash_adjustments, p_cash_upserts) AS rec
    ) AS u
    WHERE t.client_id = p_client_id
      AND t.section_key = u.section_key
      AND t.period_ym = u.period_ym
      AND t.semantic_line_key = u.semantic_line_key
      AND t.id IS DISTINCT FROM u.id
      AND NOT EXISTS (
        SELECT 1
        FROM jsonb_populate_recordset(NULL::public.pulse_cash_adjustments, p_cash_upserts) AS u2
        WHERE u2.id = t.id
      );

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
      CASE WHEN rec.section_key IN ('primary', 'secondary') THEN rec.section_key ELSE 'primary' END,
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
      CASE WHEN rec.section_key IN ('primary', 'secondary') THEN rec.section_key ELSE 'primary' END,
      COALESCE(rec.semantic_line_key, ''),
      COALESCE(rec.formula, ''),
      COALESCE(rec.semantic_formula, ''),
      rec.numeric_value,
      rec.raw_value,
      COALESCE(rec.cell_note, ''),
      COALESCE(rec.managed_by_tax_bills, FALSE),
      COALESCE(rec.managed_tax_bill_ids, '[]'::jsonb),
      NOW()
    FROM jsonb_populate_recordset(NULL::public.pulse_cash_adjustments, p_cash_inserts) AS rec
    ON CONFLICT ON CONSTRAINT uq_pulse_cash_adjustments_semantic DO UPDATE SET
      client_name = EXCLUDED.client_name,
      sheet_row_num = EXCLUDED.sheet_row_num,
      sheet_col_idx = EXCLUDED.sheet_col_idx,
      line_key = EXCLUDED.line_key,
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

  RETURN jsonb_build_object(
    'ok', TRUE,
    'bill', v_bill_json
  );
END;
$$;

REVOKE ALL ON FUNCTION public.apply_tax_bill_and_cash_sync_tx(UUID, TEXT, JSONB, UUID, JSONB, UUID[], JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_tax_bill_and_cash_sync_tx(UUID, TEXT, JSONB, UUID, JSONB, UUID[], JSONB, JSONB) TO postgres, service_role;

-- ----------------------------------------------------------------------------
-- 3. Hardened `bump_client_calc_dirty_seq_tx` (inserts missing DAG row)
-- ----------------------------------------------------------------------------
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

  IF NOT v_found THEN
    INSERT INTO public.pulse_calc_dag_states (
      client_id,
      client_name,
      scenario_id,
      inputs_dirty_seq,
      calc_clean_seq,
      dirty_marked_at,
      updated_at
    )
    SELECT c.id, c.client_name, v_scenario, 1, 0, NOW(), NOW()
    FROM public.clients c
    WHERE c.id = p_client_id
    ON CONFLICT (client_id, scenario_id) DO UPDATE SET
      inputs_dirty_seq = GREATEST(public.pulse_calc_dag_states.inputs_dirty_seq, public.pulse_calc_dag_states.calc_clean_seq) + 1,
      dirty_marked_at = COALESCE(public.pulse_calc_dag_states.dirty_marked_at, NOW()),
      updated_at = NOW()
    RETURNING inputs_dirty_seq, calc_clean_seq INTO v_dirty, v_clean;

    v_found := FOUND;
  END IF;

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

-- ----------------------------------------------------------------------------
-- 4. Hardened `commit_recalc_core_outputs_tx` (marks clean when p_dag_state NULL)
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
  ELSIF p_mark_clean THEN
    UPDATE public.pulse_calc_dag_states
    SET
      inputs_dirty_seq = GREATEST(inputs_dirty_seq, v_obs),
      calc_clean_seq = CASE
        WHEN inputs_dirty_seq <= GREATEST(v_obs, calc_clean_seq)
          THEN GREATEST(calc_clean_seq, v_obs, inputs_dirty_seq)
        ELSE calc_clean_seq
      END,
      dirty_marked_at = CASE
        WHEN inputs_dirty_seq <= GREATEST(v_obs, calc_clean_seq)
          THEN NULL
        ELSE dirty_marked_at
      END,
      updated_at = v_now
    WHERE client_id = p_client_id
      AND scenario_id = v_scenario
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
-- 5. Hardened `replace_job_recognition_schedules_tx`
-- ----------------------------------------------------------------------------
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
  v_rec_mode TEXT;
  v_dc_mode TEXT;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;
  IF p_job_id IS NULL THEN
    RAISE EXCEPTION 'p_job_id is required';
  END IF;

  -- Fixed lock ordering matching save_job_with_children_tx (:job_save: before :rec_sched:)
  PERFORM pg_advisory_xact_lock(
    hashtext(p_client_id::text || ':job_save:' || p_job_id::text)
  );
  PERFORM pg_advisory_xact_lock(
    hashtext(p_client_id::text || ':rec_sched:' || p_job_id::text)
  );

  IF NOT EXISTS (
    SELECT 1 FROM public.pulse_jobs
    WHERE id = p_job_id AND client_id = p_client_id
  ) THEN
    RAISE EXCEPTION 'Parent job % not found for client %', p_job_id, p_client_id;
  END IF;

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
    IF p_job_patch ? 'recognition_mode' AND jsonb_typeof(p_job_patch->'recognition_mode') = 'string' THEN
      v_rec_mode := p_job_patch->>'recognition_mode';
      IF v_rec_mode NOT IN ('straight_line', 'custom_schedule', 'milestone_pct') THEN
        RAISE EXCEPTION 'Invalid recognition_mode: %', v_rec_mode;
      END IF;
    END IF;

    IF p_job_patch ? 'direct_cost_phasing_mode' AND jsonb_typeof(p_job_patch->'direct_cost_phasing_mode') = 'string' THEN
      v_dc_mode := p_job_patch->>'direct_cost_phasing_mode';
      IF v_dc_mode NOT IN ('follow_revenue', 'auto_even', 'custom_schedule') THEN
        RAISE EXCEPTION 'Invalid direct_cost_phasing_mode: %', v_dc_mode;
      END IF;
    END IF;

    UPDATE public.pulse_jobs
    SET
      uneven_split = CASE
        WHEN p_job_patch ? 'uneven_split' AND jsonb_typeof(p_job_patch->'uneven_split') = 'string'
          THEN p_job_patch->>'uneven_split'
        ELSE uneven_split
      END,
      recognition_mode = COALESCE(v_rec_mode, recognition_mode),
      direct_cost_phasing_mode = COALESCE(v_dc_mode, direct_cost_phasing_mode),
      extra_fields = CASE
        WHEN p_job_patch ? 'extra_fields' AND jsonb_typeof(p_job_patch->'extra_fields') = 'object'
          THEN p_job_patch->'extra_fields'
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

-- ----------------------------------------------------------------------------
-- 6. Hardened `replace_payment_tranches_and_parent_tx` (numeric(10,2) days_to_pay)
-- ----------------------------------------------------------------------------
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
        days_to_pay = CASE WHEN p_parent_patch ? 'days_to_pay' THEN NULLIF(BTRIM(p_parent_patch->>'days_to_pay'), '')::numeric(10, 2) ELSE days_to_pay END,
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
        days_to_pay = CASE WHEN p_parent_patch ? 'days_to_pay' THEN NULLIF(BTRIM(p_parent_patch->>'days_to_pay'), '')::numeric(10, 2) ELSE days_to_pay END,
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
-- 7. Hardened `allocate_supplier_bill_tx` (tenant FK checks + £0/abs cap)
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
    SELECT COALESCE(SUM(ABS(COALESCE(net_amount, 0))), 0)
      INTO v_existing_alloc_sum
    FROM public.pulse_direct_cost_allocations
    WHERE client_id = p_client_id
      AND accounting_direct_cost_id = p_accounting_direct_cost_id;

    IF p_allocations IS NOT NULL AND jsonb_typeof(p_allocations) = 'array' AND jsonb_array_length(p_allocations) > 0 THEN
      SELECT COALESCE(SUM(ABS(COALESCE((elem->>'net_amount')::numeric, 0))), 0)
        INTO v_new_alloc_sum
      FROM jsonb_array_elements(p_allocations) AS elem;
    END IF;

    IF (v_existing_alloc_sum + v_new_alloc_sum) > (p_max_abs_net_gbp + 0.05) THEN
      RAISE EXCEPTION 'Total supplier bill allocation (%) exceeds bill net GBP (%)',
        (v_existing_alloc_sum + v_new_alloc_sum),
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
        p_accounting_direct_cost_id,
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

-- ----------------------------------------------------------------------------
-- 8. Hardened `rename_tenant_client_core_tx` (IF NOT FOUND guard)
-- ----------------------------------------------------------------------------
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
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Client % not found in public.clients', p_client_id;
  END IF;
  v_updated_tables := array_append(v_updated_tables, 'clients');

  IF to_regclass('public.client_setup_state') IS NOT NULL THEN
    UPDATE public.client_setup_state
    SET client_name = p_new_name,
        normalized_key = p_new_norm_key,
        updated_at = NOW()
    WHERE client_id = p_client_id
       OR (
         client_id IS NULL
         AND (
           client_name = p_old_name
           OR (p_old_norm_key IS NOT NULL AND p_old_norm_key <> '' AND normalized_key = p_old_norm_key)
         )
       );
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
    WHERE client_id = p_client_id
       OR (
         client_id IS NULL
         AND (
           client_name = p_old_name
           OR (p_old_norm_key IS NOT NULL AND p_old_norm_key <> '' AND normalized_key = p_old_norm_key)
         )
       );
    GET DIAGNOSTICS v_cnt = ROW_COUNT;
    IF v_cnt > 0 THEN
      v_updated_tables := array_append(v_updated_tables, 'tenant_key_info');
    END IF;
  END IF;

  FOR v_table IN
    SELECT t.table_name
    FROM information_schema.tables t
    WHERE t.table_schema = 'public'
      AND t.table_type = 'BASE TABLE'
      AND t.table_name NOT IN (
        'clients',
        'client_setup_state',
        'tenant_key_info',
        'alert_memory',
        'pma_tasks',
        'eom_cycles_and_tasks'
      )
      AND EXISTS (
        SELECT 1 FROM information_schema.columns c1
        WHERE c1.table_schema = 'public'
          AND c1.table_name = t.table_name
          AND c1.column_name = 'client_id'
      )
      AND EXISTS (
        SELECT 1 FROM information_schema.columns c2
        WHERE c2.table_schema = 'public'
          AND c2.table_name = t.table_name
          AND c2.column_name = 'client_name'
      )
    ORDER BY t.table_name
  LOOP
    v_sql := format(
      'UPDATE public.%I SET client_name = $1 WHERE (client_id = $2 OR (client_id IS NULL AND client_name = $3)) AND client_name IS DISTINCT FROM $1',
      v_table
    );
    EXECUTE v_sql USING p_new_name, p_client_id, p_old_name;
    GET DIAGNOSTICS v_cnt = ROW_COUNT;
    IF v_cnt > 0 THEN
      v_updated_tables := array_append(v_updated_tables, v_table);
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'rpc_version', 2,
    'client_id', p_client_id,
    'old_name', p_old_name,
    'new_name', p_new_name,
    'updated_tables', to_jsonb(v_updated_tables)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rename_tenant_client_core_tx(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rename_tenant_client_core_tx(UUID, TEXT, TEXT, TEXT, TEXT) TO postgres, service_role;

-- ----------------------------------------------------------------------------
-- 9. Atomic advisory-locked JSONB patch RPC for `tenant_key_info.connector_state`
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.patch_tenant_connector_state_tx(
  p_client_id UUID,
  p_connector_patch JSONB DEFAULT '{}'::jsonb,
  p_set_coa BOOLEAN DEFAULT FALSE,
  p_accounting_coa_categories JSONB DEFAULT NULL,
  p_merge_keys TEXT[] DEFAULT ARRAY['script_properties', 'year0_formula_rows', 'client_key_info_notes']::TEXT[],
  p_client_name TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_client_name TEXT;
  v_norm_key TEXT;
  v_state JSONB;
  v_coa JSONB;
  v_row_exists BOOLEAN := FALSE;
  v_k TEXT;
  v_v JSONB;
  v_prev_val JSONB;
  v_merge_list TEXT[] := COALESCE(p_merge_keys, ARRAY[]::TEXT[]);
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext(p_client_id::text || ':connector_state')
  );

  SELECT client_name, accounting_coa_categories, connector_state
    INTO v_client_name, v_coa, v_state
  FROM public.tenant_key_info
  WHERE client_id = p_client_id
  FOR UPDATE;

  v_row_exists := FOUND;

  IF NOT v_row_exists THEN
    SELECT c.client_name, c.normalized_key
      INTO v_client_name, v_norm_key
    FROM public.clients c
    WHERE c.id = p_client_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Client % not found in public.clients', p_client_id;
    END IF;

    v_client_name := COALESCE(NULLIF(BTRIM(v_client_name), ''), NULLIF(BTRIM(p_client_name), ''), p_client_id::text);
    v_norm_key := COALESCE(
      NULLIF(BTRIM(v_norm_key), ''),
      NULLIF(REGEXP_REPLACE(LOWER(v_client_name), '[^a-z0-9_-]', '_', 'g'), ''),
      p_client_id::text
    );
    v_state := '{}'::jsonb;
    v_coa := '[]'::jsonb;
  ELSE
    IF v_state IS NULL OR jsonb_typeof(v_state) <> 'object' THEN
      v_state := '{}'::jsonb;
    END IF;
    IF v_coa IS NULL OR jsonb_typeof(v_coa) <> 'array' THEN
      v_coa := '[]'::jsonb;
    END IF;
  END IF;

  IF p_connector_patch IS NOT NULL AND jsonb_typeof(p_connector_patch) = 'object' THEN
    FOR v_k, v_v IN SELECT key, value FROM jsonb_each(p_connector_patch) LOOP
      IF v_k IN ('__proto__', 'constructor', 'prototype') THEN
        CONTINUE;
      END IF;
      IF v_k = ANY(v_merge_list) AND jsonb_typeof(v_v) = 'object' THEN
        v_prev_val := v_state->v_k;
        IF v_prev_val IS NOT NULL AND jsonb_typeof(v_prev_val) = 'object' THEN
          v_state := jsonb_set(v_state, ARRAY[v_k], v_prev_val || v_v, TRUE);
        ELSE
          v_state := jsonb_set(v_state, ARRAY[v_k], v_v, TRUE);
        END IF;
      ELSE
        v_state := jsonb_set(v_state, ARRAY[v_k], v_v, TRUE);
      END IF;
    END LOOP;
  END IF;

  IF p_set_coa THEN
    IF p_accounting_coa_categories IS NOT NULL AND jsonb_typeof(p_accounting_coa_categories) = 'array' THEN
      v_coa := p_accounting_coa_categories;
    ELSE
      v_coa := '[]'::jsonb;
    END IF;
  END IF;

  IF v_row_exists THEN
    UPDATE public.tenant_key_info
    SET
      accounting_coa_categories = v_coa,
      connector_state = v_state,
      updated_at = v_now
    WHERE client_id = p_client_id
    RETURNING client_name, accounting_coa_categories, connector_state, updated_at
      INTO v_client_name, v_coa, v_state, v_now;
  ELSE
    INSERT INTO public.tenant_key_info (
      client_id,
      client_name,
      normalized_key,
      accounting_coa_categories,
      connector_state,
      updated_at
    ) VALUES (
      p_client_id,
      v_client_name,
      v_norm_key,
      v_coa,
      v_state,
      v_now
    )
    ON CONFLICT (client_id) DO UPDATE SET
      accounting_coa_categories = EXCLUDED.accounting_coa_categories,
      connector_state = EXCLUDED.connector_state,
      updated_at = EXCLUDED.updated_at
    RETURNING client_name, accounting_coa_categories, connector_state, updated_at
      INTO v_client_name, v_coa, v_state, v_now;
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'client_id', p_client_id,
    'client_name', v_client_name,
    'accounting_coa_categories', v_coa,
    'connector_state', v_state,
    'updated_at', v_now
  );
END;
$$;

REVOKE ALL ON FUNCTION public.patch_tenant_connector_state_tx(UUID, JSONB, BOOLEAN, JSONB, TEXT[], TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.patch_tenant_connector_state_tx(UUID, JSONB, BOOLEAN, JSONB, TEXT[], TEXT) TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
