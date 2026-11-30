-- ============================================================================
-- MIGRATION 0024: Phase 7B — Direct Relational PMA & Portal Writes
-- ============================================================================
-- Adds `clients.jobs_write_mode` (`'grid_virtual' | 'relational_direct'`) and
-- an advisory-locked atomic sheet row allocator `pulse_allocate_sheet_rows`
-- so concurrent direct relational inserts never collide on `sheet_row_num`
-- when projected to the live Client Google Sheet Bridge.
-- ============================================================================

ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS jobs_write_mode TEXT NOT NULL DEFAULT 'grid_virtual';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'clients_jobs_write_mode_check'
      AND conrelid = 'public.clients'::regclass
  ) THEN
    ALTER TABLE public.clients
      ADD CONSTRAINT clients_jobs_write_mode_check
      CHECK (jobs_write_mode IN ('grid_virtual', 'relational_direct'));
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.pulse_allocate_sheet_rows(
  p_client_id UUID,
  p_tab_type TEXT,
  p_count INTEGER DEFAULT 1,
  p_min_row INTEGER DEFAULT 2,
  p_max_row INTEGER DEFAULT 5000
)
RETURNS INTEGER[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tab TEXT := lower(trim(COALESCE(p_tab_type, '')));
  v_occupied INTEGER[];
  v_result INTEGER[] := ARRAY[]::INTEGER[];
  v_candidate INTEGER;
  v_start INTEGER;
  v_run INTEGER;
  v_r INTEGER;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;
  IF p_count IS NULL OR p_count < 1 OR p_count > 200 THEN
    RAISE EXCEPTION 'p_count must be between 1 and 200';
  END IF;
  IF p_min_row IS NULL OR p_max_row IS NULL OR p_min_row < 1 OR p_max_row < p_min_row THEN
    RAISE EXCEPTION 'Invalid row bounds [%, %]', p_min_row, p_max_row;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(p_client_id::text || ':row_alloc:' || v_tab));

  IF v_tab IN ('confirmed', 'pipeline') THEN
    SELECT COALESCE(array_agg(DISTINCT occ ORDER BY occ), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM (
      SELECT generate_series(
        j.sheet_row_num,
        j.sheet_row_num + GREATEST(0, COALESCE(j.sheet_child_row_count, 0))
      ) AS occ
      FROM public.pulse_jobs j
      WHERE j.client_id = p_client_id
        AND lower(trim(j.tab_type)) = v_tab
        AND j.sheet_row_num IS NOT NULL
    ) s
    WHERE occ BETWEEN p_min_row AND p_max_row;

    -- Append after highest occupied row on Confirmed/Pipeline unless that overflows p_max_row
    SELECT COALESCE(MAX(occ), p_min_row - 1) + 1
      INTO v_start
    FROM unnest(v_occupied) AS occ;
    IF v_start < p_min_row THEN
      v_start := p_min_row;
    END IF;
  ELSIF v_tab = 'salaries' THEN
    SELECT COALESCE(array_agg(DISTINCT e.sheet_row_num ORDER BY e.sheet_row_num), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM public.pulse_employees e
    WHERE e.client_id = p_client_id
      AND e.sheet_row_num BETWEEN p_min_row AND p_max_row;
    v_start := p_min_row;
  ELSIF v_tab = 'outgoings' THEN
    SELECT COALESCE(array_agg(DISTINCT o.sheet_row_num ORDER BY o.sheet_row_num), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM public.pulse_outgoing_items o
    WHERE o.client_id = p_client_id
      AND o.sheet_row_num BETWEEN p_min_row AND p_max_row;
    v_start := p_min_row;
  ELSIF v_tab = 'budget' THEN
    SELECT COALESCE(array_agg(DISTINCT b.sheet_row_num ORDER BY b.sheet_row_num), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM public.pulse_budget_items b
    WHERE b.client_id = p_client_id
      AND b.sheet_row_num BETWEEN p_min_row AND p_max_row;
    v_start := p_min_row;
  ELSE
    RAISE EXCEPTION 'Unsupported tab_type for row allocation: %', p_tab_type;
  END IF;

  -- Search for first contiguous free run starting from v_start (or fallback scan from p_min_row)
  FOR pass_idx IN 1..2 LOOP
    v_candidate := CASE WHEN pass_idx = 1 THEN v_start ELSE p_min_row END;
    v_run := 0;
    v_result := ARRAY[]::INTEGER[];
    WHILE v_candidate <= p_max_row LOOP
      IF v_candidate = ANY(v_occupied) THEN
        v_run := 0;
        v_result := ARRAY[]::INTEGER[];
      ELSE
        v_result := array_append(v_result, v_candidate);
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

NOTIFY pgrst, 'reload schema';
