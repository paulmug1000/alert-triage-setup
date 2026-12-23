-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0067: PERFORMANCE INDEXES & ROW ALLOC HARDENING
-- ============================================================================
-- Additive, idempotent performance & security migration:
--   1. Non-partial FK indexes on `public.pulse_notes` so Postgres
--      `ON DELETE SET NULL` RI triggers never seq-scan `pulse_notes`.
--   2. Missing FK & hot-query indexes across `pulse_alerts`, `pma_tasks`,
--      `pulse_discrepancies`, `pulse_job_commission_instalments`,
--      `pulse_retainer_periods`, `sync_schedules`, `pulse_execution_logs`,
--      `pulse_automation_logs`, and `mobile_device_sessions`.
--   3. Harden `SECURITY DEFINER` `search_path = pg_catalog, public` on
--      `commit_sheet_bridge_repack_tx`, `replace_client_domain_discrepancies_tx`,
--      and `pulse_allocate_sheet_rows`.
--   4. Upgrade `public.pulse_allocate_sheet_rows` (keeping exact 5-arg signature)
--      to union `public.pulse_sheet_bridge_layout_map` occupied rows inside the
--      advisory-locked SQL scan.
-- ============================================================================

-- 1. Non-partial FK indexes on `public.pulse_notes` (RI trigger safe)
CREATE INDEX IF NOT EXISTS idx_pulse_notes_job_id_fk
  ON public.pulse_notes (job_id);

CREATE INDEX IF NOT EXISTS idx_pulse_notes_employee_id_fk
  ON public.pulse_notes (employee_id);

CREATE INDEX IF NOT EXISTS idx_pulse_notes_outgoing_item_id_fk
  ON public.pulse_notes (outgoing_item_id);

CREATE INDEX IF NOT EXISTS idx_pulse_notes_contractor_entry_id_fk
  ON public.pulse_notes (contractor_entry_id);

-- 2. Missing FK & hot-query indexes on `public.pulse_alerts` and `public.pma_tasks`
CREATE INDEX IF NOT EXISTS idx_pulse_alerts_secondary_job_id
  ON public.pulse_alerts (secondary_job_id)
  WHERE secondary_job_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_job_invoice_id
  ON public.pulse_alerts (job_invoice_id)
  WHERE job_invoice_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_job_expense_id
  ON public.pulse_alerts (job_expense_id)
  WHERE job_expense_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_retainer_series_id
  ON public.pulse_alerts (retainer_series_id)
  WHERE retainer_series_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_retainer_period_id
  ON public.pulse_alerts (retainer_period_id)
  WHERE retainer_period_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_contractor_entry_id
  ON public.pulse_alerts (contractor_entry_id)
  WHERE contractor_entry_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_legacy_fp
  ON public.pulse_alerts (legacy_fingerprint_hash)
  WHERE legacy_fingerprint_hash <> '';

CREATE INDEX IF NOT EXISTS idx_pma_tasks_alert_id
  ON public.pma_tasks (alert_id)
  WHERE alert_id IS NOT NULL;

-- 3. Missing FK & operational/retention indexes
CREATE INDEX IF NOT EXISTS idx_pulse_discrepancies_job_id
  ON public.pulse_discrepancies (job_id)
  WHERE job_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_discrepancies_crm_deal_id
  ON public.pulse_discrepancies (crm_deal_id)
  WHERE crm_deal_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_job_commission_instalments_commission_id
  ON public.pulse_job_commission_instalments (commission_id);

CREATE INDEX IF NOT EXISTS idx_pulse_retainer_periods_retainer_series_id
  ON public.pulse_retainer_periods (retainer_series_id)
  WHERE retainer_series_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sync_schedules_client_id
  ON public.sync_schedules (client_id)
  WHERE client_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_execution_logs_executed_at
  ON public.pulse_execution_logs (executed_at DESC);

CREATE INDEX IF NOT EXISTS idx_pulse_automation_logs_category_logged_at
  ON public.pulse_automation_logs (category, logged_at DESC);

CREATE INDEX IF NOT EXISTS idx_mobile_device_sessions_expires_at
  ON public.mobile_device_sessions (expires_at);

-- 4. Pin `search_path = pg_catalog, public` on SECURITY DEFINER RPCs
ALTER FUNCTION public.commit_sheet_bridge_repack_tx(UUID, UUID[], UUID[], UUID[], JSONB)
  SET search_path = pg_catalog, public;

ALTER FUNCTION public.replace_client_domain_discrepancies_tx(UUID, TEXT, TEXT, JSONB)
  SET search_path = pg_catalog, public;

-- 5. Upgrade `pulse_allocate_sheet_rows` to include `pulse_sheet_bridge_layout_map`
CREATE OR REPLACE FUNCTION public.pulse_allocate_sheet_rows(
  p_client_id UUID,
  p_tab_type TEXT,
  p_count INTEGER DEFAULT 1,
  p_min_row INTEGER DEFAULT 2,
  p_max_row INTEGER DEFAULT 50000
)
RETURNS INTEGER[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_tab TEXT := lower(trim(COALESCE(p_tab_type, '')));
  v_occupied INTEGER[];
  v_layout_occ INTEGER[];
  v_result INTEGER[] := ARRAY[]::INTEGER[];
  v_candidate INTEGER;
  v_start INTEGER;
  v_run INTEGER;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;
  IF p_count IS NULL OR p_count < 1 OR p_count > 10000 THEN
    RAISE EXCEPTION 'p_count must be between 1 and 10000';
  END IF;
  IF p_min_row IS NULL OR p_max_row IS NULL OR p_min_row < 1 OR p_max_row < p_min_row THEN
    RAISE EXCEPTION 'Invalid row bounds [%, %]', p_min_row, p_max_row;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_client_id::text || ':row_alloc:' || v_tab));

  SELECT COALESCE(pg_catalog.array_agg(DISTINCT occ ORDER BY occ), ARRAY[]::INTEGER[])
    INTO v_layout_occ
  FROM (
    SELECT pg_catalog.generate_series(
      lm.sheet_row_num,
      lm.sheet_row_num + GREATEST(0, COALESCE(lm.child_row_count, 0))
    ) AS occ
    FROM public.pulse_sheet_bridge_layout_map lm
    WHERE lm.client_id = p_client_id
      AND lower(trim(lm.tab_name)) = v_tab
      AND lm.sheet_row_num IS NOT NULL
  ) ls
  WHERE occ BETWEEN p_min_row AND p_max_row;

  IF v_tab IN ('confirmed', 'pipeline') THEN
    SELECT COALESCE(pg_catalog.array_agg(DISTINCT occ ORDER BY occ), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM (
      SELECT pg_catalog.generate_series(
        j.sheet_row_num,
        j.sheet_row_num + GREATEST(0, COALESCE(j.sheet_child_row_count, 0))
      ) AS occ
      FROM public.pulse_jobs j
      WHERE j.client_id = p_client_id
        AND lower(trim(j.tab_type)) = v_tab
        AND j.sheet_row_num IS NOT NULL
      UNION ALL
      SELECT unnest(v_layout_occ) AS occ
    ) s
    WHERE occ BETWEEN p_min_row AND p_max_row;

    SELECT COALESCE(MAX(occ), p_min_row - 1) + 1
      INTO v_start
    FROM unnest(v_occupied) AS occ;
    IF v_start < p_min_row THEN
      v_start := p_min_row;
    END IF;
  ELSIF v_tab = 'salaries' THEN
    SELECT COALESCE(pg_catalog.array_agg(DISTINCT occ ORDER BY occ), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM (
      SELECT e.sheet_row_num AS occ
      FROM public.pulse_employees e
      WHERE e.client_id = p_client_id
        AND e.sheet_row_num BETWEEN p_min_row AND p_max_row
      UNION ALL
      SELECT unnest(v_layout_occ) AS occ
    ) s;
    v_start := p_min_row;
  ELSIF v_tab = 'outgoings' THEN
    SELECT COALESCE(pg_catalog.array_agg(DISTINCT occ ORDER BY occ), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM (
      SELECT o.sheet_row_num AS occ
      FROM public.pulse_outgoing_items o
      WHERE o.client_id = p_client_id
        AND o.sheet_row_num BETWEEN p_min_row AND p_max_row
      UNION ALL
      SELECT unnest(v_layout_occ) AS occ
    ) s;
    v_start := p_min_row;
  ELSIF v_tab = 'budget' THEN
    SELECT COALESCE(pg_catalog.array_agg(DISTINCT occ ORDER BY occ), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM (
      SELECT b.sheet_row_num AS occ
      FROM public.pulse_budget_items b
      WHERE b.client_id = p_client_id
        AND b.sheet_row_num BETWEEN p_min_row AND p_max_row
      UNION ALL
      SELECT unnest(v_layout_occ) AS occ
    ) s;
    v_start := p_min_row;
  ELSE
    RAISE EXCEPTION 'Unsupported tab_type for row allocation: %', p_tab_type;
  END IF;

  FOR pass_idx IN 1..2 LOOP
    v_candidate := CASE WHEN pass_idx = 1 THEN v_start ELSE p_min_row END;
    v_run := 0;
    v_result := ARRAY[]::INTEGER[];
    WHILE v_candidate <= p_max_row LOOP
      IF v_candidate = ANY(v_occupied) THEN
        v_run := 0;
        v_result := ARRAY[]::INTEGER[];
      ELSE
        v_result := pg_catalog.array_append(v_result, v_candidate);
        v_run := v_run + 1;
        IF v_run = p_count THEN
          RETURN v_result;
        END IF;
      END IF;
      v_candidate := v_candidate + 1;
    END LOOP;
    EXIT WHEN v_start = p_min_row;
  END LOOP;

  RAISE EXCEPTION 'No contiguous block of % free row(s) available in [%..%] for %', p_count, p_min_row, p_max_row, p_tab_type;
END;
$$;

REVOKE ALL ON FUNCTION public.pulse_allocate_sheet_rows(UUID, TEXT, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pulse_allocate_sheet_rows(UUID, TEXT, INTEGER, INTEGER, INTEGER) TO postgres, service_role;
